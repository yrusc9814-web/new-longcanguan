import { AiStreamHttpError, type AiStreamClientBridge } from '../native/ai-stream.js';
import {
  cleanText,
  normalizeCard,
  parseStreamBuffer,
  safeParseJsonLoose,
  type CardNormalizeContext,
} from './ai-cards.js';
import { localParseForForm } from './ai-text-parser.js';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  chatCompletionsUrl,
  clearConfig,
  extractModelCandidates,
  filterChatModels,
  getConfig,
  hasApiKey,
  isConfigured,
  isValidBaseUrl,
  modelsListUrl,
  normalizeBaseUrl,
  saveConfig,
  sanitizeConfig,
} from './ai-url-config.js';
import type {
  AiActionCard,
  AiChatMessage,
  AiConfig,
  FetchModelsResult,
  KitchenContext,
  TestConnectionResult,
} from './types.js';

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

const CLEARTEXT_ERROR_HINT =
  'Android 端默认拦截 http:// 明文接口，请改用 https:// 地址，或为局域网服务配置 HTTPS 反向代理';

function isCleartextError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return /cleartext/i.test(text);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  const name = err && typeof err === 'object' ? (err as { name?: string }).name : '';
  return name === 'AbortError' || Boolean(signal?.aborted);
}

function extractErrorDetail(text: string): string {
  const raw = String(text || '').trim();
  if (!raw) return '';
  try {
    const obj = JSON.parse(raw) as { error?: string | { message?: string }; message?: string };
    if (obj && obj.error) {
      if (typeof obj.error === 'string') return obj.error;
      if (typeof obj.error.message === 'string') return obj.error.message;
    }
    if (obj && typeof obj.message === 'string') return obj.message;
  } catch {
    // ignore JSON error
  }
  return raw.slice(0, 180);
}

function contentFromJson(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as Record<string, unknown>;
  if (rec.error) return '';
  const choices = Array.isArray(rec.choices) ? rec.choices : [];
  const c0 = choices[0] as Record<string, unknown> | undefined;
  if (!c0) return '';
  const delta = c0.delta as Record<string, unknown> | undefined;
  if (delta && typeof delta.content === 'string') return delta.content;
  const message = c0.message as Record<string, unknown> | undefined;
  if (message && typeof message.content === 'string') return message.content;
  if (typeof c0.text === 'string') return c0.text;
  return '';
}

/**
 * 独立提取推理流（reasoning_content / reasoning）：与正文 content 物理分流，
 * 绝不送入 parseStreamBuffer 动作卡解析器，也不写入历史消息或后续模型上下文。
 */
function reasoningFromJson(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as Record<string, unknown>;
  if (rec.error) return '';
  const choices = Array.isArray(rec.choices) ? rec.choices : [];
  const c0 = choices[0] as Record<string, unknown> | undefined;
  if (!c0) return '';
  const delta = c0.delta as Record<string, unknown> | undefined;
  if (delta) {
    if (typeof delta.reasoning_content === 'string') return delta.reasoning_content;
    if (typeof delta.reasoning === 'string') return delta.reasoning;
  }
  const message = c0.message as Record<string, unknown> | undefined;
  if (message) {
    if (typeof message.reasoning_content === 'string') return message.reasoning_content;
    if (typeof message.reasoning === 'string') return message.reasoning;
  }
  if (typeof c0.reasoning_content === 'string') return c0.reasoning_content;
  if (typeof c0.reasoning === 'string') return c0.reasoning;
  return '';
}

function isNetworkFailure(err: unknown): boolean {
  const rec = err && typeof err === 'object' ? (err as { code?: unknown; message?: unknown }) : {};
  if (String(rec.code ?? '') === 'NETWORK_ERROR') return true;
  const message = String(rec.message ?? err ?? '');
  return /failed to fetch|network\s*error|networkerror|fetch failed|net::err|enotfound|econnrefused|econnreset|unable to resolve host|connection refused|connection reset|timed?\s*out|timeout|超时|无法连接|断网/i.test(
    message,
  );
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function parseSseText(
  text: string,
  onDelta?: (delta: string, full: string) => void,
  onReasoningDelta?: (delta: string, fullReasoning: string) => void,
): string {
  let full = '';
  let reasoning = '';
  let done = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (done) break;
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (data === '[DONE]') {
      done = true;
      break;
    }
    if (!data) continue;
    try {
      const obj = JSON.parse(data) as unknown;
      const r = reasoningFromJson(obj);
      if (r) {
        reasoning += r;
        onReasoningDelta?.(r, reasoning);
      }
      const c = contentFromJson(obj);
      if (c) {
        full += c;
        onDelta?.(c, full);
      }
    } catch {
      // ignore invalid frame
    }
  }
  return full;
}

export function describeKitchenContext(ctx: KitchenContext): string {
  const stockText =
    ctx.inStock
      .slice(0, 8)
      .map((x) => {
        const label = x.unit || x.amountText || '适量';
        return `${String(x.name || '未命名食材')} ${x.qty ?? ''}${label}`;
      })
      .join('、') || '无';
  const expText = ctx.expiring.length
    ? ctx.expiring
        .slice(0, 12)
        .map((x) => `${String(x.name || '未命名食材')}（剩${x.daysLeft ?? '?'}天）`)
        .join('、')
    : '无';
  const toolText =
    ctx.ownedTools
      .slice(0, 12)
      .map((t) => String(t.name || '常用厨具'))
      .join('、') || '无';
  const avoidText = ctx.avoid.length ? ctx.avoid.slice(0, 20).join('、') : '无';
  let text = `在库食材 ${ctx.inStock.length} 样：${stockText}；3天内临期：${expText}；已备厨具：${toolText}；同餐饭友忌口：${avoidText}。`;
  if (text.length > 1600) text = `${text.slice(0, 1600)}…（上下文已截断）`;
  return text;
}

export function buildSystemPrompt(ctx: KitchenContext): string {
  return [
    '你是「陈饱饱饭桌」里的厨房小搭，一只会做饭的贴心小熊助手。请用简洁、温暖、可执行的中文回答。',
    `当前小馆实时概况：${describeKitchenContext(ctx)}`,
    '当你需要把小馆数据落库时，在回复末尾输出结构化动作卡，格式严格为：<<<ACTION_CARD>>>{JSON}<<<END_CARD>>>，可连续输出多张卡片，每张卡片单独包裹。',
    '支持 4 种卡片 kind：',
    '1) RECIPE: {"kind":"RECIPE","name":"菜名","minutes":20,"ingredients":[{"name":"食材","qty":300,"unit":"g"}],"steps":[{"text":"步骤","timerMinutes":null}],"toolIds":[]}。单位仅用 g/kg/ml/L/个/盒/袋/包/瓶/罐/份 或 适量/少许；步骤 timerMinutes 为 null 或 0..180 整数。',
    '2) STORE: {"kind":"STORE","storeType":"TAKEOUT"或"DINE_IN","name":"店名","avgPrice":36,"meta":"外卖约30分钟","address":"仅堂食填写","notes":"备注","dishes":[{"name":"招牌菜","price":28}]}。外卖 TAKEOUT 的 address 必须为空字符串；DINE_IN 才保留地址；price 为 null 或 1..999 整数；备注不要含“避雷/踩雷”前缀。',
    '3) FRIDGE_BATCH: {"kind":"FRIDGE_BATCH","title":"冰箱食材批量","items":[{"name":"食材","qty":400,"unit":"g","daysLeft":6}]}。',
    '4) SHOPPING_BATCH: {"kind":"SHOPPING_BATCH","title":"待买备料批量","items":[{"name":"食材","qty":2,"unit":"盒"}]}。',
    '回答正文要自然精炼；不要在正文中重复卡片 JSON，不要在动作卡前后输出代码围栏。请结合冰箱库存、3天内临期、已备厨具和同餐饭友忌口给出建议。',
  ].join('\n');
}

/**
 * 多轮历史消息图片降级硬约束：
 * - 仅当前轮次可携带压缩后的多模态 image_url；
 * - 过往历史一律纯文本，曾附图拼接「[曾附图]」占位，严禁把 <=96px 缩略图当 image_url 发给模型。
 */
export function buildMessages(opts: {
  history?: readonly Pick<AiChatMessage, 'role' | 'text' | 'hasImage' | 'imageThumb'>[];
  currentText?: string;
  currentImageDataUrl?: string | null;
  context: KitchenContext;
}): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [
    { role: 'system', content: buildSystemPrompt(opts.context) },
  ];
  for (const m of opts.history ?? []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    let text = String(m.text ?? '')
      .replace(/\r\n/g, '\n')
      .trim();
    const hadImage = m.role === 'user' && Boolean(m.hasImage || m.imageThumb);
    if (hadImage) text = `[曾附图]${text ? ` ${text}` : ''}`;
    if (!text) continue;
    out.push({ role: m.role, content: text });
  }
  const currentText = String(opts.currentText ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  const imageUrl =
    typeof opts.currentImageDataUrl === 'string' &&
    /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(opts.currentImageDataUrl)
      ? opts.currentImageDataUrl
      : '';
  if (imageUrl) {
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: currentText || '请帮我看看这张图片，并结合小馆库存给出建议。' },
        { type: 'image_url', image_url: { url: imageUrl } },
      ],
    });
  } else {
    out.push({ role: 'user', content: currentText });
  }
  return out;
}

export interface KitchenAiClientDeps {
  readonly streamBridge: AiStreamClientBridge;
  readonly readContext: () => KitchenContext;
}

export function createKitchenAiClient(deps: KitchenAiClientDeps) {
  const { streamBridge, readContext } = deps;

  async function completeOnce(opts: {
    config?: AiConfig;
    messages: Array<Record<string, unknown>>;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const config = opts.config ?? getConfig();
    const url = chatCompletionsUrl(config.baseUrl);
    const body: Record<string, unknown> = {
      model: config.model,
      messages: opts.messages,
      stream: false,
    };
    if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
    if (opts.temperature !== undefined) body.temperature = opts.temperature;

    const res = await streamBridge.requestJson({
      url,
      method: 'POST',
      apiKey: config.apiKey || undefined,
      bodyJson: JSON.stringify(body),
      timeoutMs: opts.timeoutMs ?? 20000,
      signal: opts.signal,
    });
    if (!res.ok) {
      const detail = extractErrorDetail(res.body);
      const err = new AiStreamHttpError(
        res.status,
        `HTTP_${res.status}`,
        `HTTP ${res.status}${detail ? ` · ${detail}` : ''}`,
      );
      throw err;
    }
    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(res.body) as Record<string, unknown>;
    } catch {
      const sse = parseSseText(res.body);
      if (sse) return sse;
      throw new Error('接口返回的不是合法 JSON');
    }
    if (obj && obj.error) {
      const errMsg =
        typeof obj.error === 'string'
          ? obj.error
          : String((obj.error as { message?: string }).message || '接口返回错误');
      throw new AiStreamHttpError(res.status, 'API_ERROR', errMsg);
    }
    return contentFromJson(obj);
  }

  async function fetchModels(
    configOverride?: Partial<AiConfig>,
    opts?: { signal?: AbortSignal; timeoutMs?: number; persist?: boolean },
  ): Promise<FetchModelsResult> {
    const merged = { ...getConfig(), ...(configOverride ?? {}) };
    const rawBase = typeof merged.baseUrl === 'string' ? merged.baseUrl.trim() : '';
    const config = sanitizeConfig(merged);
    if (!isValidBaseUrl(rawBase) || !isValidBaseUrl(config.baseUrl)) {
      return {
        ok: false,
        models: [],
        total: 0,
        filtered: false,
        ms: 0,
        message: '请先填写正确的 Base URL',
      };
    }
    if (!config.apiKey) {
      return {
        ok: false,
        models: [],
        total: 0,
        filtered: false,
        ms: 0,
        message: '请先填写 API Key',
      };
    }
    if (opts?.signal?.aborted) {
      return {
        ok: false,
        aborted: true,
        models: [],
        total: 0,
        filtered: false,
        ms: 0,
        message: '已取消',
      };
    }
    const started = nowMs();
    const fail = (message: string, aborted = false): FetchModelsResult => ({
      ok: false,
      ...(aborted ? { aborted: true } : {}),
      models: [],
      total: 0,
      filtered: false,
      ms: Math.max(1, Math.round(nowMs() - started)),
      message,
    });
    try {
      const res = await streamBridge.requestJson({
        url: modelsListUrl(config.baseUrl),
        method: 'GET',
        apiKey: config.apiKey,
        timeoutMs: opts?.timeoutMs ?? 12000,
        signal: opts?.signal,
      });
      if (opts?.signal?.aborted) return fail('已取消', true);
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return fail(`HTTP ${res.status} · API Key 无效或无权限`);
        }
        if (res.status === 404 || res.status === 405) {
          return fail('当前网关未开放模型列表，可直接在输入框手输模型名称');
        }
        const detail = extractErrorDetail(res.body);
        return fail(
          `获取模型失败（HTTP ${res.status}${detail ? ` · ${detail}` : ''}），可直接手输模型名称`,
        );
      }
      let payload: unknown;
      try {
        payload = JSON.parse(res.body);
      } catch {
        return fail('模型列表返回格式无法识别，可直接手输模型名称');
      }
      const { models, filtered } = filterChatModels(extractModelCandidates(payload));
      if (opts?.persist !== false) {
        try {
          saveConfig({ fetchedModels: models });
        } catch {
          // ignore
        }
      }
      const ms = Math.max(1, Math.round(nowMs() - started));
      return {
        ok: true,
        models,
        total: models.length,
        filtered,
        ms,
        message: `获取到 ${models.length} 个模型`,
      };
    } catch (err) {
      if (isAbortError(err, opts?.signal)) return fail('已取消', true);
      if (isCleartextError(err)) return fail(CLEARTEXT_ERROR_HINT);
      return fail('获取模型失败，可直接手输模型名称');
    }
  }

  async function testConnection(
    configOverride?: Partial<AiConfig>,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TestConnectionResult> {
    const config = sanitizeConfig({ ...getConfig(), ...(configOverride ?? {}) });
    if (!config.apiKey) return { ok: false, status: 0, ms: 0, message: '请先填写 API Key' };
    if (!config.model) return { ok: false, status: 0, ms: 0, message: '请先获取或输入模型名称' };
    const started = nowMs();
    try {
      const sample = await completeOnce({
        config,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
        temperature: 0,
        timeoutMs: opts?.timeoutMs ?? 15000,
        signal: opts?.signal,
      });
      const ms = Math.max(1, Math.round(nowMs() - started));
      return {
        ok: true,
        status: 200,
        ms,
        message: `连接成功 · ${ms} ms`,
        sample: sample.slice(0, 40),
      };
    } catch (err) {
      const ms = Math.max(1, Math.round(nowMs() - started));
      if (isAbortError(err, opts?.signal)) {
        return { ok: false, status: 0, ms, message: '连接超时，请检查网络或 Base URL' };
      }
      const status = err instanceof AiStreamHttpError ? err.status : 0;
      let message = err instanceof Error ? err.message : '连接失败';
      if (status === 401 || status === 403) message = `HTTP ${status} · API Key 无效或无权限`;
      else if (status === 404) {
        message = 'HTTP 404 · 接口路径不存在，请检查 Base URL 是否已包含正确版本前缀';
      } else if (isCleartextError(err)) {
        message = CLEARTEXT_ERROR_HINT;
      } else if (!status) {
        if (/timeout|timed out|超时/i.test(message)) {
          message = '请求超时，请检查网络后重试';
        } else if (isOffline()) {
          message = '当前未连接网络，请检查网络后重试';
        } else if (isNetworkFailure(err)) {
          message = '网络连接失败，请检查 Base URL 或网络连接';
        } else {
          message = '网络请求失败，请检查 Base URL 或网络连接';
        }
      }
      return { ok: false, status, ms, message };
    }
  }

  async function streamChat(opts: {
    config?: AiConfig;
    history?: readonly Pick<AiChatMessage, 'role' | 'text' | 'hasImage' | 'imageThumb'>[];
    currentText?: string;
    currentImageDataUrl?: string | null;
    context?: KitchenContext;
    signal?: AbortSignal;
    onDelta?: (delta: string, fullText: string) => void;
    onReasoningDelta?: (delta: string, fullReasoning: string) => void;
  }): Promise<{ aborted: boolean; text: string }> {
    const config = opts.config ?? getConfig();
    const context = opts.context ?? readContext();
    if (!isConfigured(config)) {
      if (opts.signal?.aborted) return { aborted: true, text: '' };
      // 彻底取消未配 Key 的本地假聊天：发送前必须由用户配置 API Key 与模型。
      throw new Error('请先点击右上角钥匙配置 AI 接口密钥和模型');
    }

    const messages = buildMessages({
      history: opts.history,
      currentText: opts.currentText,
      currentImageDataUrl: opts.currentImageDataUrl,
      context,
    });
    const url = chatCompletionsUrl(config.baseUrl);
    let fullText = '';
    let fullReasoning = '';
    let lineBuf = '';
    let rawAccum = '';
    let sawSseFrame = false;
    let sseDone = false;

    const emit = (delta: string) => {
      if (!delta) return;
      fullText += delta;
      opts.onDelta?.(delta, fullText);
    };
    const emitReasoning = (delta: string) => {
      if (!delta) return;
      fullReasoning += delta;
      opts.onReasoningDelta?.(delta, fullReasoning);
    };

    const handleSseLine = (rawLine: string) => {
      if (sseDone) return;
      const line = rawLine.replace(/\r$/, '').trim();
      if (!line || !line.startsWith('data:')) return;
      sawSseFrame = true;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        sseDone = true;
        return;
      }
      if (!data) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.error) {
        const msg =
          typeof parsed.error === 'string'
            ? parsed.error
            : String((parsed.error as { message?: string }).message || '模型返回错误');
        throw new AiStreamHttpError(200, 'STREAM_ERROR', msg);
      }
      // 推理流与正文流彻底分流：reasoning 只走 onReasoningDelta，绝不参与动作卡解析或历史落盘。
      const reasoningDelta = reasoningFromJson(parsed);
      if (reasoningDelta) emitReasoning(reasoningDelta);
      const delta = contentFromJson(parsed);
      if (delta) emit(delta);
    };

    try {
      const result = await streamBridge.streamChat({
        url,
        apiKey: config.apiKey || undefined,
        bodyJson: JSON.stringify({ model: config.model, messages, stream: true }),
        timeoutMs: 60000,
        signal: opts.signal,
        onChunk: (chunk) => {
          rawAccum += chunk;
          lineBuf += chunk;
          let nl: number;
          while ((nl = lineBuf.indexOf('\n')) !== -1) {
            const line = lineBuf.slice(0, nl);
            lineBuf = lineBuf.slice(nl + 1);
            handleSseLine(line);
          }
        },
      });
      if (lineBuf && !sseDone) handleSseLine(lineBuf);

      if (result.aborted || opts.signal?.aborted) {
        return { aborted: true, text: fullText };
      }

      // 非流式网关直接返回整包 JSON 时，自动按 JSON 兜底一次性发射
      if (!sawSseFrame && !fullText && rawAccum.trim()) {
        try {
          const obj = JSON.parse(rawAccum) as Record<string, unknown>;
          if (obj.error) {
            const msg =
              typeof obj.error === 'string'
                ? obj.error
                : String((obj.error as { message?: string }).message || '接口返回错误');
            throw new AiStreamHttpError(result.status || 200, 'API_ERROR', msg);
          }
          const r = reasoningFromJson(obj);
          if (r) emitReasoning(r);
          const c = contentFromJson(obj);
          if (c) emit(c);
        } catch (err) {
          if (err instanceof AiStreamHttpError) throw err;
          if (/^\s*data:/m.test(rawAccum)) {
            parseSseText(rawAccum, emit, emitReasoning);
          } else {
            throw new Error('接口返回格式无法识别');
          }
        }
      }
      return { aborted: false, text: fullText };
    } catch (err) {
      if (isAbortError(err, opts.signal)) {
        return { aborted: true, text: fullText };
      }
      // 网关不支持 stream: true 时自动回退一次非流式整包 JSON
      if (
        err instanceof AiStreamHttpError &&
        [400, 415, 422, 500].includes(err.status) &&
        /stream/i.test(err.message)
      ) {
        const text = await completeOnce({ config, messages, signal: opts.signal });
        if (text) emit(text);
        return { aborted: false, text: fullText };
      }
      const wrapped = err instanceof Error ? err : new Error(String(err));
      (wrapped as Error & { partialText?: string }).partialText = fullText;
      throw wrapped;
    }
  }

  async function parseForForm(
    mode: 'RECIPE' | 'TAKEOUT' | 'DINE_IN' | 'STORE',
    rawText: string,
    opts?: { config?: AiConfig; signal?: AbortSignal },
  ): Promise<AiActionCard> {
    const text = cleanText(rawText);
    if (!text) throw new Error('请先粘贴要识别的文字');
    const config = opts?.config ?? getConfig();
    const ctx = readContext();
    const cardCtx: CardNormalizeContext = { ingredients: ctx.ingredients, tools: ctx.tools };
    const formMode =
      mode === 'RECIPE'
        ? 'RECIPE'
        : mode === 'DINE_IN'
          ? 'DINE_IN'
          : mode === 'TAKEOUT'
            ? 'TAKEOUT'
            : 'STORE';
    if (!isConfigured(config)) {
      const local = localParseForForm(formMode, text, cardCtx);
      if (!local) throw new Error('未能从文本中识别出有效内容');
      return local;
    }
    const kindHint =
      formMode === 'RECIPE'
        ? 'RECIPE 私房菜谱卡片'
        : formMode === 'DINE_IN'
          ? 'STORE 且 storeType 必须为 DINE_IN 的堂食好店卡片（保留 address）'
          : 'STORE 且 storeType 必须为 TAKEOUT 的外卖好店卡片（address 必须为空字符串）';
    const systemPrompt = [
      '你是「陈饱饱饭桌」的厨房小搭，负责把用户粘贴的文本整理成结构化动作卡。',
      '只输出一个动作卡，格式严格为：<<<ACTION_CARD>>>{JSON}<<<END_CARD>>>，不要输出任何额外解释或代码围栏。',
      `目标卡片类型：${kindHint}。`,
      '字段规范：RECIPE 的 ingredients 单位仅用 g/kg/ml/L/个/盒/袋/包/瓶/罐/份 或 适量/少许，steps 的 timerMinutes 为 null 或 0..180 整数；STORE 的 dishes[].price 为 null 或 1..999 整数，notes 不要含“避雷/踩雷”前缀。',
    ].join('\n');
    const reply = await completeOnce({
      config,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text },
      ],
      maxTokens: 1400,
      temperature: 0.2,
      signal: opts?.signal,
    });
    const parsed = parseStreamBuffer(reply, true, cardCtx);
    let card: AiActionCard | null = parsed.cards[0] ?? null;
    if (!card) {
      const loose = safeParseJsonLoose(reply);
      if (loose) card = normalizeCard(loose, { context: cardCtx });
    }
    if (!card) throw new Error('未能从接口返回中解析出卡片');
    if (formMode === 'RECIPE') {
      if (card.kind !== 'RECIPE') throw new Error('接口返回的不是菜谱卡片');
      return card;
    }
    if (card.kind !== 'STORE') throw new Error('接口返回的不是好店卡片');
    if (formMode !== 'STORE' && card.storeType !== formMode) {
      const adjusted = normalizeCard(
        { ...card, storeType: formMode, address: formMode === 'TAKEOUT' ? '' : card.address },
        { context: cardCtx },
      );
      if (adjusted) card = adjusted;
    }
    return card;
  }

  return {
    DEFAULT_BASE_URL,
    DEFAULT_MODEL,
    normalizeBaseUrl,
    isValidBaseUrl,
    chatCompletionsUrl,
    getConfig,
    saveConfig,
    clearConfig,
    hasApiKey,
    isConfigured,
    getKitchenContext: readContext,
    describeContext: describeKitchenContext,
    buildSystemPrompt,
    buildMessages,
    parseStreamBuffer: (raw: unknown, isFinal: boolean) => {
      const ctx = readContext();
      return parseStreamBuffer(raw, isFinal, { ingredients: ctx.ingredients, tools: ctx.tools });
    },
    normalizeCard: (raw: unknown, opts?: { preserveId?: boolean }) => {
      const ctx = readContext();
      return normalizeCard(raw, {
        preserveId: opts?.preserveId,
        context: { ingredients: ctx.ingredients, tools: ctx.tools },
      });
    },
    fetchModels,
    testConnection,
    streamChat,
    parseForForm,
    formatApiError(err: unknown): string {
      if (!err) return '请求失败';
      if (isCleartextError(err)) return CLEARTEXT_ERROR_HINT;
      const name = err && typeof err === 'object' ? (err as { name?: string }).name : '';
      if (name === 'AbortError') return '已停止';
      const status = err instanceof AiStreamHttpError ? err.status : 0;
      const rawMessage = err instanceof Error ? err.message : String(err ?? '');
      const detail = extractErrorDetail(rawMessage)
        .replace(/^HTTP\s+\d{3}\s*[·:：-]?\s*/i, '')
        .trim();
      if (status === 401 || status === 403) {
        return `HTTP ${status} · API Key 无效或无权限${detail ? ` · ${detail}` : ''}`;
      }
      if (status === 429) {
        return `HTTP 429 · 请求过于频繁，请稍后重试${detail ? ` · ${detail}` : ''}`;
      }
      if (status >= 500) {
        return `HTTP ${status} · 服务暂时不可用，请稍后重试${detail ? ` · ${detail}` : ''}`;
      }
      if (!status && (isOffline() || isNetworkFailure(err))) {
        if (/timeout|timed out|超时/i.test(rawMessage)) {
          return '请求超时，请检查网络后重试';
        }
        if (isOffline()) return '当前未连接网络，请检查网络后重试';
        return '网络连接失败，请检查网络后重试';
      }
      if (status && detail) return `HTTP ${status} · ${detail}`;
      if (err instanceof Error) return err.message || '请求失败';
      return String(err);
    },
  };
}

export type KitchenAiClient = ReturnType<typeof createKitchenAiClient>;
