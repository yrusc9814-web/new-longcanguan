import { describe, expect, it } from 'vitest';

import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { createNodeSqliteDriver, createTempDatabasePath } from './helpers/node-sqlite-driver.js';
import { createSyncHttpClient, type SyncFetch, type SyncHttpContext } from '../src/sync/http.js';
import { createImageSyncQueue } from '../src/sync/images.js';
import { createSyncEngine } from '../src/sync/engine.js';
import { createMemoryUploadsFiles } from '../src/native/upload-files.js';
import { createMemoryAppSecurity } from '../src/native/app-security.js';
import { sha256Hex } from '../src/modules/uploads/codec.js';

const NOW = new Date('2026-11-22T00:00:00.000Z');
const EPOCH = 3;

function context(overrides: Partial<SyncHttpContext> = {}): SyncHttpContext {
  return {
    cloudOrigin: 'https://cloud.example',
    householdId: 'hh',
    memberId: 'm1',
    role: 'MEMBER',
    generation: 2,
    epoch: EPOCH,
    token: 'tok',
    ...overrides,
  };
}

function client(fetchImpl: SyncFetch) {
  return createSyncHttpClient({ fetch: fetchImpl, context: async () => context() });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Clock {
  value: number;
}

function capturingTimers() {
  const scheduled: { callback: () => void; ms: number }[] = [];
  const cleared: unknown[] = [];
  return {
    scheduled,
    cleared,
    setTimeout(callback: () => void, ms: number) {
      scheduled.push({ callback, ms });
      return scheduled.length;
    },
    clearTimeout(handle: unknown) {
      // 记录清理句柄；测试用 cleared 断言停机/清队列确实取消了重试定时器。
      cleared.push(handle);
    },
  };
}

async function openMemoryDatabase(): Promise<DatabaseHandle> {
  const handle = await openDatabase({
    driver: createNodeSqliteDriver({ path: ':memory:' }),
    now: () => NOW,
  });
  await handle.setEpoch(EPOCH);
  return handle;
}

/** 包装文件桥：统计 statFile/writeFile 调用路径，用于断言已落盘图片不再被探测、旧代际字节不落盘。 */
function countingFiles(inner: ReturnType<typeof createMemoryUploadsFiles>) {
  const statCalls: string[] = [];
  const writeCalls: string[] = [];
  const files = {
    ...inner,
    async statFile(options: { path: string }) {
      statCalls.push(options.path);
      return inner.statFile(options);
    },
    async writeFile(options: { path: string; data: Uint8Array }) {
      writeCalls.push(options.path);
      return inner.writeFile(options);
    },
  };
  return { files, statCalls, writeCalls };
}

async function insertUploadAsset(
  database: DatabaseHandle,
  input: { id: string; sha256: string; storagePath: string; thumbnailPath: string | null },
): Promise<void> {
  await database.withWriteTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO "UploadAsset" ("id","filename","storagePath","thumbnailPath","mimeType","sizeBytes","sha256","updatedAt")
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        input.id,
        `${input.id}.webp`,
        input.storagePath,
        input.thumbnailPath,
        'image/webp',
        4,
        input.sha256,
        NOW.toISOString(),
      ],
    );
  });
}

async function bindRow(database: DatabaseHandle): Promise<void> {
  await database.withWriteTransaction(async (tx) => {
    await tx.run(
      `UPDATE "device_local_config"
          SET "cloudOrigin" = 'https://cloud.example', "householdId" = 'hh',
              "memberId" = 'm1', "role" = 'MEMBER'
        WHERE "id" = 1`,
    );
  });
}

function uploadAssetRow(input: {
  id: string;
  sha256: string;
  storagePath: string;
  thumbnailPath: string | null;
}) {
  return {
    table: 'UploadAsset',
    id: input.id,
    row: {
      id: input.id,
      filename: `${input.id}.webp`,
      storagePath: input.storagePath,
      thumbnailPath: input.thumbnailPath,
      sha256: input.sha256,
      mimeType: 'image/webp',
      sizeBytes: 4,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    },
  };
}

describe('图片下载退避', () => {
  it('单次 drain 遇 503 只请求一次并保留任务，越过退避后成功下载', async () => {
    const files = createMemoryUploadsFiles();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const sha256 = await sha256Hex(bytes);
    const clock: Clock = { value: NOW.getTime() };
    let requests = 0;
    let failing = true;
    const queue = createImageSyncQueue({
      http: client(async () => {
        requests += 1;
        if (failing) return json(503, { code: 'UNAVAILABLE' });
        return new Response(bytes);
      }),
      files,
      now: () => clock.value,
    });

    queue.enqueueDownload({ sha256, storagePath: 'main.webp', thumbnailPath: null });
    expect(queue.pending).toBe(1);
    expect(queue.due).toBe(1);

    const first = await queue.drain();
    expect(first.failed).toBe(1);
    expect(requests).toBe(1);
    expect(queue.pending).toBe(1);
    expect(queue.due).toBe(0);
    const delay = queue.nextRetryDelay();
    expect(delay).not.toBeNull();
    expect(delay).toBe(1_000);

    // 退避未到期：不重复请求。
    const second = await queue.drain();
    expect(second.failed).toBe(0);
    expect(requests).toBe(1);
    expect(queue.pending).toBe(1);

    failing = false;
    clock.value += 1_000;
    expect(queue.due).toBe(1);
    const third = await queue.drain();
    expect(third).toMatchObject({ downloaded: 1, failed: 0 });
    expect(requests).toBe(2);
    expect(queue.pending).toBe(0);
    expect(queue.nextRetryDelay()).toBeNull();
    expect((await files.statFile({ path: 'main.webp' })).sha256).toBe(sha256);
  });

  it('clear() 中止在途批次、丢弃退避任务，之后新入队任务照常处理', async () => {
    const files = createMemoryUploadsFiles();
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([5, 6, 7, 8]);
    const later = new Uint8Array([9, 9, 9]);
    const firstSha = await sha256Hex(first);
    const secondSha = await sha256Hex(second);
    const laterSha = await sha256Hex(later);
    const requested: string[] = [];
    let uploads = 0;
    const uploadFails = true;
    let releaseFirst: (() => void) | null = null;

    const queue = createImageSyncQueue({
      http: client(async (url, init) => {
        const parsed = new URL(url);
        const sha = parsed.pathname.split('/').pop() ?? '';
        if (init?.method === 'PUT') {
          uploads += 1;
          if (uploadFails) return json(503, { code: 'UNAVAILABLE' });
          return json(200, { ok: true });
        }
        requested.push(sha);
        if (sha === firstSha) {
          // 首个下载挂起：模拟 clear() 时仍在途的请求。
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return new Response(first);
        }
        if (sha === secondSha) return new Response(second);
        if (sha === laterSha) return new Response(later);
        return json(404, { code: 'NOT_FOUND' });
      }),
      files,
    });

    queue.enqueueDownload({ sha256: firstSha, storagePath: 'clear-a.webp', thumbnailPath: null });
    queue.enqueueDownload({ sha256: secondSha, storagePath: 'clear-b.webp', thumbnailPath: null });
    const running = queue.drain();
    await waitFor(() => releaseFirst !== null, '首个下载请求进入在途');

    queue.clear();
    expect(queue.pending).toBe(0);
    expect(queue.nextRetryDelay()).toBeNull();

    releaseFirst!();
    await running;
    // 在途请求可以完成，但同批后续任务不再发起请求。
    expect(requested).toEqual([firstSha]);
    expect(queue.pending).toBe(0);

    // clear 之后新入队的任务不受旧 run 的 finally 影响，可以立即处理。
    queue.enqueueDownload({ sha256: laterSha, storagePath: 'clear-c.webp', thumbnailPath: null });
    const resumed = await queue.drain();
    expect(resumed).toMatchObject({ downloaded: 1, failed: 0 });
    expect(requested).toEqual([firstSha, laterSha]);
    expect(queue.pending).toBe(0);
    expect((await files.readFile({ path: 'clear-c.webp' })).data).toEqual(later);

    // 上传退避中的任务在 clear 后不得重新入队。
    await files.writeFile({ path: 'clear-upload.webp', data: later });
    queue.enqueueUpload({
      sha256: laterSha,
      storagePath: 'clear-upload.webp',
      thumbnailPath: null,
    });
    const failed = await queue.drain();
    expect(failed).toMatchObject({ failed: 1 });
    expect(queue.pending).toBe(1);
    expect(uploads).toBe(1);

    queue.clear();
    expect(queue.pending).toBe(0);
    expect(queue.nextRetryDelay()).toBeNull();
    await queue.drain();
    expect(uploads).toBe(1);
    expect(queue.pending).toBe(0);
  });

  it('下载请求在途时 clear()，响应返回后旧代际字节不落盘', async () => {
    const inner = createMemoryUploadsFiles();
    const { files, writeCalls } = countingFiles(inner);
    const inflight = new Uint8Array([1, 2, 3, 4]);
    const later = new Uint8Array([5, 6, 7]);
    const inflightSha = await sha256Hex(inflight);
    const laterSha = await sha256Hex(later);
    let releaseInflight: (() => void) | null = null;

    const queue = createImageSyncQueue({
      http: client(async (url) => {
        const sha = new URL(url).pathname.split('/').pop() ?? '';
        if (sha === inflightSha) {
          await new Promise<void>((resolve) => {
            releaseInflight = resolve;
          });
          return new Response(inflight);
        }
        return new Response(later);
      }),
      files,
    });

    queue.enqueueDownload({
      sha256: inflightSha,
      storagePath: 'inflight.webp',
      thumbnailPath: null,
    });
    const running = queue.drain();
    await waitFor(() => releaseInflight !== null, '下载请求进入在途');

    queue.clear();
    expect(queue.pending).toBe(0);
    expect(queue.nextRetryDelay()).toBeNull();

    releaseInflight!();
    await running;

    // 旧代际的在途字节绝不落盘。
    expect(writeCalls).toEqual([]);
    expect(await inner.readFile({ path: 'inflight.webp' })).toEqual({ data: null });
    expect(queue.pending).toBe(0);
    expect(queue.nextRetryDelay()).toBeNull();

    // clear 之后新入队的任务照常下载写盘，证明代际/在途状态没有卡死。
    queue.enqueueDownload({
      sha256: laterSha,
      storagePath: 'after-clear.webp',
      thumbnailPath: null,
    });
    const resumed = await queue.drain();
    expect(resumed).toMatchObject({ downloaded: 1, failed: 0 });
    expect(writeCalls).toEqual(['after-clear.webp']);
    expect((await inner.readFile({ path: 'after-clear.webp' })).data).toEqual(later);
    expect(queue.pending).toBe(0);
    expect(queue.nextRetryDelay()).toBeNull();
  });
});

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待超时：${label}`);
}

interface HarnessOptions {
  readonly database: DatabaseHandle;
  readonly files: ReturnType<typeof createMemoryUploadsFiles>;
  readonly fetchImpl: SyncFetch;
  readonly clock: Clock;
  readonly timers: ReturnType<typeof capturingTimers>;
}

function createHarness({ database, files, fetchImpl, clock, timers }: HarnessOptions) {
  const security = createMemoryAppSecurity(() => clock.value);
  const engine = createSyncEngine({
    getDatabase: async () => database,
    security,
    fetch: async (url, init) => {
      if (new URL(url).pathname === '/api/sync/ws-ticket') {
        return json(201, { ticket: 'fixture' });
      }
      return fetchImpl(url, init);
    },
    files,
    now: () => new Date(clock.value),
    timers,
    deviceId: () => 'device-test',
    events: () => undefined,
    // 已连接状态的 socket stub，避免 WS 重连定时器混入图片重试断言。
    socketFactory: () => ({
      readyState: 1,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: () => undefined,
      close: () => undefined,
    }),
  });
  return { engine, security };
}

describe('引擎图片登记与重试', () => {
  it('拉取新 UploadAsset 时图片 503 不再紧循环，恢复后下一次同步补齐主图与缩略图', async () => {
    const database = await openMemoryDatabase();
    await bindRow(database);
    const files = createMemoryUploadsFiles();
    const main = new Uint8Array([1, 2, 3, 4]);
    const thumb = new Uint8Array([9, 9]);
    const mainSha = await sha256Hex(main);
    const thumbSha = await sha256Hex(thumb);
    const clock: Clock = { value: NOW.getTime() };
    const timers = capturingTimers();
    let imageGets = 0;
    let failing = true;

    const { engine, security } = createHarness({
      database,
      files,
      clock,
      timers,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/sync/pull') {
          const after = Number(parsed.searchParams.get('after') ?? 0);
          if (after > 0)
            return json(200, { epoch: EPOCH, entries: [], nextSeq: 1, hasMore: false });
          return json(200, {
            epoch: EPOCH,
            entries: [
              {
                seq: 1,
                changes: [
                  uploadAssetRow({
                    id: 'asset-1',
                    sha256: mainSha,
                    storagePath: 'main.webp',
                    thumbnailPath: 'thumb.webp',
                  }),
                ],
              },
            ],
            nextSeq: 1,
            hasMore: false,
          });
        }
        if (parsed.pathname.startsWith('/api/sync/images/')) {
          imageGets += 1;
          if (failing) return json(503, { code: 'UNAVAILABLE' });
          const variant = parsed.searchParams.get('variant');
          if (variant === 'thumb') {
            return new Response(thumb, { headers: { 'x-content-sha256': thumbSha } });
          }
          return new Response(main);
        }
        return json(404, { code: 'NOT_FOUND' });
      },
    });
    await security.setMemberToken({ memberToken: 'tok' });

    try {
      await engine.syncOnce();
      // 主图 + 缩略图各一次，无零延迟紧循环。
      expect(imageGets).toBe(2);
      expect(engine.images.pending).toBe(2);
      expect(engine.images.nextRetryDelay()).not.toBeNull();
      expect(await files.listFiles({})).toEqual({ paths: [] });
      expect(await engine.status()).toMatchObject({ phase: 'ok' });

      failing = false;
      clock.value += 2_000;
      await engine.syncOnce();

      expect(await files.statFile({ path: 'main.webp' })).toMatchObject({
        exists: true,
        sha256: mainSha,
      });
      expect(await files.statFile({ path: 'thumb.webp' })).toMatchObject({
        exists: true,
        sha256: thumbSha,
      });
      expect(engine.images.pending).toBe(0);
      expect(imageGets).toBe(4);
    } finally {
      engine.stop();
      await database.close();
    }
  });

  it('延迟任务只安排一个重试定时器，回调触发后按退避重试', async () => {
    const database = await openMemoryDatabase();
    await bindRow(database);
    const files = createMemoryUploadsFiles();
    const bytes = new Uint8Array([5, 6, 7]);
    const sha256 = await sha256Hex(bytes);
    const clock: Clock = { value: NOW.getTime() };
    const timers = capturingTimers();
    let failing = true;
    let gets = 0;

    const { engine, security } = createHarness({
      database,
      files,
      clock,
      timers,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/sync/pull') {
          return json(200, { epoch: EPOCH, entries: [], nextSeq: 0, hasMore: false });
        }
        if (parsed.pathname.startsWith('/api/sync/images/')) {
          gets += 1;
          if (failing) return json(503, { code: 'UNAVAILABLE' });
          return new Response(bytes);
        }
        return json(404, { code: 'NOT_FOUND' });
      },
    });
    await security.setMemberToken({ memberToken: 'tok' });
    await database.withWriteTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO "UploadAsset" ("id","filename","storagePath","thumbnailPath","mimeType","sizeBytes","sha256","updatedAt")
         VALUES (?,?,?,?,?,?,?,?)`,
        [
          'asset-2',
          'asset-2.webp',
          'main-2.webp',
          null,
          'image/webp',
          3,
          sha256,
          NOW.toISOString(),
        ],
      );
    });

    try {
      engine.start();
      await engine.wake();
      expect(gets).toBe(1);
      expect(timers.scheduled.map((entry) => entry.ms)).toEqual([1_000]);

      // 未到期前再次同步不能重复请求，也不能叠加定时器。
      await engine.syncOnce();
      expect(gets).toBe(1);
      expect(timers.scheduled).toHaveLength(1);

      failing = false;
      clock.value += 1_000;
      timers.scheduled[0]?.callback();
      await expect
        .poll(async () => (await files.statFile({ path: 'main-2.webp' })).exists, { timeout: 5000 })
        .toBe(true);
      expect(gets).toBe(2);
      expect(engine.images.pending).toBe(0);
    } finally {
      engine.stop();
      await database.close();
    }
  });

  it('跨重启用同一数据库文件扫描账本补齐丢失的图片队列', async () => {
    const temp = createTempDatabasePath('image-retry');
    const files = createMemoryUploadsFiles();
    const main = new Uint8Array([3, 1, 4, 1, 5]);
    const thumb = new Uint8Array([2, 7]);
    const mainSha = await sha256Hex(main);
    const thumbSha = await sha256Hex(thumb);
    const clock: Clock = { value: NOW.getTime() };
    const timers = capturingTimers();
    const security = createMemoryAppSecurity(() => clock.value);
    await security.setMemberToken({ memberToken: 'tok' });

    const open = async () => {
      const handle = await openDatabase({
        driver: createNodeSqliteDriver({ path: temp.path }),
        now: () => NOW,
      });
      await handle.setEpoch(EPOCH);
      return handle;
    };

    let firstDatabase: DatabaseHandle | null = await open();
    let secondDatabase: DatabaseHandle | null = null;
    let secondEngine: ReturnType<typeof createSyncEngine> | null = null;
    try {
      await bindRow(firstDatabase);
      const failing = true;
      let imageGets = 0;
      const fetchImpl: SyncFetch = async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/sync/pull') {
          const after = Number(parsed.searchParams.get('after') ?? 0);
          if (after > 0)
            return json(200, { epoch: EPOCH, entries: [], nextSeq: 1, hasMore: false });
          return json(200, {
            epoch: EPOCH,
            entries: [
              {
                seq: 1,
                changes: [
                  uploadAssetRow({
                    id: 'asset-3',
                    sha256: mainSha,
                    storagePath: 'main-3.webp',
                    thumbnailPath: 'thumb-3.webp',
                  }),
                ],
              },
            ],
            nextSeq: 1,
            hasMore: false,
          });
        }
        if (parsed.pathname.startsWith('/api/sync/images/')) {
          imageGets += 1;
          if (failing) return json(503, { code: 'UNAVAILABLE' });
          const variant = parsed.searchParams.get('variant');
          if (variant === 'thumb') {
            return new Response(thumb, { headers: { 'x-content-sha256': thumbSha } });
          }
          return new Response(main);
        }
        return json(404, { code: 'NOT_FOUND' });
      };

      const engine = createSyncEngine({
        getDatabase: async () => firstDatabase!,
        security,
        fetch: fetchImpl,
        files,
        now: () => new Date(clock.value),
        timers,
        deviceId: () => 'device-test',
        events: () => undefined,
      });
      await engine.syncOnce();
      expect(imageGets).toBe(2);
      expect(engine.images.pending).toBe(2);
      expect(await files.listFiles({})).toEqual({ paths: [] });
      engine.stop();
      await firstDatabase.close();
      firstDatabase = null;

      // 模拟重启：同一数据库文件、同一批本地文件，内存队列丢失。
      secondDatabase = await open();
      secondEngine = createSyncEngine({
        getDatabase: async () => secondDatabase!,
        security,
        fetch: async (url) => {
          const parsed = new URL(url);
          if (parsed.pathname === '/api/sync/pull') {
            return json(200, { epoch: EPOCH, entries: [], nextSeq: 1, hasMore: false });
          }
          if (parsed.pathname.startsWith('/api/sync/images/')) {
            const variant = parsed.searchParams.get('variant');
            if (variant === 'thumb') {
              return new Response(thumb, { headers: { 'x-content-sha256': thumbSha } });
            }
            return new Response(main);
          }
          return json(404, { code: 'NOT_FOUND' });
        },
        files,
        now: () => new Date(clock.value),
        timers,
        deviceId: () => 'device-test',
        events: () => undefined,
      });
      await secondEngine.syncOnce();

      expect(await files.statFile({ path: 'main-3.webp' })).toMatchObject({
        exists: true,
        sha256: mainSha,
      });
      expect(await files.statFile({ path: 'thumb-3.webp' })).toMatchObject({
        exists: true,
        sha256: thumbSha,
      });
      expect(secondEngine.images.pending).toBe(0);
    } finally {
      secondEngine?.stop();
      await firstDatabase?.close();
      await secondDatabase?.close();
      temp.cleanup();
    }
  });

  it('clear() 清空引擎图片队列，leave() 后不残留任务与重试定时器', async () => {
    const database = await openMemoryDatabase();
    await bindRow(database);
    const files = createMemoryUploadsFiles();
    const bytes = new Uint8Array([7, 7, 7]);
    const sha256 = await sha256Hex(bytes);
    const clock: Clock = { value: NOW.getTime() };
    const timers = capturingTimers();
    let gets = 0;

    const { engine, security } = createHarness({
      database,
      files,
      clock,
      timers,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/sync/pull') {
          return json(200, { epoch: EPOCH, entries: [], nextSeq: 0, hasMore: false });
        }
        if (parsed.pathname.startsWith('/api/sync/images/')) {
          gets += 1;
          return json(503, { code: 'UNAVAILABLE' });
        }
        return json(404, { code: 'NOT_FOUND' });
      },
    });
    await security.setMemberToken({ memberToken: 'tok' });
    await insertUploadAsset(database, {
      id: 'asset-leave',
      sha256,
      storagePath: 'leave-main.webp',
      thumbnailPath: null,
    });

    try {
      engine.start();
      await engine.wake();
      expect(gets).toBe(1);
      expect(engine.images.pending).toBe(1);
      expect(engine.images.nextRetryDelay()).toBe(1_000);
      expect(timers.scheduled.map((entry) => entry.ms)).toEqual([1_000]);
      const imageTimer = timers.scheduled[0];

      await engine.leave();

      expect(engine.images.pending).toBe(0);
      expect(engine.images.nextRetryDelay()).toBeNull();
      // 重试定时器被显式清理，旧回调也不会再拉起下载。
      expect(timers.cleared).toContain(1);
      imageTimer.callback();
      await Promise.resolve();
      expect(gets).toBe(1);
      expect(engine.images.pending).toBe(0);
      expect(engine.active).toBe(false);
    } finally {
      engine.stop();
      await database.close();
    }
  });

  it('handleEpochReset 先清空旧代际任务，再登记新快照里的缺失图片', async () => {
    const database = await openMemoryDatabase();
    await database.setEpoch(1);
    await bindRow(database);
    const inner = createMemoryUploadsFiles();
    const { files, statCalls } = countingFiles(inner);
    const next = new Uint8Array([6, 6, 6]);
    const nextSha = await sha256Hex(next);
    const stale = new Uint8Array([8, 8, 8]);
    const staleSha = await sha256Hex(stale);
    const clock: Clock = { value: NOW.getTime() };
    const timers = capturingTimers();
    const requested: string[] = [];

    const { engine, security } = createHarness({
      database,
      files,
      clock,
      timers,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/sync/snapshot') {
          // 新代际快照里是新代际的图片：主图与缩略图都需下载。
          return json(200, {
            epoch: 2,
            seq: 9,
            rows: [
              {
                table: 'UploadAsset',
                id: 'asset-next',
                row: {
                  id: 'asset-next',
                  filename: 'next-main.webp',
                  storagePath: 'next-main.webp',
                  thumbnailPath: 'next-thumb.webp',
                  mimeType: 'image/webp',
                  sizeBytes: next.byteLength,
                  sha256: nextSha,
                  width: null,
                  height: null,
                  recipeId: null,
                  storeId: null,
                  mealRecordId: null,
                  deletedAt: null,
                  createdAt: NOW.toISOString(),
                  updatedAt: NOW.toISOString(),
                },
              },
            ],
            nextCursor: null,
            isEmpty: false,
          });
        }
        if (parsed.pathname === '/api/sync/pull') {
          return json(200, { epoch: 2, entries: [], nextSeq: 9, hasMore: false });
        }
        if (parsed.pathname.startsWith('/api/sync/images/')) {
          const variant = parsed.searchParams.get('variant');
          requested.push(`${parsed.pathname.split('/').pop()}:${variant}`);
          if (variant === 'thumb') {
            return new Response(next, { headers: { 'x-content-sha256': nextSha } });
          }
          return new Response(next);
        }
        return json(404, { code: 'NOT_FOUND' });
      },
    });
    await security.setMemberToken({ memberToken: 'tok' });

    // 旧代际残留的任务：切代际后必须消失，且不得再被请求。
    engine.images.enqueueDownload({
      sha256: staleSha,
      storagePath: 'stale.webp',
      thumbnailPath: null,
    });
    expect(engine.images.pending).toBe(1);
    statCalls.length = 0;

    try {
      await engine.handleEpochReset(2);
      // 只下载新代际快照里的未落盘图片（缩略图先于主图）。
      await expect.poll(() => requested.length, { timeout: 5000 }).toBe(2);
      expect(requested).toEqual([`${nextSha}:thumb`, `${nextSha}:main`]);
      expect(requested).not.toContain(`${staleSha}:main`);
      // 只对缺失任务 statFile，旧代际任务从未被探测。
      expect(statCalls).toEqual(['next-thumb.webp', 'next-main.webp']);
      expect(statCalls).not.toContain('stale.webp');
      expect(engine.images.pending).toBe(0);
      expect(engine.images.nextRetryDelay()).toBeNull();
    } finally {
      engine.stop();
      await database.close();
    }
  });

  it('增量检查只对缺失图片入队：已落盘图片零 statFile，重复同步计数不增长', async () => {
    const database = await openMemoryDatabase();
    await bindRow(database);
    const inner = createMemoryUploadsFiles();
    const { files, statCalls } = countingFiles(inner);
    const kept = new Uint8Array([2, 2]);
    const keptSha = await sha256Hex(kept);
    const fetched = new Uint8Array([3, 3, 3]);
    const fetchedSha = await sha256Hex(fetched);
    const clock: Clock = { value: NOW.getTime() };
    const timers = capturingTimers();
    const requested: string[] = [];

    await inner.writeFile({ path: 'kept-main.webp', data: kept });
    await inner.writeFile({ path: 'kept-thumb.webp', data: kept });
    await insertUploadAsset(database, {
      id: 'asset-kept',
      sha256: keptSha,
      storagePath: 'kept-main.webp',
      thumbnailPath: 'kept-thumb.webp',
    });
    await insertUploadAsset(database, {
      id: 'asset-fetched',
      sha256: fetchedSha,
      storagePath: 'fetched-main.webp',
      thumbnailPath: null,
    });

    const { engine, security } = createHarness({
      database,
      files,
      clock,
      timers,
      fetchImpl: async (url, init) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/sync/push') {
          return json(200, { acceptedOperationIds: [], rejected: [], acknowledgements: [] });
        }
        if (parsed.pathname === '/api/sync/pull') {
          return json(200, { epoch: EPOCH, entries: [], nextSeq: 0, hasMore: false });
        }
        if (parsed.pathname.startsWith('/api/sync/images/')) {
          expect(init?.method ?? 'GET').toBe('GET');
          requested.push(parsed.pathname.split('/').pop() ?? '');
          return new Response(fetched);
        }
        return json(404, { code: 'NOT_FOUND' });
      },
    });
    await security.setMemberToken({ memberToken: 'tok' });

    try {
      await engine.syncOnce();
      expect(requested).toEqual([fetchedSha]);
      expect(engine.images.pending).toBe(0);
      expect(await files.readFile({ path: 'fetched-main.webp' })).toMatchObject({ data: fetched });
      // statFile 只会来自缺失任务的下载路径，已落盘的主图/缩略图从未被探测。
      expect(statCalls).toEqual(['fetched-main.webp']);
      expect(statCalls).not.toContain('kept-main.webp');
      expect(statCalls).not.toContain('kept-thumb.webp');

      const before = statCalls.length;
      await engine.syncOnce();
      expect(statCalls.length).toBe(before);
      expect(requested).toEqual([fetchedSha]);
      expect(engine.images.pending).toBe(0);
    } finally {
      engine.stop();
      await database.close();
    }
  });
});
