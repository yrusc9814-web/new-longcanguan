import { CapacitorSQLite } from '@capacitor-community/sqlite';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import {
  FREE_MEAL_PLAN_DATE,
  FREE_MEAL_PLAN_MEAL_TYPE,
  decodeStoreSelection,
  encodeStoreSelection,
  isFreeMealPlanDate,
  mergeStoreSelectionCustomNames,
} from '@dafan/shared';
import type {
  HouseholdIdentity,
  HouseholdInitRequest,
  HouseholdInviteResponse,
  HouseholdJoinRequest,
  HouseholdMembersResponse,
  HouseholdOwnerRecoverRequest,
} from '@dafan/shared/sync';
import { openCapacitorDatabase } from '../db/index.js';
import { recoverBackupFiles } from '../modules/backup/service.js';
import { createSettingsService } from '../modules/settings/service.js';
import { canConvertUnit, convertQuantity } from '../modules/units.js';
import { aiStream, type AiStreamClientBridge } from '../native/ai-stream.js';
import {
  createAiChatViewController,
  createKitchenAiClient,
  readLiveKitchenContext,
  type AiChatViewController,
  type KitchenAiClient,
} from '../ai/index.js';
import { appSecurity, type NativeMemberRemovedNotice } from '../native/app-security.js';
import { formDraftStore, type FormDraftStore } from '../native/draft-store.js';
import { imagePrepBridge, type ImagePrepBridge } from '../native/image-prep.js';
import { mapNavigation, type MapNavigationController } from '../native/map-navigation.js';
import {
  decideBackAction,
  installAndroidBackButton,
  type BackAction,
  type BackStateSnapshot,
} from '../native/back-button.js';
import { createBackupShare, createCapacitorBackupShareDeps } from '../native/backup-share.js';
import { androidCloudFetch } from '../native/cloud-fetch.js';
import {
  createCapacitorNotificationBridge,
  createNotificationScheduler,
  type PlanReminderNotificationInput,
  type TimerNotificationInput,
} from '../native/notifications.js';
import { createPinSession } from '../native/pin-session.js';
import { createCapacitorStatusBarBridge, createStatusBarController } from '../native/status-bar.js';
import { createSyncEngine } from '../sync/engine.js';
import type { SyncStatusSnapshot } from '../sync/events.js';
import { installSyncCacheRefresh } from './sync-cache.js';
import {
  createMemberRevocationWipe,
  memberRemovedNoticeFromNative,
  type MemberRemovedNotice,
  type MemberRevocationWipe,
} from '../sync/wipe.js';
import { registerDomainRoutes } from './domains.js';
import { createLocalApiFetch, createLocalApiRouter } from './router.js';

const isAndroid = Capacitor.getPlatform() === 'android';
let database: ReturnType<typeof openCapacitorDatabase> | undefined;

/** 原生桥接宿主；Web/测试环境不创建，index.html 的可选链调用自动降级。 */
let notificationScheduler: ReturnType<typeof createNotificationScheduler> | undefined;

interface DafanBackButtonHostWindow {
  getState(): BackStateSnapshot;
  perform(action: BackAction): void | Promise<void>;
  setSecurityState?(state: {
    lockedPendingWipe: boolean;
    pinRequired: boolean;
    pinUnlocked: boolean;
  }): void;
}

interface DafanNativeWindow {
  DafanBackButtonHost?: DafanBackButtonHostWindow;
  DafanNativeBack?: { minimize(): void; exit(): void };
  DafanStatusBar?: { apply(theme: 'light' | 'dark'): Promise<boolean> };
  DafanNativeNotifications?: {
    scheduleStepTimer(input: TimerNotificationInput): Promise<boolean>;
    cancelStepTimer(stepKey: string): Promise<void>;
    syncPlanReminders(
      reminders: readonly PlanReminderNotificationInput[],
      options?: { knownPlanIds?: readonly string[] },
    ): Promise<void>;
    cancelPlanReminder(planId: string): Promise<void>;
  };
  DafanBackupShare?: { exportBlob(blob: Blob): Promise<'shared' | 'downloaded'> };
  DafanMapNavigation?: MapNavigationController;
  DafanAiStream?: AiStreamClientBridge;
  DafanAI?: KitchenAiClient;
  DafanAiChat?: AiChatViewController;
  DafanImagePrep?: ImagePrepBridge;
  DafanFormDrafts?: FormDraftStore;
  DafanV3Contracts?: {
    readonly FREE_MEAL_PLAN_DATE: typeof FREE_MEAL_PLAN_DATE;
    readonly FREE_MEAL_PLAN_MEAL_TYPE: typeof FREE_MEAL_PLAN_MEAL_TYPE;
    isFreeMealPlanDate: typeof isFreeMealPlanDate;
    encodeStoreSelection: typeof encodeStoreSelection;
    decodeStoreSelection: typeof decodeStoreSelection;
    mergeStoreSelectionCustomNames: typeof mergeStoreSelectionCustomNames;
    canConvertUnit: typeof canConvertUnit;
    convertQuantity: typeof convertQuantity;
  };
}

export const AI_CHAT_DB_NAME = 'dafan_v3_ai_chat_db';
export const BEFORE_WIPE_EVENT = 'dafan:before-wipe';

/**
 * 显式删除厨房小搭 IndexedDB 对话库，避免运行中 WebView 仅靠异步 WebStorage 清理遗留历史记录。
 * 宿主无 IndexedDB（如 Node 单测）时直接视作已完成；若被活跃连接阻塞则按超时兜底不永久挂起。
 */
export async function deleteIndexedDbDatabase(name: string, timeoutMs = 1500): Promise<boolean> {
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!factory || typeof factory.deleteDatabase !== 'function') return true;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      resolve(ok);
    };
    const timer = globalThis.setTimeout(() => finish(false), timeoutMs);
    try {
      const request = factory.deleteDatabase(name);
      request.onsuccess = () => finish(true);
      request.onerror = () => finish(false);
      request.onblocked = () => {
        // 等待已收到 BEFORE_WIPE_EVENT 的连接释放；超期则由 timer 兜底返回。
      };
    } catch {
      finish(false);
    }
  });
}

function nativeWindow(): DafanNativeWindow | undefined {
  return typeof window === 'undefined' ? undefined : (window as unknown as DafanNativeWindow);
}

/**
 * 清退进行中：期间任何 `getDatabase()` 都直接失败，避免把刚删的库重新建出来给在途请求用。
 */
class WipeInProgressError extends Error {
  constructor() {
    super('The local database is being wiped');
    this.name = 'WipeInProgressError';
  }
}

let wipeInProgress = false;

export function getDatabase() {
  if (wipeInProgress) throw new WipeInProgressError();
  database ??= openCapacitorDatabase({ plugin: CapacitorSQLite }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

/** 丢弃连接句柄并解除清退闸门；下一次 `getDatabase()` 重建全新库。 */
function resetDatabase(): void {
  database = undefined;
  wipeInProgress = false;
}

export const pinSession = createPinSession(appSecurity);

const settings = createSettingsService(getDatabase, pinSession);

/** 同步代理注册的停用回调；清退时先停同步器/WS，再关库删盘。 */
let stopSyncRuntime: (() => void) | undefined;

/**
 * 一次性被移出提示的落盘位置是原生私有目录（`no_backup/security/member-removed-notice.json`），
 * 不依赖会被清退清掉的 WebView `localStorage`。读取即删除，保证 UI 只出现一次。
 */
async function writeMemberRemovedNotice(notice: MemberRemovedNotice): Promise<void> {
  await appSecurity.setMemberRemovedNotice({
    householdId: notice.householdId,
    memberId: notice.memberId,
    wipedAt: notice.wipedAt,
  });
}

async function readMemberRemovedNotice(): Promise<MemberRemovedNotice | null> {
  const { notice } = await appSecurity.getMemberRemovedNotice();
  return memberRemovedNoticeFromNative(notice);
}

/** 清退/检查时的一次性提示消费入口；供 M4-1 UI 与联调宿主直接调用。 */
export async function consumeMemberRemovedNotice(): Promise<MemberRemovedNotice | null> {
  const { notice } = await appSecurity.consumeMemberRemovedNotice();
  return memberRemovedNoticeFromNative(notice);
}

/** 主线程清理在跑 WebView 的 localStorage/cookie/缓存与 AI 对话 IndexedDB；失败即保持清退锁定。 */
async function clearWebViewData(): Promise<boolean> {
  await aiStream.abortAll().catch(() => 0);
  const { cleared } = await appSecurity.clearWebViewData();
  if (!cleared) return false;
  try {
    formDraftStore.clearAll();
    globalThis.localStorage?.clear();
    globalThis.sessionStorage?.clear();
  } catch {
    return false;
  }
  const aiDbDeleted = await deleteIndexedDbDatabase(AI_CHAT_DB_NAME);
  return aiDbDeleted;
}

async function closeDatabase(): Promise<void> {
  // 先落闸：即使某个在途请求此刻才调 getDatabase()，也不会在删除后重新建库。
  wipeInProgress = true;
  const handle = await database?.catch(() => undefined);
  await handle?.close();
  database = undefined;
}

export const memberRevocationWipe: MemberRevocationWipe = createMemberRevocationWipe({
  readGateState: () => appSecurity.getGateState(),
  applyGateState: (update) => appSecurity.setGateState(update),
  clearMemberToken: () => appSecurity.clearMemberToken(),
  stopBackground: async () => {
    const stop = stopSyncRuntime;
    stopSyncRuntime = undefined;
    stop?.();
    try {
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent(BEFORE_WIPE_EVENT));
      }
    } catch {
      // 受限宿主忽略事件派发异常。
    }
    await aiStream.abortAll().catch(() => 0);
  },
  closeDatabase,
  purgeLocalData: () => appSecurity.purgeLocalData(),
  clearWebViewData,
  clearNotifications: () => notificationScheduler?.cancelAll(),
  readNotice: readMemberRemovedNotice,
  writeNotice: writeMemberRemovedNotice,
  resetDatabase,
});

/** 冷启动或在线撤权开始前，返回键必须立即进入 minimize 语义（不关闭解锁框/不清界面）。 */
function lockBackButtonForWipe(): void {
  nativeWindow()?.DafanBackButtonHost?.setSecurityState?.({
    lockedPendingWipe: true,
    pinRequired: true,
    pinUnlocked: false,
  });
}

/**
 * 原生适配运行时：本地通知、系统分享、状态栏与 Android 返回键。
 *
 * 只在 Android WebView 内拉起；任一插件不可用时静默降级，绝不阻断单机版启动。
 */
function installNativeRuntime(): void {
  const host = nativeWindow();
  if (!isAndroid || !host) return;
  try {
    notificationScheduler = createNotificationScheduler({
      bridge: createCapacitorNotificationBridge(),
      now: () => Date.now(),
      appVisible: () => typeof document !== 'undefined' && document.visibilityState === 'visible',
    });
    void notificationScheduler.initialize().catch(() => undefined);
    host.DafanNativeNotifications = {
      scheduleStepTimer: (input) => notificationScheduler!.scheduleStepTimer(input),
      cancelStepTimer: (stepKey) => notificationScheduler!.cancelStepTimer(stepKey),
      syncPlanReminders: (reminders, options) =>
        notificationScheduler!.syncPlanReminders(reminders, options),
      cancelPlanReminder: (planId) => notificationScheduler!.cancelPlanReminder(planId),
    };

    const backupShare = createBackupShare(createCapacitorBackupShareDeps());
    host.DafanBackupShare = { exportBlob: (blob) => backupShare.export(blob) };

    const statusBar = createStatusBarController(createCapacitorStatusBarBridge(), () => isAndroid);
    host.DafanStatusBar = { apply: (theme) => statusBar.apply(theme) };

    host.DafanNativeBack = {
      minimize: () => {
        void App.minimizeApp().catch(() => undefined);
      },
      exit: () => {
        void App.exitApp().catch(() => undefined);
      },
    };

    void installAndroidBackButton({
      isNativeAndroid: () => isAndroid,
      addListener: (callback) =>
        App.addListener('backButton', () => {
          void callback();
        }),
      handleBack: async () => {
        const current = host.DafanBackButtonHost;
        if (!current?.getState || !current?.perform) return;
        const action = decideBackAction(current.getState());
        await current.perform(action);
      },
    }).catch(() => undefined);

    // 拍照/选图插件尚未接入时，恢复结果也必须被消费，避免未处理异常。
    void App.addListener('appRestoredResult', () => undefined).catch(() => undefined);

    // 主题可能已在 DOMContentLoaded 完成；此时补一次状态栏色彩，之后由 index 的主题切换继续同步。
    const isDark =
      typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-theme') === 'dark';
    void statusBar.apply(isDark ? 'dark' : 'light');
  } catch {
    // 原生桥安装失败不得阻断应用启动。
  }
}

/**
 * 同步代理确认可信撤权后的唯一清退入口。
 *
 * 先把 `lockedPendingWipe` 持久化并清 Keystore 令牌（原生随即拒绝 `/uploads/*` 与 `/api/v1/*`），
 * 再停同步器、关 SQLite、可靠删除 db/wal/shm、两个上传目录与安全备份目录，清理运行中 WebView 存储，
 * 写入原生一次性提示，最后解锁门禁并重建空库——线上被踢无需强杀进程即可继续使用单机版。
 * 任一删除失败都会抛出并保持锁定；重复调用幂等，从头重跑。
 *
 * @param stopSync 同步代理注入的停用回调（停轮询、退避与 WS）
 * @param identity 触发撤权的身份，仅用于一次性提示标记
 */
export async function handleTrustedMemberRevocation(
  stopSync: () => void,
  identity?: { householdId?: string | null; memberId?: string | null },
): Promise<void> {
  stopSyncRuntime = stopSync;
  lockBackButtonForWipe();
  await memberRevocationWipe.wipe(identity);
  // 清退成功后丢弃整个 JS 堆里的旧视图（旧库数据、旧图片缓存），让页面在新空库上重新启动。
  scheduleReloadAfterWipe();
}

/**
 * 在线清退成功后重载 WebView 文档。
 *
 * 物理数据已被删除、`localStorage` 与 cookie 已被原生清理，但页面内存里仍持有旧数据的副本。
 * 重载文档会以空库重新执行 bootstrap，用户无需强杀进程即可回到干净的单机界面。
 * 重载前留一点时间让一次性提示事件与状态广播先派发出去；提示本身已持久化在原生私有目录。
 */
function scheduleReloadAfterWipe(): void {
  if (!isAndroid) return;
  const host = globalThis as {
    location?: { reload?: () => void };
    setTimeout?: (fn: () => void, ms: number) => unknown;
  };
  try {
    host.setTimeout?.(() => {
      if (!host.location?.reload) return;
      // 清退完成事件或本地请求可能已打开新库。原生连接跨文档存活，重载前必须先关闭。
      void closeDatabase()
        .then(() => host.location?.reload?.())
        .catch(() => {
          // 连接关闭失败时保留当前文档，让它继续使用新库。
          wipeInProgress = false;
        });
    }, 100);
  } catch {
    // 忽略调度失败。
  }
}

let initialGate: Promise<void> | undefined;

function initializeGate() {
  initialGate ??= (async () => {
    // Android images stay locked until SQLite confirms the device's persisted PIN policy.
    if (isAndroid) await pinSession.lock(true);
    else await pinSession.lock();

    // 冷启动补完：先完成物理擦除并解锁，再建全新库；擦除失败保持锁定并抛出。
    if ((await appSecurity.getGateState()).lockedPendingWipe) {
      await memberRevocationWipe.recoverAtStartup();
    }

    if (isAndroid) {
      await recoverBackupFiles(await getDatabase());
      await settings.initialize();
    }
  })().catch((error: unknown) => {
    initialGate = undefined;
    throw error;
  });
  return initialGate;
}

export const localApi = createLocalApiRouter({
  async readGateState() {
    try {
      await initializeGate();
    } catch {
      // 补完失败时使用当前已持久化的门禁：锁定时路由仍返回 403，绝不放行。
    }
    const { lockedPendingWipe, pinRequired } = await appSecurity.getGateState();
    return { pendingWipe: lockedPendingWipe, pinRequired };
  },
  isPinTokenValid: pinSession.isValid,
  onMutation: () => {
    void householdSync?.wake();
  },
  async healthDatabaseProbe() {
    if (!isAndroid) return { status: 'error' };
    // 清退待办期间健康探测直接失败：不打开、不读取任何旧库。
    if ((await appSecurity.getGateState()).lockedPendingWipe) return { status: 'error' };
    const db = await getDatabase();
    const [result] = await db.query<{ ready: number }>('SELECT 1 AS ready');
    return { status: result?.ready === 1 ? 'ok' : 'error' };
  },
});

// Install the local fetch before the deferred Google2 adapter executes.
const nativeFetch = globalThis.fetch.bind(globalThis);
export const householdSync = isAndroid
  ? createSyncEngine({
      getDatabase,
      security: appSecurity,
      fetch: androidCloudFetch,
      onRevoked: (identity) => handleTrustedMemberRevocation(() => householdSync?.stop(), identity),
      timers: {
        setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay),
        clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
      },
    })
  : undefined;

/**
 * 受控家庭同步宿主。
 *
 * 只暴露业务动作与只读状态，不导出 member token、原始引擎实例或 http 客户端；M4-1 设置页与
 * 真机/模拟器单会话联调都通过它驱动绑定、同步与提示消费。
 */
export interface DafanHouseholdSyncHost {
  initOwner(
    body: Omit<HouseholdInitRequest, never>,
    options: { origin: string; confirmOverwriteLocal?: boolean },
  ): Promise<{ householdId: string; memberId: string; epoch: number }>;
  recoverOwner(
    body: HouseholdOwnerRecoverRequest,
    options: { origin: string; confirmOverwriteLocal?: boolean },
  ): Promise<{ householdId: string; memberId: string; epoch: number }>;
  join(
    body: HouseholdJoinRequest,
    options: { origin: string; confirmOverwriteLocal?: boolean },
  ): Promise<{ householdId: string; memberId: string; epoch: number }>;
  leave(): Promise<void>;
  pushNow(): Promise<void>;
  pullNow(): Promise<void>;
  status(): Promise<SyncStatusSnapshot>;
  getMe(): Promise<HouseholdIdentity>;
  listMembers(): Promise<HouseholdMembersResponse>;
  createInvite(): Promise<HouseholdInviteResponse>;
  revokeMember(memberId: string): Promise<void>;
  /** 普通成员主动退出家庭：停同步 → 擦除本机 → 重载；不写被移出提示。 */
  leaveAndWipe(): Promise<void>;
  consumeRemovedNotice(): Promise<MemberRemovedNotice | null>;
}

function bindingSummary(binding: { householdId: string; memberId: string; epoch: number }) {
  return {
    householdId: binding.householdId,
    memberId: binding.memberId,
    epoch: binding.epoch,
  };
}

export function createHouseholdSyncHost(
  engine: NonNullable<typeof householdSync>,
): DafanHouseholdSyncHost {
  return {
    async initOwner(body, options) {
      const result = await engine.initOwner(body, options);
      return bindingSummary(result.binding);
    },
    async recoverOwner(body, options) {
      const result = await engine.recoverOwner(body, options);
      return bindingSummary(result.binding);
    },
    async join(body, options) {
      const result = await engine.join(body, options);
      return bindingSummary(result.binding);
    },
    leave: () => engine.leave(),
    pushNow: () => engine.pushNow(),
    pullNow: () => engine.pullNow(),
    status: () => engine.status(),
    getMe: () => engine.http.request('/api/household/me') as Promise<HouseholdIdentity>,
    listMembers: () =>
      engine.http.request('/api/household/members') as Promise<HouseholdMembersResponse>,
    createInvite: () =>
      engine.http.request('/api/household/invites', {
        method: 'POST',
      }) as Promise<HouseholdInviteResponse>,
    async revokeMember(memberId) {
      const id = memberId.trim();
      if (!id) throw new Error('成员 ID 不能为空');
      await engine.http.request(`/api/household/members/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
      });
    },
    async leaveAndWipe() {
      const current = await engine.status();
      if (!(current.bound === true && current.role === 'MEMBER')) {
        throw new Error('仅普通成员可退出家庭并清理本机');
      }
      // 先清掉可能残留的一次性被移出提示，避免主动退家后误弹“已被馆主移出”。
      try {
        await appSecurity.consumeMemberRemovedNotice();
      } catch {
        // 提示清理失败不阻断退家。
      }
      engine.stop();
      lockBackButtonForWipe();
      await memberRevocationWipe.wipe(undefined, { writeNotice: false });
      scheduleReloadAfterWipe();
    },
    async consumeRemovedNotice() {
      // 启动门禁与物理擦除完成前读到的提示可能来自旧会话，必须等门禁初始化成功。
      await initializeGate();
      return consumeMemberRemovedNotice();
    },
  };
}

/**
 * 受控宿主接口挂载：`window.DafanHouseholdSync` 只含附件方法。
 *
 * 引擎未启用（Web 端）时不挂载，避免暴露空壳。
 */
export const householdSyncHost: DafanHouseholdSyncHost | undefined = householdSync
  ? createHouseholdSyncHost(householdSync)
  : undefined;

if (householdSyncHost && typeof window !== 'undefined') {
  (window as unknown as { DafanHouseholdSync?: DafanHouseholdSyncHost }).DafanHouseholdSync =
    householdSyncHost;
}

registerDomainRoutes(localApi, getDatabase, settings, householdSync);
const hostWindow = nativeWindow();
export const kitchenAiClient = createKitchenAiClient({
  streamBridge: aiStream,
  readContext: readLiveKitchenContext,
});
export const aiChatView = createAiChatViewController(kitchenAiClient);

if (hostWindow) {
  hostWindow.DafanMapNavigation = mapNavigation;
  hostWindow.DafanAiStream = aiStream;
  hostWindow.DafanAI = kitchenAiClient;
  hostWindow.DafanAiChat = aiChatView;
  hostWindow.DafanImagePrep = imagePrepBridge;
  hostWindow.DafanFormDrafts = formDraftStore;
  hostWindow.DafanV3Contracts = Object.freeze({
    FREE_MEAL_PLAN_DATE,
    FREE_MEAL_PLAN_MEAL_TYPE,
    isFreeMealPlanDate,
    encodeStoreSelection,
    decodeStoreSelection,
    mergeStoreSelectionCustomNames,
    canConvertUnit,
    convertQuantity,
  });
  try {
    window.addEventListener(BEFORE_WIPE_EVENT, () => {
      formDraftStore.clearAll();
      aiChatView.clearAll();
      kitchenAiClient.clearConfig();
    });
    const initAiUi = () => {
      aiChatView.wire();
      aiChatView.refreshKeyIndicators();
    };
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initAiUi, { once: true });
      } else {
        initAiUi();
      }
    }
  } catch {
    // ignore
  }
}
if (isAndroid && typeof window !== 'undefined') {
  installSyncCacheRefresh(window);
  installNativeRuntime();
}
void initializeGate()
  .then(async () => {
    const gate = await appSecurity.getGateState();
    nativeWindow()?.DafanBackButtonHost?.setSecurityState?.({
      lockedPendingWipe: gate.lockedPendingWipe,
      pinRequired: gate.pinRequired,
      pinUnlocked: gate.pinUnlocked,
    });
    await householdSync?.start();
  })
  .catch(() => undefined);
globalThis.fetch = createLocalApiFetch({ router: localApi, nativeFetch });
export { aiStream, formDraftStore, imagePrepBridge, mapNavigation };
export type { NativeMemberRemovedNotice };
