/**
 * 图片分块存储（SQLite `image_chunks`）的真实 workerd 验收：
 * - 跨 1 MiB 边界的大图上传/下载逐字节一致；
 * - 容量门禁 413 与幂等重传、文字同步不受影响；
 * - 完整性失败零残留。
 */

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { HOUSEHOLD_EPOCH_HEADER, IMAGE_MIME_TYPE } from '@dafan/shared/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  auth,
  BOOTSTRAP_SECRET,
  call,
  clearImages,
  deleteImageChunks,
  digest,
  expectFailure,
  imageChunkKeys,
  imageChunks,
  initOwner,
  upload,
  type Binding,
} from './household-support';
import {
  DEFAULT_MAX_IMAGE_STORAGE_BYTES,
  IMAGE_CHUNK_BYTES,
  resolveMaxImageStorageBytes,
} from '../src/image-protocol';
import { startWorkerd, type WorkerdHarness } from './run-workerd';

const TS = '2026-11-21T08:00:00.000Z';
const LARGE_IMAGE_BYTES = 2_411_724; // 2.3 MiB → 3 块（1 MiB + 1 MiB + 314 572）

/** 随机字节 + 合法 webp 魔数；服务端只校验 mime 字符串，不解析 webp。 */
function webp(length: number, seed: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(randomBytes(length));
  body.set(new TextEncoder().encode('RIFF'), 0);
  body.set(new TextEncoder().encode('WEBP'), 8);
  body[12] = seed & 0xff;
  return body;
}

function epochOf(binding: Binding): string {
  return String(binding.epoch);
}

describe('image_chunks 跨分块读写', () => {
  let runtime: WorkerdHarness;
  let owner: Binding;

  beforeAll(async () => {
    runtime = await startWorkerd(new URL('./workerd-entry.ts', import.meta.url), {
      bindings: { OWNER_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
    });
    owner = await initOwner(runtime);
  }, 60_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  it('stores a 2.3 MiB image as three chunks and serves it back byte-for-byte', async () => {
    const body = webp(LARGE_IMAGE_BYTES, 1);
    const sha = digest(body);

    const written = await upload(runtime, owner.token, body, { epoch: epochOf(owner) });
    expect(written.status, await written.clone().text()).toBe(204);

    const [state] = await imageChunks(runtime, (await imageChunkKeys(runtime))[0]);
    expect(state.key).toContain(sha);
    expect(state.chunkCount).toBe(3);
    expect(state.totalBytes).toBe(LARGE_IMAGE_BYTES);
    expect(state.chunks.map(({ index }) => index)).toEqual([0, 1, 2]);
    expect(state.chunks.map(({ byteLength }) => byteLength)).toEqual([
      IMAGE_CHUNK_BYTES,
      IMAGE_CHUNK_BYTES,
      LARGE_IMAGE_BYTES - IMAGE_CHUNK_BYTES * 2,
    ]);
    for (const chunk of state.chunks)
      expect(chunk.byteLength).toBeLessThanOrEqual(IMAGE_CHUNK_BYTES);

    const read = await call(runtime, `/api/sync/images/${sha}`, { headers: auth(owner.token) });
    expect(read.status).toBe(200);
    expect(read.headers.get('content-type')).toBe(IMAGE_MIME_TYPE);
    expect(read.headers.get('content-length')).toBe(String(LARGE_IMAGE_BYTES));
    expect(read.headers.get('etag')).toBe(`"${sha}"`);
    expect(read.headers.get('x-content-sha256')).toBe(sha);
    expect(read.headers.get('cache-control')).toBe('private, no-store');
    expect(read.headers.get('x-content-type-options')).toBe('nosniff');
    // 逐字节一致：分块比较（Node Buffer.equals 是原生字节比较，避免大数组深比较超时）。
    const downloaded = new Uint8Array(await read.arrayBuffer());
    expect(downloaded.byteLength).toBe(LARGE_IMAGE_BYTES);
    expect(digest(downloaded)).toBe(sha);
    for (let offset = 0; offset < LARGE_IMAGE_BYTES; offset += IMAGE_CHUNK_BYTES) {
      const end = Math.min(offset + IMAGE_CHUNK_BYTES, LARGE_IMAGE_BYTES);
      expect(
        Buffer.compare(downloaded.subarray(offset, end), body.subarray(offset, end)),
        `chunk at byte ${offset}`,
      ).toBe(0);
    }

    // epoch-reset 后不再被引用的块必须清零，登记行同步清空。
    const reset = await call(runtime, '/api/sync/epoch-reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auth(owner.token),
        [HOUSEHOLD_EPOCH_HEADER]: epochOf(owner),
      },
      body: JSON.stringify({
        uploadId: 'upload-chunks-reset',
        page: 0,
        finalize: true,
        rows: [
          {
            table: 'Settings',
            id: 1,
            row: {
              id: 1,
              appName: '搭饭小馆',
              subtitle: '让每一餐都更美好',
              defaultPort: 8787,
              autoBackupEnabled: 1,
              autoDeductInventory: 0,
              defaultRepeatDays: 0,
              version: 1,
              createdAt: TS,
              updatedAt: TS,
            },
          },
          {
            table: 'ShoppingList',
            id: 'shopping_list_active_default',
            row: {
              id: 'shopping_list_active_default',
              name: '购物清单',
              status: 'ACTIVE',
              notes: null,
              version: 1,
              deletedAt: null,
              createdAt: TS,
              updatedAt: TS,
            },
          },
        ],
      }),
    });
    expect(reset.status, await reset.clone().text()).toBe(200);
    expect(await reset.json()).toEqual({ epoch: 2, seq: 0, complete: true });

    expect(await imageChunkKeys(runtime)).toEqual([]);
    const state2 = await call(runtime, '/__test/inspect');
    const inspected = (await state2.json()) as {
      images: unknown[];
      counts: { images: number; imageObjects: number; imageChunks: number };
    };
    expect(inspected.counts.images).toBe(0);
    expect(inspected.counts.imageObjects).toBe(0);
    expect(inspected.counts.imageChunks).toBe(0);
    expect(inspected.images).toEqual([]);
  });
});

describe('图片存储配额', () => {
  const QUOTA = 200_000;
  let runtime: WorkerdHarness;
  let owner: Binding;

  beforeAll(async () => {
    runtime = await startWorkerd(new URL('./workerd-entry.ts', import.meta.url), {
      bindings: {
        OWNER_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
        MAX_IMAGE_STORAGE_BYTES: String(QUOTA),
      },
    });
    owner = await initOwner(runtime);
  }, 60_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  it('uses 4 GiB by default and falls back for malformed overrides', () => {
    expect(DEFAULT_MAX_IMAGE_STORAGE_BYTES).toBe(4_294_967_296);
    expect(resolveMaxImageStorageBytes(undefined)).toBe(4_294_967_296);
    for (const raw of ['', 'abc', '0', '-1', '1.5', '1e3', '9007199254740993']) {
      expect(resolveMaxImageStorageBytes(raw), raw).toBe(DEFAULT_MAX_IMAGE_STORAGE_BYTES);
    }
    expect(resolveMaxImageStorageBytes('2097152')).toBe(2_097_152);
  });

  it('accepts the first image, then rejects the next one with 413 leaving zero residue', async () => {
    const epoch = epochOf(owner);
    const first = webp(120_000, 2);
    const second = webp(120_000, 3);

    const firstWrite = await upload(runtime, owner.token, first, { epoch });
    expect(firstWrite.status, await firstWrite.clone().text()).toBe(204);
    const afterFirst = await imageChunks(runtime);

    const rejected = await upload(runtime, owner.token, second, { epoch });
    const body = await expectFailure(rejected, 413, 'STORAGE_QUOTA_EXCEEDED');
    expect(body).toEqual({ code: 'STORAGE_QUOTA_EXCEEDED' });

    const afterSecond = await imageChunks(runtime);
    expect(afterSecond.map(({ key }) => key)).toEqual(afterFirst.map(({ key }) => key));
    expect(afterSecond.map(({ totalBytes }) => totalBytes)).toEqual(
      afterFirst.map(({ totalBytes }) => totalBytes),
    );
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0].totalBytes).toBe(first.byteLength);

    const inspect = await call(runtime, '/__test/inspect');
    const state = (await inspect.json()) as {
      counts: { images: number; imageChunks: number };
      imageChunks: { object_key: string }[];
    };
    expect(state.counts.images).toBe(1);
    expect(state.counts.imageChunks).toBe(1);
    expect(state.imageChunks).toHaveLength(1);

    // 幂等重传：第一张图已登记，重复 PUT 不应被配额误拒。
    const retry = await upload(runtime, owner.token, first, { epoch });
    expect(retry.status, await retry.clone().text()).toBe(204);
    expect((await imageChunks(runtime)).map(({ key }) => key)).toEqual(
      afterFirst.map(({ key }) => key),
    );

    // 文字同步不受图片配额影响。
    const pushed = await call(runtime, '/api/sync/push', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auth(owner.token),
        [HOUSEHOLD_EPOCH_HEADER]: epoch,
      },
      body: JSON.stringify({
        deviceId: 'device-quota',
        operations: [
          {
            id: 'op-quota-ingredient',
            entity: 'Ingredient',
            entityId: 'ing-quota',
            kind: 'upsert',
            baseVersion: null,
            payload: {
              id: 'ing-quota',
              name: '鸡蛋',
              imagePath: null,
              category: null,
              quantity: 1,
              unit: 'PIECE',
              purchaseDate: null,
              expiryDate: null,
              location: null,
              minStock: null,
              maxStock: null,
              opened: false,
              notes: null,
              version: 1,
              deletedAt: null,
              createdAt: TS,
              updatedAt: TS,
            },
          },
        ],
      }),
    });
    expect(pushed.status, await pushed.clone().text()).toBe(200);
    expect(await pushed.json()).toMatchObject({ acceptedOperationIds: ['op-quota-ingredient'] });
  });

  it('releases quota after epoch-reset and accepts a new upload on the new epoch', async () => {
    const reset = await call(runtime, '/api/sync/epoch-reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auth(owner.token),
        [HOUSEHOLD_EPOCH_HEADER]: epochOf(owner),
      },
      body: JSON.stringify({
        uploadId: 'upload-quota-reset',
        page: 0,
        finalize: true,
        rows: [
          {
            table: 'Settings',
            id: 1,
            row: {
              id: 1,
              appName: '搭饭小馆',
              subtitle: '让每一餐都更美好',
              defaultPort: 8787,
              autoBackupEnabled: 1,
              autoDeductInventory: 0,
              defaultRepeatDays: 0,
              version: 1,
              createdAt: TS,
              updatedAt: TS,
            },
          },
          {
            table: 'ShoppingList',
            id: 'shopping_list_active_default',
            row: {
              id: 'shopping_list_active_default',
              name: '购物清单',
              status: 'ACTIVE',
              notes: null,
              version: 1,
              deletedAt: null,
              createdAt: TS,
              updatedAt: TS,
            },
          },
        ],
      }),
    });
    expect(reset.status, await reset.clone().text()).toBe(200);
    expect(await reset.json()).toEqual({ epoch: 2, seq: 0, complete: true });
    expect(await imageChunkKeys(runtime)).toEqual([]);

    const me = await call(runtime, '/api/household/me', { headers: auth(owner.token) });
    expect(me.status).toBe(200);
    const identity = (await me.json()) as { householdId: string; epoch: number };
    expect(identity.epoch).toBe(2);

    const fresh = webp(120_000, 4);
    const written = await upload(runtime, owner.token, fresh, { epoch: String(identity.epoch) });
    expect(written.status, await written.clone().text()).toBe(204);
    expect(await imageChunkKeys(runtime)).toHaveLength(1);
    await clearImages(runtime);
  });
});

describe('图片完整性零残留', () => {
  let runtime: WorkerdHarness;
  let owner: Binding;

  beforeAll(async () => {
    runtime = await startWorkerd(new URL('./workerd-entry.ts', import.meta.url), {
      bindings: { OWNER_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
    });
    owner = await initOwner(runtime);
  }, 60_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  it('rejects corrupted digests and mismatched lengths without staging any chunk', async () => {
    const good = webp(4096, 9);
    const sha = digest(good);
    const path = `/api/sync/images/${sha}`;
    const epoch = epochOf(owner);

    const tampered = good.slice();
    tampered[0] ^= 0xff;

    const cases: {
      label: string;
      body: Uint8Array<ArrayBuffer>;
      headers: Record<string, string>;
    }[] = [
      { label: 'sha mismatch', body: tampered, headers: {} },
      { label: 'length too long', body: good, headers: { 'x-test-content-length': '999999' } },
      {
        label: 'length too short',
        body: good,
        headers: { 'x-test-content-length': String(good.byteLength - 1) },
      },
    ];

    for (const scenario of cases) {
      const response = await call(runtime, path, {
        method: 'PUT',
        headers: {
          ...auth(owner.token),
          'content-type': IMAGE_MIME_TYPE,
          'content-length': String(good.byteLength),
          [HOUSEHOLD_EPOCH_HEADER]: epoch,
          ...scenario.headers,
        },
        body: scenario.body,
      });
      const body = await expectFailure(response, 400, 'INVALID_FILE');
      expect(body, scenario.label).toEqual({ code: 'INVALID_FILE' });
    }

    expect(await imageChunkKeys(runtime)).toEqual([]);
    expect(await imageChunks(runtime)).toEqual([]);
    const inspect = await call(runtime, '/__test/inspect');
    const state = (await inspect.json()) as {
      counts: { imageChunks: number; images: number };
    };
    expect(state.counts.imageChunks).toBe(0);
    expect(state.counts.images).toBe(0);
  });

  it('removes stale unregistered chunk groups on preflight but keeps fresh staging', async () => {
    const staleKey = 'images/stale/main/seed';
    const freshKey = 'images/fresh/main/seed';
    const staleAt = Date.now() - 11 * 60 * 1000;
    for (const [key, createdAt] of [
      [staleKey, staleAt],
      [freshKey, undefined],
    ] as const) {
      const query = new URLSearchParams({ key, text: 'orphan' });
      if (createdAt !== undefined) query.set('createdAt', String(createdAt));
      expect(
        (await call(runtime, `/__test/seed-chunk?${query.toString()}`, { method: 'POST' })).status,
      ).toBe(204);
    }
    expect((await imageChunkKeys(runtime)).sort()).toEqual([staleKey, freshKey].sort());

    // 任意一次 preflight 都会触发陈旧暂存清理；新图本身正常登记。
    const trigger = webp(1024, 11);
    expect((await upload(runtime, owner.token, trigger, { epoch: epochOf(owner) })).status).toBe(
      204,
    );

    const keys = await imageChunkKeys(runtime);
    expect(keys).not.toContain(staleKey);
    expect(keys).toContain(freshKey);
    await deleteImageChunks(runtime, freshKey);
    await clearImages(runtime);
  });
});
