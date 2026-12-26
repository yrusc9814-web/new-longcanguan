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

const shellSlices = () => {
  // 外壳骨架切片：默认只含 #appViewport 内的壳层（canvas/冲突条/抽屉/aside/stage 顶栏/dock），
  // 跳过 main.app-scroller 内的 13 页业务内容（M3–M6 范围，仍允许 Emoji）。
  // SHELL_MAIN_EXCLUDED：main.app-scroller 内部的业务内容不在本轮外壳约束范围内。
  const canvasAt = indexOfOrFail('<canvas id="confettiCanvas"');
  const mainAt = indexOfOrFail('<main class="app-scroller">');
  const mainEnd = html.indexOf('</main>', mainAt);
  expect(mainEnd).toBeGreaterThan(mainAt);
  const navStart = indexOfOrFail('class="mobile-floating-dock"');
  const navEnd = html.indexOf('</nav>', navStart);
  expect(navEnd).toBeGreaterThan(navStart);
  return {
    beforeMain: html.slice(canvasAt, mainAt),
    stageTail: html.slice(mainEnd, navEnd + '</nav>'.length),
    body: html.slice(canvasAt, mainAt) + html.slice(mainEnd, navEnd + '</nav>'.length),
  };
};

// 从块内逐个 item 开标签切片到下一个 item 开标签，避免嵌套 div 截断问题；
// data-dafan-icon 在 item 的子元素图标 span 上，因此必须断言完整片段而非单个开标签。
function itemMarkup(block: string, itemClass: string): string[] {
  const starts = [
    ...block.matchAll(new RegExp(`<(?:div|button)[^>]*class="${itemClass}[^"]*"`, 'g')),
  ].map((m) => m.index ?? 0);
  return starts.map((start, index) =>
    block.slice(start, index + 1 < starts.length ? starts[index + 1] : block.length),
  );
}

describe('移动端原生外壳：index.html 静态契约', () => {
  it('viewport 支持安全区覆盖与软键盘收缩', () => {
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content" />',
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

  it('安全区 CSS 覆盖抽屉、Dock、滚区、冲突条与底部弹层', () => {
    expect(html).toContain('padding-top: calc(10px + env(safe-area-inset-top, 0px));');
    expect(html).toContain(
      'padding: calc(18px + env(safe-area-inset-top, 0px)) 14px calc(18px + env(safe-area-inset-bottom, 0px));',
    );
    expect(html).toContain('bottom: calc(14px + env(safe-area-inset-bottom, 0px));');
    expect(html).toContain('calc(92px + env(safe-area-inset-bottom, 0px))');
    // 底部弹层是 body 级 fixed 层，选择器不得带 .viewport-frame 祖先（否则永不匹配）
    expect(html).toContain('#sheetChannelConfirm .modal-dialog,');
    expect(html).toContain('#mobileConfirmModalBox {');
    expect(html).not.toContain('.viewport-frame.mobile-mode #sheetChannelConfirm');
    expect(html).not.toContain('.viewport-frame.mobile-mode #mobileConfirmModalBox');
    expect(html).toContain('calc(64px + env(safe-area-inset-top, 0px))');
  });

  it('深色模式底层画廊抽屉与 Dock 有背景规则，避免安全区白底穿帮', () => {
    expect(html).toContain('html[data-theme="dark"] #mobileDrawerRoot');
    expect(html).toContain('html[data-theme="dark"] .mobile-floating-dock');
  });

  it('软键盘焦点避让覆盖全站页面与弹窗输入控件并接入原生回调', () => {
    const start = indexOfOrFail('const EDITABLE_INPUT_SELECTOR =');
    const body = html.slice(start, start + 3600);
    expect(body).toContain('window.__dafanNativeImeChanged = function');
    expect(body).toContain('window.visualViewport');
    expect(body).toContain("classList.toggle('kb-open', isOpen)");
    expect(body).toContain("document.addEventListener('focusin'");
    expect(body).toContain("scrollIntoView({ block: 'center', behavior: 'smooth' })");
    expect(body).not.toContain('closest(\'div[id^="modal"]\')');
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
      'shoppingCheckinPromptVisible',
      'channelSheetVisible',
      'comboboxVisible',
      'bentoModalDepth',
      'drawerVisible',
      'activeSubpage',
      'activePage',
      'lastHomeBackAt',
      'now: Date.now()',
    ]) {
      expect(html, field).toContain(field);
    }
    expect(html).not.toContain('formGuardVisible');
    expect(html).toContain("window.addEventListener('dafan:pin-unlocked', markPinUnlocked)");
  });

  it('返回键动作映射覆盖全部 v3.0 UI 执行层动作', () => {
    const start = indexOfOrFail('function performBackAction(action)');
    const end = html.indexOf('window.DafanBackButtonHost = {', start);
    const body = html.slice(start, end);
    const cases = [
      'minimize-app',
      'cancel-destructive-confirm',
      'close-security-modal',
      'close-image-lightbox',
      'close-shopping-checkin',
      'close-channel-sheet',
      'close-combobox',
      'close-bento-modal',
      'close-drawer',
      'close-subpage',
      'go-home',
      'confirm-exit',
      'exit-app',
      'noop',
    ];
    for (const name of cases) expect(body, name).toContain(`case '${name}':`);
    expect(body).not.toContain("case 'dismiss-form-guard':");
    expect(body).toContain("document.getElementById('mobileConfirmCancelBtn')?.click()");
    expect(body).toContain('window.DafanOverlayAdapter?.close?.(modal)');
    expect(body).toContain('closeShoppingCheckinPrompt()');
    expect(body).toContain('BentoModal.closePlanCombobox()');
    expect(body).toContain('toggleDrawer(false)');
    expect(body).toContain('closeSubpage()');
    expect(body).toContain("switchPage('home')");
    expect(body).toContain('再按一次返回键退出陈饱饱饭桌');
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

  it('状态栏随主题切换联动且经下一帧派发避免阻塞首帧', () => {
    const start = indexOfOrFail('function applyThemeClass(mode)');
    const body = html.slice(start, start + 1300);
    expect(body).toContain("const statusTheme = mode === 'dark' ? 'dark' : 'light';");
    expect(body).toContain('cancelAnimationFrame(statusBarRafId)');
    expect(body).toContain('if (reqSeq !== themeRequestSeq) return;');
    expect(body).toContain('window.DafanStatusBar?.apply?.(statusTheme)');
    expect(body).toContain('requestAnimationFrame(dispatchStatusBar)');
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

  it('App Shell 舞台隔离顺序与包裹范围', () => {
    const canvasAt = indexOfOrFail('<canvas id="confettiCanvas"');
    const conflictAt = indexOfOrFail('id="householdConflictBar"');
    const drawerRootAt = indexOfOrFail('id="mobileDrawerRoot"');
    const sidebarAt = indexOfOrFail('class="desktop-sidebar-pane"');
    const stageAt = indexOfOrFail('id="appStageShell"');
    const dockAt = indexOfOrFail('class="mobile-floating-dock"');

    // 严格顺序：canvas → conflictBar → drawerRoot → sidebar → stage → dock
    expect(canvasAt, 'canvas 应最先出现').toBeLessThan(conflictAt);
    expect(conflictAt, 'conflictBar 应在 drawerRoot 之前').toBeLessThan(drawerRootAt);
    expect(drawerRootAt, 'drawerRoot 应在 desktop-sidebar-pane 之前').toBeLessThan(sidebarAt);
    expect(sidebarAt, 'desktop-sidebar-pane 应在 appStageShell 之前').toBeLessThan(stageAt);
    expect(stageAt, 'appStageShell 应在 mobile-floating-dock 之前').toBeLessThan(dockAt);

    // 舞台包裹范围：从 stage 开始，含 header / scroller（</main> 为界），
    // 以及 </main> 之后、shell 闭合前的 bottom-fade 渐隐带
    const stageEnd = html.indexOf('</main>', stageAt);
    expect(stageEnd, '舞台内应有 </main>').toBeGreaterThan(stageAt);
    const fadeAt = html.indexOf('stage-bottom-fade', stageEnd);
    expect(fadeAt, '</main> 后应有 stage-bottom-fade 渐隐带').toBeGreaterThan(stageEnd);
    expect(fadeAt, 'stage-bottom-fade 应在 dock 之前').toBeLessThan(dockAt);
    const stageSlice = html.slice(stageAt, fadeAt + 'stage-bottom-fade'.length);
    expect(stageSlice).toContain('<main class="app-scroller">');
    expect(stageSlice).toContain('stage-bottom-fade');
    expect(stageSlice, '退让遮罩必须移出 inert 舞台作用域').not.toContain('stage-retreat-scrim');
    // 退让遮罩提升为舞台同级覆盖层：位于舞台闭合之后、dock 之前，点击仍可关闭抽屉
    const scrimAt = indexOfOrFail('id="stageRetreatScrim"');
    expect(scrimAt, '退让遮罩应位于舞台闭合之后').toBeGreaterThan(fadeAt);
    expect(scrimAt, '退让遮罩应在 dock 之前').toBeLessThan(dockAt);
    const scrimSlice = html.slice(scrimAt, dockAt);
    expect(scrimSlice, '退让遮罩须绑定关闭抽屉入口').toContain('toggleDrawer(false)');
    expect(scrimSlice, '退让遮罩须带可访问关闭属性').toContain('aria-hidden="true"');
    expect(stageSlice, 'v3.0 已清退冗余全局顶栏').not.toContain('class="mobile-header-bar"');
    expect(stageSlice, '舞台不得包含 dock').not.toContain('mobile-floating-dock');
    expect(stageSlice, '舞台不得包含冲突条').not.toContain('householdConflictBar');
    expect(stageSlice, '舞台不得包含抽屉根节点').not.toContain('mobileDrawerRoot');
    expect(stageSlice, '舞台不得包含桌面侧栏').not.toContain('desktop-sidebar-pane');

    // 兼容既有 household 断言：冲突条在设置页 markup 之前
    const settingsPageAt = indexOfOrFail('id="page-settings"');
    expect(conflictAt, 'conflictBar 应在 page-settings 之前').toBeLessThan(settingsPageAt);
  });

  it('外壳零旧皮肤文案与零 Emoji', () => {
    expect(html).not.toContain('麻薯便当');
    expect(html).not.toContain('Mochi Bento');

    const shellSlice = shellSlices().body;
    const emojiExec = /\p{Extended_Pictographic}/u.exec(shellSlice);
    const context = emojiExec
      ? shellSlice.slice(Math.max(0, emojiExec.index - 40), emojiExec.index + 40)
      : '';
    expect(
      shellSlice.match(/\p{Extended_Pictographic}/gu) ?? [],
      emojiExec
        ? `外壳切片在偏移 ${emojiExec.index} 命中 Emoji：…${context}…`
        : '外壳切片不应命中 Emoji',
    ).toEqual([]);
  });

  it('外壳 DafanIcons 接入、底层 6 项画廊抽屉与 4-Tab 底栏', () => {
    const hasMount =
      html.includes('window.DafanIcons?.mount?.()') || html.includes('DafanIcons.mount(');
    expect(hasMount, '应存在 window.DafanIcons?.mount?.() 或 DafanIcons.mount( 调用').toBe(true);

    const shellMarkup = shellSlices().beforeMain;
    const drawerBlock = shellMarkup.slice(
      shellMarkup.indexOf('id="mobileDrawerRoot"'),
      shellMarkup.indexOf('class="desktop-sidebar-pane"'),
    );
    const sidebarBlock = shellMarkup.slice(
      shellMarkup.indexOf('class="desktop-sidebar-pane"'),
      shellMarkup.indexOf('id="appStageShell"'),
    );
    const dockBlock = shellSlices().stageTail;
    expect(drawerBlock.length).toBeGreaterThan(0);
    expect(sidebarBlock.length).toBeGreaterThan(0);
    expect(dockBlock.length).toBeGreaterThan(0);

    for (const [label, block, itemClass, expected] of [
      ['底层 6 项画廊抽屉', drawerBlock, 'drawer-item', 6],
      ['桌面收敛侧栏', sidebarBlock, 'sidebar-link', 9],
      ['4-Tab 悬浮底栏', dockBlock, 'dock-tab', 4],
    ] as const) {
      const items = itemMarkup(block, itemClass);
      expect(items.length, `${label} ${itemClass} 数量=${items.length}`).toBe(expected);
      for (const item of items) {
        expect(item, `${label} item 缺少 data-dafan-icon：${item}`).toContain('data-dafan-icon');
      }
    }

    expect(drawerBlock).toContain('/assets/images/app-logo-chef-bear.webp');
    for (const id of ['ai', 'stats', 'family', 'diners', 'security'] as const) {
      const hits = drawerBlock.match(new RegExp(`data-page="${id}"`, 'g')) ?? [];
      expect(hits.length, `drawer 中 data-page="${id}" 出现次数=${hits.length}`).toBe(1);
    }
    expect(drawerBlock).toContain('data-drawer-action="toggle-theme"');
    expect(drawerBlock).toContain('id="drawerThemeTag"');

    for (const tab of ['home', 'order', 'utensils', 'shopping'] as const) {
      const hits = dockBlock.match(new RegExp(`data-page="${tab}"`, 'g')) ?? [];
      expect(hits.length, `dock 中 data-page="${tab}" 出现次数=${hits.length}`).toBe(1);
    }
    expect(dockBlock).toContain('id="prepDockBadge"');
  });

  it('v3.0 舞台 CSS/JS 契约与视觉清退红线', () => {
    for (const fragment of [
      '100dvh',
      'padding-bottom: calc(112px + env(safe-area-inset-bottom, 0px));',
      'padding-top: calc(10px + env(safe-area-inset-top, 0px));',
      '.app-stage-shell.drawer-open',
      'translate3d(236px, 0, 0) scale(0.925)',
      'cubic-bezier(0.32, 0.72, 0.24, 1)',
      '.dock-active-pill',
      '#appViewport.ai-chat-mode .mobile-floating-dock',
      'drawerVisible:',
      'will-change: auto',
      'transform: none',
      '--color-drawer-bg: #EFE9DA',
      '--color-drawer-bg: #0E1311',
      '--color-lip: #CFC3AA',
      '--color-lip: #0D1210',
    ]) {
      expect(html, `缺少片段：${fragment}`).toContain(fragment);
    }

    // v3.0 视觉与废字段清退红线
    expect(html, '严禁残留食材变绿 hue-rotate 滤镜').not.toMatch(/hue-rotate\s*\(/i);
    expect(html, '严禁残留 kcal 文案').not.toMatch(/\bkcal\b/i);
    expect(html, '严禁残留卡路里文案').not.toContain('卡路里');
    expect(html, '严禁残留饱腹文案').not.toContain('饱腹');
    expect(html, '严禁残留旧强弹窗与脏表单确认框').not.toMatch(
      /modalExpiredPlanAlert|modalDailyDiary|modalFormGuardConfirm|createM5Bookmark/,
    );
    expect(html, '严禁残留旧 300ms 抽屉关闭定时器').not.toContain('drawerHideTimer');

    // .dock-active-pill 块内必须禁止指针事件
    const pillStart = indexOfOrFail('.dock-active-pill');
    const pillBlock = html.slice(pillStart, html.indexOf('}', pillStart));
    expect(pillBlock, '.dock-active-pill 块内应含 pointer-events: none').toContain(
      'pointer-events: none',
    );

    // .app-stage-shell { 块内必须 transform: none（关闭态零 transform）
    const shellStart = indexOfOrFail('.app-stage-shell {');
    const shellBlock = html.slice(shellStart, html.indexOf('}', shellStart));
    expect(shellBlock, '.app-stage-shell { 块内应含 transform: none').toContain('transform: none');
  });

  it('新增菜谱默认高亮「简单」且隐藏字段同步为已填写（AC5 / DF-20）', () => {
    const setupStart = indexOfOrFail('setupRecipeForm(payload) {');
    const setupEnd = html.indexOf('setupPantryRecommend(', setupStart);
    expect(setupEnd).toBeGreaterThan(setupStart);
    const setup = html.slice(setupStart, setupEnd);
    // 新增分支：value='简单' + valueState='filled'，且第 1 枚按钮仍保持 active
    expect(setup).toContain("document.getElementById('formRecipeDifficulty').value = '简单'");
    expect(setup).toContain(
      "document.getElementById('formRecipeDifficulty').dataset.valueState = 'filled'",
    );
    expect(setup).toContain("if (idx === 0) b.classList.add('active')");
    // 编辑分支仍尊重原数据：difficulty == null → value 置空 + empty
    expect(setup).toContain(
      "document.getElementById('formRecipeDifficulty').value = recipe.difficulty ?? ''",
    );
    expect(setup).toContain(
      "document.getElementById('formRecipeDifficulty').dataset.valueState = recipe.difficulty == null ? 'empty' : 'filled'",
    );
  });

  it('原生宽屏外壳与三胶囊动态避让契约', () => {
    // 原生容器必须也进入移动外壳，否则宽屏平板/横屏会退化为桌面壳
    const applyStart = indexOfOrFail('function applyAutoMobileMode()');
    const applyBody = html.slice(applyStart, html.indexOf('function switchPage(', applyStart));
    expect(applyBody, '原生判定必须存在').toContain('isNativeShell()');
    expect(applyBody, '原生容器必须与窄屏同样进入 mobile-mode').toMatch(
      /if \(window\.innerWidth <= 640 \|\| native\)/,
    );
    expect(html, '原生标记必须先于 applyAutoMobileMode() 挂载').toMatch(
      /classList\.add\('dafan-native'\)[\s\S]{0,400}?applyAutoMobileMode\(\);/,
    );
    // 原生 + 移动外壳下冲突条必须压在顶栏之下（64px + inset）
    expect(html).toMatch(
      /html\.dafan-native #appViewport\.mobile-mode \.household-conflict-global \{\s*top: calc\(64px \+ env\(safe-area-inset-top, 0px\)\);/,
    );
    // 计时胶囊必须按冲突条实测底缘动态避让，而非写死顶距
    expect(html, '缺少动态避让函数').toContain('function syncTimerCapsuleOffset()');
    expect(html).toMatch(/conflictRect\.bottom \+ 12/);
    expect(html, '冲突条 class 变化需触发避让').toContain(
      "observer.observe(conflict, { attributes: true, attributeFilter: ['class'] })",
    );
    expect(html, '胶囊显示后需重新避让').toContain('window.syncTimerCapsuleOffset?.();');
  });
});
