import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'index.html'), 'utf8');

const indexOfOrFail = (needle: string) => {
  const at = html.indexOf(needle);
  expect(at, `缺少片段：${needle}`).toBeGreaterThanOrEqual(0);
  return at;
};

describe('移动端原生外壳：index.html 静态契约', () => {
  it('viewport 支持安全区覆盖', () => {
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />',
    );
  });

  it('getUIContext 判定顺序为 native → 窄屏 → mobile-mode → desktop', () => {
    const start = indexOfOrFail('function getUIContext()');
    const end = html.indexOf('function isMobileUI()', start);
    expect(end).toBeGreaterThan(start);
    const body = html.slice(start, end);

    const nativeAt = body.indexOf('isNativePlatform');
    const narrowAt = body.indexOf('innerWidth <= 640');
    const mobileModeAt = body.indexOf("classList.contains('mobile-mode')");
    const simulatorAt = body.indexOf("return 'simulator'");

    expect(nativeAt).toBeGreaterThanOrEqual(0);
    expect(narrowAt).toBeGreaterThan(nativeAt);
    expect(mobileModeAt).toBeGreaterThan(narrowAt);
    expect(simulatorAt).toBeGreaterThan(mobileModeAt);
    expect(body.indexOf("return 'responsive-mobile'", nativeAt)).toBeGreaterThan(nativeAt);
    expect(body.indexOf("return 'desktop'")).toBeGreaterThan(simulatorAt);
    // 原生分支优先返回 responsive-mobile
    expect(body.slice(nativeAt, narrowAt)).toContain("return 'responsive-mobile'");
  });

  it('syncGeometry 保留模拟器圆角与真机全屏两分支', () => {
    const start = indexOfOrFail('function syncGeometry()');
    const end = html.indexOf('// 锁定滚动宿主并备份原始状态', start);
    expect(end).toBeGreaterThan(start);
    const body = html.slice(start, end);
    expect(body).toContain("overlay.style.borderRadius = '36px'");
    expect(body).toContain("overlay.style.borderRadius = '0'");
    expect(body).toContain("overlay.style.width = '100%'");
    expect(body).toContain("overlay.style.top = '0'");
    expect(body).toContain('isSimulatorUI()');
  });

  it('安全区 CSS 覆盖顶栏、抽屉、Dock、滚区与底部弹层', () => {
    expect(html).toContain('padding-top: calc(8px + env(safe-area-inset-top, 0px));');
    expect(html).toContain('padding-top: calc(10px + env(safe-area-inset-top, 0px));');
    expect(html).toContain('bottom: calc(14px + env(safe-area-inset-bottom, 0px));');
    expect(html).toContain('padding-bottom: calc(92px + env(safe-area-inset-bottom, 0px));');
    // 底部弹层是 body 级 fixed 层，选择器不得带 .viewport-frame 祖先（否则永不匹配）
    expect(html).toContain('#sheetChannelConfirm .modal-dialog,');
    expect(html).toContain('#mobileConfirmModalBox {');
    expect(html).not.toContain('.viewport-frame.mobile-mode #sheetChannelConfirm');
    expect(html).not.toContain('.viewport-frame.mobile-mode #mobileConfirmModalBox');
    expect(html).toContain('calc(64px + env(safe-area-inset-top, 0px))');
  });

  it('深色模式顶栏与 Dock 有背景规则，避免安全区白底穿帮', () => {
    expect(html).toContain('html[data-theme="dark"] .mobile-header-bar');
    expect(html).toContain('html[data-theme="dark"] .mobile-floating-dock');
  });

  it('软键盘焦点避让仅作用于 modal 内输入控件', () => {
    const start = indexOfOrFail("document.addEventListener('focusin'");
    const body = html.slice(start, start + 900);
    expect(body).toContain('input:not([type=hidden]), textarea, select');
    expect(body).toContain('closest(\'div[id^="modal"]\')');
    expect(body).toContain("scrollIntoView({ block: 'center', behavior: 'smooth' })");
    expect(body).toContain('300');
  });

  it('返回键宿主导出四个方法且 getState 字段完整', () => {
    expect(html).toContain('window.DafanBackButtonHost = {');
    expect(html).toContain('setSecurityState,');
    expect(html).toContain('markPinUnlocked,');
    expect(html).toContain('getState: getBackState,');
    expect(html).toContain('perform: performBackAction');
    for (const field of [
      'lockedPendingWipe',
      'initialPinLocked',
      'pinUnlockVisible',
      'destructiveConfirmVisible',
      'securityModals',
      'securityModalBusy',
      'imageLightboxVisible',
      'formGuardVisible',
      'channelSheetVisible',
      'comboboxVisible',
      'bentoModalDepth',
      'drawerVisible',
      'activePage',
      'lastHomeBackAt',
      'now: Date.now()',
    ]) {
      expect(html, field).toContain(field);
    }
    expect(html).toContain("window.addEventListener('dafan:pin-unlocked', markPinUnlocked)");
  });

  it('返回键动作映射覆盖全部 UI 执行层动作', () => {
    const start = indexOfOrFail('function performBackAction(action)');
    const end = html.indexOf('window.DafanBackButtonHost = {', start);
    const body = html.slice(start, end);
    const cases = [
      'minimize-app',
      'cancel-destructive-confirm',
      'close-security-modal',
      'close-image-lightbox',
      'dismiss-form-guard',
      'close-channel-sheet',
      'close-combobox',
      'close-bento-modal',
      'close-drawer',
      'go-home',
      'confirm-exit',
      'exit-app',
      'noop',
    ];
    for (const name of cases) expect(body, name).toContain(`case '${name}':`);
    expect(body).toContain("document.getElementById('mobileConfirmCancelBtn')?.click()");
    expect(body).toContain('window.DafanOverlayAdapter?.close?.(modal)');
    expect(body).toContain('BentoModal.dismissFormGuardConfirm()');
    expect(body).toContain('BentoModal.closePlanCombobox()');
    expect(body).toContain('toggleDrawer(false)');
    expect(body).toContain("switchPage('home')");
    expect(body).toContain('再按一次返回键退出搭饭小馆');
    expect(body).toContain('window.DafanNativeBack?.minimize?.()');
    expect(body).toContain('window.DafanNativeBack?.exit?.()');
  });

  it('宿主动作只执行 UI，不自行安装返回键监听', () => {
    expect(html).not.toContain('DafanNativeBack.addListener');
    expect(html).not.toContain('BackButton.addListener');
  });

  it('通知钩子接入计时器与排餐同步', () => {
    expect(html).toContain('window.DafanNativeNotifications');
    expect(html).toContain("fireNativeNotification('scheduleStepTimer'");
    expect(html).toContain("fireNativeNotification('cancelStepTimer'");
    expect(html).toContain("fireNativeNotification('cancelPlanReminder'");
    expect(html).toContain('syncNativeStepTimers');
    expect(html).toContain("document.addEventListener('visibilitychange', syncNativeStepTimers)");
    expect(html).toContain("window.addEventListener('pagehide', syncNativeStepTimers)");
    expect(html).toContain('syncSystemNotifications()');
    expect(html).toContain("typeof bridge.syncPlanReminders !== 'function'");
    expect(html).toContain('bridge.syncPlanReminders(');
    expect(html).toContain('syncPlanReminders(reminders, {');
    expect(html).toContain('knownPlanIds: plans.map(p => p.id)');
    expect(html).toContain("document.visibilityState === 'visible'");
    expect(html).toContain('⏱️ 做菜计时完成');

    const start = indexOfOrFail('syncSystemNotifications() {');
    const body = html.slice(start, start + 1400);
    expect(body).toContain('snoozeUntil');
    expect(body).toContain('triggerAt');
    expect(body).toContain('plan.isCompleted');
  });

  it('状态栏随主题切换联动', () => {
    const start = indexOfOrFail('function applyThemeClass(mode)');
    const body = html.slice(start, start + 500);
    expect(body).toContain("window.DafanStatusBar?.apply?.(mode === 'dark' ? 'dark' : 'light')");
  });

  it('单张照片/封面选择空文件保护存在', () => {
    const onRecord = html.slice(
      indexOfOrFail('async function onRecordFileSelected(e)'),
      html.indexOf(
        'function compressImage(',
        indexOfOrFail('async function onRecordFileSelected(e)'),
      ),
    );
    expect(onRecord).toContain('const file = e.target.files[0];');
    expect(onRecord).toContain('if (!file) return;');
  });
});
