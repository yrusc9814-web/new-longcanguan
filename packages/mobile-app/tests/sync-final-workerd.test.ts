/**
 * AC1②/AC2 端到端收口（真实 workerd + 双端独立 SQLite）：
 *
 * a. 成员 `pushBatchSize=1`，被拒链的跨批次后继（PLAN_COMPLETE 复活的 MealRecord）
 *    由 `successorRoots` 提前告知服务端，409 权威集合覆盖该副根；后续推送不再出现
 *    Op2，发件箱清零且两端 27 表逐列一致。
 * b. 成员离线新建排餐 + 改期既有排餐占住云端权威槽位：pull 不报外键/唯一索引错、
 *    本地待推排餐与发件箱完整保留；push 后收到 PLAN_SLOT_CONFLICT、本地新建回滚、
 *    改期计划回到原槽位、权威排餐落地，两端收敛一致。
 * c. 双端离线各自完成同一排餐：先 pull 不得撞 `MealRecord.sourceMealPlanId` 唯一索引，
 *    随后 push 冲突收敛，最终记录与对端一致。
 * d. epoch 2 全库恢复基线 + 跨页多版本历史下触发 dependency 排餐占槽收敛：游标不回退、
 *    高版本实体不跨页退化、基线外键关联零丢失，27 表最终一致。
 */
import { createHash } from 'node:crypto';

import { HOUSEHOLD_EPOCH_HEADER, SYNC_SNAPSHOT_TABLES } from '@dafan/shared/sync';
import { afterEach, describe, expect, it } from 'vitest';

import { startWorkerd, type WorkerdHarness } from '../../cloud-worker/test/run-workerd';
import {
  auth,
  BOOTSTRAP_SECRET,
  call,
  invite,
  ORIGIN,
} from '../../cloud-worker/test/household-support';
import { openDatabase, type DatabaseHandle } from '../src/db/database';
import { registerDomainRoutes } from '../src/local-api/domains';
import { createLocalApiRouter } from '../src/local-api/router';
import { createMemoryAppSecurity } from '../src/native/app-security';
import { createMemoryUploadsFiles } from '../src/native/upload-files';
import { createSyncEngine } from '../src/sync/engine';
import type { SocketLike } from '../src/sync/ws';
import { createNodeSqliteDriver, createTempDatabasePath } from './helpers/node-sqlite-driver';

interface PushRecord {
  readonly operations: readonly string[];
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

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

async function createDevice(
  runtime: WorkerdHarness,
  name: string,
  options: {
    readonly pushBatchSize?: number;
    /** 测试注入：给真实 409 响应补上跨聚合权威副根（模拟服务端外键闭包）。 */
    readonly augmentRejection?: (body: Record<string, unknown>) => Record<string, unknown> | null;
  } = {},
) {
  const target = createTempDatabasePath(`final-${name}`);
  const database = await openDatabase({
    driver: createNodeSqliteDriver({ path: target.path }),
  });
  const security = createMemoryAppSecurity();
  const files = createMemoryUploadsFiles();
  const events: { name: string; detail: unknown }[] = [];
  const pushes: PushRecord[] = [];
  const sockets: WebSocket[] = [];
  const { port } = new URL((await runtime.mf.ready).href);
  const engine = createSyncEngine({
    getDatabase: async () => database,
    security,
    files,
    events: (type, detail) => events.push({ name: type, detail }),
    deviceId: () => name,
    snapshotPageSize: 2,
    pushBatchSize: options.pushBatchSize,
    fetch: async (input, init) => {
      const response = await runtime.dispatchFetch(input, init);
      if (new URL(input).pathname === '/api/sync/push') {
        const sent = JSON.parse(String(init?.body ?? '{}')) as { operations?: { id: string }[] };
        let body: Record<string, unknown> | null = null;
        try {
          body = (await response.clone().json()) as Record<string, unknown>;
        } catch {
          body = null;
        }
        const augmented =
          body && response.status === 409 ? (options.augmentRejection?.(body) ?? null) : null;
        const recorded = augmented ?? body;
        pushes.push({
          operations: (sent.operations ?? []).map((operation) => operation.id),
          status: response.status,
          body: recorded,
        });
        if (augmented) {
          return new Response(JSON.stringify(augmented), {
            status: response.status,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return response;
    },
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
  await local('/shopping-lists?status=ACTIVE');
  return {
    name,
    database,
    engine,
    files,
    events,
    pushes,
    sockets,
    local,
    token,
    cleanup: target.cleanup,
  };
}

async function rows(database: DatabaseHandle, table: string) {
  return database.query<Record<string, unknown>>(`SELECT * FROM "${table}" ORDER BY "id"`);
}

async function noOutbox(database: DatabaseHandle) {
  expect(await database.query('SELECT opId FROM sync_outbox')).toEqual([]);
}

async function expectAligned(left: DatabaseHandle, right: DatabaseHandle) {
  for (const table of SYNC_SNAPSHOT_TABLES) {
    expect(await rows(left, table), table).toEqual(await rows(right, table));
  }
}

function rejectedCodes(device: Device): string[] {
  return device.pushes.flatMap(({ body }) =>
    ((body?.rejected as { code: string }[] | undefined) ?? []).map(({ code }) => code),
  );
}

async function setupPair(
  memberOptions: {
    readonly pushBatchSize?: number;
    readonly augmentRejection?: (body: Record<string, unknown>) => Record<string, unknown> | null;
  } = {},
) {
  const runtime = await createCloud();
  const created: Device[] = [];
  const push = <T extends Device>(device: T): T => {
    created.push(device);
    return device;
  };
  harness = { runtime, devices: created };
  const owner = push(await createDevice(runtime, 'owner'));
  const member = push(await createDevice(runtime, 'member', memberOptions));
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

describe('同步收口：跨批次断链与排餐槽位', () => {
  it('pushBatchSize=1 时被拒链的跨批次 PLAN_COMPLETE 副根随 409 完整恢复', async () => {
    const { owner, member } = await setupPair({ pushBatchSize: 1 });

    const plan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-04-01',
      mealType: 'DINNER',
      dinerCount: 1,
      title: '收口排餐',
      items: [{ itemType: 'CUSTOM', customName: '米饭' }],
    });
    await owner.engine.syncOnce();
    await member.engine.pullNow();
    // 先完成再撤销：本地留下软删草稿记录，成员随后的完成会复活它（副根）。
    await owner.local(`/plans/${plan.id}/complete`, 'POST', { version: 1 });
    await owner.engine.syncOnce();
    await member.engine.pullNow();
    await owner.local(`/plans/${plan.id}/uncomplete`, 'POST', { version: 2 });
    await owner.engine.syncOnce();
    await member.engine.pullNow();

    const record = (await rows(member.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === plan.id,
    )!;
    expect(record.deletedAt).toBeTruthy();
    member.pushes.length = 0;

    // 成员离线：改排餐（Op1）+ 完成排餐（Op2 复活该草稿记录）。
    await member.local(`/plans/${plan.id}`, 'PUT', {
      version: 3,
      title: '成员离线排餐',
    });
    await member.local(`/plans/${plan.id}/complete`, 'POST', { version: 4 });
    const queued = await member.database.query<{ opId: string }>(
      'SELECT "opId" FROM sync_outbox ORDER BY rowid',
    );
    expect(queued).toHaveLength(2);
    const [op1, op2] = queued.map(({ opId }) => opId);

    // 馆主抢先推进该计划：改标题上云（服务端 v4）。
    await owner.local(`/plans/${plan.id}`, 'PUT', { version: 3, title: '馆主权威排餐' });
    await owner.engine.syncOnce();
    await noOutbox(owner.database);

    await member.engine.syncOnce();

    // 第一批只含 Op1（batchSize=1）；Op1 冲突后整链被丢弃，Op2 绝不再推送。
    expect(member.pushes[0]!.operations).toEqual([op1]);
    expect(member.pushes[0]!.status).toBe(409);
    expect(rejectedCodes(member)).toEqual(['VERSION_CONFLICT']);
    const sentAfterwards = member.pushes.slice(1).flatMap(({ operations }) => operations);
    expect(sentAfterwards).not.toContain(op2);
    expect(sentAfterwards).not.toContain(op1);
    // 服务端必须把跨批次 Op2 触及的既有记录交回，端侧才能恢复软删状态。
    const authoritative = (
      member.pushes[0]!.body?.rejected as
        { authoritative?: { entity: string; entityId: string }[] }[] | undefined
    )?.[0]?.authoritative;
    expect((authoritative ?? []).map((unit) => `${unit.entity}:${unit.entityId}`)).toEqual(
      expect.arrayContaining([`MealRecord:${record.id}`]),
    );

    expect((await member.engine.status()).phase).toBe('ok');
    await noOutbox(member.database);
    const restoredPlan = (await rows(member.database, 'MealPlan')).find(
      (row) => row.id === plan.id,
    )!;
    expect(restoredPlan).toMatchObject({ title: '馆主权威排餐', version: 4, status: 'PLANNED' });
    const restoredRecord = (await rows(member.database, 'MealRecord')).find(
      (row) => row.id === record.id,
    )!;
    expect(restoredRecord.deletedAt).toBeTruthy();

    await owner.engine.pullNow();
    await member.engine.pullNow();
    await expectAligned(owner.database, member.database);
  }, 120_000);

  it('槽位被本地待推排餐占据：pull 不报错，push 收到 PLAN_SLOT_CONFLICT 后收敛', async () => {
    const { owner, member } = await setupPair();

    // 成员已知的既有排餐 C 在 Z 槽位。
    const movedPlan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-05-03',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '既有排餐 C',
      items: [{ itemType: 'CUSTOM', customName: '面条' }],
    });
    await owner.engine.syncOnce();
    await member.engine.pullNow();

    // 馆主在 X、Y 两个槽位建计划并上云；成员尚不知情。
    const planX = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-05-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '馆主排餐 A1',
      items: [{ itemType: 'CUSTOM', customName: '饺子' }],
    });
    const planY = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-05-02',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '馆主排餐 A2',
      items: [{ itemType: 'CUSTOM', customName: '炒饭' }],
    });
    await owner.engine.syncOnce();
    await noOutbox(owner.database);

    // 成员离线：在 X 新建 B（pending 新建），把 C 改期到 Y（pending 改期）。
    const planB = await member.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-05-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '成员新排餐 B',
      items: [{ itemType: 'CUSTOM', customName: '粥' }],
    });
    await member.local(`/plans/${movedPlan.id}`, 'PUT', {
      planDate: '2027-05-02',
      mealType: 'LUNCH',
      version: 1,
      items: [{ itemType: 'CUSTOM', customName: '面条' }],
    });
    const queued = await member.database.query<{ opId: string }>(
      'SELECT "opId" FROM sync_outbox ORDER BY rowid',
    );
    expect(queued).toHaveLength(2);
    member.pushes.length = 0;

    // 先 pull：不得报 FOREIGN KEY / UNIQUE 错，本地 B/C 与发件箱完整保留。
    let pullError: unknown = null;
    try {
      await member.engine.pullNow();
    } catch (error) {
      pullError = error;
    }
    expect(pullError === null ? null : String(pullError)).toBeNull();
    const plansAfterPull = (await rows(member.database, 'MealPlan')).map((row) => String(row.id));
    expect(plansAfterPull.sort()).toEqual([planB.id, movedPlan.id].sort());
    expect(plansAfterPull).not.toContain(planX.id);
    expect(plansAfterPull).not.toContain(planY.id);
    expect(
      (await rows(member.database, 'MealPlan')).find((row) => row.id === movedPlan.id),
    ).toMatchObject({ planDate: '2027-05-02' });
    expect(
      await member.database.query<{ opId: string }>(
        'SELECT "opId" FROM sync_outbox ORDER BY rowid',
      ),
    ).toHaveLength(2);

    await member.engine.syncOnce();

    expect(rejectedCodes(member)).toEqual(['PLAN_SLOT_CONFLICT', 'PLAN_SLOT_CONFLICT']);
    const conflicts = member.events.filter(({ name }) => name === 'dafan:sync:plan-slot-conflict');
    expect(conflicts.map(({ detail }) => (detail as { planId: string }).planId).sort()).toEqual(
      [planB.id, movedPlan.id].sort(),
    );
    expect((await member.engine.status()).phase).toBe('ok');
    await noOutbox(member.database);

    const finalPlans = await rows(member.database, 'MealPlan');
    expect(finalPlans.map((row) => String(row.id)).sort()).toEqual(
      [movedPlan.id, planX.id, planY.id].sort(),
    );
    // 本地新建 B 被回滚移除；改期 C 未被误删并回到原槽位。
    expect(finalPlans.find((row) => row.id === planB.id)).toBeUndefined();
    expect(finalPlans.find((row) => row.id === movedPlan.id)).toMatchObject({
      planDate: '2027-05-03',
    });
    expect(
      (await rows(member.database, 'MealPlanItem')).filter(
        (row) => row.mealPlanId === movedPlan.id,
      ),
    ).toHaveLength(1);

    await owner.engine.pullNow();
    await member.engine.pullNow();
    await expectAligned(owner.database, member.database);
  }, 120_000);

  it('双端离线各自完成同一排餐：先 pull 不撞唯一索引，push 后与对端一致', async () => {
    const { owner, member } = await setupPair();

    const plan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-06-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '双端完成排餐',
      items: [{ itemType: 'CUSTOM', customName: '炒面' }],
    });
    await owner.engine.syncOnce();
    await member.engine.pullNow();
    expect(plan.id).toBeTruthy();

    // 双方离线各自完成：各自新建 sourceMealPlanId 相同的 MealRecord。
    await owner.local(`/plans/${plan.id}/complete`, 'POST', { version: 1 });
    await member.local(`/plans/${plan.id}/complete`, 'POST', { version: 1 });
    const memberRecord = (await rows(member.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === plan.id,
    )!;
    expect(memberRecord).toBeTruthy();

    await owner.engine.syncOnce();
    await noOutbox(owner.database);
    const ownerRecord = (await rows(owner.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === plan.id,
    )!;
    member.pushes.length = 0;

    // 成员先 pull：远端记录与本地记录同来源，必须跳过而不是撞唯一索引。
    let pullError: unknown = null;
    try {
      await member.engine.pullNow();
    } catch (error) {
      pullError = error;
    }
    expect(pullError === null ? null : String(pullError)).toBeNull();
    expect(
      (await rows(member.database, 'MealRecord')).filter((row) => row.sourceMealPlanId === plan.id),
    ).toHaveLength(1);

    await member.engine.syncOnce();

    expect(rejectedCodes(member)).toEqual(['VERSION_CONFLICT']);
    expect((await member.engine.status()).phase).toBe('ok');
    await noOutbox(member.database);

    const finalRecord = (await rows(member.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === plan.id,
    )!;
    expect(finalRecord).toMatchObject({
      id: ownerRecord.id,
      sourceMealPlanId: plan.id,
      deletedAt: null,
    });
    expect(await rows(member.database, 'MealRecordItem')).toEqual(
      await rows(owner.database, 'MealRecordItem'),
    );

    await owner.engine.pullNow();
    await member.engine.pullNow();
    await expectAligned(owner.database, member.database);
  }, 120_000);

  it('双端完成同一排餐且先上云记录附带照片：后上云先 pullNow 零外键错，照片关联最终对齐', async () => {
    const { owner, member } = await setupPair();

    const plan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-06-10',
      mealType: 'DINNER',
      dinerCount: 1,
      title: '照片收口排餐',
      items: [{ itemType: 'CUSTOM', customName: '米饭' }],
    });
    await owner.engine.syncOnce();
    await member.engine.pullNow();

    const main = new TextEncoder().encode('RIFF\0WEBP\0photo-record-main');
    const thumb = new TextEncoder().encode('RIFF\0WEBP\0photo-record-thumb');
    const mainSha = createHash('sha256').update(main).digest('hex');
    const storagePath = 'photo-record-main.webp';
    const thumbnailPath = 'photo-record-thumb.webp';

    // 馆主先完成并附带指向来源记录的照片后上云；成员此时尚未完成。
    await owner.local(`/plans/${plan.id}/complete`, 'POST', { version: 1 });
    const ownerRecord = (await rows(owner.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === plan.id,
    )!;
    expect(ownerRecord).toBeTruthy();
    const ownerRecordId = String(ownerRecord.id);
    await owner.files.writeFile({ path: storagePath, data: main });
    await owner.files.writeFile({ path: thumbnailPath, data: thumb });
    const stamp = new Date().toISOString();
    await owner.database.withWriteTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO "UploadAsset"
           ("id","filename","storagePath","thumbnailPath","mimeType","sizeBytes","sha256",
            "mealRecordId","createdAt","updatedAt")
         VALUES (?, ?, ?, ?, 'image/webp', ?, ?, ?, ?, ?)`,
        [
          'photo-record',
          storagePath,
          storagePath,
          thumbnailPath,
          main.byteLength,
          mainSha,
          ownerRecordId,
          stamp,
          stamp,
        ],
      );
      await tx.enqueue({
        opId: 'photo-record-upload',
        entity: 'UploadAsset',
        entityId: 'photo-record',
        kind: 'upsert',
        baseVersion: null,
        payload: {
          id: 'photo-record',
          filename: storagePath,
          storagePath,
          thumbnailPath,
          mimeType: 'image/webp',
          sizeBytes: main.byteLength,
          sha256: mainSha,
          width: null,
          height: null,
          recipeId: null,
          storeId: null,
          mealRecordId: ownerRecord.id,
          deletedAt: null,
          createdAt: stamp,
          updatedAt: stamp,
        },
      });
    });
    await owner.engine.syncOnce();
    await noOutbox(owner.database);

    // 成员离线完成同一排餐：本地记录与云端记录同来源但不同 id。
    await member.local(`/plans/${plan.id}/complete`, 'POST', { version: 1 });
    member.pushes.length = 0;

    // 先 pull：远端记录因来源计划待推被跳过，照片必须把缺失记录的 mealRecordId 摘除。
    let pullError: unknown = null;
    try {
      await member.engine.pullNow();
    } catch (error) {
      pullError = error;
    }
    expect(pullError === null ? null : String(pullError)).toBeNull();
    const pulledAsset = (await rows(member.database, 'UploadAsset')).find(
      (row) => row.id === 'photo-record',
    )!;
    expect(pulledAsset).toMatchObject({ mealRecordId: null });
    expect(
      (await rows(member.database, 'MealRecord')).filter((row) => row.sourceMealPlanId === plan.id),
    ).toHaveLength(1);

    await member.engine.syncOnce();

    expect(rejectedCodes(member)).toEqual(['VERSION_CONFLICT']);
    expect((await member.engine.status()).phase).toBe('ok');
    await noOutbox(member.database);
    const finalAsset = (await rows(member.database, 'UploadAsset')).find(
      (row) => row.id === 'photo-record',
    )!;
    expect(finalAsset).toMatchObject({ mealRecordId: ownerRecord.id });
    const finalRecord = (await rows(member.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === plan.id,
    )!;
    expect(finalRecord.id).toBe(ownerRecord.id);

    await owner.engine.pullNow();
    await member.engine.pullNow();
    await expectAligned(owner.database, member.database);
  }, 120_000);

  it('dependency 排餐撞上本地待推新建/改期占槽：先暂缓关联，真实 PLAN_SLOT_CONFLICT 后 27 表一致', async () => {
    let augment: ((body: Record<string, unknown>) => Record<string, unknown> | null) | null = null;
    const { owner, member } = await setupPair({
      augmentRejection: (body) => augment?.(body) ?? null,
    });

    const recipe = await owner.local<{ id: string }>('/recipes', 'POST', { name: '依赖收口菜谱' });
    const movedPlan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-07-03',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '既有排餐 C',
      items: [{ itemType: 'CUSTOM', customName: '面条' }],
    });
    await owner.engine.syncOnce();
    await member.engine.pullNow();

    // 馆主在 X、Y 两槽建计划：A1 完成（产生来源记录），A2 只占槽；随后推进菜谱到 v2。
    const planX = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-07-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '馆主 A1',
      items: [{ itemType: 'CUSTOM', customName: '饺子' }],
    });
    const planY = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-07-02',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '馆主 A2',
      items: [{ itemType: 'CUSTOM', customName: '炒饭' }],
    });
    await owner.local(`/plans/${planX.id}/complete`, 'POST', { version: 1 });
    await owner.local(`/recipes/${recipe.id}`, 'PUT', { name: '云端新版', version: 1 });
    await owner.engine.syncOnce();
    await noOutbox(owner.database);

    // 从馆主真实账本复制权威行：dependency 排餐 A1/A2 与普通来源记录 RA1。
    const planRows = await rows(owner.database, 'MealPlan');
    const planItemRows = await rows(owner.database, 'MealPlanItem');
    const planDinerRows = await rows(owner.database, 'MealPlanDiner');
    const recordRows = await rows(owner.database, 'MealRecord');
    const recordItemRows = await rows(owner.database, 'MealRecordItem');
    const recordDinerRows = await rows(owner.database, 'MealRecordDiner');
    const sourceRecord = recordRows.find((row) => row.sourceMealPlanId === planX.id)!;
    const planUnit = (planId: string) => ({
      entity: 'MealPlan',
      entityId: planId,
      dependency: true,
      rows: [
        { table: 'MealPlan', id: planId, row: planRows.find((row) => row.id === planId)! },
        ...planItemRows
          .filter((row) => row.mealPlanId === planId)
          .map((row) => ({ table: 'MealPlanItem', id: row.id as string, row })),
        ...planDinerRows
          .filter((row) => row.mealPlanId === planId)
          .map((row) => ({ table: 'MealPlanDiner', id: row.id as string, row })),
      ],
    });
    const recordUnit = {
      entity: 'MealRecord',
      entityId: sourceRecord.id as string,
      rows: [
        { table: 'MealRecord', id: sourceRecord.id as string, row: sourceRecord },
        ...recordItemRows
          .filter((row) => row.mealRecordId === sourceRecord.id)
          .map((row) => ({ table: 'MealRecordItem', id: row.id as string, row })),
        ...recordDinerRows
          .filter((row) => row.mealRecordId === sourceRecord.id)
          .map((row) => ({ table: 'MealRecordDiner', id: row.id as string, row })),
      ],
    };

    // 成员离线三步：改旧版菜谱（首个冲突）、新建 B@X、把 C 改期到 Y。
    await member.local(`/recipes/${recipe.id}`, 'PUT', { name: '成员旧版', version: 1 });
    const planB = await member.local<{ id: string }>('/plans', 'POST', {
      planDate: '2027-07-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '成员 B',
      items: [{ itemType: 'CUSTOM', customName: '粥' }],
    });
    await member.local(`/plans/${movedPlan.id}`, 'PUT', {
      planDate: '2027-07-02',
      mealType: 'LUNCH',
      version: 1,
    });
    const queued = await member.database.query<{ entity: string }>(
      'SELECT "entity" FROM sync_outbox ORDER BY rowid',
    );
    expect(queued.map(({ entity }) => entity)).toEqual(['Recipe', 'MealPlan', 'MealPlan']);
    member.pushes.length = 0;

    // 第一个 409 只覆盖菜谱根；补上真实服务端会通过外键闭包下发的 A1/A2/RA1 权威单元。
    let augmented = false;
    augment = (body) => {
      const rejected = body.rejected as { code: string; authoritative?: unknown[] }[] | undefined;
      if (!rejected?.[0] || rejected[0].code !== 'VERSION_CONFLICT' || augmented) return null;
      augmented = true;
      rejected[0].authoritative = [
        ...(rejected[0].authoritative ?? []),
        planUnit(planX.id),
        planUnit(planY.id),
        recordUnit,
      ];
      return body;
    };

    await member.engine.syncOnce();

    expect(augmented).toBe(true);
    expect(rejectedCodes(member)).toEqual([
      'VERSION_CONFLICT',
      'PLAN_SLOT_CONFLICT',
      'PLAN_SLOT_CONFLICT',
    ]);
    const conflicts = member.events.filter(({ name }) => name === 'dafan:sync:plan-slot-conflict');
    expect(conflicts.map(({ detail }) => (detail as { planId: string }).planId).sort()).toEqual(
      [planB.id, movedPlan.id].sort(),
    );
    expect((await member.engine.status()).phase).toBe('ok');
    await noOutbox(member.database);

    const finalPlans = await rows(member.database, 'MealPlan');
    expect(finalPlans.map((row) => String(row.id)).sort()).toEqual(
      [movedPlan.id, planX.id, planY.id].sort(),
    );
    expect(finalPlans.find((row) => row.id === planB.id)).toBeUndefined();
    // 上一轮暂置 NULL 的来源关联由游标回放恢复。
    const restoredRecord = (await rows(member.database, 'MealRecord')).find(
      (row) => row.id === sourceRecord.id,
    )!;
    expect(restoredRecord).toMatchObject({ sourceMealPlanId: planX.id });

    await owner.engine.pullNow();
    await member.engine.pullNow();
    await expectAligned(owner.database, member.database);
  }, 120_000);

  it('epoch2 基线 + 跨页多版本历史下 dependency 占槽收敛：游标不回退、关联零丢失', async () => {
    let augment: ((body: Record<string, unknown>) => Record<string, unknown> | null) | null = null;
    const { runtime, owner, member } = await setupPair({
      augmentRejection: (body) => augment?.(body) ?? null,
    });

    // 基线：已完成排餐 P（生成来源记录 R）与既有排餐 C。
    const recipe = await owner.local<{ id: string }>('/recipes', 'POST', { name: '基线菜谱 v1' });
    const baselinePlan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2028-01-05',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '基线排餐 P',
      items: [{ itemType: 'CUSTOM', customName: '米饭' }],
    });
    await owner.local(`/plans/${baselinePlan.id}/complete`, 'POST', { version: 1 });
    const movedPlan = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2028-01-07',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '既有排餐 C',
      items: [{ itemType: 'CUSTOM', customName: '面条' }],
    });
    await owner.engine.syncOnce();
    await member.engine.pullNow();
    await noOutbox(owner.database);
    const baselineRecord = (await rows(owner.database, 'MealRecord')).find(
      (row) => row.sourceMealPlanId === baselinePlan.id,
    )!;
    expect(baselineRecord.id).toBeTruthy();

    // 用馆主真实账本整库行走真实 `/api/sync/epoch-reset`，把服务端代际升到 2。
    const snapshotRows: { table: string; id: string | number; row: Record<string, unknown> }[] = [];
    for (const table of SYNC_SNAPSHOT_TABLES) {
      for (const row of await rows(owner.database, table)) {
        snapshotRows.push({ table, id: row.id as string | number, row });
      }
    }
    expect(snapshotRows.length).toBeGreaterThan(0);
    const resetResponse = await call(runtime, '/api/sync/epoch-reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auth(await owner.token()),
        [HOUSEHOLD_EPOCH_HEADER]: '1',
      },
      body: JSON.stringify({
        uploadId: 'final-epoch2-baseline',
        page: 0,
        finalize: true,
        rows: snapshotRows,
      }),
    });
    expect(resetResponse.status, await resetResponse.clone().text()).toBe(200);
    expect(await resetResponse.json()).toMatchObject({ epoch: 2, complete: true });

    await owner.engine.handleEpochReset(2);
    await member.engine.handleEpochReset(2);
    expect((await owner.engine.status()).epoch).toBe(2);
    expect((await member.engine.status()).epoch).toBe(2);
    // epoch2 全库基线里的来源关联零丢失。
    for (const device of [owner, member]) {
      expect(
        (await rows(device.database, 'MealRecord')).find((row) => row.id === baselineRecord.id),
      ).toMatchObject({ sourceMealPlanId: baselinePlan.id });
    }

    // 跨页多版本历史：210 个 Diner + Recipe v2..v4。菜谱的旧版本落在第一页，
    // 新版本落到第二页（pull limit 200），跨页顺序不得让实体版本倒退。
    for (let i = 0; i < 60; i += 1) {
      await owner.local('/diners', 'POST', { name: `分页食客-${i}` });
    }
    await owner.local(`/recipes/${recipe.id}`, 'PUT', { name: '菜谱 v2', version: 1 });
    await owner.local(`/recipes/${recipe.id}`, 'PUT', { name: '菜谱 v3', version: 2 });
    for (let i = 60; i < 210; i += 1) {
      await owner.local('/diners', 'POST', { name: `分页食客-${i}` });
    }
    await owner.local(`/recipes/${recipe.id}`, 'PUT', { name: '菜谱 v4', version: 3 });
    await owner.engine.syncOnce();
    await noOutbox(owner.database);
    expect(
      (await rows(owner.database, 'Recipe')).find((row) => row.id === recipe.id),
    ).toMatchObject({ name: '菜谱 v4', version: 4 });

    await member.engine.syncOnce();
    const beforeSeq = (await member.engine.status()).lastSeq;
    expect(beforeSeq).toBeGreaterThan(200);
    expect(await rows(member.database, 'Diner')).toHaveLength(210);
    expect(
      (await rows(member.database, 'Recipe')).find((row) => row.id === recipe.id),
    ).toMatchObject({ name: '菜谱 v4', version: 4 });

    // 馆主在 X、Y 两槽建计划：A1 完成（产生来源记录 RA1）、A2 只占槽；菜谱再进一版。
    const planX = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2028-02-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '馆主 A1',
      items: [{ itemType: 'CUSTOM', customName: '饺子' }],
    });
    const planY = await owner.local<{ id: string }>('/plans', 'POST', {
      planDate: '2028-02-02',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '馆主 A2',
      items: [{ itemType: 'CUSTOM', customName: '炒饭' }],
    });
    await owner.local(`/plans/${planX.id}/complete`, 'POST', { version: 1 });
    await owner.local(`/recipes/${recipe.id}`, 'PUT', { name: '菜谱 v5', version: 4 });
    await owner.engine.syncOnce();
    await noOutbox(owner.database);

    // 从馆主真实账本复制权威行：dependency 排餐 A1/A2 与普通来源记录 RA1。
    const planRows = await rows(owner.database, 'MealPlan');
    const planItemRows = await rows(owner.database, 'MealPlanItem');
    const planDinerRows = await rows(owner.database, 'MealPlanDiner');
    const recordRows = await rows(owner.database, 'MealRecord');
    const recordItemRows = await rows(owner.database, 'MealRecordItem');
    const recordDinerRows = await rows(owner.database, 'MealRecordDiner');
    const sourceRecord = recordRows.find((row) => row.sourceMealPlanId === planX.id)!;
    expect(sourceRecord.id).toBeTruthy();
    const planUnit = (planId: string) => ({
      entity: 'MealPlan',
      entityId: planId,
      dependency: true,
      rows: [
        { table: 'MealPlan', id: planId, row: planRows.find((row) => row.id === planId)! },
        ...planItemRows
          .filter((row) => row.mealPlanId === planId)
          .map((row) => ({ table: 'MealPlanItem', id: row.id as string, row })),
        ...planDinerRows
          .filter((row) => row.mealPlanId === planId)
          .map((row) => ({ table: 'MealPlanDiner', id: row.id as string, row })),
      ],
    });
    const recordUnit = {
      entity: 'MealRecord',
      entityId: sourceRecord.id as string,
      rows: [
        { table: 'MealRecord', id: sourceRecord.id as string, row: sourceRecord },
        ...recordItemRows
          .filter((row) => row.mealRecordId === sourceRecord.id)
          .map((row) => ({ table: 'MealRecordItem', id: row.id as string, row })),
        ...recordDinerRows
          .filter((row) => row.mealRecordId === sourceRecord.id)
          .map((row) => ({ table: 'MealRecordDiner', id: row.id as string, row })),
      ],
    };

    // 成员离线三步：改本地最新版菜谱（首个冲突）、新建 B@X、把 C 改期到 Y。
    await member.local(`/recipes/${recipe.id}`, 'PUT', { name: '成员旧版', version: 4 });
    const planB = await member.local<{ id: string }>('/plans', 'POST', {
      planDate: '2028-02-01',
      mealType: 'LUNCH',
      dinerCount: 1,
      title: '成员 B',
      items: [{ itemType: 'CUSTOM', customName: '粥' }],
    });
    await member.local(`/plans/${movedPlan.id}`, 'PUT', {
      planDate: '2028-02-02',
      mealType: 'LUNCH',
      version: 1,
    });
    expect(
      (
        await member.database.query<{ entity: string }>(
          'SELECT "entity" FROM sync_outbox ORDER BY rowid',
        )
      ).map(({ entity }) => entity),
    ).toEqual(['Recipe', 'MealPlan', 'MealPlan']);
    member.pushes.length = 0;

    // 第一个 409 只覆盖菜谱根；补上真实服务端会通过外键闭包下发的 A1/A2/RA1 权威单元。
    let augmented = false;
    augment = (body) => {
      const rejected = body.rejected as { code: string; authoritative?: unknown[] }[] | undefined;
      if (!rejected?.[0] || rejected[0].code !== 'VERSION_CONFLICT' || augmented) return null;
      augmented = true;
      rejected[0].authoritative = [
        ...(rejected[0].authoritative ?? []),
        planUnit(planX.id),
        planUnit(planY.id),
        recordUnit,
      ];
      return body;
    };

    await member.engine.syncOnce();

    expect(augmented).toBe(true);
    expect(rejectedCodes(member)).toEqual([
      'VERSION_CONFLICT',
      'PLAN_SLOT_CONFLICT',
      'PLAN_SLOT_CONFLICT',
    ]);
    const afterSeq = (await member.engine.status()).lastSeq;
    expect(afterSeq).toBeGreaterThanOrEqual(beforeSeq);
    expect(afterSeq).toBeGreaterThan(0);
    expect((await member.engine.status()).phase).toBe('ok');
    await noOutbox(member.database);

    // 高版本实体不得因暂缓回放/跨页顺序而版本倒退。
    expect(
      (await rows(member.database, 'Recipe')).find((row) => row.id === recipe.id),
    ).toMatchObject({ name: '菜谱 v5', version: 5 });
    expect(await rows(member.database, 'Diner')).toHaveLength(210);

    const finalPlans = await rows(member.database, 'MealPlan');
    expect(finalPlans.map((row) => String(row.id)).sort()).toEqual(
      [baselinePlan.id, movedPlan.id, planX.id, planY.id].sort(),
    );
    expect(finalPlans.find((row) => row.id === planB.id)).toBeUndefined();
    expect(finalPlans.find((row) => row.id === movedPlan.id)).toMatchObject({
      planDate: '2028-01-07',
    });

    const memberRecords = await rows(member.database, 'MealRecord');
    expect(memberRecords.find((row) => row.id === baselineRecord.id)).toMatchObject({
      sourceMealPlanId: baselinePlan.id,
    });
    expect(memberRecords.find((row) => row.id === sourceRecord.id)).toMatchObject({
      sourceMealPlanId: planX.id,
    });

    await owner.engine.pullNow();
    await member.engine.pullNow();
    await expectAligned(owner.database, member.database);
  }, 180_000);
});
