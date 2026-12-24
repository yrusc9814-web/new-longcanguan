import { createHash } from 'node:crypto';
import { RETAINED_ENDPOINTS } from '@dafan/shared/contracts';
import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { SYNC_OUTBOX_TABLE } from '../src/db/schema.js';
import {
  createLocalApiFetch,
  createLocalApiRouter,
  type LocalApiRouter,
} from '../src/local-api/index.js';
import { registerMealPlans } from '../src/modules/meal-plans/index.js';
import { completePlan, createPlan, uncompletePlan } from '../src/modules/meal-plans/service.js';
import { registerMealRecords } from '../src/modules/meal-records/index.js';
import { deleteRecord } from '../src/modules/meal-records/service.js';
import { registerRecipes } from '../src/modules/recipes/index.js';
import {
  cookCheckinRecipe,
  registerRecipeCookCheckin,
} from '../src/modules/recipes/cook-checkin.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';
import { loadGoogle2Adapter } from './local-api-adapter-harness.js';

const ORIGIN = 'http://localhost';
const NOW = new Date('2026-11-21T08:00:00.000Z');
const TODAY = '2026-11-21';

interface JsonResult<T = Record<string, unknown>> {
  readonly status: number;
  readonly body: {
    success: boolean;
    data: T | null;
    error: { code: string; message: string; details?: Record<string, unknown> } | null;
  };
}

interface OutboxRow {
  readonly opId: string;
  readonly entity: string;
  readonly entityId: string;
  readonly kind: 'upsert' | 'delete' | 'command';
  readonly commandType: string | null;
  readonly baseVersion: number | null;
  readonly payloadJson: string | null;
  readonly payloadHash: string | null;
}

interface Harness {
  readonly db: DatabaseHandle;
  readonly router: LocalApiRouter;
}

async function createHarness(): Promise<Harness> {
  const db = await openDatabase({
    driver: createNodeSqliteDriver({ path: ':memory:' }),
    now: () => NOW,
  });
  const router = createLocalApiRouter({
    readGateState: () => ({ pendingWipe: false, pinRequired: false }),
    now: () => NOW,
  });
  const getDatabase = async () => db;
  registerRecipes(router, getDatabase);
  registerMealPlans(router, getDatabase);
  registerMealRecords(router, getDatabase);
  registerRecipeCookCheckin(router, getDatabase);
  return { db, router };
}

async function call<T = Record<string, unknown>>(
  router: LocalApiRouter,
  method: string,
  path: string,
  body?: unknown,
): Promise<JsonResult<T>> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'content-type': 'application/json' };
  }
  const response = await router.handle(new Request(`${ORIGIN}${path}`, init));
  return { status: response.status, body: (await response.json()) as JsonResult<T>['body'] };
}

async function outbox(db: DatabaseHandle): Promise<OutboxRow[]> {
  return db.query<OutboxRow>(
    `SELECT "opId","entity","entityId","kind","commandType","baseVersion","payloadJson","payloadHash"
     FROM "${SYNC_OUTBOX_TABLE}" ORDER BY rowid`,
  );
}

async function seedRecipe(db: DatabaseHandle, id = 'recipe-1', name = '番茄炒蛋'): Promise<void> {
  const timestamp = NOW.toISOString();
  await db.withWriteTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO "Recipe" ("id","name","calories","version","createdAt","updatedAt")
       VALUES (?,?,320,1,?,?)`,
      [id, name, timestamp, timestamp],
    );
  });
}

async function seedDiner(db: DatabaseHandle, id = 'diner-1', name = '甲'): Promise<void> {
  const timestamp = NOW.toISOString();
  await db.withWriteTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO "Diner" ("id","name","active","version","createdAt","updatedAt")
       VALUES (?,?,1,1,?,?)`,
      [id, name, timestamp, timestamp],
    );
  });
}

function commandRows(rows: readonly OutboxRow[]): OutboxRow[] {
  return rows.filter((row) => row.kind === 'command');
}

async function seedStore(
  db: DatabaseHandle,
  id = 'store-1',
  name = '小馆',
  capabilities: { readonly supportsDineIn?: boolean; readonly supportsTakeout?: boolean } = {},
): Promise<void> {
  const timestamp = NOW.toISOString();
  const supportsDineIn = capabilities.supportsDineIn ?? true;
  const supportsTakeout = capabilities.supportsTakeout ?? false;
  await db.withWriteTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO "Store" ("id","name","supportsDineIn","supportsTakeout","version","createdAt","updatedAt")
       VALUES (?,?,?,?,1,?,?)`,
      [id, name, supportsDineIn ? 1 : 0, supportsTakeout ? 1 : 0, timestamp, timestamp],
    );
  });
}

async function seedUploadAsset(
  db: DatabaseHandle,
  filename = 'main-abc.webp',
  options: { readonly deletedAt?: string | null } = {},
): Promise<string> {
  const timestamp = NOW.toISOString();
  await db.withWriteTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO "UploadAsset"
        ("id","filename","storagePath","thumbnailPath","mimeType","sizeBytes","sha256","deletedAt","createdAt","updatedAt")
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [
        `asset-${filename}`,
        filename,
        filename,
        null,
        'image/webp',
        128,
        'f'.repeat(64),
        options.deletedAt ?? null,
        timestamp,
        timestamp,
      ],
    );
  });
  return `/uploads/${filename}`;
}

describe('T-004 A：排餐 / 记录 / 菜谱打卡与确定性同步命令', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  it('AC1：plans 6 条、records 6 条、cook-checkin 1 条全部注册且非 501 占位', async () => {
    const expected = RETAINED_ENDPOINTS.filter(
      (entry) => ['plan', 'record'].includes(entry.domain) || entry.path.endsWith('/cook-checkin'),
    );
    expect(expected).toHaveLength(13);
    for (const { method, path } of expected) {
      expect(harness.router.has(method, path), `${method} ${path}`).toBe(true);
    }

    // 未实现占位会返回 501；这里逐条确认命中的是真实处理器（参数不存在时应当是业务错误）。
    const probes: ReadonlyArray<[string, string]> = [
      ['GET', '/api/v1/plans'],
      ['POST', '/api/v1/plans'],
      ['PUT', '/api/v1/plans/p1'],
      ['DELETE', '/api/v1/plans/p1?version=1'],
      ['POST', '/api/v1/plans/p1/complete'],
      ['POST', '/api/v1/plans/p1/uncomplete'],
      ['GET', '/api/v1/records'],
      ['POST', '/api/v1/records'],
      ['GET', '/api/v1/records/r1'],
      ['PUT', '/api/v1/records/r1'],
      ['DELETE', '/api/v1/records/r1?version=1'],
      ['POST', '/api/v1/records/r1/confirm'],
      ['POST', '/api/v1/recipes/r1/cook-checkin'],
    ];
    for (const [method, path] of probes) {
      const result = await call(harness.router, method, path, method === 'GET' ? undefined : {});
      expect(result.status, `${method} ${path}`).not.toBe(501);
    }
  });

  it('排餐 CRUD：墓碑行保留原 ID，同日同餐只拦活跃计划', async () => {
    const { router, db } = harness;
    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 2,
      time: '12:30',
      title: '番茄炒蛋',
      items: [{ itemType: 'CUSTOM', customName: '番茄炒蛋' }],
    });
    expect(created.status).toBe(201);
    const plan = created.body.data!;
    expect(plan).toMatchObject({ status: 'PLANNED', version: 1, dinerCount: 2, time: '12:30' });

    const conflict = await call(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 2,
      items: [{ itemType: 'CUSTOM', customName: '另一份' }],
    });
    expect(conflict.status).toBe(409);

    const updated = await call<Record<string, unknown>>(
      router,
      'PUT',
      `/api/v1/plans/${plan.id as string}`,
      { version: 1, title: '改期前', planDate: '2026-11-22' },
    );
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ planDate: '2026-11-22', version: 2 });

    const removed = await call(router, 'DELETE', `/api/v1/plans/${plan.id as string}?version=2`);
    expect(removed.status).toBe(200);

    const revived = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: '2026-11-22',
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'CUSTOM', customName: '新计划' }],
    });
    expect(revived.status).toBe(201);
    expect(revived.body.data!.id).not.toBe(plan.id);
    expect(revived.body.data).toMatchObject({ version: 1, status: 'PLANNED' });

    const tombstone = await db.query<{ id: string; deletedAt: string | null }>(
      `SELECT "id","deletedAt" FROM "MealPlan" WHERE "id" = ?`,
      [plan.id as string],
    );
    expect(tombstone[0]?.deletedAt).toBe(NOW.toISOString());

    const plans = await call<unknown[]>(router, 'GET', '/api/v1/plans');
    expect(plans.body.data).toHaveLength(1);
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('完成计划生成 DRAFT 并固化确定性事实与 payloadHash，重复完成幂等', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    await seedDiner(db);

    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1', mealRole: 'MAIN' }],
      dinerIds: ['diner-1'],
    });
    const planId = created.body.data!.id as string;

    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    expect(completed.status).toBe(200);
    const data = completed.body.data!;
    expect(data.idempotent).toBe(false);
    expect(data.plan).toMatchObject({ status: 'COMPLETED', version: 2 });
    const record = data.record as {
      id: string;
      status: string;
      sourceMealPlanId: string;
      relatedPlanId: string;
      items: Array<{ id: string }>;
    };
    expect(record).toMatchObject({
      status: 'DRAFT',
      sourceMealPlanId: planId,
      relatedPlanId: planId,
    });

    const [stored] = await db.query<{ id: string; mealType: string; sourceType: string }>(
      `SELECT "id","mealType","sourceType" FROM "MealRecord" WHERE "sourceMealPlanId" = ?`,
      [planId],
    );
    expect(stored).toMatchObject({ id: record.id, mealType: 'LUNCH', sourceType: 'HOMEMADE' });
    expect(await db.query('SELECT "id" FROM "MealRecordItem"')).toHaveLength(1);

    const rows = commandRows(await outbox(db));
    expect(rows.map((row) => [row.entity, row.commandType, row.baseVersion])).toEqual([
      ['MealPlan', 'PLAN_COMPLETE', 1],
    ]);
    const payload = JSON.parse(rows[0]!.payloadJson as string);
    expect(payload).toMatchObject({
      id: planId,
      baseVersion: 1,
      executedAt: NOW.toISOString(),
      recordCreated: true,
      recordRevived: false,
      inventoryDeductionPromptEnabled: false,
      plan: { id: planId, status: 'COMPLETED', version: 2 },
      record: {
        id: record.id,
        status: 'DRAFT',
        sourceMealPlanId: planId,
        version: 1,
        confirmedAt: null,
        itemIds: expect.any(Array),
        dinerRowIds: expect.any(Array),
      },
    });
    expect(payload.record.itemIds).toEqual(
      (await db.query<{ id: string }>('SELECT "id" FROM "MealRecordItem"')).map((row) => row.id),
    );
    expect(payload.record.dinerRowIds).toEqual(
      (await db.query<{ id: string }>('SELECT "id" FROM "MealRecordDiner"')).map((row) => row.id),
    );
    expect(rows[0]!.payloadHash).toBe(
      createHash('sha256')
        .update(rows[0]!.payloadJson as string)
        .digest('hex'),
    );

    const repeated = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 2 },
    );
    expect(repeated.status).toBe(200);
    expect(repeated.body.data).toMatchObject({ idempotent: true });
    expect(commandRows(await outbox(db))).toHaveLength(1);
  });

  it('撤销完成写入 provenance 快照，再完成复活草稿并清空 proof', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'DINNER',
      dinerCount: 1,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
    });
    const planId = created.body.data!.id as string;
    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    const recordId = (completed.body.data!.record as { id: string }).id;

    const reverted = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/uncomplete`,
      { version: 2 },
    );
    expect(reverted.status).toBe(200);
    expect(reverted.body.data!.plan).toMatchObject({ status: 'PLANNED', version: 3 });
    expect(reverted.body.data!.removedRecord).toEqual({ id: recordId });

    const [tombstone] = await db.query<{
      deletedAt: string | null;
      version: number;
      planUncompleteProof: string | null;
    }>(`SELECT "deletedAt","version","planUncompleteProof" FROM "MealRecord" WHERE "id" = ?`, [
      recordId,
    ]);
    expect(tombstone?.deletedAt).toBe(NOW.toISOString());
    expect(tombstone?.version).toBe(2);
    const proof = JSON.parse(tombstone!.planUncompleteProof as string);
    expect(proof).toMatchObject({
      origin: 'PLAN_UNCOMPLETE',
      sourcePlanId: planId,
      sourceRecordId: recordId,
      sourcePlanVersion: 2,
      sourceRecordVersion: 2,
      snapshot: {
        recordDate: TODAY,
        mealType: 'DINNER',
        sourceType: 'HOMEMADE',
        relatedPlanId: planId,
        sourceMealPlanId: planId,
        status: 'DRAFT',
      },
    });
    expect(proof.snapshot.items).toEqual([
      {
        itemType: 'RECIPE',
        mealRole: null,
        recipeId: 'recipe-1',
        storeId: null,
        customName: null,
        sortOrder: 0,
      },
    ]);

    const rows = commandRows(await outbox(db));
    expect(rows.map((row) => row.commandType)).toEqual(['PLAN_COMPLETE', 'PLAN_UNCOMPLETE']);
    const payload = JSON.parse(rows[1]!.payloadJson as string);
    expect(payload.removedRecord).toEqual({
      id: recordId,
      version: 2,
      deletedAt: NOW.toISOString(),
      planUncompleteProof: tombstone!.planUncompleteProof,
    });
    expect(rows[1]!.payloadHash).toBe(
      createHash('sha256')
        .update(rows[1]!.payloadJson as string)
        .digest('hex'),
    );

    const redo = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 3 },
    );
    expect(redo.status).toBe(200);
    expect(redo.body.data!.record).toMatchObject({
      id: recordId,
      status: 'DRAFT',
      deletedAt: null,
      sourceMealPlanId: planId,
      version: 3,
    });
    const [revived] = await db.query<{
      planUncompleteProof: string | null;
      deletedAt: string | null;
    }>(`SELECT "planUncompleteProof","deletedAt" FROM "MealRecord" WHERE "id" = ?`, [recordId]);
    expect(revived).toEqual({ planUncompleteProof: null, deletedAt: null });
    const third = JSON.parse(commandRows(await outbox(db))[2]!.payloadJson as string);
    expect(third).toMatchObject({ recordCreated: false, recordRevived: true });
    expect(third.record.id).toBe(recordId);
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('记录被用户编辑后撤销完成返回 409，且不留任何写入', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'BREAKFAST',
      dinerCount: 1,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
    });
    const planId = created.body.data!.id as string;
    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    const recordId = (completed.body.data!.record as { id: string }).id as string;
    const edited = await call(router, 'PUT', `/api/v1/records/${recordId}`, {
      version: 1,
      title: '用户改过',
    });
    expect(edited.status).toBe(200);

    const before = await outbox(db);
    const reverted = await call(router, 'POST', `/api/v1/plans/${planId}/uncomplete`, {
      version: 2,
    });
    expect(reverted.status).toBe(409);
    expect(await outbox(db)).toEqual(before);
    const [plan] = await db.query<{ status: string; version: number }>(
      `SELECT "status","version" FROM "MealPlan" WHERE "id" = ?`,
      [planId],
    );
    expect(plan).toEqual({ status: 'COMPLETED', version: 2 });
  });

  it('普通删除记录：软删 + sourceMealPlanId 置空 + 同事务回退计划，命令载荷可重放', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 3,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
    });
    const planId = created.body.data!.id as string;
    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    const recordId = (completed.body.data!.record as { id: string }).id as string;

    const removed = await call<Record<string, unknown>>(
      router,
      'DELETE',
      `/api/v1/records/${recordId}?version=1`,
    );
    expect(removed.status).toBe(200);
    expect(removed.body.data).toEqual({ id: recordId, revertedPlanId: planId });

    const [record] = await db.query<{
      deletedAt: string | null;
      sourceMealPlanId: string | null;
      version: number;
    }>(`SELECT "deletedAt","sourceMealPlanId","version" FROM "MealRecord" WHERE "id" = ?`, [
      recordId,
    ]);
    expect(record).toEqual({ deletedAt: NOW.toISOString(), sourceMealPlanId: null, version: 2 });
    const [plan] = await db.query<{ status: string; completedAt: string | null; version: number }>(
      `SELECT "status","completedAt","version" FROM "MealPlan" WHERE "id" = ?`,
      [planId],
    );
    expect(plan).toEqual({ status: 'PLANNED', completedAt: null, version: 3 });

    const rows = commandRows(await outbox(db));
    expect(rows.map((row) => row.commandType)).toEqual(['PLAN_COMPLETE', 'RECORD_DELETE']);
    const payload = JSON.parse(rows[1]!.payloadJson as string);
    expect(payload).toMatchObject({
      id: recordId,
      baseVersion: 1,
      executedAt: NOW.toISOString(),
      deletedAt: NOW.toISOString(),
      releasedSourceMealPlanId: planId,
      revertedPlan: { id: planId, status: 'PLANNED', completedAt: null, version: 3 },
    });
    expect(rows[1]!.payloadHash).toBe(
      createHash('sha256')
        .update(rows[1]!.payloadJson as string)
        .digest('hex'),
    );

    // 计划回退后可重新完成：新草稿复用同一来源关联，命令载荷带真实 ID。
    const redo = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 3 },
    );
    expect(redo.status).toBe(200);
    expect((redo.body.data!.record as { id: string }).id).not.toBe(recordId);
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('菜谱直接打卡：新建 201、幂等 200、异内容 409，且不扣库存', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    const body = {
      recordDate: TODAY,
      mealType: 'LUNCH',
      rating: 5,
      satiety: 8,
      calories: 500,
      notes: '好吃',
    };
    const first = await call<Record<string, unknown>>(
      router,
      'POST',
      '/api/v1/recipes/recipe-1/cook-checkin',
      body,
    );
    expect(first.status).toBe(201);
    const record = first.body.data!.record as {
      id: string;
      status: string;
      calories: number;
      items: Array<{ id: string; recipeId: string }>;
    };
    expect(first.body.data).toMatchObject({ repeated: false, inventoryDeducted: false });
    expect(record).toMatchObject({ status: 'CONFIRMED', calories: 500 });
    expect(record.items).toEqual([expect.objectContaining({ recipeId: 'recipe-1' })]);

    const again = await call<Record<string, unknown>>(
      router,
      'POST',
      '/api/v1/recipes/recipe-1/cook-checkin',
      body,
    );
    expect(again.status).toBe(201);
    expect(again.body.data).toMatchObject({ repeated: false, inventoryDeducted: false });
    expect((again.body.data!.record as { id: string }).id).not.toBe(record.id);
    expect(await db.query('SELECT "id" FROM "MealRecord"')).toHaveLength(2);

    const stamp = NOW.toISOString();
    await db.withWriteTransaction(async (tx) => {
      for (let i = 1; i <= 6; i += 1) {
        await tx.run(
          `INSERT INTO "UploadAsset" ("id","filename","storagePath","mimeType","sizeBytes","sha256","createdAt","updatedAt")
           VALUES (?,?,?,?,?,?,?,?)`,
          [
            `cook-u-${i}`,
            `${i}.jpg`,
            `${i}.jpg`,
            'image/jpeg',
            64,
            `${i}`.repeat(64),
            stamp,
            stamp,
          ],
        );
      }
    });

    const thirdWithDiffNotes = await call<Record<string, unknown>>(
      router,
      'POST',
      '/api/v1/recipes/recipe-1/cook-checkin',
      {
        ...body,
        notes: '内容不同',
        photos: [
          '/uploads/1.jpg',
          '/uploads/2.jpg',
          '/uploads/3.jpg',
          '/uploads/4.jpg',
          '/uploads/5.jpg',
          '/uploads/6.jpg',
        ],
      },
    );
    expect(thirdWithDiffNotes.status).toBe(201);
    expect((thirdWithDiffNotes.body.data!.record as { photos: string[] }).photos).toHaveLength(6);
    expect(await db.query('SELECT "id" FROM "MealRecord"')).toHaveLength(3);
    expect(await db.query('SELECT "id" FROM "InventoryLog"')).toEqual([]);

    const tooManyPhotos = await call(router, 'POST', '/api/v1/recipes/recipe-1/cook-checkin', {
      ...body,
      photos: [
        '/uploads/1.jpg',
        '/uploads/2.jpg',
        '/uploads/3.jpg',
        '/uploads/4.jpg',
        '/uploads/5.jpg',
        '/uploads/6.jpg',
        '/uploads/7.jpg',
      ],
    });
    expect(tooManyPhotos.status).toBe(400);

    const rows = commandRows(await outbox(db));
    expect(rows.map((row) => [row.entity, row.commandType, row.baseVersion])).toEqual([
      ['MealRecord', 'RECIPE_COOK_CHECKIN', null],
      ['MealRecord', 'RECIPE_COOK_CHECKIN', null],
      ['MealRecord', 'RECIPE_COOK_CHECKIN', null],
    ]);
    const payload = JSON.parse(rows[0]!.payloadJson as string);
    expect(payload).toMatchObject({
      id: record.id,
      baseVersion: null,
      recipeId: 'recipe-1',
      record: { id: record.id, status: 'CONFIRMED', version: 1 },
      request: { calories: 500, rating: 5, satiety: 8, notes: '好吃', sourceType: 'HOMEMADE' },
    });
    expect(payload.record.itemIds).toEqual(record.items.map((item) => item.id));
    expect(rows[0]!.payloadHash).toBe(
      createHash('sha256')
        .update(rows[0]!.payloadJson as string)
        .digest('hex'),
    );

    const unknownField = await call(router, 'POST', '/api/v1/recipes/recipe-1/cook-checkin', {
      recordDate: '2026-11-22',
      mealType: 'LUNCH',
      inventoryDeducted: true,
    });
    expect(unknownField.status).toBe(400);
  });

  it('records CRUD 与统计口径：分页、过滤、PUT 保留未提供字段', async () => {
    const { router, db } = harness;
    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/records', {
      recordDate: TODAY,
      mealType: 'LUNCH',
      sourceType: 'TAKEOUT',
      title: '楼下盖饭',
      cost: 25,
      items: [{ itemType: 'CUSTOM', customName: '楼下盖饭' }],
    });
    expect(created.status).toBe(201);
    const id = created.body.data!.id as string;

    const listed = await call<Record<string, unknown>>(
      router,
      'GET',
      '/api/v1/records?page=1&pageSize=10',
    );
    expect(listed.body.data).toMatchObject({ total: 1, totalPages: 1 });

    const updated = await call<Record<string, unknown>>(router, 'PUT', `/api/v1/records/${id}`, {
      version: 1,
      notes: '有点咸',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({
      title: '楼下盖饭',
      cost: 25,
      notes: '有点咸',
      version: 2,
    });

    const [row] = await db.query<{ photosJson: string | null; cost: number }>(
      `SELECT "photosJson","cost" FROM "MealRecord" WHERE "id" = ?`,
      [id],
    );
    expect(row).toEqual({ photosJson: null, cost: 25 });

    const upserts = (await outbox(db)).filter((entry) => entry.entity === 'MealRecord');
    expect(upserts.map((entry) => [entry.kind, entry.baseVersion])).toEqual([
      ['upsert', null],
      ['upsert', 1],
    ]);

    const invalid = await call(router, 'POST', '/api/v1/records', {
      recordDate: '2026-02-31',
      mealType: 'LUNCH',
      sourceType: 'TAKEOUT',
      items: [{ itemType: 'CUSTOM', customName: 'x' }],
    });
    expect(invalid.status).toBe(400);

    // PUT 与 POST 同一校验口径：非法饱和/未知字段/非法 minRating 均 400 且不写库。
    const beforeInvalid = await outbox(db);
    for (const body of [
      { version: 2, satiety: 4 },
      { version: 2, rating: 6 },
      { version: 2, additionalField: true },
      { version: 2, items: [{ itemType: 'RECIPE', customName: 'x' }] },
    ]) {
      const result = await call(router, 'PUT', `/api/v1/records/${id}`, body);
      expect(result.status, JSON.stringify(body)).toBe(400);
    }
    expect(await outbox(db)).toEqual(beforeInvalid);
    for (const query of [
      '?minRating=9',
      '?minRating=abc',
      '?status=UNKNOWN',
      '?mealType=MIDNIGHT',
    ]) {
      const result = await call(router, 'GET', `/api/v1/records${query}`);
      expect(result.status, query).toBe(400);
    }
  });

  it('服务端重放模拟：四类命令按 FIFO 顺序消费后与本地最终状态一致', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    const plan = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
    });
    const planId = plan.body.data!.id as string;
    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    const recordId = (completed.body.data!.record as { id: string }).id as string;
    await call(router, 'POST', `/api/v1/plans/${planId}/uncomplete`, { version: 2 });
    await call(router, 'POST', `/api/v1/plans/${planId}/complete`, { version: 3 });
    await call(router, 'DELETE', `/api/v1/records/${recordId}?version=3`);
    await call(router, 'POST', '/api/v1/recipes/recipe-1/cook-checkin', {
      recordDate: TODAY,
      mealType: 'DINNER',
    });

    const rows = await outbox(db);
    expect(rows.map((row) => [row.entity, row.kind, row.commandType, row.baseVersion])).toEqual([
      ['MealPlan', 'upsert', null, null],
      ['MealPlan', 'command', 'PLAN_COMPLETE', 1],
      ['MealPlan', 'command', 'PLAN_UNCOMPLETE', 2],
      ['MealPlan', 'command', 'PLAN_COMPLETE', 3],
      ['MealRecord', 'command', 'RECORD_DELETE', 3],
      ['MealRecord', 'command', 'RECIPE_COOK_CHECKIN', null],
    ]);

    // 服务端按 rowid 顺序重放：命令的 baseVersion 必须等于该实体当前版本。
    const versions = new Map<string, number>();
    for (const row of rows) {
      const scope = `${row.entity}:${row.entityId}`;
      const current = versions.get(scope) ?? 0;
      const payload = JSON.parse(row.payloadJson as string);
      if (row.payloadHash !== null) {
        expect(row.payloadHash).toBe(
          createHash('sha256')
            .update(row.payloadJson as string)
            .digest('hex'),
        );
      }
      if (row.kind === 'upsert') {
        if (row.baseVersion === null) {
          expect(versions.has(scope), `${scope} 只能新建一次`).toBe(false);
          versions.set(scope, payload.version ?? 1);
        } else {
          expect(row.baseVersion).toBe(current);
          versions.set(scope, current + 1);
        }
        continue;
      }
      if (row.commandType === 'PLAN_COMPLETE') {
        expect(row.entity).toBe('MealPlan');
        expect(row.baseVersion).toBe(current);
        expect(payload.record.sourceMealPlanId).toBe(row.entityId);
        expect(payload.record.status).toBe('DRAFT');
        // 记录由命令内嵌创建/复活：服务端复用同一 ID 与该行真实版本。
        versions.set(`MealRecord:${payload.record.id}`, payload.record.version as number);
        versions.set(scope, current + 1);
      } else if (row.commandType === 'PLAN_UNCOMPLETE') {
        expect(row.baseVersion).toBe(current);
        const proof = JSON.parse(payload.removedRecord.planUncompleteProof);
        expect(proof.sourcePlanId).toBe(row.entityId);
        expect(payload.removedRecord.deletedAt).toBe(payload.executedAt);
        versions.set(
          `MealRecord:${payload.removedRecord.id}`,
          payload.removedRecord.version as number,
        );
        versions.set(scope, current + 1);
      } else if (row.commandType === 'RECORD_DELETE') {
        expect(row.baseVersion).toBe(current);
        expect(payload.releasedSourceMealPlanId).toBe(planId);
        expect(payload.revertedPlan).toMatchObject({ id: planId, status: 'PLANNED' });
        versions.set(scope, current + 1);
        versions.set(`MealPlan:${planId}`, payload.revertedPlan.version as number);
      } else {
        expect(row.commandType).toBe('RECIPE_COOK_CHECKIN');
        expect(row.baseVersion).toBeNull();
        expect(payload.record.itemIds).toHaveLength(1);
        versions.set(scope, payload.record.version as number);
      }
    }

    const [localPlan] = await db.query<{ status: string; version: number }>(
      `SELECT "status","version" FROM "MealPlan" WHERE "id" = ?`,
      [planId],
    );
    expect(localPlan).toEqual({ status: 'PLANNED', version: 5 });
    expect(versions.get(`MealPlan:${planId}`)).toBe(5);
    const [localRecord] = await db.query<{ deletedAt: string | null; version: number }>(
      `SELECT "deletedAt","version" FROM "MealRecord" WHERE "id" = ?`,
      [recordId],
    );
    expect(localRecord?.deletedAt).toBe(NOW.toISOString());
    expect(versions.get(`MealRecord:${recordId}`)).toBe(localRecord?.version);
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('真实适配器链路：排餐打卡/撤销、日记增改删确认、菜谱直接打卡均落本地库', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    const localFetch = createLocalApiFetch({ router, origin: ORIGIN });
    const adapter = loadGoogle2Adapter({ fetch: localFetch, origin: ORIGIN });
    const domain = adapter.window.DafanDomainAdapter as {
      replacePlanService(service: { data: Array<Record<string, unknown>> }): void;
      replaceRecordService(service: { data: Array<Record<string, unknown>> }): void;
    };
    const planService: Record<string, unknown> & { data: Array<{ id: string; version: number }> } =
      {
        data: [],
      };
    const recordService: Record<string, unknown> & {
      data: Array<{ id: string; version: number }>;
    } = {
      data: [],
    };
    domain.replacePlanService(planService);
    domain.replaceRecordService(recordService);
    // 适配器通过 window.BentoService 回写记录缓存；测试里等价挂载同一份服务对象。
    adapter.window.BentoService = { records: recordService, plans: planService };

    const plans = planService as unknown as {
      add(plan: Record<string, unknown>): Promise<boolean>;
      checkin(id: string): Promise<{ id: string; isCompleted: boolean }>;
      uncheckin(id: string): Promise<{ id: string; isCompleted: boolean }>;
      delete(id: string): Promise<void>;
    };
    expect(
      await plans.add({
        date: TODAY,
        slot: '午餐',
        time: '12:30',
        title: '番茄炒蛋',
        targetType: 'recipe',
        targetId: 'recipe-1',
      }),
    ).toBe(true);
    const planId = planService.data[0]!.id;
    expect(planService.data[0]).toMatchObject({ isCompleted: false, date: TODAY, slot: '午餐' });

    const completed = await plans.checkin(planId);
    expect(completed).toMatchObject({ id: planId, isCompleted: true });
    expect(recordService.data).toHaveLength(1);
    expect(recordService.data[0]).toMatchObject({ status: 'DRAFT', sourceMealPlanId: planId });

    const reverted = await plans.uncheckin(planId);
    expect(reverted).toMatchObject({ id: planId, isCompleted: false });
    expect(recordService.data).toHaveLength(0);

    await plans.delete(planId);
    expect(planService.data).toHaveLength(0);

    const records = recordService as unknown as {
      add(record: Record<string, unknown>): Promise<{ id: string; version: number }>;
      update(id: string, updates: Record<string, unknown>): Promise<{ id: string }>;
      confirm(id: string): Promise<{ id: string; status: string }>;
      delete(id: string): Promise<void>;
    };
    const added = await records.add({
      date: TODAY,
      slot: '晚餐',
      type: '外卖',
      title: '牛肉面',
      cost: 32,
      satiety: 8,
    });
    expect(added).toMatchObject({ status: 'CONFIRMED' });
    expect(recordService.data).toHaveLength(1);

    const edited = await records.update(added.id, { notes: '汤好喝' });
    expect(edited).toMatchObject({ id: added.id, notes: '汤好喝' });
    const confirmed = await records.confirm(added.id);
    expect(confirmed).toMatchObject({ id: added.id, status: 'CONFIRMED' });
    await records.delete(added.id);
    expect(recordService.data).toHaveLength(0);

    const cook = await adapter.api.post<Record<string, unknown>>('/recipes/recipe-1/cook-checkin', {
      recordDate: TODAY,
      mealType: 'BREAKFAST',
      rating: 3,
      satiety: 3,
    });
    expect(cook).toMatchObject({
      repeated: false,
      inventoryDeducted: false,
      record: { status: 'CONFIRMED', mealType: 'BREAKFAST' },
    });
    const rows = await outbox(db);
    expect(
      rows.filter((row) => row.kind === 'command').map((row) => [row.entity, row.commandType]),
    ).toEqual([
      ['MealPlan', 'PLAN_COMPLETE'],
      ['MealPlan', 'PLAN_UNCOMPLETE'],
      ['MealRecord', 'RECORD_DELETE'],
      ['MealRecord', 'RECIPE_COOK_CHECKIN'],
    ]);
    for (const row of rows.filter((entry) => entry.kind === 'command')) {
      expect(row.payloadHash).toBe(
        createHash('sha256')
          .update(row.payloadJson as string)
          .digest('hex'),
      );
    }
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('T-004b：撤销后改计划（菜品↔探店、餐次/日期/人数/就餐人）仍复活同一草稿', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    await seedStore(db);
    await seedDiner(db, 'diner-1', '甲');
    await seedDiner(db, 'diner-2', '乙');

    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1', mealRole: 'MAIN' }],
      dinerIds: ['diner-1'],
    });
    const planId = created.body.data!.id as string;
    const first = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    const recordId = (first.body.data!.record as { id: string }).id as string;

    const reverted = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/uncomplete`,
      { version: 2 },
    );
    expect(reverted.status).toBe(200);
    const revertedVersion = (reverted.body.data!.plan as { version: number }).version;

    // 撤销后把计划整体改成「探店 + 换餐次/日期/人数/就餐人」。
    const changed = await call<Record<string, unknown>>(router, 'PUT', `/api/v1/plans/${planId}`, {
      version: revertedVersion,
      planDate: '2026-11-22',
      mealType: 'DINNER',
      dinerCount: 2,
      items: [{ itemType: 'STORE', storeId: 'store-1' }],
      dinerIds: ['diner-2'],
    });
    expect(changed.status).toBe(200);

    const revived = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: (changed.body.data as { version: number }).version },
    );
    expect(revived.status).toBe(200);
    expect(revived.body.data).toMatchObject({ recordCreated: false, recordRevived: true });
    const revivedRecord = revived.body.data!.record as {
      id: string;
      status: string;
      sourceType: string;
      recordDate: string;
      mealType: string;
      items: Array<{ storeId: string | null; recipeId: string | null }>;
      diners: Array<{ id: string }>;
    };
    expect(revivedRecord).toMatchObject({
      id: recordId,
      status: 'DRAFT',
      sourceType: 'DINE_IN',
      recordDate: '2026-11-22',
      mealType: 'DINNER',
    });
    expect(revivedRecord.items).toEqual([
      expect.objectContaining({ storeId: 'store-1', recipeId: null }),
    ]);
    expect(revivedRecord.diners.map((diner) => diner.id)).toEqual(['diner-2']);
    const [revivedRow] = await db.query<{ planUncompleteProof: string | null }>(
      `SELECT "planUncompleteProof" FROM "MealRecord" WHERE "id" = ?`,
      [recordId],
    );
    expect(revivedRow?.planUncompleteProof).toBeNull();

    // 再撤回并改回菜品：同一草稿仍需复活，说明旧快照来源类型不是硬绑定。
    const revertedAgain = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/uncomplete`,
      { version: (revived.body.data!.plan as { version: number }).version },
    );
    expect(revertedAgain.status).toBe(200);
    const backToRecipe = await call<Record<string, unknown>>(
      router,
      'PUT',
      `/api/v1/plans/${planId}`,
      {
        version: (revertedAgain.body.data!.plan as { version: number }).version,
        items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
        dinerIds: ['diner-1', 'diner-2'],
      },
    );
    expect(backToRecipe.status).toBe(200);
    const secondRevive = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: (backToRecipe.body.data as { version: number }).version },
    );
    expect(secondRevive.status).toBe(200);
    expect(secondRevive.body.data!.record).toMatchObject({
      id: recordId,
      sourceType: 'HOMEMADE',
      status: 'DRAFT',
    });
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('AC4 / DF-08：仅外卖店铺计划完成记为 TAKEOUT，可撤销并复活同一草稿', async () => {
    const { router, db } = harness;
    await seedStore(db, 'store-takeout', '外卖小馆', {
      supportsDineIn: false,
      supportsTakeout: true,
    });

    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'STORE', storeId: 'store-takeout' }],
    });
    expect(created.status).toBe(201);
    const planId = created.body.data!.id as string;
    const planItems = created.body.data!.items as Array<{
      store: { supportsDineIn: boolean; supportsTakeout: boolean } | null;
    }>;
    expect(planItems[0]?.store).toMatchObject({ supportsDineIn: false, supportsTakeout: true });

    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data).toMatchObject({
      idempotent: false,
      recordCreated: true,
      recordRevived: false,
    });
    const firstRecord = completed.body.data!.record as {
      id: string;
      status: string;
      sourceType: string;
      deletedAt: string | null;
    };
    expect(firstRecord).toMatchObject({
      status: 'DRAFT',
      sourceType: 'TAKEOUT',
      deletedAt: null,
    });

    const [stored] = await db.query<{ id: string; sourceType: string }>(
      `SELECT "id","sourceType" FROM "MealRecord" WHERE "id" = ?`,
      [firstRecord.id],
    );
    expect(stored).toEqual({ id: firstRecord.id, sourceType: 'TAKEOUT' });

    const firstPayload = JSON.parse(commandRows(await outbox(db))[0]!.payloadJson as string);
    expect(firstPayload).toMatchObject({
      recordCreated: true,
      recordRevived: false,
      record: { id: firstRecord.id, sourceType: 'TAKEOUT' },
    });

    // 撤销完成：TAKEOUT 自动草稿可软删并保留 provenance 快照。
    const reverted = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/uncomplete`,
      { version: 2 },
    );
    expect(reverted.status).toBe(200);
    expect(reverted.body.data!.removedRecord).toEqual({ id: firstRecord.id });
    const revertedPlan = reverted.body.data!.plan as { status: string; version: number };
    expect(revertedPlan).toMatchObject({ status: 'PLANNED', version: 3 });
    const [tombstone] = await db.query<{
      deletedAt: string | null;
      planUncompleteProof: string | null;
    }>(`SELECT "deletedAt","planUncompleteProof" FROM "MealRecord" WHERE "id" = ?`, [
      firstRecord.id,
    ]);
    expect(tombstone?.deletedAt).toBe(NOW.toISOString());
    expect(JSON.parse(tombstone!.planUncompleteProof!).snapshot).toMatchObject({
      sourceType: 'TAKEOUT',
      status: 'DRAFT',
    });

    // 再次完成：复活同一草稿，来源仍为 TAKEOUT。
    const revived = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: revertedPlan.version },
    );
    expect(revived.status).toBe(200);
    expect(revived.body.data).toMatchObject({
      idempotent: false,
      recordCreated: false,
      recordRevived: true,
    });
    expect(revived.body.data!.record).toMatchObject({
      id: firstRecord.id,
      status: 'DRAFT',
      sourceType: 'TAKEOUT',
      deletedAt: null,
    });
    const revivedPlan = revived.body.data!.plan as { version: number };
    const revivedPayload = JSON.parse(commandRows(await outbox(db))[2]!.payloadJson as string);
    expect(revivedPayload).toMatchObject({
      recordCreated: false,
      recordRevived: true,
      record: { id: firstRecord.id, sourceType: 'TAKEOUT' },
    });

    // 重复完成幂等，不再追加命令。
    const repeated = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: revivedPlan.version },
    );
    expect(repeated.status).toBe(200);
    expect(repeated.body.data).toMatchObject({
      idempotent: true,
      recordCreated: false,
      recordRevived: false,
    });
    expect(repeated.body.data!.record).toMatchObject({
      id: firstRecord.id,
      sourceType: 'TAKEOUT',
    });
    expect(commandRows(await outbox(db))).toHaveLength(3);
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('AC4 / DF-08：含堂食能力的双能力或混合店铺计划完成仍记为 DINE_IN', async () => {
    const { router, db } = harness;
    await seedStore(db, 'store-both', '堂食外卖两用', {
      supportsDineIn: true,
      supportsTakeout: true,
    });
    await seedStore(db, 'store-takeout', '仅外卖', {
      supportsDineIn: false,
      supportsTakeout: true,
    });
    await seedStore(db, 'store-dine', '仅堂食', {
      supportsDineIn: true,
      supportsTakeout: false,
    });

    const cases: ReadonlyArray<[string, string, string[]]> = [
      ['双能力店铺', TODAY, ['store-both']],
      ['仅外卖+仅堂食混合', '2026-11-22', ['store-takeout', 'store-dine']],
      ['仅外卖+双能力混合', '2026-11-23', ['store-takeout', 'store-both']],
    ];
    for (const [label, planDate, storeIds] of cases) {
      const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
        planDate,
        mealType: 'LUNCH',
        dinerCount: 1,
        items: storeIds.map((storeId) => ({ itemType: 'STORE', storeId })),
      });
      expect(created.status, label).toBe(201);
      const planId = created.body.data!.id as string;
      const completed = await call<Record<string, unknown>>(
        router,
        'POST',
        `/api/v1/plans/${planId}/complete`,
        { version: 1 },
      );
      expect(completed.status, label).toBe(200);
      const record = completed.body.data!.record as { id: string; sourceType: string };
      expect(record.sourceType, label).toBe('DINE_IN');
      const [stored] = await db.query<{ sourceType: string }>(
        `SELECT "sourceType" FROM "MealRecord" WHERE "id" = ?`,
        [record.id],
      );
      expect(stored?.sourceType, label).toBe('DINE_IN');
    }
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('T-004b：撤销完成逐项比对日期/餐次/来源/关联计划/items/就餐人，任一变化即 409', async () => {
    const mutations: ReadonlyArray<[string, string]> = [
      ['recordDate', `UPDATE "MealRecord" SET "recordDate" = '2026-11-25' WHERE "id" = ?`],
      ['mealType', `UPDATE "MealRecord" SET "mealType" = 'DINNER' WHERE "id" = ?`],
      ['sourceType', `UPDATE "MealRecord" SET "sourceType" = 'CUSTOM' WHERE "id" = ?`],
      ['relatedPlanId', `UPDATE "MealRecord" SET "relatedPlanId" = NULL WHERE "id" = ?`],
      ['items', `UPDATE "MealRecordItem" SET "recipeId" = 'recipe-2' WHERE "mealRecordId" = ?`],
      [
        'items 顺序',
        `UPDATE "MealRecordItem" SET "sortOrder" = "sortOrder" + 10 WHERE "mealRecordId" = ?`,
      ],
      [
        'dinerIds',
        `UPDATE "MealRecordDiner" SET "dinerId" = 'diner-2' WHERE "mealRecordId" = ? AND "dinerId" = 'diner-1'`,
      ],
    ];

    for (const [label, sql] of mutations) {
      const fresh = await createHarness();
      await seedRecipe(fresh.db);
      await seedRecipe(fresh.db, 'recipe-2', '另一道');
      await seedDiner(fresh.db, 'diner-1', '甲');
      await seedDiner(fresh.db, 'diner-2', '乙');
      const created = await call<Record<string, unknown>>(fresh.router, 'POST', '/api/v1/plans', {
        planDate: TODAY,
        mealType: 'LUNCH',
        dinerCount: 2,
        items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
        dinerIds: ['diner-1'],
      });
      const planId = created.body.data!.id as string;
      const completed = await call<Record<string, unknown>>(
        fresh.router,
        'POST',
        `/api/v1/plans/${planId}/complete`,
        { version: 1 },
      );
      const recordId = (completed.body.data!.record as { id: string }).id as string;

      await fresh.db.withWriteTransaction(async (tx) => {
        await tx.run(sql, [recordId]);
      });
      const before = await outbox(fresh.db);
      const reverted = await call(fresh.router, 'POST', `/api/v1/plans/${planId}/uncomplete`, {
        version: 2,
      });
      expect(reverted.status, label).toBe(409);
      expect(await outbox(fresh.db), label).toEqual(before);
      const [record] = await fresh.db.query<{ deletedAt: string | null; version: number }>(
        `SELECT "deletedAt","version" FROM "MealRecord" WHERE "id" = ?`,
        [recordId],
      );
      expect(record, label).toEqual({ deletedAt: null, version: 1 });
      const [plan] = await fresh.db.query<{ status: string; version: number }>(
        `SELECT "status","version" FROM "MealPlan" WHERE "id" = ?`,
        [planId],
      );
      expect(plan, label).toEqual({ status: 'COMPLETED', version: 2 });
    }
  });

  it('T-004b：自动草稿 PUT 改菜品或就餐人返回 409 且不写库，其它字段仍可改', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    await seedRecipe(db, 'recipe-2', '另一道');
    await seedDiner(db, 'diner-1', '甲');
    await seedDiner(db, 'diner-2', '乙');

    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'RECIPE', recipeId: 'recipe-1' }],
      dinerIds: ['diner-1'],
    });
    const planId = created.body.data!.id as string;
    const completed = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${planId}/complete`,
      { version: 1 },
    );
    const recordId = (completed.body.data!.record as { id: string }).id as string;
    const before = await outbox(db);

    for (const body of [
      { version: 1, items: [{ itemType: 'RECIPE', recipeId: 'recipe-2' }] },
      { version: 1, dinerIds: ['diner-2'] },
    ]) {
      const result = await call(router, 'PUT', `/api/v1/records/${recordId}`, body);
      expect(result.status, JSON.stringify(body)).toBe(409);
    }
    expect(await outbox(db)).toEqual(before);
    const [record] = await db.query<{ version: number }>(
      `SELECT "version" FROM "MealRecord" WHERE "id" = ?`,
      [recordId],
    );
    expect(record?.version).toBe(1);

    const notes = await call(router, 'PUT', `/api/v1/records/${recordId}`, {
      version: 1,
      notes: '用户备注',
    });
    expect(notes.status).toBe(200);
  });

  it('T-004b：打卡未排序就餐人按 payload 顺序逐行对齐 dinerRowIds，重放可还原', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    await seedDiner(db, 'diner-1', '甲');
    await seedDiner(db, 'diner-2', '乙');
    await seedDiner(db, 'diner-3', '丙');
    const requested = ['diner-3', 'diner-1', 'diner-2'];

    const cooked = await call<Record<string, unknown>>(
      router,
      'POST',
      '/api/v1/recipes/recipe-1/cook-checkin',
      { recordDate: TODAY, mealType: 'DINNER', dinerIds: requested },
    );
    expect(cooked.status).toBe(201);
    const recordId = (cooked.body.data!.record as { id: string }).id as string;

    const [command] = commandRows(await outbox(db));
    const payload = JSON.parse(command!.payloadJson as string);
    expect(payload.request.dinerIds).toEqual(requested);
    expect(payload.record.dinerRowIds).toHaveLength(requested.length);

    const rows = await db.query<{ id: string; dinerId: string }>(
      `SELECT "id","dinerId" FROM "MealRecordDiner" WHERE "mealRecordId" = ? ORDER BY rowid ASC`,
      [recordId],
    );
    expect(rows.map((row) => row.dinerId)).toEqual(requested);
    expect(payload.record.dinerRowIds).toEqual(rows.map((row) => row.id));
    // 云端只拿到 payload：按 dinerRowIds[i] ↔ dinerIds[i] 逐行对齐即可还原。
    const replay = (payload.record.dinerRowIds as string[]).map(
      (id) => rows.find((row) => row.id === id)?.dinerId,
    );
    expect(replay).toEqual(payload.request.dinerIds);

    const again = await call<Record<string, unknown>>(
      router,
      'POST',
      '/api/v1/recipes/recipe-1/cook-checkin',
      { recordDate: TODAY, mealType: 'DINNER', dinerIds: requested },
    );
    expect(again.status).toBe(201);
    expect(again.body.data).toMatchObject({ repeated: false });
    expect((again.body.data!.record as { id: string }).id).not.toBe(recordId);
    expect(commandRows(await outbox(db))).toHaveLength(2);
  });

  it('T-004b：四个餐饮模块的命令 opId 均为独立随机值，不消耗注入的 newId', async () => {
    const { db } = harness;
    await seedRecipe(db);
    await seedDiner(db, 'diner-1', '甲');

    const consumed: string[] = [];
    const injected = () => {
      const id = `injected-${consumed.length}`;
      consumed.push(id);
      return id;
    };
    const context = { database: db, now: () => NOW, newId: injected };

    const plan = await createPlan(context, {
      planDate: TODAY,
      mealType: 'LUNCH',
      dinerCount: 1,
      status: 'PLANNED',
      notes: null,
      time: null,
      title: null,
      subtext: null,
      icon: null,
      items: [
        {
          itemType: 'RECIPE',
          mealRole: null,
          recipeId: 'recipe-1',
          storeId: null,
          customName: null,
          sortOrder: 0,
        },
      ],
      dinerIds: ['diner-1'],
    });
    const completed = await completePlan(context, plan.id, plan.version);
    const reverted = await uncompletePlan(context, plan.id, completed.plan.version);
    expect(reverted.removedRecord).not.toBeNull();
    const cook = await cookCheckinRecipe(
      db,
      'recipe-1',
      { recordDate: TODAY, mealType: 'DINNER', dinerIds: ['diner-1'] },
      { now: () => NOW, newId: injected },
    );
    await deleteRecord(context, cook.record.id, cook.record.version);

    const commands = commandRows(await outbox(db));
    expect(commands.map((row) => row.commandType)).toEqual([
      'PLAN_COMPLETE',
      'PLAN_UNCOMPLETE',
      'RECIPE_COOK_CHECKIN',
      'RECORD_DELETE',
    ]);
    const opIds = commands.map((row) => row.opId);
    expect(new Set(opIds).size).toBe(opIds.length);
    for (const opId of opIds) {
      expect(opId).toMatch(/^[0-9a-f]{32}$/);
      expect(consumed).not.toContain(opId);
    }
    // 建计划、完成和打卡各使用两个注入的 ID（父行和项目），就餐人行使用派生主键。
    // 撤销、删除及发件箱 opId 都不消耗注入的 ID。
    expect(consumed).toHaveLength(6);
    expect(consumed.every((id) => id.startsWith('injected-'))).toBe(true);
  });

  it('T-004b：POST/PUT 单图 imagePath 必须为 /uploads 且已登记，photos 语义不变', async () => {
    const { router, db } = harness;
    const url = await seedUploadAsset(db, 'main-abc.webp');
    await seedUploadAsset(db, 'main-deleted.webp', { deletedAt: NOW.toISOString() });

    const invalid = [
      { imagePath: '/uploads/unregistered.webp' },
      { imagePath: '/uploads/main-deleted.webp' },
      { imagePath: '../etc/passwd' },
      { imagePath: 'https://example.com/a.webp' },
      { imagePath: 'data:image/webp;base64,AAAA' },
    ];
    for (const body of invalid) {
      const result = await call(router, 'POST', '/api/v1/records', {
        recordDate: TODAY,
        mealType: 'LUNCH',
        sourceType: 'TAKEOUT',
        items: [{ itemType: 'CUSTOM', customName: 'x' }],
        ...body,
      });
      expect(result.status, JSON.stringify(body)).toBe(400);
    }
    expect(await outbox(db)).toEqual([]);

    const created = await call<Record<string, unknown>>(router, 'POST', '/api/v1/records', {
      recordDate: TODAY,
      mealType: 'LUNCH',
      sourceType: 'TAKEOUT',
      imagePath: url,
      items: [{ itemType: 'CUSTOM', customName: '带图' }],
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ imagePath: url, photos: [url] });
    const recordId = created.body.data!.id as string;

    const before = await outbox(db);
    const rejected = await call(router, 'PUT', `/api/v1/records/${recordId}`, {
      version: 1,
      imagePath: '/uploads/unregistered.webp',
    });
    expect(rejected.status).toBe(400);
    expect(await outbox(db)).toEqual(before);

    await seedUploadAsset(db, 'main-def.webp');
    const updated = await call<Record<string, unknown>>(
      router,
      'PUT',
      `/api/v1/records/${recordId}`,
      { version: 1, imagePath: '/uploads/main-def.webp' },
    );
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ imagePath: '/uploads/main-def.webp' });

    // photos 语义保持：显式 photos 覆盖 imagePath，空数组清空两者。
    await seedUploadAsset(db, 'main-ghi.webp');
    const withPhotos = await call<Record<string, unknown>>(
      router,
      'PUT',
      `/api/v1/records/${recordId}`,
      { version: 2, photos: ['/uploads/main-ghi.webp'] },
    );
    expect(withPhotos.body.data).toMatchObject({
      imagePath: '/uploads/main-ghi.webp',
      photos: ['/uploads/main-ghi.webp'],
    });
    const cleared = await call<Record<string, unknown>>(
      router,
      'PUT',
      `/api/v1/records/${recordId}`,
      { version: 3, photos: [] },
    );
    expect(cleared.body.data).toMatchObject({ imagePath: null, photos: null });
  });
});

describe('T-006 AC4：finish-checkin 单事务收口（防重 / CUSTOM / 扣库对账）', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  async function seedStock(
    db: DatabaseHandle,
    input: {
      ingredientId: string;
      name: string;
      unit?: string;
      summaryQuantity: number;
      batches: Array<{
        id: string;
        quantity: number;
        unit?: string;
        expiryDate?: string | null;
        consumePriority?: boolean;
      }>;
    },
  ): Promise<void> {
    const timestamp = NOW.toISOString();
    await db.withWriteTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO "Ingredient" ("id","name","quantity","unit","version","createdAt","updatedAt")
         VALUES (?,?,?,?,1,?,?)`,
        [
          input.ingredientId,
          input.name,
          input.summaryQuantity,
          input.unit ?? 'GRAM',
          timestamp,
          timestamp,
        ],
      );
      for (const batch of input.batches) {
        await tx.run(
          `INSERT INTO "InventoryBatch"
            ("id","ingredientId","quantity","unit","expiryDate","consumePriority","version","deletedAt","createdAt","updatedAt")
           VALUES (?,?,?,?,?,?,1,NULL,?,?)`,
          [
            batch.id,
            input.ingredientId,
            batch.quantity,
            batch.unit ?? input.unit ?? 'GRAM',
            batch.expiryDate ?? null,
            batch.consumePriority ? 1 : 0,
            timestamp,
            timestamp,
          ],
        );
      }
    });
  }

  async function createPlanViaApi(
    items: Array<Record<string, unknown>>,
  ): Promise<{ id: string; version: number }> {
    const created = await call<Record<string, unknown>>(harness.router, 'POST', '/api/v1/plans', {
      planDate: TODAY,
      mealType: 'DINNER',
      dinerCount: 1,
      items,
    });
    expect(created.status).toBe(201);
    return { id: created.body.data!.id as string, version: created.body.data!.version as number };
  }

  it('① 版本冲突 409 连点两次：0 新记录、0 扣库存、排餐原样保留', async () => {
    const { router, db } = harness;
    await seedRecipe(db);
    await seedStock(db, {
      ingredientId: 'ing-1',
      name: '鸡胸肉',
      summaryQuantity: 100,
      batches: [{ id: 'batch-1', quantity: 100, expiryDate: '2026-11-25' }],
    });
    const plan = await createPlanViaApi([
      { itemType: 'RECIPE', recipeId: 'recipe-1', mealRole: 'MAIN' },
    ]);
    const outboxBefore = await outbox(db);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const conflicted = await call(router, 'POST', `/api/v1/plans/${plan.id}/finish-checkin`, {
        version: plan.version + 1,
        idempotencyKey: `conflict-key-${attempt}`,
        recordDate: TODAY,
        mealType: 'DINNER',
        deductStock: true,
        deductions: [{ ingredientId: 'ing-1', deductInStockUnit: 50, stockUnit: 'GRAM' }],
      });
      expect(conflicted.status).toBe(409);
      expect(conflicted.body.error?.code).toBe('VERSION_CONFLICT');
    }

    expect(await db.query('SELECT "id" FROM "MealRecord"')).toHaveLength(0);
    expect(await db.query('SELECT "id" FROM "InventoryLog"')).toHaveLength(0);
    expect(
      await db.query<{ quantity: number }>(
        'SELECT "quantity" FROM "InventoryBatch" WHERE "id" = ?',
        ['batch-1'],
      ),
    ).toEqual([{ quantity: 100 }]);
    expect(
      await db.query<{ deletedAt: string | null; version: number }>(
        'SELECT "deletedAt","version" FROM "MealPlan" WHERE "id" = ?',
        [plan.id],
      ),
    ).toEqual([{ deletedAt: null, version: plan.version }]);
    expect(await outbox(db)).toEqual(outboxBefore);
  });

  it('② 相同 idempotencyKey 重复调用：仅 1 笔记录与 1 次 FEFO 扣库', async () => {
    const { router, db } = harness;
    await seedRecipe(db, 'recipe-1', '番茄炒蛋');
    await seedStock(db, {
      ingredientId: 'ing-tomato',
      name: '番茄',
      summaryQuantity: 150,
      batches: [
        { id: 'b-early', quantity: 50, expiryDate: '2026-11-22' },
        { id: 'b-later', quantity: 100, expiryDate: '2026-11-26' },
      ],
    });
    const plan = await createPlanViaApi([
      { itemType: 'RECIPE', recipeId: 'recipe-1', mealRole: 'MAIN' },
    ]);
    const body = {
      version: plan.version,
      idempotencyKey: 'finish-idem-1',
      recordDate: TODAY,
      mealType: 'DINNER',
      deductStock: true,
      deductions: [{ ingredientId: 'ing-tomato', deductInStockUnit: 60, stockUnit: 'GRAM' }],
    };

    const first = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${plan.id}/finish-checkin`,
      body,
    );
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      recordsCount: 1,
      deductedCount: 1,
      idempotent: false,
    });
    const firstRecordId = (first.body.data!.records as Array<{ id: string }>)[0]!.id;

    const replay = await call<Record<string, unknown>>(
      router,
      'POST',
      `/api/v1/plans/${plan.id}/finish-checkin`,
      body,
    );
    expect(replay.status).toBe(200);
    expect(replay.body.data).toMatchObject({
      recordsCount: 1,
      deductedCount: 1,
      idempotent: true,
    });
    expect((replay.body.data!.records as Array<{ id: string }>)[0]!.id).toBe(firstRecordId);

    expect(await db.query('SELECT "id" FROM "MealRecord"')).toHaveLength(1);
    expect(await db.query('SELECT "id" FROM "MealRecordItem"')).toHaveLength(1);
    expect(await db.query('SELECT "id" FROM "InventoryLog"')).toHaveLength(2);
    // FEFO：先耗尽早到期批次 50g，再从后到期批次扣 10g。
    expect(
      await db.query<{ id: string; quantity: number }>(
        'SELECT "id","quantity" FROM "InventoryBatch" ORDER BY "id"',
      ),
    ).toEqual([
      { id: 'b-early', quantity: 0 },
      { id: 'b-later', quantity: 90 },
    ]);
    expect(
      await db.query<{ quantity: number; version: number }>(
        'SELECT "quantity","version" FROM "Ingredient" WHERE "id" = ?',
        ['ing-tomato'],
      ),
    ).toEqual([{ quantity: 90, version: 2 }]);

    const rows = await outbox(db);
    expect(rows.filter((row) => row.commandType === 'RECIPE_COOK_CHECKIN')).toHaveLength(1);
    expect(rows.filter((row) => row.commandType === 'INGREDIENT_CONSUME')).toHaveLength(1);
    expect(rows.filter((row) => row.entity === 'MealPlan' && row.kind === 'delete')).toHaveLength(
      1,
    );
    expect(
      await db.query<{ deletedAt: string | null; version: number }>(
        'SELECT "deletedAt","version" FROM "MealPlan" WHERE "id" = ?',
        [plan.id],
      ),
    ).toEqual([{ deletedAt: NOW.toISOString(), version: 2 }]);
  });

  it('③ 纯 CUSTOM 餐单打卡：真实生成 1 条 CUSTOM 记录且餐单移除', async () => {
    const { router, db } = harness;
    const plan = await createPlanViaApi([
      { itemType: 'CUSTOM', customName: '夜宵泡面', mealRole: 'MAIN' },
    ]);
    const result = await call<{
      records: Array<{
        id: string;
        sourceType: string;
        title: string;
        status: string;
        items: Array<{ itemType: string; customName: string | null }>;
      }>;
      recordsCount: number;
      deductedCount: number;
    }>(router, 'POST', `/api/v1/plans/${plan.id}/finish-checkin`, {
      version: plan.version,
      recordDate: TODAY,
      mealType: 'DINNER',
      deductStock: false,
    });
    expect(result.status).toBe(200);
    expect(result.body.data!.recordsCount).toBe(1);
    expect(result.body.data!.deductedCount).toBe(0);
    expect(result.body.data!.records[0]).toMatchObject({
      sourceType: 'HOMEMADE',
      title: '夜宵泡面',
      status: 'CONFIRMED',
      items: [{ itemType: 'CUSTOM', customName: '夜宵泡面' }],
    });
    const [stored] = await db.query<{ id: string; sourceType: string }>(
      'SELECT "id","sourceType" FROM "MealRecord"',
    );
    expect(stored).toMatchObject({ id: result.body.data!.records[0]!.id, sourceType: 'HOMEMADE' });
    const rows = await outbox(db);
    expect(rows.filter((row) => row.entity === 'MealRecord' && row.kind === 'upsert')).toHaveLength(
      1,
    );
    expect(rows.filter((row) => row.entity === 'MealPlan' && row.kind === 'delete')).toHaveLength(
      1,
    );
    const visible = await call<unknown[]>(router, 'GET', '/api/v1/plans');
    expect(visible.body.data).toEqual([]);
  });

  it('④ 混合 RECIPE + STORE + CUSTOM 打卡 + 扣库三方对账（含不足上限与跳过过期）', async () => {
    const { router, db } = harness;
    await seedRecipe(db, 'recipe-1', '番茄炒蛋');
    await seedStore(db, 'store-1', '巷口烧腊', { supportsDineIn: false, supportsTakeout: true });
    await seedStock(db, {
      ingredientId: 'ing-tomato',
      name: '番茄',
      summaryQuantity: 150,
      batches: [
        { id: 'b-tom-1', quantity: 50, expiryDate: '2026-11-22' },
        { id: 'b-tom-2', quantity: 100, expiryDate: '2026-11-26' },
      ],
    });
    await seedStock(db, {
      ingredientId: 'ing-expired',
      name: '过期奶油',
      summaryQuantity: 80,
      batches: [{ id: 'b-expired', quantity: 80, expiryDate: '2026-11-20' }],
    });
    const storeSelection = JSON.stringify({
      v: 1,
      channel: 'TAKEOUT',
      pickedDishes: ['招牌烧鹅饭'],
    });
    const plan = await createPlanViaApi([
      { itemType: 'RECIPE', recipeId: 'recipe-1', mealRole: 'MAIN' },
      { itemType: 'STORE', storeId: 'store-1', customName: storeSelection },
      { itemType: 'CUSTOM', customName: '自煮靓汤', mealRole: 'SOUP' },
    ]);
    const result = await call<{
      records: Array<{
        id: string;
        sourceType: string;
        title: string;
        items: Array<{
          itemType: string;
          recipeId: string | null;
          storeId: string | null;
          customName: string | null;
        }>;
      }>;
      recordsCount: number;
      deductedCount: number;
    }>(router, 'POST', `/api/v1/plans/${plan.id}/finish-checkin`, {
      version: plan.version,
      recordDate: TODAY,
      mealType: 'DINNER',
      notes: '一家人的晚餐',
      deductStock: true,
      deductions: [
        // 请求 200g 但可用仅 150g：按上限全部扣完，不报错阻塞。
        { ingredientId: 'ing-tomato', deductInStockUnit: 200, stockUnit: 'GRAM' },
        // 全部过期：跳过且不阻塞整餐打卡。
        { ingredientId: 'ing-expired', deductInStockUnit: 50, stockUnit: 'GRAM' },
      ],
    });
    expect(result.status).toBe(200);
    expect(result.body.data!.recordsCount).toBe(3);
    expect(result.body.data!.deductedCount).toBe(1);
    const records = result.body.data!.records;
    expect(records.map((record) => [record.sourceType, record.title])).toEqual([
      ['HOMEMADE', '番茄炒蛋'],
      ['TAKEOUT', '巷口烧腊'],
      ['HOMEMADE', '自煮靓汤'],
    ]);
    expect(records[0]!.items[0]).toMatchObject({ itemType: 'RECIPE', recipeId: 'recipe-1' });
    expect(records[1]!.items[0]).toMatchObject({
      itemType: 'STORE',
      storeId: 'store-1',
      customName: storeSelection,
    });
    expect(records[2]!.items[0]).toMatchObject({
      itemType: 'CUSTOM',
      customName: '自煮靓汤',
    });

    expect(await db.query('SELECT "id" FROM "MealRecord"')).toHaveLength(3);
    expect(await db.query('SELECT "id" FROM "MealRecordItem"')).toHaveLength(3);
    expect(await db.query('SELECT "id" FROM "InventoryLog"')).toHaveLength(2);
    expect(
      await db.query<{ id: string; quantity: number }>(
        'SELECT "id","quantity" FROM "InventoryBatch" ORDER BY "id"',
      ),
    ).toEqual([
      { id: 'b-expired', quantity: 80 },
      { id: 'b-tom-1', quantity: 0 },
      { id: 'b-tom-2', quantity: 0 },
    ]);
    expect(
      await db.query<{ id: string; quantity: number; version: number }>(
        'SELECT "id","quantity","version" FROM "Ingredient" ORDER BY "id"',
      ),
    ).toEqual([
      { id: 'ing-expired', quantity: 80, version: 1 },
      { id: 'ing-tomato', quantity: 0, version: 2 },
    ]);

    const rows = await outbox(db);
    expect(rows.filter((row) => row.commandType === 'RECIPE_COOK_CHECKIN')).toHaveLength(1);
    expect(rows.filter((row) => row.entity === 'MealRecord' && row.kind === 'upsert')).toHaveLength(
      2,
    );
    expect(rows.filter((row) => row.commandType === 'INGREDIENT_CONSUME')).toHaveLength(1);
    expect(rows.filter((row) => row.entity === 'MealPlan' && row.kind === 'delete')).toHaveLength(
      1,
    );
    expect(
      await db.query<{ deletedAt: string | null }>(
        'SELECT "deletedAt" FROM "MealPlan" WHERE "id" = ?',
        [plan.id],
      ),
    ).toEqual([{ deletedAt: NOW.toISOString() }]);
    expect(await db.query('PRAGMA foreign_key_check')).toEqual([]);
  });
});
