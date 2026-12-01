/**
 * 发件箱推送：整批 `POST /api/sync/push`，按 ack/拒绝收敛本地发件箱。
 *
 * 契约（shared）：
 *   请求  { deviceId(=clientId), wsConnectionId?, operations: SyncOperation[] }
 *   响应  { acceptedOperationIds, rejected: [{operationId, code, serverVersion, ...}],
 *           acknowledgements: [{operationId, ackSeq, newVersion}] }
 *
 * 服务端对同一 `(clientId, opId)` 幂等，因此本地在收到 ack 前始终保持 `pending`，
 * 崩溃或超时后原样重推不会重复扣库存。
 */
import type {
  SyncAuthorityRoot,
  SyncEntityName,
  SyncOperation,
  SyncPushResult,
  SyncPushSuccessor,
  SyncRowChange,
} from '@dafan/shared/sync';

import type { DatabaseClient } from '../db/database.js';
import { SyncHttpError } from './http.js';
import type { SyncHttpClient } from './http.js';
import {
  dropOperation,
  dropOperationChain,
  pendingOutbox,
  pendingSuccessors,
  type OutboxChainRow,
  type OutboxRow,
} from './ledger.js';
import { applyPushConflicts, type ConvergeOutcome } from './pull.js';

/** 单条 successorRoots 提示的副根分片大小；服务端按同根合并多片。 */
const SUCCESSOR_ROOTS_CHUNK = 256;

/**
 * 云端在拒绝某个聚合根时附带该聚合的完整权威行集合（父行 + 全部相关子行）。
 * 端侧据此在同一个本地事务内回滚被丢操作链副作用并完整重对齐，
 * 不再依赖「拉取游标之后」的增量日志，避免跳过过的 sync_log 造成恢复缺口。
 */
export interface AuthoritativeEntityRows {
  readonly entity: SyncEntityName;
  readonly entityId: string;
  readonly rows: readonly SyncRowChange[];
  /**
   * `true` 表示该单元只是被权威子行外键引用的目标行：端侧只补插本地缺失行，
   * 不得删除本地子行或覆盖已有/待推送的聚合。默认 `false` 表示完整替换。
   */
  readonly dependency: boolean;
}

export interface PushConflict {
  readonly opId: string;
  readonly entity: string;
  readonly entityId: string;
  readonly code: string;
  readonly serverVersion: number | null;
  readonly ingredientId: string | null;
  readonly winner: Record<string, unknown> | null;
  readonly payload: Record<string, unknown> | null;
  /** 被本次拒绝连带丢弃的整条操作链（含被拒操作本身）。 */
  readonly chain: readonly OutboxChainRow[];
  /** 云端权威聚合行；旧版服务端可能为空。 */
  readonly authoritative: readonly AuthoritativeEntityRows[];
}

function readAuthoritative(raw: unknown): AuthoritativeEntityRows[] {
  if (!Array.isArray(raw)) return [];
  const result: AuthoritativeEntityRows[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const value = entry as {
      entity?: unknown;
      entityId?: unknown;
      rows?: unknown;
      dependency?: unknown;
    };
    if (typeof value.entity !== 'string' || typeof value.entityId !== 'string') continue;
    if (!Array.isArray(value.rows)) continue;
    result.push({
      entity: value.entity as SyncEntityName,
      entityId: value.entityId,
      rows: value.rows as SyncRowChange[],
      dependency: value.dependency === true,
    });
  }
  return result;
}

export interface PushResult {
  readonly accepted: number;
  readonly conflicts: PushConflict[];
  readonly outcomes: ReadonlyMap<string, ConvergeOutcome>;
  /** 服务端既未 ack 也未拒绝（异常守卫），保留待重推。 */
  readonly unresolved: number;
  /** 因待推排餐/争用记录暂缓落地或暂置 NULL、需在推送收敛后原地重放的权威单元。 */
  readonly deferredAuthoritative: readonly AuthoritativeEntityRows[];
  /** 本轮已完整落地的权威根 key（`entity\u0000entityId`），用于压掉更早的暂缓单元。 */
  readonly appliedAuthoritative: readonly string[];
}

export interface PushOptions {
  readonly database: DatabaseClient;
  readonly http: SyncHttpClient;
  readonly clientId: string;
  readonly epoch: number;
  readonly connectionId?: string | null;
  readonly batchSize?: number;
  readonly beforePush?: (operations: readonly SyncOperation[]) => Promise<void>;
  /** 单次调用最多发几批，默认 4。 */
  readonly maxBatches?: number;
}

function toOperation(row: OutboxRow): SyncOperation {
  const base = {
    id: row.opId,
    entity: row.entity as SyncOperation['entity'],
    entityId: row.entityId,
  } as const;
  const payload = row.payloadJson === null ? null : JSON.parse(row.payloadJson);
  if (row.kind === 'delete') {
    return {
      ...base,
      kind: 'delete',
      baseVersion: row.baseVersion ?? 0,
      deletedAt: (payload as { deletedAt: string } | null)?.deletedAt ?? '',
    };
  }
  if (row.kind === 'command') {
    return {
      ...base,
      kind: 'command',
      commandType: row.commandType as never,
      entity: row.entity as never,
      baseVersion: row.baseVersion as never,
      payload: (payload ?? {}) as never,
      payloadHash: row.payloadHash ?? '',
    };
  }
  return {
    ...base,
    kind: 'upsert',
    baseVersion: row.baseVersion,
    payload: (payload ?? {}) as never,
  };
}

function parseResult(raw: unknown): SyncPushResult {
  if (!raw || typeof raw !== 'object') throw new SyncHttpError(502, 'BAD_RESPONSE', '推送响应无效');
  const body = raw as Partial<SyncPushResult> & Record<string, unknown>;
  if (!Array.isArray(body.acceptedOperationIds) || !Array.isArray(body.rejected)) {
    throw new SyncHttpError(502, 'BAD_RESPONSE', '推送响应缺少 acceptedOperationIds/rejected');
  }
  return {
    acceptedOperationIds: body.acceptedOperationIds as string[],
    rejected: body.rejected,
    acknowledgements: Array.isArray(body.acknowledgements)
      ? (body.acknowledgements as SyncPushResult['acknowledgements'])
      : [],
  };
}

/** 命令载荷触及的副根（与服务端 `payloadRoots` 同口径）。 */
function payloadRoots(operation: SyncOperation): SyncAuthorityRoot[] {
  if (operation.kind !== 'command') return [];
  const payload = (operation.payload ?? {}) as Record<string, unknown>;
  const objectOf = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const idOf = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : null;
  const roots: SyncAuthorityRoot[] = [];
  const push = (entity: SyncEntityName, id: string | null) => {
    if (id) roots.push({ entity, entityId: id });
  };
  switch (operation.commandType) {
    case 'PLAN_COMPLETE':
      push('MealRecord', idOf(objectOf(payload.record)?.id));
      break;
    case 'PLAN_UNCOMPLETE':
      push('MealRecord', idOf(objectOf(payload.removedRecord)?.id));
      break;
    case 'RECORD_DELETE':
      push('MealPlan', idOf(objectOf(payload.revertedPlan)?.id));
      break;
    case 'RECIPE_COOK_CHECKIN':
      push('MealRecord', idOf(objectOf(payload.record)?.id));
      break;
    case 'SHOPPING_CHECKIN':
      for (const fact of Array.isArray(payload.inventory) ? payload.inventory : []) {
        push('Ingredient', idOf(objectOf(fact)?.ingredientId));
      }
      break;
    default:
      break;
  }
  return roots;
}

/**
 * 本批之后仍未确认的同根操作提示。
 *
 * 跨批次同根后继会随本批被拒操作整链丢弃，其载荷副根从未在云端发生过。
 * 只对本批出现过的根生成一项，`roots` = 每个后继自身根 + 命令载荷副根（去重）。
 */
async function collectSuccessorRoots(
  database: DatabaseClient,
  epoch: number,
  rows: readonly OutboxRow[],
): Promise<SyncPushSuccessor[]> {
  const anchors = new Map<string, { entity: SyncEntityName; entityId: string; last: OutboxRow }>();
  for (const row of rows) {
    const key = `${row.entity}\u0000${row.entityId}`;
    // rows 按 rowid 升序，最后一条即该根在本批的锚。
    anchors.set(key, {
      entity: row.entity as SyncEntityName,
      entityId: row.entityId,
      last: row,
    });
  }
  const result: SyncPushSuccessor[] = [];
  for (const anchor of anchors.values()) {
    const successors = await pendingSuccessors(
      database,
      epoch,
      { entity: anchor.entity, entityId: anchor.entityId },
      anchor.last.opId,
    );
    if (successors.length === 0) continue;
    const roots: SyncAuthorityRoot[] = [];
    const seen = new Set<string>();
    const add = (entity: unknown, entityId: unknown) => {
      if (typeof entity !== 'string' || typeof entityId !== 'string' || entityId.length === 0) {
        return;
      }
      const key = `${entity}\u0000${entityId}`;
      if (seen.has(key)) return;
      seen.add(key);
      roots.push({ entity: entity as SyncEntityName, entityId });
    };
    for (const successor of successors) {
      const operation = toOperation(successor);
      add(operation.entity, operation.entityId);
      for (const root of payloadRoots(operation)) add(root.entity, root.entityId);
    }
    if (roots.length > 0) {
      // 服务端单项提示有副根上限：按 256 分片，多片由服务端按同根合并，
      // 避免一次入库大量食材等合法链路把提示撑成 400 并卡死发件箱。
      for (let offset = 0; offset < roots.length; offset += SUCCESSOR_ROOTS_CHUNK) {
        result.push({
          entity: anchor.entity,
          entityId: anchor.entityId,
          roots: roots.slice(offset, offset + SUCCESSOR_ROOTS_CHUNK),
        });
      }
    }
  }
  return result;
}

/**
 * 推送直到发件箱清空或达到批次上限。
 *
 * 被拒操作链、其本地副作用与权威行在同一写事务内收敛。
 */
export async function pushOutbox(options: PushOptions): Promise<PushResult> {
  const batchSize = options.batchSize ?? 50;
  const maxBatches = options.maxBatches ?? 4;
  let accepted = 0;
  const conflicts: PushConflict[] = [];
  let outcomes: ReadonlyMap<string, ConvergeOutcome> = new Map();
  let unresolved = 0;
  const deferredAuthoritative = new Map<string, AuthoritativeEntityRows>();
  const appliedAuthoritative = new Set<string>();
  const mergeDeferred = (): void => {
    for (const outcome of outcomes.values()) {
      for (const unit of outcome.deferredAuthoritative) {
        deferredAuthoritative.set(`${unit.entity}\u0000${unit.entityId}`, unit);
      }
      for (const key of outcome.appliedAuthoritative) {
        appliedAuthoritative.add(key);
        deferredAuthoritative.delete(key);
      }
    }
  };

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await pendingOutbox(options.database, options.epoch, batchSize);
    if (rows.length === 0) break;

    const operations = rows.map(toOperation);
    const successorRoots = await collectSuccessorRoots(options.database, options.epoch, rows);
    await options.beforePush?.(operations);
    let raw: unknown;
    try {
      raw = await options.http.request('/api/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: options.clientId,
          ...(options.connectionId ? { wsConnectionId: options.connectionId } : {}),
          operations,
          ...(successorRoots.length > 0 ? { successorRoots } : {}),
        }),
      });
    } catch (error) {
      if (
        !(error instanceof SyncHttpError) ||
        error.status !== 409 ||
        !Array.isArray((error.body as Partial<SyncPushResult> | null)?.rejected)
      )
        throw error;
      raw = error.body;
    }
    const response = parseResult(raw);

    const acceptedIds = new Set(response.acceptedOperationIds);
    const rejectedIds = new Set(response.rejected.map((entry) => entry.operationId));
    const byId = new Map(rows.map((row) => [row.opId, row]));
    if (
      [...acceptedIds, ...rejectedIds].some((id) => !byId.has(id)) ||
      [...rejectedIds].some((id) => acceptedIds.has(id))
    ) {
      throw new SyncHttpError(502, 'BAD_RESPONSE', '推送响应的操作编号无效');
    }

    await options.database.withWriteTransaction(async (tx) => {
      for (const opId of acceptedIds) await dropOperation(tx, opId);
      for (const rejection of response.rejected) {
        const row = byId.get(rejection.operationId);
        if (!row) continue;
        const payload = row.payloadJson === null ? null : JSON.parse(row.payloadJson);
        // 版本链已断：自被拒操作起的全部同根后继（含跨批次）都必然失败，
        // 与 DO 的整体回滚同口径一并丢弃，副作用靠 409 权威集合统一回滚。
        const chain = await dropOperationChain(tx, {
          opId: row.opId,
          entity: row.entity,
          entityId: row.entityId,
        });
        conflicts.push({
          opId: row.opId,
          entity: row.entity,
          entityId: row.entityId,
          code: rejection.code,
          serverVersion: rejection.serverVersion,
          ingredientId: rejection.ingredientId ?? null,
          winner: (rejection.winner as Record<string, unknown> | undefined) ?? null,
          payload: payload as Record<string, unknown> | null,
          chain,
          authoritative: readAuthoritative(
            (rejection as { authoritative?: unknown }).authoritative,
          ),
        });
      }
      outcomes = await applyPushConflicts(tx, conflicts);
    });
    mergeDeferred();

    accepted += acceptedIds.size;
    for (const row of rows) {
      if (!acceptedIds.has(row.opId) && !rejectedIds.has(row.opId)) unresolved += 1;
    }
    if (rejectedIds.size > 0 || response.acceptedOperationIds.length === 0) break;
  }

  // 同一 key 若最终仍处于 deferred（更晚的冲突再次暂缓），不得被更早的 applied 压掉。
  for (const key of deferredAuthoritative.keys()) appliedAuthoritative.delete(key);
  return {
    accepted,
    conflicts,
    outcomes,
    unresolved,
    deferredAuthoritative: [...deferredAuthoritative.values()],
    appliedAuthoritative: [...appliedAuthoritative],
  };
}
