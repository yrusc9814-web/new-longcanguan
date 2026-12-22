import { describe, expect, it, vi } from 'vitest';
import {
  HOME_EXIT_WINDOW_MS,
  decideBackAction,
  installAndroidBackButton,
  type BackStateSnapshot,
} from '../src/native/back-button.js';

function baseSnapshot(overrides: Partial<BackStateSnapshot> = {}): BackStateSnapshot {
  return {
    lockedPendingWipe: false,
    initialPinLocked: false,
    pinUnlockVisible: false,
    destructiveConfirmVisible: false,
    securityModals: [],
    securityModalBusy: false,
    imageLightboxVisible: false,
    shoppingCheckinPromptVisible: false,
    channelSheetVisible: false,
    comboboxVisible: false,
    bentoModalDepth: 0,
    drawerVisible: false,
    activeSubpage: null,
    activePage: 'home',
    lastHomeBackAt: null,
    now: 10_000,
    ...overrides,
  };
}

describe('decideBackAction 优先级分层', () => {
  it('① lockedPendingWipe → minimize-app（优先于一切）', () => {
    const snapshot = baseSnapshot({
      lockedPendingWipe: true,
      destructiveConfirmVisible: true,
      securityModals: [{ kind: 'pinUnlock', busy: false }],
      imageLightboxVisible: true,
      bentoModalDepth: 3,
      drawerVisible: true,
      activePage: 'settings',
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'minimize-app' });
  });

  it('① 首次启动 PIN 未解锁 → minimize-app', () => {
    const snapshot = baseSnapshot({ pinUnlockVisible: true, initialPinLocked: true });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'minimize-app' });
  });

  it('② destructiveConfirmVisible → cancel-destructive-confirm', () => {
    const snapshot = baseSnapshot({
      destructiveConfirmVisible: true,
      securityModals: [{ kind: 'pinSettings', busy: false }],
      imageLightboxVisible: true,
      drawerVisible: true,
      activePage: 'settings',
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'cancel-destructive-confirm' });
  });

  it('③ securityModals[0] 存在 → close-security-modal（对应 kind）', () => {
    const snapshot = baseSnapshot({
      securityModals: [{ kind: 'backupRestore', busy: false }],
      imageLightboxVisible: true,
      drawerVisible: true,
      activePage: 'settings',
    });
    expect(decideBackAction(snapshot)).toEqual({
      kind: 'close-security-modal',
      modal: 'backupRestore',
    });
  });

  it('③ 会话中 pinUnlock 未列入 securityModals 时补判 → close-security-modal pinUnlock', () => {
    const snapshot = baseSnapshot({ pinUnlockVisible: true, initialPinLocked: false });
    expect(decideBackAction(snapshot)).toEqual({
      kind: 'close-security-modal',
      modal: 'pinUnlock',
    });
  });

  it('③ securityModalBusy → noop', () => {
    const snapshot = baseSnapshot({
      securityModals: [{ kind: 'householdConfirm', busy: false }],
      securityModalBusy: true,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'noop' });
  });

  it('③ modal.busy → noop', () => {
    const snapshot = baseSnapshot({
      securityModals: [{ kind: 'tabooSettings', busy: true }],
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'noop' });
  });

  it('④ imageLightboxVisible → close-image-lightbox（优先于补量入库弹窗）', () => {
    const snapshot = baseSnapshot({
      imageLightboxVisible: true,
      shoppingCheckinPromptVisible: true,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-image-lightbox' });
  });

  it('⑤ shoppingCheckinPromptVisible → close-shopping-checkin（优先于 channelSheet 与通用 Modal）', () => {
    const snapshot = baseSnapshot({
      shoppingCheckinPromptVisible: true,
      channelSheetVisible: true,
      bentoModalDepth: 1,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-shopping-checkin' });
  });

  it('⑥ channelSheetVisible → close-channel-sheet', () => {
    const snapshot = baseSnapshot({ channelSheetVisible: true, comboboxVisible: true });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-channel-sheet' });
  });

  it('⑦ comboboxVisible → close-combobox', () => {
    const snapshot = baseSnapshot({ comboboxVisible: true, bentoModalDepth: 2 });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-combobox' });
  });

  it('⑧ bentoModalDepth > 0 → close-bento-modal（优先于 drawer）', () => {
    const snapshot = baseSnapshot({ bentoModalDepth: 2, drawerVisible: true });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-bento-modal' });
  });

  it('⑨ drawerVisible → close-drawer（优先于 close-subpage 与 go-home）', () => {
    const snapshot = baseSnapshot({
      drawerVisible: true,
      activeSubpage: 'family',
      activePage: 'family',
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-drawer' });
  });

  it('⑩ 侧栏独立子页（ai/stats/family/diners/security/wheel）→ close-subpage（返回上一个主 Tab）', () => {
    for (const sub of ['ai', 'stats', 'family', 'diners', 'security', 'wheel']) {
      const snapshot = baseSnapshot({ activeSubpage: sub, activePage: sub });
      expect(decideBackAction(snapshot)).toEqual({ kind: 'close-subpage' });
    }
  });

  it('⑪ 非首栏主 Tab（order/utensils/shopping）→ go-home', () => {
    for (const tab of ['order', 'utensils', 'shopping']) {
      const snapshot = baseSnapshot({ activeSubpage: null, activePage: tab });
      expect(decideBackAction(snapshot)).toEqual({ kind: 'go-home' });
    }
  });

  it('⑫ 首页首次返回 → confirm-exit；窗口内再次返回 → exit-app', () => {
    const first = baseSnapshot({ lastHomeBackAt: null, now: 50_000 });
    expect(decideBackAction(first)).toEqual({ kind: 'confirm-exit' });

    const second = baseSnapshot({ lastHomeBackAt: 50_000, now: 50_000 + 1_500 });
    expect(decideBackAction(second)).toEqual({ kind: 'exit-app' });
  });
});

describe('decideBackAction 跨层组合', () => {
  it('① + ② → minimize（① 优先）', () => {
    const snapshot = baseSnapshot({
      lockedPendingWipe: true,
      destructiveConfirmVisible: true,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'minimize-app' });
  });

  it('② + ⑧ → cancel-destructive-confirm（② 优先于 bento）', () => {
    const snapshot = baseSnapshot({
      destructiveConfirmVisible: true,
      bentoModalDepth: 1,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'cancel-destructive-confirm' });
  });

  it('④ + ⑤ → close-image-lightbox', () => {
    const snapshot = baseSnapshot({
      imageLightboxVisible: true,
      shoppingCheckinPromptVisible: true,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-image-lightbox' });
  });

  it('⑤ + ⑥ → close-shopping-checkin', () => {
    const snapshot = baseSnapshot({
      shoppingCheckinPromptVisible: true,
      channelSheetVisible: true,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-shopping-checkin' });
  });

  it('⑧ + ⑨ → close-bento-modal', () => {
    const snapshot = baseSnapshot({ bentoModalDepth: 1, drawerVisible: true });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-bento-modal' });
  });

  it('⑩ + ⑫ → close-subpage（子页不触发退出确认）', () => {
    const snapshot = baseSnapshot({
      activeSubpage: 'ai',
      activePage: 'ai',
      lastHomeBackAt: 10_000,
      now: 11_000,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'close-subpage' });
  });

  it('⑪ + ⑫ → go-home（非首栏主 Tab 不触发退出确认）', () => {
    const snapshot = baseSnapshot({
      activeSubpage: null,
      activePage: 'shopping',
      lastHomeBackAt: 10_000,
      now: 11_000,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'go-home' });
  });

  it('① 初始 PIN + ② destructive → minimize（① 优先）', () => {
    const snapshot = baseSnapshot({
      pinUnlockVisible: true,
      initialPinLocked: true,
      destructiveConfirmVisible: true,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'minimize-app' });
  });
});

describe('首页双击退出边界', () => {
  it('now - lastHomeBackAt === HOME_EXIT_WINDOW_MS 时退出', () => {
    const snapshot = baseSnapshot({ lastHomeBackAt: 10_000, now: 10_000 + HOME_EXIT_WINDOW_MS });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'exit-app' });
  });

  it('now - lastHomeBackAt === HOME_EXIT_WINDOW_MS + 1 时提示确认', () => {
    const snapshot = baseSnapshot({
      lastHomeBackAt: 10_000,
      now: 10_000 + HOME_EXIT_WINDOW_MS + 1,
    });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'confirm-exit' });
  });

  it('时钟回拨（now < lastHomeBackAt）视为首次 → confirm-exit', () => {
    const snapshot = baseSnapshot({ lastHomeBackAt: 20_000, now: 19_000 });
    expect(decideBackAction(snapshot)).toEqual({ kind: 'confirm-exit' });
  });
});

describe('installAndroidBackButton', () => {
  it('非原生不注册并返回 undefined', async () => {
    const addListener = vi.fn();
    const result = await installAndroidBackButton({
      isNativeAndroid: () => false,
      addListener,
      handleBack: () => {},
    });
    expect(result).toBeUndefined();
    expect(addListener).not.toHaveBeenCalled();
  });

  it('原生注册监听并在回调时调用 handleBack，dispose 调用 remove', async () => {
    const handleBack = vi.fn();
    let callback: (() => void) | undefined;
    const remove = vi.fn();
    const dispose = await installAndroidBackButton({
      isNativeAndroid: () => true,
      addListener: (cb) => {
        callback = cb;
        return { remove };
      },
      handleBack,
    });
    expect(dispose).toBeDefined();
    expect(callback).toBeDefined();
    callback?.();
    expect(handleBack).toHaveBeenCalledTimes(1);
    await dispose?.();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('dispose 幂等：多次调用只 remove 一次', async () => {
    const remove = vi.fn();
    const dispose = await installAndroidBackButton({
      isNativeAndroid: () => true,
      addListener: () => ({ remove }),
      handleBack: () => {},
    });
    await dispose?.();
    await dispose?.();
    await dispose?.();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('addListener reject 时吞掉异常并返回 undefined', async () => {
    const result = await installAndroidBackButton({
      isNativeAndroid: () => true,
      addListener: () => Promise.reject(new Error('plugin unavailable')),
      handleBack: () => {},
    });
    expect(result).toBeUndefined();
  });

  it('addListener 同步抛错时吞掉异常并返回 undefined', async () => {
    const result = await installAndroidBackButton({
      isNativeAndroid: () => true,
      addListener: () => {
        throw new Error('sync failure');
      },
      handleBack: () => {},
    });
    expect(result).toBeUndefined();
  });
});
