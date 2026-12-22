export type SecurityModalKind =
  | 'pinUnlock'
  | 'pinSettings'
  | 'tabooSettings'
  | 'backupRestore'
  | 'householdOverwrite'
  | 'householdConfirm'
  | 'householdRemoved';

export interface BackSecurityModalState {
  kind: SecurityModalKind;
  busy: boolean;
}

export interface BackStateSnapshot {
  lockedPendingWipe: boolean;
  /** 启动首次 PIN 尚未解锁 */
  initialPinLocked: boolean;
  /** #modalPinUnlock 可见 */
  pinUnlockVisible: boolean;
  /** #mobileDestructiveConfirmOverlay */
  destructiveConfirmVisible: boolean;
  /** 可见的 z255 独立弹窗，最多一个 */
  securityModals: readonly BackSecurityModalState[];
  /** 任一独立弹窗提交中 */
  securityModalBusy: boolean;
  /** #modalImageLightbox */
  imageLightboxVisible: boolean;
  /** #modalShoppingCheckinPrompt（模糊规格补量入库门禁） */
  shoppingCheckinPromptVisible: boolean;
  /** #sheetChannelConfirm */
  channelSheetVisible: boolean;
  /** #comboboxDropdown */
  comboboxVisible: boolean;
  /** BentoModal.modalStack.length */
  bentoModalDepth: number;
  /** #mobileDrawerRoot（底层画廊抽屉展开态） */
  drawerVisible: boolean;
  /** 当前所处抽屉独立子页（ai / stats / family / diners / security / settings / wheel），主 Tab 时为 null */
  activeSubpage: string | null;
  /** 不含 'page-' 前缀，如 'home' */
  activePage: string;
  /** epoch ms */
  lastHomeBackAt: number | null;
  now: number;
}

export type BackAction =
  | { kind: 'minimize-app' }
  | { kind: 'cancel-destructive-confirm' }
  | { kind: 'close-security-modal'; modal: SecurityModalKind }
  | { kind: 'close-image-lightbox' }
  | { kind: 'close-shopping-checkin' }
  | { kind: 'close-channel-sheet' }
  | { kind: 'close-combobox' }
  | { kind: 'close-bento-modal' }
  | { kind: 'close-drawer' }
  | { kind: 'close-subpage' }
  | { kind: 'go-home' }
  | { kind: 'confirm-exit' }
  | { kind: 'exit-app' }
  | { kind: 'noop' };

export const HOME_EXIT_WINDOW_MS = 2000;

/**
 * Android 返回键决策，优先级严格从高到低，单次只返回一个动作。
 */
export function decideBackAction(snapshot: BackStateSnapshot): BackAction {
  // ① 锁定待擦除，或首次启动 PIN 门禁：交给系统最小化，绝不泄露界面状态。
  if (snapshot.lockedPendingWipe || (snapshot.pinUnlockVisible && snapshot.initialPinLocked)) {
    return { kind: 'minimize-app' };
  }

  // ② 危险操作确认浮层。
  if (snapshot.destructiveConfirmVisible) {
    return { kind: 'cancel-destructive-confirm' };
  }

  // ③ z255 独立安全弹窗（含调用方漏传的会话中 pinUnlock）。
  if (snapshot.securityModals.length > 0) {
    const modal = snapshot.securityModals[0];
    if (snapshot.securityModalBusy || modal.busy) return { kind: 'noop' };
    return { kind: 'close-security-modal', modal: modal.kind };
  }
  if (snapshot.pinUnlockVisible) {
    if (snapshot.securityModalBusy) return { kind: 'noop' };
    return { kind: 'close-security-modal', modal: 'pinUnlock' };
  }

  // ④–⑨ 依次检查各浮层与底层抽屉（表单中途返回在 close-bento-modal 内自动存草稿，不再弹拦截确认框）。
  if (snapshot.imageLightboxVisible) return { kind: 'close-image-lightbox' };
  if (snapshot.shoppingCheckinPromptVisible) return { kind: 'close-shopping-checkin' };
  if (snapshot.channelSheetVisible) return { kind: 'close-channel-sheet' };
  if (snapshot.comboboxVisible) return { kind: 'close-combobox' };
  if (snapshot.bentoModalDepth > 0) return { kind: 'close-bento-modal' };
  if (snapshot.drawerVisible) return { kind: 'close-drawer' };

  // ⑩ 侧栏独立子页（厨房小搭 / 美味统计 / 家庭共享 / 饭友与忌口 / 密码锁与备份 / 转盘）返回上一个主 Tab。
  if (snapshot.activeSubpage) return { kind: 'close-subpage' };

  // ⑪ 非首栏主 Tab 返回「吃什么」。
  if (snapshot.activePage !== 'home') return { kind: 'go-home' };

  // ⑫ 首页双击退出：窗口内直接退出，否则提示确认。时钟回拨（now < lastHomeBackAt）视为首次。
  if (
    snapshot.lastHomeBackAt !== null &&
    snapshot.now >= snapshot.lastHomeBackAt &&
    snapshot.now - snapshot.lastHomeBackAt <= HOME_EXIT_WINDOW_MS
  ) {
    return { kind: 'exit-app' };
  }
  return { kind: 'confirm-exit' };
}

export interface BackListenerHandle {
  remove(): Promise<void> | void;
}

export interface AndroidBackButtonDeps {
  isNativeAndroid(): boolean;
  addListener(callback: () => void): Promise<BackListenerHandle> | BackListenerHandle;
  handleBack(): void | Promise<void>;
}

/**
 * 注册 Android 返回键监听。非原生不注册并返回 undefined；
 * 注册失败吞掉异常返回 undefined，不阻断 App 启动。
 * 返回的 dispose 幂等。
 */
export async function installAndroidBackButton(
  deps: AndroidBackButtonDeps,
): Promise<(() => Promise<void>) | undefined> {
  if (!deps.isNativeAndroid()) return undefined;

  let handle: BackListenerHandle | undefined;
  let removed = false;
  try {
    handle = await deps.addListener(() => {
      void deps.handleBack();
    });
  } catch {
    return undefined;
  }
  if (!handle) return undefined;

  return async () => {
    if (removed) return;
    removed = true;
    try {
      await handle.remove();
    } catch {
      // 移除失败不向上抛，dispose 仍视为已完成（幂等）。
    }
  };
}
