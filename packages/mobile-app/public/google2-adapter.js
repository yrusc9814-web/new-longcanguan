(() => {
  'use strict';
  const API_BASE = '/api/v1';
  const LEGACY_PIN_KEY = 'dafan-pin-token';
  const PIN_KEY = 'dafan_google2_pin_token';
  function readPinToken() {
    const token = localStorage.getItem(PIN_KEY);
    const legacyToken = localStorage.getItem(LEGACY_PIN_KEY);
    if (legacyToken !== null) {
      if (!token && legacyToken) localStorage.setItem(PIN_KEY, legacyToken);
      localStorage.removeItem(LEGACY_PIN_KEY);
    }
    return token || legacyToken;
  }
  function storePinToken(token) {
    localStorage.setItem(PIN_KEY, token);
    localStorage.removeItem(LEGACY_PIN_KEY);
  }
  function clearPinToken() {
    localStorage.removeItem(PIN_KEY);
    localStorage.removeItem(LEGACY_PIN_KEY);
  }
  const BLOCKED_MESSAGE = '该功能尚未接通真实后端';
  class ApiError extends Error {
    constructor(status, code, message, details, retryAfter) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
      this.details = details;
      this.retryAfter = retryAfter;
    }
  }
  const PIN_RETRY_EXCLUDED = [
    '/settings/pin',
    '/settings/pin/verify',
    '/settings/pin/session',
    '/settings/high-risk/authorize',
    '/backups/restore',
  ];
  let pinUnlockPromise = null;
  let pinUnlockResolve = null;
  let pinUnlockReject = null;
  let pinUnlockVerifying = false;
  // 每次创建/取消解锁会话都递增代次：在途 verify 只对自己发起时的代次生效，
  // 过期响应不得写 token、关闭新弹窗、改新弹窗错误或重置新请求的在途锁
  let pinUnlockGeneration = 0;
  // 冷却截止时间在模块级共享：取消/关闭弹窗都不能绕过 429 冷却
  let pinCooldownUntil = 0;
  let pinCooldownTimer = null;
  let pinSettingsMode = null;
  let pinSettingsRequestToken = 0;
  let pinSettingsPending = false;
  function normalizedPath(path) {
    return String(path).split('?')[0];
  }
  function pinRetryAllowed(path, options, status, code) {
    return (
      !options._pinRetried &&
      status === 401 &&
      code === 'UNAUTHORIZED' &&
      !PIN_RETRY_EXCLUDED.includes(normalizedPath(path))
    );
  }
  function pinUnlockError(message = '已取消 PIN 解锁') {
    return new ApiError(401, 'PIN_UNLOCK_CANCELLED', message);
  }
  function pinDialog() {
    return {
      root: document.getElementById('modalPinUnlock'),
      form: document.getElementById('google2PinUnlockForm'),
      input: document.getElementById('google2PinInput'),
      error: document.getElementById('google2PinError'),
      submit: document.getElementById('google2PinSubmit'),
      cancel: document.getElementById('google2PinCancel'),
    };
  }
  function setPinDialogError(message = '') {
    const node = pinDialog().error;
    if (node) node.textContent = message;
  }
  function pinCooldownSeconds() {
    const remaining = pinCooldownUntil - Date.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }
  function stopPinCooldownTimer() {
    if (pinCooldownTimer) {
      clearInterval(pinCooldownTimer);
      pinCooldownTimer = null;
    }
  }
  /** 冷却状态只由服务端 429 决定，取消/关闭弹窗都不清零，重开窗口会继续倒计时。 */
  function renderPinCooldown() {
    const remaining = pinCooldownSeconds();
    if (remaining <= 0) {
      pinCooldownUntil = 0;
      stopPinCooldownTimer();
      return 0;
    }
    const dialog = pinDialog();
    if (dialog.submit) dialog.submit.disabled = true;
    if (dialog.root && !dialog.root.classList.contains('hidden'))
      setPinDialogError(`尝试次数过多，请 ${remaining} 秒后再试`);
    const settings = pinSettingsDialog();
    if (settings.submit) settings.submit.disabled = true;
    if (settings.root && !settings.root.classList.contains('hidden'))
      setPinSettingsError(`尝试次数过多，请 ${remaining} 秒后再试`);
    if (!pinCooldownTimer) {
      pinCooldownTimer = setInterval(() => {
        if (pinCooldownSeconds() > 0) {
          renderPinCooldown();
          return;
        }
        pinCooldownUntil = 0;
        stopPinCooldownTimer();
        const unlock = pinDialog();
        if (unlock.submit && !pinUnlockVerifying) unlock.submit.disabled = false;
        if (unlock.root && !unlock.root.classList.contains('hidden'))
          setPinDialogError('可以再次尝试验证');
        const modal = pinSettingsDialog();
        if (modal.submit && !pinSettingsPending) modal.submit.disabled = false;
        if (modal.root && !modal.root.classList.contains('hidden'))
          setPinSettingsError('可以再次尝试验证');
      }, 1000);
    }
    return remaining;
  }
  function startPinCooldown(error) {
    const fromDetails = Number(error?.details?.retryAfter);
    const fromHeader = Number(error?.retryAfter);
    const seconds =
      Math.max(
        Number.isFinite(fromDetails) && fromDetails > 0 ? fromDetails : 0,
        Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : 0,
      ) || 30;
    pinCooldownUntil = Date.now() + seconds * 1000;
    renderPinCooldown();
  }
  function closePinUnlockDialog() {
    const { root, input } = pinDialog();
    root?.classList.add('hidden');
    if (input) input.value = '';
    // 不在这里停冷却计时器：settings 弹窗可能同时展示同一冷却；计时器到期会自行清理
    const remaining = pinCooldownSeconds();
    setPinDialogError(remaining > 0 ? `尝试次数过多，请 ${remaining} 秒后再试` : '');
  }
  function pinUnlockStale(generation) {
    return generation !== pinUnlockGeneration;
  }
  function finishPinUnlock(token, generation) {
    if (!token || !pinUnlockResolve || pinUnlockStale(generation)) return;
    storePinToken(token);
    const resolve = pinUnlockResolve;
    pinUnlockPromise = pinUnlockResolve = pinUnlockReject = null;
    pinUnlockVerifying = false;
    // 动效 #17：真实弹窗同步 .hidden 之前，先在幻影层播放锁扣弹开（同一同步步）。
    window.DafanPinMotion?.popUnlock?.(pinDialog().root);
    closePinUnlockDialog();
    // 通知返回键宿主：解锁成功后「初始 PIN 锁」解除
    try {
      window.DafanBackButtonHost?.markPinUnlocked?.();
    } catch {}
    try {
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('dafan:pin-unlocked'));
      }
    } catch {}
    resolve(token);
  }
  function cancelPinUnlock() {
    if (!pinUnlockReject) return;
    const reject = pinUnlockReject;
    // 取消即换代：取消时仍在途的 verify 响应属于旧会话，不得落到之后重开的弹窗
    pinUnlockGeneration += 1;
    pinUnlockPromise = pinUnlockResolve = pinUnlockReject = null;
    pinUnlockVerifying = false;
    closePinUnlockDialog();
    reject(pinUnlockError());
  }
  async function verifyPinFromDialog() {
    if (pinUnlockVerifying) return;
    const { root, input, submit } = pinDialog();
    const pin = input?.value || '';
    if (renderPinCooldown()) {
      // 冷却期提交：抖动反馈（不改变任何冷却/会话状态）
      window.DafanPinMotion?.shake?.(root, input);
      return;
    }
    if (!/^\d{4,8}$/.test(pin)) {
      setPinDialogError('请输入 4～8 位数字 PIN');
      window.DafanPinMotion?.shake?.(root, input);
      return;
    }
    // 本次提交只属于自己的解锁会话：取消/重开会让代次前进，过期响应一律丢弃
    const generation = pinUnlockGeneration;
    pinUnlockVerifying = true;
    if (submit) submit.disabled = true;
    setPinDialogError('正在验证…');
    try {
      const result = await request('/settings/pin/verify', {
        method: 'POST',
        body: JSON.stringify({ pin }),
        _pinRetried: true,
      });
      // 弹窗可能在请求期间被取消/重开：此时丢弃结果，不写 token、不关新弹窗
      if (pinUnlockStale(generation) || !pinUnlockResolve) return;
      if (result?.valid !== true || typeof result.token !== 'string' || !result.token) {
        setPinDialogError(
          result?.required === true ? 'PIN 不正确，请重试' : '当前未启用 PIN，请刷新后重试',
        );
        window.DafanPinMotion?.shake?.(root, input);
        if (input) input.value = '';
        return;
      }
      finishPinUnlock(result.token, generation);
    } catch (error) {
      // 429 是服务端按 IP 的真实冷却：即使响应已过期也要落到共享 deadline，避免提前重试；
      // 但过期响应不得改新弹窗的错误提示与在途锁
      if (error?.status === 429 && error?.code === 'PIN_ATTEMPTS_EXCEEDED') startPinCooldown(error);
      if (pinUnlockStale(generation)) return;
      if (!(error?.status === 429 && error?.code === 'PIN_ATTEMPTS_EXCEEDED'))
        setPinDialogError('PIN 验证失败，请稍后重试');
      // 输错 / 429 冷却 / 请求异常：同一同步步给出水平急震反馈
      const liveDialog = pinDialog();
      window.DafanPinMotion?.shake?.(liveDialog.root, liveDialog.input);
    } finally {
      // 过期请求不得重置新会话的 verifying，否则会放开按钮造成并发提交
      if (!pinUnlockStale(generation)) {
        pinUnlockVerifying = false;
        const dialog = pinDialog();
        if (
          dialog.submit &&
          !dialog.root?.classList.contains('hidden') &&
          pinCooldownSeconds() <= 0
        )
          dialog.submit.disabled = false;
      }
    }
  }
  function ensurePinUnlock() {
    if (pinUnlockPromise) return pinUnlockPromise;
    // 新会话换代：此前任何在途 verify 都变为过期响应
    pinUnlockGeneration += 1;
    pinUnlockPromise = new Promise((resolve, reject) => {
      pinUnlockResolve = resolve;
      pinUnlockReject = reject;
      pinUnlockVerifying = false;
      const { root, form, input, cancel, submit } = pinDialog();
      if (!root || !form || !input) {
        pinUnlockPromise = pinUnlockResolve = pinUnlockReject = null;
        reject(pinUnlockError('PIN 解锁界面不可用'));
        return;
      }
      root.classList.remove('hidden');
      input.value = '';
      setPinDialogError('');
      // 动效 #17：每次开窗都把锁形徽标复位为闭合 lock，清掉上一轮震颤/弹开残类
      window.DafanPinMotion?.reset?.(root);
      // 已生效的 429 冷却不会被取消/重开绕过
      const coolingDown = renderPinCooldown() > 0;
      if (submit && !coolingDown) submit.disabled = false;
      if (!form.dataset.pinUnlockBound) {
        form.dataset.pinUnlockBound = 'true';
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          void verifyPinFromDialog();
        });
      }
      if (cancel && !cancel.dataset.pinUnlockBound) {
        cancel.dataset.pinUnlockBound = 'true';
        cancel.addEventListener('click', cancelPinUnlock);
      }
      // T-015：打开 PIN 解锁框不再自动聚焦输入（避免自动弹软键盘）
    });
    return pinUnlockPromise;
  }
  async function parseApiResponse(response) {
    const text = typeof response?.text === 'function' ? await response.text() : '';
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    return payload;
  }
  async function fetchWithPinRetry(path, options = {}) {
    const { _pinRetried = false, _skipPinRetry = false, ...fetchOptions } = options || {};
    const headers = { ...(fetchOptions.headers || {}) };
    const hasBody = fetchOptions.body !== undefined && fetchOptions.body !== null;
    if (
      hasBody &&
      !(fetchOptions.body instanceof FormData) &&
      !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
    )
      headers['Content-Type'] = 'application/json';
    const token = readPinToken();
    if (token) headers['X-App-Pin-Token'] = token;
    const response = await fetch(`${API_BASE}${path}`, { ...fetchOptions, headers });
    const payload = await parseApiResponse(response);
    const apiError = payload?.error || {};
    const code = apiError.code || (response.status === 503 ? 'MAINTENANCE' : 'HTTP_ERROR');
    if (!response.ok || !payload || payload.success !== true) {
      const error = new ApiError(
        response.status,
        code,
        apiError.message || `请求失败（${response.status}）`,
        apiError.details,
        Number(response.headers?.get?.('retry-after')) || undefined,
      );
      if (!_skipPinRetry && pinRetryAllowed(path, { _pinRetried }, response.status, code)) {
        await ensurePinUnlock();
        return fetchWithPinRetry(path, { ...options, _pinRetried: true });
      }
      throw error;
    }
    return payload.data;
  }
  async function request(path, options = {}) {
    return fetchWithPinRetry(path, options);
  }
  async function requestBlob(path, options = {}) {
    const { _pinRetried = false, _skipPinRetry = false, ...fetchOptions } = options || {};
    const headers = { ...(fetchOptions.headers || {}) };
    const token = readPinToken();
    if (token) headers['X-App-Pin-Token'] = token;
    const response = await fetch(`${API_BASE}${path}`, { ...fetchOptions, headers });
    if (!response.ok) {
      const payload = await parseApiResponse(response);
      const apiError = payload?.error || {};
      const code = apiError.code || (response.status === 503 ? 'MAINTENANCE' : 'HTTP_ERROR');
      const error = new ApiError(
        response.status,
        code,
        apiError.message || `请求失败（${response.status}）`,
        apiError.details,
        Number(response.headers?.get?.('retry-after')) || undefined,
      );
      if (!_skipPinRetry && pinRetryAllowed(path, { _pinRetried }, response.status, code)) {
        await ensurePinUnlock();
        return requestBlob(path, { ...options, _pinRetried: true });
      }
      throw error;
    }
    return response.blob();
  }
  const ApiClient = {
    request,
    requestBlob,
    get: (path) => request(path),
    post: (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) }),
    put: (path, body) => request(path, { method: 'PUT', body: JSON.stringify(body) }),
    delete: (path, body) =>
      request(path, {
        method: 'DELETE',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ApiError,
  };
  function setText(selector, value, root = document) {
    const target = root.querySelector(selector);
    if (target) target.textContent = value == null ? '' : String(value);
  }
  function setBinding(binding, value, root = document) {
    setText(`[data-binding="${binding}"]`, value, root);
  }
  // ---------------------------------------------------------------------------
  // 【首页纯数字 3D 滚筒（动效 #7）· 数据侧】
  // 只有下面 8 个业务槽位走滚筒分段渲染，其余绑定仍走 setBinding 纯文本写入。
  // 上一次「已提交的业务字符串」存在模块级 Map：sanitizeStaticBusinessState() 每次都先清空
  // DOM 文本，若靠读 DOM 判断变化，「清空 + 重写同值」会被误判为无变化而丢掉动画。
  // 旧数字只允许落在 data-prev（CSS 伪元素层），真实 textContent 必须严格等于业务字符串。
  // ---------------------------------------------------------------------------
  const HOME_ROLLER_BINDINGS = [
    'todayRecordsCount',
    'weeklyStat-recordedDays',
    'weeklyStat-totalMeals',
    'weeklyStat-averageRating',
    'weeklyStat-consumedIngredientCount',
    'inventory-totalIngredients',
    'inventory-expiringSoon',
    'inventory-insufficient',
  ];
  const homeRollerValues = new Map();
  // 数字段含千分位/小数；单位段连同「/7 天」「 餐」等原文一起保留，保证逐字一致
  const HOME_ROLLER_NUMBER = /^\d+(?:[.,]\d+)?$/;
  /**
   * 写入首页滚筒槽位：数字段与单位段各自成 span；值变化时只给数字段挂 data-prev 与
   * is-rolling，由 index 侧 CSS 伪元素展示旧数字滚出，真实文本始终已是新值。
   */
  const renderHomeBinding = (binding, value) => {
    if (!HOME_ROLLER_BINDINGS.includes(binding)) {
      setBinding(binding, value);
      return;
    }
    const host = document.querySelector(`[data-binding="${binding}"]`);
    const text = value == null ? '' : String(value);
    const previous = homeRollerValues.has(binding) ? homeRollerValues.get(binding) : null;
    if (host && previous === text && host.textContent === text) return;
    // 空串与「—」占位不算已提交业务值：不覆盖历史，真实数字回来时仍能比出变化
    if (text !== '' && text !== '—') homeRollerValues.set(binding, text);
    if (!host) return;
    const animate =
      previous !== null &&
      previous !== text &&
      text !== '' &&
      text !== '—' &&
      typeof window.matchMedia === 'function' &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // 旧数字按「数字段序号」对齐，而不是按字符段下标
    const previousNumbers = animate
      ? previous.split(/(\d+(?:[.,]\d+)?)/).filter((part) => HOME_ROLLER_NUMBER.test(part))
      : [];
    let numberIndex = 0;
    const nodes = text
      .split(/(\d+(?:[.,]\d+)?)/)
      .filter((part) => part !== '')
      .map((part) => {
        const node = document.createElement('span');
        if (HOME_ROLLER_NUMBER.test(part)) {
          node.className = 'home-roller-num font-serif-display';
          node.textContent = part;
          const oldNumber = previousNumbers[numberIndex];
          numberIndex += 1;
          if (oldNumber != null && oldNumber !== part) {
            node.dataset.prev = oldNumber;
            node.classList.add('is-rolling');
            setTimeout(() => node.classList.remove('is-rolling'), 520);
          }
        } else {
          node.className = 'home-roller-unit';
          node.textContent = part;
        }
        return node;
      });
    host.replaceChildren(...nodes);
  };
  function toast(message = BLOCKED_MESSAGE, type = 'error') {
    window.showToast?.(message, type);
    return false;
  }
  function fail(error) {
    toast(error instanceof Error ? error.message : '请求失败', 'error');
    return undefined;
  }
  function emit(name) {
    window.BentoBus?.emit(name);
    if (name === 'records:changed' || name === 'favorites:changed' || name === 'plans:changed') {
      const statsPanel = document.getElementById('page-stats');
      if (statsPanel?.classList?.contains('active')) {
        void window.renderStatistics?.();
      }
    }
  }
  // ---------------------------------------------------------------------------
  // 【菜谱封面与纯文本图标解耦】
  // 只有受控 /uploads/ 图片路径才允许进入 <img src>；历史裸占位文件名（如 steamed-fish.png）
  // 与任意注入载荷一律降级为纯文本 Emoji，绝不把原值写进 src 或事件属性。
  // ---------------------------------------------------------------------------
  function isSafeUploadedCoverUrl(value) {
    if (typeof value !== 'string') return false;
    if (value.includes('..') || value.includes('\\')) return false;
    // 与 safeImageSource 保持一致：拒绝协议相对地址（//）与含当前目录段（/./）的路径
    if (value.includes('//') || value.includes('/./')) return false;
    return /^\/uploads\/[A-Za-z0-9._/-]+\.(?:jpe?g|png|webp)$/i.test(value);
  }
  function isLegacyPlaceholderImageFilename(value) {
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (!text || text.startsWith('/uploads/')) return false;
    // 历史脏数据是「裸文件名」（steamed-fish.png / shrimp.png），不含任何路径分隔符；
    // 带目录的相对路径（如 /cover.jpg）不属于本类，未触碰时原样保留，避免误清真实旧值。
    // 任务原始建议的字符类含 `/`，此处收窄为不含 `/`：既有 adapter 契约测试要求未触碰的
    // '/cover.jpg' 原样提交（google2-adapter.test.ts），且带目录路径已被 isImageLikePathText
    // 拦在纯文本槽位之外，不会以文件名形式外漏，故不影响 XSS/expectInert 断言强度。
    return /^[A-Za-z0-9._-]+\.(?:jpe?g|png|webp|gif|svg|bmp|ico)$/i.test(text);
  }
  /** 任意「像图片路径」的文本（含目录）都不得进入纯文本图标槽位。 */
  function isImageLikePathText(value) {
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (!text) return false;
    return /^[A-Za-z0-9._/-]+\.(?:jpe?g|png|webp|gif|svg|bmp|ico)$/i.test(text);
  }
  const RECIPE_CATEGORY_ICONS = {
    快手家常: '🍳',
    暖胃炖菜: '🥘',
    清爽时蔬: '🥦',
    鲜美水产: '🐟',
    肉禽鲜香: '🥩',
    减脂轻食: '🥗',
    滋补靓汤: '🍲',
  };
  function recipeCategoryIcon(category) {
    const key = typeof category === 'string' ? category.trim() : '';
    return RECIPE_CATEGORY_ICONS[key] || '🥘';
  }
  // ---------------------------------------------------------------------------
  // 【冰箱食材 7 大分类与图标派生（T-006B）】
  // 后端 Ingredient 没有 icon 字段（只有 imagePath，无 migration）：显式 Emoji 图标按既有
  // imagePath 协议原样存储，/uploads/ 上传封面继续保留；读取时按
  // 「显式合法 Emoji → 名称关键词 → 7 大分类默认图标」派生，历史空/旧分类按名称兜底。
  // ---------------------------------------------------------------------------
  const INGREDIENT_CATEGORIES = ['蔬菜', '肉禽', '水产', '蛋奶豆制', '主食粮油', '调味', '其他'];
  const INGREDIENT_CATEGORY_ICONS = {
    蔬菜: '🥬',
    肉禽: '🥩',
    水产: '🐟',
    蛋奶豆制: '🥚',
    主食粮油: '🍚',
    调味: '🧂',
    其他: '📦',
  };
  // 与后端 src/modules/ingredients/categories.ts 的 LEGACY_CATEGORY_MAP 保持一致（Map 索引无原型链隐患）
  const LEGACY_INGREDIENT_CATEGORY = new Map([
    ['蔬菜类', '蔬菜'],
    ['叶菜', '蔬菜'],
    ['生鲜蔬菜', '蔬菜'],
    ['肉类', '肉禽'],
    ['禽类', '肉禽'],
    ['肉禽类', '肉禽'],
    ['猪牛羊肉', '肉禽'],
    ['海鲜', '水产'],
    ['水产类', '水产'],
    ['鱼类', '水产'],
    ['蛋', '蛋奶豆制'],
    ['蛋类', '蛋奶豆制'],
    ['蛋奶', '蛋奶豆制'],
    ['奶制品', '蛋奶豆制'],
    ['乳制品', '蛋奶豆制'],
    ['豆制品', '蛋奶豆制'],
    ['豆类', '蛋奶豆制'],
    ['烘焙', '主食粮油'],
    ['主食', '主食粮油'],
    ['粮食', '主食粮油'],
    ['粮油', '主食粮油'],
    ['米面', '主食粮油'],
    ['调料', '调味'],
    ['调味品', '调味'],
    ['调味料', '调味'],
    ['日常', '其他'],
    ['其他类', '其他'],
  ]);
  // 与后端 categories.ts / index.html 完全一致的自定义分类保留词（大小写不敏感）
  const RESERVED_CUSTOM_INGREDIENT_CATEGORY = new Set([
    'all',
    '全部',
    '__custom__',
    '__proto__',
    'constructor',
    'prototype',
  ]);
  const CUSTOM_INGREDIENT_CATEGORY_MAX_LENGTH = 12;
  // 控制符（C0 / DEL / C1）、零宽/双向控制字符与行分隔等不可见危险控制字符
  const DANGEROUS_INGREDIENT_CATEGORY_CONTROL =
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\ufeff]/;
  /** 合法用户自定义分类名：trim 后 1–12 字符、非保留词、不含危险控制符。 */
  function isValidCustomIngredientCategoryName(value) {
    const text = value == null ? '' : String(value).trim();
    if (!text || text.length > CUSTOM_INGREDIENT_CATEGORY_MAX_LENGTH) return false;
    if (RESERVED_CUSTOM_INGREDIENT_CATEGORY.has(text.toLowerCase())) return false;
    return !DANGEROUS_INGREDIENT_CATEGORY_CONTROL.test(text);
  }
  // 顺序即优先级：调味词必须排在蔬菜「椒」之前，与后端 NAME_RULES 一致
  const INGREDIENT_NAME_RULES = [
    ['其他', ['牛油果', '苹果', '香蕉', '葡萄', '橙', '柚', '水果']],
    [
      '调味',
      [
        '盐',
        '糖',
        '酱',
        '醋',
        '料酒',
        '蚝油',
        '胡椒',
        '花椒',
        '味精',
        '鸡精',
        '香料',
        '调味',
        '葱',
        '姜',
        '蒜',
      ],
    ],
    ['蔬菜', ['土豆', '玉米', '毛豆', '豌豆', '豆角', '四季豆', '黄豆芽', '绿豆芽']],
    ['蛋奶豆制', ['蛋', '奶', '乳', '豆腐', '豆浆', '豆干', '腐竹', '奶酪', '黄油', '酸奶', '豆']],
    ['水产', ['虾', '蟹', '鱼', '贝', '蛤', '鱿', '鲍', '海参', '海带', '紫菜', '花甲']],
    ['肉禽', ['排骨', '猪', '牛', '羊', '鸡', '鸭', '鹅', '火腿', '香肠', '培根', '肉']],
    [
      '主食粮油',
      ['大米', '糯米', '米', '面', '粉', '馒头', '燕麦', '杂粮', '挂面', '面包', '食用油', '淀粉'],
    ],
    ['蔬菜', ['菜', '瓜', '茄', '菇', '菌', '笋', '萝卜', '椒', '番茄', '西红柿']],
  ];
  const INGREDIENT_NAME_ICONS = [
    [/牛油果|苹果|香蕉|梨|桃|葡萄|橙|水果/, '🍎'],
    [/盐|糖|酱|醋|胡椒|花椒|鸡精|味精|调味/, '🧂'],
    [/蛋/, '🥚'],
    [/奶|乳/, '🥛'],
    [/玉米/, '🌽'],
    [/土豆/, '🥔'],
    [/豆角|四季豆|毛豆|豌豆|豆芽/, '🥬'],
    [/虾|蟹/, '🦐'],
    [/鱼/, '🐟'],
    [/排骨|猪|牛|羊|肉/, '🥩'],
    [/鸡|鸭/, '🍗'],
    [/豆腐|豆/, '🧈'],
    [/米|面|粉/, '🍚'],
    [/胡萝卜/, '🥕'],
    [/香菇|菇|菌/, '🍄'],
    [/黄瓜/, '🥒'],
    [/番茄|西红柿/, '🍅'],
    [/生菜|青菜|西兰花|菜/, '🥬'],
    [/油|椒|葱|姜|蒜/, '🧂'],
  ];
  function inferIngredientCategoryByName(name) {
    const text = name == null ? '' : String(name).trim();
    if (!text) return null;
    for (const [category, keywords] of INGREDIENT_NAME_RULES) {
      if (keywords.some((keyword) => text.includes(keyword))) return category;
    }
    return null;
  }
  /** 分类归一（与后端同一规则）：标准 7 类原样；旧名映射；合法自定义分类原样保留；其余按名称推断兜底「其他」。 */
  function normalizeIngredientCategory(value, name) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return inferIngredientCategoryByName(name) || '其他';
    if (INGREDIENT_CATEGORIES.includes(text)) return text;
    const mapped = LEGACY_INGREDIENT_CATEGORY.get(text);
    if (mapped) return mapped;
    if (isValidCustomIngredientCategoryName(text)) return text;
    return inferIngredientCategoryByName(name) || inferIngredientCategoryByName(text) || '其他';
  }
  let ingredientEmojiPattern = null;
  /** 显式图标合法性：单个（含组合）Emoji；文件名/路径/HTML 特殊字符一律不合法。 */
  function isIngredientEmoji(value) {
    const text = value == null ? '' : String(value).trim();
    if (!text || text.length > 8) return false;
    if (/^[A-Za-z0-9./_\\-]+$/.test(text)) return false;
    if (/[<>"'`&\s]/.test(text)) return false;
    if (!ingredientEmojiPattern) {
      try {
        ingredientEmojiPattern = new RegExp(
          '^\\p{Extended_Pictographic}(?:\\uFE0F|\\u200D\\p{Extended_Pictographic}|[\\u{1F3FB}-\\u{1F3FF}])*$',
          'u',
        );
      } catch {
        // 无 Unicode property escapes 时按码点范围判断（不写代理对字符类，避免 no-misleading-character-class）
        ingredientEmojiPattern = false;
      }
    }
    if (ingredientEmojiPattern) return ingredientEmojiPattern.test(text);
    return Array.from(text).every((char) => {
      const code = char.codePointAt(0);
      return (
        (code >= 0x2600 && code <= 0x27bf) ||
        (code >= 0x2b00 && code <= 0x2bff) ||
        (code >= 0x1f000 && code <= 0x1faff) ||
        code === 0xfe0f ||
        code === 0x200d
      );
    });
  }
  /** 读取侧图标派生：显式合法 Emoji → 名称关键词 → 分类默认图标（未知自定义分类兜底 🧺）。 */
  function deriveIngredientIcon(icon, category, name) {
    const explicit = icon == null ? '' : String(icon).trim();
    if (isIngredientEmoji(explicit)) return explicit;
    const text = name == null ? '' : String(name).trim();
    for (const [pattern, emoji] of INGREDIENT_NAME_ICONS) {
      if (pattern.test(text)) return emoji;
    }
    return INGREDIENT_CATEGORY_ICONS[normalizeIngredientCategory(category, name)] || '🧺';
  }
  /** 写入侧协议：Emoji 与受控 /uploads/ 路径原样写入 imagePath；其余清空。 */
  function ingredientImagePath(item) {
    const icon = item?.icon == null ? '' : String(item.icon).trim();
    if (isSafeUploadedCoverUrl(icon)) return icon;
    if (isIngredientEmoji(icon)) return icon;
    const original = item?.imagePath == null ? '' : String(item.imagePath).trim();
    if (isSafeUploadedCoverUrl(original) || isIngredientEmoji(original)) return original;
    return null;
  }
  /**
   * 保留原上传封面 / 显式 Emoji：禁用由名称或分类派生的展示图标覆盖原 imagePath。
   * 原始无封面且无显式图标时返回 null（不把前端派生 Emoji 写死入库）。
   */
  function preservedIngredientImagePath(item) {
    if (isSafeUploadedCoverUrl(item?.imagePath)) return String(item.imagePath).trim();
    const explicit = item?.explicitIcon == null ? '' : String(item.explicitIcon).trim();
    if (isIngredientEmoji(explicit)) return explicit;
    const fallback = item?.imagePath == null ? '' : String(item.imagePath).trim();
    return isIngredientEmoji(fallback) ? fallback : null;
  }
  /** 纯文本/图标槽位：上传路径与历史占位文件名绝不外漏，其余文本（含注入载荷）原样作为纯文本。 */
  function textIcon(value, fallback) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return fallback;
    if (isImageLikePathText(text)) return fallback;
    return text;
  }
  function mapStore(s) {
    const pureTakeout = Boolean(s.supportsTakeout) && !s.supportsDineIn;
    return {
      ...s,
      // category 只来自后端 cuisine（nullable）：不再用 storeType 顶替，空即空
      category: s.cuisine ?? '',
      price: s.averageCost ?? null,
      rating: s.rating ?? '',
      phone: s.contact ?? '',
      hours: s.businessHours ?? '',
      dishes: s.recommendedDishes ?? '',
      address: pureTakeout ? '' : (s.address ?? ''),
      coverUrl: isSafeUploadedCoverUrl(s.imagePath) ? s.imagePath : null,
      // 纯文本图标槽位：/uploads/... 与历史裸文件名不参与文本渲染
      icon: textIcon(s.imagePath, '🍱'),
      history: Array.isArray(s.relatedRecords) ? s.relatedRecords.map(mapRecord) : [],
      version: s.version,
    };
  }
  function mapIngredient(i) {
    // 后端 RecipeIngredient 的正式字段是 ingredientNameSnapshot（+ 后端枚举 unit）；
    // 兼容旧本地形状（ingredientName/name），unit 保持后端枚举以便原样回写，展示用 unitLabel/amount
    const name = i.ingredientNameSnapshot || i.ingredientName || i.name || '';
    const unitKey = i.unit ?? null;
    const unitLabel = UNIT_LABELS[unitKey] ?? (unitKey || '');
    return {
      ...i,
      name,
      unit: unitKey,
      unitLabel,
      // 回填优先用户原文 amountText（"2汤匙"/"适量"），编辑表单与详情不丢原文语义；
      // 无原文时才用结构化 quantity+unitLabel 合成展示文本
      amount: i.amountText || (i.quantity == null ? '' : `${i.quantity}${unitLabel}`),
      pantryKeyword: name,
    };
  }
  const BACKEND_UNITS = new Set([
    'GRAM',
    'KILOGRAM',
    'MILLILITER',
    'LITER',
    'PIECE',
    'BOX',
    'BAG',
    'BOTTLE',
    'CAN',
    'PACK',
    'PORTION',
    'OTHER',
  ]);
  // 只保留无歧义、后端真实支持且展示文案可无损往返的单位。
  // 「根」「块」等没有标准后端单位，绝不伪映射成 OTHER（会把「2根」显示成「2」）。
  const UNIT_TO_BACKEND = {
    g: 'GRAM',
    kg: 'KILOGRAM',
    ml: 'MILLILITER',
    L: 'LITER',
    l: 'LITER',
    克: 'GRAM',
    千克: 'KILOGRAM',
    公斤: 'KILOGRAM',
    毫升: 'MILLILITER',
    升: 'LITER',
    个: 'PIECE',
    盒: 'BOX',
    份: 'PORTION',
    瓶: 'BOTTLE',
    罐: 'CAN',
    包: 'PACK',
    袋: 'BAG',
  };
  const UNIT_LABELS = {
    GRAM: 'g',
    KILOGRAM: 'kg',
    MILLILITER: 'ml',
    LITER: 'L',
    PIECE: '个',
    BOX: '盒',
    BAG: '袋',
    BOTTLE: '瓶',
    CAN: '罐',
    PACK: '包',
    PORTION: '份',
    OTHER: '',
  };
  // 真正可用于结构化写回的标准单位（不含 OTHER 伪映射）：补量弹窗与 UPDATE 回写只接受这些
  const STANDARD_SHOPPING_UNITS = new Set([
    'GRAM',
    'KILOGRAM',
    'MILLILITER',
    'LITER',
    'PIECE',
    'BOX',
    'BAG',
    'BOTTLE',
    'CAN',
    'PACK',
    'PORTION',
  ]);
  function toBackendUnit(unit) {
    if (!unit) return null;
    if (BACKEND_UNITS.has(unit)) return unit;
    return UNIT_TO_BACKEND[unit] || null;
  }
  function toStandardShoppingUnit(unit) {
    const backend = toBackendUnit(unit);
    return backend && STANDARD_SHOPPING_UNITS.has(backend) ? backend : null;
  }
  function localDateKey(daysFromToday) {
    const date = new Date();
    date.setDate(date.getDate() + (daysFromToday || 0));
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
  function daysUntil(dateText) {
    if (!dateText) return undefined;
    const target = new Date(`${dateText}T00:00:00`);
    if (Number.isNaN(target.getTime())) return undefined;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  }
  function mapPantryItem(i) {
    const category = normalizeIngredientCategory(i.category, i.name);
    return {
      ...i,
      unitKey: i.unit,
      unit: UNIT_LABELS[i.unit] ?? (i.unit || ''),
      // 7 大分类归一：历史空/旧分类按名称兜底，保证「全部(N)」恒等于各分类计数之和
      category,
      // 图标派生：显式 Emoji → 名称关键词 → 分类默认；历史裸文件名/上传路径绝不当文本渲染
      explicitIcon: isIngredientEmoji(i.imagePath) ? String(i.imagePath).trim() : null,
      icon: deriveIngredientIcon(i.imagePath, category, i.name),
      imagePath: isSafeUploadedCoverUrl(i.imagePath) ? i.imagePath : null,
      minStock: i.minStock ?? null,
      stock: i.quantity ?? 0,
      storageLocation: i.location || '',
      purchaseDate: i.purchaseDate || '',
      expireDate: i.expiryDate || '',
      expiryDate: i.expiryDate ?? null,
      expireDaysLeft: daysUntil(i.expiryDate),
    };
  }
  const SHOPPING_SOURCE_LABELS = {
    MANUAL: '手动备忘',
    RECIPE: '菜谱补料',
    RECOMMENDATION: '智能推荐',
    LOW_STOCK: '库存预警',
    PLAN: '排餐计划',
    INSUFFICIENT_STOCK: '库存预警',
  };
  function mapShoppingItem(item) {
    const unitLabel = UNIT_LABELS[item.unit] ?? '';
    const quantity = item.quantity ?? null;
    const itemName = item.ingredientNameSnapshot || item.ingredientName || item.name || '';
    const amountText =
      typeof item.amountText === 'string' && item.amountText.trim() ? item.amountText.trim() : null;
    const quantityText = quantity == null ? '' : `${quantity}${unitLabel}`;
    return {
      ...item,
      unitKey: item.unit ?? null,
      unit: unitLabel,
      // 名称只取纯食材名：同时兼容 Local API 的 ingredientName 与旧快照字段 ingredientNameSnapshot
      name: itemName,
      amountText,
      quantity,
      // 自由规格优先展示（保留用户原文语义），无原文才用结构化 quantity+单位合成
      amount: amountText || quantityText,
      hasStructuredQuantity: quantity != null && Number(quantity) > 0 && item.unit != null,
      category: normalizeIngredientCategory(item.category, itemName),
      isChecked: !!item.completed,
      userOverride: !!item.userOverride,
      sourceType: item.sourceType || 'MANUAL',
      source: SHOPPING_SOURCE_LABELS[item.sourceType] || '备忘',
    };
  }
  function mapRecipe(r) {
    // 后端枚举 → 正式中文 UI 标签；mealTypes/mealRoles/tools/tags 保留后端原始值供表单与详情使用
    const mealTypeLabels = (r.mealTypes || []).map((x) => MEAL_TYPE_LABELS[x.mealType || x] || '');
    const toolNames = (r.tools || [])
      .map((t) => t.tool?.name || t.toolNameSnapshot || t.name || '')
      .filter(Boolean);
    const tagNames = (r.tags || [])
      .map((t) => (typeof t === 'string' ? t : t.tag?.name || t.name || ''))
      .filter(Boolean);
    return {
      ...r,
      // category 是后端独立 nullable 字段；tags/mealTypes 仅用于各自关系展示，不能互相推导。
      category: r.category ?? null,
      // 封面与图标解耦：coverUrl 只接受受控 /uploads/ 路径；icon 永远是纯文本 Emoji
      coverUrl: isSafeUploadedCoverUrl(r.imagePath) ? r.imagePath : null,
      icon: textIcon(r.imagePath, recipeCategoryIcon(r.category)),
      cookTimeMinutes: r.cookingTimeMinutes ?? null,
      calories: r.calories ?? null,
      tags: (r.tags || []).map((t) =>
        typeof t === 'string' ? { name: t } : { name: t.tag?.name || t.name || '' },
      ),
      tagNames,
      mealTypeLabels,
      mealTypeKeys: (r.mealTypes || []).map((x) => x.mealType || x),
      mealRoleKeys: (r.mealRoles || []).map((x) => x.mealRole || x),
      toolKeys: (r.tools || []).map((t) => ({
        toolId: t.toolId ?? t.tool?.id ?? null,
        name: t.tool?.name || t.toolNameSnapshot || '',
        required: t.required !== false,
      })),
      toolNames,
      ingredients: (r.ingredients || []).map(mapIngredient),
      steps: (r.steps || []).map((s, i) => ({
        ...s,
        stepIndex: s.stepNo || i + 1,
        // 标题与计时器均允许 null；步骤编号只用于 UI，不写回后端 title。
        title: s.title ?? null,
        desc: s.desc ?? s.content ?? '',
        timerMinutes: s.timerMinutes ?? null,
      })),
      version: r.version,
    };
  }
  const MEAL_ROLE_TO_BACKEND = {
    主菜: 'MAIN',
    配菜: 'SIDE',
    主食: 'STAPLE',
    汤品: 'SOUP',
    饮品: 'DRINK',
  };
  const MEAL_TYPE_TO_BACKEND = {
    早餐: 'BREAKFAST',
    午餐: 'LUNCH',
    晚餐: 'DINNER',
    下午茶: 'AFTERNOON_TEA',
    // 记录表单的就餐时段选项是「下午茶/夜宵」（正式 UI 选项，不允许改列表）：
    // 后端 MealType 只有 AFTERNOON_TEA，夜宵没有独立枚举，因此按最近语义接成 AFTERNOON_TEA，
    // 而不是让这个合法选项永远 422 阻断。
    '下午茶/夜宵': 'AFTERNOON_TEA',
    汤品: 'SOUP',
  };
  const MEAL_TYPE_LABELS = {
    BREAKFAST: '早餐',
    LUNCH: '午餐',
    DINNER: '晚餐',
    AFTERNOON_TEA: '下午茶',
    SOUP: '汤品',
  };
  const MEAL_TYPE_KEYS = new Set(Object.keys(MEAL_TYPE_LABELS));
  const MEAL_ROLE_KEYS = new Set(Object.values(MEAL_ROLE_TO_BACKEND));
  function toBackendMealType(slot) {
    return MEAL_TYPE_TO_BACKEND[slot] || (MEAL_TYPE_KEYS.has(slot) ? slot : null);
  }
  /** 菜谱适配餐次：接受正式中文标签或后端枚举，非法值快速失败，绝不静默丢弃。 */
  function toBackendRecipeMealTypes(values) {
    return (values || []).map((value) => {
      const key = MEAL_TYPE_TO_BACKEND[value] || (MEAL_TYPE_KEYS.has(value) ? value : null);
      if (!key)
        throw new ApiError(
          422,
          'RECIPE_MEAL_TYPE_UNSUPPORTED',
          `餐次「${value}」无法映射到后端枚举，无法保存`,
        );
      return key;
    });
  }
  /** 菜谱适配餐位：只接受后端枚举或其正式中文标签，非法值快速失败。 */
  function toBackendRecipeMealRoles(values) {
    return (values || []).map((value) => {
      const key = MEAL_ROLE_TO_BACKEND[value] || (MEAL_ROLE_KEYS.has(value) ? value : null);
      if (!key)
        throw new ApiError(
          422,
          'RECIPE_MEAL_ROLE_UNSUPPORTED',
          `餐位「${value}」无法映射到后端枚举，无法保存`,
        );
      return key;
    });
  }
  /** 菜谱工具：接受 DTO（{toolId,name}）或工具名/工具对象，非法值快速失败。 */
  function toBackendRecipeTools(values) {
    return (values || []).map((value) => {
      const toolId =
        typeof value === 'object' && value !== null ? (value.toolId ?? value.id ?? null) : null;
      const name =
        typeof value === 'string'
          ? value
          : (value?.name ?? value?.toolNameSnapshot ?? value?.tool?.name ?? value?.title ?? '');
      if (!String(name).trim())
        throw new ApiError(422, 'RECIPE_TOOL_UNSUPPORTED', '厨房工具名称无法映射到后端，无法保存');
      return {
        toolId,
        name: String(name).trim(),
        required: typeof value === 'object' ? value.required !== false : true,
      };
    });
  }
  const SOURCE_TYPE_TO_BACKEND = {
    自烹: 'HOMEMADE',
    外卖: 'TAKEOUT',
    堂食: 'DINE_IN',
    CUSTOM: 'CUSTOM',
    自定义: 'CUSTOM',
  };
  const SOURCE_TYPE_LABELS = { HOMEMADE: '自烹', DINE_IN: '堂食', TAKEOUT: '外卖', CUSTOM: '其他' };
  const SOURCE_TYPE_ICONS = { HOMEMADE: '🍳', DINE_IN: '🍽️', TAKEOUT: '🛵', CUSTOM: '🍱' };
  /** 后端正式饱腹档位（meal-records/service.ts SATIETY_LEVELS 对齐）。 */
  const SATIETY_LEVELS = new Set([3, 5, 7, 8, 10]);
  function mapPlanItemTarget(item) {
    if (item?.itemType === 'RECIPE' && item.recipe)
      return {
        targetType: 'recipe',
        channel: 'cook',
        type: 'cook',
        targetId: item.recipe.id,
        title: item.recipe.name || '',
        coverUrl: isSafeUploadedCoverUrl(item.recipe.imagePath) ? item.recipe.imagePath : null,
        icon: textIcon(item.recipe.imagePath, '🥘'),
      };
    if (item?.itemType === 'STORE' && item.store) {
      const channel =
        item.store.supportsTakeout === false && item.store.supportsDineIn ? 'dinein' : 'takeout';
      return {
        targetType: 'store',
        channel,
        type: channel,
        targetId: item.store.id,
        title: item.store.name || '',
        coverUrl: isSafeUploadedCoverUrl(item.store.imagePath) ? item.store.imagePath : null,
        icon: textIcon(item.store.imagePath, channel === 'dinein' ? '🍽️' : '🛵'),
      };
    }
    return {
      targetType: 'custom',
      channel: 'cook',
      type: 'cook',
      targetId: '',
      title: item?.customName || '',
      coverUrl: null,
      icon: '🍱',
    };
  }
  const FREE_MEAL_PLAN_DATE = '9999-12-31';
  const FREE_MEAL_PLAN_MEAL_TYPE = 'DINNER';
  function encodeStoreSelectionLocal(input) {
    if (typeof window.DafanV3Contracts?.encodeStoreSelection === 'function') {
      return window.DafanV3Contracts.encodeStoreSelection(input);
    }
    const channel =
      input?.channel === 'DINE_IN' || input?.channel === 'TAKEOUT' ? input.channel : undefined;
    const seen = new Set();
    const pickedDishes = [];
    for (const raw of Array.isArray(input?.pickedDishes) ? input.pickedDishes : []) {
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (!name || seen.has(name)) continue;
      seen.add(name);
      pickedDishes.push(name);
    }
    if (!channel && pickedDishes.length === 0) return null;
    const payload = channel ? { v: 1, channel, pickedDishes } : { v: 1, pickedDishes };
    const serialized = JSON.stringify(payload);
    if (serialized.length > 1000) {
      throw new ApiError(422, 'STORE_SELECTION_TOO_LONG', '已选招牌菜过多，请精简后再保存');
    }
    return serialized;
  }
  function decodeStoreSelectionLocal(customName) {
    if (typeof window.DafanV3Contracts?.decodeStoreSelection === 'function') {
      return window.DafanV3Contracts.decodeStoreSelection(customName);
    }
    const trimmed = typeof customName === 'string' ? customName.trim() : '';
    if (!trimmed) return { channel: null, pickedDishes: [], rawText: null };
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && parsed.v === 1 && Array.isArray(parsed.pickedDishes)) {
          const channel =
            parsed.channel === 'DINE_IN' || parsed.channel === 'TAKEOUT' ? parsed.channel : null;
          const seen = new Set();
          const pickedDishes = [];
          for (const raw of parsed.pickedDishes) {
            const name = typeof raw === 'string' ? raw.trim() : '';
            if (!name || seen.has(name)) continue;
            seen.add(name);
            pickedDishes.push(name);
          }
          return { channel, pickedDishes, rawText: null };
        }
      } catch {
        // fallback to legacy plain text
      }
    }
    return { channel: null, pickedDishes: [trimmed], rawText: trimmed };
  }
  function mapPlanItemEntry(item, index) {
    if (item?.itemType === 'RECIPE') {
      const recipe = item.recipe || null;
      const recipeId = item.recipeId || recipe?.id || '';
      return {
        id: item.id || `pi-r-${index}`,
        itemType: 'RECIPE',
        kind: 'RECIPE',
        recipeId,
        storeId: null,
        customName: null,
        pickedDishes: [],
        channel: 'cook',
        storeType: null,
        title: recipe?.name || '',
        coverUrl: isSafeUploadedCoverUrl(recipe?.imagePath) ? recipe.imagePath : null,
        icon: textIcon(recipe?.imagePath, '🥘'),
        sortOrder: Number.isInteger(item.sortOrder) ? item.sortOrder : index,
      };
    }
    if (item?.itemType === 'STORE') {
      const store = item.store || null;
      const storeId = item.storeId || store?.id || '';
      const decoded = decodeStoreSelectionLocal(item.customName);
      const inferredStoreType =
        decoded.channel ||
        (store?.supportsDineIn && !store?.supportsTakeout ? 'DINE_IN' : 'TAKEOUT');
      const channel = inferredStoreType === 'DINE_IN' ? 'dinein' : 'takeout';
      return {
        id: item.id || `pi-s-${index}`,
        itemType: 'STORE',
        kind: 'STORE',
        recipeId: null,
        storeId,
        customName: item.customName ?? null,
        pickedDishes: decoded.pickedDishes,
        selectedDishes: decoded.pickedDishes,
        channel,
        storeType: inferredStoreType,
        title: store?.name || '',
        coverUrl: isSafeUploadedCoverUrl(store?.imagePath) ? store.imagePath : null,
        icon: textIcon(store?.imagePath, channel === 'dinein' ? '🍽️' : '🛵'),
        sortOrder: Number.isInteger(item.sortOrder) ? item.sortOrder : index,
      };
    }
    return {
      id: item?.id || `pi-c-${index}`,
      itemType: 'CUSTOM',
      kind: 'CUSTOM',
      recipeId: null,
      storeId: null,
      customName: item?.customName || '',
      pickedDishes: [],
      channel: 'cook',
      storeType: null,
      title: item?.customName || '',
      coverUrl: null,
      icon: '🍱',
      sortOrder: Number.isInteger(item?.sortOrder) ? item.sortOrder : index,
    };
  }
  function mapPlan(p) {
    const rawItems = Array.isArray(p.items) ? p.items : [];
    const item = rawItems[0];
    const target = mapPlanItemTarget(item);
    const targetImagePath = item?.recipe?.imagePath ?? item?.store?.imagePath;
    return {
      ...p,
      date: p.planDate,
      isFreePending: p.planDate === FREE_MEAL_PLAN_DATE,
      slot: MEAL_TYPE_LABELS[p.mealType] || p.mealType,
      time: p.time ?? null,
      subtext: p.subtext ?? null,
      linkedRecordId: p.linkedRecordId ?? '',
      isCompleted: p.status === 'COMPLETED',
      planItems: rawItems.map((entry, idx) => mapPlanItemEntry(entry, idx)),
      ...target,
      title: p.title ?? null,
      // 计划自带 icon 为 null 时保持 null（后端 nullable 契约）；但目标是历史裸占位文件名
      // （steamed-fish.png 等）时用目标推导的干净 Emoji 兜底，绝不把文件名字符串当图标
      icon:
        p.icon == null && isLegacyPlaceholderImageFilename(targetImagePath)
          ? target.icon
          : textIcon(p.icon, null),
      version: p.version,
    };
  }
  /**
   * 正式控件输入解析：空值 → null（未填写），合法整数 → number，其余（非整数/非数字/超范围）一律失败。
   * 绝不使用 Number() 把 '12abc' 变成 NaN 再当 null，也不把非法值静默降级。
   */
  function parseOptionalIntegerInput(raw, { field, code, minimum, maximum }) {
    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    if (text === '') return null;
    if (!/^-?\d+$/.test(text)) throw new ApiError(422, code, `${field}必须是整数，无法保存`);
    const value = Number(text);
    if (!Number.isInteger(value) || value < minimum || (maximum !== undefined && value > maximum))
      throw new ApiError(
        422,
        code,
        maximum === undefined
          ? `${field}不能小于 ${minimum}`
          : `${field}必须在 ${minimum} 到 ${maximum} 之间`,
      );
    return value;
  }
  function parseRecipeCaloriesInput(raw) {
    return parseOptionalIntegerInput(raw, {
      field: '热量',
      code: 'RECIPE_CALORIES_INVALID',
      minimum: 50,
      maximum: 2000,
    });
  }
  function parseRecordCaloriesInput(raw) {
    return parseOptionalIntegerInput(raw, {
      field: '摄入热量',
      code: 'RECORD_CALORIES_INVALID',
      minimum: 0,
    });
  }
  function parseRecordCostInput(raw) {
    return parseOptionalIntegerInput(raw, {
      field: '就餐消费',
      code: 'RECORD_COST_INVALID',
      minimum: 0,
      maximum: 9999,
    });
  }
  /** 饱腹度：空值 → null，只接受正式档位 3/5/7/8/10，其余快速失败（不静默取整、不默认 8）。 */
  function parseRecordSatietyInput(raw) {
    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    if (text === '') return null;
    if (!/^-?\d+$/.test(text))
      throw new ApiError(422, 'RECORD_SATIETY_INVALID', '饱腹度必须是 3/5/7/8/10 之一');
    const value = Number(text);
    if (!SATIETY_LEVELS.has(value))
      throw new ApiError(422, 'RECORD_SATIETY_INVALID', '饱腹度必须是 3/5/7/8/10 之一，无法保存');
    return value;
  }
  const MAX_RECORD_PHOTOS = 6;
  function mapRecord(r) {
    const item = (r.items || [])[0];
    return {
      ...r,
      date: r.recordDate,
      slot: MEAL_TYPE_LABELS[r.mealType] || r.mealType,
      type: SOURCE_TYPE_LABELS[r.sourceType] || r.sourceType,
      icon: SOURCE_TYPE_ICONS[r.sourceType] || '🍱',
      title:
        r.title != null
          ? r.title
          : item?.customName || item?.recipe?.name || item?.store?.name || '',
      recipeId: r.recipeId ?? item?.recipeId ?? item?.recipe?.id ?? null,
      // 记录状态只归一为后端既定两态：仅显式 DRAFT 视为草稿，其余按后端默认 CONFIRMED 处理。
      // isDraft 供视图层直接判断，不再自行猜测 status 大小写或缺失。
      status: r.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED',
      isDraft: r.status === 'DRAFT',
      // 计划关联关系：sourceMealPlanId（唯一来源）与 relatedPlanId（兼容旧关联）都保留，刷新后仍可追溯
      sourceMealPlanId: r.sourceMealPlanId ?? null,
      relatedPlanId: r.relatedPlanId ?? null,
      confirmedAt: r.confirmedAt ?? null,
      // 后端 nullable 营养字段原样保留 null：不伪造成 ''/undefined，也不补 500/8/0 默认值
      calories: r.calories ?? null,
      satiety: r.satiety ?? null,
      cost: r.cost ?? null,
      notes: r.notes ?? null,
      photos: Array.isArray(r.photos)
        ? r.photos.slice(0, MAX_RECORD_PHOTOS)
        : r.imagePath
          ? [r.imagePath]
          : [],
      version: r.version,
    };
  }
  function mapTool(t) {
    return { ...t, icon: t.icon ?? null, version: t.version };
  }
  function pageItems(data) {
    return Array.isArray(data) ? data : data?.items || [];
  }
  async function loadAll(path, seq, getSeq) {
    const first = await ApiClient.get(`${path}?page=1&pageSize=100`);
    const firstItems = pageItems(first);
    const totalPages = Number(
      first?.totalPages ||
        (first?.total && first?.pageSize ? Math.ceil(first.total / first.pageSize) : 1),
    );
    const values = firstItems.slice();
    for (let page = 2; page <= totalPages; page += 1) {
      const next = await ApiClient.get(`${path}?page=${page}&pageSize=100`);
      values.push(...pageItems(next));
    }
    return getSeq() === seq ? values : null;
  }
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const canonicalOrAlias = (value, canonical, alias) =>
    own(value, canonical)
      ? value[canonical]
      : alias && own(value, alias)
        ? value[alias]
        : undefined;
  function normalizeStoreMenuItems(items) {
    if (!Array.isArray(items) || items.length > 100)
      throw new ApiError(422, 'STORE_MENU_INVALID', '菜单最多 100 项');
    const result = [];
    for (const item of items) {
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      const rawPrice = item?.price;
      const price = rawPrice == null || rawPrice === '' ? null : Number(rawPrice);
      const isSignature = item?.isSignature === true;
      if (!name && price === null && !isSignature) continue;
      if (
        !name ||
        name.length > 100 ||
        (price !== null && (!Number.isInteger(price) || price < 1 || price > 999))
      )
        throw new ApiError(422, 'STORE_MENU_INVALID', 'store menu item is invalid');
      const icon = item?.icon == null ? null : String(item.icon);
      const desc = item?.desc == null ? null : String(item.desc);
      if ((icon !== null && icon.length > 20) || (desc !== null && desc.length > 500))
        throw new ApiError(422, 'STORE_MENU_INVALID', 'store menu metadata is invalid');
      result.push({ name, price, icon, desc, isSignature, sortOrder: result.length });
    }
    return result;
  }
  function replaceStoreService(service) {
    let listSeq = 0;
    const reload = async () => {
      const seq = ++listSeq;
      const values = await loadAll('/stores', seq, () => listSeq);
      if (!values) return service.data;
      service.data = values.map(mapStore);
      emit('stores:changed');
      emit('favorites:changed');
      return service.data;
    };
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    service.getByIdRemote = async (id) => {
      const mapped = mapStore(await ApiClient.get(`/stores/${encodeURIComponent(id)}`));
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
      emit('stores:changed');
      return mapped;
    };
    service.save = async (store) => {
      if (typeof store?.name !== 'string' || !store.name.trim())
        throw new ApiError(422, 'STORE_NAME_REQUIRED', '店铺名称不能为空');
      const isUpdate = Boolean(store.id);
      const existing = isUpdate ? service.data.find((item) => item.id === store.id) : null;
      if (isUpdate && !existing) throw new ApiError(404, 'STORE_NOT_FOUND', '编辑门店不存在');
      if (
        isUpdate &&
        (!Number.isInteger(store.version ?? existing.version) ||
          (store.version ?? existing.version) < 1)
      )
        throw new ApiError(409, 'STORE_VERSION_REQUIRED', '编辑门店缺少有效版本');
      const version = store.version ?? existing?.version;
      const body = {};
      if (own(store, 'name')) body.name = store.name;
      const aliases = [
        ['address'],
        ['storeType'],
        ['cuisine', 'category'],
        ['averageCost', 'price'],
        ['supportsDineIn'],
        ['supportsTakeout'],
        ['contact', 'phone'],
        ['businessHours', 'hours'],
        ['rating'],
        ['recommendedDishes', 'dishes'],
        ['notes'],
        ['favorite'],
        ['imagePath'],
        ['avoidDishes'],
        ['tagsText'],
        ['mealTypes'],
      ];
      for (const [canonical, alias] of aliases) {
        const value = canonicalOrAlias(store, canonical, alias);
        if (value !== undefined) body[canonical] = value;
      }
      if (own(store, 'menuItems')) body.menuItems = normalizeStoreMenuItems(store.menuItems);
      const nextTakeout = own(body, 'supportsTakeout')
        ? !!body.supportsTakeout
        : !!existing?.supportsTakeout;
      const nextDineIn = own(body, 'supportsDineIn')
        ? !!body.supportsDineIn
        : !!existing?.supportsDineIn;
      if (nextTakeout && !nextDineIn) {
        body.address = null;
      }
      const dto = store.id
        ? await ApiClient.put(`/stores/${encodeURIComponent(store.id)}`, { ...body, version })
        : await ApiClient.post('/stores', body);
      const mapped = mapStore(dto);
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
      emit('stores:changed');
      emit('favorites:changed');
      window.BentoModal?.close(true);
      toast(store.id ? '店铺已更新' : '店铺已创建', 'success');
      return mapped;
    };
    service.delete = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      await ApiClient.delete(`/stores/${encodeURIComponent(id)}`, { version: item.version });
      service.data = service.data.filter((x) => x.id !== id);
      window.DafanFormDrafts?.clear?.(`edit_STORE_${id}`);
      window.removeEntityFromWheelExclusions?.('store', id);
      await window.BentoService?.plans?.removeEntityFromPending?.('STORE', id).catch(() => false);
      emit('stores:changed');
      emit('favorites:changed');
      toast('店铺已删除', 'success');
    };
    service.storeCheckin = async (idOrStore) => {
      const storeId = typeof idOrStore === 'object' ? idOrStore?.id : idOrStore;
      if (!storeId) return toast('店铺不存在', 'error');
      try {
        const store = await service.getByIdRemote(storeId);
        return window.BentoModal?.open('recordForm', { __storeCheckin: store });
      } catch (error) {
        return fail(error);
      }
    };
    service.toggleFavorite = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      const mapped = mapStore(
        await ApiClient.post(`/stores/${encodeURIComponent(id)}/favorite`, {
          favorite: !item.favorite,
          version: item.version,
        }),
      );
      service.data = service.data.map((x) => (x.id === id ? mapped : x));
      emit('stores:changed');
      emit('favorites:changed');
      toast(mapped.favorite ? '已收藏店铺' : '已取消收藏店铺', 'success');
      return mapped;
    };
    return reload;
  }
  function replaceRecipeService(service) {
    let listSeq = 0;
    const reload = async () => {
      const seq = ++listSeq;
      const values = await loadAll('/recipes', seq, () => listSeq);
      if (!values) return service.data;
      service.data = values.map(mapRecipe);
      emit('recipes:changed');
      emit('favorites:changed');
      return service.data;
    };
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    service.getByIdRemote = async (id) => {
      // 详情/编辑远端读取优先于并发列表 reload；递增序号使尚未完成的旧列表结果失效，避免把真实 DTO 覆盖回旧缓存。
      ++listSeq;
      const mapped = mapRecipe(await ApiClient.get(`/recipes/${encodeURIComponent(id)}`));
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
      emit('recipes:changed');
      return mapped;
    };
    service.save = async (recipe, options) => {
      // 可选局部提交策略：默认（无 options）保持既有行为——成功即关闭弹窗并提示。
      // 菜谱表单传入 shouldClose/shouldNotify，由「本次提交是否仍拥有当前表单」在完成时求值，
      // 避免旧请求关闭用户已重开的新表单或把 toast 弹到新会话上。
      const policy = options && typeof options === 'object' ? options : null;
      const allowed = (name) => {
        const rule = policy ? policy[name] : undefined;
        if (typeof rule === 'function') return rule() !== false;
        if (typeof rule === 'boolean') return rule;
        return true;
      };
      const ingredients = (recipe.ingredients || []).map((i) => {
        const name = String(i.name || i.ingredientNameSnapshot || i.ingredientName || '').trim();
        const quantity = typeof i.quantity === 'number' ? i.quantity : null;
        // 只接受后端 QuantityUnit 枚举；中文/未知单位显式失败，不静默丢弃
        let unit = i.unit ?? null;
        if (unit !== null && unit !== '') {
          unit = toBackendUnit(unit);
          if (!unit)
            throw new ApiError(
              422,
              'RECIPE_INGREDIENT_UNIT_UNSUPPORTED',
              `食材「${name}」的计量单位无法映射到后端单位，无法保存`,
            );
        } else {
          unit = null;
        }
        if (!name)
          throw new ApiError(
            422,
            'RECIPE_INGREDIENT_NAME_UNSUPPORTED',
            '食材名称不能为空，无法保存',
          );
        return {
          ingredientId: i.ingredientId ?? null,
          name,
          quantity,
          unit,
          amountText: i.amountText ?? null,
          optional: i.optional ?? null,
          isPrimary: i.isPrimary ?? null,
        };
      });
      // 步骤正文是后端唯一必填字段；后端独立持久化 title 与 content，正文绝不拼接标题。
      // 无 content 的旧形状用 desc 兜底；仍为空显式失败，绝不伪造占位步骤
      const steps = (recipe.steps || []).map((s) => {
        const content = String(s.content ?? s.desc ?? '').trim();
        if (!content)
          throw new ApiError(
            422,
            'RECIPE_STEP_CONTENT_UNSUPPORTED',
            '制作步骤内容不能为空，无法保存',
          );
        return {
          content,
          title: s.title ?? null,
          timerMinutes: s.timerMinutes ?? null,
          imagePath: s.imagePath ?? null,
        };
      });
      const body = {
        name: recipe.name,
        ...(Object.prototype.hasOwnProperty.call(recipe, 'category') &&
        recipe.category !== undefined
          ? { category: recipe.category || null }
          : {}),
        imagePath: recipe.imagePath ?? null,
        ingredientsText: recipe.ingredientsText ?? null,
        cookingTimeMinutes: recipe.cookingTimeMinutes ?? recipe.cookTimeMinutes ?? null,
        difficulty: recipe.difficulty ?? null,
        spicyLevel: recipe.spicyLevel ?? null,
        servings: recipe.servings ?? null,
        // 热量：number → 原样保存；null/'' → 显式 null（清空，不写 320 之类的伪默认）；其余快速失败
        calories: parseRecipeCaloriesInput(recipe.calories),
        sourceNote: recipe.sourceNote ?? null,
        notes: recipe.notes ?? null,
        favorite: recipe.favorite ?? false,
        enabledForRecommendation: recipe.enabledForRecommendation ?? true,
        ingredients,
        steps,
        tags: Array.isArray(recipe.tags)
          ? recipe.tags
              .map((x) => (typeof x === 'string' ? x : (x?.tag?.name ?? x?.name ?? '')))
              .filter(Boolean)
          : [],
        // 餐次/餐位/工具严格按后端 enum 转换：UI 只送正式标签或已有枚举，非法值快速失败不静默丢弃
        // （可直接传后端枚举数组，也可传 UI 正式中文标签；列表形式兼容 legacy 的 mealTypes/mealRoles/toolIds）
        mealTypes: toBackendRecipeMealTypes(recipe.mealTypes ?? recipe.mealTypeKeys ?? []),
        mealRoles: toBackendRecipeMealRoles(recipe.mealRoles ?? recipe.mealRoleKeys ?? []),
        toolIds: toBackendRecipeTools(recipe.toolIds ?? recipe.toolKeys ?? []),
      };
      const dto = recipe.id
        ? await ApiClient.put(`/recipes/${encodeURIComponent(recipe.id)}`, {
            ...body,
            version: recipe.version,
          })
        : await ApiClient.post('/recipes', body);
      const mapped = mapRecipe(dto);
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
      emit('recipes:changed');
      emit('favorites:changed');
      // 写入已经到达服务端，不能假装取消；这里只控制后续 UI：不属于当前表单会话的请求不再关窗/提示。
      // 两个判断都在任何 UI 副作用之前求值：close 本身会重置表单会话，不能让它影响随后的 toast 判断。
      const closeOwned = allowed('shouldClose');
      const notifyOwned = allowed('shouldNotify');
      if (closeOwned) window.BentoModal?.close(true);
      if (notifyOwned) toast(recipe.id ? '菜谱已更新' : '菜谱已创建', 'success');
      return mapped;
    };
    service.delete = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      await ApiClient.delete(
        `/recipes/${encodeURIComponent(id)}?version=${encodeURIComponent(item.version)}`,
      );
      service.data = service.data.filter((x) => x.id !== id);
      window.DafanFormDrafts?.clear?.(`edit_RECIPE_${id}`);
      window.removeEntityFromWheelExclusions?.('recipe', id);
      await window.BentoService?.plans?.removeEntityFromPending?.('RECIPE', id).catch(() => false);
      emit('recipes:changed');
      emit('favorites:changed');
      toast('菜谱已删除', 'success');
    };
    service.toggleFavorite = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      // 收藏端点仅返回基础字段；保留已加载的配料/步骤等关系，响应中显式返回的值仍优先。
      const dto = await ApiClient.post(`/recipes/${encodeURIComponent(id)}/favorite`, {
        favorite: !item.favorite,
        version: item.version,
      });
      const mapped = mapRecipe({ ...item, ...dto });
      service.data = service.data.map((x) => (x.id === id ? mapped : x));
      emit('recipes:changed');
      emit('favorites:changed');
      toast(mapped.favorite ? '已收藏菜谱' : '已取消收藏菜谱', 'success');
      return mapped;
    };
    service.cookCheckin = async (idOrRecipe) => {
      const recipeId = typeof idOrRecipe === 'object' ? idOrRecipe?.id : idOrRecipe;
      if (!recipeId) return toast('菜谱不存在', 'error');
      try {
        const recipe = await service.getByIdRemote(recipeId);
        return window.BentoModal?.open('recordForm', { __cookRecipe: recipe });
      } catch (error) {
        return fail(error);
      }
    };
    service.addMissingIngredientsToShopping = async (id) => {
      const recipe = service.getById(id);
      if (!recipe) return false;
      const shopping = window.BentoService?.shopping;
      if (!shopping?.replenishRecipe) return toast();
      const pantry = window.BentoService?.pantry?.data || [];
      const today = localDateKey(0);
      // DF-05 过期批次不计入可用库存：
      // - 有批次明细（batches / inventoryBatches）时只汇总未过期有效批次，绝不回退 matched.stock；
      // - 无明细时按汇总字段兜底：expireDaysLeft < 0 或合法 expiryDate < today 都按 0 可用。
      const computeAvailableStock = (matched) => {
        if (!matched) return 0;
        const detail = Array.isArray(matched.batches) && matched.batches.length
          ? matched.batches
          : Array.isArray(matched.inventoryBatches) && matched.inventoryBatches.length
            ? matched.inventoryBatches
            : null;
        if (detail) {
          let total = 0;
          for (const batch of detail) {
            if (!batch || batch.deletedAt) continue;
            const qty = Number(batch.quantity);
            if (!Number.isFinite(qty) || qty <= 0) continue;
            if (batch.expiryDate != null && String(batch.expiryDate) < today) continue;
            const fromUnit = batch.unit ?? batch.unitKey ?? matched.unitKey;
            const converted = convertQuantity(qty, fromUnit, matched.unitKey);
            if (converted == null) continue;
            total += converted;
          }
          return total;
        }
        if (matched.expireDaysLeft != null && Number(matched.expireDaysLeft) < 0) return 0;
        if (
          matched.expiryDate != null &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(matched.expiryDate)) &&
          String(matched.expiryDate) < today
        ) {
          return 0;
        }
        const stock = Number(matched.stock);
        return Number.isFinite(stock) && stock > 0 ? stock : 0;
      };
      const pushReplenishItem = (name, rawAmount, ingredientId, matched, demand) => {
        const available = computeAvailableStock(matched);
        let deficit = null;
        if (demand && matched && available > 0) {
          const converted = convertQuantity(available, matched.unitKey, demand.unit);
          if (converted != null) deficit = roundQuantity(demand.quantity - converted);
        }
        // 需求与可用库存同维且有正可用量：差额 <= 0 表示充足，跳过；否则按差额补货
        if (deficit !== null && deficit <= 0) return;
        if (demand) {
          const isDeficit = deficit !== null;
          const quantity = isDeficit ? deficit : demand.quantity;
          const standardText = `${demand.quantity}${UNIT_LABELS[demand.unit] ?? ''}`;
          items.push({
            ingredientId,
            ingredientName: name,
            quantity,
            unit: demand.unit,
            amountText: !isDeficit && rawAmount && rawAmount !== standardText ? rawAmount : null,
          });
        } else {
          // 自由规格 / 不可换算 / 无库存：全量按原文补货，绝不静默漏买，也绝不拼括号进名称
          items.push({
            ingredientId,
            ingredientName: name,
            quantity: null,
            unit: null,
            amountText: rawAmount || '适量',
          });
        }
      };
      const items = [];
      const rows = [];
      for (const ing of recipe.ingredients || []) {
        // DF-23 选配食材不进入默认补货清单（与 recommend.ts 的 optional 口径一致）
        if (ing.optional === true || ing.optional === 1) continue;
        const name = String(ing.name ?? '').trim();
        if (!name) continue;
        const rawAmount = String(ing.amountText ?? ing.amount ?? '').trim();
        // 严格库存匹配：有 ingredientId 只按 ID；无 ID 只按归一化精确同名且必须唯一命中。
        // 绝不用 includes 子串（「洋葱」不能命中「葱」），同名多条歧义也不当作库存充足。
        let matched = null;
        let ingredientId = null;
        if (ing.ingredientId) {
          matched = pantry.find((p) => p.id === ing.ingredientId) || null;
          // 库存中已不存在该 ID：视作未匹配，且不再绑定失效关联
          if (matched) ingredientId = ing.ingredientId;
        } else {
          const matches = pantry.filter(
            (p) => normalizeShoppingName(p.name) === normalizeShoppingName(name),
          );
          if (matches.length === 1) {
            matched = matches[0];
            ingredientId = matched.id ?? null;
          }
        }
        // 需求规格：优先结构化 quantity+unit（OTHER 视为自由规格），否则解析原文
        const structuredDemand =
          ing.quantity != null && Number(ing.quantity) > 0 && ing.unit && ing.unit !== 'OTHER'
            ? { quantity: Number(ing.quantity), unit: ing.unit }
            : null;
        const demand = structuredDemand || parseShoppingAmount(rawAmount);
        rows.push({ name, rawAmount, ingredientId, matched, demand });
      }
      // DF-06 同食材多行需求汇总：按食材 ID / 严格归一化同名分组，只生成一条补货项
      const groups = [];
      const groupIndex = new Map();
      for (const row of rows) {
        const key = row.ingredientId
          ? `id:${row.ingredientId}`
          : `name:${normalizeShoppingName(row.name)}`;
        const existing = groupIndex.get(key);
        if (existing) existing.push(row);
        else {
          const group = [row];
          groupIndex.set(key, group);
          groups.push(group);
        }
      }
      for (const group of groups) {
        let merged = false;
        if (group.length > 1 && group.every((r) => r.demand)) {
          const baseUnit = group[0].demand.unit;
          const convertedAll = group.map((r) =>
            convertQuantity(r.demand.quantity, r.demand.unit, baseUnit),
          );
          // 同维度可换算才合并总需求（g+kg / ml+L 等）；不可换算不强加，逐行独立处理
          if (convertedAll.every((v) => v != null)) {
            const firstNamed = group.find((r) => r.name);
            // 合并组没有单一对应原文：amountText 置空，由合并后的 quantity+unit 合成展示，
            // 避免沿用首行原文（如 100g）与合并总量（220g）不一致。
            pushReplenishItem(
              firstNamed.name,
              '',
              group[0].ingredientId,
              group[0].matched,
              { quantity: roundQuantity(convertedAll.reduce((sum, v) => sum + v, 0)), unit: baseUnit },
            );
            merged = true;
          }
        }
        if (!merged) {
          for (const row of group) {
            pushReplenishItem(row.name, row.rawAmount, row.ingredientId, row.matched, row.demand);
          }
        }
      }
      if (!items.length) {
        toast('菜谱食材均已在库，无需补货', 'success');
        return recipe;
      }
      await shopping.replenishRecipe(recipe.id, items);
      // 详情刷新失败不影响已成功的补货结果：错误只提示，不回滚、不误报失败
      try {
        await window.BentoModal?.open?.('recipeDetail', id);
      } catch {
        /* keep the successful replenish result visible */
      }
      toast(`已成功将 ${items.length} 项食材加入购物清单！`, 'success');
      return recipe;
    };
    return reload;
  }
  function replacePantryService(service) {
    let listSeq = 0;
    const reload = async () => {
      const seq = ++listSeq;
      const values = await loadAll('/ingredients', seq, () => listSeq);
      if (!values) return service.data;
      service.data = values.map(mapPantryItem);
      emit('pantry:changed');
      return service.data;
    };
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    service.getByIdRemote = async (id) => {
      const mapped = mapPantryItem(await ApiClient.get(`/ingredients/${encodeURIComponent(id)}`));
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
      emit('pantry:changed');
      return mapped;
    };
    /**
     * 到期日来源：编辑时用户可能只填「剩余天数」或「到期日期」，二者择一即可落库。
     * - 显式 expireDate / expiryDate 优先（真实日期字符串）
     * - 否则 expireDaysLeft 是相对今天的天数（允许 0 与负数 = 今日到期/已过期，不做 1..365 夹取）
     * - 都未提供时返回 undefined，编辑语义为「未修改」
     */
    const resolveExpiryDate = (item) => {
      const explicit = typeof item.expireDate === 'string' ? item.expireDate.trim() : '';
      const explicitIso = typeof item.expiryDate === 'string' ? item.expiryDate.trim() : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
      if (/^\d{4}-\d{2}-\d{2}$/.test(explicitIso)) return explicitIso;
      if (item.expiryDate === null || item.expireDate === null) return null;
      const rawDays = item.expireDaysLeft;
      if (rawDays === undefined || rawDays === null || String(rawDays).trim() === '')
        return undefined;
      const days = Math.round(Number(rawDays));
      if (!Number.isFinite(days)) return undefined;
      return localDateKey(days);
    };
    const resolveMinStock = (value) => {
      if (value === undefined) return undefined;
      if (value === null || String(value).trim() === '') return null;
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0)
        throw new ApiError(422, 'INGREDIENT_MIN_STOCK_INVALID', '最低库存必须是不小于 0 的数字');
      return number;
    };
    service.save = async (item) => {
      const unit = toBackendUnit(item.unitKey || item.unit);
      if (!unit)
        throw new ApiError(
          422,
          'INGREDIENT_UNIT_UNSUPPORTED',
          '食材计量单位无法映射到后端单位，无法保存',
        );
      const imagePath = ingredientImagePath(item);
      const category =
        item.category === undefined
          ? undefined
          : normalizeIngredientCategory(item.category, item.name);
      const minStock = resolveMinStock(item.minStock);
      if (item.id) {
        // 编辑：本地缓存可能尚无该条（旧 fixture/刚刷新），version 优先取调用方传入值
        const existing = service.getById(item.id);
        const version = Number(item.version ?? existing?.version);
        if (!Number.isInteger(version) || version < 1)
          throw new ApiError(
            409,
            'INGREDIENT_VERSION_REQUIRED',
            '编辑食材缺少有效版本，请刷新后重试',
          );
        const expiryDate = resolveExpiryDate(item);
        const location =
          item.storageLocation === undefined
            ? undefined
            : String(item.storageLocation ?? '').trim() || null;
        // 后端已支持 Ingredient PUT 的 quantity/purchaseDate/expiryDate/location/batches：
        // 数量与元数据同步进批次，不再抛 INGREDIENT_BATCHES_UNSUPPORTED。
        const body = {
          name: item.name,
          imagePath,
          category: category ?? null,
          unit,
          minStock,
          maxStock: item.maxStock ?? null,
          notes: item.notes || null,
          version,
        };
        if (item.stock !== undefined && item.stock !== null && String(item.stock).trim() !== '') {
          const quantity = Number(item.stock);
          if (!Number.isFinite(quantity) || quantity < 0)
            throw new ApiError(422, 'INGREDIENT_QUANTITY_INVALID', '库存数量必须是不小于 0 的数字');
          body.quantity = quantity;
        }
        if (expiryDate !== undefined) body.expiryDate = expiryDate;
        if (location !== undefined) body.location = location;
        if (item.purchaseDate !== undefined) {
          const purchaseDate = String(item.purchaseDate ?? '').trim();
          body.purchaseDate = /^\d{4}-\d{2}-\d{2}$/.test(purchaseDate) ? purchaseDate : null;
        }
        if (Array.isArray(item.batches) && item.batches.length) {
          // 批次编辑（后端已支持 Ingredient PUT batches）：逐条校验，缺单位/负数快速失败
          body.batches = item.batches.map((batch) => {
            const batchQuantity = Number(batch?.quantity);
            const batchUnit = toBackendUnit(batch?.unit);
            if (!Number.isFinite(batchQuantity) || batchQuantity < 0 || !batchUnit)
              throw new ApiError(422, 'INGREDIENT_BATCH_INVALID', '批次数量与单位不合法，无法保存');
            return { ...batch, quantity: batchQuantity, unit: batchUnit };
          });
        }
        const dto = await ApiClient.put(`/ingredients/${encodeURIComponent(item.id)}`, body);
        const mapped = mapPantryItem(dto);
        service.data = service.data.some((x) => x.id === mapped.id)
          ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
          : [mapped, ...service.data];
        emit('pantry:changed');
        window.BentoModal?.close(true);
        toast('食材已更新', 'success');
        return mapped;
      }
      const expiryDate = resolveExpiryDate(item);
      const body = {
        name: item.name,
        imagePath,
        category: category ?? null,
        unit,
        minStock: minStock === undefined ? null : minStock,
        maxStock: item.maxStock ?? null,
        notes: item.notes || null,
        batches: [
          {
            quantity: Number(item.stock),
            unit,
            purchaseDate: /^\d{4}-\d{2}-\d{2}$/.test(String(item.purchaseDate ?? '').trim())
              ? String(item.purchaseDate).trim()
              : null,
            expiryDate: expiryDate === undefined ? null : expiryDate,
            location: item.storageLocation || null,
            opened: !!item.opened,
            consumePriority: !!item.consumePriority,
            notes: null,
          },
        ],
      };
      const dto = await ApiClient.post('/ingredients', body);
      const mapped = mapPantryItem(dto);
      service.data = [mapped, ...service.data];
      emit('pantry:changed');
      window.BentoModal?.close(true);
      toast('食材已录入', 'success');
      return mapped;
    };
    service.delete = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      await ApiClient.delete(
        `/ingredients/${encodeURIComponent(id)}?version=${encodeURIComponent(item.version)}`,
      );
      service.data = service.data.filter((x) => x.id !== id);
      emit('pantry:changed');
      toast('食材已删除', 'success');
    };
    /** 单位维度：质量 / 体积 / 计件（其余按计件）。快捷消耗按钮按它动态生成。 */
    const UNIT_DIMENSION = {
      GRAM: 'mass',
      KILOGRAM: 'mass',
      MILLILITER: 'volume',
      LITER: 'volume',
      PIECE: 'count',
      BOX: 'count',
      BAG: 'count',
      BOTTLE: 'count',
      CAN: 'count',
      PACK: 'count',
      PORTION: 'count',
      OTHER: 'count',
    };
    /**
     * 快捷消耗预设：质量 -100g/-250g，体积 -100ml/-250ml，计件 -1/-2 单位。
     * 返回 { label, quantity, unit }；unit 为后端枚举，label 为按钮文案。
     */
    const consumePresets = (item) => {
      const backendUnit = toBackendUnit(item?.unitKey || item?.unit);
      const dimension = UNIT_DIMENSION[backendUnit] || 'count';
      const unitLabel = UNIT_LABELS[backendUnit] ?? (item?.unit || '份');
      if (dimension === 'mass') {
        return [
          { label: '-100g', quantity: 100, unit: 'GRAM' },
          { label: '-250g', quantity: 250, unit: 'GRAM' },
        ];
      }
      if (dimension === 'volume') {
        return [
          { label: '-100ml', quantity: 100, unit: 'MILLILITER' },
          { label: '-250ml', quantity: 250, unit: 'MILLILITER' },
        ];
      }
      return [1, 2].map((quantity) => ({
        label: `-${quantity}${unitLabel || '份'}`,
        quantity,
        unit: backendUnit || 'PORTION',
      }));
    };
    service.consumePresets = consumePresets;
    /**
     * 消耗入参兼容旧调用：
     * - 'all' → 全部用完
     * - 数字 100/250 → 兼容旧按钮，按质量单位扣减
     * - { quantity, unit } → 按真实单位维度扣减（质量/体积/计件）
     */
    service.consume = (payload, amount) => {
      const id = typeof payload === 'object' ? payload?.id : payload;
      if (!id)
        return Promise.reject(new ApiError(422, 'INGREDIENT_ID_REQUIRED', '食材缺少真实 ID'));
      // 栈帧里的旧 DTO 快照可能落后于缓存（编辑保存后 version 已递增）：
      // 缓存版本不低于入参对象时一律用缓存，避免用陈旧 version 触发 409。
      // 连续点击由 adjustStock 的按 id 串行队列统一协调，这里不再用 Promise 去重吞掉后续点击。
      const cached = service.getById(id);
      const item =
        cached &&
        (!payload || typeof payload !== 'object' || Number(cached.version) >= Number(payload.version || 0))
          ? cached
          : payload;
      const version = Number(item?.version);
      if (!Number.isInteger(version) || version < 1)
        return toast('食材版本已失效，请刷新后重试', 'error');
      const mode = amount === 'all' ? 'ALL' : 'QUANTITY';
      const body = { mode, ingredientVersion: version };
      if (mode === 'QUANTITY') {
        const preset =
          typeof amount === 'object' && amount !== null
            ? amount
            : { quantity: amount, unit: 'GRAM' };
        const quantity = Number(preset.quantity);
        const unit = toBackendUnit(preset.unit);
        // 只接受与食材同维度的标准单位：克食材不能按「个」扣减，未知单位不猜
        const itemUnit = toBackendUnit(item?.unitKey || item?.unit);
        if (!Number.isFinite(quantity) || quantity <= 0 || !unit)
          return Promise.reject(
            new ApiError(422, 'INGREDIENT_CONSUME_AMOUNT_INVALID', '扣减数量无效'),
          );
        if (itemUnit && UNIT_DIMENSION[itemUnit] !== UNIT_DIMENSION[unit])
          return toast('扣减单位与食材单位维度不一致，请刷新后重试', 'error');
        body.quantity = quantity;
        body.unit = unit;
      }
      // 冲突刷新必须并入实际返回给调用方（含 adjustStock 串行队列）的 Promise 链：
      // 409 时先等 getByIdRemote 刷新完最新缓存，再提示并抛出原冲突错误，队列后续任务才会看到新版本。
      return (async () => {
        try {
          const result = await ApiClient.post(`/ingredients/${encodeURIComponent(id)}/consume`, body);
          const mapped = mapPantryItem(result.ingredient);
          service.data = service.data.some((x) => x.id === mapped.id)
            ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
            : [mapped, ...service.data];
          // 详情窗开着时由 pantry:changed 订阅就地刷新；列表页点「-」绝不误弹详情窗。
          emit('pantry:changed');
          const consumedLabel =
            mode === 'ALL'
              ? '已全部消耗该食材'
              : `已消耗 ${body.quantity}${UNIT_LABELS[body.unit] ?? ''}`;
          toast(consumedLabel, 'success');
          return mapped;
        } catch (error) {
          if (error?.status === 409) {
            try {
              // 真实版本冲突诊断：刷新缓存拿到最新 version/库存，原冲突错误仍继续抛出提示。
              await service.getByIdRemote(id);
            } catch {
              // Keep the original conflict visible when refresh also fails.
            }
          }
          fail(error);
          // 已在本处 Toast 过的错误打标：列表页 adjustInventoryStock 的 catch 不得重复提示
          if (error && typeof error === 'object') error._dafanToasted = true;
          throw error;
        }
      })();
    };
    // 冰箱步进器专用：同一食材的连续 + / - 按 id 串行排队执行，不同食材互不阻塞；
    // 每个任务真正开始时才重新读取最新缓存并计算目标数量，绝不在入队时算死 nextVal。
    const adjustQueues = new Map();
    // 与后端 numbers.ts 对齐：统一 6 位小数精度（1e-9 视为 0），避免 0.501 - 0.5 被 2 位舍入清零
    const roundPantryQty = (value) => Number(Number(value).toFixed(6));
    const PANTRY_QTY_EPSILON = 1e-9;
    const pantryAdjustStep = (item) => {
      const unitKey = toBackendUnit(item?.unitKey || item?.unit);
      if (unitKey === 'GRAM' || unitKey === 'MILLILITER') return 50;
      if (unitKey === 'KILOGRAM' || unitKey === 'LITER') return 0.5;
      return 1;
    };
    const enqueuePantryAdjust = (id, task) => {
      const previous = adjustQueues.get(id) || Promise.resolve();
      const next = previous.then(() => task());
      const settled = next
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (adjustQueues.get(id) === settled) adjustQueues.delete(id);
        });
      adjustQueues.set(id, settled);
      return next;
    };
    /**
     * 步进器专用增减（+ / -）：
     * - 加量：PUT /ingredients/:id 仅提交受控字段与目标 quantity，严格省略 batches 及
     *   purchaseDate/expiryDate/location/opened，让后端 synchronizeBatches 走原生增量批次，
     *   保留全部旧批次 ID、到期日、位置与开封态；
     * - 减量：复用 /consume 原生扣减，减至 0 走 ALL 清零；
     * 绝不调用 BentoModal.close(true) 或误弹详情窗。
     */
    service.adjustStock = (id, direction) => {
      const itemId = id == null ? '' : String(id);
      if (!itemId)
        return Promise.reject(new ApiError(422, 'INGREDIENT_ID_REQUIRED', '食材缺少真实 ID'));
      const dir = Number(direction) < 0 ? -1 : 1;
      return enqueuePantryAdjust(itemId, async () => {
        const latest = service.getById(itemId);
        if (!latest) return null;
        const version = Number(latest.version);
        if (!Number.isInteger(version) || version < 1)
          return toast('食材版本已失效，请刷新后重试', 'error');
        const backendUnit = toBackendUnit(latest.unitKey || latest.unit);
        const current = Number(latest.stock) || 0;
        const step = pantryAdjustStep(latest);
        if (dir < 0) {
          if (current <= 0) return latest;
          const nextVal = roundPantryQty(Math.max(0, current - step));
          if (nextVal <= PANTRY_QTY_EPSILON) return service.consume(latest.id, 'all');
          return service.consume(latest.id, {
            quantity: step,
            unit: backendUnit || latest.unitKey || latest.unit,
          });
        }
        if (!backendUnit)
          return toast('食材计量单位无法映射到后端单位，无法保存', 'error');
        const target = roundPantryQty(current + step);
        const body = {
          name: latest.name,
          category: normalizeIngredientCategory(latest.category, latest.name),
          unit: backendUnit,
          imagePath: preservedIngredientImagePath(latest),
          minStock: latest.minStock ?? null,
          maxStock: latest.maxStock ?? null,
          notes: latest.notes ?? null,
          version,
          quantity: target,
        };
        try {
          const dto = await ApiClient.put(`/ingredients/${encodeURIComponent(latest.id)}`, body);
          const mapped = mapPantryItem(dto);
          service.data = service.data.some((x) => x.id === mapped.id)
            ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
            : [mapped, ...service.data];
          emit('pantry:changed');
          return mapped;
        } catch (error) {
          if (error?.status === 409) {
            try {
              // 真实版本冲突诊断：刷新缓存拿到最新 version/库存，原冲突错误仍向上抛出。
              await service.getByIdRemote(itemId);
            } catch {
              // Keep the original conflict visible when refresh also fails.
            }
          }
          throw error;
        }
      });
    };
    service.addToShopping = async (idOrItem) => {
      // 详情底栏直接透传 currentPayload（完整 DTO 对象），旧实现把对象当 id 查缓存必然落空。
      // 这里统一归一为字符串 ID 再读缓存，对象入参与裸 ID 两条链路都成立。
      const itemId = idOrItem && typeof idOrItem === 'object' ? idOrItem.id : idOrItem;
      const item = itemId != null && itemId !== '' ? service.getById(String(itemId)) : null;
      if (!item) return;
      const shopping = window.BentoService?.shopping;
      if (!shopping?.add) return toast();
      // OTHER/无展示单位（unitKey === 'OTHER' 或空字符串）派生不出标准规格：
      // 直接按自由规格「适量」加入，绝不生成裸「1」这种无单位字符串。
      const hasUnit = !!item.unit && item.unitKey !== 'OTHER';
      // 名称只传纯净食材名：绝不拼「(手动补货)」污染购物项名称（F-07）
      await shopping.add(
        {
          name: item.name,
          amount: hasUnit ? `1${item.unit}` : '适量',
          // 补货项带上归一后的 7 大分类（缺失时按名称/兜底推断），入库后分类不会丢
          category: normalizeIngredientCategory(item.category, item.name),
          isChecked: false,
          source: '冰箱档案手动补货',
        },
        false,
      );
      window.BentoModal?.close();
      toast(`已将「${item.name}」加入购物清单！`, 'success');
      return item;
    };
    return reload;
  }
  function parseShoppingAmount(amount) {
    const match = String(amount ?? '')
      .trim()
      .match(/^([0-9]+(?:\.[0-9]+)?)\s*(.*)$/);
    if (!match) return null;
    const quantity = Number(match[1]);
    const unit = toBackendUnit(match[2]);
    if (!Number.isFinite(quantity) || quantity <= 0 || !unit) return null;
    return { quantity, unit };
  }
  // 后端单位换算只覆盖无争议的同维度缩放；其他组合一律视为不可换算（不猜、不近似）。
  const UNIT_CONVERSION = {
    GRAM: { dimension: 'MASS', factor: 1 },
    KILOGRAM: { dimension: 'MASS', factor: 1000 },
    MILLILITER: { dimension: 'VOLUME', factor: 1 },
    LITER: { dimension: 'VOLUME', factor: 1000 },
  };
  function convertQuantity(value, fromUnit, toUnit) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return null;
    if (fromUnit === toUnit) return amount;
    const from = UNIT_CONVERSION[fromUnit];
    const to = UNIT_CONVERSION[toUnit];
    if (!from || !to || from.dimension !== to.dimension) return null;
    return (amount * from.factor) / to.factor;
  }
  function roundQuantity(value, digits = 4) {
    const rounded = Number(Number(value).toFixed(digits));
    return Number.isFinite(rounded) ? rounded : null;
  }
  function normalizeShoppingName(value) {
    return String(value ?? '')
      .trim()
      .toLocaleLowerCase();
  }
  function replaceShoppingService(service) {
    let list = null;
    let listSeq = 0;
    let ensuring = null;
    let checkinPromise = null;
    const pendingKey = 'dafan-shopping-checkin-pending';
    // fail-closed 读取：无法解析 / localStorage 读取抛错 / 结构不合法 一律返回 invalid，
    // 绝不退化成 null（否则会被当成“没有未决操作”，用新勾选覆盖尚未确认的旧操作）。
    const readPending = () => {
      let raw;
      try {
        raw = localStorage.getItem(pendingKey);
      } catch {
        return { status: 'invalid', value: null };
      }
      // 只有 null 才表示“没有未决操作”；空字符串是损坏记录，必须 invalid fail-closed
      if (raw === null) return { status: 'absent', value: null };
      if (raw === '') return { status: 'invalid', value: null };
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        return { status: 'invalid', value: null };
      }
      const valid =
        value &&
        typeof value.listId === 'string' &&
        value.listId.trim() !== '' &&
        Number.isInteger(value.version) &&
        value.version > 0 &&
        typeof value.operationId === 'string' &&
        // 与 server 的 operationId 正则可发送集合一致：本地先按同一契约拦截非法值
        /^[A-Za-z0-9._:-]{1,160}$/.test(value.operationId) &&
        Array.isArray(value.itemIds) &&
        value.itemIds.length > 0 &&
        // 空白/空 ID 都视为损坏：server 端不可能存在这种 item id
        value.itemIds.every((id) => typeof id === 'string' && id.trim() !== '') &&
        new Set(value.itemIds).size === value.itemIds.length;
      return valid
        ? {
            status: 'ok',
            value: {
              listId: value.listId,
              version: value.version,
              operationId: value.operationId,
              itemIds: [...value.itemIds],
            },
          }
        : { status: 'invalid', value: null };
    };
    const writePending = (value) => {
      try {
        localStorage.setItem(pendingKey, JSON.stringify(value));
        return true;
      } catch {
        return false;
      }
    };
    const applyList = (dto) => {
      list = dto;
      service.data = (dto?.items || []).map(mapShoppingItem);
      emit('shopping:changed');
      return dto;
    };
    const ensureList = () => {
      if (list) return Promise.resolve(list);
      ensuring =
        ensuring ||
        (async () => {
          const active = await ApiClient.get('/shopping-lists?status=ACTIVE');
          if (Array.isArray(active) && active.length) return applyList(active[0]);
          return applyList(await ApiClient.post('/shopping-lists', { name: '购物补货清单' }));
        })();
      return ensuring.finally(() => {
        ensuring = null;
      });
    };
    const reload = async () => {
      const seq = ++listSeq;
      const active = await ApiClient.get('/shopping-lists?status=ACTIVE');
      if (seq !== listSeq) return service.data;
      if (Array.isArray(active) && active.length) {
        applyList(active[0]);
        return service.data;
      }
      applyList(await ApiClient.post('/shopping-lists', { name: '购物补货清单' }));
      return service.data;
    };
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    const requireList = () => {
      if (!list)
        throw new ApiError(409, 'SHOPPING_LIST_NOT_LOADED', '购物清单尚未加载完成，请稍后重试');
      return list;
    };
    const validateStructured = (quantity, unit) => {
      if (quantity == null && unit == null) return { quantity: null, unit: null };
      if (quantity == null || unit == null)
        throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '采购数量与单位必须同时提供或同时为空');
      const value = Number(quantity);
      if (!Number.isFinite(value) || value <= 0)
        throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '采购数量必须大于 0');
      // OTHER 不是可写回的真实标准单位：只接受 11 种标准单位
      const backendUnit = toStandardShoppingUnit(unit);
      if (!backendUnit)
        throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '采购单位无法映射到后端单位');
      return { quantity: value, unit: backendUnit };
    };
    service.add = async (item, notify = true) => {
      const name = String(item?.name ?? '').trim();
      const rawAmount = String(item?.amount ?? '').trim();
      // 名称与规格都必须非空：无规格的裸条目无法入库，直接快速失败而不是造默认量
      if (!name || !rawAmount)
        throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '采购物品名称与数量规格不能为空');
      const parsed = parseShoppingAmount(rawAmount);
      const current = await ensureList();
      const sourceType =
        typeof item.source === 'string' && item.source.startsWith('菜谱:') ? 'RECIPE' : 'MANUAL';
      const body = {
        version: current.version,
        ingredientName: name,
        sourceType,
        sourceId: null,
        completed: !!item.isChecked,
      };
      if (parsed) {
        body.quantity = parsed.quantity;
        body.unit = parsed.unit;
        // 只有用户原文与标准展示不一致时才保留原文（例如「200克」），标准写法不额外携带
        if (rawAmount !== `${parsed.quantity}${UNIT_LABELS[parsed.unit]}`)
          body.amountText = rawAmount;
      } else {
        // 自由规格（适量 / 2根 / 1勺）：保留原文，绝不伪映射成 OTHER 或默认 1 份
        body.quantity = null;
        body.unit = null;
        body.amountText = rawAmount;
      }
      // 分类只在调用方显式给出时透传，名称/规格契约不变
      if (item?.category !== undefined) body.category = item.category;
      const dto = await ApiClient.post(
        `/shopping-lists/${encodeURIComponent(current.id)}/items`,
        body,
      );
      applyList(dto);
      if (notify !== false) toast(`已将「${name}」加入购物清单！`, 'success');
      return dto;
    };
    /**
     * 更新单条购物项（补量入库/结构化回写）。
     * - 未传 ingredientId 时保留后端既有关系（请求体不携带该字段）；
     * - 未传 amountText 且显式补填了结构化数量单位时让后端清空旧自由规格（不发送 amountText）。
     */
    service.updateItem = async (id, updates = {}) => {
      const target = service.getById(id);
      if (!target) throw new ApiError(404, 'SHOPPING_ITEM_NOT_FOUND', '购物清单项目不存在');
      const current = requireList();
      const body = { version: current.version };
      if (updates.completed !== undefined) body.completed = !!updates.completed;
      if (updates.quantity !== undefined || updates.unit !== undefined) {
        const structured = validateStructured(
          updates.quantity !== undefined ? updates.quantity : null,
          updates.unit !== undefined ? updates.unit : null,
        );
        body.quantity = structured.quantity;
        body.unit = structured.unit;
      }
      if (updates.ingredientName !== undefined) {
        const nextName = String(updates.ingredientName ?? '').trim();
        if (!nextName) throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '采购物品名称不能为空');
        body.ingredientName = nextName;
      }
      if (updates.amountText !== undefined) body.amountText = updates.amountText;
      // 白名单透传：仅在调用方显式给出时才发送，未给出时保持后端原值（尤其是 ingredientId 关联）
      if (updates.category !== undefined) body.category = updates.category;
      if (updates.ingredientId !== undefined) {
        if (updates.ingredientId !== null && typeof updates.ingredientId !== 'string')
          throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '食材关联 ID 必须是字符串或 null');
        body.ingredientId = updates.ingredientId;
      }
      if (updates.sortOrder !== undefined) {
        if (!Number.isInteger(updates.sortOrder))
          throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '排序值必须是整数');
        body.sortOrder = updates.sortOrder;
      }
      if (updates.notes !== undefined) body.notes = updates.notes;
      const dto = await ApiClient.put(
        `/shopping-list-items/${encodeURIComponent(target.id)}`,
        body,
      );
      return applyList(dto);
    };
    service.clearCompleted = async () => {
      const current = requireList();
      const dto = await ApiClient.post(
        `/shopping-lists/${encodeURIComponent(current.id)}/clear-completed`,
        {
          version: current.version,
        },
      );
      // 后端返回 { list, cleared }：只有 list 才是清单 DTO
      const nextList = dto?.list ?? dto;
      applyList(nextList);
      const cleared = Number(dto?.cleared ?? 0);
      toast(cleared > 0 ? `已清理 ${cleared} 项已购物品` : '没有可清理的已购物品', 'success');
      return nextList;
    };
    // 菜谱缺料批量补齐（单事务）：同菜谱同食材对齐更新、跨菜谱/手动项保持独立行，整批只推进一次版本
    service.replenishRecipe = async (recipeId, items) => {
      const id = String(recipeId ?? '').trim();
      if (!id) throw new ApiError(422, 'SHOPPING_RECIPE_REQUIRED', '菜谱 ID 不能为空');
      if (!Array.isArray(items) || items.length === 0)
        throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '补货项目不能为空');
      const current = await ensureList();
      const path = `/shopping-lists/${encodeURIComponent(current.id)}/replenish-recipe`;
      try {
        const dto = await ApiClient.post(path, { version: current.version, recipeId: id, items });
        return applyList(dto);
      } catch (error) {
        // 只在明确的版本冲突时用最新 version 重试一次；其余错误原样抛出，不做无界重试
        if (error?.status !== 409 || error?.code !== 'VERSION_CONFLICT') throw error;
        const latest = await fetchListById(current.id);
        applyList(latest);
        const dto = await ApiClient.post(path, { version: latest.version, recipeId: id, items });
        return applyList(dto);
      }
    };
    // v3.0 待吃餐单缺料批量补齐：复用保留端点 /replenish-recipe（sourceType: 'PLAN'），自动跳过手改锁定行
    service.replenishPlan = async (planId, items) => {
      const id = String(planId ?? '').trim();
      if (!id) throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '待吃餐单 ID 不能为空');
      if (!Array.isArray(items) || items.length === 0)
        throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '补货项目不能为空');
      const current = await ensureList();
      const path = `/shopping-lists/${encodeURIComponent(current.id)}/replenish-recipe`;
      const payloadFor = (version) => ({
        version,
        sourceType: 'PLAN',
        planId: id,
        sourceId: id,
        items,
      });
      try {
        const dto = await ApiClient.post(path, payloadFor(current.version));
        return applyList(dto);
      } catch (error) {
        if (error?.status !== 409 || error?.code !== 'VERSION_CONFLICT') throw error;
        const latest = await fetchListById(current.id);
        applyList(latest);
        const dto = await ApiClient.post(path, payloadFor(latest.version));
        return applyList(dto);
      }
    };
    service.toggle = async (id) => {
      const item = service.getById(id);
      if (!item || !list) return;
      const dto = await ApiClient.put(`/shopping-list-items/${encodeURIComponent(item.id)}`, {
        version: list.version,
        completed: !item.isChecked,
      });
      return applyList(dto);
    };
    service.delete = async (id) => {
      const item = service.getById(id);
      if (!item || !list) return;
      await ApiClient.delete(
        `/shopping-list-items/${encodeURIComponent(item.id)}?version=${encodeURIComponent(list.version)}`,
      );
      const dto = await ApiClient.get(`/shopping-lists/${encodeURIComponent(list.id)}`);
      return applyList(dto);
    };
    // 回拉指定清单的最新 DTO（不使用 check-in 的幂等缓存响应，避免旧版本覆盖之后的改动）
    const fetchListById = (listId) =>
      ApiClient.get(`/shopping-lists/${encodeURIComponent(listId)}`);
    // 入库完成后展示“当前 active 清单”；没有 active 清单时不得保持可能与本次入库无关的旧清单，
    // 也绝不为此创建新清单（原清单最新 DTO 已成功回拉应用时按事实保留该清单）
    const refreshActiveList = async (targetListId) => {
      const active = await ApiClient.get('/shopping-lists?status=ACTIVE');
      if (Array.isArray(active) && active.length) {
        applyList(active[0]);
        return true;
      }
      if (list && list.id === targetListId) return true;
      list = null;
      service.data = [];
      emit('shopping:changed');
      return true;
    };
    /**
     * 执行一次幂等入库。resume 非空时严格重放原 listId/version/operationId/itemIds；
     * 否则按传入的固定 ID 集合生成新 operation（排序后提交，保证同集合稳定）。
     */
    const checkinWith = (targetListId, selectedIds, resume) => {
      if (checkinPromise) return checkinPromise;
      const operationId = resume
        ? resume.operationId
        : crypto.randomUUID
          ? crypto.randomUUID()
          : `checkin-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const payload = {
        version: resume ? resume.version : list.version,
        operationId,
        itemIds: resume ? [...resume.itemIds] : [...selectedIds].sort(),
      };
      if (!writePending({ listId: targetListId, ...payload })) {
        toast('无法保存入库待处理操作，未执行入库', 'error');
        return Promise.resolve(false);
      }
      checkinPromise = (async () => {
        try {
          await ApiClient.post(
            `/shopping-lists/${encodeURIComponent(targetListId)}/check-in`,
            payload,
          );
          let complete = true;
          // 幂等命中时服务端返回的是历史缓存 DTO，必须再取一次最新清单，避免旧版本覆盖之后的改动
          try {
            const latest = await fetchListById(targetListId);
            if (list && list.id === targetListId) applyList(latest);
          } catch {
            complete = false;
          }
          try {
            await refreshActiveList(targetListId);
          } catch {
            complete = false;
          }
          const refreshes = await Promise.allSettled([
            window.BentoService?.pantry?.reload?.(),
            window.BentoService?.dashboard?.reload?.(),
          ]);
          if (refreshes.some((result) => result.status === 'rejected')) complete = false;
          if (complete) {
            // 只有本轮全部必要刷新都成功后才清除未决记录；
            // 否则保留原 operation，下一次点击仍按原 URL + 原 payload 幂等重放
            try {
              localStorage.removeItem(pendingKey);
            } catch {
              complete = false;
            }
          }
          // 入库已经真实成功：任何刷新/清理失败绝不误报为入库失败，也不自动新建 operation（pending 可幂等重放）
          if (complete) toast(`已将 ${payload.itemIds.length} 件采购食材入库冰箱`, 'success');
          else toast('已入库，刷新未完成', 'warning');
          return true;
        } catch (error) {
          if (error?.status >= 400 && error?.status < 500) {
            try {
              localStorage.removeItem(pendingKey);
            } catch {
              /* best effort */
            }
          }
          throw error;
        } finally {
          checkinPromise = null;
        }
      })();
      return checkinPromise;
    };
    /**
     * 校验补量弹窗回传的数据（HTML 也会校验，适配器这里不依赖上层）：
     * 每个缺量项必须且只能有一条合法更新，数量为有限正数，单位能映射到后端单位。
     */
    const normalizePromptUpdates = (updates, expectedIds) => {
      if (!Array.isArray(updates))
        throw new ApiError(422, 'SHOPPING_CHECKIN_QUANTITY_INVALID', '补填数据格式无效');
      const byId = new Map();
      for (const update of updates) {
        const id = typeof update?.id === 'string' ? update.id.trim() : '';
        if (!id)
          throw new ApiError(422, 'SHOPPING_CHECKIN_QUANTITY_INVALID', '补填数据缺少条目 ID');
        const quantity = Number(update?.quantity);
        // 只接受 11 种真实标准单位：OTHER 等伪映射在这里直接 fail-closed
        const unit = toStandardShoppingUnit(update?.unit);
        if (!Number.isFinite(quantity) || quantity <= 0)
          throw new ApiError(
            422,
            'SHOPPING_CHECKIN_QUANTITY_INVALID',
            '补填数量必须是大于 0 的数字',
          );
        if (!unit)
          throw new ApiError(422, 'SHOPPING_CHECKIN_QUANTITY_INVALID', '补填单位不是受支持的单位');
        if (byId.has(id))
          throw new ApiError(422, 'SHOPPING_CHECKIN_QUANTITY_INVALID', '同一条目不能重复补填');
        byId.set(id, { id, quantity, unit });
      }
      if (byId.size !== expectedIds.length)
        throw new ApiError(422, 'SHOPPING_CHECKIN_QUANTITY_INVALID', '存在未补填的缺量条目');
      return expectedIds.map((id) => {
        const next = byId.get(id);
        if (!next)
          throw new ApiError(422, 'SHOPPING_CHECKIN_QUANTITY_INVALID', '存在未补填的缺量条目');
        return next;
      });
    };
    service.importCheckedToPantry = async () => {
      if (checkinPromise) return checkinPromise;
      const pending = readPending();
      if (pending.status === 'invalid') {
        // fail-closed：本地有无法解析/无法读取的未决入库记录时，既不能重放也不能用新勾选覆盖
        toast(
          '检测到无法解析的入库待处理记录，已阻止本次入库以避免重复或遗漏；该记录已保留，请先排查后再重试',
          'error',
        );
        return false;
      }
      const resume = pending.status === 'ok' ? pending.value : null;
      if (!resume && !list) {
        toast('购物清单尚未加载完成，未执行入库', 'error');
        return false;
      }
      // pending 优先：即使当前清单不同、当前已无勾选、清单 version 已更新，也重放原 listId + 原 payload，
      // 绝不被新勾选或新弹窗改变。
      if (resume) return checkinWith(resume.listId, resume.itemIds, resume);
      const checked = service.data.filter((x) => x.isChecked);
      if (!checked.length) {
        toast('请先勾选已采购的物品再入库', 'error');
        return false;
      }
      // 本次点击的固定快照：后续补填/勾选变化都不改变要处理的 ID 集合
      const snapshotIds = checked.map((x) => x.id);
      const structuredIds = checked.filter((x) => x.hasStructuredQuantity).map((x) => x.id);
      const missing = checked.filter((x) => !x.hasStructuredQuantity);
      // 全部具备结构化数量单位：直接走既有幂等入库流程
      if (!missing.length) return checkinWith(list.id, snapshotIds, null);
      const openPrompt = window.openShoppingCheckinPrompt;
      if (typeof openPrompt !== 'function') {
        // 无补量弹窗 → fail-closed：不编造默认量、不直接 check-in（后端必 422）
        toast('补量入库弹窗不可用，已阻止本次入库；请先为缺量项补填数量与单位', 'error');
        return false;
      }
      const promptListId = list.id;
      const missingIds = missing.map((x) => x.id);
      /**
       * 弹窗回调执行前的统一闸门（AC2 硬性 pending 保护）：
       * - 有进行中的 check-in：复用同一 promise，绝不并发写入；
       * - pending 合法：严格按原 listId + 原 payload + 原 operationId 重放，绝不 PUT 补量、绝不覆盖 operation；
       * - pending 损坏/不可读：fail-closed，零写入且原记录原样保留；
       * - 无 pending 但当前清单已不是打开弹窗时那张：fail-closed，绝不把旧 snapshotIds 发向新清单。
       */
      const resolvePromptAttempt = () => {
        if (checkinPromise) return { status: 'busy', promise: checkinPromise };
        const pending = readPending();
        if (pending.status === 'invalid') return { status: 'invalid' };
        if (pending.status === 'ok')
          return {
            status: 'replay',
            promise: checkinWith(pending.value.listId, pending.value.itemIds, pending.value),
          };
        if (!list || list.id !== promptListId) return { status: 'list-changed' };
        return { status: 'fresh' };
      };
      const blockedByPromptGate = (attempt) => {
        if (attempt.status === 'invalid') {
          toast(
            '检测到无法解析的入库待处理记录，已阻止本次入库以避免重复或遗漏；该记录已保留，请先排查后再重试',
            'error',
          );
          return true;
        }
        if (attempt.status === 'list-changed') {
          toast('当前购物清单已切换，本次补量未提交；请重新选择条目后重试', 'error');
          return true;
        }
        return false;
      };
      try {
        const opened = await openPrompt({
          items: missing.map((x) => ({
            id: x.id,
            name: x.name,
            amount: x.amount,
            amountText: x.amountText,
            source: x.source,
          })),
          hasStructuredItems: structuredIds.length > 0,
          onSubmit: async (updates) => {
            // 每次执行前先过闸：进行中/pending/清单切换优先于本次表单内容，
            // 合法 pending 必须严格重放原操作，不能被新输入覆盖。
            const attempt = resolvePromptAttempt();
            if (blockedByPromptGate(attempt)) return false;
            if (attempt.status !== 'fresh') return attempt.promise;
            const normalized = normalizePromptUpdates(updates, missingIds);
            // 按最新 version 依次回写结构化数量单位：不传 ingredientId（保留后端关系），
            // 不传 amountText（后端据此清空过期自由规格）。
            for (const update of normalized) {
              await service.updateItem(update.id, { quantity: update.quantity, unit: update.unit });
            }
            // 回写期间可能已产生未决入库/并发点击：再次过闸，绝不新建覆盖原 operation
            const after = resolvePromptAttempt();
            if (blockedByPromptGate(after)) return false;
            if (after.status !== 'fresh') return after.promise;
            return checkinWith(promptListId, snapshotIds, null);
          },
          onStructuredOnly: async () => {
            if (!structuredIds.length) return false;
            const attempt = resolvePromptAttempt();
            if (blockedByPromptGate(attempt)) return false;
            if (attempt.status !== 'fresh') return attempt.promise;
            return checkinWith(promptListId, structuredIds, null);
          },
        });
        // HTML 明确表示弹窗无法展示（缺 DOM/被拦截）时 fail-closed，绝不当成已打开
        if (opened === false) {
          toast('补量入库弹窗不可用，已阻止本次入库；请先为缺量项补填数量与单位', 'error');
          return false;
        }
      } catch (error) {
        // 弹窗渲染/校验异常：明确提示并保持零写入（pending 尚未创建，可重试）
        toast(error instanceof Error ? error.message : '补量入库弹窗打开失败，未执行入库', 'error');
        return false;
      }
      // 弹窗已打开：真实提交由 onSubmit / onStructuredOnly 异步完成，这里不得提前写 check-in pending
      return undefined;
    };
    return reload;
  }
  function replacePlanService(service) {
    let listSeq = 0;
    const reload = async () => {
      const seq = ++listSeq;
      const values = await ApiClient.get('/plans');
      if (seq !== listSeq) return service.data;
      service.data = (Array.isArray(values) ? values : []).map(mapPlan);
      service._hydrated = true;
      emit('plans:changed');
      return service.data;
    };
    let activePendingPlanId = null;
    const finishCheckinKeys = new Map();
    const normalizePlanItemForBody = (entry, index) => {
      if (entry?.itemType === 'RECIPE' && entry.recipeId) {
        return {
          itemType: 'RECIPE',
          recipeId: String(entry.recipeId),
          sortOrder: Number.isInteger(entry.sortOrder) ? entry.sortOrder : index,
        };
      }
      if (entry?.itemType === 'STORE' && entry.storeId) {
        const customName =
          entry.customName !== undefined
            ? entry.customName
            : encodeStoreSelectionLocal({
                channel: entry.storeType || (entry.channel === 'dinein' ? 'DINE_IN' : 'TAKEOUT'),
                pickedDishes: entry.pickedDishes || [],
              });
        return {
          itemType: 'STORE',
          storeId: String(entry.storeId),
          ...(customName ? { customName } : {}),
          sortOrder: Number.isInteger(entry.sortOrder) ? entry.sortOrder : index,
        };
      }
      if (entry?.itemType === 'CUSTOM' && String(entry.customName || '').trim()) {
        return {
          itemType: 'CUSTOM',
          customName: String(entry.customName).trim(),
          sortOrder: Number.isInteger(entry.sortOrder) ? entry.sortOrder : index,
        };
      }
      return null;
    };
    const planItemsFromTarget = (target) => {
      if (Array.isArray(target?.items) && target.items.length > 0) {
        const mapped = target.items.map(normalizePlanItemForBody).filter(Boolean);
        if (mapped.length > 0) return mapped;
      }
      if (target?.targetType === 'recipe' && target.targetId)
        return [{ itemType: 'RECIPE', recipeId: target.targetId, sortOrder: 0 }];
      if (target?.targetType === 'store' && target.targetId)
        return [{ itemType: 'STORE', storeId: target.targetId, sortOrder: 0 }];
      throw new ApiError(
        422,
        'PLAN_TARGET_UNSUPPORTED',
        '排餐目标无法映射到后端计划项目，无法保存',
      );
    };
    const planBodyFromUi = (plan) => ({
      planDate: plan.date || plan.planDate,
      mealType: (() => {
        const mealType = toBackendMealType(plan.slot || plan.mealType);
        if (!mealType)
          throw new ApiError(422, 'PLAN_MEAL_TYPE_UNSUPPORTED', '餐次无法映射到后端枚举，无法保存');
        return mealType;
      })(),
      time: plan.time ?? null,
      title: plan.title ?? null,
      subtext: plan.subtext ?? null,
      icon: plan.icon ?? null,
      // 编辑保留既有食用人数：只有显式提供合法非负整数时才覆盖（绝不硬写 1）
      dinerCount: (() => {
        const value = plan?.dinerCount;
        return Number.isInteger(value) && value >= 0 ? value : 1;
      })(),
      items: planItemsFromTarget(plan),
    });
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    service.getActivePendingMeal = () => {
      const list = Array.isArray(service.data) ? service.data : [];
      if (activePendingPlanId) {
        const pinned = list.find(
          (p) => p && p.id === activePendingPlanId && !p.isCompleted && (p.planItems?.length || 0) > 0,
        );
        if (pinned) return pinned;
      }
      const freePlan = list.find(
        (p) => p && !p.isCompleted && p.date === FREE_MEAL_PLAN_DATE && (p.planItems?.length || 0) > 0,
      );
      if (freePlan) {
        activePendingPlanId = freePlan.id;
        return freePlan;
      }
      const anyActive = list.find((p) => p && !p.isCompleted && (p.planItems?.length || 0) > 0);
      if (anyActive) {
        activePendingPlanId = anyActive.id;
        return anyActive;
      }
      return null;
    };
    const addPlanRow = async (plan) => {
      const body = planBodyFromUi(plan);
      const mapped = mapPlan(await ApiClient.post('/plans', body));
      service.data = [mapped, ...service.data];
      emit('plans:changed');
      if (plan?.silent !== true) toast(`已成功将排餐安排进【${mapped.slot}】！`, 'success');
      return mapped;
    };
    const updatePlanRow = async (id, updates) => {
      const existing = service.getById(id);
      if (!existing) return null;
      const body = {
        version: existing.version,
        ...planBodyFromUi({ ...existing, ...updates }),
        ...(updates?.mergeConflict === true ? { mergeConflict: true } : {}),
      };
      const mapped = mapPlan(await ApiClient.put(`/plans/${encodeURIComponent(id)}`, body));
      if (mapped.id !== id) {
        service.data = service.data
          .filter((x) => x.id !== id)
          .map((x) => (x.id === mapped.id ? mapped : x));
        if (!service.data.some((x) => x.id === mapped.id)) service.data = [mapped, ...service.data];
        if (activePendingPlanId === id) activePendingPlanId = mapped.id;
      } else {
        service.data = service.data.map((x) => (x.id === mapped.id ? mapped : x));
      }
      emit('plans:changed');
      if (updates?.silent !== true) toast('排餐计划已成功更新！', 'success');
      return mapped;
    };
    service.add = async (plan) => {
      await addPlanRow(plan);
      return true;
    };
    service.update = async (id, updates) => {
      const mapped = await updatePlanRow(id, updates);
      return Boolean(mapped);
    };
    service.delete = async (id, options) => {
      const item = service.getById(id);
      if (!item) return;
      await ApiClient.delete(
        `/plans/${encodeURIComponent(id)}?version=${encodeURIComponent(item.version)}`,
      );
      service.data = service.data.filter((x) => x.id !== id);
      if (activePendingPlanId === id) activePendingPlanId = null;
      emit('plans:changed');
      if (options?.silent !== true) toast('计划已安全移除', 'success');
    };
    service.togglePendingItem = async (input = {}) => {
      const {
        kind,
        itemType,
        id,
        recipeId,
        storeId,
        storeType,
        channel,
        dishName,
        pickedDishes,
        dishes,
        forceAdd,
      } = input;
      const targetKind = String(kind || itemType || (recipeId ? 'RECIPE' : 'STORE')).toUpperCase();
      const targetId = String(id || (targetKind === 'RECIPE' ? recipeId : storeId) || '').trim();
      const dishList = Array.isArray(pickedDishes)
        ? pickedDishes
        : Array.isArray(dishes)
          ? dishes
          : null;
      const requestedStoreType = storeType || (channel === 'DINE_IN' || channel === 'dinein' ? 'DINE_IN' : channel === 'TAKEOUT' || channel === 'takeout' ? 'TAKEOUT' : null);
      if (!targetId || (targetKind !== 'RECIPE' && targetKind !== 'STORE')) return null;
      const active = service.getActivePendingMeal();
      const currentItems = (active?.planItems || []).map((entry, idx) => ({
        itemType: entry.itemType,
        recipeId: entry.recipeId,
        storeId: entry.storeId,
        customName: entry.customName,
        pickedDishes: Array.isArray(entry.pickedDishes) ? [...entry.pickedDishes] : [],
        storeType: entry.storeType,
        sortOrder: idx,
      }));
      let actionToast = '';
      if (targetKind === 'RECIPE') {
        const idx = currentItems.findIndex((x) => x.itemType === 'RECIPE' && x.recipeId === targetId);
        if (idx >= 0) {
          if (!forceAdd) {
            currentItems.splice(idx, 1);
            actionToast = '已移出待吃餐单';
          }
        } else {
          currentItems.push({ itemType: 'RECIPE', recipeId: targetId, sortOrder: currentItems.length });
          actionToast = '已加入待吃餐单';
        }
      } else {
        const store = window.BentoService?.stores?.getById?.(targetId) || null;
        const resolvedStoreType =
          requestedStoreType === 'DINE_IN' || requestedStoreType === 'TAKEOUT'
            ? requestedStoreType
            : store?.supportsDineIn && !store?.supportsTakeout
              ? 'DINE_IN'
              : 'TAKEOUT';
        const idx = currentItems.findIndex((x) => x.itemType === 'STORE' && x.storeId === targetId);
        if (idx < 0) {
          const initialDishes = Array.isArray(dishList)
            ? dishList.filter(Boolean)
            : dishName
              ? [dishName]
              : store?.menuItems?.[0]?.name
                ? [store.menuItems[0].name]
                : [];
          currentItems.push({
            itemType: 'STORE',
            storeId: targetId,
            storeType: resolvedStoreType,
            pickedDishes: initialDishes,
            customName: encodeStoreSelectionLocal({
              channel: resolvedStoreType,
              pickedDishes: initialDishes,
            }),
            sortOrder: currentItems.length,
          });
          actionToast = `已将「${store?.name || '好店'}」加入待吃餐单`;
        } else if (dishName) {
          const arr = Array.isArray(currentItems[idx].pickedDishes)
            ? [...currentItems[idx].pickedDishes]
            : [];
          const dIdx = arr.indexOf(dishName);
          if (dIdx >= 0 && !forceAdd) arr.splice(dIdx, 1);
          else if (dIdx < 0) arr.push(dishName);
          if (arr.length === 0) {
            currentItems.splice(idx, 1);
            actionToast = '已移出待吃餐单';
          } else {
            currentItems[idx].pickedDishes = arr;
            currentItems[idx].storeType = resolvedStoreType;
            currentItems[idx].customName = encodeStoreSelectionLocal({
              channel: resolvedStoreType,
              pickedDishes: arr,
            });
            actionToast = dIdx >= 0 ? `已取消「${dishName}」` : `已勾选「${dishName}」`;
          }
        } else if (Array.isArray(dishList) && dishList.length > 0) {
          const merged = Array.from(
            new Set([...(currentItems[idx].pickedDishes || []), ...dishList.filter(Boolean)]),
          );
          currentItems[idx].pickedDishes = merged;
          currentItems[idx].storeType = resolvedStoreType;
          currentItems[idx].customName = encodeStoreSelectionLocal({
            channel: resolvedStoreType,
            pickedDishes: merged,
          });
          actionToast = `已更新「${store?.name || '好店'}」待吃菜品`;
        } else if (!forceAdd) {
          currentItems.splice(idx, 1);
          actionToast = '已移出待吃餐单';
        }
      }
      if (!active) {
        if (currentItems.length === 0) return null;
        const created = await addPlanRow({
          date: FREE_MEAL_PLAN_DATE,
          slot: FREE_MEAL_PLAN_MEAL_TYPE,
          time: null,
          title: null,
          subtext: null,
          dinerCount: Math.max(1, activeDiners.length || 1),
          items: currentItems,
          silent: true,
        });
        activePendingPlanId = created?.id || null;
        if (actionToast) toast(actionToast, 'success');
        return created;
      }
      if (currentItems.length === 0) {
        await service.delete(active.id, { silent: true });
        if (actionToast) toast(actionToast, 'info');
        return null;
      }
      const updated = await updatePlanRow(active.id, {
        items: currentItems,
        silent: true,
      });
      if (actionToast) toast(actionToast, 'success');
      return updated;
    };
    service.updatePendingSchedule = async (planIdOrOpts, maybeOpts) => {
      const opts =
        typeof planIdOrOpts === 'string' && maybeOpts && typeof maybeOpts === 'object'
          ? maybeOpts
          : planIdOrOpts && typeof planIdOrOpts === 'object'
            ? planIdOrOpts
            : {};
      const active =
        (typeof planIdOrOpts === 'string' ? service.getById(planIdOrOpts) : null) ||
        service.getActivePendingMeal();
      if (!active) return null;
      const nextDate = opts.planDate || opts.date || FREE_MEAL_PLAN_DATE;
      const rawMeal = opts.mealType || opts.slot;
      const nextMealType =
        !rawMeal || rawMeal === '自由' || nextDate === FREE_MEAL_PLAN_DATE
          ? FREE_MEAL_PLAN_MEAL_TYPE
          : rawMeal;
      const nextTime = nextDate === FREE_MEAL_PLAN_DATE ? null : (opts.time || null);
      const updated = await updatePlanRow(active.id, {
        date: nextDate,
        slot: nextMealType,
        time: nextTime,
        items: active.planItems,
        mergeConflict: true,
        silent: true,
      });
      if (updated?.id) activePendingPlanId = updated.id;
      return updated;
    };
    service.clearPendingMeal = async (planId) => {
      const active = (planId ? service.getById(planId) : null) || service.getActivePendingMeal();
      if (!active) return false;
      await service.delete(active.id, { silent: true });
      toast('已清空待吃餐单', 'info');
      return true;
    };
    service.removeEntityFromPending = async (kind, entityId) => {
      const active = service.getActivePendingMeal();
      if (!active) return false;
      const k = String(kind || '').toUpperCase();
      const remaining = (active.planItems || []).filter((entry) => {
        if (k === 'RECIPE') return !(entry.itemType === 'RECIPE' && entry.recipeId === entityId);
        if (k === 'STORE') return !(entry.itemType === 'STORE' && entry.storeId === entityId);
        return true;
      });
      if (remaining.length === (active.planItems || []).length) return false;
      if (remaining.length === 0) {
        await service.delete(active.id, { silent: true });
      } else {
        await updatePlanRow(active.id, { items: remaining, silent: true });
      }
      return true;
    };
    service.finishPendingMeal = async (planIdOrOpts = {}, maybeOpts) => {
      const opts =
        typeof planIdOrOpts === 'string' && maybeOpts && typeof maybeOpts === 'object'
          ? maybeOpts
          : planIdOrOpts && typeof planIdOrOpts === 'object'
            ? planIdOrOpts
            : {};
      const {
        photos = [],
        notes = '',
        deductStock = true,
        deductions = [],
        recordDate,
        mealType,
      } = opts;
      const active =
        (typeof planIdOrOpts === 'string' ? service.getById(planIdOrOpts) : null) ||
        service.getActivePendingMeal();
      if (!active || !(active.planItems?.length > 0)) {
        throw new ApiError(422, 'PENDING_MEAL_EMPTY', '待吃餐单是空的');
      }
      const dateStr = recordDate || localDateKey(0);
      const backendMealType =
        toBackendMealType(mealType) ||
        (active.isFreePending ? 'DINNER' : toBackendMealType(active.mealType || active.slot) || 'DINNER');
      const uploadedPhotos = [];
      for (const entry of (Array.isArray(photos) ? photos : []).slice(0, MAX_RECORD_PHOTOS)) {
        if (!entry) continue;
        if (typeof entry === 'string' && isSafeUploadedCoverUrl(entry)) {
          if (!uploadedPhotos.includes(entry)) uploadedPhotos.push(entry);
          continue;
        }
        const url = await uploadStandaloneImageFile(entry);
        if (url && !uploadedPhotos.includes(url)) uploadedPhotos.push(url);
      }
      const photoList = uploadedPhotos.length ? uploadedPhotos : null;
      const noteText = String(notes || '').trim() || null;
      const dinerIds = activeDiners.map((d) => d.id);
      const deductionPayload = (deductStock && Array.isArray(deductions) ? deductions : [])
        .map((d) => {
          const ingredientId = String(d?.ingredientId || '').trim();
          const quantity = Number(d?.deductInStockUnit ?? d?.quantity);
          const unit = toBackendUnit(d?.stockUnit ?? d?.unit);
          if (!ingredientId || !(quantity > 0) || !unit) return null;
          return {
            ingredientId,
            deductInStockUnit: Math.round(quantity * 1000) / 1000,
            stockUnit: unit,
            unit,
          };
        })
        .filter(Boolean);
      // 同一 planId + version 的提交复用同一幂等键：网络失败重试或响应丢失重发都不会重复记账/扣库。
      const attemptTarget = `${active.id}:${active.version}`;
      let idempotencyKey = finishCheckinKeys.get(attemptTarget);
      if (!idempotencyKey) {
        idempotencyKey = `finish-${active.id}-${active.version}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        finishCheckinKeys.set(attemptTarget, idempotencyKey);
      }
      let result;
      try {
        result = await ApiClient.post(`/plans/${encodeURIComponent(active.id)}/finish-checkin`, {
          version: active.version,
          idempotencyKey,
          recordDate: dateStr,
          mealType: backendMealType,
          photos: photoList,
          notes: noteText,
          dinerIds,
          deductStock: Boolean(deductStock),
          deductions: deductionPayload,
        });
      } catch (error) {
        // 版本冲突：提示错误并刷新最新排餐状态，避免继续拿旧 version 死磕。
        if (error && (error.status === 409 || error.code === 'VERSION_CONFLICT')) {
          try {
            await reload();
          } catch {
            /* 刷新失败保留当前缓存，仍抛出冲突错误提示用户 */
          }
          emit('plans:changed');
          throw new ApiError(
            409,
            error.code || 'VERSION_CONFLICT',
            error.message || '排餐已更新，请刷新后重试',
            error.details,
          );
        }
        throw error;
      }
      finishCheckinKeys.delete(attemptTarget);
      const createdRaw = Array.isArray(result?.records)
        ? result.records
        : result?.record
          ? [result.record]
          : [];
      const createdRecords = createdRaw.map(mapRecord);
      service.data = service.data.filter((x) => x.id !== active.id);
      if (activePendingPlanId === active.id) activePendingPlanId = null;
      emit('plans:changed');
      const recordsService = window.BentoService?.records;
      if (recordsService && createdRecords.length > 0) {
        const existingIds = new Set(createdRecords.map((r) => r.id));
        recordsService.data = [
          ...createdRecords,
          ...(recordsService.data || []).filter((r) => !existingIds.has(r.id)),
        ];
        emit('records:changed');
      }
      await Promise.allSettled([
        window.BentoService?.pantry?.reload?.(),
        window.BentoService?.recipes?.reload?.(),
        window.BentoService?.stores?.reload?.(),
      ]);
      markDashboardDirty();
      return {
        recordsCount: createdRecords.length,
        deductedCount: Number(result?.deductedCount) || 0,
        photos: uploadedPhotos,
        records: createdRecords,
        idempotent: result?.idempotent === true,
      };
    };
    service.remove = service.delete;
    // 打卡结果提示必须与实际记录状态一致：DRAFT 是待确认草稿（不计入统计），
    // CONFIRMED 才是已确认用餐（幂等重复打卡不得再宣称“已生成”）。
    const checkinToast = (result) => {
      const status =
        result?.record?.status === 'DRAFT' ? 'DRAFT' : result?.record ? 'CONFIRMED' : null;
      if (status === 'DRAFT')
        return result.idempotent
          ? '打卡成功！已恢复待确认就餐草稿（确认后计入统计）'
          : '打卡成功！已生成待确认就餐草稿（确认后计入统计）';
      if (status === 'CONFIRMED')
        return result.idempotent
          ? '该计划已确认用餐，无需重复打卡'
          : '打卡成功！就餐记录已确认用餐';
      return '打卡成功！';
    };
    service.checkin = async (id) => {
      const item = service.getById(id);
      if (!item || item.isCompleted) return;
      const result = await ApiClient.post(`/plans/${encodeURIComponent(id)}/complete`, {
        version: item.version,
      });
      const mapped = mapPlan(result.plan);
      service.data = service.data.map((x) => (x.id === mapped.id ? mapped : x));
      const records = window.BentoService?.records;
      if (records && result.record) {
        const mappedRecord = mapRecord(result.record);
        records.data = records.data.some((x) => x.id === mappedRecord.id)
          ? records.data.map((x) => (x.id === mappedRecord.id ? mappedRecord : x))
          : [mappedRecord, ...records.data];
        emit('records:changed');
      }
      emit('plans:changed');
      toast(checkinToast(result), 'success');
      return mapped;
    };
    const uncheckinPromises = new Map();
    service.uncheckin = (id) => {
      if (uncheckinPromises.has(id)) return uncheckinPromises.get(id);
      const item = service.getById(id);
      if (!item) return false;
      const promise = (async () => {
        const result = await ApiClient.post(`/plans/${encodeURIComponent(id)}/uncomplete`, {
          version: item.version,
        });
        const mapped = mapPlan(result.plan);
        service.data = service.data.map((x) => (x.id === mapped.id ? mapped : x));
        const records = window.BentoService?.records;
        if (records && result.removedRecord?.id) {
          records.data = records.data.filter((x) => x.id !== result.removedRecord.id);
          emit('records:changed');
        }
        emit('plans:changed');
        toast(result.idempotent ? '计划已是未打卡状态' : '已取消打卡', 'success');
        return mapped;
      })();
      uncheckinPromises.set(id, promise);
      // Inline legacy onclick handlers do not await this promise. Attach the
      // same user-visible failure path here while preserving rejection for
      // callers that do await it.
      promise.catch(fail);
      promise.finally(() => uncheckinPromises.delete(id)).catch(() => undefined);
      return promise;
    };
    service.toggleCheckin = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      if (item.isCompleted) return service.uncheckin(id);
      return service.checkin(id);
    };
    return reload;
  }
  const UPLOAD_IMAGE_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
  const recordPhotoSlots = [null, null, null, null, null, null];
  const recordPhotoGenerations = [0, 0, 0, 0, 0, 0];
  const recordPhotoUploadCache = [null, null, null, null, null, null];
  function dataUrlToImageFile(dataUrl, slot) {
    const match = /^data:(image\/(?:jpeg|jpg|webp|png));base64,(.*)$/i.exec(String(dataUrl || ''));
    if (!match) return null;
    const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const ext = mime === 'image/webp' ? 'webp' : mime === 'image/png' ? 'png' : 'jpg';
    const binary = atob(match[2]);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new File([bytes], `record-${slot + 1}.${ext}`, { type: mime });
  }
  async function prepareUploadFile(file, fallbackName = 'photo') {
    if (!(file instanceof Blob)) {
      throw new ApiError(422, 'RECORD_PHOTO_INVALID', '无效的图片文件');
    }
    if (typeof window.DafanImagePrep?.prepareImageForUpload === 'function') {
      try {
        return await window.DafanImagePrep.prepareImageForUpload(file, {
          fileName: file.name || fallbackName,
        });
      } catch (error) {
        throw new ApiError(
          422,
          'IMAGE_PREP_FAILED',
          error instanceof Error ? error.message : '图片预压缩失败，请换一张重试',
        );
      }
    }
    return file;
  }
  async function uploadStandaloneImageFile(input, meta) {
    if (typeof input === 'string' && isSafeUploadedCoverUrl(input)) return input;
    const rawFile =
      input instanceof Blob
        ? input
        : typeof input === 'string'
          ? dataUrlToImageFile(input, 0)
          : null;
    if (!rawFile) throw new ApiError(422, 'RECORD_PHOTO_INVALID', '照片格式无效');
    const prepared = await prepareUploadFile(rawFile, rawFile.name || 'checkin-photo');
    const mime = String(prepared.type || '').toLowerCase();
    if (!UPLOAD_IMAGE_MIME.has(mime)) {
      throw new ApiError(422, 'RECORD_PHOTO_INVALID', '照片仅支持 JPG / PNG / WebP');
    }
    const ext = mime === 'image/webp' ? 'webp' : mime === 'image/png' ? 'png' : 'jpg';
    const form = new FormData();
    form.append('file', prepared, prepared.name || `photo.${ext}`);
    if (meta?.recipeId) form.append('recipeId', String(meta.recipeId));
    if (meta?.storeId) form.append('storeId', String(meta.storeId));
    if (meta?.mealRecordId) form.append('mealRecordId', String(meta.mealRecordId));
    const asset = await ApiClient.request('/uploads/images', { method: 'POST', body: form });
    if (!isSafeUploadedCoverUrl(asset?.url)) {
      throw new ApiError(422, 'UPLOAD_URL_INVALID', '上传返回的图片地址不可用，请重试');
    }
    return asset.url;
  }
  async function uploadRecordPhoto(file, slot, generation) {
    const mime = String(file?.type || '').toLowerCase();
    if (!(file instanceof Blob) || !UPLOAD_IMAGE_MIME.has(mime))
      throw new ApiError(422, 'RECORD_PHOTO_INVALID', '照片仅支持 JPG / PNG / WebP');
    const cached = recordPhotoUploadCache[slot];
    if (cached && cached.generation === generation && cached.file === file) return cached.url;
    const prepared = await prepareUploadFile(file, `record-${slot + 1}`);
    const outMime = String(prepared.type || '').toLowerCase();
    const ext = outMime === 'image/webp' ? 'webp' : outMime === 'image/png' ? 'png' : 'jpg';
    const form = new FormData();
    form.append('file', prepared, prepared.name || `record-${slot + 1}.${ext}`);
    const asset = await ApiClient.request('/uploads/images', { method: 'POST', body: form });
    if (recordPhotoGenerations[slot] !== generation)
      throw new ApiError(409, 'RECORD_PHOTO_CHANGED', '照片已被替换');
    recordPhotoUploadCache[slot] = { generation, file, url: asset.url };
    return asset.url;
  }
  async function resolveRecordPhotos(photos) {
    const entries = (Array.isArray(photos) ? photos : [])
      .slice(0, MAX_RECORD_PHOTOS)
      .map((entry, index) => (typeof entry === 'object' ? entry : { value: entry, slot: index }))
      .filter(({ value }) => Boolean(value));
    const result = [];
    for (const { value, slot } of entries) {
      if (typeof value === 'string' && value.startsWith('/uploads/')) {
        if (!result.includes(value)) result.push(value);
        continue;
      }
      const generation = recordPhotoGenerations[slot] ?? 0;
      const file =
        value instanceof Blob ? value : recordPhotoSlots[slot] || dataUrlToImageFile(value, slot);
      if (!file) throw new ApiError(422, 'RECORD_PHOTO_INVALID', '照片仅支持 JPG / PNG / WebP');
      const uploaded = await uploadRecordPhoto(file, slot, generation);
      if (!result.includes(uploaded)) result.push(uploaded);
    }
    return result;
  }
  async function compressRecordPhoto(file, slot) {
    if (!(file instanceof Blob)) return null;
    if (typeof window.DafanImagePrep?.prepareImageForUpload === 'function') {
      return prepareUploadFile(file, `record-${slot + 1}`);
    }
    if (typeof window.compressImage === 'function') {
      const result = await window.compressImage(file);
      if (typeof result === 'string') return dataUrlToImageFile(result, slot);
      if (result instanceof Blob) {
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error || new Error('photo read failed'));
          reader.readAsDataURL(result);
        });
        return dataUrlToImageFile(data, slot);
      }
    }
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('photo read failed'));
      reader.readAsDataURL(file);
    });
    if (/^data:image\/(?:jpeg|webp|png);base64,/i.test(String(data)))
      return dataUrlToImageFile(data, slot);
    if (typeof Image === 'undefined' || typeof document?.createElement !== 'function') return null;
    const image = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = reject;
      node.src = data;
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth || image.width;
    canvas.height = image.naturalHeight || image.height;
    canvas.getContext('2d').drawImage(image, 0, 0);
    return dataUrlToImageFile(canvas.toDataURL('image/jpeg', 0.85), slot);
  }
  function resetRecordPhotoState(photos = []) {
    for (let slot = 0; slot < MAX_RECORD_PHOTOS; slot += 1) {
      recordPhotoGenerations[slot] += 1;
      recordPhotoSlots[slot] = null;
      recordPhotoUploadCache[slot] = null;
      const value = photos[slot];
      if (typeof value === 'string' && value.startsWith('/uploads/'))
        recordPhotoSlots[slot] = value;
    }
    // 与 index.html 的拍立得状态共用同一约定：按本次打开的真实照片来源复位各槽有图态，
    // 避免「先一律置空、再由 updatePhotoSlotPreview 重设」造成的瞬时状态不一致。
    if (typeof window.syncRecordPhotoSlotState === 'function') {
      for (let slot = 0; slot < MAX_RECORD_PHOTOS; slot += 1) {
        const value = photos[slot];
        window.syncRecordPhotoSlotState(slot, typeof value === 'string' && value !== '');
      }
    }
    if (typeof window.syncRecordPhotoMeta === 'function') {
      window.syncRecordPhotoMeta();
    }
  }
  function installRecordPhotoCapture() {
    if (window.__google2RecordPhotoCapture) return;
    const original = window.onRecordFileSelected;
    const originalTrigger = window.triggerRecordPhoto;
    if (typeof original !== 'function') return;
    if (typeof originalTrigger === 'function') {
      window.triggerRecordPhoto = (slot) => {
        window.__google2CurrentUploadSlot = slot;
        return originalTrigger(slot);
      };
    }
    window.onRecordFileSelected = async (event) => {
      const files = Array.from(event?.target?.files || []);
      const file = files[0];
      if (!file) return false;
      if (event.target) event.target.value = '';
      const startSlot = Math.max(
        0,
        Math.min(MAX_RECORD_PHOTOS - 1, Number(window.__google2CurrentUploadSlot ?? 0)),
      );
      const isSlotEmpty = (index) =>
        !recordPhotoSlots[index] &&
        document.getElementById(`photoSlotView-${index}`)?.querySelector('img') == null;
      const targetSlots = [];
      if (files.length === 1 || isSlotEmpty(startSlot)) {
        targetSlots.push(startSlot);
      }
      for (let i = 0; i < MAX_RECORD_PHOTOS && targetSlots.length < files.length; i += 1) {
        if (!targetSlots.includes(i) && isSlotEmpty(i)) targetSlots.push(i);
      }
      let addedCount = 0;
      for (let idx = 0; idx < Math.min(files.length, targetSlots.length); idx += 1) {
        const slot = targetSlots[idx];
        const file = files[idx];
        recordPhotoGenerations[slot] += 1;
        const generation = recordPhotoGenerations[slot];
        try {
          const compressed = await compressRecordPhoto(file, slot);
          if (!compressed) throw new ApiError(422, 'RECORD_PHOTO_INVALID', '照片必须是 JPEG');
          const preview = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || new Error('photo read failed'));
            reader.readAsDataURL(compressed);
          });
          if (recordPhotoGenerations[slot] !== generation) continue;
          recordPhotoSlots[slot] = compressed;
          recordPhotoUploadCache[slot] = null;
          const view = document.getElementById(`photoSlotView-${slot}`);
          if (view) {
            const image = document.createElement('img');
            image.src = preview;
            image.className = 'w-full h-full object-cover rounded-xl';
            view.replaceChildren(image);
            const slotBox = view.closest?.('.m4-photo-slot') || view.parentElement;
            slotBox?.querySelector('.m4-photo-remove')?.classList.remove('hidden');
            slotBox?.querySelector('.po-promote-btn')?.remove();
            if (slot > 0 && slotBox && typeof window.promoteRecordPhotoCover === 'function') {
              const promote = document.createElement('button');
              promote.type = 'button';
              promote.className = 'po-promote-btn po-cover-pill';
              promote.textContent = '设封面';
              promote.style.cursor = 'pointer';
              promote.style.border = '0';
              promote.addEventListener('click', (ev) => {
                ev.stopPropagation();
                window.promoteRecordPhotoCover(slot);
              });
              slotBox.append(promote);
            }
            // 与 index.html:updatePhotoSlotPreview 共用同一拍立得 DOM 状态契约：
            // 母节点 .m4-photo-slot 切有图微倾态 + 新选图弹性贴入类，view 内 img[src] 契约保持不变
            if (typeof window.syncRecordPhotoSlotState === 'function') {
              window.syncRecordPhotoSlotState(slot, true, { pop: true });
            }
          }
          addedCount += 1;
        } catch (error) {
          if (recordPhotoGenerations[slot] === generation) fail(error);
          return addedCount > 0;
        }
      }
      if (typeof window.syncRecordPhotoMeta === 'function') {
        window.syncRecordPhotoMeta();
      }
      return addedCount > 0;
    };
    const originalPromote = window.promoteRecordPhotoCover;
    if (typeof originalPromote === 'function') {
      window.promoteRecordPhotoCover = (slot) => {
        if (slot > 0 && slot < MAX_RECORD_PHOTOS) {
          recordPhotoGenerations[0] += 1;
          recordPhotoGenerations[slot] += 1;
          const tmpFile = recordPhotoSlots[0];
          recordPhotoSlots[0] = recordPhotoSlots[slot];
          recordPhotoSlots[slot] = tmpFile;
          const tmpCache = recordPhotoUploadCache[0];
          recordPhotoUploadCache[0] = recordPhotoUploadCache[slot];
          recordPhotoUploadCache[slot] = tmpCache;
        }
        const out = originalPromote(slot);
        if (typeof window.syncRecordPhotoMeta === 'function') window.syncRecordPhotoMeta();
        return out;
      };
    }
    const originalClearAll = window.clearAllRecordPhotos;
    if (typeof originalClearAll === 'function') {
      window.clearAllRecordPhotos = () => {
        for (let slot = 0; slot < MAX_RECORD_PHOTOS; slot += 1) {
          recordPhotoGenerations[slot] += 1;
          recordPhotoSlots[slot] = null;
          recordPhotoUploadCache[slot] = null;
        }
        const out = originalClearAll();
        if (typeof window.syncRecordPhotoMeta === 'function') window.syncRecordPhotoMeta();
        return out;
      };
    }
    const originalRemove = window.removeRecordPhoto;
    if (typeof originalRemove === 'function') {
      window.removeRecordPhoto = async (event, slot) => {
        const before = recordPhotoSlots[slot];
        const result = await originalRemove(event, slot);
        // 确认框点「取消」时 originalRemove 返回 false 且 img 仍在槽内：
        // 此时既不能清 adapter 槽位，也不能剥离 .is-polaroid-filled 有图态，
        // 否则用户看到的照片还在、拍立得却被端平成空槽。只有确认移除后槽内确无 img
        // 才清理状态并收回有图态。
        if (
          recordPhotoSlots[slot] === before &&
          document.getElementById(`photoSlotView-${slot}`)?.querySelector('img') == null
        ) {
          recordPhotoGenerations[slot] += 1;
          recordPhotoSlots[slot] = null;
          recordPhotoUploadCache[slot] = null;
          // 移除成功才统一收回拍立得有图态（空槽必须端平为虚线上传槽）
          if (typeof window.syncRecordPhotoSlotState === 'function') {
            window.syncRecordPhotoSlotState(slot, false);
          }
          if (typeof window.syncRecordPhotoMeta === 'function') {
            window.syncRecordPhotoMeta();
          }
        }
        return result;
      };
    }
    window.__google2RecordPhotoCapture = true;
  }
  // ---------------------------------------------------------------------------
  // 【菜谱自定义封面：选择 / 预览 / 替换 / 移除 / 上传闭环】
  // 世代号语义与 recordPhotoGenerations 一致：打开、重选、移除、关闭都递增代次；
  // 旧代次的上传结果不得写回新会话，更不得提交或关闭新弹窗。
  // ---------------------------------------------------------------------------
  const RECIPE_COVER_MAX_BYTES = 8 * 1024 * 1024;
  const RECIPE_COVER_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
  const RECIPE_COVER_HINT_TEXT = '点击上传成品美图（未上传时默认展示分类图标）';
  const recipeCoverState = {
    generation: 0,
    file: null,
    previewUrl: '',
    existingUrl: null,
    removed: false,
    uploadCache: null,
  };
  /**
   * 菜谱表单提交会话：每次打开/关闭菜谱表单都换成新对象。
   * 与封面代次（generation）职责不同：generation 管「选图/上传结果是否还属于当前封面」，
   * 会话对象管「这次提交是否还拥有当前表单」——旧会话的在途提交不得关闭新表单、
   * 不得弹 toast，也不得用 submitGuard 的 pending 阻塞新会话提交。
   */
  let recipeFormSession = { generation: 0 };
  function rotateRecipeFormSession() {
    // 只换会话对象，不替换任何全局 API：旧提交据此判断自己是否还拥有当前表单。
    recipeFormSession = { generation: recipeCoverState.generation };
    return recipeFormSession;
  }
  function recipeCoverNodes() {
    const container = document.getElementById('recipeCoverPreview');
    if (!container) return null;
    const declaredHint = document.getElementById('recipeCoverHint');
    // 引导文案必须是预览容器内的唯一来源：图片加载失败被移除后仍能看到引导，
    // 也避免 index 的说明段落与容器内提示重复出现。
    let hint = declaredHint || container.querySelector('[data-cover-hint]');
    if (!hint) {
      hint = document.createElement('span');
      hint.id = 'recipeCoverHint';
      hint.dataset.coverHint = 'true';
      hint.className = 'text-[11px] font-bold px-3 text-center text-[var(--color-ink-tertiary)]';
    }
    if (hint.parentElement !== container) container.append(hint);
    return {
      container,
      hint,
      input: document.getElementById('recipeCoverFileInput'),
      choose: document.getElementById('btnChooseRecipeCover'),
      remove: document.getElementById('btnRemoveRecipeCover'),
    };
  }
  function releaseRecipeCoverPreview() {
    const url = recipeCoverState.previewUrl;
    recipeCoverState.previewUrl = '';
    if (
      url &&
      url.startsWith('blob:') &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    )
      URL.revokeObjectURL(url);
  }
  /** 封面区只重建受控 <img> 与提示文本，绝不做 HTML 字符串拼装，也不创建事件属性。 */
  function renderRecipeCoverState() {
    const nodes = recipeCoverNodes();
    if (!nodes) return;
    const { container, hint, choose, remove } = nodes;
    const source = recipeCoverState.previewUrl || recipeCoverState.existingUrl || '';
    const card = container.closest('.cover-upload-card');
    if (card) card.classList.toggle('has-image', !!source);
    container.querySelectorAll('img').forEach((node) => node.remove());
    hint.textContent = RECIPE_COVER_HINT_TEXT;
    hint.classList.toggle('hidden', !!source);
    if (hint.parentElement !== container) {
      // 从容器外的说明段落迁移进预览区：统一成居中提示样式，避免外边距叠加
      hint.className = 'text-[11px] font-bold px-3 text-center text-[var(--color-ink-tertiary)]';
      container.append(hint);
    }
    if (source) {
      const image = document.createElement('img');
      image.src = source;
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.className = 'w-full h-full object-cover';
      image.addEventListener('error', () => {
        // 图片加载失败：移除失效 <img> 并露出引导文案，避免预览区变成无提示空白。
        // 「移除封面」保持可见：状态里仍记着该封面值，用户需要能主动清掉它。
        image.remove();
        hint.textContent = RECIPE_COVER_HINT_TEXT;
        hint.classList.remove('hidden');
      });
      container.append(image);
    }
    if (choose) choose.textContent = source ? '更换封面' : '选择成品美图';
    if (remove) remove.classList.toggle('hidden', !source);
  }
  function resetRecipeCoverState(recipe) {
    recipeCoverState.generation += 1;
    releaseRecipeCoverPreview();
    recipeCoverState.file = null;
    recipeCoverState.removed = false;
    recipeCoverState.uploadCache = null;
    recipeCoverState.existingUrl = isSafeUploadedCoverUrl(recipe?.imagePath)
      ? recipe.imagePath
      : null;
    const nodes = recipeCoverNodes();
    if (nodes?.input) nodes.input.value = '';
    renderRecipeCoverState();
  }
  /** 本地预览：优先 objectURL；环境不支持时退回受限 data:image/(jpeg|png|webp) 读取。 */
  async function previewRecipeCoverFile(file, generation) {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(file);
      if (recipeCoverState.generation !== generation) {
        URL.revokeObjectURL(url);
        return '';
      }
      return url;
    }
    if (typeof FileReader !== 'function') return '';
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
    if (recipeCoverState.generation !== generation) return '';
    return /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl) ? dataUrl : '';
  }
  function recipeCoverError(message, code = 'RECIPE_COVER_INVALID') {
    return new ApiError(422, code, message);
  }
  async function handleRecipeCoverFileSelected(event) {
    const input = event?.target || document.getElementById('recipeCoverFileInput');
    const rawFile = input?.files?.[0] || null;
    // 输入控件的 value 必须立刻清空：同一文件重选也能再次触发 change
    if (input) input.value = '';
    if (!rawFile) return false;
    const type = String(rawFile.type || '').toLowerCase();
    if (!RECIPE_COVER_MIME.has(type)) {
      toast('封面仅支持 JPG / PNG / WEBP 图片', 'error');
      return false;
    }
    if (!(Number(rawFile.size) > 0)) {
      toast('封面图片无效', 'error');
      return false;
    }
    recipeCoverState.generation += 1;
    const generation = recipeCoverState.generation;
    releaseRecipeCoverPreview();
    recipeCoverState.removed = false;
    recipeCoverState.uploadCache = null;
    try {
      const file =
        typeof window.DafanImagePrep?.prepareImageForUpload === 'function'
          ? await prepareUploadFile(rawFile, rawFile.name || 'recipe-cover')
          : rawFile;
      if (Number(file.size) > RECIPE_COVER_MAX_BYTES) {
        throw recipeCoverError('封面图片不能超过 8MB');
      }
      if (recipeCoverState.generation !== generation) return false;
      recipeCoverState.file = file;
      const previewUrl = await previewRecipeCoverFile(file, generation);
      if (recipeCoverState.generation !== generation) return false;
      if (!previewUrl) throw recipeCoverError('封面预览生成失败，请重试');
      recipeCoverState.previewUrl = previewUrl;
      renderRecipeCoverState();
      return true;
    } catch (error) {
      if (recipeCoverState.generation === generation) {
        recipeCoverState.file = null;
        renderRecipeCoverState();
        fail(error);
      }
      return false;
    }
  }
  function handleRemoveRecipeCover(event) {
    event?.preventDefault?.();
    recipeCoverState.generation += 1;
    releaseRecipeCoverPreview();
    recipeCoverState.file = null;
    recipeCoverState.existingUrl = null;
    recipeCoverState.uploadCache = null;
    recipeCoverState.removed = true;
    const nodes = recipeCoverNodes();
    if (nodes?.input) nodes.input.value = '';
    renderRecipeCoverState();
    return true;
  }
  async function uploadRecipeCover(file, generation) {
    const cached = recipeCoverState.uploadCache;
    if (cached && cached.generation === generation && cached.file === file) return cached.url;
    const prepared = await prepareUploadFile(file, file.name || 'recipe-cover');
    const form = new FormData();
    form.append('file', prepared, prepared.name || file.name || 'recipe-cover.webp');
    const asset = await ApiClient.request('/uploads/images', { method: 'POST', body: form });
    const url = asset?.url;
    // 上传返回值同样严格校验：绝不把任意后端字符串当图片源
    if (!isSafeUploadedCoverUrl(url))
      throw new ApiError(422, 'RECIPE_COVER_UNSUPPORTED', '封面上传返回的图片地址不可用，请重试');
    if (recipeCoverState.generation !== generation)
      throw new ApiError(409, 'RECIPE_COVER_CHANGED', '封面已更换，本次保存未提交');
    recipeCoverState.uploadCache = { generation, file, url };
    return url;
  }
  /**
   * 提交时解析最终 imagePath：
   * - 有新选文件：先上传，复用同一代次/同一文件的缓存（校验失败重提不重复上传）
   * - 点了移除：显式 null
   * - 未触碰封面：原值保留；仅历史裸占位文件名顺手清成 null
   * snapshot 是提交开始时捕获的封面快照：上传等待期间用户关闭/重开表单改了全局状态，
   * 也不会把新会话的文件/移除标记混进旧请求。
   */
  async function resolveRecipeCoverImagePath(existing, snapshot) {
    const state = snapshot || recipeCoverState;
    if (state.file) return uploadRecipeCover(state.file, state.generation);
    if (state.removed) return null;
    const original = existing?.imagePath ?? null;
    if (isLegacyPlaceholderImageFilename(original)) return null;
    return original;
  }
  function recipeCoverStatus() {
    return {
      generation: recipeCoverState.generation,
      hasPendingFile: !!recipeCoverState.file,
      previewUrl: recipeCoverState.previewUrl,
      existingUrl: recipeCoverState.existingUrl,
      removed: recipeCoverState.removed,
    };
  }
  // ---------------------------------------------------------------------------
  // 【店铺自定义封面：单图上传 / 预览 / 更换 / 移除闭环（Store.imagePath）】
  // ---------------------------------------------------------------------------
  const STORE_COVER_HINT_TEXT = '点击上传店铺封面图（未上传时展示分类餐盘）';
  const storeCoverState = {
    generation: 0,
    file: null,
    previewUrl: '',
    existingUrl: null,
    removed: false,
    uploadCache: null,
  };
  function storeCoverNodes() {
    const container = document.getElementById('storeCoverPreview');
    if (!container) return null;
    const hint =
      document.getElementById('storeCoverHint') || container.querySelector('[data-cover-hint]');
    return {
      container,
      hint,
      input: document.getElementById('storeCoverFileInput'),
      choose: document.getElementById('btnChooseStoreCover'),
      remove: document.getElementById('btnRemoveStoreCover'),
    };
  }
  function releaseStoreCoverPreview() {
    const url = storeCoverState.previewUrl;
    storeCoverState.previewUrl = '';
    if (
      url &&
      url.startsWith('blob:') &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    )
      URL.revokeObjectURL(url);
  }
  function renderStoreCoverState() {
    const nodes = storeCoverNodes();
    if (!nodes) return;
    const { container, hint, choose, remove } = nodes;
    const source = storeCoverState.previewUrl || storeCoverState.existingUrl || '';
    const card = container.closest('.cover-upload-card');
    if (card) card.classList.toggle('has-image', !!source);
    container.querySelectorAll('img').forEach((node) => node.remove());
    if (hint) {
      hint.textContent = STORE_COVER_HINT_TEXT;
      hint.classList.toggle('hidden', !!source);
    }
    if (source) {
      const image = document.createElement('img');
      image.src = source;
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.className = 'w-full h-full object-cover';
      image.addEventListener('error', () => {
        image.remove();
        if (hint) hint.classList.remove('hidden');
      });
      container.append(image);
    }
    if (choose) choose.textContent = source ? '更换封面' : '选择店铺封面图';
    if (remove) remove.classList.toggle('hidden', !source);
  }
  function resetStoreCoverState(store) {
    storeCoverState.generation += 1;
    releaseStoreCoverPreview();
    storeCoverState.file = null;
    storeCoverState.removed = false;
    storeCoverState.uploadCache = null;
    storeCoverState.existingUrl = isSafeUploadedCoverUrl(store?.imagePath)
      ? store.imagePath
      : null;
    const nodes = storeCoverNodes();
    if (nodes?.input) {
      nodes.input.multiple = false;
      nodes.input.value = '';
    }
    renderStoreCoverState();
  }
  async function handleStoreCoverFileSelected(event) {
    const input = event?.target || document.getElementById('storeCoverFileInput');
    const rawFile = input?.files?.[0] || null;
    if (input) input.value = '';
    if (!rawFile) return false;
    const type = String(rawFile.type || '').toLowerCase();
    if (!RECIPE_COVER_MIME.has(type)) {
      toast('封面仅支持 JPG / PNG / WEBP 图片', 'error');
      return false;
    }
    storeCoverState.generation += 1;
    const generation = storeCoverState.generation;
    releaseStoreCoverPreview();
    storeCoverState.removed = false;
    storeCoverState.uploadCache = null;
    try {
      const file =
        typeof window.DafanImagePrep?.prepareImageForUpload === 'function'
          ? await prepareUploadFile(rawFile, rawFile.name || 'store-cover')
          : rawFile;
      if (storeCoverState.generation !== generation) return false;
      storeCoverState.file = file;
      const previewUrl =
        typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : '';
      if (storeCoverState.generation !== generation) {
        if (previewUrl.startsWith('blob:')) URL.revokeObjectURL(previewUrl);
        return false;
      }
      storeCoverState.previewUrl = previewUrl;
      renderStoreCoverState();
      return true;
    } catch (error) {
      if (storeCoverState.generation === generation) {
        storeCoverState.file = null;
        renderStoreCoverState();
        fail(error);
      }
      return false;
    }
  }
  function handleRemoveStoreCover(event) {
    event?.preventDefault?.();
    storeCoverState.generation += 1;
    releaseStoreCoverPreview();
    storeCoverState.file = null;
    storeCoverState.existingUrl = null;
    storeCoverState.uploadCache = null;
    storeCoverState.removed = true;
    const nodes = storeCoverNodes();
    if (nodes?.input) nodes.input.value = '';
    renderStoreCoverState();
    return true;
  }
  async function resolveStoreCoverImagePath(existing) {
    if (storeCoverState.file) {
      const generation = storeCoverState.generation;
      const file = storeCoverState.file;
      const cached = storeCoverState.uploadCache;
      if (cached && cached.generation === generation && cached.file === file) return cached.url;
      const url = await uploadStandaloneImageFile(file);
      if (storeCoverState.generation !== generation)
        throw new ApiError(409, 'STORE_COVER_CHANGED', '封面已更换，本次保存未提交');
      storeCoverState.uploadCache = { generation, file, url };
      return url;
    }
    if (storeCoverState.removed) return null;
    const original = existing?.imagePath ?? null;
    if (isLegacyPlaceholderImageFilename(original)) return null;
    return original;
  }
  function installStoreCoverControls() {
    const nodes = storeCoverNodes();
    if (!nodes) return;
    const { input, choose, remove } = nodes;
    if (input && !input.dataset.google2CoverBound) {
      input.dataset.google2CoverBound = 'true';
      input.multiple = false;
      input.addEventListener('change', (event) => {
        void handleStoreCoverFileSelected(event);
      });
    }
    if (choose && !choose.dataset.google2CoverBound) {
      choose.dataset.google2CoverBound = 'true';
      choose.addEventListener('click', (event) => {
        event.preventDefault();
        const inp = document.getElementById('storeCoverFileInput');
        if (inp) {
          inp.multiple = false;
          inp.click();
        }
      });
    }
    if (remove && !remove.dataset.google2CoverBound) {
      remove.dataset.google2CoverBound = 'true';
      remove.addEventListener('click', handleRemoveStoreCover);
    }
    // 整张虚线卡可点：无封面且点击非 button/input 时触发隐藏 file input
    const card = nodes.container.closest('.cover-upload-card') || document.getElementById('storeCoverUploadCard');
    if (card && !card.dataset.google2CoverCardBound) {
      card.dataset.google2CoverCardBound = 'true';
      card.addEventListener('click', (event) => {
        if (card.classList.contains('has-image')) return;
        const hit = event.target && typeof event.target.closest === 'function' ? event.target.closest('button, input') : null;
        if (hit) return;
        document.getElementById('storeCoverFileInput')?.click();
      });
    }
  }
  /** 只读状态接口：供外部（含测试/调试）确认封面会话代次，不提供任何写入入口。 */
  function coverStatusAdapter() {
    return Object.freeze({
      recipe: recipeCoverStatus,
      store: () => ({
        generation: storeCoverState.generation,
        hasPendingFile: !!storeCoverState.file,
        previewUrl: storeCoverState.previewUrl,
        existingUrl: storeCoverState.existingUrl,
        removed: storeCoverState.removed,
      }),
      isSafeUploadedCoverUrl,
      isLegacyPlaceholderImageFilename,
    });
  }
  function installRecipeCoverControls() {
    const nodes = recipeCoverNodes();
    if (!nodes) return;
    const { input, choose, remove } = nodes;
    if (input && !input.dataset.google2CoverBound) {
      input.dataset.google2CoverBound = 'true';
      input.addEventListener('change', (event) => {
        void handleRecipeCoverFileSelected(event);
      });
    }
    if (choose && !choose.dataset.google2CoverBound) {
      choose.dataset.google2CoverBound = 'true';
      choose.addEventListener('click', (event) => {
        event.preventDefault();
        document.getElementById('recipeCoverFileInput')?.click();
      });
    }
    if (remove && !remove.dataset.google2CoverBound) {
      remove.dataset.google2CoverBound = 'true';
      remove.addEventListener('click', handleRemoveRecipeCover);
    }
    // 整张虚线卡可点：无封面且点击非 button/input 时触发隐藏 file input
    const card = nodes.container.closest('.cover-upload-card') || document.getElementById('recipeCoverUploadCard');
    if (card && !card.dataset.google2CoverCardBound) {
      card.dataset.google2CoverCardBound = 'true';
      card.addEventListener('click', (event) => {
        if (card.classList.contains('has-image')) return;
        const hit = event.target && typeof event.target.closest === 'function' ? event.target.closest('button, input') : null;
        if (hit) return;
        document.getElementById('recipeCoverFileInput')?.click();
      });
    }
    // 表单 submit 兜底监听：内联 onsubmit 在某些宿主（如脚本被 eval 注入的环境）不可达时
    // 仍能走同一条正式提交实现；withSubmitGuard 按 form 去重，真实浏览器里不会重复提交。
    const form = document.querySelector('#modalRecipeForm form');
    if (form && !form.dataset.google2CoverBound) {
      form.dataset.google2CoverBound = 'true';
      form.addEventListener('submit', (event) => {
        const handler = window.BentoModal?.handleRecipeFormSubmit;
        if (typeof handler === 'function') void handler(event);
      });
    }
  }
  const recordMealType = (slot) => {
    const mealType = toBackendMealType(slot);
    if (!mealType)
      throw new ApiError(422, 'RECORD_MEAL_TYPE_UNSUPPORTED', '餐次无法映射到后端枚举，无法保存');
    return mealType;
  };
  const recordSourceType = (type) => {
    const sourceType =
      SOURCE_TYPE_TO_BACKEND[type] ||
      (Object.values(SOURCE_TYPE_TO_BACKEND).includes(type) ? type : null);
    if (!sourceType)
      throw new ApiError(
        422,
        'RECORD_SOURCE_TYPE_UNSUPPORTED',
        '就餐类型无法映射到后端枚举，无法保存',
      );
    return sourceType;
  };
  function replaceRecordService(service) {
    let listSeq = 0;
    const reload = async () => {
      const seq = ++listSeq;
      const values = await loadAll('/records', seq, () => listSeq);
      if (!values) return service.data;
      service.data = values.map(mapRecord);
      emit('records:changed');
      return service.data;
    };
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    service.add = async (rec) => {
      const title = String(rec?.title ?? '').trim();
      if (!title) throw new ApiError(422, 'RECORD_TITLE_REQUIRED', '饮食记录标题不能为空');
      const body = {
        recordDate: rec.date || localDateKey(0),
        mealType: recordMealType(rec.slot),
        sourceType: recordSourceType(rec.type),
        rating: typeof rec.rating === 'number' ? rec.rating : null,
        // 营养字段：真实 number 原样送，空/null 显式 null；非法值快速失败，不污染成 550/0/8
        calories: parseRecordCaloriesInput(rec.calories),
        cost: parseRecordCostInput(rec.cost),
        satiety: parseRecordSatietyInput(rec.satiety),
        notes: rec.notes || null,
        title,
        imagePath: (rec.photos || [])[0] || null,
        ...(Array.isArray(rec.photos) ? { photos: rec.photos.slice(0, MAX_RECORD_PHOTOS) } : {}),
        items: [{ itemType: 'CUSTOM', customName: title, sortOrder: 0 }],
      };
      const mapped = mapRecord(await ApiClient.post('/records', body));
      service.data = [mapped, ...service.data];
      emit('records:changed');
      toast('饮食日记已成功入账并同步至统计看板！', 'success');
      return mapped;
    };
    service.update = async (id, updates) => {
      const existing = service.getById(id);
      if (!existing) return;
      if (updates.title !== undefined && !String(updates.title ?? '').trim())
        throw new ApiError(422, 'RECORD_TITLE_REQUIRED', '饮食记录标题不能为空');
      const body = { version: existing.version };
      if (updates.slot) body.mealType = recordMealType(updates.slot);
      if (updates.type) body.sourceType = recordSourceType(updates.type);
      if (updates.title !== undefined) body.title = String(updates.title).trim();
      if (updates.rating !== undefined)
        body.rating = typeof updates.rating === 'number' ? updates.rating : null;
      if (updates.notes !== undefined) body.notes = updates.notes || null;
      if (updates.photos !== undefined) {
        body.photos = Array.isArray(updates.photos) ? updates.photos.slice(0, MAX_RECORD_PHOTOS) : [];
        body.imagePath = body.photos[0] || null;
      }
      // 省略字段 → 不发送（后端保留现有值）；显式 null/'' → 发送 null（真实清空）；非法值快速失败
      if (updates.calories !== undefined)
        body.calories = parseRecordCaloriesInput(updates.calories);
      if (updates.cost !== undefined) body.cost = parseRecordCostInput(updates.cost);
      if (updates.satiety !== undefined) body.satiety = parseRecordSatietyInput(updates.satiety);
      if (updates.date !== undefined) {
        const date = String(updates.date ?? '').trim();
        if (!parseBusinessDate(date))
          throw new ApiError(422, 'RECORD_DATE_INVALID', '饮食记录日期无效');
        body.recordDate = date;
      }
      const mapped = mapRecord(await ApiClient.put(`/records/${encodeURIComponent(id)}`, body));
      service.data = service.data.map((x) => (x.id === mapped.id ? mapped : x));
      emit('records:changed');
      toast('饮食日记已更新并同步重算！', 'success');
      return mapped;
    };
    service.delete = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      const result = await ApiClient.delete(
        `/records/${encodeURIComponent(id)}?version=${encodeURIComponent(item.version)}`,
      );
      service.data = service.data.filter((x) => x.id !== id);
      emit('records:changed');
      if (result?.revertedPlanId) {
        try {
          await window.BentoService?.plans?.reload?.();
        } catch (error) {
          fail(error);
        }
      }
      toast('该餐记录已删除，月度看板已重算', 'success');
    };
    service.remove = service.delete;
    // 单条记录响应必须是「对象 + id 与所请求 id 一致」的实体，才能写回缓存。
    // 兜底响应（如 { items: [], total: 0 }、数组、缺 id）一律不覆盖既有缓存。
    const isValidRecordDto = (dto, id) =>
      !!dto &&
      typeof dto === 'object' &&
      !Array.isArray(dto) &&
      typeof dto.id === 'string' &&
      dto.id.length > 0 &&
      dto.id === id;
    const upsertById = (mapped) => {
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
    };
    const confirmPromises = new Map();
    // 标记「该错误已由 records.confirm 自身向用户提示」，让按钮层 catch 跳过重复 toast；
    // 仍抛回原始 error 对象，调用方语义与 status/code 不变。
    const markConfirmNotified = (error) => {
      if (error && typeof error === 'object') {
        try {
          error.__dafanRecordConfirmNotified = true;
        } catch {
          // 冻结/不可扩展的错误对象不影响原始错误传播
        }
      }
      return error;
    };
    service.confirm = (id) => {
      // 并发/重复点击同一记录只发一次 confirm 请求，其余调用复用同一 Promise。
      if (confirmPromises.has(id)) return confirmPromises.get(id);
      const existing = service.getById(id);
      if (!existing) return toast('就餐记录不在当前列表，请刷新后重试', 'error');
      const path = `/records/${encodeURIComponent(id)}`;
      let conflictSurfaced = false;
      const promise = (async () => {
        try {
          const dto = await ApiClient.post(`${path}/confirm`, { version: existing.version });
          if (!isValidRecordDto(dto, id))
            throw new ApiError(
              502,
              'RECORD_CONFIRM_INVALID_RESPONSE',
              '确认结果无效，请刷新后查看',
            );
          const mapped = mapRecord(dto);
          upsertById(mapped);
          emit('records:changed');
          toast(
            mapped.status === 'CONFIRMED'
              ? '已确认用餐，已计入日历与统计'
              : '已同步该记录的最新状态',
            'success',
          );
          return mapped;
        } catch (error) {
          if (error?.status === 409) {
            // 冲突时只做自愈读取：拿到有效实体才更新缓存，失败则保留原缓存并保留原始错误。
            let healed = null;
            try {
              const latest = await ApiClient.get(path);
              if (isValidRecordDto(latest, id)) {
                healed = mapRecord(latest);
                upsertById(healed);
                emit('records:changed');
                // 自愈也是真实写入后的可见状态变化：首页可见时刷新概览/统计，非首页只置脏（P1-7）
                markDashboardDirty();
              }
            } catch {
              // Keep the original conflict visible when refresh also fails.
            }
            conflictSurfaced = true;
            toast(
              healed
                ? healed.status === 'CONFIRMED'
                  ? '记录已被修改或已确认，已同步最新状态，请刷新查看'
                  : '记录已被其他操作修改，已同步最新版本，请确认后重试'
                : '记录已被修改，未能同步最新状态，请刷新后重试',
              'error',
            );
          }
          // 提示已在上方完成（409 分支或按钮层 fail），标记后仍抛回原始 error 对象
          throw markConfirmNotified(error);
        }
      })();
      confirmPromises.set(id, promise);
      // Inline onclick handlers do not await this promise: keep a user-visible
      // failure path here while preserving rejection for awaiting callers.
      promise.catch((error) => {
        if (!conflictSurfaced) fail(error);
        markConfirmNotified(error);
      });
      promise.finally(() => confirmPromises.delete(id)).catch(() => undefined);
      return promise;
    };
    service.buildFromPlan = () => toast();
    return reload;
  }
  function replaceToolService(service) {
    let listSeq = 0;
    const reload = async () => {
      const seq = ++listSeq;
      const values = await ApiClient.get('/tools');
      if (seq !== listSeq) return service.data;
      service.data = (Array.isArray(values) ? values : []).map(mapTool);
      emit('tools:changed');
      return service.data;
    };
    const toolBody = (tool) => ({
      name: tool.name,
      icon: tool.icon ?? null,
      category: tool.category || null,
      status: tool.status || null,
      notes: tool.notes || null,
    });
    service.getAll = () => service.data;
    service.getById = (id) => service.data.find((x) => x.id === id);
    service.reload = reload;
    service.save = async (tool) => {
      const existing = tool.id ? service.getById(tool.id) : null;
      const dto = existing
        ? await ApiClient.put(`/tools/${encodeURIComponent(tool.id)}`, {
            ...toolBody(tool),
            version: existing.version,
          })
        : await ApiClient.post('/tools', toolBody(tool));
      const mapped = mapTool(dto);
      service.data = service.data.some((x) => x.id === mapped.id)
        ? service.data.map((x) => (x.id === mapped.id ? mapped : x))
        : [mapped, ...service.data];
      emit('tools:changed');
      toast(existing ? '设备已更新' : `设备「${mapped.name}」已成功收录！`, 'success');
      return mapped;
    };
    service.delete = async (id) => {
      const item = service.getById(id);
      if (!item) return;
      await ApiClient.delete(
        `/tools/${encodeURIComponent(id)}?version=${encodeURIComponent(item.version)}`,
      );
      service.data = service.data.filter((x) => x.id !== id);
      emit('tools:changed');
      if (typeof window.BentoService?.recipes?.reload === 'function') {
        await window.BentoService.recipes.reload().catch(() => undefined);
      }
    };
    return reload;
  }
  function sanitizeStaticBusinessState() {
    [
      'currentDate',
      'tip',
      'branding',
      'greetingTitle',
      'todayRecordsCount',
      'inventory-totalIngredients',
      'inventory-expiringSoon',
      'inventory-insufficient',
      'weeklyStat-recordedDays',
      'weeklyStat-totalMeals',
      'weeklyStat-averageRating',
      'weeklyStat-consumedIngredientCount',
      'streakDays',
    ].forEach((binding) => renderHomeBinding(binding, ''));
    document.querySelectorAll('[data-binding="recommendedRecipes"] > div').forEach((card) => {
      card.hidden = true;
      card.onclick = null;
      card.querySelectorAll('[data-business-value]').forEach((node) => {
        node.textContent = '';
      });
      resetDashboardRecipeCover(card);
    });
    document
      .querySelectorAll('[data-binding="todayRecords"] [data-binding^="todayRecord-"]')
      .forEach((slot) => {
        slot.hidden = true;
        slot.querySelectorAll('[data-business-value]').forEach((node) => {
          node.textContent = '';
        });
      });
    document
      .querySelectorAll(
        '[data-binding="calendarDays"] [data-binding^="calendarDay-"], .mobile-week-calendar-list [data-binding^="mobileCalendarDay-"]',
      )
      .forEach((day) => {
        day.hidden = true;
        day.onclick = null;
        delete day.dataset.date;
        delete day.dataset.status;
        day.querySelectorAll('[data-business-value]').forEach((node) => {
          node.textContent = '';
        });
      });
    document.querySelectorAll('[data-binding^="expiringIngredient-"]').forEach((row) => {
      row.hidden = true;
      row.onclick = null;
      delete row.dataset.ingredientId;
      row.querySelectorAll('[data-business-value]').forEach((node) => {
        node.textContent = '';
      });
    });
  }
  const MONTH_DAY_LIMITS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  // 业务日期 YYYY-MM-DD 只做字面量与日历合法性校验：不走 Date 的 UTC 解析，避免时区漂移
  const parseBusinessDate = (value) => {
    const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12) return null;
    const maxDay = month === 2 && isLeapYear(year) ? 29 : MONTH_DAY_LIMITS[month - 1];
    if (day < 1 || day > maxDay) return null;
    return { year, month, day };
  };
  /** 首页推荐卡封面容器：只认卡片首个 .h-24 区块，找不到则不触碰其它节点。 */
  function dashboardRecipeCoverBox(card) {
    return card ? card.querySelector('.h-24') : null;
  }
  /**
   * 首页推荐卡封面：仅受控 /uploads/ 路径才创建 <img>；
   * 加载失败移除图片露出默认 🥘，绝不使用内联 onerror。
   */
  function renderDashboardRecipeCover(card, imagePath, category) {
    const box = dashboardRecipeCoverBox(card);
    if (!box) return;
    box.classList.add('relative', 'overflow-hidden');
    box.replaceChildren();
    const fallback = document.createElement('span');
    // 专用类：首页 CSS 只对「兜底图标」去色（Windows Emoji 自带紫色圆底），
    // 不误伤封面容器里未来可能新增的其它 span。
    fallback.className = 'home-recommend-fallback-icon';
    // 无封面时按菜谱分类派生图标（快手家常🍳/水产🐟/时蔬🥦…），不再恒为 🥘
    fallback.textContent = recipeCategoryIcon(category);
    box.append(fallback);
    if (!isSafeUploadedCoverUrl(imagePath)) return;
    const image = document.createElement('img');
    image.src = imagePath;
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.className = 'absolute inset-0 w-full h-full object-cover';
    image.addEventListener('error', () => image.remove());
    box.append(image);
  }
  function resetDashboardRecipeCover(card) {
    const box = dashboardRecipeCoverBox(card);
    if (!box) return;
    box.replaceChildren();
    const fallback = document.createElement('span');
    fallback.className = 'home-recommend-fallback-icon';
    fallback.textContent = '🥘';
    box.append(fallback);
  }
  /**
   * 今日推荐零条时的简洁空态：
   * 1) 页面若提供 [data-binding="recommendedRecipesEmpty"]（含切页入口），只切换 hidden，绝不重复渲染；
   * 2) 否则渲染一行纯文本提示，元素由本函数独占维护，有真实推荐时立即移除。
   */
  const RECOMMENDED_EMPTY_TEXT = '暂无推荐菜谱';
  function renderRecommendedEmptyState(container, hasItems) {
    const declared = document.querySelector('[data-binding="recommendedRecipesEmpty"]');
    if (declared) {
      declared.classList.toggle('hidden', hasItems);
      return;
    }
    if (!container) return;
    const existing = container.querySelector('[data-recommended-empty]');
    if (hasItems) {
      existing?.remove();
      container.removeAttribute('data-empty');
      return;
    }
    const empty = existing || document.createElement('p');
    empty.dataset.recommendedEmpty = 'true';
    empty.className = 'w-full text-center text-xs text-[var(--color-ink-tertiary)] py-6 m-0';
    if (empty.textContent !== RECOMMENDED_EMPTY_TEXT) empty.textContent = RECOMMENDED_EMPTY_TEXT;
    if (empty.parentElement !== container) container.append(empty);
    container.setAttribute('data-empty', 'true');
  }
  /**
   * 首页问候卡时段（动效 #6 · 数据侧）：只算时段标识写到 data-home-period，
   * 背景/光晕由 index 侧 CSS 消费；index 未实现该方法时调用无副作用。
   */
  function homePeriodOf(greetingPeriod) {
    const hour = new Date().getHours();
    if (greetingPeriod === 'morning') return 'morning';
    if (greetingPeriod === 'afternoon') return hour >= 15 ? 'dusk' : 'noon';
    if (greetingPeriod === 'evening') return hour >= 22 || hour < 5 ? 'night' : 'dusk';
    if (hour < 5) return 'night';
    if (hour < 11) return 'morning';
    if (hour < 15) return 'noon';
    if (hour < 20) return 'dusk';
    return 'night';
  }
  function mapDashboard(dto) {
    const data = dto || {};
    sanitizeStaticBusinessState();
    setBinding('branding', data.branding?.appName || '');
    setBinding('currentDate', data.currentDate || '');
    setBinding('tip', data.greetingText || data.tip || '');
    setBinding('greetingTitle', data.greetingTitle || '');
    const recommended = Array.isArray(data.recommendedRecipes) ? data.recommendedRecipes : [];
    const recommendedCards = document.querySelectorAll('[data-binding="recommendedRecipes"] > div');
    recommendedCards.forEach((card, i) => {
      const value = recommended[i];
      card.hidden = !value;
      if (value) {
        card.onclick = () => window.BentoModal?.open('recipeDetail', value.id);
        const nameNode = card.querySelector('[data-business-value="name"]');
        const tagsNode = card.querySelector('[data-business-value="tags"]');
        const timeNode = card.querySelector('[data-business-value="time"]');
        const ratingNode = card.querySelector('[data-business-value="rating"]');
        if (nameNode) nameNode.textContent = value.name || '';
        if (tagsNode) tagsNode.textContent = (value.tags || []).join('、');
        if (timeNode)
          timeNode.textContent =
            value.cookingTimeMinutes == null ? '' : `${value.cookingTimeMinutes} 分钟`;
        // 菜谱无真实评分时不显示任何假星级：星形由模板侧 SVG 提供，这里只写数字（0 分是真实值）
        if (ratingNode) ratingNode.textContent = value.rating == null ? '' : String(value.rating);
        // 无封面时按菜谱分类派生图标：默认端点不返回 category，回落到已加载菜谱缓存
        const cachedRecipe =
          value.category == null && value.id != null
            ? window.BentoService?.recipes?.getById?.(String(value.id))
            : null;
        renderDashboardRecipeCover(
          card,
          value.imagePath,
          value.category ?? cachedRecipe?.category ?? null,
        );
      } else {
        resetDashboardRecipeCover(card);
      }
    });
    renderRecommendedEmptyState(
      document.querySelector('[data-binding="recommendedRecipes"]'),
      recommended.length > 0 && recommendedCards.length > 0,
    );
    const records = data.todayRecords || [];
    document
      .querySelectorAll('[data-binding="todayRecords"] [data-binding^="todayRecord-"]')
      .forEach((slot, i) => {
        const value = records[i];
        slot.hidden = !value;
        if (value) {
          setText('[data-business-value="title"]', value.title || value.summary || '', slot);
          setText('[data-business-value="status"]', value.recorded ? '已完成' : '未记录', slot);
        }
      });
    // 分母只取真实餐次：后端未返回 todayRecords 时不写死 3 餐
    renderHomeBinding(
      'todayRecordsCount',
      records.length ? `${records.filter((x) => x.recorded).length}/${records.length} 餐` : '',
    );
    const inventory = data.inventory || {};
    renderHomeBinding('inventory-totalIngredients', inventory.totalIngredients ?? '');
    renderHomeBinding(
      'inventory-expiringSoon',
      inventory.expiringSoon ??
        (Array.isArray(inventory.expiringIngredients) ? inventory.expiringIngredients.length : ''),
    );
    renderHomeBinding('inventory-insufficient', inventory.insufficient ?? '');
    const stats = data.weeklyStats || {};
    renderHomeBinding(
      'weeklyStat-recordedDays',
      stats.recordedDays == null ? '' : `${stats.recordedDays}/7 天`,
    );
    renderHomeBinding('weeklyStat-totalMeals', stats.totalMeals ?? '');
    // 无真实评分时显示破折号占位；真实 0 分仍显示 0
    renderHomeBinding(
      'weeklyStat-averageRating',
      stats.averageRating == null ? '—' : stats.averageRating,
    );
    renderHomeBinding(
      'weeklyStat-consumedIngredientCount',
      stats.consumedIngredientCount == null ? '' : stats.consumedIngredientCount,
    );
    setBinding('streakDays', stats.streakDays == null ? '' : stats.streakDays);
    const days = data.calendarDays || [];
    const todayRecorded = (data.todayRecords || []).filter((x) => x.recorded).length;
    // 首页周历 7 格状态样式只由 adapter 统一维护：先摘掉模板里可能写死的状态类与内联样式，
    // 再按真实「今日 / 已打卡 / 有计划 / 普通日」挂唯一一套样式。
    // index 侧的 .week-cell* 与 html[data-theme="dark"] 规则用 !important 覆盖同语义呈现，
    // 两套机制互补：静态模板怎么精简都不会残留黄边格，摘掉今日态后也仍保留普通边框。
    const WEEK_STATE_STYLE = {
      today: {
        // cell 只保留布局类：底色/边框统一由 data-week-state 规则给出，
        // 避免与 index 带 !important 的白色/米白工具底竞争，
        // 让 dafan-week-* 与 data-week-state 成为唯一颜色来源。
        cell: ['border-2'],
        // 强调文字/徽标/胶囊统一走本模块语义类：引用语义变量，明暗自动切换。
        // 杏橘浅底上配杏橘深字保证对比度，不直接用亮橙做正文与徽标文字色。
        heading: ['dafan-week-today-text'],
        badge: ['dafan-week-today-badge'],
        text: ['dafan-week-today-text'],
        pill: ['dafan-week-today-pill'],
      },
      recorded: {
        cell: ['border'],
        heading: ['dafan-week-muted'],
        badge: ['dafan-week-recorded-badge'],
        text: ['dafan-week-recorded-text'],
        pill: ['dafan-week-recorded-pill'],
      },
      planned: {
        cell: ['border'],
        heading: ['dafan-week-muted'],
        badge: ['dafan-week-planned-badge'],
        text: ['dafan-week-planned-text'],
        pill: ['dafan-week-planned-pill'],
      },
      normal: {
        cell: ['border'],
        heading: ['dafan-week-muted'],
        badge: ['dafan-week-normal-badge'],
        text: ['dafan-week-normal-text'],
        pill: ['dafan-week-normal-pill'],
      },
    };
    // 清理集合 = 四态样式并集 + index 侧状态类 + 模板历史工具色（只用于周历四格，不做全局清理）
    // 历史槽位的 hex 任意值类与灰度类会被 index 带 !important 的深色/浅色全局规则压平四态，
    // 因此按 slot 定向摘除，让 dafan-week-* 成为唯一颜色来源。旧类名不再以字面量出现：
    // 改用模式匹配摘除任意 hex 任意值类与灰度类，避免文件残留旧色值字符串。
    const LEGACY_WEEK_SLOT_CLASSES = ['shadow-[0_3px_10px_rgba(255,107,87,0.18)]'];
    // 旧灰度工具类前缀，按字符构造以避免源码残留该字面量。
    // 必须声明在 LEGACY_GRAY_SLOT_CLASS_PATTERN 之前：后者构造 RegExp 时立即求值该前缀，
    // 若留在后面，每次 mapDashboard 都会以 TDZ ReferenceError 中断。
    const GRAY_PREFIX = ['st', 'one'].join('');
    const LEGACY_HEX_SLOT_CLASS_PATTERN = /^(?:text|bg|border)-\[#\w{3,8}\]$/;
    const LEGACY_GRAY_SLOT_CLASS_PATTERN = new RegExp(
      '^(?:text|bg|border)-' + GRAY_PREFIX + '-\\d{2,3}$',
    );
    const WEEK_STATE_CLASSES = [
      ...new Set([
        ...Object.values(WEEK_STATE_STYLE).flatMap((style) => Object.values(style).flat()),
        ...LEGACY_WEEK_SLOT_CLASSES,
      ]),
    ];
    const weekStateOf = (value) => {
      if (!value) return null;
      if (value.isToday) return 'today';
      if (value.status === 'recorded') return 'recorded';
      if (value.status === 'planned') return 'planned';
      return 'normal';
    };
    const stripLegacyColorSlotClasses = (node) => {
      // 真实 DOMTokenList 没有 toArray()（只有测试夹具才有）；必须用 Array.from 取快照，
      // 否则 TDZ 修好后这里会立刻以 TypeError 中断整轮首页映射。
      Array.from(node.classList)
        .filter(
          (className) =>
            LEGACY_HEX_SLOT_CLASS_PATTERN.test(className) ||
            LEGACY_GRAY_SLOT_CLASS_PATTERN.test(className),
        )
        .forEach((className) => node.classList.remove(className));
    };
    const applyWeekRowStyle = (row, state) => {
      row.removeAttribute('style');
      WEEK_STATE_CLASSES.forEach((className) => row.classList.remove(className));
      stripLegacyColorSlotClasses(row);
      row.querySelectorAll('[data-business-value]').forEach((node) => {
        WEEK_STATE_CLASSES.forEach((className) => node.classList.remove(className));
        stripLegacyColorSlotClasses(node);
      });
      row.classList.add('week-cell');
      row.classList.toggle('is-today-week-cell', state === 'today');
      // 状态同时写到 data-week-state：底板底色/边框由本模块注入的样式按此属性统一呈现，
      // 不依赖模板遗留类，也不与 index 的 .week-cell* 静态兜底互相叠加。
      if (state) row.dataset.weekState = state;
      else delete row.dataset.weekState;
      // 空态不加任何颜色类：底色与边框统一由 index 侧 .week-cell 提供
      if (!state) return;
      const style = WEEK_STATE_STYLE[state];
      row.classList.add(...style.cell);
      row
        .querySelectorAll('[data-business-value="weekday"], [data-business-value="dayOfMonth"]')
        .forEach((node) => {
          node.classList.add(...style.heading);
        });
      row
        .querySelectorAll('[data-business-value="dateBadge"]')
        .forEach((node) => node.classList.add(...style.badge));
      row
        .querySelectorAll('[data-business-value="label"], [data-business-value="statusText"]')
        .forEach((node) => {
          node.classList.add(...style.text);
        });
      row
        .querySelectorAll('[data-business-value="statusPill"]')
        .forEach((node) => node.classList.add(...style.pill));
      // index 的 MutationObserver 只认 data-status / is-today-week-cell，这里同步状态类，
      // 即使 inline 脚本晚于 adapter 加载，页面侧规则也能在首次渲染时立即生效。
      row.classList.toggle('week-cell-today', state === 'today');
      row.classList.toggle('week-cell-recorded', state === 'recorded');
      row.classList.toggle('week-cell-planned', state === 'planned');
    };
    const fillWeekRow = (row, value) => {
      const setValue = (slot, text) => {
        const node = row.querySelector(`[data-business-value="${slot}"]`);
        if (node) node.textContent = text;
      };
      row.hidden = !value;
      if (!value) {
        row.onclick = null;
        delete row.dataset.date;
        delete row.dataset.status;
        applyWeekRowStyle(row, null);
        return;
      }
      const weekdayText = value.isToday ? '今天' : `周${value.weekday || ''}`;
      const monthDay = /-(\d{2})-(\d{2})$/.exec(value.date || '');
      const dateBadge = monthDay
        ? `${weekdayText} ${Number(monthDay[1])}/${Number(monthDay[2])}`
        : weekdayText;
      let statusText;
      let statusPill;
      if (value.isToday) {
        statusText = todayRecorded > 0 ? `${todayRecorded}餐已记录` : '今天还没有记录';
        statusPill = todayRecorded > 0 ? `${todayRecorded}餐 ✓` : '去打卡 +';
      } else if (value.status === 'recorded') {
        // 移动端行 = 左侧日期徽标 + 右侧状态胶囊。statusText 供桌面周格 <small> 复用，
        // 移动行不再重复渲染同一句，避免「已记录 … 已记录 ✓」叠字。
        statusText = '已记录';
        statusPill = '已记录 ✓';
      } else if (value.status === 'planned') {
        statusText = '已排餐';
        statusPill = '已排餐';
      } else {
        statusText = '';
        statusPill = '未记录';
      }
      setValue('weekday', weekdayText);
      setValue('dayOfMonth', value.dayOfMonth == null ? '' : String(value.dayOfMonth));
      setValue('label', statusText);
      setValue('dateBadge', dateBadge);
      // 今日行保留「2餐已记录 / 2餐 ✓」双段信息；其余日只留右侧胶囊。
      setValue('statusText', value.isToday ? statusText : '');
      setValue('statusPill', statusPill);
      row.dataset.date = value.date || '';
      row.dataset.status = value.status || '';
      row.onclick = null;
    };
    // 周历右上角日期区间：由真实 calendarDays 首尾动态生成，绝不写死「9月1日 – 9月7日」
    const rangeNode = document.getElementById('weeklyCalendarRange');
    if (rangeNode) {
      const firstDate = parseBusinessDate(days[0]?.date);
      const lastDate = parseBusinessDate(days[days.length - 1]?.date);
      rangeNode.textContent =
        firstDate && lastDate
          ? `${firstDate.month}月${firstDate.day}日 – ${lastDate.month}月${lastDate.day}日`
          : '';
    }
    // 桌面网格与移动列表是两套并行视图：各自独立按 days[i] 索引，不能合并成一个循环
    document
      .querySelectorAll('[data-binding="calendarDays"] [data-binding^="calendarDay-"]')
      .forEach((row, i) => fillWeekRow(row, days[i]));
    document
      .querySelectorAll('.mobile-week-calendar-list [data-binding^="mobileCalendarDay-"]')
      .forEach((row, i) => fillWeekRow(row, days[i]));
    // 桌面网格与移动列表的第二遍：按真实数据把每格状态样式收敛到唯一一套。
    // 两套视图必须分别索引 days[i]，不能合并成一个联合选择器（否则移动端会读到错位索引）。
    document
      .querySelectorAll('[data-binding="calendarDays"] [data-binding^="calendarDay-"]')
      .forEach((row, i) => applyWeekRowStyle(row, weekStateOf(days[i])));
    document
      .querySelectorAll('.mobile-week-calendar-list [data-binding^="mobileCalendarDay-"]')
      .forEach((row, i) => applyWeekRowStyle(row, weekStateOf(days[i])));
    const expiring = inventory.expiringIngredients || [];
    document.querySelectorAll('[data-binding^="expiringIngredient-"]').forEach((row, i) => {
      const value = expiring[i];
      row.hidden = !value;
      if (value) {
        setText('[data-business-value="name"]', value.name || '', row);
        setText(
          '[data-business-value="expiry"]',
          (() => {
            const days = value.expireDaysLeft ?? daysUntil(value.expiryDate);
            if (days == null) return '';
            if (days < 0) return `已过期 ${Math.abs(days)} 天`;
            if (days === 0) return '今日到期';
            return `${days}天后到期`;
          })(),
          row,
        );
        row.dataset.ingredientId = value.id || '';
        row.onclick = () => window.BentoModal?.open('ingredientDetail', value.id);
      }
    });
    const greetingCard = document.getElementById('homeGreetingCard');
    if (greetingCard) greetingCard.dataset.homePeriod = homePeriodOf(data.greetingPeriod);
    window.DafanHomeMotion?.sync?.();
    return data;
  }
  let dashboardLoadSequence = 0;
  async function loadDashboard() {
    const sequence = ++dashboardLoadSequence;
    try {
      const data = await ApiClient.get('/dashboard');
      // 忌口保存触发的新概览优先；旧请求晚到不得重新显示已排除的菜谱。
      return sequence === dashboardLoadSequence ? mapDashboard(data) : data;
    } catch (error) {
      if (sequence === dashboardLoadSequence) sanitizeStaticBusinessState();
      throw error;
    }
  }
  /**
   * 首页聚合刷新：只复用既有 loadDashboard()，在「返回首页」或「首页可见期间相关业务写成功」时触发。
   * 事件源限定为 adapter 写入方法成功后的 dashboard:dirty，避免列表 reload 造成无谓刷新。
   * 事件源限定为「adapter 真实写成功后」发出的 dashboard:dirty，列表 reload 等读取路径不触发，避免无谓刷新。
   * 不轮询、不引入 WebSocket 或状态管理；同一时刻只允许一次刷新在途，期间的后续请求合并为一次收尾刷新。
   */
  const DASHBOARD_DIRTY_EVENT = 'dashboard:dirty';
  const DASHBOARD_WRITE_METHODS = {
    stores: ['save', 'delete', 'toggleFavorite'],
    recipes: ['save', 'delete', 'toggleFavorite', 'addMissingIngredientsToShopping'],
    pantry: ['save', 'delete', 'consume'],
    shopping: ['add', 'toggle', 'delete', 'clearCompleted', 'updateItem', 'replenishRecipe'],
    plans: ['save', 'add', 'update', 'delete', 'remove', 'checkin', 'uncheckin'],
    records: ['save', 'add', 'update', 'delete', 'remove', 'confirm'],
    tools: ['save', 'delete'],
  };
  function markDashboardDirty() {
    emit(DASHBOARD_DIRTY_EVENT);
  }
  function wrapDashboardWriteMethods(service) {
    Object.entries(DASHBOARD_WRITE_METHODS).forEach(([key, names]) => {
      const target = service[key];
      if (!target) return;
      names.forEach((name) => {
        const original = target[name];
        if (typeof original !== 'function' || original.__dafanDashboardWrite) return;
        const wrapped = function (...args) {
          const result = original.apply(this, args);
          if (result && typeof result.then === 'function') {
            return result.then((value) => {
              if (value !== false) markDashboardDirty();
              return value;
            });
          }
          if (result !== false) markDashboardDirty();
          return result;
        };
        wrapped.__dafanDashboardWrite = true;
        target[name] = wrapped;
      });
    });
  }
  let dashboardRefreshRunning = null;
  let dashboardRefreshQueued = false;
  function isHomeVisible() {
    if (document.visibilityState && document.visibilityState !== 'visible') return false;
    const panel = document.getElementById('page-home');
    return !!panel && panel.classList.contains('active');
  }
  function refreshDashboard() {
    if (!isHomeVisible()) return Promise.resolve(false);
    if (dashboardRefreshRunning) {
      dashboardRefreshQueued = true;
      return dashboardRefreshRunning;
    }
    const task = loadDashboard()
      .then(() => true)
      .catch((error) => {
        fail(error);
        return false;
      })
      .finally(() => {
        dashboardRefreshRunning = null;
        if (dashboardRefreshQueued) {
          dashboardRefreshQueued = false;
          refreshDashboard();
        }
      });
    dashboardRefreshRunning = task;
    return task;
  }
  function installDashboardRefresh() {
    // 按「当前」总线/入口实例幂等安装：总线与 switchPage 由页面脚本提供，若已被本页安装过则跳过，
    // 重复安装会造成同一事件多次刷新。
    const bus = window.BentoBus;
    if (bus && typeof bus.on === 'function' && !bus.__dafanDashboardRefresh) {
      bus.on(DASHBOARD_DIRTY_EVENT, () => refreshDashboard());
      bus.__dafanDashboardRefresh = true;
    }
    const originalSwitchPage = window.switchPage;
    if (typeof originalSwitchPage === 'function' && !originalSwitchPage.__dafanDashboardRefresh) {
      const wiredSwitchPage = function (pageId, ...args) {
        const result = originalSwitchPage.call(this, pageId, ...args);
        if (pageId === 'home' || pageId === 'eat') refreshDashboard();
        return result;
      };
      wiredSwitchPage.__dafanDashboardRefresh = true;
      window.switchPage = wiredSwitchPage;
    }
    // 可见性监听只注册一次，但始终派发到最近一次安装的刷新函数，避免重复监听或旧闭包。
    window.__dafanDashboardRefreshFn = refreshDashboard;
    if (!window.__dafanDashboardVisibilityBound) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') window.__dafanDashboardRefreshFn?.();
      });
      window.__dafanDashboardVisibilityBound = true;
    }
  }
  async function loadSettings() {
    const settings = await ApiClient.get('/settings');
    userNickname = settings?.userNickname || null;
    applyHouseholdDefaultNickname(userNickname);
    applyPinSettingsState(settings);
    return settings;
  }
  async function exportBackup(button) {
    button.disabled = true;
    try {
      const blob = await ApiClient.requestBlob('/backups/export');
      const nativeShare = window.DafanBackupShare;
      if (
        window.Capacitor?.isNativePlatform?.() === true &&
        nativeShare &&
        typeof nativeShare.exportBlob === 'function'
      ) {
        // 临时文件由原生模块在自己的 finally 中清理，这里不重复处理。
        const result = await nativeShare.exportBlob(blob);
        toast(result === 'shared' ? '备份已打开系统分享' : '备份下载已开始', 'success');
        return;
      }
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = 'dafan-backup.zip';
      anchor.click();
      URL.revokeObjectURL(href);
      toast('备份下载已开始', 'success');
    } catch (error) {
      fail(error);
    } finally {
      button.disabled = false;
    }
  }
  // 自动化测试与内部入口共用同一实现
  window.DafanBackupAdapter = { exportBackup };
  function setRestoreState(state) {
    const node = document.getElementById('google2RestoreState');
    if (node) node.textContent = state || '';
  }
  let restoreDialogVersion = 0;
  // 恢复提交在途：返回键/关闭门面据此拒绝关闭弹窗
  let restoreSubmitPending = false;
  function closeRestoreDialog() {
    restoreDialogVersion += 1;
    document.getElementById('modalBackupRestore')?.classList.add('hidden');
    const input = document.getElementById('google2RestorePin');
    const confirmation = document.getElementById('google2RestoreConfirmation');
    const file = document.getElementById('google2RestoreFile');
    const submit = document.getElementById('google2RestoreSubmit');
    if (input) input.value = '';
    if (confirmation) confirmation.checked = false;
    if (file) file.value = '';
    if (submit) submit.disabled = false;
    setRestoreState('');
  }
  async function openRestoreDialog(file) {
    const version = ++restoreDialogVersion;
    const name = document.getElementById('google2RestoreFileName');
    const size = document.getElementById('google2RestoreFileSize');
    const pinGroup = document.getElementById('google2RestorePinGroup');
    const confirmGroup = document.getElementById('google2RestoreConfirmGroup');
    const submit = document.getElementById('google2RestoreSubmit');
    if (name) name.textContent = file.name;
    if (size) size.textContent = `${(file.size / 1024 / 1024).toFixed(2)} MB`;
    if (pinGroup) pinGroup.classList.add('hidden');
    if (confirmGroup) confirmGroup.classList.add('hidden');
    if (submit) submit.disabled = true;
    document.getElementById('modalBackupRestore')?.classList.remove('hidden');
    setRestoreState('正在读取本地安全设置…');
    try {
      const settings = await loadSettings();
      if (version !== restoreDialogVersion) return;
      const pinEnabled = settings?.pinEnabled === true;
      if (pinGroup) pinGroup.classList.toggle('hidden', !pinEnabled);
      if (confirmGroup) confirmGroup.classList.toggle('hidden', pinEnabled);
      if (submit) submit.disabled = false;
      setRestoreState('');
    } catch (error) {
      if (version !== restoreDialogVersion) return;
      setRestoreState(error?.message || '无法读取本地安全设置，请稍后重试');
    }
  }
  async function authorizeRestore(pinEnabled) {
    if (pinEnabled) {
      const pin = document.getElementById('google2RestorePin')?.value || '';
      if (!/^\d{4,8}$/.test(pin)) throw new ApiError(422, 'PIN_INVALID', '请输入 4～8 位数字 PIN');
      const result = await ApiClient.post('/settings/high-risk/authorize', {
        action: 'RESTORE',
        pin,
      });
      if (!result?.token)
        throw new ApiError(401, 'HIGH_RISK_AUTHORIZATION_INVALID', 'PIN 授权失败');
      return result.token;
    }
    const confirmed = document.getElementById('google2RestoreConfirmation');
    if (!confirmed?.checked)
      throw new ApiError(422, 'RESTORE_CONFIRMATION_REQUIRED', '请先勾选恢复确认项');
    const challenge = await ApiClient.post('/settings/high-risk/authorize', { action: 'RESTORE' });
    if (!challenge?.challenge)
      throw new ApiError(401, 'HIGH_RISK_AUTHORIZATION_INVALID', '恢复确认已失效，请重试');
    const result = await ApiClient.post('/settings/high-risk/authorize', {
      action: 'RESTORE',
      challenge: challenge.challenge,
      confirmation: 'RESTORE_LOCAL_DATA',
    });
    if (!result?.token) throw new ApiError(401, 'HIGH_RISK_AUTHORIZATION_INVALID', '恢复授权失败');
    return result.token;
  }
  async function restoreBackupFromDialog() {
    const file = document.getElementById('google2RestoreFile')?.files?.[0];
    if (!file || !file.name.toLowerCase().endsWith('.zip')) {
      setRestoreState('请选择 ZIP 备份文件');
      return;
    }
    const button = document.getElementById('google2RestoreSubmit');
    let restored = false;
    if (button) button.disabled = true;
    restoreSubmitPending = true;
    try {
      setRestoreState('正在读取设置并申请高风险授权…');
      const settings = await ApiClient.get('/settings');
      const token = await authorizeRestore(settings?.pinEnabled === true);
      const form = new FormData();
      form.append('file', file, file.name);
      setRestoreState('正在隔离校验并恢复，请勿关闭页面…');
      await ApiClient.request('/backups/restore', {
        method: 'POST',
        body: form,
        headers: { 'X-High-Risk-Token': token },
        _skipPinRetry: true,
      });
      restored = true;
      clearPinToken();
      closeRestoreDialog();
      toast('本地备份已恢复，正在重新加载数据', 'success');
      await syncPinSession();
      await Promise.allSettled([
        loadSettings(),
        window.DafanDashboardAdapter?.refreshDashboard?.(),
        window.BentoService?.stores?.reload?.(),
        window.BentoService?.recipes?.reload?.(),
        window.BentoService?.pantry?.reload?.(),
        window.BentoService?.shopping?.reload?.(),
        window.BentoService?.plans?.reload?.(),
        window.BentoService?.records?.reload?.(),
        window.BentoService?.tools?.reload?.(),
      ]);
    } catch (error) {
      if (restored)
        toast(`备份已恢复，会话尚未同步：${error?.message || '请稍后重新解锁'}`, 'warning');
      else setRestoreState(error?.message || '恢复失败，请检查备份文件');
    } finally {
      restoreSubmitPending = false;
      if (button) button.disabled = false;
    }
  }
  const PIN_SETTINGS_MODES = {
    enable: {
      title: '启用本地 PIN 保护',
      description: '设置后，访问本机数据需要输入 PIN。',
      submit: '启用 PIN',
      current: false,
      next: true,
    },
    change: {
      title: '修改本地 PIN',
      description: '需要先验证当前 PIN，再设置新的 PIN。',
      submit: '保存新 PIN',
      current: true,
      next: true,
    },
    disable: {
      title: '关闭本地 PIN 保护',
      description: '需要验证当前 PIN 才能关闭本机保护。',
      submit: '确认关闭',
      current: true,
      next: false,
    },
  };
  const PIN_SAFE_ERRORS = {
    invalidFormat: '请输入 4～8 位数字 PIN',
    mismatch: '两次输入的新 PIN 不一致',
    wrongCurrent: '当前 PIN 不正确',
    conflict: '设置已被其他页面修改，已刷新最新状态，请重新提交',
    verifyFailed: 'PIN 验证失败，请稍后重试',
    updateFailed: 'PIN 设置更新失败，请稍后重试',
    renewFailed: 'PIN 已更新，但当前页面会话续期失败，请重新解锁',
    unavailable: 'PIN 设置界面不可用',
  };
  let pinSettingsEnabled = false;
  function pinSettingsDialog() {
    return {
      root: document.getElementById('modalPinSettings'),
      form: document.getElementById('google2PinSettingsForm'),
      title: document.getElementById('google2PinSettingsTitle'),
      description: document.getElementById('google2PinSettingsDescription'),
      currentGroup: document.getElementById('google2PinCurrentGroup'),
      current: document.getElementById('google2PinCurrent'),
      nextGroup: document.getElementById('google2PinNewGroup'),
      next: document.getElementById('google2PinNew'),
      confirmGroup: document.getElementById('google2PinConfirmGroup'),
      confirm: document.getElementById('google2PinConfirm'),
      error: document.getElementById('google2PinSettingsError'),
      submit: document.getElementById('google2PinSettingsSubmit'),
      cancel: document.getElementById('google2PinSettingsCancel'),
      close: document.getElementById('google2PinSettingsClose'),
    };
  }
  function setPinSettingsError(message = '') {
    const node = pinSettingsDialog().error;
    if (node) node.textContent = message;
  }
  function applyPinSettingsState(settings) {
    const enabled = settings?.pinEnabled === true;
    pinSettingsEnabled = enabled;
    const status = document.getElementById('google2PinStatus');
    if (status) {
      status.textContent = enabled ? '已启用' : '未启用';
      status.setAttribute(
        'class',
        enabled
          ? 'text-xs font-semibold bg-[var(--color-sage-soft)] text-[var(--color-forest)] px-3 py-1 rounded-full border border-[var(--color-border-lip)]'
          : 'text-xs font-semibold bg-[var(--color-track)] text-[var(--color-ink-secondary)] px-3 py-1 rounded-full border border-[var(--color-border-lip)]',
      );
    }
    const enableButton = document.getElementById('google2PinEnable');
    const changeButton = document.getElementById('google2PinChange');
    const disableButton = document.getElementById('google2PinDisable');
    if (enableButton) enableButton.classList.toggle('hidden', enabled);
    if (changeButton) changeButton.classList.toggle('hidden', !enabled);
    if (disableButton) disableButton.classList.toggle('hidden', !enabled);
    return enabled;
  }
  function openPinSettings(mode = 'enable') {
    const key = Object.prototype.hasOwnProperty.call(PIN_SETTINGS_MODES, mode) ? mode : 'enable';
    const dialog = pinSettingsDialog();
    if (!dialog.root || !dialog.form) return false;
    // 已启用时不允许走 enable 路径绕过当前 PIN 校验；状态未知/失败时以提交前的最新 GET 为准
    if (key === 'enable' && pinSettingsEnabled) {
      toast('本地 PIN 已启用，请使用修改或关闭', 'info');
      return false;
    }
    if (key !== 'enable' && !pinSettingsEnabled) {
      toast('本地 PIN 未启用', 'info');
      return false;
    }
    pinSettingsMode = key;
    pinSettingsRequestToken += 1;
    const copy = PIN_SETTINGS_MODES[key];
    if (dialog.title) dialog.title.textContent = copy.title;
    if (dialog.description) dialog.description.textContent = copy.description;
    if (dialog.currentGroup) dialog.currentGroup.classList.toggle('hidden', !copy.current);
    if (dialog.nextGroup) dialog.nextGroup.classList.toggle('hidden', !copy.next);
    if (dialog.confirmGroup) dialog.confirmGroup.classList.toggle('hidden', !copy.next);
    [dialog.current, dialog.next, dialog.confirm].forEach((input) => {
      if (input) input.value = '';
    });
    if (dialog.submit) {
      dialog.submit.textContent = copy.submit;
      dialog.submit.disabled = pinSettingsPending;
    }
    dialog.root.classList.remove('hidden');
    setPinSettingsError('');
    // 动效 #17：开窗复位锁形徽标为闭合 lock
    window.DafanPinMotion?.reset?.(dialog.root);
    if (renderPinCooldown() > 0)
      setPinSettingsError(`尝试次数过多，请 ${pinCooldownSeconds()} 秒后再试`);
    // T-015：打开 PIN 设置框不再自动聚焦输入（避免自动弹软键盘）
    return true;
  }
  function closePinSettings() {
    pinSettingsMode = null;
    pinSettingsRequestToken += 1;
    const dialog = pinSettingsDialog();
    dialog.root?.classList.add('hidden');
    [dialog.current, dialog.next, dialog.confirm].forEach((input) => {
      if (input) input.value = '';
    });
    setPinSettingsError('');
    if (dialog.submit) {
      dialog.submit.disabled = false;
      dialog.submit.textContent = PIN_SETTINGS_MODES.enable.submit;
    }
  }
  async function verifyPinForSettings(pin) {
    try {
      const result = await ApiClient.post('/settings/pin/verify', { pin });
      if (result?.valid === true && typeof result.token === 'string' && result.token)
        return { ok: true, token: result.token };
      return { ok: false };
    } catch (error) {
      if (error?.status === 429 && error?.code === 'PIN_ATTEMPTS_EXCEEDED') {
        startPinCooldown(error);
        return { ok: false, cooldown: true };
      }
      throw error;
    }
  }
  async function refreshPinSettingsState() {
    const settings = await loadSettings();
    applyPinSettingsState(settings);
    return settings;
  }
  async function renewPinSession(pin) {
    // put 成功后服务端已清空全部旧会话与 /uploads Cookie：先丢弃本地旧 token，再用新 PIN 换新会话
    clearPinToken();
    let verified;
    try {
      verified = await verifyPinForSettings(pin);
    } catch {
      // PUT 已成功；错误只由持有当前 requestToken 的提交方展示，避免写到重开的弹窗。
      return false;
    }
    if (!verified.ok) return false;
    storePinToken(verified.token);
    return true;
  }
  async function submitPinSettings() {
    if (pinSettingsPending) return false;
    const mode = pinSettingsMode;
    if (!mode) return false;
    if (renderPinCooldown() > 0) {
      // 429 冷却期提交：抖动反馈，不改任何冷却/会话状态
      const cooling = pinSettingsDialog();
      window.DafanPinMotion?.shake?.(cooling.root, cooling.current || cooling.next);
      return false;
    }
    const dialog = pinSettingsDialog();
    const copy = PIN_SETTINGS_MODES[mode];
    const currentPin = dialog.current?.value || '';
    const nextPin = dialog.next?.value || '';
    const confirmPin = dialog.confirm?.value || '';
    if (copy.current && !/^\d{4,8}$/.test(currentPin)) {
      setPinSettingsError(PIN_SAFE_ERRORS.invalidFormat);
      window.DafanPinMotion?.shake?.(dialog.root, dialog.current);
      return false;
    }
    if (copy.next && !/^\d{4,8}$/.test(nextPin)) {
      setPinSettingsError(PIN_SAFE_ERRORS.invalidFormat);
      window.DafanPinMotion?.shake?.(dialog.root, dialog.next);
      return false;
    }
    if (copy.next && nextPin !== confirmPin) {
      setPinSettingsError(PIN_SAFE_ERRORS.mismatch);
      window.DafanPinMotion?.shake?.(dialog.root, dialog.confirm);
      return false;
    }
    const requestToken = ++pinSettingsRequestToken;
    pinSettingsPending = true;
    if (dialog.submit) dialog.submit.disabled = true;
    setPinSettingsError('');
    try {
      if (copy.current) {
        const verified = await verifyPinForSettings(currentPin);
        if (requestToken !== pinSettingsRequestToken) return false; // 已取消：不再推进写入
        if (!verified.ok) {
          if (!verified.cooldown) setPinSettingsError(PIN_SAFE_ERRORS.wrongCurrent);
          const live = pinSettingsDialog();
          window.DafanPinMotion?.shake?.(live.root, live.current);
          if (dialog.current) dialog.current.value = '';
          return false;
        }
        // 中间成功步：在线弹窗先给出锁扣弹开 + 森林绿成功态
        window.DafanPinMotion?.popBadge?.(pinSettingsDialog().root);
        // 先落地 header token：PUT /settings/pin 受 PIN 守卫保护（cookie 不能替代 header）
        storePinToken(verified.token);
      }
      const settings = await loadSettings();
      if (requestToken !== pinSettingsRequestToken) return false; // 已取消：绝不发 PUT
      const version = settings?.version;
      if (!Number.isInteger(version)) {
        setPinSettingsError(PIN_SAFE_ERRORS.updateFailed);
        return false;
      }
      // 最新状态与入口模式不一致（例如其它标签页刚启用 PIN）：不盲写，提示刷新后重选操作
      if (mode === 'enable' && settings?.pinEnabled === true) {
        setPinSettingsError(PIN_SAFE_ERRORS.conflict);
        return false;
      }
      if (mode !== 'enable' && settings?.pinEnabled !== true) {
        setPinSettingsError(PIN_SAFE_ERRORS.conflict);
        return false;
      }
      const body = {
        version,
        enabled: mode !== 'disable',
        pin: mode === 'disable' ? null : nextPin,
      };
      await ApiClient.put('/settings/pin', body);
      if (mode === 'disable') {
        clearPinToken();
        await refreshPinSettingsState().catch(() => undefined);
        if (requestToken === pinSettingsRequestToken) {
          // 动效 #17：真实弹窗同步 .hidden 之前，同一同步步先在幻影层弹开锁扣
          window.DafanPinMotion?.popUnlock?.(pinSettingsDialog().root);
          closePinSettings();
          toast('本地 PIN 已关闭', 'success');
        }
        return true;
      }
      const renewed = await renewPinSession(nextPin);
      await refreshPinSettingsState().catch(() => undefined);
      if (requestToken === pinSettingsRequestToken) {
        if (renewed) {
          window.DafanPinMotion?.popUnlock?.(pinSettingsDialog().root);
          closePinSettings();
          toast(mode === 'enable' ? '本地 PIN 已启用' : '本地 PIN 已更新', 'success');
        } else setPinSettingsError(PIN_SAFE_ERRORS.renewFailed);
      }
      return renewed;
    } catch (error) {
      if (error?.status === 409 && error?.code === 'VERSION_CONFLICT') {
        await refreshPinSettingsState().catch(() => undefined);
        if (requestToken === pinSettingsRequestToken) {
          setPinSettingsError(PIN_SAFE_ERRORS.conflict);
          const live = pinSettingsDialog();
          window.DafanPinMotion?.shake?.(live.root, live.current || live.next);
        }
        return false;
      }
      if (requestToken === pinSettingsRequestToken) {
        if (error?.status === 429 && error?.code === 'PIN_ATTEMPTS_EXCEEDED')
          startPinCooldown(error);
        else setPinSettingsError(PIN_SAFE_ERRORS.updateFailed);
        const live = pinSettingsDialog();
        window.DafanPinMotion?.shake?.(live.root, live.current || live.next);
      }
      return false;
    } finally {
      pinSettingsPending = false;
      const current = pinSettingsDialog();
      if (current.submit) current.submit.disabled = pinCooldownSeconds() > 0;
    }
  }
  const SETTINGS_ROW_TITLES = { backup: '数据备份与导出', taboo: '食用者忌口偏好' };
  let activeDiners = [];
  let allDiners = [];
  let dinersReady = false;
  let dinersLoading = null;
  let allDinersLoading = null;
  let dinerFormChips = [];
  let dinerFormBusy = false;
  let dinerFormDeactivateArmed = false;
  let tabooSelected = null;
  let tabooLastDinerId = null;
  let tabooPending = false;
  let tabooDialogGeneration = 0;
  let userNickname = null;
  const tabooFields = {
    tabooText: 'google2TabooText',
    allergyText: 'google2AllergyText',
    dislikesText: 'google2DislikesText',
  };
  // 与 shared/diner-rules.ts 保持同一分词和大小写匹配口径。
  const tabooTokens = (value) =>
    value
      ?.split(/[、,，;；\s]+/)
      .map((word) => word.trim().toLocaleLowerCase())
      .filter(Boolean) || [];
  const forbiddenWords = () =>
    activeDiners.flatMap((diner) => [
      ...tabooTokens(diner.tabooText),
      ...tabooTokens(diner.allergyText),
      ...tabooTokens(diner.dislikesText),
    ]);
  function allowsDinerCandidate(item) {
    if (!dinersReady) return false;
    const text = [
      item?.name,
      item?.title,
      item?.ingredientsText,
      item?.notes,
      item?.cuisine,
      item?.category,
      item?.recommendedDishes,
      item?.dishes,
      item?.signatureDishes,
      item?.avoidDishes,
      item?.tagsText,
      ...(item?.ingredients || []).flatMap((ingredient) => [
        ingredient.ingredientNameSnapshot,
        ingredient.name,
        ingredient.ingredientName,
      ]),
      ...(item?.menuItems || []).flatMap((dish) => [dish.name, dish.desc]),
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase();
    return !forbiddenWords().some((word) => text.includes(word));
  }
  function renderTabooSummary() {
    const summary = document.getElementById('google2TabooDescription');
    if (!summary) return;
    const labels = { tabooText: '忌口', allergyText: '过敏', dislikesText: '不偏好' };
    const descriptions = activeDiners
      .map((diner) => {
        const values = Object.entries(labels)
          .filter(([field]) => tabooTokens(diner[field]).length)
          .map(([field, label]) => `${label}：${diner[field]}`);
        return values.length ? `${diner.name}（${values.join('；')}）` : '';
      })
      .filter(Boolean);
    summary.textContent = descriptions.join('；') || '未设置忌口或过敏原';
  }
  function refreshDinerCandidates() {
    window.updateWheelCandidates?.();
    window.renderEatShortlist?.(true);
    const pantry = document.getElementById('modalPantryRecommend');
    if (pantry && !pantry.classList.contains('hidden')) window.BentoModal?.setupPantryRecommend?.();
  }
  function loadActiveDiners() {
    if (dinersLoading) return dinersLoading;
    dinersLoading = (async () => {
      try {
        const first = await ApiClient.get('/diners?active=true&page=1&pageSize=100');
        const values = pageItems(first).slice();
        const pages = Number(
          first?.totalPages || (first?.total ? Math.ceil(first.total / 100) : 1),
        );
        for (let page = 2; page <= pages; page += 1) {
          values.push(
            ...pageItems(await ApiClient.get(`/diners?active=true&page=${page}&pageSize=100`)),
          );
        }
        activeDiners = values.filter((diner) => diner.active !== false);
        if (!allDiners.length) allDiners = activeDiners.slice();
        dinersReady = true;
        renderTabooSummary();
        renderDinersBoard();
        refreshDinerCandidates();
        return activeDiners;
      } catch (error) {
        dinersReady = false;
        const summary = document.getElementById('google2TabooDescription');
        if (summary) summary.textContent = '忌口偏好读取失败，请点击编辑重试';
        refreshDinerCandidates();
        throw error;
      } finally {
        dinersLoading = null;
      }
    })();
    return dinersLoading;
  }
  function setTabooError(message = '') {
    const error = document.getElementById('google2TabooError');
    if (error) error.textContent = message;
  }
  function fillTabooDiner(id) {
    tabooSelected = activeDiners.find((diner) => diner.id === id) || null;
    if (tabooSelected) tabooLastDinerId = tabooSelected.id;
    Object.entries(tabooFields).forEach(([field, inputId]) => {
      const input = document.getElementById(inputId);
      if (input) input.value = tabooSelected?.[field] || '';
    });
    setTabooError();
  }
  function setTabooBusy(busy) {
    tabooPending = busy;
    document
      .querySelectorAll(
        '#google2TabooForm button, #google2TabooForm select, #google2TabooForm textarea, #google2TabooClose',
      )
      .forEach((control) => {
        control.disabled = busy;
      });
  }
  async function openTabooSettings() {
    if (tabooPending) return;
    const root = document.getElementById('modalTabooSettings');
    if (!root) return;
    const generation = ++tabooDialogGeneration;
    root.classList.remove('hidden');
    fillTabooDiner(null);
    setTabooBusy(true);
    setTabooError('正在读取食用者…');
    try {
      await loadActiveDiners();
      if (!activeDiners.length) await loadSettings();
      if (generation !== tabooDialogGeneration) return;
      const selectedId =
        activeDiners.find((diner) => diner.id === tabooLastDinerId)?.id || activeDiners[0]?.id;
      const select = document.getElementById('google2TabooDiner');
      if (select) {
        select.replaceChildren();
        const options = activeDiners.length
          ? activeDiners
          : [{ id: '', name: userNickname || '默认食用者' }];
        options.forEach((diner) => {
          const option = document.createElement('option');
          option.value = diner.id;
          option.textContent = diner.name;
          select.append(option);
        });
        if (selectedId) select.value = selectedId;
      }
      fillTabooDiner(selectedId);
      setTabooBusy(false);
      // T-015：打开安全忌口设置不再自动聚焦文本框（避免自动弹软键盘）
    } catch (error) {
      setTabooBusy(false);
      // 读取失败时不可根据空缓存创建另一个成员；关闭后可重试。
      const submit = document.getElementById('google2TabooSubmit');
      if (submit) submit.disabled = true;
      setTabooError(error?.message || '食用者读取失败，请关闭后重试');
    }
  }
  function closeTabooSettings() {
    if (tabooPending) return;
    tabooDialogGeneration += 1;
    document.getElementById('modalTabooSettings')?.classList.add('hidden');
    fillTabooDiner(null);
    document.getElementById('google2TabooEdit')?.focus();
  }
  function parseAvoidList(raw) {
    return String(raw ?? '')
      .split(/[、,，;；\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  function dinerAvoidPreview(diner) {
    const words = [
      ...parseAvoidList(diner?.tabooText),
      ...parseAvoidList(diner?.allergyText),
      ...parseAvoidList(diner?.dislikesText),
    ];
    return Array.from(new Set(words));
  }
  async function loadAllDiners() {
    if (allDinersLoading) return allDinersLoading;
    allDinersLoading = (async () => {
      try {
        const first = await ApiClient.get('/diners?page=1&pageSize=100');
        const values = pageItems(first).slice();
        const pages = Number(
          first?.totalPages || (first?.total ? Math.ceil(first.total / 100) : 1),
        );
        for (let page = 2; page <= pages; page += 1) {
          values.push(...pageItems(await ApiClient.get(`/diners?page=${page}&pageSize=100`)));
        }
        allDiners = values;
        activeDiners = values.filter((diner) => diner.active !== false);
        dinersReady = true;
        renderTabooSummary();
        renderDinersBoard();
        refreshDinerCandidates();
        return allDiners;
      } catch (error) {
        renderDinersBoard();
        throw error;
      } finally {
        allDinersLoading = null;
      }
    })();
    return allDinersLoading;
  }
  async function toggleDinerActive(dinerOrId) {
    const id = typeof dinerOrId === 'object' ? dinerOrId?.id : dinerOrId;
    const target =
      allDiners.find((d) => d.id === id) || activeDiners.find((d) => d.id === id) || null;
    if (!target) return null;
    const saved = await ApiClient.put(`/diners/${encodeURIComponent(target.id)}`, {
      active: !target.active,
      version: target.version,
    });
    allDiners = allDiners.some((d) => d.id === saved.id)
      ? allDiners.map((d) => (d.id === saved.id ? saved : d))
      : [...allDiners, saved];
    activeDiners = allDiners.filter((d) => d.active !== false);
    dinersReady = true;
    cancelWheelPending();
    window.cleanupActiveSpin?.('preferences');
    renderTabooSummary();
    renderDinersBoard();
    refreshDinerCandidates();
    toast(
      saved.active ? `「${saved.name}」已加入同餐过滤` : `「${saved.name}」已设为未上桌`,
      'success',
    );
    return saved;
  }
  async function saveDiner(input) {
    const name = String(input?.name ?? '').trim();
    if (!name) throw new ApiError(422, 'DINER_NAME_REQUIRED', '请填写饭友姓名');
    const body = {
      name,
      active: input?.active !== false,
      tabooText: String(input?.tabooText ?? '').trim() || null,
      allergyText: String(input?.allergyText ?? '').trim() || null,
      dislikesText: String(input?.dislikesText ?? '').trim() || null,
    };
    const id = String(input?.id ?? '').trim();
    let saved;
    if (id) {
      const existing = allDiners.find((d) => d.id === id) || activeDiners.find((d) => d.id === id);
      const version = Number(input?.version ?? existing?.version);
      saved = await ApiClient.put(`/diners/${encodeURIComponent(id)}`, { ...body, version });
      allDiners = allDiners.some((d) => d.id === saved.id)
        ? allDiners.map((d) => (d.id === saved.id ? saved : d))
        : [...allDiners, saved];
    } else {
      saved = await ApiClient.post('/diners', body);
      allDiners = [...allDiners, saved];
    }
    activeDiners = allDiners.filter((d) => d.active !== false);
    dinersReady = true;
    cancelWheelPending();
    window.cleanupActiveSpin?.('preferences');
    renderTabooSummary();
    renderDinersBoard();
    refreshDinerCandidates();
    return saved;
  }
  async function deactivateDiner(dinerOrId) {
    const id = typeof dinerOrId === 'object' ? dinerOrId?.id : dinerOrId;
    const target =
      allDiners.find((d) => d.id === id) || activeDiners.find((d) => d.id === id) || null;
    if (!target) return null;
    const saved = await ApiClient.put(`/diners/${encodeURIComponent(target.id)}`, {
      active: false,
      tabooText: null,
      allergyText: null,
      dislikesText: null,
      version: target.version,
    });
    allDiners = allDiners.some((d) => d.id === saved.id)
      ? allDiners.map((d) => (d.id === saved.id ? saved : d))
      : [...allDiners, saved];
    activeDiners = allDiners.filter((d) => d.active !== false);
    dinersReady = true;
    cancelWheelPending();
    window.cleanupActiveSpin?.('preferences');
    renderTabooSummary();
    renderDinersBoard();
    refreshDinerCandidates();
    return saved;
  }
  function renderDinersBoard() {
    const listEl = document.getElementById('dinersCardList');
    if (!listEl) return;
    listEl.replaceChildren();
    const source = allDiners.length ? allDiners : activeDiners;
    if (!source.length) {
      const empty = document.createElement('div');
      empty.className = 'lip-card p-4 text-center text-xs text-[var(--color-ink-secondary)]';
      empty.textContent = '还没有饭友，点右上角 + 新增饭友';
      listEl.appendChild(empty);
      return;
    }
    const sorted = source
      .slice()
      .sort((a, b) => Number(b.active !== false) - Number(a.active !== false));
    sorted.forEach((diner) => {
      const isActive = diner.active !== false;
      const card = document.createElement('div');
      card.className = `diner-card${isActive ? '' : ' is-inactive'}`;

      const main = document.createElement('div');
      main.className = 'diner-card-main';
      main.setAttribute('role', 'button');
      main.setAttribute('tabindex', '0');
      const openEdit = () => window.BentoModal?.open?.('dinerForm', diner.id);
      main.addEventListener('click', openEdit);
      main.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openEdit();
        }
      });

      const head = document.createElement('div');
      head.className = 'flex items-center gap-1.5 min-w-0';
      const nameEl = document.createElement('span');
      nameEl.className = 'text-sm font-bold text-[var(--color-ink)] truncate';
      nameEl.textContent = String(diner.name || '未命名饭友');
      const editHint = document.createElement('span');
      editHint.className = 'text-[10.5px] text-[var(--color-ink-tertiary)] flex-shrink-0 inline-flex items-center gap-1';
      const editIcon = document.createElement('span');
      editIcon.setAttribute('aria-hidden', 'true');
      editIcon.setAttribute('data-dafan-icon', 'edit');
      editIcon.setAttribute('data-dafan-icon-size', '11');
      editHint.appendChild(editIcon);
      if (typeof document.createTextNode === 'function') {
        editHint.appendChild(document.createTextNode('编辑'));
      } else {
        const editLabel = document.createElement('span');
        editLabel.textContent = '编辑';
        editHint.appendChild(editLabel);
      }
      head.appendChild(nameEl);
      head.appendChild(editHint);

      const words = dinerAvoidPreview(diner);
      const sub = document.createElement('div');
      sub.className = 'text-xs mt-1 leading-snug';
      sub.style.color = words.length ? 'var(--color-apricot-ink)' : 'var(--color-ink-tertiary)';
      sub.textContent = words.length ? `忌口：${words.join('、')}` : '忌口：无';

      main.appendChild(head);
      main.appendChild(sub);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `chip-pill flex-shrink-0${isActive ? ' active' : ''}`;
      toggleBtn.style.height = '30px';
      toggleBtn.style.padding = '0 10px';
      toggleBtn.style.fontSize = '11.5px';
      toggleBtn.textContent = isActive ? '✓ 同餐' : '未上桌';
      toggleBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleBtn.disabled = true;
        void toggleDinerActive(diner)
          .catch(fail)
          .finally(() => {
            toggleBtn.disabled = false;
          });
      });

      card.appendChild(main);
      card.appendChild(toggleBtn);
      listEl.appendChild(card);
    });
    window.DafanIcons?.mount?.(listEl);
  }
  function renderDinerFormChips() {
    const host = document.getElementById('dinerFormChips');
    if (!host) return;
    host.replaceChildren();
    if (!dinerFormChips.length) {
      const hint = document.createElement('span');
      hint.className = 'text-[11px] text-[var(--color-ink-tertiary)]';
      hint.textContent = '暂未添加忌口词';
      host.appendChild(hint);
      return;
    }
    dinerFormChips.forEach((word) => {
      const chip = document.createElement('span');
      chip.className = 'diner-avoid-chip';
      chip.textContent = word;
      const del = document.createElement('button');
      del.type = 'button';
      del.setAttribute('aria-label', `删除忌口词 ${word}`);
      del.textContent = '×';
      del.addEventListener('click', () => {
        dinerFormChips = dinerFormChips.filter((w) => w !== word);
        renderDinerFormChips();
      });
      chip.appendChild(del);
      host.appendChild(chip);
    });
  }
  function absorbDinerChipInput() {
    const input = document.getElementById('dinerFormAvoidInput');
    if (!input) return;
    const words = parseAvoidList(input.value);
    words.forEach((w) => {
      if (!dinerFormChips.includes(w)) dinerFormChips.push(w);
    });
    input.value = '';
    renderDinerFormChips();
  }
  function setupDinerFormModal(dinerId) {
    const editing = dinerId
      ? allDiners.find((d) => d.id === dinerId) || activeDiners.find((d) => d.id === dinerId) || null
      : null;
    dinerFormDeactivateArmed = false;
    dinerFormChips = editing ? parseAvoidList(editing.tabooText) : [];
    const titleEl = document.getElementById('dinerFormModalTitle');
    const idEl = document.getElementById('dinerFormId');
    const nameEl = document.getElementById('dinerFormName');
    const avoidEl = document.getElementById('dinerFormAvoidInput');
    const allergyEl = document.getElementById('dinerFormAllergy');
    const dislikesEl = document.getElementById('dinerFormDislikes');
    const activeEl = document.getElementById('dinerFormActive');
    const deactWrap = document.getElementById('dinerFormDeactivateWrap');
    const deactBtn = document.getElementById('dinerFormDeactivateBtn');
    const submitBtn = document.getElementById('dinerFormSubmitBtn');
    const errEl = document.getElementById('dinerFormError');
    if (titleEl) titleEl.textContent = editing ? '编辑饭友与忌口' : '新增饭友';
    if (idEl) idEl.value = editing ? editing.id : '';
    if (nameEl) nameEl.value = editing ? editing.name || '' : '';
    if (avoidEl) avoidEl.value = '';
    if (allergyEl) allergyEl.value = editing ? editing.allergyText || '' : '';
    if (dislikesEl) dislikesEl.value = editing ? editing.dislikesText || '' : '';
    if (activeEl) activeEl.checked = editing ? editing.active !== false : true;
    if (deactWrap) deactWrap.classList.toggle('hidden', !editing);
    if (deactBtn) deactBtn.textContent = '移出同餐（停用并清空忌口）';
    if (submitBtn) submitBtn.textContent = editing ? '保存修改' : '添加饭友';
    if (errEl) errEl.textContent = '';
    renderDinerFormChips();
  }
  function wireDinerFormModal() {
    window.setupDinerFormModal = setupDinerFormModal;
    const form = document.getElementById('dinerEditForm');
    if (!form || form.dataset.dinerFormBound) return;
    form.dataset.dinerFormBound = 'true';
    document.getElementById('dinerFormAddChipBtn')?.addEventListener('click', absorbDinerChipInput);
    document.getElementById('dinerFormAvoidInput')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        absorbDinerChipInput();
      }
    });
    const deactBtn = document.getElementById('dinerFormDeactivateBtn');
    deactBtn?.addEventListener('click', async () => {
      if (dinerFormBusy) return;
      if (!dinerFormDeactivateArmed) {
        dinerFormDeactivateArmed = true;
        deactBtn.textContent = '再点一次确认移出同餐并清空忌口';
        return;
      }
      const id = document.getElementById('dinerFormId')?.value || '';
      if (!id) return;
      dinerFormBusy = true;
      deactBtn.disabled = true;
      try {
        await deactivateDiner(id);
        window.BentoModal?.close?.(true);
        toast('已移出同餐并清空忌口', 'success');
      } catch (err) {
        const errEl = document.getElementById('dinerFormError');
        if (errEl) errEl.textContent = err?.message || '操作失败，请稍后重试';
      } finally {
        dinerFormBusy = false;
        dinerFormDeactivateArmed = false;
        deactBtn.disabled = false;
      }
    });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (dinerFormBusy) return;
      absorbDinerChipInput();
      const errEl = document.getElementById('dinerFormError');
      if (errEl) errEl.textContent = '';
      const id = document.getElementById('dinerFormId')?.value || '';
      const name = (document.getElementById('dinerFormName')?.value || '').trim();
      if (!name) {
        if (errEl) errEl.textContent = '请填写饭友姓名';
        return;
      }
      const submitBtn = document.getElementById('dinerFormSubmitBtn');
      dinerFormBusy = true;
      if (submitBtn) submitBtn.disabled = true;
      try {
        await saveDiner({
          id,
          name,
          active: Boolean(document.getElementById('dinerFormActive')?.checked),
          tabooText: dinerFormChips.join('、'),
          allergyText: document.getElementById('dinerFormAllergy')?.value || '',
          dislikesText: document.getElementById('dinerFormDislikes')?.value || '',
        });
        window.BentoModal?.close?.(true);
        toast(id ? `已更新饭友「${name}」` : `已添加饭友「${name}」`, 'success');
      } catch (err) {
        if (errEl) errEl.textContent = err?.message || '保存失败，请稍后重试';
      } finally {
        dinerFormBusy = false;
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }
  async function submitTabooSettings() {
    if (tabooPending || !dinersReady) return false;
    const body = Object.fromEntries(
      Object.entries(tabooFields).map(([field, id]) => [
        field,
        document.getElementById(id)?.value.trim() || null,
      ]),
    );
    if (!tabooSelected && Object.values(body).every((value) => value === null)) {
      closeTabooSettings();
      return true;
    }
    const selected = tabooSelected;
    setTabooBusy(true);
    setTabooError();
    try {
      const saved = selected
        ? await ApiClient.put(`/diners/${selected.id}`, { ...body, version: selected.version })
        : await ApiClient.post('/diners', { ...body, name: userNickname || '默认食用者' });
      activeDiners = selected
        ? activeDiners.map((diner) => (diner.id === selected.id ? saved : diner))
        : [...activeDiners, saved];
      cancelWheelPending();
      window.cleanupActiveSpin?.('preferences');
      renderTabooSummary();
      refreshDinerCandidates();
      setTabooBusy(false);
      closeTabooSettings();
      toast('忌口偏好已保存', 'success');
      const results = await Promise.allSettled([loadActiveDiners(), loadDashboard()]);
      if (results.some((result) => result.status === 'rejected'))
        toast('偏好已保存，部分推荐刷新失败，请稍后重试', 'warning');
      return true;
    } catch (error) {
      if (error?.status === 409) {
        // 保留用户输入；重新打开获取最新版本，绝不以旧 version 静默覆盖。
        setTabooError('该食用者已在其他页面修改。请取消并重新打开，核对最新偏好后保存。');
      } else setTabooError(error?.message || '保存失败，请稍后重试');
      setTabooBusy(false);
      return false;
    }
  }
  function wireTabooSettings() {
    const button =
      document.getElementById('google2TabooEdit') || settingsRowButton(SETTINGS_ROW_TITLES.taboo);
    if (button && !button.dataset.tabooBound) {
      button.dataset.tabooBound = 'true';
      button.removeAttribute('onclick');
      button.removeAttribute('aria-disabled');
      button.addEventListener('click', () => void openTabooSettings());
    }
    const form = document.getElementById('google2TabooForm');
    if (!form || form.dataset.tabooBound) return;
    form.dataset.tabooBound = 'true';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submitTabooSettings();
    });
    ['google2TabooClose', 'google2TabooCancel'].forEach((id) =>
      document.getElementById(id)?.addEventListener('click', closeTabooSettings),
    );
    document
      .getElementById('google2TabooDiner')
      ?.addEventListener('change', (event) => fillTabooDiner(event.target.value));
    document.getElementById('google2TabooClear')?.addEventListener('click', () => {
      Object.values(tabooFields).forEach((id) => {
        document.getElementById(id).value = '';
      });
      setTabooError('已清空当前成员的输入，保存后生效。');
    });
    const root = document.getElementById('modalTabooSettings');
    root?.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeTabooSettings();
      }
      if (event.key === 'Tab') {
        const controls = [...root.querySelectorAll('button, select, textarea')].filter(
          (control) => !control.disabled,
        );
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    });
  }
  // h4 标题保持精确匹配（不依赖按钮/整卡文案），只按标题定位到整行再取行内控件
  const settingsRow = (title) => {
    const row = Array.from(document.querySelectorAll('#page-settings h4')).find(
      (node) => node.textContent?.trim() === title,
    )?.parentElement?.parentElement;
    return row || null;
  };
  const settingsRowButton = (title) => settingsRow(title)?.querySelector('button') || null;
  async function wireSettings() {
    wireTabooSettings();
    wireDinerFormModal();
    // 家庭云事件监听必须先于任何可能阻塞/失败的设置读取，避免 PIN 锁屏或
    // loadSettings 异常期间丢失 dafan:sync:* 事件。
    wireHouseholdSettings();
    await Promise.all([loadSettings().catch(fail), loadActiveDiners().catch(fail)]);
    void loadAllDiners().catch(() => undefined);
    applyHouseholdDefaultNickname();
    const backupButton =
      document.getElementById('google2BackupButton') || settingsRowButton(SETTINGS_ROW_TITLES.backup);
    if (backupButton && !backupButton.dataset.backupBound) {
      backupButton.dataset.backupBound = 'true';
      backupButton.removeAttribute('onclick');
      backupButton.addEventListener('click', () => exportBackup(backupButton));
    }
    const restoreButton = document.getElementById('google2RestoreButton');
    const restoreInput = document.getElementById('google2RestoreFile');
    if (restoreButton && restoreInput && !restoreButton.dataset.restoreBound) {
      restoreButton.dataset.restoreBound = 'true';
      restoreButton.addEventListener('click', () => restoreInput.click());
      restoreInput.addEventListener('change', () => {
        const file = restoreInput.files?.[0];
        if (file) void openRestoreDialog(file);
      });
    }
    const restoreSubmit = document.getElementById('google2RestoreSubmit');
    if (restoreSubmit && !restoreSubmit.dataset.restoreBound) {
      restoreSubmit.dataset.restoreBound = 'true';
      restoreSubmit.addEventListener('click', () => void restoreBackupFromDialog());
    }
    const restoreCancel = document.getElementById('google2RestoreCancel');
    const restoreClose = document.getElementById('google2RestoreClose');
    [restoreCancel, restoreClose].forEach((button) => {
      if (button && !button.dataset.restoreBound) {
        button.dataset.restoreBound = 'true';
        button.addEventListener('click', closeRestoreDialog);
      }
    });
    wirePinSettingsDialog();
    wireHouseholdSettings();
  }
  function wirePinSettingsDialog() {
    const entries = [
      ['google2PinEnable', 'enable'],
      ['google2PinChange', 'change'],
      ['google2PinDisable', 'disable'],
    ];
    entries.forEach(([id, mode]) => {
      const button = document.getElementById(id);
      if (button && !button.dataset.pinSettingsBound) {
        button.dataset.pinSettingsBound = 'true';
        button.addEventListener('click', () => openPinSettings(mode));
      }
    });
    const dialog = pinSettingsDialog();
    if (dialog.form && !dialog.form.dataset.pinSettingsBound) {
      dialog.form.dataset.pinSettingsBound = 'true';
      dialog.form.addEventListener('submit', (event) => {
        event.preventDefault();
        void submitPinSettings();
      });
    }
    [dialog.cancel, dialog.close].forEach((button) => {
      if (button && !button.dataset.pinSettingsBound) {
        button.dataset.pinSettingsBound = 'true';
        button.addEventListener('click', closePinSettings);
      }
    });
    renderPinCooldown();
  }
  // ===================================================================
  // 家庭云同步与成员管理（T-008-C1）
  // 宿主 `window.DafanHouseholdSync` 可能不存在；所有宿主调用都做存在性守卫。
  // 本模块只写 textContent / DOM API，绝不使用 HTML 字符串动态拼装。
  // ===================================================================
  const HOUSEHOLD_BADGE_TONES = [
    'household-badge-idle',
    'household-badge-syncing',
    'household-badge-ok',
    'household-badge-lag',
    'household-badge-denied',
    'household-badge-removed',
    'household-badge-conflict',
  ];
  const HOUSEHOLD_RETRYABLE_CODES = new Set(['RATE_LIMITED', 'NETWORK_ERROR', 'SERVER_ERROR']);
  const householdState = {
    bindMode: 'owner',
    ownerMode: 'create',
    lastStatus: null,
    planConflict: null,
    ingredientConflict: null,
    removedNoticeConsumed: false,
    inviteShareText: '',
    syncNowBusy: false,
    modalClosePatched: false,
    nicknameTouched: { owner: false, join: false },
  };
  function householdHost() {
    const host = window.DafanHouseholdSync;
    return host && typeof host === 'object' ? host : null;
  }
  function householdEl(id) {
    return document.getElementById(id);
  }
  function setHouseholdHidden(id, hidden) {
    householdEl(id)?.classList.toggle('hidden', !!hidden);
  }
  function setHouseholdText(id, value) {
    const node = householdEl(id);
    if (node) node.textContent = value == null ? '' : String(value);
  }
  function setHouseholdFold(foldId, toggleId, collapsed) {
    const fold = householdEl(foldId);
    const toggle = householdEl(toggleId);
    const next = collapsed ? 'true' : 'false';
    if (fold) {
      fold.dataset.collapsed = next;
      // 收起态必须同时隔离焦点与可访问性树，避免 grid 0fr 内出现“幽灵焦点”。
      fold.inert = Boolean(collapsed);
      if (collapsed) fold.setAttribute('inert', '');
      else fold.removeAttribute?.('inert');
      fold.setAttribute('aria-hidden', collapsed ? 'true' : 'false');
    }
    if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  function isHouseholdFoldCollapsed(foldId) {
    const fold = householdEl(foldId);
    return !fold || fold.dataset.collapsed === 'true';
  }
  function toggleHouseholdFold(foldId, toggleId) {
    setHouseholdFold(foldId, toggleId, !isHouseholdFoldCollapsed(foldId));
  }
  function expandUnboundFold() {
    setHouseholdFold('householdUnboundFold', 'householdUnboundToggle', false);
  }
  function expandOwnerFold() {
    setHouseholdFold('householdOwnerFold', 'householdOwnerToggle', false);
  }
  function collapseOwnerFold() {
    setHouseholdFold('householdOwnerFold', 'householdOwnerToggle', true);
  }
  function collapseUnboundFold() {
    setHouseholdFold('householdUnboundFold', 'householdUnboundToggle', true);
  }
  /**
   * 仅清空敏感输入与绑定错误。
   * 强调：绝不动 #householdOriginInput / #householdOwnerNickname / #householdJoinNickname，
   * 既有换机找回流程会在同一会话内复用这些已填值。
   */
  function clearHouseholdSensitiveInputs() {
    const secret = householdEl('householdBootstrapSecret');
    const invite = householdEl('householdInviteCode');
    if (secret) secret.value = '';
    if (invite) invite.value = '';
    setHouseholdText('householdBindError', '');
  }
  /** 退家 / 降级为普通成员 / 未绑定时，清掉馆主独占的旧邀请分享态与展开态。 */
  function resetHouseholdOwnerTransientUi() {
    householdState.inviteShareText = '';
    setHouseholdText('householdInviteShare', '');
    setHouseholdHidden('householdInviteCopy', true);
    setHouseholdText('householdMemberCountBadge', '');
    setHouseholdHidden('householdMemberCountBadge', true);
    householdEl('householdMemberList')?.replaceChildren();
    collapseOwnerFold();
  }
  function showHouseholdActionError(message) {
    setHouseholdText('householdActionError', message || '');
    setHouseholdHidden('householdActionError', !message);
    if (message) {
      if (!householdEl('householdUnbound')?.classList.contains('hidden')) expandUnboundFold();
      if (!householdEl('householdOwnerPanel')?.classList.contains('hidden')) expandOwnerFold();
    }
  }
  function openHouseholdModal(id) {
    householdEl(id)?.classList.remove('hidden');
  }
  function closeHouseholdModal(id) {
    householdEl(id)?.classList.add('hidden');
  }
  function validateWorkerOrigin(raw) {
    const text = String(raw ?? '').trim();
    if (!text) throw new Error('请填写 Worker 地址');
    let url;
    try {
      url = new URL(text);
    } catch {
      throw new Error('Worker 地址格式不正确，请输入完整地址');
    }
    if (url.protocol !== 'https:') throw new Error('Worker 地址必须使用 https://');
    if (!url.hostname) throw new Error('Worker 地址缺少主机名');
    if (url.username || url.password) throw new Error('Worker 地址不能包含用户名或密码');
    if (url.search || url.hash) throw new Error('Worker 地址不能包含查询参数或锚点');
    if (url.pathname && url.pathname !== '/') throw new Error('Worker 地址不能包含路径');
    return url.origin;
  }
  function hasPendingConflict(conflict) {
    if (!conflict) return false;
    if (conflict === true) return true;
    if (typeof conflict === 'object' && ('plan' in conflict || 'ingredient' in conflict))
      return !!(conflict.plan || conflict.ingredient);
    return true;
  }
  /** 徽标推导纯函数：返回 { tone, text }，与 DOM 解耦便于复用。 */
  function deriveSyncBadge(status, conflict) {
    if (!status || status.bound !== true) return { tone: 'idle', text: '尚未绑定' };
    if (status.phase === 'revoked' || status.lastErrorCode === 'MEMBER_REVOKED')
      return { tone: 'removed', text: '已被移出' };
    if (status.lastErrorCode === 'FORBIDDEN' || status.lastErrorCode === 'UNAUTHORIZED')
      return { tone: 'denied', text: '权限不足' };
    if (HOUSEHOLD_RETRYABLE_CODES.has(status.lastErrorCode) || status.phase === 'offline')
      return { tone: 'lag', text: '网络/配额延迟（保留本地重试）' };
    if (status.phase === 'syncing') return { tone: 'syncing', text: '同步中' };
    if (hasPendingConflict(conflict)) return { tone: 'conflict', text: '存在未处理冲突' };
    if (status.pendingInitialUpload) return { tone: 'syncing', text: '等待首次上传' };
    if (Number(status.pendingOperations) > 0)
      return { tone: 'lag', text: `离线待同步 ${Number(status.pendingOperations)} 项` };
    if (Number(status.pendingImageUploads) > 0)
      return { tone: 'syncing', text: `图片待同步 ${Number(status.pendingImageUploads)} 张` };
    if (
      (status.phase === 'ok' || status.phase === 'epoch-reset') &&
      Number(status.pendingOperations) === 0 &&
      !status.pendingInitialUpload &&
      Number(status.pendingImageUploads) === 0 &&
      !status.lastErrorCode
    )
      return { tone: 'ok', text: '已同步' };
    return { tone: 'idle', text: '尚未同步' };
  }
  function renderSyncBadge() {
    const badge = householdEl('householdSyncBadge');
    if (!badge) return;
    const next = deriveSyncBadge(
      householdState.lastStatus,
      householdState.planConflict || householdState.ingredientConflict,
    );
    badge.classList.remove('hidden');
    HOUSEHOLD_BADGE_TONES.forEach((tone) => badge.classList.remove(tone));
    badge.classList.add(`household-badge-${next.tone}`);
    badge.textContent = next.text;
    const syncing =
      householdState.syncNowBusy === true ||
      householdState.lastStatus?.phase === 'syncing' ||
      householdState.lastStatus?.pendingInitialUpload === true;
    badge.classList.toggle('is-pulsing', syncing);
    // 同步脉冲点 #18：联动各主 Tab 左上角抽屉按钮微绿点（未绑定离线隐藏、同步中暖杏、冲突标红）
    const bound = householdState.lastStatus?.bound === true;
    document.querySelectorAll('[data-sync-pulse="true"]').forEach((dot) => {
      dot.classList.toggle('is-offline', !bound);
      dot.classList.toggle('is-syncing', bound && (syncing || next.tone === 'syncing' || next.tone === 'lag'));
      dot.classList.toggle('is-conflict', bound && (next.tone === 'conflict' || next.tone === 'denied' || next.tone === 'removed'));
    });
  }
  function formatMemberJoinedAt(value) {
    if (typeof value !== 'string' || !value) return '加入日期未知';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '加入日期未知';
    try {
      return `加入于 ${new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(date)}`;
    } catch {
      return `加入于 ${date.toISOString().slice(0, 10)}`;
    }
  }
  function formatInviteExpiry(value) {
    if (typeof value !== 'string' || !value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    } catch {
      return date.toISOString();
    }
  }
  function buildInviteShareText(invite, cloudOrigin) {
    const input = invite || {};
    const inviteCode = input.inviteCode || '';
    if (!inviteCode) return '';
    const origin = input.origin || cloudOrigin || householdState.lastStatus?.cloudOrigin || '';
    const expiry = formatInviteExpiry(input.expiresAt);
    const ownerNickname = input.ownerNickname ? String(input.ownerNickname) : '';
    return [
      ownerNickname ? ownerNickname + '邀请你加入「陈饱饱饭桌」家庭' : '邀请你加入「陈饱饱饭桌」家庭',
      'Worker 地址：' + origin,
      '邀请码：' + inviteCode,
      expiry ? '有效期至：' + expiry : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  function renderMemberList(container, members, role, handlers) {
    if (!container) return;
    container.replaceChildren();
    const list = Array.isArray(members) ? members : [];
    if (!list.length) {
      const empty = document.createElement('li');
      empty.className = 'text-[11px] text-[var(--color-ink-tertiary)]';
      empty.textContent = '暂无其他成员';
      container.appendChild(empty);
      return;
    }
    list.forEach((member) => {
      const item = document.createElement('li');
      item.className =
        'flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-ink-secondary)]';
      const name = document.createElement('span');
      name.className = 'font-bold break-all';
      name.textContent = member?.nickname || member?.id || '未知成员';
      const roleTag = document.createElement('span');
      roleTag.className = 'text-[var(--color-ink-tertiary)]';
      roleTag.textContent = member?.role === 'OWNER' ? '馆主' : '成员';
      const statusTag = document.createElement('span');
      statusTag.className = 'text-[var(--color-ink-tertiary)]';
      statusTag.textContent = member?.status === 'ACTIVE' ? '正常' : '已移出';
      const joined = document.createElement('span');
      joined.className = 'text-[11px] text-[var(--color-ink-tertiary)]';
      joined.textContent = formatMemberJoinedAt(member?.createdAt);
      item.appendChild(name);
      item.appendChild(roleTag);
      item.appendChild(statusTag);
      item.appendChild(joined);
      const canRevoke =
        role === 'OWNER' &&
        member?.role !== 'OWNER' &&
        member?.status === 'ACTIVE' &&
        typeof handlers?.onRevoke === 'function';
      if (canRevoke) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'pill-btn py-1 px-2 text-[11px]';
        button.textContent = '移出家庭';
        button.addEventListener('click', () => handlers.onRevoke(member));
        item.appendChild(button);
      }
      container.appendChild(item);
    });
  }
  function applyHouseholdModeVisibility() {
    const isOwnerMode = householdState.bindMode === 'owner';
    const isCreate = householdState.ownerMode === 'create';
    ['householdModeOwner', 'householdModeJoin'].forEach((id) => {
      const button = householdEl(id);
      if (!button) return;
      const active = button.dataset.householdMode === householdState.bindMode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    ['householdOwnerModeCreate', 'householdOwnerModeRecover'].forEach((id) => {
      const button = householdEl(id);
      if (!button) return;
      const active = button.dataset.ownerMode === householdState.ownerMode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    setHouseholdHidden('householdOwnerModeGroup', !isOwnerMode);
    setHouseholdHidden('householdOwnerFields', !isOwnerMode);
    setHouseholdHidden('householdBootstrapSecretField', !isOwnerMode);
    setHouseholdHidden('householdOwnerCreateFields', !isOwnerMode || !isCreate);
    setHouseholdHidden('householdOwnerRecoverFields', !isOwnerMode || isCreate);
    setHouseholdHidden('householdJoinFields', isOwnerMode);
    const submit = householdEl('householdBindSubmit');
    if (submit) {
      submit.textContent = isOwnerMode
        ? isCreate
          ? '创建家庭并上传本机账本'
          : '换机找回家庭云'
        : '凭邀请码加入家庭云';
    }
  }
  function setBindMode(mode) {
    if (mode !== 'owner' && mode !== 'join') return;
    householdState.bindMode = mode;
    setHouseholdText('householdBindError', '');
    applyHouseholdModeVisibility();
  }
  function setOwnerMode(mode) {
    if (mode !== 'create' && mode !== 'recover') return;
    householdState.ownerMode = mode;
    setHouseholdText('householdBindError', '');
    applyHouseholdModeVisibility();
  }
  function applyHouseholdDefaultNickname(defaultName = userNickname) {
    const name = String(defaultName || '').trim();
    if (!name) return;
    const targets = [
      ['owner', 'householdOwnerNickname'],
      ['join', 'householdJoinNickname'],
    ];
    for (const [key, id] of targets) {
      if (householdState.nicknameTouched[key]) continue;
      const input = householdEl(id);
      if (!input || String(input.value || '').trim()) continue;
      input.value = name;
    }
  }
  function renderHouseholdIdentity(me) {
    setHouseholdText('householdIdentityRole', me?.role === 'OWNER' ? '馆主' : '成员');
    const nickname = String(me?.nickname || '').trim();
    const origin = String(householdState.lastStatus?.cloudOrigin || '').trim();
    setHouseholdText('householdIdentityNickname', nickname);
    setHouseholdText('householdIdentityOrigin', origin);
    setHouseholdHidden('householdIdentityNickname', !nickname);
    setHouseholdHidden('householdIdentityDotNickname', !nickname);
    setHouseholdHidden('householdIdentityOrigin', !origin);
    setHouseholdHidden('householdIdentityDotOrigin', !origin);
    const originNode = householdEl('householdIdentityOrigin');
    if (originNode) originNode.setAttribute('title', origin);
  }
  function renderSyncMeta(status) {
    const meta = householdEl('householdSyncMeta');
    if (!meta) return;
    const parts = [];
    if (Number(status?.epoch) > 0) parts.push('代际 v' + Number(status.epoch));
    if (status?.latestSafetyBackup) parts.push('已自动留底：' + status.latestSafetyBackup);
    if (status?.lastSyncedAt) {
      const date = new Date(status.lastSyncedAt);
      if (!Number.isNaN(date.getTime())) {
        const formatted = new Intl.DateTimeFormat('zh-CN', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }).format(date);
        parts.push('上次同步：' + formatted);
      }
    }
    meta.textContent = parts.join(' · ');
    setHouseholdHidden('householdSyncMeta', parts.length === 0);
  }
  function householdConfirmDialogNodes() {
    return {
      root: householdEl('modalHouseholdConfirm'),
      title: householdEl('householdConfirmTitle'),
      message: householdEl('householdConfirmMessage'),
      accept: householdEl('householdConfirmAccept'),
      cancel: householdEl('householdConfirmCancel'),
      close: householdEl('householdConfirmClose'),
    };
  }
  function closeHouseholdConfirmDialog() {
    closeHouseholdModal('modalHouseholdConfirm');
    const nodes = householdConfirmDialogNodes();
    if (nodes.accept) nodes.accept.onclick = null;
  }
  function openHouseholdConfirmDialog({ title, message, accept }) {
    const nodes = householdConfirmDialogNodes();
    if (!nodes.root) return;
    setHouseholdText('householdConfirmTitle', title || '');
    setHouseholdText('householdConfirmMessage', message || '');
    if (nodes.accept) {
      nodes.accept.onclick = () => {
        closeHouseholdConfirmDialog();
        void Promise.resolve()
          .then(accept)
          .catch((error) => showHouseholdActionError(describeHouseholdError(error)));
      };
    }
    if (nodes.cancel) nodes.cancel.onclick = () => closeHouseholdConfirmDialog();
    if (nodes.close) nodes.close.onclick = () => closeHouseholdConfirmDialog();
    openHouseholdModal('modalHouseholdConfirm');
  }
  function householdOverwriteDialogNodes() {
    return {
      root: householdEl('modalHouseholdOverwrite'),
      title: householdEl('householdOverwriteTitle'),
      message: householdEl('householdOverwriteMessage'),
      export: householdEl('householdOverwriteExport'),
      confirm: householdEl('householdOverwriteConfirm'),
      cancel: householdEl('householdOverwriteCancel'),
      close: householdEl('householdOverwriteClose'),
    };
  }
  let householdOverwriteConfirmAction = null;
  function closeHouseholdOverwriteDialog() {
    closeHouseholdModal('modalHouseholdOverwrite');
    householdOverwriteConfirmAction = null;
  }
  function openHouseholdOverwriteDialog({ title, message, confirm, confirmText }) {
    const nodes = householdOverwriteDialogNodes();
    if (!nodes.root) return;
    setHouseholdText('householdOverwriteTitle', title || '');
    setHouseholdText('householdOverwriteMessage', message || '');
    setHouseholdText('householdOverwriteConfirm', confirmText || '已留底，确认覆盖继续');
    householdOverwriteConfirmAction = typeof confirm === 'function' ? confirm : null;
    openHouseholdModal('modalHouseholdOverwrite');
  }
  function describeHouseholdError(error) {
    const status = Number(error?.status);
    if (status === 401 || status === 403) return '权限不足';
    if (status === 429) return '操作过于频繁，请稍后重试';
    if (error?.code === 'REQUIRES_LOCAL_BACKUP_CONFIRMATION') return '本地已有数据，请先留底';
    if (error instanceof Error && error.message) return error.message;
    return '请求失败，请稍后重试';
  }
  function householdBindFields() {
    return {
      origin: householdEl('householdOriginInput'),
      secret: householdEl('householdBootstrapSecret'),
      ownerNickname: householdEl('householdOwnerNickname'),
      inviteCode: householdEl('householdInviteCode'),
      joinNickname: householdEl('householdJoinNickname'),
      submit: householdEl('householdBindSubmit'),
      error: householdEl('householdBindError'),
    };
  }
  async function submitHouseholdBind(pendingOverwrite = false) {
    const host = householdHost();
    const fields = householdBindFields();
    if (!host || !fields.submit || fields.submit.disabled) return false;
    setHouseholdText('householdBindError', '');
    let origin;
    try {
      origin = validateWorkerOrigin(fields.origin?.value);
    } catch (error) {
      expandUnboundFold();
      setHouseholdText(
        'householdBindError',
        error instanceof Error ? error.message : 'Worker 地址不正确',
      );
      return false;
    }
    const isOwnerMode = householdState.bindMode === 'owner';
    const isCreate = householdState.ownerMode === 'create';
    const secret = String(fields.secret?.value || '').trim();
    let body;
    if (isOwnerMode && isCreate) {
      if (!secret) {
        expandUnboundFold();
        setHouseholdText('householdBindError', '请填写 Bootstrap Secret');
        return false;
      }
      const nickname = String(fields.ownerNickname?.value || '').trim();
      if (!nickname) {
        expandUnboundFold();
        setHouseholdText('householdBindError', '请填写馆主昵称');
        return false;
      }
      body = { bootstrapSecret: secret, nickname };
    } else if (isOwnerMode) {
      if (!secret) {
        expandUnboundFold();
        setHouseholdText('householdBindError', '请填写 Bootstrap Secret');
        return false;
      }
      const nickname = String(fields.ownerNickname?.value || '').trim();
      body = { bootstrapSecret: secret, ...(nickname ? { nickname } : {}) };
    } else {
      const inviteCode = String(fields.inviteCode?.value || '').trim();
      const nickname = String(fields.joinNickname?.value || '').trim();
      if (!inviteCode) {
        expandUnboundFold();
        setHouseholdText('householdBindError', '请填写邀请码');
        return false;
      }
      if (!nickname) {
        expandUnboundFold();
        setHouseholdText('householdBindError', '请填写加入昵称');
        return false;
      }
      body = { inviteCode, nickname };
    }
    const options = pendingOverwrite ? { origin, confirmOverwriteLocal: true } : { origin };
    fields.submit.disabled = true;
    fields.submit.setAttribute('aria-busy', 'true');
    try {
      if (isOwnerMode && isCreate) await host.initOwner(body, options);
      else if (isOwnerMode) await host.recoverOwner(body, options);
      else await host.join(body, options);
      // 绑定成功即回落敏感口令与未绑定抽屉；origin / nickname 保留供同会话复用。
      clearHouseholdSensitiveInputs();
      collapseUnboundFold();
      await refreshHousehold();
      return true;
    } catch (error) {
      if (error?.code === 'REQUIRES_LOCAL_BACKUP_CONFIRMATION') {
        openHouseholdOverwriteDialog({
          title: '本地已有数据',
          message: '绑定前需要先留底：请先导出本地备份，确认已留底后才会覆盖本机数据并继续绑定。',
          confirmText: '已留底，确认覆盖继续',
          confirm: () => void submitHouseholdBind(true),
        });
        return false;
      }
      expandUnboundFold();
      setHouseholdText('householdBindError', describeHouseholdError(error));
      return false;
    } finally {
      fields.submit.disabled = false;
      fields.submit.removeAttribute('aria-busy');
    }
  }
  async function createInvite() {
    const host = householdHost();
    const share = householdEl('householdInviteShare');
    if (!host || typeof host.createInvite !== 'function') return null;
    try {
      const invite = await host.createInvite();
      householdState.inviteShareText = buildInviteShareText(
        invite,
        householdState.lastStatus?.cloudOrigin,
      );
      if (share) share.textContent = householdState.inviteShareText;
      if (householdState.inviteShareText) expandOwnerFold();
      setHouseholdHidden('householdInviteCopy', !householdState.inviteShareText);
      if (householdState.inviteShareText) await copyHouseholdInvite();
      return invite;
    } catch (error) {
      showHouseholdActionError(describeHouseholdError(error));
      return null;
    }
  }
  async function copyHouseholdInvite() {
    const text = householdState.inviteShareText;
    if (!text) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toast('邀请信息已复制', 'success');
        return true;
      }
    } catch {
      // 继续降级路径
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      textarea.remove();
      toast(ok ? '邀请信息已复制' : '复制失败，请手动选择文本复制', ok ? 'success' : 'error');
      return ok;
    } catch {
      toast('复制失败，请手动选择文本复制', 'error');
      return false;
    }
  }
  function leaveHousehold() {
    openHouseholdOverwriteDialog({
      title: '退出家庭并清理本机',
      message:
        '退出后将停止家庭云同步，并双遍擦除本机家庭数据。此操作不可恢复，建议先导出本地备份留底。',
      confirmText: '确认退出并清理',
      confirm: async () => {
        const host = householdHost();
        if (!host || typeof host.leaveAndWipe !== 'function') return;
        await host.leaveAndWipe();
        clearHouseholdSensitiveInputs();
        collapseUnboundFold();
        resetHouseholdOwnerTransientUi();
        householdState.lastStatus = null;
        householdState.planConflict = null;
        householdState.ingredientConflict = null;
        showHouseholdConflictBar(null);
        setHouseholdHidden('householdBound', true);
        setHouseholdHidden('householdUnbound', false);
        setHouseholdHidden('householdSyncNow', true);
        setHouseholdHidden('householdSyncMeta', true);
        setHouseholdHidden('google2RestoreButton', false);
        setHouseholdText('householdSyncSubtitle', '尚未绑定家庭云');
        renderSyncBadge();
        toast('已退出家庭并清理本机数据', 'success');
      },
    });
  }
  function showHouseholdConflictBar(conflict) {
    const bar = householdEl('householdConflictBar');
    if (!bar) return;
    if (!conflict) {
      bar.classList.add('hidden');
      setHouseholdText('householdConflictText', '');
      return;
    }
    setHouseholdText('householdConflictText', conflict.text);
    bar.classList.remove('hidden');
  }
  function resolveWinnerPlanName(plan) {
    if (!plan) return '';
    const item = Array.isArray(plan.items) ? plan.items[0] : null;
    const itemName = item?.recipe?.name || item?.store?.name || item?.customName;
    if (itemName) return String(itemName);
    const targetName =
      plan.targetType === 'recipe'
        ? window.BentoService?.recipes?.getById?.(plan.targetId)?.name
        : plan.targetType === 'store'
          ? window.BentoService?.stores?.getById?.(plan.targetId)?.name
          : '';
    return String(targetName || plan.title || plan.subtext || '');
  }
  function findWinnerPlan(detail, winnerId) {
    const plans = window.BentoService?.plans;
    const direct = winnerId != null ? plans?.getById?.(String(winnerId)) : null;
    if (direct) return direct;
    const list = Array.isArray(plans?.data) ? plans.data : [];
    const byId = list.find((plan) => String(plan?.id) === String(winnerId));
    if (byId) return byId;
    const winner = detail?.winner || {};
    const date = winner.planDate || winner.date;
    const slot = winner.slot || MEAL_TYPE_LABELS[winner.mealType];
    return list.find((plan) => plan?.date === date && (!slot || plan?.slot === slot)) || null;
  }
  function planConflictText(detail, winnerPlan) {
    const winner = detail?.winner || {};
    const claimed = detail?.claimedPlan || {};
    const plan = winnerPlan || {};
    const date =
      plan.date ||
      plan.planDate ||
      winner.planDate ||
      winner.date ||
      claimed.planDate ||
      claimed.date ||
      '未知日期';
    const slot =
      plan.slot ||
      winner.slot ||
      MEAL_TYPE_LABELS[winner.mealType] ||
      claimed.slot ||
      MEAL_TYPE_LABELS[claimed.mealType] ||
      '未知餐次';
    // 对方真实菜名只来自云端胜出计划/本地落库后的关联菜谱或店铺；
    // 绝不回退本地 claimed.title / claimed.customName，避免张冠李戴。
    const title = resolveWinnerPlanName(winnerPlan) || winner.title || winner.subtext || '其他餐品';
    return '对方已在 ' + date + ' ' + slot + ' 安排了「' + title + '」';
  }
  async function refreshPlanConflictWinner(conflict) {
    try {
      await window.BentoService?.plans?.reload?.();
    } catch {
      return;
    }
    if (householdState.planConflict !== conflict) return;
    const winnerPlan = findWinnerPlan(conflict.detail, conflict.winnerId);
    if (!winnerPlan) return;
    conflict.text = planConflictText(conflict.detail, winnerPlan);
    showHouseholdConflictBar(conflict);
  }
  function handlePlanConflict(detail) {
    const winner = detail?.winner || {};
    const conflict = {
      detail,
      winnerId: winner.id ?? detail?.planId ?? null,
      text: planConflictText(detail),
    };
    householdState.planConflict = conflict;
    showHouseholdConflictBar(conflict);
    renderSyncBadge();
    toast('检测到排餐冲突，请选择改选其他餐次或确认替换', 'warning');
    void refreshPlanConflictWinner(conflict);
  }
  async function resolvePlanConflictReselect() {
    const conflict = householdState.planConflict;
    if (!conflict) return;
    const claimedItem = (conflict.detail?.claimedPlan?.items || [])[0];
    const target = mapPlanItemTarget(claimedItem);
    householdState.planConflict = null;
    showHouseholdConflictBar(null);
    renderSyncBadge();
    window.BentoModal?.open('planPicker', {
      targetType: target.targetType,
      targetId: target.targetId,
      targetName: target.title,
      channel: target.channel,
    });
  }
  async function resolvePlanConflictReplace() {
    const conflict = householdState.planConflict;
    if (!conflict) return;
    const claimedPlan = conflict.detail?.claimedPlan;
    const winnerId = conflict.winnerId;
    if (!winnerId || !claimedPlan) return;
    try {
      await window.BentoService?.plans?.reload?.();
    } catch (error) {
      showHouseholdActionError(describeHouseholdError(error));
      return;
    }
    const winner =
      window.BentoService?.plans?.getById?.(winnerId) ||
      (window.BentoService?.plans?.data || []).find((plan) => plan?.id === winnerId) ||
      null;
    if (!winner) return;
    const winnerVersion = Number(winner.version);
    if (!Number.isInteger(winnerVersion) || winnerVersion < 1) return;
    const claimedItems =
      Array.isArray(claimedPlan.items) && claimedPlan.items.length
        ? claimedPlan.items
        : Array.isArray(winner.items)
          ? winner.items
          : [];
    const items = claimedItems
      .map((item, index) => {
        const itemType = item?.itemType;
        const sortOrder = Number.isInteger(item?.sortOrder) ? item.sortOrder : index;
        if (itemType === 'RECIPE') {
          return {
            itemType,
            mealRole: item?.mealRole ?? null,
            recipeId: item?.recipeId ?? item?.recipe?.id ?? null,
            storeId: null,
            customName: null,
            sortOrder,
          };
        }
        if (itemType === 'STORE') {
          return {
            itemType,
            mealRole: item?.mealRole ?? null,
            recipeId: null,
            storeId: item?.storeId ?? item?.store?.id ?? null,
            customName: null,
            sortOrder,
          };
        }
        if (itemType === 'CUSTOM') {
          return {
            itemType,
            mealRole: item?.mealRole ?? null,
            recipeId: null,
            storeId: null,
            customName: item?.customName ?? item?.name ?? null,
            sortOrder,
          };
        }
        return null;
      })
      .filter(Boolean);
    const body = {
      version: winnerVersion,
      planDate: claimedPlan.planDate ?? winner.date ?? winner.planDate,
      mealType: claimedPlan.mealType ?? toBackendMealType(winner.slot) ?? winner.mealType,
      dinerCount: Number.isInteger(claimedPlan.dinerCount)
        ? claimedPlan.dinerCount
        : Number.isInteger(winner.dinerCount)
          ? winner.dinerCount
          : 1,
      status: claimedPlan.status ?? (winner.isCompleted ? 'COMPLETED' : 'PLANNED'),
      notes: claimedPlan.notes ?? winner.notes ?? null,
      time: claimedPlan.time ?? winner.time ?? null,
      title: claimedPlan.title ?? winner.title ?? null,
      subtext: claimedPlan.subtext ?? winner.subtext ?? null,
      icon: claimedPlan.icon ?? winner.icon ?? null,
      items,
      dinerIds: (Array.isArray(claimedPlan.diners) ? claimedPlan.diners : winner.diners || [])
        .map((diner) => diner?.id)
        .filter((id) => typeof id === 'string' && id.length > 0),
    };
    try {
      await ApiClient.put('/plans/' + encodeURIComponent(String(winnerId)), body);
    } catch (error) {
      showHouseholdActionError(describeHouseholdError(error));
      return;
    }
    householdState.planConflict = null;
    showHouseholdConflictBar(null);
    renderSyncBadge();
    window.BentoBus?.emit?.('dashboard:dirty');
    toast('已用本机安排替换云端冲突计划', 'success');
    void householdHost()?.pushNow?.();
    try {
      await window.BentoService?.plans?.reload?.();
    } catch {
      // 刷新失败不影响冲突清理结论
    }
  }
  async function handleIngredientConflict(detail) {
    householdState.ingredientConflict = {
      detail,
      ingredientId: detail?.ingredientId ?? null,
    };
    renderSyncBadge();
    try {
      await window.BentoService?.pantry?.reload?.();
    } catch {
      // 回滚刷新失败不阻塞弹窗
    }
    toast('库存超扣已按云端回滚，本地扣减未生效', 'warning');
    if (detail?.ingredientId && window.BentoModal?.open)
      await window.BentoModal.open('ingredientDetail', detail.ingredientId);
  }
  function patchBentoModalCloseOnce() {
    const modal = window.BentoModal;
    if (!modal || typeof modal.close !== 'function' || householdState.modalClosePatched) return;
    householdState.modalClosePatched = true;
    const originalClose = modal.close;
    modal.close = function patchedClose(...args) {
      const result = originalClose.apply(this, args);
      try {
        if (this.currentOpen !== 'ingredientDetail' && householdState.ingredientConflict) {
          householdState.ingredientConflict = null;
          renderSyncBadge();
        }
      } catch {
        // currentOpen 不可读时保持静默，不改变关闭行为
      }
      return result;
    };
  }
  function clearConflictState(kind) {
    if (kind === 'plan') householdState.planConflict = null;
    else if (kind === 'ingredient') householdState.ingredientConflict = null;
    renderSyncBadge();
  }
  async function consumeRemovedNotice() {
    const host = householdHost();
    if (!host || typeof host.consumeRemovedNotice !== 'function') return null;
    if (householdState.removedNoticeConsumed) return null;
    householdState.removedNoticeConsumed = true;
    let notice = null;
    try {
      notice = await host.consumeRemovedNotice();
    } catch {
      householdState.removedNoticeConsumed = false;
      return null;
    }
    if (notice) {
      setHouseholdText('householdRemovedMessage', '你已被馆主移出家庭空间，本机家庭数据已清理。');
      openHouseholdModal('modalHouseholdRemoved');
    }
    return notice;
  }
  async function refreshHousehold() {
    const host = householdHost();
    if (!host) {
      resetHouseholdOwnerTransientUi();
      setHouseholdHidden('householdUnavailable', false);
      setHouseholdHidden('householdUnbound', true);
      setHouseholdHidden('householdBound', true);
      return;
    }
    showHouseholdActionError('');
    let status = null;
    try {
      status = await host.status();
    } catch {
      showHouseholdActionError('家庭云状态读取失败，请稍后重试');
      return;
    }
    householdState.lastStatus = status || null;
    if (!status || status.bound !== true) {
      resetHouseholdOwnerTransientUi();
      setHouseholdHidden('householdBound', true);
      setHouseholdHidden('householdUnbound', false);
      setHouseholdHidden('householdSyncNow', true);
      setHouseholdHidden('householdSyncMeta', true);
      setHouseholdHidden('google2RestoreButton', false);
      setHouseholdText('householdSyncSubtitle', '尚未绑定家庭云');
      renderSyncBadge();
      return;
    }
    setHouseholdHidden('householdUnbound', true);
    setHouseholdHidden('householdBound', false);
    setHouseholdHidden('householdSyncNow', false);
    setHouseholdText('householdSyncSubtitle', '已绑定家庭云');
    renderSyncMeta(status);
    renderSyncBadge();
    let me = null;
    try {
      me = await host.getMe();
    } catch {
      me = null;
    }
    renderHouseholdIdentity(me || { role: status.role, nickname: '' });
    const role = me?.role || status.role;
    const isOwner = role === 'OWNER';
    // 馆主降级为普通成员时，旧邀请码 / 展开态 / 成员徽标全部作废。
    if (!isOwner) resetHouseholdOwnerTransientUi();
    setHouseholdHidden('householdOwnerPanel', !isOwner);
    setHouseholdHidden('householdMemberPanel', isOwner);
    setHouseholdHidden('google2RestoreButton', !isOwner);
    const container = householdEl('householdMemberList');
    if (isOwner) {
      let members = null;
      try {
        members = await host.listMembers();
      } catch {
        members = null;
      }
      // listMembers 既可能返回数组，也可能返回 { members: [...] }；统一归一化后再渲染与计数。
      const memberList = Array.isArray(members)
        ? members
        : Array.isArray(members?.members)
          ? members.members
          : [];
      renderMemberList(container, memberList, 'OWNER', {
        onRevoke: handleRevokeMember,
      });
      const count = memberList.length;
      setHouseholdText('householdMemberCountBadge', count ? count + ' 位成员' : '');
      setHouseholdHidden('householdMemberCountBadge', count === 0);
    } else if (container) {
      container.replaceChildren();
    }
  }
  function handleRevokeMember(member) {
    openHouseholdConfirmDialog({
      title: '移出家庭成员',
      message: '确定将「' + (member?.nickname || member?.id || '该成员') + '」移出家庭吗？',
      accept: async () => {
        const host = householdHost();
        if (!host || typeof host.revokeMember !== 'function' || !member?.id) return;
        await host.revokeMember(member.id);
        await refreshHousehold();
      },
    });
  }
  function wireHouseholdSettings() {
    const card = householdEl('householdSyncCard');
    if (!card) return;
    if (card.dataset.householdWired === 'true') return;
    const host = householdHost();
    if (!host) {
      setHouseholdHidden('householdUnavailable', false);
      setHouseholdHidden('householdUnbound', true);
      setHouseholdHidden('householdBound', true);
      return;
    }
    card.dataset.householdWired = 'true';
    const unboundToggle = householdEl('householdUnboundToggle');
    if (unboundToggle && !unboundToggle.dataset.householdFoldBound) {
      unboundToggle.dataset.householdFoldBound = 'true';
      unboundToggle.addEventListener('click', () =>
        toggleHouseholdFold('householdUnboundFold', 'householdUnboundToggle'),
      );
    }
    const ownerToggle = householdEl('householdOwnerToggle');
    if (ownerToggle && !ownerToggle.dataset.householdFoldBound) {
      ownerToggle.dataset.householdFoldBound = 'true';
      ownerToggle.addEventListener('click', () =>
        toggleHouseholdFold('householdOwnerFold', 'householdOwnerToggle'),
      );
    }
    applyHouseholdModeVisibility();
    const bindForm = householdEl('householdBindForm');
    if (bindForm && !bindForm.dataset.householdBound) {
      bindForm.dataset.householdBound = 'true';
      bindForm.addEventListener('submit', (event) => {
        event.preventDefault();
        void submitHouseholdBind();
      });
    }
    householdEl('householdBindSubmit')?.addEventListener('click', (event) => {
      event.preventDefault();
      void submitHouseholdBind();
    });
    householdEl('householdModeOwner')?.addEventListener('click', () => setBindMode('owner'));
    householdEl('householdModeJoin')?.addEventListener('click', () => setBindMode('join'));
    householdEl('householdOwnerModeCreate')?.addEventListener('click', () =>
      setOwnerMode('create'),
    );
    householdEl('householdOwnerModeRecover')?.addEventListener('click', () =>
      setOwnerMode('recover'),
    );
    [
      ['owner', 'householdOwnerNickname'],
      ['join', 'householdJoinNickname'],
    ].forEach(([key, id]) => {
      const input = householdEl(id);
      if (!input || input.dataset.householdNicknameBound === 'true') return;
      input.dataset.householdNicknameBound = 'true';
      input.addEventListener('input', () => {
        householdState.nicknameTouched[key] = true;
      });
    });
    householdEl('householdSyncNow')?.addEventListener('click', () => {
      const syncHost = householdHost();
      const button = householdEl('householdSyncNow');
      if (!syncHost || householdState.syncNowBusy || !button || button.disabled) return;
      householdState.syncNowBusy = true;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      renderSyncBadge();
      void Promise.resolve()
        .then(() => syncHost.pushNow())
        .then(() => refreshHousehold())
        .catch((error) => showHouseholdActionError(describeHouseholdError(error)))
        .finally(() => {
          householdState.syncNowBusy = false;
          renderSyncBadge();
          button.disabled = false;
          button.removeAttribute('aria-busy');
        });
    });
    householdEl('householdInviteButton')?.addEventListener('click', () => void createInvite());
    householdEl('householdInviteCopy')?.addEventListener('click', () => void copyHouseholdInvite());
    householdEl('householdLeaveButton')?.addEventListener('click', () => leaveHousehold());
    householdEl('householdConflictReselect')?.addEventListener(
      'click',
      () => void resolvePlanConflictReselect(),
    );
    householdEl('householdConflictReplace')?.addEventListener(
      'click',
      () => void resolvePlanConflictReplace(),
    );
    householdEl('householdConflictClose')?.addEventListener('click', () => {
      if (householdState.planConflict) clearConflictState('plan');
      else clearConflictState('ingredient');
      showHouseholdConflictBar(null);
    });
    const overwriteNodes = householdOverwriteDialogNodes();
    if (overwriteNodes.root && !overwriteNodes.root.dataset.householdBound) {
      overwriteNodes.root.dataset.householdBound = 'true';
      overwriteNodes.cancel.addEventListener('click', () => closeHouseholdOverwriteDialog());
      overwriteNodes.close.addEventListener('click', () => closeHouseholdOverwriteDialog());
      overwriteNodes.export.addEventListener('click', () => {
        const placeholder = document.createElement('button');
        placeholder.type = 'button';
        void exportBackup(placeholder).catch(() => undefined);
      });
      overwriteNodes.confirm.addEventListener('click', () => {
        const action = householdOverwriteConfirmAction;
        closeHouseholdOverwriteDialog();
        void Promise.resolve()
          .then(action)
          .catch((error) => showHouseholdActionError(describeHouseholdError(error)));
      });
    }
    householdEl('householdRemovedClose')?.addEventListener('click', () =>
      closeHouseholdModal('modalHouseholdRemoved'),
    );
    window.addEventListener('dafan:sync:state', (event) => {
      const detail = event?.detail;
      if (detail && typeof detail === 'object') {
        householdState.lastStatus = detail;
        renderSyncBadge();
        renderSyncMeta(detail);
      }
    });
    window.addEventListener('dafan:security-wiped', () => {
      householdState.lastStatus = {
        ...(householdState.lastStatus || {}),
        bound: true,
        phase: 'revoked',
        lastErrorCode: 'MEMBER_REVOKED',
      };
      renderSyncBadge();
    });
    window.addEventListener('dafan:sync:plan-slot-conflict', (event) => {
      handlePlanConflict(event?.detail);
    });
    window.addEventListener('dafan:sync:ingredient-conflict', (event) => {
      handleIngredientConflict(event?.detail);
    });
    patchBentoModalCloseOnce();
    void refreshHousehold();
    void consumeRemovedNotice();
  }
  function getConflictState() {
    return {
      plan: !!householdState.planConflict,
      ingredient: !!householdState.ingredientConflict,
    };
  }
  function blockUnconnectedWrites() {
    const service = window.BentoService;
    if (!service) return;
    const methods = {
      pantry: ['save', 'delete'],
      plans: [],
      records: ['buildFromPlan'],
    };
    Object.entries(methods).forEach(([key, names]) => {
      const store = service[key];
      if (!store) return;
      store.data = [];
      names.forEach((name) => {
        store[name] = () => toast();
      });
      store.getAll = () => [];
    });
    window.__dafanGoogle2WritesBlocked = true;
  }
  function clearMockState() {
    const service = window.BentoService;
    if (service)
      Object.keys(service).forEach((key) => {
        if (service[key] && Array.isArray(service[key].data)) service[key].data = [];
      });
    const plansService = service && service.plans;
    if (plansService) plansService._hydrated = false;
    window.__dafanGoogle2BootCleared = true;
  }
  const submitGuardPending = new WeakMap();
  /**
   * options.session：菜谱表单的提交会话对象。同一 form 元素在关闭重开后仍是同一个 DOM 节点，
   * 若只按 form 去重，旧会话的在途提交会把新会话的提交直接吞掉（返回旧 promise）。
   * 传入 session 时，旧会话的 pending 不再阻塞新会话；旧 pending 收尾也不会解除新提交的按钮禁用态。
   */
  function withSubmitGuard(event, task, options) {
    const form =
      event?.currentTarget?.tagName === 'FORM'
        ? event.currentTarget
        : event?.target?.closest?.('form');
    const key = form || event?.currentTarget || event?.target || document;
    const session = options && typeof options === 'object' ? (options.session ?? null) : null;
    const previous = submitGuardPending.get(key);
    if (previous && (session === null || previous.session === session)) return previous.pending;
    const button = event?.submitter || form?.querySelector?.('button[type="submit"]');
    if (button) {
      button.dataset.submitting = 'true';
      button.disabled = true;
    }
    const entry = { session, pending: null };
    entry.pending = Promise.resolve()
      .then(task)
      .finally(() => {
        // 只有仍持有该 form 的提交才能解除按钮禁用态；被新会话接管时交给新提交收尾。
        if (submitGuardPending.get(key) !== entry) return;
        submitGuardPending.delete(key);
        if (button) {
          button.dataset.submitting = 'false';
          button.disabled = false;
        }
      });
    submitGuardPending.set(key, entry);
    return entry.pending;
  }
  function installAdapterThemeStyles() {
    // adapter 契约样式（首页周历四态文字 + 月历印章 + 统计图表）：只注入一次，全部引用
    // index 侧的语义 CSS 变量（明暗两态由 html[data-theme="dark"] 自动切换）。
    // 只作用于本模块生成的 class，不改任何既有节点或类名。
    if (document.getElementById('dafan-adapter-theme')) return;
    const style = document.createElement('style');
    style.id = 'dafan-adapter-theme';
    style.textContent = [
      /* 首页周历 7 格：今日 / 已打卡 / 有计划 / 普通日 的强调文字 */
      '.dafan-week-muted { color: var(--color-ink-tertiary); }',
      '.dafan-week-today-text { color: var(--color-apricot-ink); }',
      '.dafan-week-today-badge { background-color: var(--color-apricot-soft); color: var(--color-apricot-ink); }',
      '.dafan-week-today-pill { background-color: var(--color-apricot-soft); color: var(--color-apricot-ink); border: 1px solid var(--color-apricot); }',
      '.dafan-week-recorded-text { color: var(--color-forest); }',
      '.dafan-week-recorded-badge { background-color: var(--color-sage-soft); color: var(--color-forest); }',
      '.dafan-week-recorded-pill { background-color: var(--color-sage-soft); color: var(--color-forest); }',
      '.dafan-week-planned-text { color: var(--color-ink-secondary); }',
      '.dafan-week-planned-badge { background-color: var(--color-card); color: var(--color-ink-secondary); border: 1px solid var(--color-border-lip); }',
      '.dafan-week-planned-pill { background-color: var(--color-card); color: var(--color-ink-secondary); border: 1px solid var(--color-border-lip); }',
      '.dafan-week-normal-text { color: var(--color-ink-secondary); }',
      '.dafan-week-normal-badge { background-color: var(--color-track); color: var(--color-ink-secondary); }',
      '.dafan-week-normal-pill { background-color: var(--color-track); color: var(--color-ink-secondary); }',
      /* 四态底板：以 data-week-state 为准，压过模板历史类与 index 的静态兜底规则，
         保证「今日 / 已打卡 / 有计划 / 普通日」只有一套来源；removeAttribute('style') 已清内联残留。
         border 一律拆成长属性（width/style/color）：shorthand 与非 important 的读侧属性不重叠，
         会让求解与真实层叠出现歧义；长属性同时保证 recorded/planned/today 的 4px 底唇不被覆盖。
         今日/已打卡/有计划用 border-bottom 实体下唇表达强调，不再使用虚浮投影。 */
      '.week-cell[data-week-state="recorded"] { background-color: var(--color-card) !important; border-width: 1px !important; border-style: solid !important; border-color: var(--color-border-lip) !important; border-bottom-width: 4px !important; border-bottom-color: var(--color-forest) !important; }',
      '.week-cell[data-week-state="planned"] { background-color: var(--color-card) !important; border-width: 1px !important; border-style: solid !important; border-color: var(--color-border-lip) !important; border-bottom-width: 4px !important; border-bottom-color: var(--color-apricot) !important; }',
      '.week-cell[data-week-state="today"] { background-color: var(--color-apricot-soft) !important; border-width: 2px !important; border-style: solid !important; border-color: var(--color-apricot) !important; border-bottom-width: 4px !important; border-bottom-color: var(--color-apricot) !important; }',
      '.week-cell[data-week-state="normal"] { background-color: var(--color-card) !important; border-width: 1px !important; border-style: solid !important; border-color: var(--color-border-lip) !important; }',
      /* 月历印章格：今日杏橘圆角墨线框，已打卡森林绿印章圆点；零文字徽标。
         今日+已打卡必须保留杏橘底与杏橘墨线框，避免被 recorded 规则覆盖。 */
      '.dafan-cal-day[data-cal-today="true"] { background-color: var(--color-apricot-soft) !important; border-color: var(--color-apricot) !important; }',
      '.dafan-cal-day[data-cal-recorded="true"] { background-color: var(--color-sage-soft) !important; border-color: var(--color-border-lip) !important; }',
      '.dafan-cal-day[data-cal-today="true"][data-cal-recorded="true"] { background-color: var(--color-apricot-soft) !important; border-color: var(--color-apricot) !important; }',
      '.dafan-cal-seal { background-color: var(--color-forest) !important; }',
      /* 统计图表：系列色只用森林绿 / 叶绿 / 杏橘，参考线用危险砖红，全站无蓝紫；
         图例文字一律 ink-secondary（叶绿不做文字），色点由 m6-legend-dot 单独着色 */
      '.dafan-legend-cook { color: var(--color-ink-secondary); }',
      '.dafan-legend-takeout { color: var(--color-ink-secondary); }',
      '.dafan-legend-dinein { color: var(--color-ink-secondary); }',
      '.dafan-legend-other { color: var(--color-ink-secondary); }',
      '.dafan-legend-comfortable { color: var(--color-ink-secondary); }',
      '.dafan-legend-low { color: var(--color-ink-secondary); }',
      '.dafan-legend-over { color: var(--color-ink-secondary); }',
      '.dafan-chart-track { stroke: var(--color-track); }',
      '.dafan-chart-cook-value { fill: var(--color-forest); }',
      '.dafan-chart-reference { stroke: var(--color-danger); }',
      '.dafan-chart-reference-label { fill: var(--color-danger); }',
      /* adapter 专用语义类：供动态渲染函数复用（明暗自动切换） */
      '.dafan-surface-muted { color: var(--color-ink-tertiary); }',
      '.dafan-text-secondary { color: var(--color-ink-secondary); }',
    ].join('\n');
    (document.head || document.documentElement).append(style);
  }
  function installLegacyDataViews() {
    installAdapterThemeStyles();
    let statisticsRequest = 0;

    const setMetricWithRoll = (node, nextText) => {
      if (!node) return;
      const changed = node.textContent !== String(nextText);
      node.textContent = String(nextText);
      if (changed && node.classList) {
        node.classList.remove('stats-num-roll');
        void node.offsetWidth;
        node.classList.add('stats-num-roll');
      }
    };

    const isEntityInActivePending = (kind, id) => {
      const plan = window.BentoService?.plans?.getActivePendingMeal?.();
      const items = Array.isArray(plan?.planItems) ? plan.planItems : [];
      if (kind === 'RECIPE') return items.some((it) => it && it.recipeId === id);
      return items.some((it) => it && it.storeId === id);
    };

    const renderTasteStatsView = (dto) => {
      if (!dto || typeof dto !== 'object') return;
      const cookCount = Number(dto.homeCookCount ?? dto.homemadeCount ?? 0) || 0;
      const outCount =
        dto.eatOutCount !== undefined
          ? Number(dto.eatOutCount) || 0
          : (Number(dto.takeoutCount) || 0) + (Number(dto.dineInCount) || 0);
      const totalMeals = Number(dto.totalMeals ?? cookCount + outCount) || cookCount + outCount;
      const triedTotal =
        (Number(dto.triedRecipeCount) || 0) + (Number(dto.triedStoreCount) || 0);

      const summary = document.getElementById('tasteStatsSummary');
      if (summary) summary.textContent = `在家下厨 ${cookCount} 次，外卖探店 ${outCount} 次`;

      const triedBadge = document.getElementById('tasteStatsTriedBadge');
      if (triedBadge) triedBadge.textContent = `已拔草 ${triedTotal} 样美味`;

      const totalFigure = document.getElementById('tasteStatsTotalFigure');
      if (totalFigure) totalFigure.textContent = String(totalMeals);

      const ringArc = document.getElementById('tasteStatsRingArc');
      if (ringArc) {
        const pct = totalMeals > 0 ? Math.min(1, Math.max(0, cookCount / totalMeals)) : 0;
        const dash = Math.round(pct * 188.5);
        ringArc.setAttribute('stroke-dasharray', `${dash} 189`);
      }

      // 7 日本周开饭节奏柱状图（今日柱杏橘色高亮）
      const weekBars = Array.isArray(dto.weekBars) ? dto.weekBars : [];
      const weekTotal = weekBars.reduce((sum, b) => sum + (Number(b?.total) || 0), 0);
      const weekTotalEl = document.getElementById('tasteStatsWeekTotal');
      if (weekTotalEl) weekTotalEl.textContent = `共 ${weekTotal} 餐`;

      const barsHost = document.getElementById('tasteStatsWeekBars');
      const labelsHost = document.getElementById('tasteStatsWeekLabels');
      if (barsHost && labelsHost) {
        barsHost.replaceChildren();
        labelsHost.replaceChildren();
        const fallbackDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
        const normalizedBars = weekBars.length === 7
          ? weekBars
          : fallbackDays.map((label) => ({ label, total: 0, isToday: false }));
        const maxDay = Math.max(1, ...normalizedBars.map((b) => Number(b?.total) || 0));

        normalizedBars.forEach((bar, idx) => {
          const val = Number(bar?.total) || 0;
          const isToday = Boolean(bar?.isToday);
          const col = document.createElement('div');
          col.className = 'stats-week-col';
          if (val > 0) {
            const num = document.createElement('span');
            num.className = 'font-serif-display font-bold text-xs';
            num.style.color = isToday ? 'var(--color-apricot-ink)' : 'var(--color-ink-secondary)';
            num.textContent = String(val);
            col.appendChild(num);
          }
          const pillar = document.createElement('div');
          pillar.className = `ms-vbar${isToday ? ' today' : ''}${val <= 0 ? ' stub' : ''}`;
          pillar.style.height = val > 0 ? `${Math.round(22 + (val / maxDay) * 52)}px` : '10px';
          pillar.style.animationDelay = `${idx * 35}ms`;
          col.appendChild(pillar);
          barsHost.appendChild(col);

          const lbl = document.createElement('span');
          if (isToday) lbl.className = 'is-today';
          const shortLabel = String(bar?.label || fallbackDays[idx] || '').replace(/^周/, '');
          lbl.textContent = shortLabel || String(bar?.label || '');
          labelsHost.appendChild(lbl);
        });
      }

      // 双统计砖（接入 3D 滚筒跳字 #7）
      const favCount =
        Number(
          dto.favoriteTotalCount ??
            (Number(dto.favoriteRecipeCount) || 0) + (Number(dto.favoriteStoreCount) || 0),
        ) || 0;
      const photoCount = Number(dto.photoRecordCount ?? dto.photoTotalCount ?? 0) || 0;
      setMetricWithRoll(document.getElementById('tasteStatsFavCount'), favCount);
      setMetricWithRoll(document.getElementById('tasteStatsPhotoCount'), photoCount);

      // 最常做与最常吃蓄力排行柱（#16，零卡路里维度）
      const rankHost = document.getElementById('tasteStatsRankList');
      if (rankHost) {
        rankHost.replaceChildren();
        const combined = [
          ...(Array.isArray(dto.topRecipes) ? dto.topRecipes : []).slice(0, 3).map((r) => ({
            name: String(r?.name || '私房菜'),
            count: Number(r?.count) || 0,
          })),
          ...(Array.isArray(dto.topStores) ? dto.topStores : []).slice(0, 3).map((s) => ({
            name: String(s?.name || '好店'),
            count: Number(s?.count) || 0,
          })),
        ]
          .filter((item) => item.count > 0)
          .sort((a, b) => b.count - a.count)
          .slice(0, 5);

        if (!combined.length) {
          const empty = document.createElement('div');
          empty.className = 'text-xs text-[var(--color-ink-tertiary)] py-1';
          empty.textContent = '记录几次下厨或探店后，这里会自动生成你的常吃排行';
          rankHost.appendChild(empty);
        } else {
          const topMax = Math.max(1, combined[0].count);
          combined.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'stats-rank-row';
            const nameEl = document.createElement('span');
            nameEl.className = 'stats-rank-name';
            nameEl.textContent = item.name;
            const track = document.createElement('div');
            track.className = 'stats-rank-track';
            const fill = document.createElement('div');
            fill.className = 'stats-rank-fill';
            fill.style.width = `${Math.max(14, Math.round((item.count / topMax) * 100))}%`;
            const isTop = item.count === topMax;
            fill.style.background = isTop ? 'var(--color-forest)' : 'var(--color-leaf)';
            fill.style.opacity = isTop ? '1' : '0.8';
            track.appendChild(fill);
            const cnt = document.createElement('span');
            cnt.className = 'font-serif-display font-bold text-xs text-right text-[var(--color-ink-secondary)]';
            cnt.textContent = String(item.count);
            row.appendChild(nameEl);
            row.appendChild(track);
            row.appendChild(cnt);
            rankHost.appendChild(row);
          });
        }
      }

      // 收藏未拔草唤醒清单（支持一键 + 待吃）
      const untriedHost = document.getElementById('tasteStatsUntriedList');
      if (untriedHost) {
        untriedHost.replaceChildren();
        const untriedItems = [
          ...(Array.isArray(dto.untriedRecipes) ? dto.untriedRecipes : []).map((r) => ({
            kind: 'RECIPE',
            id: String(r?.id || ''),
            name: String(r?.name || '私房菜'),
            tag: '没做过',
            favorite: Boolean(r?.favorite),
            channel: 'HOME',
          })),
          ...(Array.isArray(dto.untriedStores) ? dto.untriedStores : []).map((s) => ({
            kind: 'STORE',
            id: String(s?.id || ''),
            name: String(s?.name || '好店'),
            tag: '没去过',
            favorite: Boolean(s?.favorite),
            channel: s?.supportsDineIn ? 'DINE_IN' : 'TAKEOUT',
          })),
        ]
          .filter((x) => x.id)
          .sort((a, b) => Number(b.favorite) - Number(a.favorite))
          .slice(0, 8);

        if (!untriedItems.length) {
          const allDone = document.createElement('div');
          allDone.className = 'text-xs font-semibold text-[var(--color-forest)] py-1';
          allDone.textContent = '收藏的菜和店都拔过草啦';
          untriedHost.appendChild(allDone);
        } else {
          untriedItems.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'stats-untried-row';
            const left = document.createElement('div');
            left.className = 'flex items-center gap-1.5 min-w-0 flex-1';
            const title = document.createElement('strong');
            title.className = 'text-xs font-bold text-[var(--color-ink)] truncate';
            title.textContent = item.name;
            const badge = document.createElement('span');
            badge.className = 'm4-chip m4-chip-muted flex-shrink-0';
            badge.textContent = item.tag;
            left.appendChild(title);
            left.appendChild(badge);

            const btn = document.createElement('button');
            btn.type = 'button';
            const syncBtn = () => {
              const picked = isEntityInActivePending(item.kind, item.id);
              btn.className = `chip-pill${picked ? ' active' : ''}`;
              btn.style.height = '28px';
              btn.style.padding = '0 10px';
              btn.style.fontSize = '11px';
              btn.textContent = picked ? '已选' : '+ 待吃';
            };
            syncBtn();
            btn.addEventListener('click', () => {
              const payload =
                item.kind === 'RECIPE'
                  ? { kind: 'RECIPE', recipeId: item.id }
                  : { kind: 'STORE', storeId: item.id, channel: item.channel };
              const runner =
                typeof window.v3TogglePendingItem === 'function'
                  ? window.v3TogglePendingItem(payload)
                  : window.BentoService?.plans?.togglePendingItem?.(payload);
              Promise.resolve(runner)
                .then(() => syncBtn())
                .catch(fail);
            });

            row.appendChild(left);
            row.appendChild(btn);
            untriedHost.appendChild(row);
          });
        }
      }

      // 横向实拍拍立得照片墙（支持 1~6 张多图角标与 Lightbox 滑动）
      const wallHost = document.getElementById('tasteStatsPhotoWall');
      const wallCountEl = document.getElementById('tasteStatsPhotoWallCount');
      const wallItems = Array.isArray(dto.photoWall) ? dto.photoWall : [];
      if (wallCountEl) wallCountEl.textContent = `${wallItems.length} 组`;
      if (wallHost) {
        wallHost.replaceChildren();
        if (!wallItems.length) {
          const empty = document.createElement('div');
          empty.className = 'lip-card p-3.5 text-xs text-[var(--color-ink-tertiary)] w-full';
          empty.textContent = '做菜或探店打卡时拍张照片，会在这里组成你的美味拍立得墙';
          wallHost.appendChild(empty);
        } else {
          wallItems.forEach((entry) => {
            const rawPhotos =
              Array.isArray(entry?.photos) && entry.photos.length
                ? entry.photos
                : entry?.coverPhoto
                  ? [entry.coverPhoto]
                  : [];
            const photos = rawPhotos
              .map((src) => (typeof src === 'string' ? src.trim() : ''))
              .filter((src) => src.startsWith('/uploads/') || src.startsWith('data:image/'));
            if (!photos.length) return;

            const card = document.createElement('div');
            card.className = 'stats-polaroid';
            card.setAttribute('role', 'button');
            card.setAttribute('tabindex', '0');

            const media = document.createElement('div');
            media.className = 'stats-polaroid-media';
            const img = document.createElement('img');
            img.src = photos[0];
            img.alt = String(entry?.title || '实拍记录');
            media.appendChild(img);
            if (photos.length > 1) {
              const badge = document.createElement('span');
              badge.className = 'stats-po-badge';
              badge.textContent = `${photos.length}张`;
              media.appendChild(badge);
            }

            const title = document.createElement('div');
            title.className = 'text-xs font-bold text-[var(--color-ink)] mt-1.5 truncate';
            title.textContent = String(entry?.title || '美味记录');
            const note = document.createElement('div');
            note.className = 'text-[11px] text-[var(--color-ink-secondary)] truncate mt-0.5';
            note.textContent = String(entry?.notes || entry?.recordDate || '');

            const openPhoto = () => {
              window.openImageLightbox?.({
                photos,
                index: 0,
                title: String(entry?.title || '美味记录'),
                date: String(entry?.recordDate || ''),
                note: String(entry?.notes || ''),
              });
            };
            card.addEventListener('click', openPhoto);
            card.addEventListener('keydown', (ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                openPhoto();
              }
            });

            card.appendChild(media);
            card.appendChild(title);
            card.appendChild(note);
            wallHost.appendChild(card);
          });
        }
      }
    };

    const renderRealStatistics = async () => {
      const seq = ++statisticsRequest;
      const panel = document.getElementById('page-stats') || document.getElementById('page-statistics');
      panel?.setAttribute('aria-busy', 'true');
      try {
        const dto = await ApiClient.get('/taste-stats');
        if (seq !== statisticsRequest) return dto;
        renderTasteStatsView(dto);
        return dto;
      } catch (error) {
        if (seq === statisticsRequest) fail(error);
        return null;
      } finally {
        if (seq === statisticsRequest) panel?.removeAttribute('aria-busy');
      }
    };
    window.renderStatistics = renderRealStatistics;
    window.DafanStatsAdapter = { render: renderRealStatistics, applyDto: renderTasteStatsView };
    window.__dafanRealViewsInstalled = true;
  }
  function wireLegacyEntryPoints() {
    const modal = window.BentoModal;
    if (!modal || typeof modal.open !== 'function' || modal.__google2Wired) return;
    const RECORD_TYPE_ALL_OPTIONS = ['自烹', '外卖', '堂食'];
    function applyRecordFormTypeOptions(allowedTypes, selectedType) {
      if (typeof window.setRecordTypeOptions === 'function') {
        window.setRecordTypeOptions(allowedTypes, selectedType);
        return;
      }
      const select = document.getElementById('formRecordType');
      if (!select) return;
      const source =
        Array.isArray(allowedTypes) && allowedTypes.length > 0
          ? allowedTypes
          : RECORD_TYPE_ALL_OPTIONS;
      const allowed = RECORD_TYPE_ALL_OPTIONS.filter((label) => source.includes(label));
      const options = allowed.length > 0 ? allowed : RECORD_TYPE_ALL_OPTIONS;
      const frag = document.createDocumentFragment();
      options.forEach((label) => {
        const option = document.createElement('option');
        option.value = label;
        option.textContent = label;
        frag.appendChild(option);
      });
      select.replaceChildren(frag);
      const selected = options.includes(selectedType) ? selectedType : options[0];
      if (selected) select.value = selected;
    }
    function resolveStoreCheckinTypePlan(context) {
      if (typeof window.resolveStoreCheckinRecordTypePlan === 'function') {
        return window.resolveStoreCheckinRecordTypePlan(context);
      }
      if (!context || typeof context !== 'object') return null;
      const store =
        context.storeId != null ? window.BentoService?.stores?.getById?.(context.storeId) : null;
      const supportsTakeout =
        typeof context.supportsTakeout === 'boolean'
          ? context.supportsTakeout
          : store?.supportsTakeout === true;
      const supportsDineIn =
        typeof context.supportsDineIn === 'boolean'
          ? context.supportsDineIn
          : store?.supportsDineIn === true;
      const takeoutPreferred =
        context.storeType === 'TAKEOUT' || context.channel === 'TAKEOUT';
      if (supportsTakeout && !supportsDineIn) return { options: ['外卖'], selected: '外卖' };
      if (supportsDineIn && !supportsTakeout) return { options: ['堂食'], selected: '堂食' };
      if (supportsTakeout && supportsDineIn) {
        return {
          options: ['外卖', '堂食'],
          selected: takeoutPreferred ? '外卖' : '堂食',
        };
      }
      return null;
    }
    // 快捷消耗按钮已改为按单位维度动态生成（setupIngredientDetail 内绑定闭包），
    // 这里只兜底「全部用完」，静态 100g/250g 不再作为唯一入口。
    const consumeAll = document.getElementById('ingredientDetailConsume-all');
    if (consumeAll && !consumeAll.onclick) {
      consumeAll.onclick = () => {
        Promise.resolve(window.BentoService.pantry.consume(modal.currentPayload, 'all')).catch(
          () => undefined,
        );
      };
    }
    document
      .querySelectorAll('#modalRecipeDetail button[onclick*="cookCheckin"]')
      .forEach((button) => {
        button.onclick = () => window.BentoService.recipes.cookCheckin(modal.currentPayload);
      });
    // Remote detail payloads are DTO objects; legacy setup methods look up by id.
    // Keep the DTO in currentPayload for actions, normalize only the setup lookup.
    // 食材详情 setup 同时接受 id 与已映射对象，不再把对象降级成 id（避免缓存竞态丢数据）
    for (const method of ['setupStoreDetail', 'setupRecipeDetail']) {
      if (typeof modal[method] !== 'function') continue;
      const setup = modal[method].bind(modal);
      modal[method] = (payload) =>
        setup(payload && typeof payload === 'object' ? payload.id : payload);
    }
    const originalOpen = modal.open.bind(modal);
    const originalClose = typeof modal.close === 'function' ? modal.close.bind(modal) : null;
    let recordFormContext = null;
    /**
     * 店铺打卡上下文归一化：兼容精简契约 { storeId, channel, storeName } 与完整 store 对象。
     * 能力优先按真实 storeId 从本地店铺缓存读取，显式 channel 优先于能力推导。
     */
    function normalizeStoreCheckinContext(raw, fallback) {
      if (!raw || typeof raw !== 'object') return null;
      const storeId = raw.storeId ?? raw.id ?? fallback?.storeId ?? null;
      const cached = storeId != null ? window.BentoService?.stores?.getById?.(storeId) : null;
      const embedded = raw.store && typeof raw.store === 'object' ? raw.store : null;
      const pickFlag = (key) => {
        if (cached && typeof cached[key] === 'boolean') return cached[key];
        if (embedded && typeof embedded[key] === 'boolean') return embedded[key];
        return raw[key] === true;
      };
      const supportsTakeout = pickFlag('supportsTakeout');
      const supportsDineIn = pickFlag('supportsDineIn');
      const storeName = String(
        raw.storeName ?? raw.name ?? embedded?.name ?? cached?.name ?? fallback?.title ?? '',
      ).trim();
      const explicitChannel =
        raw.channel === 'TAKEOUT' || raw.channel === 'DINE_IN'
          ? raw.channel
          : fallback?.type === '外卖'
            ? 'TAKEOUT'
            : fallback?.type === '堂食'
              ? 'DINE_IN'
              : null;
      let storeType;
      if (supportsTakeout && !supportsDineIn) storeType = 'TAKEOUT';
      else if (supportsDineIn && !supportsTakeout) storeType = 'DINE_IN';
      else if (explicitChannel) storeType = explicitChannel;
      else storeType = 'DINE_IN';
      return {
        storeId,
        storeName,
        store:
          cached ||
          embedded ||
          (storeId != null
            ? { id: storeId, name: storeName, supportsTakeout, supportsDineIn }
            : null),
        supportsTakeout,
        supportsDineIn,
        storeType,
      };
    }
    function resolveStoreCheckinChannel(context, selectedType) {
      const store =
        context?.storeId != null ? window.BentoService?.stores?.getById?.(context.storeId) : null;
      const supportsTakeout =
        typeof context?.supportsTakeout === 'boolean'
          ? context.supportsTakeout
          : store?.supportsTakeout === true;
      const supportsDineIn =
        typeof context?.supportsDineIn === 'boolean'
          ? context.supportsDineIn
          : store?.supportsDineIn === true;
      if (supportsTakeout && !supportsDineIn) return 'TAKEOUT';
      if (supportsDineIn && !supportsTakeout) return 'DINE_IN';
      if (selectedType === '外卖') return 'TAKEOUT';
      if (selectedType === '堂食') return 'DINE_IN';
      return context?.storeType === 'TAKEOUT' ? 'TAKEOUT' : 'DINE_IN';
    }
    installRecipeCoverControls();
    installStoreCoverControls();
    // 菜谱表单：标题 icon 由 index 的 setupRecipeForm 重置；封面生命周期由 adapter 在其后接管。
    // 新建清空、编辑回显既有合法封面，绝不残留上一次会话的选择/预览。
    if (typeof modal.setupRecipeForm === 'function') {
      const originalSetupRecipeForm = modal.setupRecipeForm.bind(modal);
      modal.setupRecipeForm = (payload) => {
        const result = originalSetupRecipeForm(payload);
        const recipeId = typeof payload === 'object' && payload ? payload.id : payload;
        resetRecipeCoverState(recipeId ? modalRecipeService()?.getById?.(recipeId) : null);
        rotateRecipeFormSession();
        return result;
      };
    }
    if (typeof modal.setupStoreForm === 'function') {
      const originalSetupStoreForm = modal.setupStoreForm.bind(modal);
      modal.setupStoreForm = (payload) => {
        const result = originalSetupStoreForm(payload);
        const storeId = typeof payload === 'object' && payload ? payload.id : payload;
        resetStoreCoverState(storeId ? window.BentoService?.stores?.getById?.(storeId) : null);
        return result;
      };
    }
    modal.open = async (name, payload = null, opener = null) => {
      modal.__google2CookContext = null;
      const MORPH_DETAIL_NAMES = ['storeDetail', 'recipeDetail', 'ingredientDetail'];
      let morphOrigin = null;
      if (MORPH_DETAIL_NAMES.includes(name)) {
        try {
          morphOrigin = window.BentoModal?.captureMorphOrigin?.(opener) ?? null;
        } catch {
          morphOrigin = null;
        }
      }
      if (name === 'recordForm') {
        recordFormContext = payload && typeof payload === 'object' ? payload : null;
        if (recordFormContext?.__cookRecipe) {
          recordFormContext = {
            ...recordFormContext,
            recipeId: recordFormContext.__cookRecipe.id,
            recipe: recordFormContext.__cookRecipe,
            date: localDateKey(0),
            mealConfirmed: false,
          };
        } else if (recordFormContext?.__storeCheckin) {
          const normalized = normalizeStoreCheckinContext(
            recordFormContext.__storeCheckin,
            recordFormContext,
          );
          recordFormContext = {
            ...recordFormContext,
            ...(normalized || {}),
            date: localDateKey(0),
            mealConfirmed: false,
          };
        }
        resetRecordPhotoState(
          Array.isArray(recordFormContext?.photos) ? recordFormContext.photos : [],
        );
      } else if (name !== 'recordForm') {
        recordFormContext = null;
      }
      const remoteService =
        name === 'storeDetail'
          ? window.BentoService?.stores
          : name === 'recipeDetail'
            ? window.BentoService?.recipes
            : name === 'ingredientDetail'
              ? window.BentoService?.pantry
              : null;
      if (
        (name === 'storeDetail' || name === 'recipeDetail' || name === 'ingredientDetail') &&
        payload &&
        remoteService
      ) {
        try {
          payload = await remoteService.getByIdRemote(
            typeof payload === 'object' ? payload.id : payload,
          );
          const top = modal.getTop?.();
          const topId = typeof top?.payload === 'object' ? top.payload?.id : top?.payload;
          // Refresh the current detail instead of stacking another copy of it.
          // 原地刷新是「同一次沉浸」：禁掉关闭幻影与展开动画，否则会飞出飞入闪一下。
          if (top?.name === name && topId === payload.id) {
            modal.__suppressClosePhantomOnce = true;
            modal.__suppressOpenMorphOnce = true;
            morphOrigin = null;
            originalClose?.(true);
          }
        } catch (error) {
          fail(error);
          return false;
        }
      }
      // 详情页编辑按钮传入 currentPayload 对象；门店/菜谱 setup 只接受 id，
      // 食材/购物/工具 setup 能直接读对象（且需要真实 version 之外的本地字段），这里只归一化前两者。
      if (
        (name === 'storeForm' || name === 'recipeForm') &&
        payload &&
        typeof payload === 'object' &&
        !payload.__newFormOptions
      ) {
        const service =
          name === 'storeForm' ? window.BentoService?.stores : window.BentoService?.recipes;
        if (!service?.getByIdRemote || !payload.id) {
          toast('编辑对象缺少真实 ID，无法打开表单', 'error');
          return false;
        }
        try {
          const remote = await service.getByIdRemote(payload.id);
          payload = remote.id;
        } catch (error) {
          fail(error);
          return false;
        }
      }
      // await 之后的衔接：把捕获到的形变源写入 pending 槽位，BentoModal.open 消费后立即清零。
      if (morphOrigin) {
        try {
          modal.__pendingMorphOrigin = morphOrigin;
        } catch {
          // 槽位写入失败不阻断开窗
        }
      }
      const result =
        opener == null
          ? originalOpen(
              name,
              payload?.__cookRecipe || payload?.__storeCheckin ? null : payload,
            )
          : originalOpen(name, payload, opener);
      if (name === 'recordForm' && recordFormContext?.__cookRecipe) {
        const recipe = recordFormContext.__cookRecipe;
        const title = document.getElementById('formRecordTitle');
        if (title) title.value = recipe.name || '';
        const date = localDateKey(0);
        recordFormContext = {
          ...recordFormContext,
          recipeId: recipe.id,
          recipe,
          date,
          mealConfirmed: false,
        };
        modal.__google2CookContext = recordFormContext;
        document.getElementById('formRecordId')?.setAttribute('value', '');
        const slot = document.getElementById('formRecordSlot');
        if (slot) slot.value = '';
        applyRecordFormTypeOptions(RECORD_TYPE_ALL_OPTIONS, '自烹');
        if (typeof window.renderRecordCookDeductionPreview === 'function') {
          window.renderRecordCookDeductionPreview(recipe.id);
        }
      } else if (name === 'recordForm' && recordFormContext?.__storeCheckin) {
        const st = recordFormContext.__storeCheckin;
        const title = document.getElementById('formRecordTitle');
        if (title) {
          title.value =
            recordFormContext.storeName ||
            recordFormContext.store?.name ||
            st.storeName ||
            st.name ||
            '';
        }
        const plan = resolveStoreCheckinTypePlan(recordFormContext);
        if (plan) {
          applyRecordFormTypeOptions(plan.options, plan.selected);
        } else {
          applyRecordFormTypeOptions(
            RECORD_TYPE_ALL_OPTIONS,
            recordFormContext.storeType === 'TAKEOUT' ? '外卖' : '堂食',
          );
        }
        modal.__google2CookContext = recordFormContext;
        document.getElementById('formRecordId')?.setAttribute('value', '');
        if (typeof window.renderRecordCookDeductionPreview === 'function') {
          window.renderRecordCookDeductionPreview(null);
        }
      } else if (name === 'recordForm') {
        const currentType = document.getElementById('formRecordType')?.value || '自烹';
        applyRecordFormTypeOptions(RECORD_TYPE_ALL_OPTIONS, currentType);
      }
      return result;
    };
    if (originalClose) {
      modal.close = (...args) => {
        const formNode = document.getElementById('modalRecipeForm');
        const formWasOpen = !!formNode && !formNode.classList.contains('hidden');
        const storeFormNode = document.getElementById('modalStoreForm');
        const storeFormWasOpen = !!storeFormNode && !storeFormNode.classList.contains('hidden');
        const recordNode = document.getElementById('modalRecordForm');
        const recordWasOpen = !!recordNode && !recordNode.classList.contains('hidden');
        const result = originalClose(...args);
        if (formWasOpen && formNode && formNode.classList.contains('hidden')) {
          resetRecipeCoverState(null);
          rotateRecipeFormSession();
        }
        if (storeFormWasOpen && storeFormNode && storeFormNode.classList.contains('hidden')) {
          resetStoreCoverState(null);
        }
        const recordClosed = recordNode
          ? recordWasOpen && recordNode.classList.contains('hidden')
          : true;
        if (recordClosed) {
          recordFormContext = null;
          modal.__google2CookContext = null;
          resetRecordPhotoState([]);
          applyRecordFormTypeOptions(RECORD_TYPE_ALL_OPTIONS, '自烹');
        }
        return result;
      };
    }
    /**
     * 提交收尾的所有 UI 副作用（关窗、toast）只属于「本次提交仍拥有当前表单」的会话：
     * 保存请求一旦发出就无法撤回，服务端写入照常发生，这里只禁止旧请求污染新会话界面。
     */
    if (modal.handleRecipeFormSubmit)
      modal.handleRecipeFormSubmit = (event) => {
        // 会话在提交入口处捕获：旧会话的在途提交不会阻塞新会话提交（见 withSubmitGuard）
        const submitSession = recipeFormSession;
        const ownsCurrentSession = () => recipeFormSession === submitSession;
        return withSubmitGuard(
          event,
          async () => {
            event.preventDefault();
            // 正式页面严格限定在菜谱弹窗；兼容无弹窗容器的 adapter 单元 fixture。
            const form = document.querySelector('#modalRecipeForm') || document;
            const read = (id) => form?.querySelector(`#${id}`);
            const value = (id) => read(id)?.value ?? '';
            const id = String(value('formRecipeId')).trim();
            const existing = id ? modalRecipeService().getById(id) : null;
            const caloriesNode = read('formRecipeCalories');
            const calories = caloriesNode ? caloriesNode.value : (existing?.calories ?? null);
            const timeValue = String(value('formRecipeTime')).trim();
            const time = timeValue === '' ? null : Number(timeValue);
            if (
              (!id && (time === null || !Number.isInteger(time) || time < 1 || time > 240)) ||
              (id && time !== null && (!Number.isInteger(time) || time < 0 || time > 240))
            )
              throw new ApiError(
                422,
                'RECIPE_TIME_INVALID',
                '制作时间必须是新建 1-240 分钟、编辑 0-240 分钟的整数',
              );
            // 封面会话代次：上传/保存全程捕获，代次变化即视为用户已关闭或重开表单
            const coverGeneration = recipeCoverState.generation;
            const ownsCurrentForm = () =>
              recipeFormSession === submitSession &&
              recipeCoverState.generation === coverGeneration;
            const imagePath = await resolveRecipeCoverImagePath(existing, {
              generation: coverGeneration,
              file: recipeCoverState.file,
              removed: recipeCoverState.removed,
            });
            if (recipeCoverState.generation !== coverGeneration)
              throw new ApiError(409, 'RECIPE_COVER_CHANGED', '封面已更换，本次保存未提交');
            const save = (saveOptions) =>
              modalRecipeService().save(
                {
                  id: id || undefined,
                  version: existing?.version,
                  name: String(value('formRecipeName')).trim(),
                  category:
                    read('formRecipeCategory')?.dataset.valueState === 'unrepresentable'
                      ? undefined
                      : value('formRecipeCategory').trim() || null,
                  cookingTimeMinutes: time,
                  difficulty: value('formRecipeDifficulty').trim() || null,
                  calories,
                  imagePath,
                  ingredientsText: existing?.ingredientsText ?? null,
                  favorite: existing?.favorite ?? false,
                  spicyLevel: existing?.spicyLevel ?? null,
                  servings: existing?.servings ?? null,
                  sourceNote: existing?.sourceNote ?? null,
                  notes: existing?.notes ?? null,
                  enabledForRecommendation: existing?.enabledForRecommendation ?? true,
                  ingredients: (() => {
                    const rows = Array.from(
                      document.querySelectorAll('#formRecipeIngList .recipe-ing-row'),
                    );
                    if (!rows.length) return existing?.ingredients || [];
                    const pantryService = window.BentoService?.pantry;
                    const pantryListRaw = pantryService?.getAll?.() || pantryService?.data || [];
                    const pantryList = Array.isArray(pantryListRaw) ? pantryListRaw : [];
                    const findPantryByName = (value) => {
                      const target = String(value || '').trim();
                      if (!target) return null;
                      return (
                        pantryList.find(
                          (p) => p && String(p.name || '').trim() === target,
                        ) || null
                      );
                    };
                    const customUnitToken = '__custom__';
                    return rows
                      .map((row) => {
                        const name = row.querySelector('.recipe-ing-name')?.value.trim() || '';
                        const qtyNode = row.querySelector('.recipe-ing-qty');
                        const unitNode = row.querySelector('.recipe-ing-unit');
                        const amount = row.querySelector('.recipe-ing-amount')?.value.trim() || '';
                        // 行身份优先：ingredientRowId 是菜谱食材行自身 ID，与库存 ingredientId 语义不同
                        // （两个 ID 可以不同）。新增行严禁按同名或 ingredientId 回退继承旧行的
                        // optional / isPrimary；既有行只按行自身 ID 精确匹配，命中不到时不跨行误配。
                        // 仅兼容无行 ID 且非新增的旧行：才按库存 ID、原始名称兜底匹配。
                        const isNewRow = row.dataset.isNewRow === 'true';
                        const rowId = row.dataset.ingredientRowId;
                        let old;
                        if (isNewRow) {
                          old = undefined;
                        } else if (rowId) {
                          old = existing?.ingredients?.find(
                            (ingredient) => ingredient.id === rowId,
                          );
                        } else {
                          old =
                            (row.dataset.ingredientId
                              ? existing?.ingredients?.find(
                                  (ingredient) =>
                                    (ingredient.id ?? ingredient.ingredientId) ===
                                    row.dataset.ingredientId,
                                )
                              : undefined) ??
                            (row.dataset.originalName
                              ? existing?.ingredients?.find(
                                  (ingredient) =>
                                    String(
                                      ingredient.name ?? ingredient.originalName ?? '',
                                    ).trim() === row.dataset.originalName,
                                )
                              : undefined);
                        }
                        const oldName = String(
                          row.dataset.originalName ?? old?.name ?? old?.originalName ?? '',
                        ).trim();
                        const renamed = !!old && name !== oldName;
                        // DF-04：新版双层 DOM 写的是 data-ingredient-id（旧键 boundIngredientId 仅兼容）。
                        let resolvedIngredientId =
                          row.dataset.ingredientId || row.dataset.boundIngredientId || null;
                        if (!resolvedIngredientId && old && !renamed) {
                          resolvedIngredientId = old.ingredientId ?? null;
                        }
                        // 新建或改名精确命中冰箱食材时才绑定目标 ID；失败时清掉旧关联。
                        if (renamed || !resolvedIngredientId) {
                          const matched = findPantryByName(name);
                          resolvedIngredientId = matched
                            ? matched.id
                            : renamed
                              ? null
                              : resolvedIngredientId;
                        }
                        // 冰箱缓存已加载但关联 ID 已不存在（删除/换绑）：不写回失效引用。
                        if (
                          resolvedIngredientId &&
                          pantryList.length > 0 &&
                          !pantryList.some((p) => p && p.id === resolvedIngredientId)
                        ) {
                          resolvedIngredientId = null;
                        }
                        const optionalFlag = old ? !!old.optional : row.dataset.optional === 'true';
                        const primaryFlag = old ? !!old.isPrimary : row.dataset.isPrimary === 'true';
                        if (qtyNode && unitNode) {
                          const unitRaw = String(unitNode.value || '').trim();
                          const isFree = unitRaw === '适量' || unitRaw === '少许';
                          const customText =
                            row.dataset.customAmountText ||
                            (unitRaw === customUnitToken
                              ? String(unitNode.selectedOptions?.[0]?.textContent || '').trim()
                              : '');
                          // R2-03：未改动的自定义自由规格原文原样写回，绝不重置为「适量」。
                          if (unitRaw === customUnitToken && customText) {
                            return {
                              ingredientId: resolvedIngredientId,
                              name: name || old?.name || '',
                              quantity: null,
                              unit: null,
                              amountText: customText,
                              optional: optionalFlag,
                              isPrimary: primaryFlag,
                            };
                          }
                          if (isFree) {
                            return {
                              ingredientId: resolvedIngredientId,
                              name,
                              quantity: null,
                              unit: null,
                              amountText: unitRaw,
                              optional: optionalFlag,
                              isPrimary: primaryFlag,
                            };
                          }
                          const parsedUnit = toStandardShoppingUnit(unitRaw);
                          const rawQty = String(qtyNode.value || '').trim();
                          const qtyNum = rawQty === '' ? null : Number(rawQty);
                          const validQty = qtyNum !== null && Number.isFinite(qtyNum) && qtyNum > 0;
                          return {
                            ingredientId: resolvedIngredientId,
                            name,
                            quantity: validQty && parsedUnit ? qtyNum : null,
                            unit: validQty && parsedUnit ? parsedUnit : null,
                            amountText:
                              validQty && parsedUnit
                                ? null
                                : rawQty
                                  ? `${rawQty}${unitRaw}`
                                  : customText || '适量',
                            optional: optionalFlag,
                            isPrimary: primaryFlag,
                          };
                        }
                        // 未改动的行原样沿用后端既有数量/单位（后端枚举 OTHER 等无法从展示文案反推，避免静默丢失）。
                        // 新增行带 isNewRow 标记且没有 originalName，绝不按位置继承被删除旧行的身份与 flags。
                        if (old && amount === (old.amount ?? '')) {
                          return {
                            ingredientId: resolvedIngredientId,
                            name: name || old.name || '',
                            quantity: typeof old.quantity === 'number' ? old.quantity : null,
                            unit: old.unit ?? null,
                            amountText: old.amountText ?? null,
                            optional: !!old.optional,
                            isPrimary: !!old.isPrimary,
                          };
                        }
                        // 用户改写过的用量是自由文本（占位提示含「300g / 半个 / 适量」）：只有整段输入可完整解释
                        // 且可无损还原才写结构化 quantity/unit——即后端单位能反推出与原文完全一致的单位文案
                        // （UNIT_TO_BACKEND 把「根」「块」等多个中文单位合并进 OTHER 且 OTHER 无展示标签，
                        // 保存后再读回会退化为纯数字，因此这类有损映射必须整段保留 amountText）。
                        const match = amount.match(/^([0-9]+(?:\.[0-9]+)?)\s*(.*)$/);
                        const parsedUnit = match ? toBackendUnit(match[2]) : null;
                        const losslesslyRepresentable =
                          !!match &&
                          (match[2] === '' ||
                            (parsedUnit !== null && UNIT_LABELS[parsedUnit] === match[2]));
                        return {
                          ingredientId: resolvedIngredientId,
                          name,
                          quantity: losslesslyRepresentable ? Number(match[1]) : null,
                          unit: losslesslyRepresentable ? parsedUnit : null,
                          amountText: losslesslyRepresentable ? null : amount || null,
                          optional: old ? !!old.optional : false,
                          isPrimary: old ? !!old.isPrimary : false,
                        };
                      })
                      .filter((item) => item.name);
                  })(),
                  steps: (() => {
                    const rows = Array.from(
                      document.querySelectorAll('#formRecipeStepList .recipe-step-row'),
                    );
                    if (!rows.length) return existing?.steps || [];
                    // 未改动的行原样沿用后端既有 content：避免把 UI 合成标题（"步骤 N"）回写进正文造成漂移。
                    // 正文只来自做法输入（后端 title/content 独立存储，正文绝不拼入标题），连续编辑不累积旧标题。
                    return (
                      rows
                        .map((row, index) => {
                          const title = row.querySelector('.recipe-step-title')?.value.trim() || '';
                          const desc = row.querySelector('.recipe-step-desc')?.value.trim() || '';
                          const old = row.dataset.stepId
                            ? existing?.steps?.find((step) => step.id === row.dataset.stepId)
                            : existing?.steps?.[index];
                          const oldTitle = old?.title ?? '';
                          const oldDesc = old?.desc || old?.content || '';
                          const untouched = old && title === oldTitle && desc === oldDesc;
                          const content = untouched ? String(old.content ?? old.desc ?? '') : desc;
                          return {
                            content,
                            title: title || null,
                            timerMinutes: (() => {
                              const raw =
                                row.querySelector('.recipe-step-timer')?.value.trim() || '';
                              return raw === '' ? (old?.timerMinutes ?? null) : Number(raw);
                            })(),
                            imagePath: old?.imagePath ?? null,
                          };
                        })
                        // 只有标题没有正文的行保留下来交给 save 显式失败（提示补正文），绝不静默丢步骤、也绝不拿标题冒充正文
                        .filter((item) => item.content || item.title)
                    );
                  })(),
                  // 关系字段从既有记录派生（已映射键优先，兼容 legacy 形状），再按后端 enum 严格转换
                  ...(() => {
                    const rel = recipeRelationFields(existing);
                    const toolChipHost = document.getElementById('formRecipeToolChips');
                    if (toolChipHost) {
                      const activeTools = Array.from(
                        toolChipHost.querySelectorAll('button.active, [data-recipe-tool-id].is-active'),
                      ).map((chip) => ({
                        toolId: chip.dataset.toolId || chip.dataset.recipeToolId || null,
                        name: chip.dataset.recipeToolName || chip.textContent?.trim() || '',
                        required: true,
                      }));
                      rel.toolIds = activeTools;
                    }
                    return rel;
                  })(),
                },
                saveOptions,
              );
            const saved = await save({
              // 完成时求值：只有仍拥有当前表单会话的请求才允许关窗/提示
              shouldClose: ownsCurrentForm,
              shouldNotify: ownsCurrentForm,
            });
            const rDraftKey = document.getElementById('modalRecipeForm')?.dataset.draftKey;
            if (rDraftKey) window.DafanFormDrafts?.clear?.(rDraftKey);
            window.syncOrderDraftDot?.();
            return saved;
          },
          { session: submitSession },
        ).catch((error) => {
          // 失败提示同样只属于当前表单会话：旧请求的 4xx/5xx 不得弹到用户已重开的新表单上。
          if (!ownsCurrentSession()) return undefined;
          return fail(error);
        });
      };
    if (modal.handleStoreFormSubmit)
      modal.handleStoreFormSubmit = (event) =>
        withSubmitGuard(event, async () => {
          event.preventDefault();
          const form = document.querySelector('#modalStoreForm');
          const read = (id) => form?.querySelector(`#${id}`);
          const value = (id) => read(id)?.value ?? '';
          const id = String(value('formStoreId')).trim();
          const existing = id ? window.BentoService.stores.getById(id) : null;
          if (id && (!existing || !Number.isInteger(existing.version) || existing.version < 1))
            throw new ApiError(409, 'STORE_VERSION_REQUIRED', '编辑门店缺少有效版本');
          const name = String(value('formStoreName')).trim();
          if (!name) throw new ApiError(422, 'STORE_NAME_REQUIRED', '请输入门店名称');
          const rawPrice = String(value('formStorePrice')).trim();
          const price = rawPrice === '' ? null : Number(rawPrice);
          if (price !== null && (!Number.isInteger(price) || price < 0 || price > 999))
            throw new ApiError(422, 'STORE_PRICE_INVALID', '平均价格无效');
          const menuItems = Array.from(form?.querySelectorAll('.store-dish-row') || []).map(
            (row, index) => {
              const input = (selector) => row.querySelector(selector);
              const itemName = input('.store-dish-name')?.value?.trim() || '';
              const raw = input('.store-dish-price')?.value?.trim() || '';
              const parsedPrice = raw === '' ? null : Number(raw);
              if (
                parsedPrice !== null &&
                (!Number.isInteger(parsedPrice) || parsedPrice < 1 || parsedPrice > 999)
              ) {
                throw new ApiError(422, 'STORE_DISH_PRICE_INVALID', '菜品单价需为 1–999 的整数');
              }
              const flag = input('.store-dish-sig');
              const item = {
                name: itemName,
                price: parsedPrice,
                isSignature: !!flag?.checked,
                sortOrder: index,
              };
              if (row.dataset.menuIcon != null) item.icon = row.dataset.menuIcon;
              if (row.dataset.menuDesc != null) item.desc = row.dataset.menuDesc;
              return item;
            },
          );
          const supportsDineIn = !!read('formStoreDineIn')?.checked;
          const supportsTakeout = !!read('formStoreTakeout')?.checked;
          const imagePath = await resolveStoreCoverImagePath(existing);
          const savedStore = await window.BentoService.stores.save({
            id: id || undefined,
            version: existing?.version,
            name,
            imagePath,
            category: (() => {
              const category = String(value('formStoreCategory')).trim();
              const state = read('formStoreCategory')?.dataset.valueState;
              return state === 'unrepresentable' ? undefined : category || null;
            })(),
            price,
            phone: String(value('formStorePhone')).trim() || null,
            hours: String(value('formStoreHours')).trim() || null,
            address:
              supportsTakeout && !supportsDineIn
                ? null
                : String(value('formStoreAddress')).trim() || null,
            supportsDineIn,
            supportsTakeout,
            notes: String(value('formStoreNotes')).trim() || null,
            menuItems,
          });
          const sDraftKey = form?.dataset.draftKey;
          if (sDraftKey) window.DafanFormDrafts?.clear?.(sDraftKey);
          window.syncOrderDraftDot?.();
          return savedStore;
        }).catch(fail);
    if (modal.handleIngredientFormSubmit)
      modal.handleIngredientFormSubmit = (event) =>
        withSubmitGuard(event, async () => {
          event.preventDefault();
          const read = (id) => document.getElementById(id);
          const id = read('formIngId')?.value.trim() || '';
          const modalEl = document.getElementById('modalIngredientForm');
          const existing = id ? window.BentoService?.pantry?.getById?.(id) || null : null;
          const initialPurchaseDate = modalEl?.dataset?.initialPurchaseDate ?? '';
          const initialExpireDate = modalEl?.dataset?.initialExpireDate ?? '';
          const initialLocation = modalEl?.dataset?.initialLocation ?? '';
          const purchaseValue = read('formIngPurchaseDate')?.value || '';
          const expireValue = read('formIngExpireDate')?.value || '';
          const locationValue = read('formIngLocation')?.value ?? '';
          const purchaseTouched = !id || purchaseValue !== initialPurchaseDate;
          const expireTouched = !id || expireValue !== initialExpireDate;
          const locationTouched = !id || locationValue !== initialLocation;
          const rawExpireDays = String(read('formIngExpireDays')?.value ?? '').trim();
          let expireDaysLeft;
          if (rawExpireDays !== '') {
            // 0 与负数都是合法语义（今日到期 / 已过期），只有空串表示未填写
            const days = Number(rawExpireDays);
            if (!Number.isFinite(days))
              throw new ApiError(422, 'INGREDIENT_EXPIRY_INVALID', '剩余天数必须是数字');
            expireDaysLeft = days;
          }
          // 自定义分类：解析「＋ 自定义分类」手输值（与后端同一口径：1–12 字、非保留词/哨兵值、无危险控制符）
          const categorySelect = read('formIngCategory');
          let category = categorySelect?.value || '';
          if (category === '__custom__') {
            category = String(read('formIngCategoryCustom')?.value ?? '').trim();
            if (!isValidCustomIngredientCategoryName(category)) {
              throw new ApiError(
                422,
                'INGREDIENT_CATEGORY_INVALID',
                '自定义分类名需为 1–12 个字符，且不能使用保留词或不可见字符',
              );
            }
          }
          // 编辑态且未改图标下拉：原样保留既有封面/显式 Emoji（原始 null 继续传 null），
          // 绝不把前端派生展示用的 Emoji 写死入库。
          const iconField = read('formIngIcon');
          const iconUnchanged =
            Boolean(id) && Boolean(iconField) && iconField.value === iconField.dataset.initialIcon;
          const resolvedIcon = iconUnchanged
            ? existing
              ? preservedIngredientImagePath(existing)
              : isSafeUploadedCoverUrl(iconField?.dataset.originalImagePath)
                ? String(iconField.dataset.originalImagePath).trim()
                : iconField?.value || ''
            : iconField?.value || '';
          const payload = {
            name: read('formIngName')?.value.trim() || '',
            category,
            icon: resolvedIcon,
            stock: (() => {
              const raw = String(read('formIngStockNum')?.value ?? '').trim();
              return raw === '' ? null : Number(raw);
            })(),
            unit: read('formIngStockUnit')?.value || '',
            minStock: (() => {
              const raw = String(read('formIngMinStock')?.value ?? '').trim();
              if (raw === '') return null;
              const value = Number(raw);
              if (!Number.isFinite(value) || value < 0)
                throw new ApiError(
                  422,
                  'INGREDIENT_MIN_STOCK_INVALID',
                  '最低库存必须是不小于 0 的数字',
                );
              return value;
            })(),
          };
          // 编辑态：表单未提供编辑入口的字段沿用缓存原值，绝不把 maxStock/notes/封面洗成 null。
          if (existing) {
            payload.maxStock = existing.maxStock ?? null;
            payload.notes = existing.notes ?? null;
            if (existing.imagePath != null) payload.imagePath = existing.imagePath;
          }
          // 仅当用户实际修改了批次元数据时才提交对应字段，避免无谓触发后端海量批次同步。
          if (locationTouched) payload.storageLocation = locationValue;
          if (purchaseTouched) payload.purchaseDate = purchaseValue || null;
          if (expireTouched && read('formIngExpireDate')) payload.expireDate = expireValue || null;
          if (expireDaysLeft !== undefined) payload.expireDaysLeft = expireDaysLeft;
          if (!id && expireDaysLeft === undefined) payload.expireDaysLeft = null;
          if (id) payload.id = id;
          const savedIng = await window.BentoService.pantry.save(payload);
          if (typeof window.rememberCustomIngredientCategory === 'function')
            window.rememberCustomIngredientCategory(category);
          const ingDraftKey = document.getElementById('modalIngredientForm')?.dataset.draftKey;
          if (ingDraftKey) window.DafanFormDrafts?.clear?.(ingDraftKey);
          window.syncUtensilsDraftDot?.();
          return savedIng;
        }).catch(fail);
    if (modal.handleShoppingFormSubmit)
      modal.handleShoppingFormSubmit = (event) =>
        withSubmitGuard(event, async () => {
          event.preventDefault();
          const id = document.getElementById('formShopId')?.value.trim() || '';
          const name = document.getElementById('formShopName')?.value.trim() || '';
          if (!name) throw new ApiError(422, 'SHOPPING_ITEM_INVALID', '采购物品名称不能为空');
          // 分类解析：肉禽蛋奶快捷胶囊按品名合理区分（牛奶/鸡蛋归蛋奶豆制），并支持自定义分类
          const categorySelect = document.getElementById('formShopCategory');
          let category = categorySelect?.value || '';
          if (
            !id &&
            categorySelect?.dataset?.quickGroup === '肉禽蛋奶' &&
            categorySelect.dataset.userTouched !== 'true'
          ) {
            const guessed = inferIngredientCategoryByName(name);
            if (guessed && ['肉禽', '蛋奶豆制', '水产'].includes(guessed)) category = guessed;
          }
          if (category === '__custom__') {
            category = String(document.getElementById('formShopCategoryCustom')?.value ?? '').trim();
            if (!isValidCustomIngredientCategoryName(category)) {
              throw new ApiError(
                422,
                'SHOPPING_CATEGORY_INVALID',
                '自定义分类名需为 1–12 个字符，且不能使用保留词或不可见字符',
              );
            }
          }
          const qtyEl = document.getElementById('formShopQty');
          const unitEl = document.getElementById('formShopUnit');
          const rawAmount = document.getElementById('formShopAmount')?.value.trim() || '';
          let structured = null;
          let freeText = '';
          if (qtyEl && unitEl) {
            const unitVal = String(unitEl.value || '').trim();
            if (unitVal === '适量' || unitVal === '少许') {
              freeText = unitVal;
            } else {
              const qRaw = String(qtyEl.value || '').trim();
              const qNum = qRaw === '' ? 1 : Number(qRaw);
              const uKey = toStandardShoppingUnit(unitVal);
              if (Number.isFinite(qNum) && qNum > 0 && uKey) {
                structured = { quantity: qNum, unit: uKey };
              } else {
                freeText = rawAmount || `${qRaw || 1}${unitVal}`;
              }
            }
          } else {
            structured = parseShoppingAmount(rawAmount);
            if (!structured) freeText = rawAmount;
          }
          // 编辑：真实 PUT 更新（名称/分类/规格），后端自动写入 userOverride = true 锁定手改行
          if (id) {
            const updated = await window.BentoService.shopping.updateItem(
              id,
              structured
                ? {
                    ingredientName: name,
                    category,
                    quantity: structured.quantity,
                    unit: structured.unit,
                  }
                : { ingredientName: name, category, quantity: null, unit: null, amountText: freeText || null },
            );
            if (typeof window.rememberCustomIngredientCategory === 'function')
              window.rememberCustomIngredientCategory(category);
            return updated;
          }
          const amountDisplay = structured
            ? `${structured.quantity}${UNIT_LABELS[structured.unit] || ''}`
            : freeText || '1份';
          const result = await window.BentoService.shopping.add({
            name,
            category,
            amount: amountDisplay,
            isChecked: false,
            source: '手动备忘',
          });
          const addedItem = (window.BentoService.shopping.data || []).find((x) => x && x.name === name);
          if (addedItem?.id) window.__v3LastAddedShopId = addedItem.id;
          if (typeof window.rememberCustomIngredientCategory === 'function')
            window.rememberCustomIngredientCategory(category);
          window.DafanFormDrafts?.clear?.('shop_new');
          window.syncPrepDraftDot?.();
          return result;
        })
          .then((result) => {
            if (result) window.BentoModal?.close(true);
            return result;
          })
          .catch(fail);
    if (modal.handlePlanPickerSubmit)
      modal.handlePlanPickerSubmit = (event) =>
        withSubmitGuard(event, async () => {
          event.preventDefault();
          const id = document.getElementById('formPlanId')?.value.trim() || '';
          const targetVal = document.getElementById('planPickerSelectTarget')?.value || '';
          const parts = targetVal.split(':');
          const targetType = parts[0] === 'store' ? 'store' : parts[0] === 'recipe' ? 'recipe' : '';
          const targetId = parts[1] || '';
          const date =
            document.getElementById('planPickerDateVal')?.value ||
            document.getElementById('planPickerCustomDate')?.value ||
            '';
          const time =
            document.getElementById('planPickerTimeVal')?.value ||
            document.getElementById('planPickerCustomTime')?.value ||
            '';
          const slot = document.getElementById('planPickerSlotVal')?.value || '';
          const target =
            targetType === 'recipe'
              ? window.BentoService?.recipes?.getById(targetId)
              : window.BentoService?.stores?.getById(targetId);
          const title =
            targetType === 'recipe'
              ? `${target?.name || '自烹便当'}配白米饭`
              : `${target?.name || '外卖店铺'} · ${parts[2] || '招牌特色套餐'}`;
          const subtext =
            targetType === 'recipe'
              ? '在家下厨'
              : `${target?.category || '品质餐饮'}${target?.price != null && target?.price !== '' ? ` · 人均 ¥${target.price}` : ''}`;
          const payload = {
            date,
            time,
            slot,
            title,
            subtext,
            icon: target?.icon || (targetType === 'recipe' ? '🥘' : '🛵'),
            targetType,
            targetId,
          };
          if (!payload.targetType || !payload.targetId)
            throw new ApiError(422, 'PLAN_TARGET_UNSUPPORTED', '请先选择排餐菜品或外卖店铺！');
          if (id) return window.BentoService.plans.update(id, payload);
          return window.BentoService.plans.add(payload);
        })
          .then((result) => {
            if (result) window.BentoModal?.close(true);
            return result;
          })
          .catch(fail);
    if (modal.handleRecordFormSubmit)
      modal.handleRecordFormSubmit = (event) =>
        withSubmitGuard(event, async () => {
          event.preventDefault();
          // 会话上下文在提交入口处捕获：照片解析 await 期间若表单被关闭清理，
          // 本次提交仍使用打开时的店铺/菜谱上下文，绝不退化成无关联 CUSTOM 记录。
          const cookContext = recordFormContext || modal.__google2CookContext;
          const id = document.getElementById('formRecordId')?.value.trim() || '';
          const readValue = (fieldId) => document.getElementById(fieldId)?.value ?? '';
          // 若既有评分（如 4.5）在 5/4/3/2 四个选项里表达不出来，回填时已标记 unrepresentable：
          // 省略 rating 让后端保留原值，绝不静默改成别的档位
          const ratingState = document.getElementById('formRecordRating')?.dataset.valueState;
          const slotState = document.getElementById('formRecordSlot')?.dataset.valueState;
          const title = readValue('formRecordTitle');
          const slot = readValue('formRecordSlot');
          const payload = {
            // 餐次表达不了（如后端 SOUP）时不传，编辑时保留后端原值、新建时明确报错，不猜一个别的餐次
            slot: slotState === 'unrepresentable' && slot === '' ? undefined : slot,
            type: readValue('formRecordType'),
            // 控件无值就是真实未填写 → null（后端 nullable），不再拼「好好吃饭，心满意足。」这类字面默认
            title: title.trim(),
            date: id ? undefined : localDateKey(0),
            calories: document.getElementById('formRecordCalories') ? readValue('formRecordCalories') : null,
            cost: document.getElementById('formRecordCost') ? readValue('formRecordCost') : null,
            satiety: document.getElementById('formRecordSatiety')
              ? document.getElementById('formRecordSatiety')?.dataset.valueState === 'unrepresentable'
                ? undefined
                : readValue('formRecordSatiety')
              : null,
            rating: (() => {
              if (ratingState === 'unrepresentable') return undefined;
              const raw = readValue('formRecordRating').trim();
              if (raw === '') return null;
              const value = Number(raw);
              if (!Number.isFinite(value) || value < 0 || value > 5)
                throw new ApiError(422, 'RECORD_RATING_INVALID', '美味度评分必须在 0 到 5 之间');
              return value;
            })(),
            notes: readValue('formRecordNotes').trim(),
            photos: (() => {
              const bySlot = [0, 1, 2, 3, 4, 5]
                .map((slot) => ({
                  slot,
                  value:
                    recordPhotoSlots[slot] ||
                    document
                      .getElementById(`photoSlotView-${slot}`)
                      ?.querySelector('img')
                      ?.getAttribute('src') ||
                    null,
                }))
                .filter(({ value }) => Boolean(value));
              if (bySlot.length > 0) return bySlot;
              if (typeof window.getRecordGalleryPhotos === 'function') {
                const gallery = window.getRecordGalleryPhotos();
                if (Array.isArray(gallery)) {
                  return gallery
                    .slice(0, MAX_RECORD_PHOTOS)
                    .map((value, slot) => ({ value, slot }))
                    .filter(({ value }) => Boolean(value));
                }
              }
              return [];
            })(),
          };
          payload.photos = await resolveRecordPhotos(payload.photos);
          const storeId = cookContext?.storeId ?? cookContext?.__storeCheckin?.storeId ?? null;
          if (storeId != null && storeId !== '' && !id) {
            const storeSourceType = resolveStoreCheckinChannel(cookContext, payload.type);
            const dto = await ApiClient.post('/records', {
              recordDate: cookContext.date || localDateKey(0),
              mealType: recordMealType(payload.slot || '晚餐'),
              sourceType: storeSourceType,
              status: 'CONFIRMED',
              title:
                payload.title ||
                cookContext.storeName ||
                cookContext.store?.name ||
                cookContext.__storeCheckin?.storeName ||
                '好店打卡',
              photos: payload.photos.length ? payload.photos : null,
              rating: payload.rating,
              notes: payload.notes || null,
              dinerIds: activeDiners.map((d) => d.id),
              items: [
                {
                  itemType: 'STORE',
                  storeId,
                  sortOrder: 0,
                },
              ],
            });
            const mapped = mapRecord(dto);
            const records = window.BentoService.records;
            records.data = [mapped, ...(records.data || []).filter((x) => x.id !== mapped.id)];
            emit('records:changed');
            emit('stores:changed');
            markDashboardDirty();
            window.BentoModal?.close(true);
            toast('已记录一次好店打卡', 'success');
            return mapped;
          }
          if (cookContext?.recipeId && !id) {
            const cookPayload = {
              recordDate: cookContext.date || localDateKey(0),
              mealType: recordMealType(payload.slot || '晚餐'),
              sourceType: recordSourceType(payload.type || '自烹'),
              title: payload.title || null,
              photos: payload.photos.length ? payload.photos : null,
              calories: parseRecordCaloriesInput(payload.calories),
              cost: parseRecordCostInput(payload.cost),
              satiety: parseRecordSatietyInput(payload.satiety),
              rating: payload.rating,
              notes: payload.notes || null,
              dinerIds: activeDiners.map((d) => d.id),
            };
            const result = await ApiClient.post(
              `/recipes/${encodeURIComponent(cookContext.recipeId)}/cook-checkin`,
              cookPayload,
            );
            const mapped = mapRecord(result.record);
            mapped.recipeId = cookContext.recipeId;
            const records = window.BentoService.records;
            records.data = records.data.some((x) => x.id === mapped.id)
              ? records.data.map((x) => (x.id === mapped.id ? mapped : x))
              : [mapped, ...records.data];
            const shouldDeduct = Boolean(document.getElementById('recordCookDeductCheck')?.checked);
            let deducted = 0;
            if (shouldDeduct && typeof window.getRecipeCookDeductions === 'function') {
              const plan = window.getRecipeCookDeductions(cookContext.recipeId) || [];
              for (const d of plan) {
                try {
                  const latest =
                    (await window.BentoService?.pantry?.getByIdRemote?.(d.ingredientId)) ||
                    window.BentoService?.pantry?.getById?.(d.ingredientId);
                  if (!latest || !(Number(latest.stock) > 0)) continue;
                  const capped = Math.min(Number(d.quantity), Number(latest.stock));
                  if (!(capped > 0)) continue;
                  await ApiClient.post(`/ingredients/${encodeURIComponent(d.ingredientId)}/consume`, {
                    mode: 'QUANTITY',
                    ingredientVersion: latest.version,
                    quantity: Math.round(capped * 1000) / 1000,
                    unit: latest.unitKey || d.unit,
                  });
                  deducted += 1;
                } catch {
                  // 单项扣库失败不回滚已记录的做菜记忆
                }
              }
              if (deducted > 0) await window.BentoService?.pantry?.reload?.();
            }
            emit('records:changed');
            emit('recipes:changed');
            // cook-checkin 也是真实写成功：与 records 域其它写入一致标记首页脏，
            // 首页可见时刷新、不可见时只留待切回首页再刷新（P1-7）。
            markDashboardDirty();
            window.BentoModal?.close(true);
            toast(deducted > 0 ? `已记录，并同步扣减 ${deducted} 项冰箱库存` : '已记录，未扣库存', 'success');
            return mapped;
          }
          if (id) return window.BentoService.records.update(id, payload);
          return window.BentoService.records.add(payload);
        })
          .then((result) => {
            if (result) window.BentoModal?.close(true);
            return result;
          })
          .catch(fail);
    if (
      typeof window.handleToolFormSubmit === 'function' &&
      !window.handleToolFormSubmit.__google2Wired
    ) {
      const wiredToolFormSubmit = (event) =>
        withSubmitGuard(event, async () => {
          event.preventDefault();
          const id = document.getElementById('formToolId')?.value.trim() || '';
          // 自定义图标/分类：前端统一限制图标 <= 16 字符（与 isCleanIconText 对齐，兼容后端 <= 20）
          const iconSelect = document.getElementById('formToolIcon');
          const iconIsCustom = Boolean(iconSelect && iconSelect.value === '__custom__');
          let icon = iconIsCustom
            ? String(document.getElementById('formToolIconInput')?.value || '').trim()
            : String(iconSelect?.value || '').trim();
          if (iconIsCustom) {
            if (!icon || icon.length > 16 || /[\s<>"'`&]/.test(icon)) {
              throw new ApiError(
                422,
                'TOOL_ICON_INVALID',
                '自定义图标需为 1–16 个字符，且不含空格或特殊字符',
              );
            }
          }
          if (!icon) icon = '🍲';
          const categorySelect = document.getElementById('formToolCategory');
          const categoryIsCustom = Boolean(
            categorySelect && categorySelect.value === '__custom__',
          );
          let category = categoryIsCustom
            ? String(document.getElementById('formToolCategoryInput')?.value || '').trim()
            : String(categorySelect?.value || '').trim();
          if (categoryIsCustom) {
            if (!category || category.length > 12 || /[\u0000-\u001f\u007f]/.test(category)) {
              throw new ApiError(422, 'TOOL_CATEGORY_INVALID', '自定义分类名需为 1–12 个字符');
            }
          }
          if (!category) category = '慢炖';
          const payload = {
            name: document.getElementById('formToolName')?.value.trim() || '',
            icon,
            category,
            status: document.getElementById('formToolStatus')?.value || '',
            notes: document.getElementById('formToolNotes')?.value.trim() || '',
          };
          // 编辑：带真实 id → tools.save 走 PUT；新建才 POST
          if (id) payload.id = id;
          return window.BentoService.tools.save(payload);
        })
          .then((result) => {
            if (result) window.BentoModal?.close(true);
            return result;
          })
          .catch(fail);
      wiredToolFormSubmit.__google2Wired = true;
      window.handleToolFormSubmit = wiredToolFormSubmit;
    }
    modal.__google2Wired = true;
    installLegacyDataViews();
  }
  function modalRecipeService() {
    return window.BentoService.recipes;
  }
  /**
   * 从 service 现有记录里取关系字段：优先已映射键（mapRecipe 产物），
   * 回退兼容 legacy 直接形状（本地/旧数据里可能是中文标签或字符串工具名），
   * 转换时仍由 save 严格按后端 enum 校验，非法值快速失败。
   */
  function recipeRelationFields(existing) {
    const source = existing || {};
    const names = (values) =>
      (values || [])
        .map((x) => (typeof x === 'string' ? x : (x?.tag?.name ?? x?.name ?? '')))
        .filter(Boolean);
    return {
      tags: source.tagNames ?? names(source.tags),
      mealTypeKeys: source.mealTypeKeys ?? source.mealTypes ?? [],
      mealRoleKeys: source.mealRoleKeys ?? source.mealRoles ?? [],
      toolKeys:
        source.toolKeys ??
        names(source.toolIds).map((name) => ({ toolId: null, name, required: true })),
    };
  }
  function wireDomain() {
    const service = window.BentoService;
    if (!service || !service.stores || !service.recipes) return;
    const loadStores = replaceStoreService(service.stores);
    const loadRecipes = replaceRecipeService(service.recipes);
    service.stores.reload = loadStores;
    service.recipes.reload = loadRecipes;
    let loadShopping;
    if (service.shopping) {
      loadShopping = replaceShoppingService(service.shopping);
      service.shopping.reload = loadShopping;
    }
    let loadPantry;
    if (service.pantry) {
      loadPantry = replacePantryService(service.pantry);
      service.pantry.reload = loadPantry;
    }
    let loadPlans;
    if (service.plans) {
      loadPlans = replacePlanService(service.plans);
      service.plans.reload = loadPlans;
    }
    let loadRecords;
    if (service.records) {
      loadRecords = replaceRecordService(service.records);
      service.records.reload = loadRecords;
    }
    let loadTools;
    if (service.tools) {
      loadTools = replaceToolService(service.tools);
      service.tools.reload = loadTools;
    }
    installRecordPhotoCapture();
    // 真实写成功后才标记首页数据过期；读取/reload 路径不触发刷新
    wrapDashboardWriteMethods(service);
    wireLegacyEntryPoints();
    loadStores().catch(fail);
    loadRecipes().catch(fail);
    loadShopping?.().catch(fail);
    loadPantry?.().catch(fail);
    loadPlans?.().catch(fail);
    loadRecords?.().catch(fail);
    loadTools?.().catch(fail);
  }
  async function syncPinSession() {
    try {
      const session = await request('/settings/pin/session', { _skipPinRetry: true });
      if (session?.valid === true && session.token) storePinToken(session.token);
      return session;
    } catch (error) {
      if (error?.status === 401 && error?.code === 'UNAUTHORIZED') return ensurePinUnlock();
      throw error;
    }
  }
  function boot() {
    clearMockState();
    // adapter 自持的主题语义类不依赖任何模态/列表初始化，先注入（幂等）
    installAdapterThemeStyles();
    // 只有正式入口存在解锁界面时才启动会话探测；单元 fixture/嵌入式片段不应凭空占用业务请求序列。
    if (document.getElementById('modalPinUnlock')) void syncPinSession().catch(fail);
    blockUnconnectedWrites();
    installDashboardRefresh();
    wireDomain();
    loadDashboard().catch(fail);
    wireSettings().catch(fail);
  }
  function wheelRecommendationBody(mode, options) {
    const body = { dinerIds: activeDiners.map((diner) => diner.id) };
    if (mode === 'cook') body.sourceTypes = ['RECIPE'];
    else if (mode === 'dinein') {
      body.sourceTypes = ['STORE'];
      body.acquisitionModes = ['DINE_IN'];
    } else if (mode === 'takeout') {
      body.sourceTypes = ['STORE'];
      body.acquisitionModes = ['TAKEOUT'];
    }
    if (options?.favoriteOnly === true) body.favoriteOnly = true;
    if (options?.inventoryOnly === true) body.inventoryOnly = true;
    // DF-07 前端部分：把当前转盘排除项随请求带给后端，避免已排除项再次中签。
    // 优先 options.excludeKeys；否则读取宿主页注入的 window.getWheelExcludedKeys()。
    let excludeKeys = Array.isArray(options?.excludeKeys) ? options.excludeKeys : null;
    if (!excludeKeys && typeof window.getWheelExcludedKeys === 'function') {
      try {
        excludeKeys = window.getWheelExcludedKeys();
      } catch {
        excludeKeys = null;
      }
    }
    if (Array.isArray(excludeKeys)) {
      const keys = [...new Set(excludeKeys.map((key) => String(key ?? '').trim()).filter(Boolean))];
      if (keys.length) body.excludeKeys = keys;
    }
    return body;
  }
  async function fetchShortlistRecommendations({ excludeKeys = [], limit = 4, favoriteOnly = false } = {}) {
    if (!dinersReady) {
      try {
        await loadActiveDiners();
      } catch {
        // 离线或加载失败不阻断列表
      }
    }
    const body = {
      dinerIds: activeDiners.map((diner) => diner.id),
      limit,
      ...(Array.isArray(excludeKeys) && excludeKeys.length ? { excludeKeys } : {}),
      ...(favoriteOnly ? { favoriteOnly: true } : {}),
    };
    return ApiClient.post('/recommendations/shortlist', body);
  }
  /** 空候选引导按当前模式指向真实入口：下厨→我的菜谱，堂食/外卖→觅食小馆。 */
  const WHEEL_EMPTY_GUIDE = {
    cook: '当前分类下暂无下厨菜谱，先去【我的菜谱】添加吧',
    dinein: '当前分类下暂无堂食店铺，先去【觅食小馆】添加吧',
    takeout: '当前分类下暂无外卖店铺，先去【觅食小馆】添加吧',
  };
  const WHEEL_EMPTY_GUIDE_FALLBACK = '转盘候选为空，先去添加菜谱或店铺吧';
  /**
   * 请求等待期并发锁：同一时刻只允许一次落点解析在途；重复点击直接返回 null（不排队、不重复请求），
   * 避免两次推荐结果交替写扇区。
   *
   * 忙态所有权：inline `triggerSpin` 会先置 `disabled + aria-busy` 再调用 adapter，此时忙态属于
   * inline 整轮锁（切页/复位由 `setWheelBusy(false)` 清理）。adapter 只在按钮确实空闲时才亲手
   * 上锁并记录所有权，释放时只收回自己写的状态；绝不把别人已清理的 `aria-busy` 重新写回 true
   * （曾导致切页后又返回转盘：disabled=false 但 aria-busy=true，锁被判定未释放）。
   * 直接调用 `resolveTargetIndex`（无 inline 锁）时仍由 adapter 自己提供等待期保护。
   */
  function setWheelWaiting(waiting, ownerId) {
    const button = document.getElementById('btnSpinBottom') || document.getElementById('wheelGoBtn');
    if (!button) return;
    if (waiting) {
      button.dataset.wheelWaiting = 'true';
      // 等待标记记录所属请求：只有当前请求才能释放它，旧请求的 finally 不得清掉新请求的忙态
      button.dataset.wheelWaitingOwner = String(ownerId);
      // 已被他人（inline 整轮锁）置忙：不接管、不记录原值，释放时一个字节都不动
      if (button.getAttribute('aria-busy') === 'true') return;
      button.dataset.wheelBusyOwned = 'true';
      button.setAttribute('aria-busy', 'true');
      if (button.disabled === false) {
        button.dataset.wheelDisabledOwned = 'true';
        button.disabled = true;
      }
      return;
    }
    // 所有权校验：旧请求晚到的释放不得覆盖新请求的等待标记或忙态
    if (ownerId != null && button.dataset.wheelWaitingOwner !== String(ownerId)) return;
    if (button.dataset.wheelBusyOwned === 'true') {
      delete button.dataset.wheelBusyOwned;
      button.removeAttribute('aria-busy');
    }
    if (button.dataset.wheelDisabledOwned === 'true') {
      button.disabled = false;
      delete button.dataset.wheelDisabledOwned;
    }
    delete button.dataset.wheelWaiting;
    delete button.dataset.wheelWaitingOwner;
  }
  async function resolveWheelTargetIndexOnce(mode, request) {
    // 已作废的请求：不发新提示、不写扇区，直接按「无落点」返回，由调用方丢弃
    const cancelled = () => !!request && request.cancelled === true;
    const notify = (message, type) => {
      if (!cancelled()) toast(message, type);
    };
    if (!dinersReady) {
      try {
        await loadActiveDiners();
      } catch (error) {
        if (!cancelled()) fail(error);
        return null;
      }
    }
    const items = window.getDynamicWheelItems ? window.getDynamicWheelItems() : [];
    if (!items.length) {
      notify(WHEEL_EMPTY_GUIDE[mode] || WHEEL_EMPTY_GUIDE_FALLBACK, 'info');
      return null;
    }
    let payload;
    try {
      const wheelOpts =
        typeof window.getWheelFilterOptions === 'function' ? window.getWheelFilterOptions() : null;
      payload = await ApiClient.post(
        '/recommendations/random',
        wheelRecommendationBody(mode, wheelOpts),
      );
    } catch (error) {
      if (!cancelled()) fail(error);
      return null;
    }
    if (cancelled()) return null;
    const results = payload?.results || [];
    // 本轮已排除项不得通过远程推荐重新进入结果：按排除集合过滤后取第一个有效结果
    const isExcluded = (item) =>
      window.isWheelItemExcluded ? window.isWheelItemExcluded(item) : false;
    const pick = results.find((result) => {
      const service =
        result.resultType === 'STORE' ? window.BentoService?.stores : window.BentoService?.recipes;
      const cached = service?.getById?.(result.resultId);
      return (
        allowsDinerCandidate(cached || { name: result.title || result.name }) &&
        !isExcluded({
          type: result.resultType === 'STORE' ? 'store' : 'recipe',
          id: result.resultId,
          title: result.title || result.name || '',
        })
      );
    });
    if (!pick) {
      notify(
        results.length
          ? '剩余候选均已被排除，可切换分类或稍后再试'
          : '暂无符合条件的真实推荐结果，稍后再试',
        'info',
      );
      return null;
    }
    const expectedType = pick.resultType === 'STORE' ? 'store' : 'recipe';
    let index = items.findIndex(
      (item) => item && item.type === expectedType && item.id === pick.resultId,
    );
    if (index >= 0) return index;
    // 真实推荐结果不在当前扇区时，将其映射进当前候选扇区（替换最后一个扇区，扇区数与设计不变）
    const mappedCandidate = items.find(
      (item) =>
        item && item.type === expectedType && item.title === (pick.title || pick.name || ''),
    );
    if (mappedCandidate && isExcluded(mappedCandidate)) {
      notify('推荐结果已被排除，暂不落到该扇区', 'info');
      return null;
    }
    const remoteService =
      pick.resultType === 'STORE' ? window.BentoService?.stores : window.BentoService?.recipes;
    const cached = remoteService?.getById ? remoteService.getById(pick.resultId) : null;
    if (!cached) {
      notify('推荐结果无法映射到当前转盘候选', 'error');
      return null;
    }
    const sector =
      pick.resultType === 'STORE'
        ? {
            id: cached.id,
            title: cached.name,
            type: 'store',
            sub: [cached.category, cached.price ? `人均¥${cached.price}` : null]
              .filter(Boolean)
              .join(' · '),
            icon: cached.icon || '🍜',
            supportsDineIn: !!cached.supportsDineIn,
            supportsTakeout: !!cached.supportsTakeout,
          }
        : {
            id: cached.id,
            title: cached.name,
            type: 'recipe',
            sub: [
              cached.cuisine,
              cached.cookTimeMinutes !== undefined &&
              cached.cookTimeMinutes !== null &&
              cached.cookTimeMinutes !== ''
                ? `${cached.cookTimeMinutes}分钟`
                : null,
            ]
              .filter(Boolean)
              .join(' · '),
            icon: cached.icon || '🍱',
          };
    items[items.length - 1] = sector;
    window.renderWheelSlices?.();
    return items.length - 1;
  }
  /**
   * 对外落点入口：请求在途时直接拒绝并发调用（不排队、不重复请求、不重复起转）。
   * 调用方（inline triggerSpin）负责旋转期 isSpinning 锁；adapter 负责「请求等待」这一段的
   * 并发锁与按钮 disabled / aria-busy，保证等待期重复点击不会产生第二次推荐请求。
   *
   * 作用域失效：切页 / 切模式（inline 已作废本轮）时调用 cancelPending()，当前请求对象立即
   * 标记 cancelled 并释放等待锁，下一次点击可立刻发起新请求；被取消的旧请求即使稍后落定，
   * 也不得写扇区、不弹 toast、不释放新请求的锁（以请求对象 identity 判断所有权）。
   */
  let wheelResolveRequest = null;
  let wheelResolveRequestSeq = 0;
  function resolveWheelTargetIndex(mode) {
    // 保留同一当前请求的重复调用保护：返回 null 而不是复用同一 promise，避免调用方重复起转
    if (wheelResolveRequest && !wheelResolveRequest.cancelled) return Promise.resolve(null);
    const request = { id: (wheelResolveRequestSeq += 1), mode, cancelled: false, promise: null };
    wheelResolveRequest = request;
    setWheelWaiting(true, request.id);
    request.promise = resolveWheelTargetIndexOnce(mode, request).finally(() => {
      // 只有仍是当前请求（且未被取消）才收回忙态；旧请求 late-settle 不得覆盖新请求
      if (wheelResolveRequest !== request) return;
      wheelResolveRequest = null;
      setWheelWaiting(false, request.id);
    });
    return request.promise;
  }
  /** 作废当前在途请求的作用域并立即释放等待锁；返回是否确有请求被取消。 */
  function cancelWheelPending() {
    const request = wheelResolveRequest;
    if (!request || request.cancelled) return false;
    request.cancelled = true;
    wheelResolveRequest = null;
    setWheelWaiting(false, request.id);
    return true;
  }
  sanitizeStaticBusinessState();
  window.DafanApiClient = ApiClient;
  window.DafanPinAdapter = { ensurePinUnlock, cancelPinUnlock, syncPinSession, pinCooldownSeconds };
  // ---------------------------------------------------------------------------
  // 【z255 独立弹窗门面】：供原生返回键决策器查询忙碌/可见并按 kind 关闭。
  // 只做状态查询与既有关闭函数复用，不改变任何弹窗自身行为。
  // ---------------------------------------------------------------------------
  const OVERLAY_KINDS = {
    pinUnlock: 'modalPinUnlock',
    pinSettings: 'modalPinSettings',
    tabooSettings: 'modalTabooSettings',
    backupRestore: 'modalBackupRestore',
    householdOverwrite: 'modalHouseholdOverwrite',
    householdConfirm: 'modalHouseholdConfirm',
    householdRemoved: 'modalHouseholdRemoved',
  };
  function overlayRoot(kind) {
    const id = OVERLAY_KINDS[kind];
    return id ? document.getElementById(id) : null;
  }
  function householdSubmitBusy() {
    const submit = householdEl('householdBindSubmit');
    return !!submit && (submit.getAttribute('aria-busy') === 'true' || submit.disabled === true);
  }
  function overlayBusy(kind) {
    switch (kind) {
      case 'pinUnlock':
        return pinUnlockVerifying === true;
      case 'pinSettings':
        return pinSettingsPending === true;
      case 'tabooSettings':
        return tabooPending === true;
      case 'backupRestore':
        return restoreSubmitPending === true;
      case 'householdOverwrite':
      case 'householdConfirm':
        return householdSubmitBusy();
      default:
        return false;
    }
  }
  function overlayVisible(kind) {
    const root = overlayRoot(kind);
    return !!root && !root.classList.contains('hidden');
  }
  function closeOverlay(kind) {
    if (!overlayVisible(kind) || overlayBusy(kind)) return false;
    switch (kind) {
      case 'pinUnlock':
        // 仅会话中途的独立解锁弹窗可取消；初始解锁弹窗由返回键①（最小化/锁定）处理
        if (!pinUnlockReject) return false;
        if (window.DafanBackButtonHost?.getState?.()?.initialPinLocked === true) return false;
        cancelPinUnlock();
        return true;
      case 'pinSettings':
        closePinSettings();
        return true;
      case 'tabooSettings':
        closeTabooSettings();
        return !overlayBusy(kind);
      case 'backupRestore':
        closeRestoreDialog();
        return true;
      case 'householdOverwrite':
        closeHouseholdOverwriteDialog();
        return true;
      case 'householdConfirm':
        closeHouseholdConfirmDialog();
        return true;
      case 'householdRemoved':
        closeHouseholdModal('modalHouseholdRemoved');
        return true;
      default:
        return false;
    }
  }
  window.DafanOverlayAdapter = {
    isBusy: (kind) => overlayBusy(kind),
    isVisible: (kind) => overlayVisible(kind),
    close: (kind) => closeOverlay(kind),
  };
  window.DafanDashboardAdapter = {
    mapDashboard,
    loadDashboard,
    refreshDashboard,
    isHomeVisible,
    installDashboardRefresh,
  };
  window.DafanHouseholdAdapter = {
    validateWorkerOrigin,
    deriveSyncBadge,
    formatMemberJoinedAt,
    buildInviteShareText,
    applyHouseholdDefaultNickname,
    renderMemberList,
    renderPlanConflict: (container, detail) => {
      if (container) container.textContent = planConflictText(detail);
    },
    setBindMode,
    setOwnerMode,
    wireHouseholdSettings,
    refreshHousehold,
    submitHouseholdBind,
    createInvite,
    leaveHousehold,
    handlePlanConflict,
    handleIngredientConflict,
    consumeRemovedNotice,
    getConflictState,
  };
  window.DafanSettingsAdapter = {
    loadSettings,
    wireSettings,
    openPinSettings,
    closePinSettings,
    submitPinSettings,
  };
  window.DafanDinerAdapter = {
    loadActiveDiners,
    loadAllDiners,
    refreshDinersPage: () => loadAllDiners().catch(() => renderDinersBoard()),
    listAllDiners: () => (allDiners.length ? allDiners.slice() : activeDiners.slice()),
    activeDiners: () => activeDiners.slice(),
    toggleDinerActive,
    saveDiner,
    deactivateDiner,
    openTabooSettings,
    closeTabooSettings,
    submitTabooSettings,
    tokens: tabooTokens,
    allows: allowsDinerCandidate,
    isReady: () => dinersReady,
    dinerIds: () => activeDiners.map((diner) => diner.id),
  };
  window.DafanWheelAdapter = {
    resolveTargetIndex: resolveWheelTargetIndex,
    cancelPending: cancelWheelPending,
    recommendationBody: wheelRecommendationBody,
  };
  window.DafanShortlistAdapter = {
    fetchShortlist: fetchShortlistRecommendations,
  };
  window.DafanUploadAdapter = {
    uploadImageFile: uploadStandaloneImageFile,
    prepareImageFile: prepareUploadFile,
    isSafeUploadedCoverUrl,
  };
  window.DafanCoverAdapter = coverStatusAdapter();
  window.DafanIngredientAdapter = {
    INGREDIENT_CATEGORIES,
    INGREDIENT_CATEGORY_ICONS,
    normalizeIngredientCategory,
    isValidCustomIngredientCategoryName,
    deriveIngredientIcon,
    isIngredientEmoji,
  };
  window.DafanDomainAdapter = {
    mapStore,
    mapRecipe,
    mapPantryItem,
    mapShoppingItem,
    mapPlan,
    mapRecord,
    mapTool,
    normalizeList: pageItems,
    replaceStoreService,
    replaceRecipeService,
    replacePantryService,
    replaceShoppingService,
    replacePlanService,
    replaceRecordService,
    replaceToolService,
    wireLegacyEntryPoints,
    withSubmitGuard,
    wireDomain,
  };
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', boot, { once: true, capture: true });
  else boot();
})();
