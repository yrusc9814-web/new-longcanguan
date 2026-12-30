import { makeAiId } from './ai-cards.js';
import type { KitchenAiClient } from './ai-client.js';
import { AI_CHAT_DB_NAME, createAiChatStorage, sanitizeChatThumb } from './ai-chat-storage.js';
import { createAiConfigModalController } from './ai-config-modal.js';
import { renderMarkdownInto } from './ai-markdown.js';
import {
  commitActionCardToLocalApi,
  compressChatImageFile,
  openActionCardInForm,
} from './ai-runtime-bridge.js';
import type {
  AiActionCard,
  AiChatConversation,
  AiChatMessage,
  ParsedStreamBuffer,
} from './types.js';

export const AI_SUGGESTIONS = [
  { label: '先消耗临期食材', prompt: '先消耗临期食材' },
  { label: '冰箱现成能做什么', prompt: '冰箱现成能做什么' },
  { label: '今晚吃什么好', prompt: '今晚吃什么好' },
] as const;

/** 流式期间原地复用的 live 行 DOM 引用（头像 <img> 节点固定，绝不每帧重建）。 */
interface LiveDom {
  row: HTMLElement;
  avatar: HTMLElement;
  bubble: HTMLElement;
  reasoningWrap: HTMLElement;
  reasoningToggle: HTMLButtonElement;
  reasoningBody: HTMLElement;
  textEl: HTMLElement;
  cardsWrap: HTMLElement;
  skeletonSlot: HTMLElement;
  dots: HTMLElement;
  lastCardsSig: string;
  lastPending: boolean;
  lastText: string;
}

interface LiveGeneration {
  messageId: string;
  rawText: string;
  reasoning: string;
  parsed: ParsedStreamBuffer;
  startedAt: number;
  dom: LiveDom | null;
}

interface PendingImage {
  dataUrl: string;
  thumbDataUrl: string;
  name: string;
}

function relativeConversationTime(ts: number): string {
  const value = Number(ts) || 0;
  const diff = Math.max(0, Date.now() - value);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`;
  const date = new Date(value);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function el<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return typeof document !== 'undefined' ? (document.getElementById(id) as T | null) : null;
}

function showToast(msg: string, tone = 'info'): void {
  (window as unknown as { showToast?: (m: string, t?: string) => void }).showToast?.(msg, tone);
}

function mergePartialText(existing: string, incoming: string): string {
  const a = String(existing ?? '');
  const b = String(incoming ?? '');
  if (!b) return a;
  if (!a) return b;
  if (b.startsWith(a)) return b;
  if (a.includes(b)) return a;
  const max = Math.min(a.length, b.length);
  for (let k = max; k > 0; k -= 1) {
    if (a.slice(a.length - k) === b.slice(0, k)) return a + b.slice(k);
  }
  return a + b;
}

function formatAmount(item: {
  qty: number | null;
  unit: string | null;
  amountText: string | null;
}): string {
  if (item.qty !== null && item.unit) return `${item.qty}${item.unit}`;
  return item.amountText || item.unit || '适量';
}

function createMascotNode(sizeClass?: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = sizeClass ? `mascot-bear-disc ${sizeClass}` : 'mascot-bear-disc';
  wrap.setAttribute('aria-hidden', 'true');
  const img = document.createElement('img');
  img.className = 'mascot-bear-img';
  img.src = '/assets/images/mascot-sprout-bear.webp';
  img.alt = '';
  wrap.append(img);
  return wrap;
}

export function createAiChatViewController(client: KitchenAiClient) {
  const storage = createAiChatStorage();
  const state: {
    conversations: AiChatConversation[];
    activeId: string | null;
    loaded: boolean;
    loading: Promise<void> | null;
    degradedNotice: boolean;
  } = {
    conversations: [],
    activeId: null,
    loaded: false,
    loading: null,
    degradedNotice: false,
  };

  let live: LiveGeneration | null = null;
  let generating = false;
  let abortController: AbortController | null = null;
  let reqSeq = 0;
  let draftText = '';
  let pendingImage: PendingImage | null = null;
  let imageSeq = 0;
  let wired = false;
  // 流式渲染 rAF 合并：每帧最多 parseStreamBuffer + DOM 渲染一次
  let liveRafPending = false;
  let liveRafHandle: number | null = null;
  // 动作卡提交锁（按 card.id）：慢保存期间切会话再切回重建 DOM 时按钮仍禁用，防止重复 POST
  const committingCardIds = new Set<string>();

  const configModal = createAiConfigModalController({
    client,
    onConfigChanged: () => refreshKeyIndicators(),
    toast: showToast,
  });

  function hideConfigGuide(): void {
    el('aiConfigGuide')?.classList.add('hidden');
  }

  function showConfigGuide(): void {
    const guide = el('aiConfigGuide');
    if (!guide) return;
    guide.classList.remove('hidden');
    (
      window as unknown as { DafanIcons?: { mount?: (root?: Element) => void } }
    ).DafanIcons?.mount?.(guide);
  }

  function cancelLiveFrame(): void {
    if (liveRafHandle !== null && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(liveRafHandle);
      } catch {
        // ignore
      }
    }
    liveRafHandle = null;
    liveRafPending = false;
  }

  /** 中止进行中请求、取消待执行 rAF、清理 live 行（切换/删除/新对话/清空统一复用）。 */
  function cancelActiveGeneration(): void {
    reqSeq += 1;
    cancelLiveFrame();
    try {
      abortController?.abort();
    } catch {
      // ignore
    }
    generating = false;
    abortController = null;
    live = null;
    updateSendButton();
  }

  function currentConv(): AiChatConversation | null {
    if (!state.activeId) return null;
    return state.conversations.find((c) => c.id === state.activeId) ?? null;
  }

  function ensureConversation(): AiChatConversation {
    let conv = currentConv();
    if (conv) return conv;
    conv = {
      id: makeAiId('chat'),
      title: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    state.conversations.push(conv);
    state.activeId = conv.id;
    return conv;
  }

  function persist(): Promise<void> {
    if (!state.loaded) return Promise.resolve();
    return storage.save(state.conversations, state.activeId, () => {
      state.conversations = [];
      state.activeId = null;
      cancelActiveGeneration();
      refreshMessages();
    });
  }

  function loadStorage(): Promise<void> {
    if (state.loaded) return Promise.resolve();
    if (state.loading) return state.loading;
    const ctx = client.getKitchenContext();
    state.loading = storage
      .load({ ingredients: ctx.ingredients, tools: ctx.tools })
      .then((res) => {
        state.conversations = res.conversations;
        state.activeId = res.activeId;
        state.degradedNotice = Boolean(res.degradedFallback);
        state.loaded = true;
        state.loading = null;
        onReady();
      })
      .catch(() => {
        state.loaded = true;
        state.loading = null;
        state.degradedNotice = false;
        onReady();
      });
    return state.loading;
  }

  function onReady(): void {
    const root = el('aiChatRoot');
    if (root) root.setAttribute('data-ai-ready', '1');
    refreshMessages();
    refreshKeyIndicators();
    restoreInputState();
    scrollToBottom();
  }

  function refreshKeyIndicators(): void {
    const cfg = client.getConfig();
    const configured = client.isConfigured(cfg);
    const dot = el('aiKeyDot');
    if (dot) dot.classList.toggle('hidden', !configured);
    const secSummary = el('settingsAiConfigSummary');
    if (secSummary) secSummary.textContent = configured ? `已配置 · ${cfg.model}` : '未配置';
    const secBtn = el('settingsAiConfigBtnLabel');
    if (secBtn) secBtn.textContent = configured ? '修改密钥' : '配置密钥';
    // 配置保存成功后自动收起未配置引导提示
    if (configured) hideConfigGuide();
  }

  function updateSendButton(): void {
    const btn = el<HTMLButtonElement>('aiSendBtn');
    if (!btn) return;
    btn.textContent = generating ? '■' : '↑';
    btn.setAttribute('aria-label', generating ? '停止生成' : '发送');
    btn.classList.toggle('is-stop', generating);
  }

  function autoGrowTextarea(input: HTMLTextAreaElement | null): void {
    if (!input) return;
    input.style.height = 'auto';
    const maxH = 96;
    const next = Math.max(40, Math.min(maxH, input.scrollHeight || 40));
    input.style.height = `${next}px`;
    input.style.overflowY = (input.scrollHeight || 40) > maxH ? 'auto' : 'hidden';
  }

  function renderPendingRow(): void {
    const row = el('aiPendingRow');
    if (!row) return;
    if (!pendingImage) {
      row.classList.add('hidden');
      row.replaceChildren();
      return;
    }
    row.classList.remove('hidden');
    const chip = document.createElement('div');
    chip.className = 'ai-pending-chip';
    if (pendingImage.thumbDataUrl) {
      const img = document.createElement('img');
      img.src = pendingImage.thumbDataUrl;
      img.alt = '';
      chip.append(img);
    }
    const label = document.createElement('span');
    label.textContent = '待发图片';
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.textContent = '×';
    rmBtn.setAttribute('aria-label', '移除图片');
    rmBtn.addEventListener('click', () => {
      pendingImage = null;
      imageSeq += 1;
      renderPendingRow();
    });
    chip.append(label, rmBtn);
    row.replaceChildren(chip);
  }

  function restoreInputState(): void {
    const input = el<HTMLTextAreaElement>('aiInput');
    if (input) {
      input.value = draftText || '';
      autoGrowTextarea(input);
    }
    renderPendingRow();
    updateSendButton();
  }

  function isNearBottom(list: HTMLElement | null, threshold = 72): boolean {
    if (!list) return false;
    return list.scrollHeight - list.scrollTop - list.clientHeight <= threshold;
  }

  function scrollToBottom(): void {
    const list = el('aiMessages');
    if (!list) return;
    if (typeof list.scrollTo === 'function') {
      list.scrollTo({ top: list.scrollHeight, behavior: 'instant' as ScrollBehavior });
    } else {
      list.scrollTop = list.scrollHeight;
    }
  }

  function flushLiveRender(): void {
    if (!live) return;
    const host = el('aiMessages');
    const shouldStick = isNearBottom(host, 72);
    live.parsed = client.parseStreamBuffer(live.rawText, false);
    updateLiveAssistant();
    if (shouldStick) scrollToBottom();
  }

  /** rAF 按帧合并：流式 delta / reasoning delta 只追加字符串，每帧最多解析+渲染一次。 */
  function scheduleLiveFlush(): void {
    if (liveRafPending) return;
    liveRafPending = true;
    let ran = false;
    const run = () => {
      if (ran) return;
      ran = true;
      liveRafPending = false;
      liveRafHandle = null;
      flushLiveRender();
    };
    if (typeof requestAnimationFrame === 'function') {
      const handle = requestAnimationFrame(run);
      liveRafHandle = ran ? null : handle;
    } else {
      run();
    }
  }

  function clearComposer(): void {
    draftText = '';
    pendingImage = null;
    imageSeq += 1;
    const input = el<HTMLTextAreaElement>('aiInput');
    if (input) {
      input.value = '';
      autoGrowTextarea(input);
    }
    renderPendingRow();
  }

  function hideHistoryPanel(): void {
    el('aiHistoryPanel')?.classList.add('hidden');
  }

  function renderHistoryList(): void {
    const list = el('aiHistoryList');
    if (!list) return;
    const notice = el('aiHistoryNotice');
    if (notice) {
      notice.classList.toggle('hidden', !state.degradedNotice);
      notice.textContent = state.degradedNotice
        ? '本机对话库已降级，历史会话已按最新快照合并保留'
        : '';
    }
    const items = [...state.conversations].sort(
      (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0),
    );
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'ai-history-empty';
      empty.textContent = '还没有历史会话';
      list.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    items.forEach((conv) => {
      const active = conv.id === state.activeId;
      const row = document.createElement('div');
      row.className = `ai-history-item${active ? ' is-active' : ''}`;
      row.dataset.convId = conv.id;
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'ai-history-main';
      const title = document.createElement('span');
      title.className = 'ai-history-item-title';
      title.textContent = (conv.title || '').trim() || '新对话';
      const meta = document.createElement('span');
      meta.className = 'ai-history-item-meta';
      meta.textContent = `${conv.messages.length} 条消息 · ${relativeConversationTime(conv.updatedAt)}`;
      main.append(title, meta);
      main.addEventListener('click', () => switchConversation(conv.id));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ai-history-delete';
      del.textContent = '删除';
      del.setAttribute('aria-label', `删除会话 ${(conv.title || '').trim() || '新对话'}`);
      del.addEventListener('click', (event) => {
        (event as { stopPropagation?: () => void }).stopPropagation?.();
        deleteConversation(conv.id);
      });
      row.append(main, del);
      frag.append(row);
    });
    list.replaceChildren(frag);
  }

  function openHistoryPanel(): void {
    const panel = el('aiHistoryPanel');
    if (!panel) return;
    renderHistoryList();
    panel.classList.remove('hidden');
    (
      window as unknown as { DafanIcons?: { mount?: (root?: Element) => void } }
    ).DafanIcons?.mount?.(panel);
  }

  function switchConversation(id: string): void {
    const target = state.conversations.find((c) => c.id === id);
    if (!target) return;
    if (state.activeId !== id) {
      cancelActiveGeneration();
      state.activeId = id;
      clearComposer();
    }
    hideHistoryPanel();
    refreshMessages();
    scrollToBottom();
    // 切会话后持久化 activeId，重启仍停留在用户最后选中的会话
    void persist();
  }

  function deleteConversation(id: string): void {
    const index = state.conversations.findIndex((c) => c.id === id);
    if (index < 0) return;
    const wasActive = state.activeId === id;
    storage.rememberDeletedConversation(id);
    state.conversations.splice(index, 1);
    if (wasActive) {
      cancelActiveGeneration();
      const remaining = [...state.conversations].sort(
        (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0),
      );
      if (remaining.length) {
        state.activeId = remaining[0]!.id;
      } else {
        const fresh: AiChatConversation = {
          id: makeAiId('chat'),
          title: '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [],
        };
        state.conversations.push(fresh);
        state.activeId = fresh.id;
      }
      clearComposer();
      refreshMessages();
      scrollToBottom();
    }
    renderHistoryList();
    void persist();
  }

  function buildWelcomeNode(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'ai-welcome';
    const mascotWrap = document.createElement('div');
    mascotWrap.className = 'ai-welcome-mascot';
    mascotWrap.append(createMascotNode());
    const title = document.createElement('div');
    title.className = 'ai-welcome-title';
    title.textContent = '嗨，我是厨房小搭';
    const row = document.createElement('div');
    row.className = 'ai-suggest-row';
    AI_SUGGESTIONS.forEach((s) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-suggest-btn';
      btn.textContent = s.label;
      btn.addEventListener('click', () => triggerSend(s.prompt, null));
      row.append(btn);
    });
    box.append(mascotWrap, title, row);
    return box;
  }

  function buildSkeletonNode(): HTMLElement {
    const card = document.createElement('div');
    card.className = 'ai-card ai-card-skeleton';
    card.setAttribute('aria-label', '卡片生成中');
    const head = document.createElement('div');
    head.className = 'ai-skel-head';
    const dot = document.createElement('span');
    dot.className = 'ai-skel-dot';
    const title = document.createElement('span');
    title.className = 'ai-skel-title';
    title.textContent = '小搭正在整理成卡片…';
    head.append(dot, title);
    card.append(head);
    for (const cls of ['w80', 'w60', 'w90']) {
      const line = document.createElement('div');
      line.className = `ai-skel-line ${cls}`;
      card.append(line);
    }
    return card;
  }

  function toolNamesText(ids: readonly string[]): string {
    const tools = client.getKitchenContext().tools;
    return ids
      .map((id) => tools.find((t) => t.id === id)?.name || id)
      .filter(Boolean)
      .join('、');
  }

  function findMountedCardNode(cardId: string): HTMLElement | null {
    if (!cardId) return null;
    const host = el('aiMessages');
    if (!host) return null;
    const nodes = host.querySelectorAll<HTMLElement>('.ai-card[data-card-id]');
    for (const node of Array.from(nodes)) {
      if (node.dataset.cardId === cardId) return node;
    }
    return null;
  }

  /** 请求落定后回写卡片 UI：来源会话已删不回写；非当前会话等切回重建；原 cardEl 脱离则按 card.id 替换或刷新当前会话。 */
  function refreshCommittedCardNode(
    conv: AiChatConversation,
    card: AiActionCard,
    cardEl: HTMLElement,
    nextNode: () => HTMLElement,
  ): void {
    if (!state.conversations.includes(conv)) return;
    if (state.activeId !== conv.id) return;
    if (cardEl.isConnected) {
      cardEl.replaceWith(nextNode());
      return;
    }
    const mounted = findMountedCardNode(card.id);
    if (mounted) {
      mounted.replaceWith(nextNode());
      return;
    }
    refreshMessages();
  }

  async function handleCommitCard(
    conv: AiChatConversation,
    card: AiActionCard,
    btn: HTMLButtonElement,
    cardEl: HTMLElement,
  ): Promise<void> {
    if (card.committed || committingCardIds.has(card.id) || generating) return;
    committingCardIds.add(card.id);
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const res = await commitActionCardToLocalApi(card);
      // 来源会话已被删除：仅释放提交锁，不回写任何 UI/持久化
      if (!state.conversations.includes(conv)) return;
      card.committed = true;
      card.committedSummary = res.summary;
      if (res.selection && (card.kind === 'FRIDGE_BATCH' || card.kind === 'SHOPPING_BATCH')) {
        card.committedSelection = res.selection.slice();
        card.selected = res.selection.slice();
        if (res.committedIndices) card.committedIndices = res.committedIndices.slice();
      }
      if (res.selectedNames) card.committedItemNames = res.selectedNames.slice();
      conv.updatedAt = Date.now();
      storage.rememberCommittedCard(card, state.conversations);
      void persist();
      committingCardIds.delete(card.id);
      refreshCommittedCardNode(conv, card, cardEl, () => buildCardNode(conv, card, false));
      showToast(res.toastMessage, 'success');
    } catch (err) {
      // 来源会话已被删除：仅释放提交锁，不回写任何 UI
      if (!state.conversations.includes(conv)) return;
      const partialIndices = (err as { committedIndices?: unknown } | null)?.committedIndices;
      if (
        Array.isArray(partialIndices) &&
        (card.kind === 'FRIDGE_BATCH' || card.kind === 'SHOPPING_BATCH')
      ) {
        card.committedIndices = partialIndices
          .filter((i): i is number => typeof i === 'number' && Number.isInteger(i))
          .slice();
        conv.updatedAt = Date.now();
        void persist();
        committingCardIds.delete(card.id);
        refreshCommittedCardNode(conv, card, cardEl, () => buildCardNode(conv, card, false));
        showToast(err instanceof Error ? err.message : '部分存入失败，请重试', 'error');
        return;
      }
      committingCardIds.delete(card.id);
      // 失败落定后重建/还原卡片（若期间切会话导致原按钮脱离文档，按 card.id 替换或刷新当前会话）
      refreshCommittedCardNode(conv, card, cardEl, () => buildCardNode(conv, card, false));
      showToast(err instanceof Error ? err.message : '存入失败，请重试', 'error');
    } finally {
      committingCardIds.delete(card.id);
    }
  }

  function buildCardNode(
    conv: AiChatConversation | null,
    card: AiActionCard,
    preview: boolean,
  ): HTMLElement {
    const committed = Boolean(card.committed);
    const box = document.createElement('div');
    const kindCls =
      card.kind === 'RECIPE'
        ? 'ai-card-recipe'
        : card.kind === 'STORE'
          ? 'ai-card-store'
          : 'ai-card-batch';
    box.className = `ai-card ${kindCls}${committed ? ' is-committed' : ''}`;
    box.dataset.cardId = card.id || '';

    const head = document.createElement('div');
    head.className = 'ai-card-head';
    const kindSpan = document.createElement('span');
    kindSpan.className = 'ai-card-kind';
    kindSpan.textContent =
      card.kind === 'RECIPE'
        ? '私房菜谱'
        : card.kind === 'STORE'
          ? card.storeType === 'TAKEOUT'
            ? '外卖好店'
            : '堂食餐厅'
          : card.kind === 'FRIDGE_BATCH'
            ? '冰箱食材批量'
            : '待买备料批量';
    head.append(kindSpan);
    if (committed) {
      const done = document.createElement('span');
      done.className = 'ai-card-done';
      done.textContent = '✓ 已存入';
      head.append(done);
    }
    box.append(head);

    const title = document.createElement('div');
    title.className = 'ai-card-title';
    title.textContent = 'name' in card ? card.name : card.title;
    box.append(title);

    const addLine = (text: string, cls = 'ai-card-line') => {
      const div = document.createElement('div');
      div.className = cls;
      div.textContent = text;
      box.append(div);
    };

    if (card.kind === 'RECIPE') {
      addLine(
        `${card.minutes} 分钟 · ${card.ingredients.length} 样配料 · ${card.steps.length} 步`,
        'ai-card-meta',
      );
      addLine(
        `配料：${card.ingredients.map((i) => `${i.name} ${formatAmount(i)}`).join(' · ') || '待补充'}`,
      );
      addLine(
        `步骤：${card.steps
          .map(
            (s, idx) =>
              `${idx + 1}. ${s.text}${s.timerMinutes !== null ? `（${s.timerMinutes}分钟）` : ''}`,
          )
          .join(' ')}`,
      );
      if (card.toolIds.length) addLine(`厨具：${toolNamesText(card.toolIds)}`);
    } else if (card.kind === 'STORE') {
      const isTakeout = card.storeType === 'TAKEOUT';
      addLine(
        `人均 ¥${card.avgPrice}${isTakeout && card.meta ? ` · ${card.meta}` : ''}`,
        'ai-card-meta',
      );
      if (!isTakeout && card.address) addLine(`地址：${card.address}`);
      addLine(
        `招牌菜：${
          card.dishes.length
            ? card.dishes
                .map((d) => `${d.name}${d.price !== null ? ` ¥${d.price}` : ''}`)
                .join(' / ')
            : '待补充'
        }`,
      );
      if (card.notes) addLine(`备注：${card.notes}`);
    } else {
      const listEl = document.createElement('div');
      listEl.className = 'ai-batch-list';
      const selection =
        committed && Array.isArray(card.committedSelection)
          ? card.committedSelection
          : Array.isArray(card.selected) && card.selected.length === card.items.length
            ? card.selected
            : card.items.map(() => true);
      card.selected = selection.slice();
      const committedSet = new Set<number>(
        Array.isArray(card.committedIndices) ? card.committedIndices : [],
      );
      let commitBtnRef: HTMLButtonElement | null = null;
      const baseBtnLabel = card.kind === 'FRIDGE_BATCH' ? '一键存入冰箱' : '一键加入备料';
      const resumeBtnLabel = card.kind === 'FRIDGE_BATCH' ? '继续存入剩余' : '继续加入剩余';
      const countPendingSelected = () =>
        (card.selected ?? selection).filter((sel, idx) => Boolean(sel) && !committedSet.has(idx))
          .length;

      const isCommitting = committingCardIds.has(card.id);
      card.items.forEach((it, idx) => {
        const itemDone = committedSet.has(idx);
        // 保存中同样锁定勾选，避免请求在途时用户改动造成提交内容与界面不一致
        const disabled = committed || preview || itemDone || isCommitting;
        const row = document.createElement('label');
        row.className = `ai-batch-row${disabled ? ' is-locked' : ''}`;
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = itemDone ? true : Boolean(card.selected?.[idx]);
        chk.disabled = disabled;
        chk.addEventListener('change', () => {
          if (!card.selected) card.selected = card.items.map(() => true);
          card.selected[idx] = chk.checked;
          if (commitBtnRef) {
            const count = countPendingSelected();
            commitBtnRef.textContent = `${committedSet.size > 0 ? resumeBtnLabel : baseBtnLabel} (${count})`;
          }
          if (conv) {
            conv.updatedAt = Date.now();
            void persist();
          }
        });
        const nameSpan = document.createElement('span');
        nameSpan.className = 'ai-batch-name';
        nameSpan.textContent = it.name;
        const qtySpan = document.createElement('span');
        qtySpan.className = 'ai-batch-qty';
        qtySpan.textContent = itemDone ? '✓ 已存' : formatAmount(it);
        row.append(chk, nameSpan, qtySpan);
        listEl.append(row);
      });
      box.append(listEl);

      if (committed && card.committedSummary) {
        addLine(`已存摘要：${card.committedSummary}`, 'ai-card-committed-note');
      }

      if (!preview) {
        const actions = document.createElement('div');
        actions.className = 'ai-card-actions';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lip-btn-primary ai-card-btn';
        commitBtnRef = btn;
        const selectedCount = (
          committed ? (card.committedSelection ?? selection) : selection
        ).filter(Boolean).length;
        if (committed) {
          btn.disabled = true;
          btn.textContent = `✓ 已存入 (${selectedCount})`;
        } else if (committingCardIds.has(card.id)) {
          // 慢保存期间重建 DOM（切会话再切回）：保持禁用，防止重复提交
          btn.disabled = true;
          btn.textContent = '保存中…';
        } else {
          const pendingCount = countPendingSelected();
          btn.textContent = `${committedSet.size > 0 ? resumeBtnLabel : baseBtnLabel} (${pendingCount})`;
          btn.addEventListener('click', () => {
            if (conv) void handleCommitCard(conv, card, btn, box);
          });
        }
        actions.append(btn);
        box.append(actions);
      }
      return box;
    }

    if (!preview) {
      const actions = document.createElement('div');
      actions.className = 'ai-card-actions';
      if (committed) {
        const doneBtn = document.createElement('button');
        doneBtn.type = 'button';
        doneBtn.className = 'lip-btn-primary ai-card-btn';
        doneBtn.disabled = true;
        doneBtn.textContent = '✓ 已存入';
        actions.append(doneBtn);
      } else {
        const commitBtn = document.createElement('button');
        commitBtn.type = 'button';
        commitBtn.className = 'lip-btn-primary ai-card-btn';
        if (committingCardIds.has(card.id)) {
          // 慢保存期间重建 DOM（切会话再切回）：保持禁用，防止重复提交
          commitBtn.disabled = true;
          commitBtn.textContent = '保存中…';
        } else {
          commitBtn.textContent = card.kind === 'RECIPE' ? '存入菜谱' : '存入好店';
        }
        commitBtn.addEventListener('click', () => {
          if (conv) void handleCommitCard(conv, card, commitBtn, box);
        });
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'lip-btn-secondary ai-card-btn';
        editBtn.textContent = '✎ 进表单细调';
        editBtn.addEventListener('click', () => {
          if (!generating) openActionCardInForm(card);
        });
        actions.append(commitBtn, editBtn);
      }
      box.append(actions);
    }

    return box;
  }

  function buildMessageRow(conv: AiChatConversation, msg: AiChatMessage): HTMLElement {
    const row = document.createElement('div');
    row.className = `ai-msg-row ${msg.role}`;

    if (msg.role === 'user') {
      const bubble = document.createElement('div');
      bubble.className = 'ai-msg-bubble user';
      if (msg.text) {
        const textEl = document.createElement('div');
        textEl.className = 'ai-msg-text';
        textEl.textContent = msg.text;
        bubble.append(textEl);
      }
      const thumb = sanitizeChatThumb(msg.imageThumb);
      if (thumb) {
        const img = document.createElement('img');
        img.className = 'ai-msg-thumb';
        img.src = thumb;
        img.alt = '已上传图片';
        bubble.append(img);
      } else if (msg.hasImage) {
        const ph = document.createElement('span');
        ph.className = 'ai-img-placeholder';
        ph.textContent = '[图片]';
        bubble.append(ph);
      }
      row.append(bubble);
      return row;
    }

    const avatar = document.createElement('span');
    avatar.className = 'ai-msg-avatar';
    avatar.append(createMascotNode());
    const bubble = document.createElement('div');
    bubble.className = 'ai-msg-bubble assistant';
    if (msg.text) {
      const textEl = document.createElement('div');
      textEl.className = 'ai-msg-text ai-markdown';
      renderMarkdownInto(textEl, msg.text);
      bubble.append(textEl);
    }
    if (msg.stopped) {
      const stopped = document.createElement('div');
      stopped.className = 'ai-stopped-tag';
      stopped.textContent = '已停止';
      bubble.append(stopped);
    }
    if (msg.cards?.length) {
      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'ai-cards';
      msg.cards.forEach((c) => cardsWrap.append(buildCardNode(conv, c, false)));
      bubble.append(cardsWrap);
    }
    row.append(avatar, bubble);
    return row;
  }

  function createLiveDom(liveGen: LiveGeneration): LiveDom {
    const row = document.createElement('div');
    row.className = 'ai-msg-row assistant';
    row.dataset.aiLive = '1';
    const avatar = document.createElement('span');
    avatar.className = 'ai-msg-avatar';
    avatar.append(createMascotNode());
    const bubble = document.createElement('div');
    bubble.className = 'ai-msg-bubble assistant';

    // 思考过程折叠区：仅本次请求有推理内容时显示；推理文本绝不进入正文/动作卡/历史
    const reasoningWrap = document.createElement('div');
    reasoningWrap.className = 'ai-reasoning hidden';
    const reasoningToggle = document.createElement('button');
    reasoningToggle.type = 'button';
    reasoningToggle.className = 'ai-reasoning-toggle';
    reasoningToggle.setAttribute('aria-expanded', 'false');
    reasoningToggle.textContent = '思考中…';
    const reasoningBody = document.createElement('div');
    reasoningBody.className = 'ai-reasoning-body hidden';
    reasoningToggle.addEventListener('click', () => {
      const open = reasoningWrap.classList.toggle('is-open');
      reasoningToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      reasoningBody.classList.toggle('hidden', !open);
      if (open) reasoningToggle.textContent = '思考过程';
      else reasoningToggle.textContent = live?.reasoning ? '思考中…' : '思考过程';
    });
    reasoningWrap.append(reasoningToggle, reasoningBody);

    const textEl = document.createElement('div');
    textEl.className = 'ai-msg-text ai-markdown hidden';

    const cardsWrap = document.createElement('div');
    cardsWrap.className = 'ai-cards hidden';

    const skeletonSlot = document.createElement('div');
    skeletonSlot.className = 'ai-live-skeleton-slot';

    const dots = document.createElement('div');
    dots.className = 'ai-typing-dots';
    dots.setAttribute('aria-hidden', 'true');
    dots.append(
      document.createElement('span'),
      document.createElement('span'),
      document.createElement('span'),
    );

    bubble.append(reasoningWrap, textEl, cardsWrap, skeletonSlot, dots);
    row.append(avatar, bubble);
    const dom: LiveDom = {
      row,
      avatar,
      bubble,
      reasoningWrap,
      reasoningToggle,
      reasoningBody,
      textEl,
      cardsWrap,
      skeletonSlot,
      dots,
      lastCardsSig: '\u0000',
      lastPending: false,
      lastText: '\u0000',
    };
    liveGen.dom = dom;
    return dom;
  }

  function syncLiveDom(dom: LiveDom, liveGen: LiveGeneration): void {
    const reasoningText = liveGen.reasoning;
    if (reasoningText.trim()) {
      dom.reasoningWrap.classList.remove('hidden');
      if (dom.reasoningBody.textContent !== reasoningText) {
        dom.reasoningBody.textContent = reasoningText;
      }
      if (!dom.reasoningWrap.classList.contains('is-open')) {
        dom.reasoningToggle.textContent = '思考中…';
      }
    } else {
      dom.reasoningWrap.classList.add('hidden');
    }
    if (dom.lastText !== liveGen.parsed.text) {
      dom.lastText = liveGen.parsed.text;
      renderMarkdownInto(dom.textEl, liveGen.parsed.text);
      dom.textEl.classList.toggle('hidden', !liveGen.parsed.text);
    }
    const cardsSig = JSON.stringify(liveGen.parsed.cards);
    if (dom.lastCardsSig !== cardsSig) {
      dom.lastCardsSig = cardsSig;
      dom.cardsWrap.replaceChildren();
      if (liveGen.parsed.cards.length) {
        liveGen.parsed.cards.forEach((c) => dom.cardsWrap.append(buildCardNode(null, c, true)));
        dom.cardsWrap.classList.remove('hidden');
      } else {
        dom.cardsWrap.classList.add('hidden');
      }
    }
    const pending = Boolean(liveGen.parsed.pendingCard);
    if (dom.lastPending !== pending) {
      dom.lastPending = pending;
      dom.skeletonSlot.replaceChildren();
      if (pending) dom.skeletonSlot.append(buildSkeletonNode());
    }
  }

  function buildLiveRow(liveGen: LiveGeneration): HTMLElement {
    const dom = createLiveDom(liveGen);
    syncLiveDom(dom, liveGen);
    return dom.row;
  }

  function refreshMessages(): void {
    const host = el('aiMessages');
    if (!host) return;
    const conv = currentConv();
    const msgs = conv ? conv.messages : [];
    if (!msgs.length && !live) {
      host.replaceChildren(buildWelcomeNode());
      return;
    }
    const frag = document.createDocumentFragment();
    if (conv) {
      for (const m of msgs) frag.append(buildMessageRow(conv, m));
    }
    if (live) frag.append(buildLiveRow(live));
    host.replaceChildren(frag);
  }

  function updateLiveAssistant(): void {
    const host = el('aiMessages');
    if (!host || !live) return;
    const existing = host.querySelector('[data-ai-live="1"]') as HTMLElement | null;
    if (existing && live.dom && existing === live.dom.row) {
      // 原地复用同一个 live 行 DOM：固定保留小熊头像 <img> 节点，绝不每 delta 整棵重建
      syncLiveDom(live.dom, live);
      return;
    }
    refreshMessages();
  }

  function stopGeneration(): void {
    if (!generating) return;
    cancelLiveFrame();
    try {
      abortController?.abort();
    } catch {
      // ignore
    }
  }

  async function sendMessage(textInput?: string, imageInput?: PendingImage | null): Promise<void> {
    if (generating) return;
    await loadStorage();
    if (generating) return;
    const text = String(textInput === undefined ? draftText : textInput).trim();
    let img: PendingImage | null = imageInput !== undefined ? imageInput : pendingImage;
    if (!text && !img) {
      showToast('先输入内容或上传图片', 'warning');
      return;
    }
    // 发送前统一拦截（欢迎胶囊/直接发文/发图同一条链路）：
    // 未配置 API Key/模型时不清空输入与待发图片、不写历史、不进入生成态。
    if (!client.isConfigured(client.getConfig())) {
      showConfigGuide();
      return;
    }

    const conv = ensureConversation();
    const userMsg: AiChatMessage = {
      id: makeAiId('msg'),
      role: 'user',
      text,
      ts: Date.now(),
      hasImage: Boolean(img),
    };
    if (img?.thumbDataUrl) {
      const thumb = sanitizeChatThumb(img.thumbDataUrl);
      if (thumb) userMsg.imageThumb = thumb;
    }
    conv.messages.push(userMsg);
    conv.updatedAt = Date.now();
    if (!conv.title) conv.title = text.slice(0, 18) || (img ? '[图片]' : '新对话');

    let currentImageDataUrl: string | null = img?.dataUrl ?? null;
    pendingImage = null;
    draftText = '';
    const inputEl = el<HTMLTextAreaElement>('aiInput');
    if (inputEl) {
      inputEl.value = '';
      autoGrowTextarea(inputEl);
    }
    renderPendingRow();

    const mySeq = ++reqSeq;
    generating = true;
    abortController = new AbortController();
    live = {
      messageId: makeAiId('msg'),
      rawText: '',
      reasoning: '',
      parsed: { text: '', cards: [], pendingCard: false },
      startedAt: Date.now(),
      dom: null,
    };
    updateSendButton();
    refreshMessages();
    scrollToBottom();
    void persist();

    const history = conv.messages.slice(0, -1).map((m) => ({
      role: m.role,
      text: m.text,
      hasImage: m.hasImage,
      imageThumb: m.imageThumb,
    }));
    const context = client.getKitchenContext();
    let result: { aborted: boolean; text: string } | null = null;
    let errMsg = '';
    try {
      result = await client.streamChat({
        history,
        currentText: text,
        currentImageDataUrl,
        context,
        signal: abortController.signal,
        onDelta: (delta) => {
          if (mySeq !== reqSeq || !live) return;
          // 只追加原始字符串并预约一帧；解析 + DOM 渲染在 rAF 内每帧最多一次
          live.rawText += delta;
          scheduleLiveFlush();
        },
        onReasoningDelta: (delta) => {
          if (mySeq !== reqSeq || !live) return;
          // 推理流彻底分流：仅展示在折叠区，绝不进入正文动作卡解析或历史消息
          live.reasoning += delta;
          scheduleLiveFlush();
        },
      });
    } catch (err) {
      if (mySeq !== reqSeq) return;
      const partial = (err as { partialText?: string } | null)?.partialText;
      if (live && typeof partial === 'string' && partial.length > 0) {
        live.rawText = mergePartialText(live.rawText, partial);
      }
      errMsg = client.formatApiError(err);
    } finally {
      // 请求结束立即释放 1280px 原图 Base64 引用
      currentImageDataUrl = null;
      img = null;
    }

    if (mySeq !== reqSeq || !live) return;
    cancelLiveFrame();
    if (result?.text) live.rawText = mergePartialText(live.rawText, result.text);

    const wasAborted = Boolean(result?.aborted);
    const finalParsed = client.parseStreamBuffer(live.rawText, true);
    let finalText = finalParsed.text;
    const cards = finalParsed.cards.map((c) => {
      if (c.kind === 'FRIDGE_BATCH' || c.kind === 'SHOPPING_BATCH') {
        if (!Array.isArray(c.selected) || c.selected.length !== c.items.length) {
          c.selected = c.items.map(() => true);
        }
      }
      return c;
    });
    if (errMsg && !wasAborted) {
      const note = `请求出错：${errMsg}`;
      finalText = finalText ? `${finalText}\n\n${note}` : note;
      showToast(`小搭接口出错：${errMsg}`, 'error');
    }
    const assistantMsg: AiChatMessage = {
      id: live.messageId,
      role: 'assistant',
      text: finalText,
      ts: Date.now(),
      stopped: wasAborted,
      ...(cards.length ? { cards } : {}),
    };
    conv.messages.push(assistantMsg);
    conv.updatedAt = Date.now();
    live = null;
    generating = false;
    abortController = null;
    const shouldStickOnFinish = isNearBottom(el('aiMessages'), 72);
    updateSendButton();
    refreshMessages();
    if (shouldStickOnFinish) scrollToBottom();
    void persist();
  }

  function triggerSend(textInput?: string, imageInput?: PendingImage | null): void {
    void sendMessage(textInput, imageInput).catch((err: unknown) => {
      generating = false;
      abortController = null;
      live = null;
      cancelLiveFrame();
      updateSendButton();
      if (!(err instanceof Error && err.name === 'AbortError')) {
        showToast(`发送失败：${err instanceof Error ? err.message : '未知错误'}`, 'error');
      }
    });
  }

  function sendCurrent(): void {
    if (generating) return;
    const input = el<HTMLTextAreaElement>('aiInput');
    const text = input ? input.value : draftText;
    if (!text.trim() && !pendingImage) {
      showToast('先输入内容或上传图片', 'warning');
      return;
    }
    triggerSend(text, pendingImage);
  }

  function newChat(): void {
    if (!state.loaded) {
      void loadStorage().then(() => {
        if (state.loaded) newChat();
      });
      return;
    }
    cancelActiveGeneration();
    hideHistoryPanel();
    // 复用任意已有空会话（不只在当前会话为空时），避免「A → 空 B → 切回 A → 再建空 C」交替堆积
    const emptyConv = state.conversations.find((c) => c.messages.length === 0) ?? null;
    if (emptyConv) {
      state.activeId = emptyConv.id;
      emptyConv.updatedAt = Date.now();
      clearComposer();
      updateSendButton();
      refreshMessages();
      scrollToBottom();
      void persist();
      return;
    }
    const conv: AiChatConversation = {
      id: makeAiId('chat'),
      title: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    state.conversations.push(conv);
    state.activeId = conv.id;
    clearComposer();
    updateSendButton();
    refreshMessages();
    void persist();
  }

  function clearAll(): void {
    cancelActiveGeneration();
    imageSeq += 1;
    configModal.abortRequests();
    state.conversations = [];
    state.activeId = null;
    state.loaded = true;
    state.loading = null;
    state.degradedNotice = false;
    clearComposer();
    hideHistoryPanel();
    void storage.clearAll();
    updateSendButton();
    refreshMessages();
    refreshKeyIndicators();
  }

  function onLeave(): void {
    if (generating) stopGeneration();
    cancelLiveFrame();
    pendingImage = null;
    imageSeq += 1;
    renderPendingRow();
    hideHistoryPanel();
    configModal.abortRequests();
  }

  function wire(): void {
    if (wired) return;
    const root = el('aiChatRoot');
    if (!root) return;
    wired = true;

    el('aiKeyBtn')?.addEventListener('click', () => configModal.open());
    el('aiHistoryBtn')?.addEventListener('click', () => openHistoryPanel());
    el('aiHistoryCloseBtn')?.addEventListener('click', () => hideHistoryPanel());
    el('aiHistoryBackdrop')?.addEventListener('click', () => hideHistoryPanel());
    el('aiConfigGuideBtn')?.addEventListener('click', () => configModal.open());
    el('aiNewChatBtn')?.addEventListener('click', () => newChat());
    el('aiSendBtn')?.addEventListener('click', () => {
      if (generating) stopGeneration();
      else sendCurrent();
    });
    const imgInput = el<HTMLInputElement>('aiImageInput');
    el('aiCameraBtn')?.addEventListener('click', () => {
      if (!imgInput) return;
      imgInput.value = '';
      imgInput.click();
    });
    imgInput?.addEventListener('change', () => {
      const file = imgInput.files?.[0];
      imgInput.value = '';
      if (!file) return;
      const seq = ++imageSeq;
      void compressChatImageFile(file)
        .then((res) => {
          if (seq !== imageSeq) return;
          pendingImage = {
            dataUrl: res.dataUrl,
            thumbDataUrl: res.thumbDataUrl,
            name: file.name || 'image',
          };
          renderPendingRow();
          updateSendButton();
        })
        .catch((err: unknown) => {
          if (seq !== imageSeq) return;
          showToast(err instanceof Error ? err.message : '图片处理失败', 'error');
        });
    });

    const input = el<HTMLTextAreaElement>('aiInput');
    input?.addEventListener('input', () => {
      draftText = input.value;
      autoGrowTextarea(input);
    });
    input?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (e.isComposing || (e as unknown as { keyCode?: number }).keyCode === 229) return;
      const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
      if (coarse) return;
      if (!e.shiftKey) {
        e.preventDefault();
        sendCurrent();
      }
    });

    // 设置页次级密钥入口由 index.html 内联 onclick 统一派发，避免重复绑定导致弹窗双压栈
  }

  function onEnter(): void {
    wire();
    const page = el('page-ai');
    if (page) {
      (
        window as unknown as { DafanIcons?: { mount?: (root?: Element) => void } }
      ).DafanIcons?.mount?.(page);
    }
    refreshKeyIndicators();
    restoreInputState();
    if (!state.loaded) {
      void loadStorage();
    } else {
      refreshMessages();
      requestAnimationFrame(() => scrollToBottom());
    }
  }

  return {
    DB_NAME: AI_CHAT_DB_NAME,
    SUGGESTIONS: AI_SUGGESTIONS,
    wire,
    onEnter,
    onLeave,
    newChat,
    clearAll,
    sendMessage,
    stopGeneration,
    refreshKeyIndicators,
    openConfigModal: () => configModal.open(),
    setupConfigModal: () => configModal.setup(),
    onConfigModalClose: () => configModal.onClose(),
    whenReady: () => loadStorage(),
    _getState: () => ({
      loaded: state.loaded,
      activeId: state.activeId,
      conversations: state.conversations,
      generating,
      hasPendingImage: Boolean(pendingImage),
    }),
  };
}

export type AiChatViewController = ReturnType<typeof createAiChatViewController>;
