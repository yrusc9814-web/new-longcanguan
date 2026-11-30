import type { RETAINED_MODELS } from '../contracts/models.js';

export type SyncEntityName = (typeof RETAINED_MODELS)[number];

/** 游标为服务端签发的不透明值。 */
export type SyncCursor = string;

export type SyncValue = null | boolean | number | string | readonly SyncValue[] | SyncPayload;
export type SyncPayload = { readonly [key: string]: SyncValue };

export const SYNC_COMMAND_ENTITIES = {
  INGREDIENT_CONSUME: 'Ingredient',
  INGREDIENT_UPDATE_SYNC_BATCHES: 'Ingredient',
  PLAN_COMPLETE: 'MealPlan',
  PLAN_UNCOMPLETE: 'MealPlan',
  RECORD_DELETE: 'MealRecord',
  RECIPE_COOK_CHECKIN: 'MealRecord',
  SHOPPING_CHECKIN: 'ShoppingList',
} as const satisfies Record<string, SyncEntityName>;

export type SyncCommandType = keyof typeof SYNC_COMMAND_ENTITIES;

export type SyncCommandTarget = {
  [Command in SyncCommandType]: {
    readonly commandType: Command;
    readonly entity: (typeof SYNC_COMMAND_ENTITIES)[Command];
    readonly baseVersion: Command extends 'RECIPE_COOK_CHECKIN' ? number | null : number;
  };
}[SyncCommandType];

interface SyncOperationBase {
  /** 客户端生成的幂等操作 ID。 */
  readonly id: string;
  readonly entity: SyncEntityName;
  readonly entityId: string;
  /** 命令必须提供请求载荷的 SHA-256。旧实体操作可省略。 */
  readonly payloadHash?: string;
}

export type SyncOperation =
  | (SyncOperationBase & {
      readonly kind: 'upsert';
      /** 新建时为 null。 */
      readonly baseVersion: number | null;
      readonly payload: SyncPayload;
    })
  | (SyncOperationBase & {
      readonly kind: 'delete';
      readonly baseVersion: number;
      /** 删除唯一证据；服务端与端侧都以该值判定删除（与本地软删时间一致）。 */
      readonly deletedAt: string;
    })
  | (SyncOperationBase &
      SyncCommandTarget & {
        readonly kind: 'command';
        readonly payload: SyncPayload;
        readonly payloadHash: string;
      });

/** 权威聚合根：`entity` + `entityId` 唯一定位一行。 */
export interface SyncAuthorityRoot {
  readonly entity: SyncEntityName;
  readonly entityId: string;
}

/**
 * 跨批次同根后继提示：本批之后仍有同聚合根操作待推送时，
 * 由端侧把它们触及的根（自身根 + 命令载荷副根）一并告知服务端。
 *
 * 服务端拒绝本批操作后整条链在端侧被丢弃，这些副根从未在云端发生过，
 * 必须随 409 的权威集合一起交回端侧，否则跨批次那条操作造成的本地脏状态无法收敛。
 */
export interface SyncPushSuccessor {
  /** 后继操作自身的聚合根。 */
  readonly entity: SyncEntityName;
  readonly entityId: string;
  /** 后继操作触及的权威根（自身根 + 命令载荷副根，已去重）。 */
  readonly roots: readonly SyncAuthorityRoot[];
}

export interface SyncPushRequest {
  readonly deviceId: string;
  readonly wsConnectionId?: string;
  readonly operations: readonly SyncOperation[];
  /** 无跨批次后继时请求体不带该字段。 */
  readonly successorRoots?: readonly SyncPushSuccessor[];
}

export interface SyncRejection {
  readonly operationId: string;
  readonly code:
    'VERSION_CONFLICT' | 'IDEMPOTENCY_CONFLICT' | 'PLAN_SLOT_CONFLICT' | 'INSUFFICIENT_STOCK';
  readonly serverVersion: number | null;
  readonly ingredientId?: string;
  readonly winner?: SyncPayload;
  readonly authoritative?: readonly SyncAuthoritativeAggregate[];
}

export interface SyncAuthoritativeAggregate {
  readonly entity: SyncEntityName;
  readonly entityId: string;
  /** Full parent and child rows. Empty if the server has no matching aggregate. */
  readonly rows: readonly SyncRowChange[];
  /**
   * `true` 表示该单元只是被权威子行外键引用的目标行（如排餐条目引用的对端新菜谱）。
   * 端侧只补齐本地缺失行，不删除本地子行、不替换已有聚合；默认 `false` 表示
   * 完整替换该聚合的父子表。
   */
  readonly dependency?: boolean;
}

export interface SyncAcknowledgement {
  readonly operationId: string;
  readonly ackSeq: number;
  readonly newVersion: number;
}

export interface SyncPushResult {
  readonly acceptedOperationIds: readonly string[];
  readonly acknowledgements: readonly SyncAcknowledgement[];
  readonly rejected: readonly SyncRejection[];
}

/** Bare SQLite row, or null for a physical deletion. Soft deletes carry the complete row. */
export interface SyncRowChange {
  readonly table: SyncEntityName;
  readonly id: string | number;
  readonly row: SyncPayload | null;
}

export interface SyncJournalEntry {
  readonly seq: number;
  readonly operationId: string;
  readonly changes: readonly SyncRowChange[];
}

export interface SyncPullPage {
  readonly epoch: number;
  readonly entries: readonly SyncJournalEntry[];
  readonly nextSeq: number;
  readonly hasMore: boolean;
}

export interface SyncSnapshotPage {
  readonly epoch: number;
  readonly seq: number;
  readonly rows: readonly SyncRowChange[];
  readonly nextCursor: SyncCursor | null;
  readonly isEmpty: boolean;
}

export interface SyncSnapshotUpload {
  readonly uploadId: string;
  readonly page: number;
  readonly rows: readonly SyncRowChange[];
  readonly finalize: boolean;
}

export interface SyncSnapshotUploadResult {
  readonly epoch: number;
  readonly seq: number;
  readonly complete: boolean;
}

export const SYNC_SNAPSHOT_TABLES = [
  'Settings',
  'Diner',
  'Ingredient',
  'InventoryBatch',
  'KitchenTool',
  'Recipe',
  'Tag',
  'RecipeIngredient',
  'RecipeMealRole',
  'RecipeMealType',
  'RecipeStep',
  'RecipeTag',
  'RecipeTool',
  'Store',
  'StoreMealType',
  'StoreMenuItem',
  'MealPlan',
  'MealPlanDiner',
  'MealPlanItem',
  'MealRecord',
  'MealRecordDiner',
  'MealRecordItem',
  'InventoryLog',
  'ShoppingList',
  'ShoppingListItem',
  'ShoppingCheckinOperation',
  'UploadAsset',
] as const satisfies readonly SyncEntityName[];

export interface SyncPullRequest {
  readonly cursor: SyncCursor | null;
  readonly limit?: number;
}

interface SyncChangeBase {
  readonly entity: SyncEntityName;
  readonly entityId: string;
  readonly version: number;
}

export type SyncChange =
  | (SyncChangeBase & { readonly kind: 'upsert'; readonly payload: SyncPayload })
  | (SyncChangeBase & { readonly kind: 'delete'; readonly deletedAt: string });

export interface SyncPullResult {
  readonly changes: readonly SyncChange[];
  readonly nextCursor: SyncCursor | null;
  readonly hasMore: boolean;
}
