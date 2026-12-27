import { makeAiId } from './ai-cards.js';
import type { KitchenAiClient } from './ai-client.js';
import { AI_CHAT_DB_NAME, createAiChatStorage, sanitizeChatThumb } from './ai-chat-storage.js';
import { createAiConfigModalController } from './ai-config-modal.js';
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

interface LiveGeneration {
  messageId: string;
  rawText: string;
  parsed: ParsedStreamBuffer;
  startedAt: number;
}

interface PendingImage {
  dataUrl: string;
  thumbDataUrl: string;
  name: string;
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
  } = {
    conversations: [],
    activeId: null,
    loaded: false,
    loading: null,
  };

  let live: LiveGeneration | null = null;
  let generating = false;
  let abortController: AbortController | null = null;
  let reqSeq = 0;
  let draftText = '';
  let pendingImage: PendingImage | null = null;
  let imageSeq = 0;
  let wired = false;

  const configModal = createAiConfigModalController({
    client,
    onConfigChanged: () => refreshKeyIndicators(),
    toast: showToast,
  });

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
      live = null;
      generating = false;
      abortController?.abort();
      abortController = null;
      updateSendButton();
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
        state.loaded = true;
        state.loading = null;
        onReady();
      })
      .catch(() => {
        state.loaded = true;
        state.loading = null;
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

  async function handleCommitCard(
    conv: AiChatConversation,
    card: AiActionCard,
    btn: HTMLButtonElement,
    cardEl: HTMLElement,
  ): Promise<void> {
    if (card.committed || generating) return;
    btn.disabled = true;
    const prevLabel = btn.textContent || '';
    btn.textContent = '存入中…';
    try {
      const res = await commitActionCardToLocalApi(card);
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
      const nextNode = buildCardNode(conv, card, false);
      cardEl.replaceWith(nextNode);
      showToast(res.toastMessage, 'success');
    } catch (err) {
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
        const nextNode = buildCardNode(conv, card, false);
        cardEl.replaceWith(nextNode);
        showToast(err instanceof Error ? err.message : '部分存入失败，请重试', 'error');
        return;
      }
      btn.disabled = false;
      btn.textContent = prevLabel;
      showToast(err instanceof Error ? err.message : '存入失败，请重试', 'error');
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

      card.items.forEach((it, idx) => {
        const itemDone = committedSet.has(idx);
        const disabled = committed || preview || itemDone;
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
        commitBtn.textContent = card.kind === 'RECIPE' ? '存入菜谱' : '存入好店';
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
      textEl.className = 'ai-msg-text';
      textEl.textContent = msg.text;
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

  function buildLiveRow(parsed: ParsedStreamBuffer): HTMLElement {
    const row = document.createElement('div');
    row.className = 'ai-msg-row assistant';
    row.dataset.aiLive = '1';
    const avatar = document.createElement('span');
    avatar.className = 'ai-msg-avatar';
    avatar.append(createMascotNode());
    const bubble = document.createElement('div');
    bubble.className = 'ai-msg-bubble assistant';
    if (parsed.text) {
      const textEl = document.createElement('div');
      textEl.className = 'ai-msg-text';
      textEl.textContent = parsed.text;
      bubble.append(textEl);
    }
    if (parsed.cards.length) {
      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'ai-cards';
      parsed.cards.forEach((c) => cardsWrap.append(buildCardNode(null, c, true)));
      bubble.append(cardsWrap);
    }
    if (parsed.pendingCard) bubble.append(buildSkeletonNode());
    const dots = document.createElement('div');
    dots.className = 'ai-typing-dots';
    dots.setAttribute('aria-hidden', 'true');
    dots.append(
      document.createElement('span'),
      document.createElement('span'),
      document.createElement('span'),
    );
    bubble.append(dots);
    row.append(avatar, bubble);
    return row;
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
    if (live) frag.append(buildLiveRow(live.parsed));
    host.replaceChildren(frag);
  }

  function updateLiveAssistant(): void {
    const host = el('aiMessages');
    if (!host || !live) return;
    const existing = host.querySelector('[data-ai-live="1"]');
    const next = buildLiveRow(live.parsed);
    if (existing) existing.replaceWith(next);
    else refreshMessages();
  }

  function stopGeneration(): void {
    if (!generating) return;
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
      parsed: { text: '', cards: [], pendingCard: false },
      startedAt: Date.now(),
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
          const shouldStick = isNearBottom(el('aiMessages'), 72);
          live.rawText += delta;
          live.parsed = client.parseStreamBuffer(live.rawText, false);
          updateLiveAssistant();
          if (shouldStick) scrollToBottom();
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
    reqSeq += 1;
    try {
      abortController?.abort();
    } catch {
      // ignore
    }
    generating = false;
    abortController = null;
    live = null;
    const conv: AiChatConversation = {
      id: makeAiId('chat'),
      title: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    state.conversations.push(conv);
    state.activeId = conv.id;
    draftText = '';
    pendingImage = null;
    imageSeq += 1;
    const input = el<HTMLTextAreaElement>('aiInput');
    if (input) {
      input.value = '';
      autoGrowTextarea(input);
    }
    updateSendButton();
    renderPendingRow();
    refreshMessages();
    void persist();
  }

  function clearAll(): void {
    reqSeq += 1;
    imageSeq += 1;
    try {
      abortController?.abort();
    } catch {
      // ignore
    }
    configModal.abortRequests();
    generating = false;
    abortController = null;
    live = null;
    state.conversations = [];
    state.activeId = null;
    state.loaded = true;
    state.loading = null;
    draftText = '';
    pendingImage = null;
    void storage.clearAll();
    updateSendButton();
    renderPendingRow();
    refreshMessages();
    refreshKeyIndicators();
  }

  function onLeave(): void {
    if (generating) stopGeneration();
    pendingImage = null;
    imageSeq += 1;
    renderPendingRow();
    configModal.abortRequests();
  }

  function wire(): void {
    if (wired) return;
    const root = el('aiChatRoot');
    if (!root) return;
    wired = true;

    el('aiKeyBtn')?.addEventListener('click', () => configModal.open());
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
