import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import worker, { HouseholdHub, type Env } from '../src/index';
import { IMAGE_CHUNK_BYTES } from '../src/image-protocol';

const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url).href);

type HubRpc = Partial<
  Pick<
    HouseholdHub,
    | 'readImage'
    | 'readImageChunk'
    | 'preflightImage'
    | 'putImageChunk'
    | 'commitImage'
    | 'deleteImageChunks'
  >
>;

interface Harness {
  env: Env;
  /** 每次进入 DO stub 的原始 Request 对象。 */
  forwarded: Request[];
  /** 每次解析 DO 命名空间时收到的 name。 */
  names: string[];
  /** stub 固定返回的响应，便于断言外层没有改写它。 */
  response: Response;
}

function createHarness(rpc: HubRpc = {}): Harness {
  const forwarded: Request[] = [];
  const names: string[] = [];
  const response = new Response(JSON.stringify({ ok: true, at: 'stub' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const stub = {
    ...rpc,
    fetch: async (request: Request): Promise<Response> => {
      forwarded.push(request);
      return response;
    },
  };

  const namespace = {
    idFromName(name: string) {
      names.push(name);
      return { name } as unknown as DurableObjectId;
    },
    get() {
      return stub;
    },
  };

  // 图片分块存在 DO 自己的 SQLite，外层只持有 DO namespace。
  const env = {
    HOUSEHOLD_HUB: namespace,
    MAX_IMAGE_STORAGE_BYTES: undefined,
  };

  return { env: env as unknown as Env, forwarded, names, response };
}

function call(harness: Harness, path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`https://cloud.dafan.test${path}`, init), harness.env);
}

/**
 * 带内容的请求体。Node 的 Request 会在构造后预读首块做缓冲，
 * 因此不能用流 pull 次数判定"被消费"；以 bodyUsed 与字节完整性为准。
 */
function streamingBody(chunks: Uint8Array[]) {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });

  return stream;
}

const BODY_BYTES = [1, 2, 3, 250, 251];

function bodyRequest(url: string, method: string, headers: Record<string, string>) {
  const request = new Request(url, {
    method,
    headers,
    body: streamingBody([new Uint8Array(BODY_BYTES.slice(0, 3)), new Uint8Array([250, 251])]),
    duplex: 'half',
  } as RequestInit);

  return { request };
}

/** 外层若读过请求体，这里会失败或拿到残缺字节。 */
async function expectUntouchedBody(request: Request, expected = BODY_BYTES): Promise<void> {
  expect(request.bodyUsed).toBe(false);
  const received = new Uint8Array(await request.arrayBuffer());
  expect(Array.from(received)).toEqual(expected);
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[\s;{}()])\/\/[^\n]*/gm, '$1')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * 去掉继承 DurableObject 的类体：DO 内部按设计可以解析请求体，
 * 不属于外层 10ms CPU 预算的约束范围。按结构识别，不绑定类名。
 */
function stripDurableObjectClasses(source: string): string {
  let out = '';
  let cursor = 0;

  for (const match of source.matchAll(/class\s+\w+[^{;]*extends\s+DurableObject\b[\s\S]*?\{/g)) {
    const headerEnd = match.index + match[0].length;
    let depth = 1;
    let index = headerEnd;
    while (index < source.length && depth > 0) {
      const char = source[index];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      index += 1;
    }
    out += source.slice(cursor, match.index);
    cursor = index;
  }

  return out + source.slice(cursor);
}

/** `index.ts` 仍必须是纯转发：不读 body、不解析、不哈希。 */
const INDEX_BODY_ACCESS: ReadonlyArray<readonly [string, RegExp]> = [
  ['request.json()', /\b(?:request|req)\s*\.\s*json\s*\(/],
  ['request.text()', /\b(?:request|req)\s*\.\s*text\s*\(/],
  ['request.arrayBuffer()', /\b(?:request|req)\s*\.\s*arrayBuffer\s*\(/],
  ['request.bytes()', /\b(?:request|req)\s*\.\s*bytes\s*\(/],
  ['request.blob()', /\b(?:request|req)\s*\.\s*blob\s*\(/],
  ['request.formData()', /\b(?:request|req)\s*\.\s*formData\s*\(/],
  ['request.body.getReader()', /\b(?:request|req)\s*\.\s*body\s*\.\s*getReader\s*\(/],
  ['JSON.parse()', /\bJSON\s*\.\s*parse\s*\(/],
  ['crypto.subtle.digest', /\bcrypto\s*\.\s*subtle\s*\.\s*digest\b/],
  ['digest()', /(?<![\w.$])digest\s*\(/],
  ['sha256() helper', /\bsha256(?:Hex|Of|Digest|Base64)?\s*\(/i],
];

/**
 * `image-proxy.ts` 必须读取整段图片字节并算 SHA-256（外层完整性校验），
 * 因此允许 body 读取与 digest；但仍不得解析任何结构化载荷。
 * 内存上限由生产侧限制在 10 MiB 的单张图片大小内。
 */
const IMAGE_PROXY_STRUCTURE_ACCESS: ReadonlyArray<readonly [string, RegExp]> = [
  ['request.json()', /\b(?:request|req)\s*\.\s*json\s*\(/],
  ['request.text()', /\b(?:request|req)\s*\.\s*text\s*\(/],
  ['JSON.parse()', /\bJSON\s*\.\s*parse\s*\(/],
];

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function imageBytes(length: number, seed = 7): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    body[index] = (index * 31 + seed) & 0xff;
  }
  return body;
}

function foundImage(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    kind: 'found',
    objectKey: 'images/object/main/key',
    contentSha256: 'a'.repeat(64),
    sizeBytes: 5,
    mimeType: 'image/webp',
    chunkCount: 1,
    ...overrides,
  };
}

describe('GET /api/cloud/health', () => {
  it('returns ok payload with binding status', async () => {
    const res = await call(createHarness(), '/api/cloud/health');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    await expect(res.json()).resolves.toEqual({
      status: 'ok',
      service: 'cloud-worker',
      bindings: { householdHub: true },
    });
  });

  it('rejects non-GET methods with 405 and Allow header', async () => {
    const res = await call(createHarness(), '/api/cloud/health', { method: 'POST' });

    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET');
    await expect(res.json()).resolves.toMatchObject({ error: 'method_not_allowed' });
  });
});

describe('unknown routes', () => {
  it('returns 404 JSON for an unknown path', async () => {
    const harness = createHarness();
    const res = await call(harness, '/api/cloud/sync');

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ error: 'not_found' });
    expect(harness.forwarded).toHaveLength(0);
  });

  it('returns 404 JSON for an unknown method/path combination', async () => {
    const harness = createHarness();
    const res = await call(harness, '/api/cloud/health/extra', { method: 'DELETE' });

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ error: 'not_found' });
    expect(harness.forwarded).toHaveLength(0);
  });
});

describe('gateway forwards /api/sync/* and /api/household/* to HouseholdHub', () => {
  it('hands the identical request to the stub and never consumes its body', async () => {
    const harness = createHarness();
    const { request } = bodyRequest(
      'https://cloud.dafan.test/api/sync/commands?since=7&limit=50',
      'POST',
      {
        'content-type': 'application/json',
        'x-household-token': 'token-1',
        'x-household-epoch': '3',
      },
    );

    const res = await worker.fetch(request, harness.env);

    expect(res.status).toBe(200);
    expect(harness.forwarded).toHaveLength(1);
    expect(harness.forwarded[0]).toBe(request);
    expect(harness.forwarded[0].url).toBe(
      'https://cloud.dafan.test/api/sync/commands?since=7&limit=50',
    );
    expect(harness.forwarded[0].method).toBe('POST');
    expect(harness.forwarded[0].headers.get('x-household-token')).toBe('token-1');
    expect(harness.forwarded[0].headers.get('x-household-epoch')).toBe('3');
    expect(harness.names).toEqual(['default']);
    await expectUntouchedBody(harness.forwarded[0]);
  });

  it.each(['GET', 'POST', 'PUT', 'DELETE'])(
    'accepts %s on /api/sync/* and forwards it unchanged',
    async (method) => {
      const harness = createHarness();
      const chunks = [new Uint8Array([4, 5, 6])];
      const request = new Request('https://cloud.dafan.test/api/sync/state?cursor=9', {
        method,
        headers: { 'x-household-token': 'token-1' },
        ...(method === 'GET' ? {} : { body: streamingBody(chunks), duplex: 'half' }),
      } as RequestInit);

      const res = await worker.fetch(request, harness.env);

      expect(res.status).toBe(200);
      expect(harness.forwarded).toHaveLength(1);
      expect(harness.forwarded[0]).toBe(request);
      expect(harness.forwarded[0].method).toBe(method);
      expect(harness.names).toEqual(['default']);
      if (method !== 'GET') {
        await expectUntouchedBody(harness.forwarded[0], [4, 5, 6]);
      }
    },
  );

  it.each(['GET', 'POST', 'PUT', 'DELETE'])(
    'accepts %s on /api/household/* and forwards it unchanged',
    async (method) => {
      const harness = createHarness();
      const chunks = [new Uint8Array([9, 8, 7])];
      const request = new Request('https://cloud.dafan.test/api/household/members?force=1', {
        method,
        headers: { 'x-household-token': 'token-2', 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: streamingBody(chunks), duplex: 'half' }),
      } as RequestInit);

      const res = await worker.fetch(request, harness.env);

      expect(res.status).toBe(200);
      expect(harness.forwarded).toHaveLength(1);
      expect(harness.forwarded[0]).toBe(request);
      expect(harness.forwarded[0].url).toBe(
        'https://cloud.dafan.test/api/household/members?force=1',
      );
      expect(harness.names).toEqual(['default']);
      if (method !== 'GET') {
        await expectUntouchedBody(harness.forwarded[0], [9, 8, 7]);
      }
    },
  );

  it('passes the stub response through without rewriting it', async () => {
    const harness = createHarness();
    const request = new Request('https://cloud.dafan.test/api/household/meta', {
      method: 'GET',
      headers: { 'x-household-token': 'token-3' },
    });

    const res = await worker.fetch(request, harness.env);

    expect(res.status).toBe(harness.response.status);
    expect(res.headers.get('content-type')).toBe(harness.response.headers.get('content-type'));
    await expect(res.json()).resolves.toEqual({ ok: true, at: 'stub' });
  });
});

describe('image and WebSocket routes', () => {
  it.each(['/api/sync/images', '/api/sync/images/abc?variant=thumb'])(
    'rejects unsupported image methods before invoking the DO or consuming the body at %s',
    async (path) => {
      const harness = createHarness();
      const { request } = bodyRequest(`https://cloud.dafan.test${path}`, 'PATCH', {});

      const response = await worker.fetch(request, harness.env);
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, PUT');
      expect(harness.names).toEqual([]);
      expect(harness.forwarded).toEqual([]);
      await expectUntouchedBody(request);
    },
  );

  it('authorizes twice around chunk reads and assembles the response from image_chunks', async () => {
    // 分块按下标 * 1 MiB 定位，因此二块图必须跨过 1 MiB 边界。
    const body = imageBytes(IMAGE_CHUNK_BYTES + 2);
    const sha = sha256Hex(body);
    const first = foundImage({
      contentSha256: sha,
      sizeBytes: body.byteLength,
      chunkCount: 2,
    });
    const readImage = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(first);
    const readImageChunk = vi
      .fn()
      .mockImplementation(
        async (_key: string, index: number) =>
          body.slice(index * IMAGE_CHUNK_BYTES, (index + 1) * IMAGE_CHUNK_BYTES).buffer,
      );
    const harness = createHarness({ readImage, readImageChunk });
    const authorization = 'Bearer fixture';

    const response = await call(harness, '/api/sync/images/abc?variant=thumb', {
      headers: { authorization },
    });

    expect(response.status).toBe(200);
    const received = new Uint8Array(await response.arrayBuffer());
    expect(received.byteLength).toBe(body.byteLength);
    expect(sha256Hex(received)).toBe(sha);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('content-length')).toBe(String(body.byteLength));
    expect(response.headers.get('etag')).toBe(`"${sha}"`);
    expect(response.headers.get('x-content-sha256')).toBe(sha);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');

    expect(readImage.mock.calls).toEqual([
      [authorization, { assetSha256: 'abc', variant: 'thumb' }],
      [authorization, { assetSha256: 'abc', variant: 'thumb' }],
    ]);
    expect(readImageChunk.mock.calls).toEqual([
      [first.objectKey, 0],
      [first.objectKey, 1],
    ]);
    // readImage → readImageChunk(0,1) → readImage 复核。
    const order = [
      readImage.mock.invocationCallOrder[0],
      readImageChunk.mock.invocationCallOrder[0],
      readImageChunk.mock.invocationCallOrder[1],
      readImage.mock.invocationCallOrder[1],
    ];
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(harness.forwarded).toEqual([]);
  });

  it('checks upload metadata by DO RPC and leaves the body unread on an idempotent write', async () => {
    const preflightImage = vi.fn().mockResolvedValue({ kind: 'existing' });
    const putImageChunk = vi.fn();
    const commitImage = vi.fn();
    const deleteImageChunks = vi.fn();
    const harness = createHarness({
      preflightImage,
      putImageChunk,
      commitImage,
      deleteImageChunks,
    });
    const authorization = 'Bearer fixture';
    const { request } = bodyRequest('https://cloud.dafan.test/api/sync/images/abc', 'PUT', {
      authorization,
      'content-type': 'image/webp',
      'content-length': String(BODY_BYTES.length),
      'x-household-epoch': '1',
    });

    expect((await worker.fetch(request, harness.env)).status).toBe(204);
    expect(preflightImage).toHaveBeenCalledExactlyOnceWith(authorization, {
      assetSha256: 'abc',
      variant: null,
      epoch: '1',
      contentType: 'image/webp',
      contentLength: String(BODY_BYTES.length),
      contentSha256: null,
    });
    expect(putImageChunk).not.toHaveBeenCalled();
    expect(commitImage).not.toHaveBeenCalled();
    expect(deleteImageChunks).not.toHaveBeenCalled();
    expect(harness.forwarded).toEqual([]);
    await expectUntouchedBody(request);
  });

  it('rejects an upload whose bytes do not match the declared length or digest, staging nothing', async () => {
    const body = imageBytes(64);
    const sha = sha256Hex(body);
    const staged = (sizeBytes: number) => ({
      assetSha256: sha,
      variant: 'main',
      contentSha256: sha,
      sizeBytes,
      mimeType: 'image/webp',
      epoch: 1,
      objectKey: `images/${sha}/main/key`,
    });

    const put = async (overrides: { declared: number; actual: Uint8Array }) => {
      const putImageChunk = vi.fn().mockResolvedValue({ ok: true });
      const commitImage = vi.fn();
      const deleteImageChunks = vi.fn();
      const harness = createHarness({
        preflightImage: vi
          .fn()
          .mockResolvedValue({ kind: 'upload', upload: staged(overrides.declared) }),
        putImageChunk,
        commitImage,
        deleteImageChunks,
      });
      const response = await worker.fetch(
        new Request(`https://cloud.dafan.test/api/sync/images/${sha}`, {
          method: 'PUT',
          headers: {
            authorization: 'Bearer fixture',
            'content-type': 'image/webp',
            'content-length': String(overrides.declared),
            'x-household-epoch': '1',
          },
          body: overrides.actual,
        }),
        harness.env,
      );
      return { response, putImageChunk, commitImage, deleteImageChunks, harness };
    };

    // body 比声明长：外层必须提前截断并拒绝，不写任何块。
    const longer = await put({ declared: body.byteLength, actual: imageBytes(65) });
    expect(longer.response.status).toBe(400);
    await expect(longer.response.json()).resolves.toEqual({ code: 'INVALID_FILE' });
    expect(longer.putImageChunk).not.toHaveBeenCalled();
    expect(longer.commitImage).not.toHaveBeenCalled();

    // body 比声明短：读完发现字节不足，同样拒绝且零块。
    const shorter = await put({ declared: body.byteLength + 1, actual: body });
    expect(shorter.response.status).toBe(400);
    await expect(shorter.response.json()).resolves.toEqual({ code: 'INVALID_FILE' });
    expect(shorter.putImageChunk).not.toHaveBeenCalled();
    expect(shorter.commitImage).not.toHaveBeenCalled();

    // 内容哈希不匹配：路径 sha 与真实字节不符。
    const digestPutChunk = vi.fn().mockResolvedValue({ ok: true });
    const digestCommit = vi.fn();
    const digestHarness = createHarness({
      preflightImage: vi
        .fn()
        .mockResolvedValue({ kind: 'upload', upload: staged(body.byteLength) }),
      putImageChunk: digestPutChunk,
      commitImage: digestCommit,
      deleteImageChunks: vi.fn(),
    });
    const tampered = body.slice();
    tampered[0] ^= 0xff;
    const badDigest = await worker.fetch(
      new Request(`https://cloud.dafan.test/api/sync/images/${sha}`, {
        method: 'PUT',
        headers: {
          authorization: 'Bearer fixture',
          'content-type': 'image/webp',
          'content-length': String(body.byteLength),
          'x-household-epoch': '1',
        },
        body: tampered,
      }),
      digestHarness.env,
    );
    expect(badDigest.status).toBe(400);
    await expect(badDigest.json()).resolves.toEqual({ code: 'INVALID_FILE' });
    expect(digestPutChunk).not.toHaveBeenCalled();
    expect(digestCommit).not.toHaveBeenCalled();
  });

  it('slices a verified upload into 1 MiB chunks, commits it and cleans up on conflict', async () => {
    const body = imageBytes(Math.round(IMAGE_CHUNK_BYTES * 2.5));
    const sha = sha256Hex(body);
    const upload = {
      assetSha256: sha,
      variant: 'main',
      contentSha256: sha,
      sizeBytes: body.byteLength,
      mimeType: 'image/webp',
      epoch: 1,
      objectKey: `images/${sha}/main/key`,
    };
    const preflightImage = vi.fn().mockResolvedValue({ kind: 'upload', upload });
    const putImageChunk = vi.fn().mockResolvedValue({ ok: true });
    const commitImage = vi.fn().mockResolvedValue({ code: 'CONFLICT', status: 409 });
    const deleteImageChunks = vi.fn().mockResolvedValue(undefined);
    const harness = createHarness({
      preflightImage,
      putImageChunk,
      commitImage,
      deleteImageChunks,
    });

    const response = await worker.fetch(
      new Request(`https://cloud.dafan.test/api/sync/images/${sha}`, {
        method: 'PUT',
        headers: {
          authorization: 'Bearer fixture',
          'content-type': 'image/webp',
          'content-length': String(body.byteLength),
          'x-household-epoch': '1',
        },
        body,
      }),
      harness.env,
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: 'CONFLICT' });
    expect(putImageChunk).toHaveBeenCalledTimes(3);
    for (const [index, callArgs] of putImageChunk.mock.calls.entries()) {
      const [key, chunkIndex, data] = callArgs as [string, number, ArrayBuffer];
      expect(key).toBe(upload.objectKey);
      expect(chunkIndex).toBe(index);
      const start = index * IMAGE_CHUNK_BYTES;
      const expected = body.slice(start, Math.min(start + IMAGE_CHUNK_BYTES, body.byteLength));
      // 逐字节等价的紧凑断言：长度 + SHA-256 全等（避免 1 MiB 数组的逐元素深比较开销）。
      expect(data.byteLength).toBe(expected.byteLength);
      expect(sha256Hex(new Uint8Array(data))).toBe(sha256Hex(expected));
    }
    expect(commitImage).toHaveBeenCalledExactlyOnceWith('Bearer fixture', upload);
    expect(deleteImageChunks).toHaveBeenCalledExactlyOnceWith(upload.objectKey);
    expect(harness.forwarded).toEqual([]);
  });

  it('forwards the original WebSocket upgrade and its ticket query', async () => {
    const harness = createHarness();
    const request = new Request('https://cloud.dafan.test/api/sync/ws?ticket=fixture', {
      headers: { upgrade: 'websocket' },
    });

    expect(await worker.fetch(request, harness.env)).toBe(harness.response);
    expect(harness.forwarded[0]).toBe(request);
  });
});

describe('outer Worker stays CPU-cheap (static)', () => {
  it('src/index.ts never parses bodies or hashes image bytes', () => {
    const outer = stripComments(
      stripDurableObjectClasses(readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')),
    );
    const violations = INDEX_BODY_ACCESS.filter(([, pattern]) => pattern.test(outer)).map(
      ([label]) => label,
    );

    expect(violations, 'index.ts must stay a pure forwarding proxy').toEqual([]);
  });

  it('src/image-proxy.ts reads bytes for integrity but never parses structured payloads', () => {
    // 读取整段 body 与计算 SHA-256 已移到外层（内存上限受生产侧 10 MiB 图片大小约束），
    // 但这里仍禁止任何 JSON/文本解析，保持“外层不解析结构”的意图。
    const outer = stripComments(
      stripDurableObjectClasses(readFileSync(join(SRC_DIR, 'image-proxy.ts'), 'utf8')),
    );
    const violations = IMAGE_PROXY_STRUCTURE_ACCESS.filter(([, pattern]) =>
      pattern.test(outer),
    ).map(([label]) => label);

    expect(violations, 'image-proxy.ts must not parse structured payloads').toEqual([]);
  });

  it('keeps the default worker, named Env and HouseholdHub exports', () => {
    const source = stripComments(readFileSync(join(SRC_DIR, 'index.ts'), 'utf8'));

    expect(source).toMatch(/export\s+default\b/);
    expect(typeof worker.fetch).toBe('function');
    expect(source).toMatch(/export\s+(?:interface|type)\s+Env\b/);
    // HouseholdHub 允许从 index.ts 直接声明或转发导出，二者都算仍对外导出。
    expect(source).toMatch(
      /export\s+(?:class|declare class)\s+HouseholdHub\b|export\s*\{[^}]*\bHouseholdHub\b/,
    );
    expect(typeof HouseholdHub).toBe('function');
  });
});
