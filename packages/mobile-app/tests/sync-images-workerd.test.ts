/**
 * 图片队列 AC3 真实 workerd + 双端独立 SQLite 收口：
 *
 * a. 馆主上传图片后成员下载落盘；再次同步时已落盘图片不再逐个 `statFile`
 *    （增量检查只对账本里缺失的图片入队），且内容仍与云端一致。
 * b. 成员队列里残留待重试/待下载任务时 `leave()`：队列归零、无重试定时器、
 *    绑定被清除，旧家庭任务不会带入新会话。
 */
import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { startWorkerd, type WorkerdHarness } from '../../cloud-worker/test/run-workerd';
import { BOOTSTRAP_SECRET, invite, ORIGIN } from '../../cloud-worker/test/household-support';
import { openDatabase } from '../src/db/database';
import { registerDomainRoutes } from '../src/local-api/domains';
import { createLocalApiRouter } from '../src/local-api/router';
import { createMemoryAppSecurity } from '../src/native/app-security';
import { createMemoryUploadsFiles } from '../src/native/upload-files';
import { createSyncEngine } from '../src/sync/engine';
import type { SocketLike } from '../src/sync/ws';
import { createNodeSqliteDriver, createTempDatabasePath } from './helpers/node-sqlite-driver';

type Device = Awaited<ReturnType<typeof createDevice>>;

let harness: { runtime: WorkerdHarness; devices: Device[] } | null = null;

afterEach(async () => {
  if (!harness) return;
  const current = harness;
  harness = null;
  for (const device of current.devices) device.engine.stop();
  for (const device of current.devices) {
    for (const socket of device.sockets) {
      if (socket.readyState === WebSocket.CLOSED) continue;
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 5_000);
        socket.addEventListener(
          'close',
          () => {
            clearTimeout(timeout);
            resolve();
          },
          { once: true },
        );
        try {
          socket.close(1000);
        } catch {
          // 已关闭的连接重复 close 无副作用。
        }
      });
    }
  }
  for (const device of current.devices) {
    await device.database.close();
    device.cleanup();
  }
  await current.runtime.dispose();
});

async function createCloud(): Promise<WorkerdHarness> {
  return startWorkerd(new URL('../../cloud-worker/test/workerd-entry.ts', import.meta.url), {
    bindings: { OWNER_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
  });
}

async function createDevice(runtime: WorkerdHarness, name: string) {
  const target = createTempDatabasePath(`images-${name}`);
  const database = await openDatabase({
    driver: createNodeSqliteDriver({ path: target.path }),
  });
  const security = createMemoryAppSecurity();
  const inner = createMemoryUploadsFiles();
  // 包装 statFile：断言增量检查不会为已落盘图片逐个探测。
  const statCalls: string[] = [];
  const files = {
    ...inner,
    async statFile(options: { path: string }) {
      statCalls.push(options.path);
      return inner.statFile(options);
    },
  };
  const sockets: WebSocket[] = [];
  const { port } = new URL((await runtime.mf.ready).href);
  const engine = createSyncEngine({
    getDatabase: async () => database,
    security,
    files,
    deviceId: () => name,
    snapshotPageSize: 2,
    fetch: async (input, init) => runtime.dispatchFetch(input, init),
    socketFactory(cloudUrl) {
      const url = new URL(cloudUrl);
      const actual = new WebSocket(`ws://127.0.0.1:${port}${url.pathname}${url.search}`);
      sockets.push(actual);
      const socket: SocketLike = {
        get readyState() {
          return actual.readyState;
        },
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data) => actual.send(data),
        close: (code, reason) => actual.close(code, reason),
      };
      actual.addEventListener('message', (event) => socket.onmessage?.(event));
      actual.addEventListener('close', (event) => socket.onclose?.(event));
      actual.addEventListener('error', (event) => socket.onerror?.(event));
      return socket;
    },
  });
  const router = createLocalApiRouter({
    readGateState: () => ({ pinRequired: false, pendingWipe: false }),
  });
  registerDomainRoutes(router, async () => database, undefined, engine);

  async function local<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await router.handle(
      new Request(`https://localhost/api/v1${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
    );
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result.data as T;
  }

  async function token(): Promise<string> {
    const { memberToken } = await security.getMemberToken();
    if (!memberToken) throw new Error('device is unbound');
    return memberToken;
  }

  await local('/settings');
  return {
    name,
    database,
    engine,
    files,
    statCalls,
    sockets,
    local,
    token,
    cleanup: target.cleanup,
  };
}

async function setupPair() {
  const runtime = await createCloud();
  const created: Device[] = [];
  const push = <T extends Device>(device: T): T => {
    created.push(device);
    return device;
  };
  harness = { runtime, devices: created };
  const owner = push(await createDevice(runtime, 'owner'));
  const member = push(await createDevice(runtime, 'member'));
  await owner.engine.initOwner(
    { bootstrapSecret: BOOTSTRAP_SECRET, nickname: '馆主' },
    { origin: ORIGIN },
  );
  const { inviteCode } = await invite(runtime, await owner.token());
  await member.engine.join({ inviteCode, nickname: '成员' }, { origin: ORIGIN });
  owner.engine.stop();
  member.engine.stop();
  return { runtime, owner, member };
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('图片队列 AC3 收口', () => {
  it('已落盘图片不重复 statFile，内容仍正确；leave 清空队列与绑定', async () => {
    const { owner, member } = await setupPair();

    const main = new TextEncoder().encode('RIFF\0WEBP\0ac3-main-image');
    const thumb = new TextEncoder().encode('RIFF\0WEBP\0ac3-thumb-image');
    const asset = {
      sha256: sha256(main),
      storagePath: 'ac3-main.webp',
      thumbnailPath: 'ac3-thumb.webp',
    };
    await owner.files.writeFile({ path: asset.storagePath, data: main });
    await owner.files.writeFile({ path: asset.thumbnailPath, data: thumb });
    const stamp = new Date().toISOString();
    await owner.database.withWriteTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO "UploadAsset"
           ("id","filename","storagePath","thumbnailPath","mimeType","sizeBytes","sha256","createdAt","updatedAt")
         VALUES (?, ?, ?, ?, 'image/webp', ?, ?, ?, ?)`,
        [
          'ac3-photo',
          asset.storagePath,
          asset.storagePath,
          asset.thumbnailPath,
          main.byteLength,
          asset.sha256,
          stamp,
          stamp,
        ],
      );
      await tx.enqueue({
        opId: 'ac3-photo-upload',
        entity: 'UploadAsset',
        entityId: 'ac3-photo',
        kind: 'upsert',
        baseVersion: null,
        payload: {
          id: 'ac3-photo',
          filename: asset.storagePath,
          storagePath: asset.storagePath,
          thumbnailPath: asset.thumbnailPath,
          mimeType: 'image/webp',
          sizeBytes: main.byteLength,
          sha256: asset.sha256,
          width: null,
          height: null,
          recipeId: null,
          storeId: null,
          mealRecordId: null,
          deletedAt: null,
          createdAt: stamp,
          updatedAt: stamp,
        },
      });
    });
    await owner.engine.syncOnce();

    // 成员首次同步：拉取账本后下载主图与缩略图。
    await member.engine.syncOnce();
    expect(await member.files.readFile({ path: asset.storagePath })).toMatchObject({
      data: main,
    });
    expect(await member.files.readFile({ path: asset.thumbnailPath })).toMatchObject({
      data: thumb,
    });
    expect(sha256((await member.files.readFile({ path: asset.storagePath })).data!)).toBe(
      asset.sha256,
    );
    expect(member.engine.images.pending).toBe(0);
    const statsAfterDownload = [...member.statCalls];

    // 再次同步：图片已落盘，增量检查只查一次本地清单，不再逐个 statFile。
    await member.engine.syncOnce();
    expect(member.statCalls).toEqual(statsAfterDownload);
    expect(member.engine.images.pending).toBe(0);
    expect(await member.files.readFile({ path: asset.storagePath })).toMatchObject({
      data: main,
    });

    // 残留任务：合法 64 位 hex 但云端不存在的资源。
    member.engine.images.enqueueDownload({
      sha256: 'a'.repeat(64),
      storagePath: 'ac3-ghost.webp',
      thumbnailPath: null,
    });
    expect(member.engine.images.pending).toBe(1);

    await member.engine.leave();
    expect(member.engine.images.pending).toBe(0);
    expect(member.engine.images.nextRetryDelay()).toBeNull();
    expect(await member.engine.status()).toMatchObject({ bound: false });
    expect(await member.engine.http.context()).toBeNull();
  }, 90_000);
});
