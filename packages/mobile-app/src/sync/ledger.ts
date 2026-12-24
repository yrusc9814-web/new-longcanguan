/**
 * 本地账本读写原语：绑定配置、空库判定、27 表快照与「零回声」行应用。
 *
 * 铁律：从云端拉取/快照/恢复写入本地业务表时绝不写 `sync_outbox`
 * （否则每次拉取都会产生新的待推送操作，形成回声死循环）。
 */
import {
  SHOPPING_DEFAULT_LIST_ID,
  SHOPPING_DEFAULT_LIST_NAME,
  type HouseholdRole,
  type SyncRowChange,
} from '@dafan/shared/sync';

import type { DatabaseClient, WriteTransaction } from '../db/database.js';
import { DatabaseError } from '../db/errors.js';
import { BUSINESS_TABLES, SYNC_OUTBOX_TABLE, SYNC_STATE_TABLE } from '../db/schema.js';
import type { SqlValue } from '../db/types.js';

const CONFIG_TABLE = 'device_local_config';
const SET_TABLES = new Set<string>(BUSINESS_TABLES);

export interface LocalBinding {
  readonly cloudOrigin: string;
  readonly householdId: string;
  readonly memberId: string;
  readonly role: HouseholdRole;
  readonly generation: number;
}

interface ConfigRow {
  cloudOrigin: string | null;
  householdId: string | null;
  memberId: string | null;
  role: string | null;
  bindingGeneration: number;
}

export async function readBinding(
  database: Pick<DatabaseClient, 'query'>,
): Promise<LocalBinding | null> {
  const [row] = await database.query<ConfigRow>(
    `SELECT "cloudOrigin", "householdId", "memberId", "role", "bindingGeneration"
       FROM "${CONFIG_TABLE}" WHERE "id" = 1`,
  );
  if (!row?.cloudOrigin || !row.householdId || !row.memberId) return null;
  if (row.role !== 'OWNER' && row.role !== 'MEMBER') return null;
  return {
    cloudOrigin: row.cloudOrigin,
    householdId: row.householdId,
    memberId: row.memberId,
    role: row.role,
    generation: row.bindingGeneration,
  };
}

export interface BindingInput {
  readonly cloudOrigin: string;
  readonly householdId: string;
  readonly memberId: string;
  readonly role: HouseholdRole;
}

/** 写入绑定并推进代际；返回新代际。每次绑定/换绑都必须调用。 */
export async function writeBinding(
  database: DatabaseClient,
  input: BindingInput,
  now: () => Date,
  prepare?: (tx: WriteTransaction) => Promise<void>,
): Promise<number> {
  return database.withWriteTransaction(async (tx) => {
    await prepare?.(tx);
    const [row] = await tx.query<{ generation: number }>(
      `SELECT "bindingGeneration" AS generation FROM "${CONFIG_TABLE}" WHERE "id" = 1`,
    );
    const generation = (row?.generation ?? 0) + 1;
    await tx.run(
      `UPDATE "${CONFIG_TABLE}"
          SET "cloudOrigin" = ?, "householdId" = ?, "memberId" = ?, "role" = ?,
              "bindingGeneration" = ?, "updatedAt" = ?
        WHERE "id" = 1`,
      [
        input.cloudOrigin,
        input.householdId,
        input.memberId,
        input.role,
        generation,
        now().toISOString(),
      ],
    );
    return generation;
  });
}

/** 解绑：清空云端身份，代际继续前进，旧代际在途响应一律失效。 */
export async function clearBinding(database: DatabaseClient, now: () => Date): Promise<number> {
  return database.withWriteTransaction(async (tx) => {
    const [row] = await tx.query<{ generation: number }>(
      `SELECT "bindingGeneration" AS generation FROM "${CONFIG_TABLE}" WHERE "id" = 1`,
    );
    const generation = (row?.generation ?? 0) + 1;
    await tx.run(
      `UPDATE "${CONFIG_TABLE}"
          SET "cloudOrigin" = NULL, "householdId" = NULL, "memberId" = NULL, "role" = NULL,
              "bindingGeneration" = ?, "updatedAt" = ?
        WHERE "id" = 1`,
      [generation, now().toISOString()],
    );
    return generation;
  });
}

export async function readRole(
  database: Pick<DatabaseClient, 'query'>,
): Promise<HouseholdRole | null> {
  const [row] = await database.query<{ role: string | null }>(
    `SELECT "role" FROM "${CONFIG_TABLE}" WHERE "id" = 1`,
  );
  return row?.role === 'OWNER' || row?.role === 'MEMBER' ? row.role : null;
}

interface SettingsRow {
  appName?: unknown;
  subtitle?: unknown;
  defaultPort?: unknown;
  autoBackupEnabled?: unknown;
  autoDeductInventory?: unknown;
  defaultRepeatDays?: unknown;
  version?: unknown;
}

interface ShoppingListRow {
  name?: unknown;
  status?: unknown;
  notes?: unknown;
  version?: unknown;
  deletedAt?: unknown;
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

/**
 * 空库判定：只允许「默认未改动的 Settings(id=1)」+「0 项的默认购物清单」，
 * 其余 25 张业务表全空。
 */
export async function isLedgerEmpty(database: Pick<DatabaseClient, 'query'>): Promise<boolean> {
  for (const table of BUSINESS_TABLES) {
    if (table === 'Settings') {
      const rows = await database.query<SettingsRow>('SELECT * FROM "Settings"');
      if (rows.length > 1) return false;
      const row = rows[0];
      if (!row) continue;
      if (row.appName !== undefined && row.appName !== '搭饭小馆') return false;
      if (row.subtitle !== undefined && row.subtitle !== '让每一餐都更美好') return false;
      if (row.defaultPort !== undefined && row.defaultPort !== 8787) return false;
      if (row.autoBackupEnabled !== undefined && !truthy(row.autoBackupEnabled)) return false;
      if (row.autoDeductInventory !== undefined && truthy(row.autoDeductInventory)) return false;
      if (row.defaultRepeatDays !== undefined && row.defaultRepeatDays !== 0) return false;
      if (row.version !== undefined && row.version !== 1) return false;
      continue;
    }
    if (table === 'ShoppingList') {
      const rows = await database.query<{ id: unknown } & ShoppingListRow>(
        'SELECT * FROM "ShoppingList"',
      );
      if (rows.length > 1) return false;
      const row = rows[0];
      if (!row) continue;
      if (row.id !== SHOPPING_DEFAULT_LIST_ID) return false;
      if (row.name !== SHOPPING_DEFAULT_LIST_NAME) return false;
      if (row.status !== 'ACTIVE') return false;
      if (row.notes !== null && row.notes !== undefined) return false;
      if (row.version !== undefined && row.version !== 1) return false;
      if (row.deletedAt !== null && row.deletedAt !== undefined) return false;
      const [count] = await database.query<{ c: number }>(
        'SELECT COUNT(*) AS c FROM "ShoppingListItem" WHERE "shoppingListId" = ?',
        [SHOPPING_DEFAULT_LIST_ID],
      );
      if ((count?.c ?? 0) > 0) return false;
      continue;
    }
    if (table === 'ShoppingListItem') continue; // 已由默认清单行数覆盖。
    const [count] = await database.query<{ c: number }>(`SELECT COUNT(*) AS c FROM "${table}"`);
    if ((count?.c ?? 0) > 0) return false;
  }
  return true;
}

export async function readTableRows(
  database: Pick<DatabaseClient, 'query'>,
  table: string,
): Promise<Record<string, unknown>[]> {
  assertBusinessTable(table);
  return database.query<Record<string, unknown>>(`SELECT * FROM "${table}" ORDER BY rowid`);
}

export async function readAllRows(
  database: Pick<DatabaseClient, 'query'>,
): Promise<{ table: string; rows: Record<string, unknown>[] }[]> {
  const result: { table: string; rows: Record<string, unknown>[] }[] = [];
  for (const table of BUSINESS_TABLES) {
    result.push({ table, rows: await readTableRows(database, table) });
  }
  return result;
}

export function assertBusinessTable(table: string): void {
  if (!SET_TABLES.has(table)) throw new Error(`未知的同步表：${table}`);
}

function normalizeValue(value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return JSON.stringify(value);
}

export type ColumnCache = Map<string, Set<string>>;

export function createColumnCache(): ColumnCache {
  return new Map();
}

export async function tableColumns(
  database: Pick<DatabaseClient, 'query'>,
  cache: ColumnCache,
  table: string,
): Promise<Set<string>> {
  const cached = cache.get(table);
  if (cached) return cached;
  assertBusinessTable(table);
  const rows = await database.query<{ name: string }>(`PRAGMA table_info("${table}")`);
  const columns = new Set(rows.map((row) => row.name));
  if (columns.size === 0) throw new Error(`本地缺少业务表：${table}`);
  cache.set(table, columns);
  return columns;
}

/**
 * 复合自然唯一键：云端主键与本地随机主键不同但业务键相同时，必须先剪掉本地旧行，
 * 否则 `ON CONFLICT ("id")` 之外还会撞上这些唯一索引（见 shared 的 schema 索引）。
 * 只登记 shared DDL 中真实存在的唯一索引：`RecipeTool` 仅有普通索引，登记会误删同菜谱多工具行。
 */
const NATURAL_KEYS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  RecipeStep: [['recipeId', 'stepNo']],
  RecipeMealType: [['recipeId', 'mealType']],
  RecipeMealRole: [['recipeId', 'mealRole']],
  RecipeTag: [['recipeId', 'tagId']],
  StoreMealType: [['storeId', 'mealType']],
  MealPlanDiner: [['mealPlanId', 'dinerId']],
  MealRecordDiner: [['mealRecordId', 'dinerId']],
};

/** 删除本地同自然键、不同主键的旧行（云端胜出主键为准）。 */
async function clearNaturalKeyConflicts(
  tx: WriteTransaction,
  table: string,
  row: Record<string, unknown>,
  canonicalId: SqlValue,
): Promise<void> {
  for (const key of NATURAL_KEYS[table] ?? []) {
    const values = key.map((column) => normalizeValue(row[column]));
    if (values.some((value) => value === null)) continue;
    const where = key.map((column) => `"${column}" = ?`).join(' AND ');
    const stale = await tx.query<{ id: string }>(
      `SELECT "id" FROM "${table}" WHERE ${where} AND "id" <> ?`,
      [...values, canonicalId],
    );
    for (const duplicate of stale) {
      await tx.run(`DELETE FROM "${table}" WHERE "id" = ?`, [duplicate.id]);
    }
  }
}

/**
 * `Tag(name,type)` 自然唯一键对齐：云端胜出 ID 与本地旧 ID 不同时，先把
 * `RecipeTag.tagId` 引用整体迁移到胜出 ID（同菜谱已指向胜出 ID 的重复关联行先删），
 * 再移除本地旧 Tag 行，避免 `UNIQUE constraint failed: Tag.name, Tag.type`。
 */
async function alignTagNaturalKey(
  tx: WriteTransaction,
  row: Record<string, unknown>,
  canonicalId: SqlValue,
): Promise<void> {
  if (typeof row.name !== 'string') return;
  // `Tag_name_type_key` 不含 deletedAt：软删行同样占用自然键，本地同键旧行必须让位，
  // 引用整体迁移到云端胜出 ID（指向软删行的引用合法，与云端事实一致）。
  const type = typeof row.type === 'string' ? row.type : 'GENERAL';
  const stale = await tx.query<{ id: string }>(
    `SELECT "id" FROM "Tag" WHERE "name" = ? AND "type" = ? AND "id" <> ?`,
    [row.name, type, canonicalId],
  );
  for (const duplicate of stale) {
    await tx.run(
      `DELETE FROM "RecipeTag"
        WHERE "tagId" = ?
          AND "recipeId" IN (SELECT "recipeId" FROM "RecipeTag" WHERE "tagId" = ?)`,
      [duplicate.id, canonicalId],
    );
    await tx.run(`UPDATE "RecipeTag" SET "tagId" = ? WHERE "tagId" = ?`, [
      canonicalId,
      duplicate.id,
    ]);
    await tx.run('DELETE FROM "Tag" WHERE "id" = ?', [duplicate.id]);
  }
}

/** 该聚合根是否仍有未确认（pending/inflight）的发件箱操作。 */
async function hasPendingOperations(
  tx: WriteTransaction,
  entity: string,
  entityId: SqlValue,
): Promise<boolean> {
  const [pending] = await tx.query<{ id: string }>(
    `SELECT "id" FROM "${SYNC_OUTBOX_TABLE}"
      WHERE "entity" = ? AND "entityId" = ? AND "state" IN ('pending','inflight') LIMIT 1`,
    [entity, entityId],
  );
  return Boolean(pending);
}

/**
 * 槽位阻塞判定：同一 `(planDate, mealType)`、`deletedAt IS NULL` 的槽位上存在
 * 另一个本地排餐，且它仍有 pending/inflight 发件箱操作（无论是否本地新建）。
 *
 * 云端权威行此时不得占据该槽位：本地排餐还没推送，先让它落地再删会在冲突收敛前
 * 误删用户数据；等对方推送失败、由 409 权威集合与增量拉取统一收敛。
 */
async function planSlotBlocked(
  tx: WriteTransaction,
  row: Record<string, unknown>,
  canonicalId: SqlValue,
): Promise<boolean> {
  if (row.deletedAt !== null && row.deletedAt !== undefined) return false;
  if (typeof row.planDate !== 'string' || typeof row.mealType !== 'string') return false;
  const holders = await tx.query<{ id: string }>(
    `SELECT "id" FROM "MealPlan"
      WHERE "planDate" = ? AND "mealType" = ? AND "deletedAt" IS NULL AND "id" <> ?`,
    [row.planDate, row.mealType, canonicalId],
  );
  for (const holder of holders) {
    if (await hasPendingOperations(tx, 'MealPlan', holder.id)) return true;
  }
  return false;
}

/** 批量收集一批变更命中的被阻塞槽位（`MealPlan` id）。 */
export async function collectBlockedPlans(
  tx: WriteTransaction,
  changes: readonly SyncRowChange[],
): Promise<Set<string>> {
  const blocked = new Set<string>();
  for (const change of changes) {
    if (change.table !== 'MealPlan' || change.row === null) continue;
    if (await planSlotBlocked(tx, change.row, normalizeValue(change.id))) {
      blocked.add(String(change.id));
    }
  }
  return blocked;
}

/**
 * `MealPlan(planDate,mealType) WHERE deletedAt IS NULL` 部分唯一索引：云端权威行
 * 要占用同一槽位时，本地不同 ID 的排餐必须先让位。
 *
 * 只有完全没有待推操作的占位行才允许被删除（父行与子行一起删；没有待推操作时
 * 本来也没有发件箱行需要清理）。只要占位行还有 pending/inflight 操作，无论它是
 * 本地新建还是既有排餐改期，都返回 `false`，由调用方跳过权威行并记为阻塞。
 */
async function clearPlanSlot(
  tx: WriteTransaction,
  row: Record<string, unknown>,
  canonicalId: SqlValue,
): Promise<boolean> {
  if (await planSlotBlocked(tx, row, canonicalId)) return false;
  if (row.deletedAt !== null && row.deletedAt !== undefined) return true;
  if (typeof row.planDate !== 'string' || typeof row.mealType !== 'string') return true;
  const holders = await tx.query<{ id: string }>(
    `SELECT "id" FROM "MealPlan"
      WHERE "planDate" = ? AND "mealType" = ? AND "deletedAt" IS NULL AND "id" <> ?`,
    [row.planDate, row.mealType, canonicalId],
  );
  for (const holder of holders) {
    await tx.run('DELETE FROM "MealPlanItem" WHERE "mealPlanId" = ?', [holder.id]);
    await tx.run('DELETE FROM "MealPlanDiner" WHERE "mealPlanId" = ?', [holder.id]);
    await tx.run('DELETE FROM "MealPlan" WHERE "id" = ?', [holder.id]);
  }
  return true;
}

/**
 * 在已打开的事务内按行应用云端数据。
 *
 * - `row === null`：物理删除；软删由服务端下发完整行表达，绝不在此推断。
 * - 其余：先对齐本地同自然键旧行（主键可能不同），再按主键原地更新，保留外键引用。
 *
 * 注意：事务内的一切查询必须走 `tx`；`DatabaseClient.query` 会排队等待同一把写锁，
 * 在事务回调里调用会自我死锁。
 */
export interface ApplyRowChangesOptions {
  /** 已判定被阻塞的排餐（槽位被本地待推排餐占据）：本批对应行与子行一律跳过。 */
  readonly blockedPlans?: ReadonlySet<string>;
  /** 已判定要跳过的记录（来源计划待推/唯一索引争用）：本批对应行与子行一律跳过。 */
  readonly skippedRecords?: ReadonlySet<string>;
}

export interface ApplyRowChangesResult {
  /** 本轮因槽位被占而跳过的排餐 id（过滤前）。 */
  readonly blockedPlans: ReadonlySet<string>;
  /** 本轮因来源争用而跳过的记录 id（过滤前）。 */
  readonly skippedRecords: ReadonlySet<string>;
  /** 其中本地主表确实不存在、需要把引用列暂置 NULL 的排餐 id。 */
  readonly missingPlans: ReadonlySet<string>;
  /** 其中本地主表确实不存在、需要把引用列暂置 NULL 的记录 id。 */
  readonly missingRecords: ReadonlySet<string>;
}

/** 目标主键在本地业务表中确实不存在的子集；已存在的行由 SQLite 外键天然约束。 */
export async function missingRowIds(
  tx: WriteTransaction,
  table: 'MealPlan' | 'MealRecord',
  ids: ReadonlySet<string>,
): Promise<Set<string>> {
  const missing = new Set(ids);
  if (missing.size === 0) return missing;
  const values = [...missing];
  const rows = await tx.query<{ id: unknown }>(
    `SELECT "id" FROM "${table}" WHERE "id" IN (${values.map(() => '?').join(', ')})`,
    values,
  );
  for (const row of rows) missing.delete(String(row.id));
  return missing;
}

/**
 * 在已打开的事务内按行应用云端数据。
 *
 * - `row === null`：物理删除；软删由服务端下发完整行表达，绝不在此推断。
 * - 其余：先对齐本地同自然键旧行（主键可能不同），再按主键原地更新，保留外键引用。
 * - 被阻塞/跳过的排餐与记录整行跳过，子行同进退；只有引用**本地确实缺失**的主键时，
 *   才把可空关联列本轮暂置 NULL，已存在的外键目标绝不误置空。
 *
 * 注意：事务内的一切查询必须走 `tx`；`DatabaseClient.query` 会排队等待同一把写锁，
 * 在事务回调里调用会自我死锁。
 */
export async function applyRowChanges(
  tx: WriteTransaction,
  cache: ColumnCache,
  changes: readonly SyncRowChange[],
  options: ApplyRowChangesOptions = {},
): Promise<ApplyRowChangesResult> {
  const blockedPlans = new Set(options.blockedPlans ?? []);
  const skippedRecords = new Set(options.skippedRecords ?? []);
  if (changes.length === 0) {
    return { blockedPlans, skippedRecords, missingPlans: new Set(), missingRecords: new Set() };
  }
  await tx.exec('PRAGMA defer_foreign_keys = ON');
  // 先合并本批次自身命中的阻塞槽位与待推来源计划占用的记录，父/子同进退。
  for (const id of await collectBlockedPlans(tx, changes)) blockedPlans.add(id);
  for (const id of await prepareSourcePlanRecords(tx, changes)) skippedRecords.add(id);
  const missingPlans = await missingRowIds(tx, 'MealPlan', blockedPlans);
  const missingRecords = await missingRowIds(tx, 'MealRecord', skippedRecords);
  for (const change of changes) {
    const table = String(change.table);
    if (!SET_TABLES.has(table)) continue;
    if (table === 'MealPlan' && blockedPlans.has(String(change.id))) continue;
    if (table === 'MealRecord' && skippedRecords.has(String(change.id))) continue;
    const childColumns: Record<string, readonly ['MealPlan' | 'MealRecord', string]> = {
      MealPlanItem: ['MealPlan', 'mealPlanId'],
      MealPlanDiner: ['MealPlan', 'mealPlanId'],
      MealRecordItem: ['MealRecord', 'mealRecordId'],
      MealRecordDiner: ['MealRecord', 'mealRecordId'],
    };
    const childColumn = childColumns[table];
    if (childColumn && (blockedPlans.size > 0 || skippedRecords.size > 0)) {
      const [parentTable, column] = childColumn;
      const parentId =
        change.row?.[column] ??
        (
          await tx.query<Record<string, unknown>>(
            `SELECT "${column}" FROM "${table}" WHERE "id" = ?`,
            [change.id as string | number],
          )
        )[0]?.[column];
      const parents = parentTable === 'MealPlan' ? blockedPlans : skippedRecords;
      if (parents.has(String(parentId))) continue;
    }
    const columns = await tableColumns(tx, cache, table);
    if (change.row === null) {
      await tx.run(`DELETE FROM "${table}" WHERE "id" = ?`, [normalizeValue(change.id)]);
      continue;
    }
    const row = detachMissingReferences(change.row, table, missingPlans, missingRecords);
    const id = normalizeValue(change.id);
    if (table === 'Tag') await alignTagNaturalKey(tx, row, id);
    else await clearNaturalKeyConflicts(tx, table, row, id);
    if (table === 'MealPlan' && !(await clearPlanSlot(tx, row, id))) {
      blockedPlans.add(String(change.id));
      continue;
    }
    const entries = Object.entries(row).filter(
      ([column]) => columns.has(column) && column !== undefined,
    );
    if (entries.length === 0) continue;
    const placeholders = entries.map(() => '?').join(', ');
    const updates = entries
      .filter(([column]) => column !== 'id')
      .map(([column]) => `"${column}" = excluded."${column}"`)
      .join(', ');
    await tx.run(
      `INSERT INTO "${table}" (${entries.map(([column]) => `"${column}"`).join(', ')})
       VALUES (${placeholders}) ON CONFLICT ("id") DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`,
      entries.map(([, value]) => normalizeValue(value)),
    );
  }
  return { blockedPlans, skippedRecords, missingPlans, missingRecords };
}

/**
 * 引用本地缺失排餐/记录的关联列本轮暂置 NULL：目标行本轮不落库，若不下抄会悬空；
 * 目标主键已存在时保持原值，避免把 `epoch >= 2` 基线或已同步行的既有外键误置空。
 */
function detachMissingReferences(
  row: Record<string, unknown>,
  table: string,
  missingPlans: ReadonlySet<string>,
  missingRecords: ReadonlySet<string>,
): Record<string, unknown> {
  if (missingPlans.size === 0 && missingRecords.size === 0) return row;
  const columns: readonly (readonly [string, ReadonlySet<string>])[] =
    table === 'MealRecord'
      ? [
          ['sourceMealPlanId', missingPlans],
          ['relatedPlanId', missingPlans],
        ]
      : table === 'InventoryLog'
        ? [
            ['relatedPlanId', missingPlans],
            ['relatedRecordId', missingRecords],
          ]
        : table === 'UploadAsset'
          ? [['mealRecordId', missingRecords]]
          : [];
  if (columns.length === 0) return row;
  let next: Record<string, unknown> | null = null;
  for (const [column, missing] of columns) {
    const value = row[column];
    if (typeof value !== 'string' || !missing.has(value)) continue;
    next ??= { ...row };
    next[column] = null;
  }
  return next ?? row;
}

/**
 * `MealRecord.sourceMealPlanId` 唯一索引占用预判（只读）。
 *
 * 同一来源计划已被另一条记录占用，且该来源计划或其旧记录仍有未确认发件箱操作时，
 * 新记录本轮必须整条跳过：先删旧记录会丢掉用户尚未推送的事实。
 *
 * 同批里还要写入/删除的旧记录也不在这里处理，留给正常循环按权威事实落地。
 */
export async function contendedRecords(
  tx: WriteTransaction,
  changes: readonly SyncRowChange[],
): Promise<Set<string>> {
  const skipped = new Set<string>();
  const batchRecords = new Set(
    changes
      .filter((change) => change.table === 'MealRecord' && change.row !== null)
      .map((change) => String(change.id)),
  );
  for (const change of changes) {
    if (change.table !== 'MealRecord' || change.row === null) continue;
    const source = change.row.sourceMealPlanId;
    if (typeof source !== 'string' || source.length === 0) continue;
    const stale = await tx.query<{ id: string }>(
      `SELECT "id" FROM "MealRecord" WHERE "sourceMealPlanId" = ? AND "id" <> ? ORDER BY "id"`,
      [source, normalizeValue(change.id)],
    );
    if (stale.length === 0) continue;
    let blocked = await hasPendingOperations(tx, 'MealPlan', source);
    if (!blocked) {
      for (const record of stale) {
        if (await hasPendingOperations(tx, 'MealRecord', record.id)) {
          blocked = true;
          break;
        }
      }
    }
    if (blocked || stale.some((record) => batchRecords.has(record.id))) {
      skipped.add(String(change.id));
    }
  }
  return skipped;
}

/**
 * `MealRecord.sourceMealPlanId` 唯一索引的写入前预扫描与让位清理。
 *
 * 返回必须整条跳过的新记录 id；可以安全让位时，先按外键语义清理旧记录
 * （子行、日志引用），再交给正常写入，避免 `UNIQUE constraint failed`。
 */
async function prepareSourcePlanRecords(
  tx: WriteTransaction,
  changes: readonly SyncRowChange[],
): Promise<Set<string>> {
  const skipped = await contendedRecords(tx, changes);
  for (const change of changes) {
    if (change.table !== 'MealRecord' || change.row === null) continue;
    if (skipped.has(String(change.id))) continue;
    const source = change.row.sourceMealPlanId;
    if (typeof source !== 'string' || source.length === 0) continue;
    const stale = await tx.query<{ id: string }>(
      `SELECT "id" FROM "MealRecord" WHERE "sourceMealPlanId" = ? AND "id" <> ? ORDER BY "id"`,
      [source, normalizeValue(change.id)],
    );
    for (const record of stale) {
      await tx.run(`DELETE FROM "MealRecordItem" WHERE "mealRecordId" = ?`, [record.id]);
      await tx.run(`DELETE FROM "MealRecordDiner" WHERE "mealRecordId" = ?`, [record.id]);
      await tx.run(
        `UPDATE "InventoryLog" SET "relatedRecordId" = NULL WHERE "relatedRecordId" = ?`,
        [record.id],
      );
      await tx.run(`DELETE FROM "MealRecord" WHERE "id" = ?`, [record.id]);
    }
  }
  return skipped;
}

/** 外键依赖排序：父表先于子表。 */
export async function tableOrder(database: Pick<DatabaseClient, 'query'>): Promise<string[]> {
  const dependencies = new Map<string, Set<string>>();
  for (const table of BUSINESS_TABLES) {
    const foreignKeys = await database.query<{ table: string }>(
      `PRAGMA foreign_key_list("${table}")`,
    );
    dependencies.set(table, new Set(foreignKeys.map((key) => key.table)));
  }
  const ordered: string[] = [];
  while (dependencies.size > 0) {
    const ready = [...dependencies].filter(([, parents]) =>
      [...parents].every((parent) => parent === undefined || ordered.includes(parent)),
    );
    if (ready.length === 0) throw new Error('业务表外键顺序不可解析');
    for (const [table] of ready) {
      ordered.push(table);
      dependencies.delete(table);
    }
  }
  return ordered;
}

/** 发件箱水位：行数与最大 rowid，同一事务内与快照/备份一起读取。 */
export interface OutboxWatermark {
  readonly count: number;
  readonly maxRowId: number;
}

export async function readOutboxWatermark(
  client: Pick<DatabaseClient, 'query'> | Pick<WriteTransaction, 'query'>,
): Promise<OutboxWatermark> {
  const [row] = await client.query<{ count: number; maxRowId: number | null }>(
    `SELECT COUNT(*) AS "count", COALESCE(MAX(rowid), 0) AS "maxRowId" FROM "${SYNC_OUTBOX_TABLE}"`,
  );
  return {
    count: Number(row?.count ?? 0),
    maxRowId: Number(row?.maxRowId ?? 0),
  };
}

/**
 * 快照下载期间发件箱发生变化：整库替换必须中止，避免静默清空并发写入。
 * 继承 DatabaseError 以便穿越写事务边界时仍保留专用类型与原样回滚。
 */
export class OutboxChangedDuringSnapshotError extends DatabaseError {
  readonly reason = 'OUTBOX_CHANGED_DURING_SNAPSHOT';
  constructor(
    readonly expected: OutboxWatermark,
    readonly actual: OutboxWatermark,
  ) {
    super('INVALID_STATE', '快照下载期间本地发件箱发生变化，已中止整库替换', 409);
    this.name = 'OutboxChangedDuringSnapshotError';
  }
}

/** 整库替换（快照/云端恢复）：单事务内清空 27 表并写入新行。 */
export async function replaceAllRows(
  database: DatabaseClient,
  cache: ColumnCache,
  tables: readonly { table: string; rows: readonly Record<string, unknown>[] }[],
  state: { epoch: number; seq: number },
  options: {
    readonly clearOutbox?: boolean;
    /** 传入时在删除任何行之前校验 sync_outbox 水位，不一致立即抛错回滚。 */
    readonly expectedOutboxWatermark?: OutboxWatermark;
  } = {},
): Promise<number> {
  const ordered = await tableOrder(database);
  // 列集合必须在事务外预热：事务内不能再走 DatabaseClient.query（同一写锁会死锁）。
  await Promise.all(ordered.map((table) => tableColumns(database, cache, table)));
  const byTable = new Map(tables.map((entry) => [entry.table, entry.rows]));
  return database.withWriteTransaction(async (tx) => {
    if (options.expectedOutboxWatermark) {
      const current = await readOutboxWatermark(tx);
      if (
        current.count !== options.expectedOutboxWatermark.count ||
        current.maxRowId !== options.expectedOutboxWatermark.maxRowId
      ) {
        throw new OutboxChangedDuringSnapshotError(options.expectedOutboxWatermark, current);
      }
    }
    await tx.exec('PRAGMA defer_foreign_keys = ON');
    for (const table of [...ordered].reverse()) await tx.run(`DELETE FROM "${table}"`);
    let written = 0;
    for (const table of ordered) {
      const rows = byTable.get(table) ?? [];
      const columns = await tableColumns(tx, cache, table);
      for (const row of rows) {
        const entries = Object.entries(row).filter(([column]) => columns.has(column));
        if (entries.length === 0) continue;
        await tx.run(
          `INSERT OR REPLACE INTO "${table}" (${entries.map(([column]) => `"${column}"`).join(', ')})
           VALUES (${entries.map(() => '?').join(', ')})`,
          entries.map(([, value]) => normalizeValue(value)),
        );
        written += 1;
      }
    }
    await writeSyncState(tx, state.epoch, state.seq);
    // 与整库替换同事务：要么新库 + 空发件箱，要么全不生效（不留旧 opId 在新库上重推）。
    if (options.clearOutbox) await tx.run(`DELETE FROM "${SYNC_OUTBOX_TABLE}"`);
    return written;
  });
}

export async function readSyncState(
  database: Pick<DatabaseClient, 'query'>,
): Promise<{ epoch: number; lastSeq: number }> {
  const [row] = await database.query<{ epoch: number; last_sync_seq: string | null }>(
    `SELECT "epoch", "last_sync_seq" FROM "${SYNC_STATE_TABLE}" WHERE "id" = 1`,
  );
  const seq = Number(row?.last_sync_seq ?? 0);
  return {
    epoch: row?.epoch ?? 0,
    lastSeq: Number.isSafeInteger(seq) && seq > 0 ? seq : 0,
  };
}

export async function writeSyncState(
  tx: Pick<WriteTransaction, 'run'>,
  epoch: number,
  seq: number,
  now: () => Date = () => new Date(),
): Promise<void> {
  await tx.run(
    `UPDATE "${SYNC_STATE_TABLE}"
        SET "epoch" = ?, "last_sync_seq" = ?, "updatedAt" = ? WHERE "id" = 1`,
    [epoch, String(seq), now().toISOString()],
  );
}

export async function clearOutbox(
  tx: Pick<WriteTransaction, 'run'>,
  predicate: 'all' | 'epoch' = 'all',
  epoch?: number,
): Promise<void> {
  if (predicate === 'all') {
    await tx.run(`DELETE FROM "${SYNC_OUTBOX_TABLE}"`);
    return;
  }
  await tx.run(`DELETE FROM "${SYNC_OUTBOX_TABLE}" WHERE "epoch" <> ?`, [epoch ?? -1]);
}

export interface OutboxRow {
  readonly id: string;
  readonly opId: string;
  readonly entity: string;
  readonly entityId: string;
  readonly kind: 'upsert' | 'delete' | 'command';
  readonly commandType: string | null;
  readonly baseVersion: number | null;
  readonly payloadJson: string | null;
  readonly payloadHash: string | null;
  readonly epoch: number;
  readonly state: string;
  readonly attemptCount: number;
}

export async function pendingOutbox(
  database: Pick<DatabaseClient, 'query'>,
  epoch: number,
  limit: number,
): Promise<OutboxRow[]> {
  return database.query<OutboxRow>(
    `SELECT "id","opId","entity","entityId","kind","commandType","baseVersion","payloadJson",
            "payloadHash","epoch","state","attemptCount"
       FROM "${SYNC_OUTBOX_TABLE}"
      WHERE "epoch" = ? AND "state" IN ('pending','inflight')
      ORDER BY rowid LIMIT ?`,
    [epoch, limit],
  );
}

/**
 * 锚操作之后仍未确认的同根操作：本批之后留在发件箱里的同聚合根版本链后继。
 *
 * 这些操作会随本批被拒操作的版本链一起被丢弃，其载荷副根从未在云端发生过；
 * 推送前把它们触及的根一并告知服务端，409 的权威集合才能覆盖跨批次副根。
 */
export async function pendingSuccessors(
  database: Pick<DatabaseClient, 'query'>,
  epoch: number,
  root: { entity: string; entityId: string },
  afterOpId: string,
): Promise<OutboxRow[]> {
  return database.query<OutboxRow>(
    `SELECT "id","opId","entity","entityId","kind","commandType","baseVersion","payloadJson",
            "payloadHash","epoch","state","attemptCount"
       FROM "${SYNC_OUTBOX_TABLE}"
      WHERE "epoch" = ? AND "state" IN ('pending','inflight')
        AND "entity" = ? AND "entityId" = ?
        AND rowid > (SELECT rowid FROM "${SYNC_OUTBOX_TABLE}" WHERE "opId" = ?)
      ORDER BY rowid`,
    [epoch, root.entity, root.entityId, afterOpId],
  );
}

export async function outboxCount(
  database: Pick<DatabaseClient, 'query'>,
  epoch?: number,
): Promise<number> {
  const rows =
    epoch === undefined
      ? await database.query<{ c: number }>(`SELECT COUNT(*) AS c FROM "${SYNC_OUTBOX_TABLE}"`)
      : await database.query<{ c: number }>(
          `SELECT COUNT(*) AS c FROM "${SYNC_OUTBOX_TABLE}" WHERE "epoch" = ?`,
          [epoch],
        );
  return rows[0]?.c ?? 0;
}

/** 存在本地未确认写入的 (entity, entityId) 集合：拉取时这些行不得被远端覆盖。 */
export async function pendingEntityKeys(
  database: Pick<DatabaseClient, 'query'>,
  epoch: number,
): Promise<Set<string>> {
  const rows = await database.query<{ entity: string; entityId: string }>(
    `SELECT DISTINCT "entity", "entityId" FROM "${SYNC_OUTBOX_TABLE}" WHERE "epoch" = ?`,
    [epoch],
  );
  return new Set(rows.map((row) => `${row.entity}:${row.entityId}`));
}

export interface OutboxChainRow {
  readonly opId: string;
  readonly entity: string;
  readonly entityId: string;
  readonly kind: 'upsert' | 'delete' | 'command';
  readonly commandType: string | null;
  readonly baseVersion: number | null;
  readonly payloadJson: string | null;
}

/**
 * 删除指定操作，以及同一实体自该操作起（含）的全部后继操作：
 * 版本链已断，后继操作必然失败，留在发件箱只会反复被拒。
 *
 * 返回整条被丢弃操作链的明细：调用方据此把链上每个操作产生的本地副作用
 * （新建批次/日志、草稿记录、入库食材等）在同一个事务内一并回滚。
 */
export async function dropOperationChain(
  tx: WriteTransaction,
  target: { opId: string; entity: string; entityId: string },
): Promise<OutboxChainRow[]> {
  const [targetRow] = await tx.query<{ rowid: number }>(
    `SELECT rowid FROM "${SYNC_OUTBOX_TABLE}" WHERE "opId" = ?`,
    [target.opId],
  );
  // 同批多个拒绝项时，前一条链可能已经删掉本条：此时没有「自该 rowid 起」的语义，
  // 绝不能退回 rowid 0 把该聚合更早的未处理操作一起删掉。
  if (!targetRow) return [];
  const rows = await tx.query<OutboxChainRow & { rowid: number }>(
    `SELECT "opId","entity","entityId","kind","commandType","baseVersion","payloadJson", rowid
       FROM "${SYNC_OUTBOX_TABLE}"
      WHERE "entity" = ? AND "entityId" = ? AND rowid >= ? ORDER BY rowid`,
    [target.entity, target.entityId, targetRow.rowid],
  );
  for (const row of rows) {
    await tx.run(`DELETE FROM "${SYNC_OUTBOX_TABLE}" WHERE "opId" = ?`, [row.opId]);
  }
  return rows.map(({ opId, entity, entityId, kind, commandType, baseVersion, payloadJson }) => ({
    opId,
    entity,
    entityId,
    kind,
    commandType,
    baseVersion,
    payloadJson,
  }));
}

/** 删除单条操作（不连带后继）。 */
export async function dropOperation(
  tx: Pick<WriteTransaction, 'run'>,
  opId: string,
): Promise<void> {
  await tx.run(`DELETE FROM "${SYNC_OUTBOX_TABLE}" WHERE "opId" = ?`, [opId]);
}

export { BUSINESS_TABLES };
