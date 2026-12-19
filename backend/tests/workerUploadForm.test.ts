import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import nodeFetch from 'node-fetch';
import { buildMultipartBody, createWorkerUploadForm } from '../src/services/deploy/uploadForm';
import type { CfWorkerInit } from '../src/services/deploy/types';

interface Received {
  contentType: string;
  contentLength: string;
  body: Buffer;
}

/** 起一个本地服务收一次请求，用于观察真实上线时的 header/body */
function captureOnce(): Promise<{ url: string; received: Promise<Received>; close: () => void }> {
  return new Promise((resolve) => {
    let settle: (r: Received) => void;
    const received = new Promise<Received>((res) => { settle = res; });
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        settle({
          contentType: String(req.headers['content-type'] || ''),
          contentLength: String(req.headers['content-length'] || ''),
          body: Buffer.concat(chunks),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"success":true,"result":{}}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/upload`, received, close: () => server.close() });
    });
  });
}

/** 按 boundary 切分 multipart body，返回 name → 内容（用于断言 part 可被还原） */
function parseParts(body: Buffer, boundary: string): Record<string, string> {
  const text = body.toString('utf-8');
  const out: Record<string, string> = {};
  for (const chunk of text.split(`--${boundary}`)) {
    const match = chunk.match(/name="([^"]+)"/);
    if (!match) continue;
    const sep = chunk.indexOf('\r\n\r\n');
    if (sep === -1) continue;
    out[match[1]] = chunk.slice(sep + 4).replace(/\r\n$/, '');
  }
  return out;
}

/**
 * 用 undici 原生 FormData 生成基准报文（测试运行在 Node 18+）。
 * 注意：undici 对「无 filename 的 Blob」会自动补 filename="blob"，
 * 而本实现刻意不补——CF 按 part 的 name 识别字段，已上线的 createWorkerUploadForm
 * 一直如此且工作正常。故逐字节比对只覆盖带 filename 的 part。
 */
async function undiciBaseline(
  parts: Array<{ name: string; value: string | Buffer; filename?: string; type?: string }>,
): Promise<Buffer> {
  const fd = new FormData();
  for (const p of parts) {
    const blob = new Blob([p.value], p.type ? { type: p.type } : undefined);
    fd.append(p.name, blob, p.filename);
  }
  const buf = Buffer.from(await new Response(fd).arrayBuffer());
  const text = buf.toString('latin1');
  const realBoundary = /----formdata-undici-([^\s]+)/.exec(text)?.[1];
  expect(realBoundary, 'undici boundary 应可解析').toBeTruthy();
  return Buffer.from(text.split(`----formdata-undici-${realBoundary}`).join(FIXED), 'latin1');
}

const FIXED = 'BOUNDARY';

describe('buildMultipartBody', () => {
  it('声明的 boundary 与 body 中使用的 boundary 一致，并以结束边界收尾', () => {
    const { body, contentType } = buildMultipartBody([
      { name: 'metadata', contentType: 'application/json', content: '{"a":1}' },
      { name: 'worker.js', filename: 'worker.js', contentType: 'application/javascript+module', content: 'export default {}' },
    ]);

    expect(contentType).toMatch(/^multipart\/form-data; boundary=.+/);
    const boundary = contentType.split('boundary=')[1];
    const text = body.toString('utf-8');

    expect(text.startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
    // 非文件 part 不带 filename
    expect(text).toContain('Content-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n{"a":1}');
    expect(text).not.toContain('name="metadata"; filename=');
    expect(text).toContain('Content-Disposition: form-data; name="worker.js"; filename="worker.js"');
    expect(parseParts(body, boundary)).toEqual({ metadata: '{"a":1}', 'worker.js': 'export default {}' });
  });

  it('单个文件 part：结构为 --b / 头 / 空行 / 内容 / 结束边界', () => {
    const { body, contentType } = buildMultipartBody(
      [{ name: 'worker.js', content: 'console.log(1)', filename: 'worker.js', contentType: 'application/javascript+module' }],
      FIXED,
    );
    expect(contentType).toBe(`multipart/form-data; boundary=${FIXED}`);
    expect(body.toString('utf-8')).toBe(
      `--${FIXED}\r\n` +
      'Content-Disposition: form-data; name="worker.js"; filename="worker.js"\r\n' +
      'Content-Type: application/javascript+module\r\n' +
      '\r\n' +
      'console.log(1)\r\n' +
      `--${FIXED}--\r\n`,
    );
  });

  it('字符串字段不写 Content-Type（对齐 undici）', () => {
    const { body } = buildMultipartBody([{ name: 'manifest', content: '{"a":1}' }], FIXED);
    const text = body.toString('utf-8');
    expect(text).toContain('Content-Disposition: form-data; name="manifest"\r\n\r\n{"a":1}');
    expect(text).not.toContain('Content-Type');
  });

  it('文件字段缺 MIME 时回退 octet-stream', () => {
    const { body } = buildMultipartBody([{ name: '_routes.json', content: '{}', filename: '_routes.json' }], FIXED);
    expect(body.toString('utf-8')).toContain('Content-Type: application/octet-stream');
  });

  it('part 名与文件名中的引号被转义，防止破坏头部', () => {
    const { body } = buildMultipartBody([{ name: 'a"b', content: 'x', filename: 'c"d' }], FIXED);
    const text = body.toString('utf-8');
    expect(text).toContain('name="a%22b"; filename="c%22d"');
  });

  it('二进制内容按原始字节拼入，Buffer.concat 后长度自洽', () => {
    const bin = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80]);
    const { body } = buildMultipartBody([{ name: 'f', content: bin, filename: 'f.bin', contentType: 'application/octet-stream' }], FIXED);
    expect(body.includes(bin)).toBe(true);
    // 头部 + 内容 + 尾部，总长可确定（不会因视图共享底层内存而漂移）
    const headerLen = Buffer.byteLength(`--${FIXED}\r\nContent-Disposition: form-data; name="f"; filename="f.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const tailLen = Buffer.byteLength(`\r\n--${FIXED}--\r\n`);
    expect(body.length).toBe(headerLen + bin.length + tailLen);
  });

  it('body 是 Buffer，Content-Length 可精确计算', () => {
    const { body } = buildMultipartBody([
      { name: 'worker.js', filename: 'worker.js', contentType: 'application/javascript+module', content: 'export default {}' },
    ]);
    expect(Buffer.isBuffer(body)).toBe(true);
    expect(body.byteLength).toBe(body.length);
  });

  it('带 filename 的多 part 与 undici 原生 FormData 输出逐字节一致', async () => {
    const parts = [
      { name: 'worker.js', value: 'export default { fetch(){} }', filename: 'worker.js', type: 'application/javascript+module' },
      { name: 'blob.bin', value: Buffer.from([1, 2, 3, 250]), filename: 'blob.bin', type: 'application/octet-stream' },
    ];
    const mine = buildMultipartBody(
      parts.map(p => ({ name: p.name, content: p.value, filename: p.filename, contentType: p.type })),
      FIXED,
    );
    const baseline = await undiciBaseline(parts);
    expect(mine.body.toString('latin1')).toBe(baseline.toString('latin1'));
  });

  it('metadata 等无 filename 字段不补 filename（CF 按 name 识别，对齐 createWorkerUploadForm）', () => {
    const { body } = buildMultipartBody([{ name: 'metadata', content: '{}', contentType: 'application/json' }], FIXED);
    expect(body.toString('utf-8')).toContain('Content-Disposition: form-data; name="metadata"\r\n');
    expect(body.toString('utf-8')).not.toContain('filename');
  });

  /**
   * 回归用例：请求开启代理时 proxyFetch 会走 node-fetch@2，它无法序列化 undici 的 FormData
   * （body 变成 "[object FormData]"、Content-Type 变成 text/plain），Cloudflare 会以
   * 415 code 10001 拒收。手工拼 body 后必须仍是 multipart/form-data。
   */
  it('经 node-fetch 发送时保持 multipart/form-data，且各 part 可还原', async () => {
    const { url, received, close } = await captureOnce();
    try {
      const parts = [
        { name: 'metadata', contentType: 'application/json', content: JSON.stringify({ main_module: 'worker.js' }) },
        { name: 'worker.js', filename: 'worker.js', contentType: 'application/javascript+module', content: 'export default { async fetch() {} };' },
      ];
      const { body, contentType } = buildMultipartBody(parts);

      await nodeFetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': contentType, 'User-Agent': 'wrangler/4.112.0' },
        body,
      }).then((r) => r.text());

      const got = await received;
      expect(got.contentType).toBe(contentType);
      expect(got.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
      expect(Number(got.contentLength)).toBe(got.body.byteLength);
      expect(parseParts(got.body, contentType.split('boundary=')[1])).toEqual({
        metadata: JSON.stringify({ main_module: 'worker.js' }),
        'worker.js': 'export default { async fetch() {} };',
      });
    } finally {
      close();
    }
  });
});

describe('buildMultipartBody 与 undici 序列化对齐', () => {
  it('纯字符串字段不写 Content-Type 行（Pages 的 manifest/branch 等）', () => {
    const { body, boundary, contentType } = buildMultipartBody([{ name: 'manifest', content: '{"a":1}' }]);
    expect(contentType).toBe(`multipart/form-data; boundary=${boundary}`);
    expect(body.toString('utf-8')).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n{"a":1}\r\n--${boundary}--\r\n`,
    );
  });

  it('文件 part 使用给定 MIME，可承载嵌套 multipart（Pages 的 _worker.js）', () => {
    const inner = buildMultipartBody([
      { name: 'metadata', content: '{"main_module":"_worker.js"}' },
      { name: '_worker.js', filename: '_worker.js', contentType: 'application/octet-stream', content: 'export default {}' },
    ]);
    const outer = buildMultipartBody([
      { name: '_worker.js', filename: '_worker.js', contentType: `multipart/form-data;boundary=${inner.boundary}`, content: inner.body },
    ]);

    const text = outer.body.toString('utf-8');
    expect(inner.boundary).not.toBe(outer.boundary);
    expect(text).toContain(`Content-Type: multipart/form-data;boundary=${inner.boundary}`);
    expect(text).toContain(inner.body.toString('utf-8'));
    // 内层是未经改写的一份完整 multipart：以结束边界收尾
    expect(text).toContain(`--${inner.boundary}--\r\n`);
    // 缺省 MIME 的文本文件按 octet-stream 发送（对齐 undici 对无 type File 的处理）
    const textFile = buildMultipartBody([{ name: '_routes.json', filename: '_routes.json', contentType: 'application/octet-stream', content: '{"version":1}' }]);
    expect(textFile.body.toString('utf-8')).toContain('Content-Type: application/octet-stream\r\n\r\n{"version":1}');
  });

  it('base64 资源 part（Workers Assets 桶上传）保持原始 MIME 与文件名', () => {
    const { body, boundary } = buildMultipartBody([
      { name: 'hash-a', filename: 'hash-a', contentType: 'text/javascript', content: 'ZXhwb3J0IGRlZmF1bHQge30=' },
    ]);
    const text = body.toString('utf-8');
    expect(text).toContain('Content-Disposition: form-data; name="hash-a"; filename="hash-a"');
    expect(text).toContain('Content-Type: text/javascript');
    expect(parseParts(body, boundary)['hash-a']).toBe('ZXhwb3J0IGRlZmF1bHQge30=');
  });
});

describe('createWorkerUploadForm', () => {
  const baseWorker: CfWorkerInit = {
    main: { name: 'worker.js', type: 'esm', content: 'export default {}' },
    modules: [],
    sourceMaps: [],
    compatibility_date: '2024-11-01',
  } as unknown as CfWorkerInit;

  it('metadata + 主模块 + 附加模块 + sourcemap 结构完整', () => {
    const worker = {
      ...baseWorker,
      modules: [{ name: 'util.js', type: 'esm', content: 'export const a=1' }],
      sourceMaps: [{ name: 'worker.js.map', content: '{"version":3}' }],
      assets: { jwt: 'JWT', config: { html_handling: 'auto-trailing-slash' } },
    } as unknown as CfWorkerInit;

    const { body, contentType } = createWorkerUploadForm(worker, [{ name: 'KV', type: 'kv_namespace', namespace_id: 'n1' }]);
    const text = body.toString('utf-8');

    expect(contentType.startsWith('multipart/form-data; boundary=----formdata-cf-manager-')).toBe(true);
    // metadata part 带 application/json
    expect(text).toContain('Content-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n');
    // metadata 内容含 assets.jwt 与 bindings
    expect(text).toContain('"jwt":"JWT"');
    expect(text).toContain('"namespace_id":"n1"');
    // 主模块 / 附加模块 / sourcemap 各一个 part，且带 filename
    expect(text).toContain('name="worker.js"; filename="worker.js"');
    expect(text).toContain('name="util.js"; filename="util.js"');
    expect(text).toContain('name="worker.js.map"; filename="worker.js.map"');
    // 结束边界
    const boundary = contentType.split('boundary=')[1];
    expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
  });

  it('metadata part 可解析且包含 main_module 与 bindings', () => {
    const { body, contentType } = createWorkerUploadForm({
      main: { name: 'index.js', type: 'esm', content: 'export default {}' },
      modules: [{ name: 'chunk.js', type: 'esm', content: 'export const a = 1;' }],
      sourceMaps: [],
      compatibility_date: '2025-01-01',
      compatibility_flags: ['nodejs_compat'],
    } as any, [{ type: 'plain_text', name: 'FOO', text: 'bar' }]);

    const parts = parseParts(body, contentType.split('boundary=')[1]);
    expect(JSON.parse(parts.metadata)).toMatchObject({
      main_module: 'index.js',
      compatibility_date: '2025-01-01',
      compatibility_flags: ['nodejs_compat'],
      bindings: [{ type: 'plain_text', name: 'FOO', text: 'bar' }],
    });
    expect(parts['chunk.js']).toBe('export const a = 1;');
    expect(parts['index.js']).toBe('export default {}');
  });

  it('compatibility_flags 为空数组时不发送', () => {
    const { body } = createWorkerUploadForm({ ...baseWorker, compatibility_flags: [] } as unknown as CfWorkerInit, undefined);
    expect(body.toString('utf-8')).not.toContain('compatibility_flags');
  });
});
