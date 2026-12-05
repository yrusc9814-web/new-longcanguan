/**
 * 云端重放收敛的 HTTP 级验证：
 * - 冲突 409 响应直接携带被拒聚合根的权威行（含胜出计划与子行）；
 * - `epoch-reset` 整库替换后清理失去引用的 SQLite 分块。
 */

import { HOUSEHOLD_EPOCH_HEADER } from '@dafan/shared/sync';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  auth,
  BOOTSTRAP_SECRET,
  bytes,
  call,
  imageChunkKeys,
  initOwner,
  resetHousehold,
  snapshot,
  upload,
  type Binding,
} from './household-support';
import { startWorkerd, type WorkerdHarness } from './run-workerd';

let runtime: WorkerdHarness;
let owner: Binding;

const TS = '2026-11-21T08:00:00.000Z';

beforeAll(async () => {
  runtime = await startWorkerd(new URL('./workerd-entry.ts', import.meta.url), {
    bindings: { OWNER_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
  });
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

beforeEach(async () => {
  await resetHousehold(runtime);
  owner = await initOwner(runtime);
});

function push(operations: unknown[], successorRoots?: unknown): Promise<Response> {
  return call(runtime, '/api/sync/push', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...auth(owner.token),
      [HOUSEHOLD_EPOCH_HEADER]: String(owner.epoch),
    },
    body: JSON.stringify({
      deviceId: 'device-a',
      operations,
      ...(successorRoots === undefined ? {} : { successorRoots }),
    }),
  });
}

/** 命令载荷的 `payloadHash` 必须与 DO 计算口径一致：SHA-256(JSON.stringify(payload))。 */
async function commandPayload(payload: Record<string, unknown>): Promise<{ payloadHash: string }> {
  const { createHash } = await import('node:crypto');
  return {
    payloadHash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
  };
}

function plan(id: string, items: unknown[] = []): Record<string, unknown> {
  return {
    id,
    planDate: '2026-11-21',
    mealType: 'DINNER',
    dinerCount: 1,
    status: 'PLANNED',
    notes: null,
    time: null,
    title: null,
    subtext: null,
    icon: null,
    version: 1,
    completedAt: null,
    deletedAt: null,
    createdAt: TS,
    updatedAt: TS,
    items,
    diners: [],
  };
}

function planItem(id: string, planId: string): Record<string, unknown> {
  return {
    id,
    mealPlanId: planId,
    itemType: 'CUSTOM',
    mealRole: 'MAIN',
    recipeId: null,
    storeId: null,
    customName: '番茄炒蛋',
    sortOrder: 0,
    createdAt: TS,
    updatedAt: TS,
  };
}

describe('push 冲突响应携带权威聚合行', () => {
  it('PLAN_SLOT_CONFLICT：被拒根为空、胜出计划带完整条目', async () => {
    const accepted = await push([
      {
        id: 'op-plan-a',
        entity: 'MealPlan',
        entityId: 'plan-a',
        kind: 'upsert',
        baseVersion: null,
        payload: plan('plan-a', [planItem('mpi-a', 'plan-a')]),
      },
    ]);
    expect(accepted.status).toBe(200);

    const response = await push([
      {
        id: 'op-plan-b',
        entity: 'MealPlan',
        entityId: 'plan-b',
        kind: 'upsert',
        baseVersion: null,
        payload: plan('plan-b'),
      },
    ]);
    const body = (await response.json()) as {
      rejected: {
        code: string;
        authoritative?: {
          entity: string;
          entityId: string;
          rows: { table: string; id: unknown }[];
        }[];
      }[];
    };
    expect(response.status).toBe(409);
    expect(body.rejected[0]?.code).toBe('PLAN_SLOT_CONFLICT');
    const units = body.rejected[0]?.authoritative ?? [];
    expect(units.map((unit) => `${unit.entity}:${unit.entityId}`)).toEqual([
      'MealPlan:plan-b',
      'MealPlan:plan-a',
    ]);
    expect(units[0]?.rows).toEqual([]);
    expect(units[1]?.rows.map((change) => `${change.table}:${String(change.id)}`)).toEqual([
      'MealPlan:plan-a',
      'MealPlanItem:mpi-a',
    ]);
    // 整批回滚：被拒计划不落地，胜出计划保持原样。
    const logged = (await snapshot(runtime)).syncLog.map((entry) => entry.entity_id);
    expect(logged).toContain('plan-a');
    expect(logged).not.toContain('plan-b');
  });

  it('VERSION_CONFLICT：回传服务端当前行', async () => {
    const day = { planDate: '2026-11-23' };
    const first = await push([
      {
        id: 'op-plan-1',
        entity: 'MealPlan',
        entityId: 'plan-1',
        kind: 'upsert',
        baseVersion: null,
        payload: { ...plan('plan-1'), ...day },
      },
    ]);
    expect(first.status, await first.clone().text()).toBe(200);
    const second = await push([
      {
        id: 'op-plan-2',
        entity: 'MealPlan',
        entityId: 'plan-1',
        kind: 'upsert',
        baseVersion: 1,
        payload: { ...plan('plan-1', [planItem('mpi-1', 'plan-1')]), ...day },
      },
    ]);
    expect(second.status, await second.clone().text()).toBe(200);
    const response = await push([
      {
        id: 'op-plan-3',
        entity: 'MealPlan',
        entityId: 'plan-1',
        kind: 'upsert',
        baseVersion: 1,
        payload: { ...plan('plan-1'), ...day },
      },
    ]);
    const body = JSON.parse(await response.text()) as {
      rejected: {
        code: string;
        authoritative?: {
          entityId: string;
          rows: { table: string; row: { id: string; version?: number } | null }[];
        }[];
      }[];
    };
    expect(response.status).toBe(409);
    expect(body.rejected[0]?.code).toBe('VERSION_CONFLICT');
    const units = body.rejected[0]?.authoritative ?? [];
    expect(units).toHaveLength(1);
    expect(units[0]?.entityId).toBe('plan-1');
    const rejectedRow = units[0]!.rows[0];
    expect(rejectedRow?.row).toMatchObject({ id: 'plan-1' });
    expect(units[0]?.rows.map((change) => change.row?.id)).toEqual(['plan-1', 'mpi-1']);
  });
});

describe('跨批次同根后继提示（successorRoots）', () => {
  it('带 successorRoots 的 409 把提示根一并纳入权威集合', async () => {
    const day = { planDate: '2026-12-05' };
    expect(
      (
        await push([
          {
            id: 'op-plan-hint',
            entity: 'MealPlan',
            entityId: 'plan-hint',
            kind: 'upsert',
            baseVersion: null,
            payload: { ...plan('plan-hint'), ...day },
          },
        ])
      ).status,
    ).toBe(200);
    const completePayload = {
      id: 'plan-hint',
      baseVersion: 1,
      plan: { ...plan('plan-hint'), ...day, status: 'COMPLETED', version: 2, completedAt: TS },
      record: {
        id: 'record-hint',
        recordDate: day.planDate,
        mealType: 'DINNER',
        sourceType: 'PLAN',
        status: 'DRAFT',
        sourceMealPlanId: 'plan-hint',
        relatedPlanId: 'plan-hint',
        version: 1,
        deletedAt: null,
        confirmedAt: null,
        createdAt: TS,
        updatedAt: TS,
        itemIds: [],
        dinerRowIds: [],
      },
      recordCreated: true,
      recordRevived: false,
      executedAt: TS,
    };
    const completed = await push([
      {
        id: 'op-complete-hint',
        entity: 'MealPlan',
        entityId: 'plan-hint',
        kind: 'command',
        commandType: 'PLAN_COMPLETE',
        baseVersion: 1,
        payload: completePayload,
        ...(await commandPayload(completePayload)),
      },
    ]);
    expect(completed.status, await completed.clone().text()).toBe(200);

    // 本批第一条基于旧版本被拒；本批之后还有同根操作（跨批次），由端侧提前告知副根。
    const rejected = await push(
      [
        {
          id: 'op-stale-hint',
          entity: 'MealPlan',
          entityId: 'plan-hint',
          kind: 'upsert',
          baseVersion: 1,
          payload: { ...plan('plan-hint'), ...day, title: '端侧旧版' },
        },
      ],
      [
        {
          entity: 'MealPlan',
          entityId: 'plan-hint',
          roots: [{ entity: 'MealRecord', entityId: 'record-hint' }],
        },
      ],
    );
    const body = (await rejected.json()) as {
      rejected: {
        code: string;
        authoritative?: { entity: string; entityId: string; rows: unknown[] }[];
      }[];
    };
    expect(rejected.status).toBe(409);
    expect(body.rejected[0]?.code).toBe('VERSION_CONFLICT');
    const units = body.rejected[0]?.authoritative ?? [];
    expect(units.map((unit) => `${unit.entity}:${unit.entityId}`)).toEqual(
      expect.arrayContaining(['MealPlan:plan-hint', 'MealRecord:record-hint']),
    );
    // 提示根在服务端确实存在，必须回传完整行。
    expect(units.find((unit) => unit.entity === 'MealRecord')?.rows.length).toBeGreaterThan(0);
  });

  it('IDEMPOTENCY_CONFLICT 的 409 覆盖 chain 中同根后继触及的副根', async () => {
    const day = { planDate: '2026-12-06' };
    expect(
      (
        await push([
          {
            id: 'op-seed-other',
            entity: 'MealPlan',
            entityId: 'plan-other',
            kind: 'upsert',
            baseVersion: null,
            payload: { ...plan('plan-other'), ...day },
          },
        ])
      ).status,
    ).toBe(200);
    const seededPayload = {
      id: 'plan-other',
      baseVersion: 1,
      plan: {
        ...plan('plan-other'),
        ...day,
        status: 'COMPLETED',
        version: 2,
        completedAt: TS,
      },
      record: {
        id: 'record-other',
        recordDate: day.planDate,
        mealType: 'DINNER',
        sourceType: 'PLAN',
        status: 'DRAFT',
        sourceMealPlanId: 'plan-other',
        relatedPlanId: 'plan-other',
        version: 1,
        deletedAt: null,
        confirmedAt: null,
        createdAt: TS,
        updatedAt: TS,
        itemIds: [],
        dinerRowIds: [],
      },
      recordCreated: true,
      recordRevived: false,
      executedAt: TS,
    };
    const seeded = await push([
      {
        id: 'op-complete-other',
        entity: 'MealPlan',
        entityId: 'plan-other',
        kind: 'command',
        commandType: 'PLAN_COMPLETE',
        baseVersion: 1,
        payload: seededPayload,
        ...(await commandPayload(seededPayload)),
      },
    ]);
    expect(seeded.status, await seeded.clone().text()).toBe(200);

    const first = await push([
      {
        id: 'op-idem',
        entity: 'MealPlan',
        entityId: 'plan-idem',
        kind: 'upsert',
        baseVersion: null,
        payload: { ...plan('plan-idem'), ...day, planDate: '2026-12-07' },
      },
    ]);
    expect(first.status, await first.clone().text()).toBe(200);

    // 同 deviceId + opId 但载荷不同 → IDEMPOTENCY_CONFLICT；同批后继触及既有记录根。
    const conflictingPayload = {
      id: 'plan-idem',
      baseVersion: 1,
      plan: {
        ...plan('plan-idem'),
        ...day,
        planDate: '2026-12-07',
        status: 'COMPLETED',
        version: 2,
        completedAt: TS,
      },
      record: {
        id: 'record-other',
        recordDate: day.planDate,
        mealType: 'DINNER',
        sourceType: 'PLAN',
        status: 'DRAFT',
        sourceMealPlanId: 'plan-other',
        relatedPlanId: 'plan-other',
        version: 1,
        deletedAt: null,
        confirmedAt: null,
        createdAt: TS,
        updatedAt: TS,
        itemIds: [],
        dinerRowIds: [],
      },
      recordCreated: false,
      recordRevived: false,
      executedAt: TS,
    };
    const conflicting = await push([
      {
        id: 'op-idem',
        entity: 'MealPlan',
        entityId: 'plan-idem',
        kind: 'upsert',
        baseVersion: null,
        payload: { ...plan('plan-idem'), ...day, planDate: '2026-12-08', title: '不同载荷' },
      },
      {
        id: 'op-idem-complete',
        entity: 'MealPlan',
        entityId: 'plan-idem',
        kind: 'command',
        commandType: 'PLAN_COMPLETE',
        baseVersion: 1,
        payload: conflictingPayload,
        ...(await commandPayload(conflictingPayload)),
      },
    ]);
    const body = (await conflicting.json()) as {
      rejected: { code: string; authoritative?: { entity: string; entityId: string }[] }[];
    };
    expect(conflicting.status).toBe(409);
    expect(body.rejected[0]?.code).toBe('IDEMPOTENCY_CONFLICT');
    const units = body.rejected[0]?.authoritative ?? [];
    expect(units.map((unit) => `${unit.entity}:${unit.entityId}`)).toEqual(
      expect.arrayContaining(['MealPlan:plan-idem', 'MealRecord:record-other']),
    );
  });

  it('successorRoots 不合法一律 400', async () => {
    const operation = {
      id: 'op-validate',
      entity: 'MealPlan',
      entityId: 'plan-validate',
      kind: 'upsert',
      baseVersion: null,
      payload: plan('plan-validate'),
    };
    for (const successorRoots of [
      'nope',
      [{ entity: 'MealPlan', entityId: 'plan-validate', roots: 'nope' }],
      [{ entity: 'Nope', entityId: 'plan-validate', roots: [] }],
      [{ entity: 'MealPlan', entityId: '', roots: [] }],
      [{ entity: 'MealPlan', entityId: 'plan-validate', roots: [{ entity: 'Nope' }] }],
      [
        {
          entity: 'MealPlan',
          entityId: 'plan-validate',
          roots: [{ entity: 'Recipe', entityId: '' }],
        },
      ],
      Array.from({ length: 257 }, (_, index) => ({
        entity: 'MealPlan',
        entityId: `plan-${index}`,
        roots: [],
      })),
      [
        {
          entity: 'MealPlan',
          entityId: 'plan-validate',
          roots: Array.from({ length: 1025 }, (_, index) => ({
            entity: 'Recipe',
            entityId: `recipe-${index}`,
          })),
        },
      ],
    ]) {
      const response = await push([operation], successorRoots as never);
      expect(response.status, JSON.stringify(successorRoots)).toBe(400);
    }
  });

  it('successorRoots 允许合法的多片大量副根，不再因 16 条上限整批 400', async () => {
    const operation = {
      id: 'op-many-roots',
      entity: 'MealPlan',
      entityId: 'plan-many-roots',
      kind: 'upsert',
      baseVersion: null,
      payload: { ...plan('plan-many-roots'), planDate: '2026-12-31' },
    };
    const roots = Array.from({ length: 300 }, (_, index) => ({
      entity: 'Recipe',
      entityId: `recipe-many-${index}`,
    }));
    // 端侧按 256 分片：两片同根提示应由服务端合并，正常接收而不是 400。
    const response = await push(
      [operation],
      [
        { entity: 'MealPlan', entityId: 'plan-roots', roots: roots.slice(0, 256) },
        { entity: 'MealPlan', entityId: 'plan-roots', roots: roots.slice(256) },
      ],
    );
    expect(response.status, await response.clone().text()).toBe(200);
  });
});

describe('epoch-reset 清理 image_chunks 孤儿块', () => {
  it('整库替换后删除不再被引用的分块并清空 image_objects', async () => {
    const body = bytes('epoch-orphan');
    expect((await upload(runtime, owner.token, body)).status).toBe(204);
    expect(await imageChunkKeys(runtime)).toHaveLength(1);
    expect((await snapshot(runtime)).counts.images).toBe(1);

    const response = await call(runtime, '/api/sync/epoch-reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auth(owner.token),
        [HOUSEHOLD_EPOCH_HEADER]: '1',
      },
      body: JSON.stringify({
        uploadId: 'upload-1',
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
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ epoch: 2, seq: 0, complete: true });
    expect((await snapshot(runtime)).counts.images).toBe(0);
    expect((await snapshot(runtime)).counts.imageChunks).toBe(0);
    expect(await imageChunkKeys(runtime)).toEqual([]);
  });
});
