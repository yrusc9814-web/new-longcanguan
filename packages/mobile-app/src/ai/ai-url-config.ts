import type { AiConfig } from './types.js';

export const AI_CONFIG_KEY = 'dafan_v3_ai_config_v1';
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_MODEL = '';
export const NON_CHAT_MODEL_RE =
  /^(?:text-embedding|embedding|bge-|jina-embeddings|rerank|tts-|whisper|dall-e|omni-moderation|text-moderation)/i;

let memoryConfig: AiConfig | null = null;

export function isValidHostname(host: string): boolean {
  const h = String(host || '');
  if (!h) return false;
  if (/^\[[0-9a-fA-F:.]+\]$/.test(h)) return true;
  return /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(
    h,
  );
}

/**
 * 为输入补全/校验协议：仅接受 http/https；裸域名或 host:port 补 https://；
 * scheme-like 但非 http(s) 的输入（如 javascript:、data:）一律拒绝。
 */
export function withHttpScheme(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s || s.startsWith('//')) return null;
  const schemeMatch = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    if (!/^https?$/i.test(schemeMatch[1] ?? '')) return null;
    return s;
  }
  if (s.includes('://')) return null;
  const colon = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  if (colon) {
    const prefix = (colon[1] ?? '').toLowerCase();
    const rest = colon[2] ?? '';
    const bareHostPort =
      (prefix === 'localhost' || (prefix.includes('.') && isValidHostname(prefix))) &&
      /^\d{1,5}(?:[/?#]|$)/.test(rest);
    if (!bareHostPort) return null;
  }
  return `https://${s}`;
}

export function isValidBaseUrl(raw: unknown): boolean {
  const normalized = withHttpScheme(raw);
  if (!normalized) return false;
  try {
    const u = new URL(normalized);
    if (u.username || u.password) return false;
    return (u.protocol === 'http:' || u.protocol === 'https:') && isValidHostname(u.hostname);
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(raw: unknown): string {
  const normalized = withHttpScheme(raw);
  if (!normalized) return DEFAULT_BASE_URL;
  let u: URL;
  try {
    u = new URL(normalized);
  } catch {
    return DEFAULT_BASE_URL;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_BASE_URL;
  if (!isValidHostname(u.hostname) || u.username || u.password) return DEFAULT_BASE_URL;
  let path = (u.pathname || '').replace(/\/+$/, '');
  path = path.replace(/\/chat\/completions$/i, '');
  path = path.replace(/\/models$/i, '');
  path = path.replace(/\/+$/, '');
  if (!path || path === '/') path = '/v1';
  u.pathname = path;
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

export function chatCompletionsUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/chat/completions`;
}

export function modelsListUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/models`;
}

export function sanitizeModelList(list: unknown): string[] {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < arr.length && out.length < 500; i += 1) {
    const raw = arr[i];
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || id.length > 160 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function extractModelCandidates(payload: unknown): string[] {
  let list: unknown[] | null = null;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) list = obj.data;
    else if (Array.isArray(obj.models)) list = obj.models;
  }
  if (!list) return [];
  const out: string[] = [];
  for (const item of list) {
    let id = '';
    if (typeof item === 'string') {
      id = item;
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === 'string') id = rec.id;
      else if (typeof rec.name === 'string') id = rec.name;
    }
    if (id) out.push(id);
  }
  return out;
}

export function filterChatModels(candidates: string[]): { models: string[]; filtered: boolean } {
  const clean = sanitizeModelList(candidates);
  const chatOnly = clean.filter((id) => !NON_CHAT_MODEL_RE.test(id));
  const models = chatOnly.length > 0 ? chatOnly : clean;
  const filtered = chatOnly.length > 0 && chatOnly.length < clean.length;
  return { models, filtered };
}

export function sanitizeConfig(raw: unknown): AiConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const baseRaw =
    typeof src.baseUrl === 'string' && src.baseUrl.trim() ? src.baseUrl.trim() : DEFAULT_BASE_URL;
  const apiKey = typeof src.apiKey === 'string' ? src.apiKey.trim() : '';
  const model = typeof src.model === 'string' ? src.model.trim() : DEFAULT_MODEL;
  const fetchedModels = sanitizeModelList(src.fetchedModels);
  return { baseUrl: normalizeBaseUrl(baseRaw), apiKey, model, fetchedModels };
}

function readStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function getConfig(): AiConfig {
  const storage = readStorage();
  if (storage) {
    try {
      const raw = storage.getItem(AI_CONFIG_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        memoryConfig = sanitizeConfig(parsed);
        return { ...memoryConfig, fetchedModels: memoryConfig.fetchedModels.slice() };
      }
      // 存储中无记录（例如外部清库或 clearConfig 后）：重置内存缓存避免幽灵复活
      memoryConfig = null;
    } catch {
      // ignore storage errors
    }
  }
  if (memoryConfig) return { ...memoryConfig, fetchedModels: memoryConfig.fetchedModels.slice() };
  return sanitizeConfig(null);
}

export function saveConfig(patch?: Partial<AiConfig>): AiConfig {
  const merged = { ...getConfig(), ...(patch ?? {}) };
  const next = sanitizeConfig(merged);
  memoryConfig = next;
  const storage = readStorage();
  if (storage) {
    try {
      storage.setItem(AI_CONFIG_KEY, JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  }
  return { ...next, fetchedModels: next.fetchedModels.slice() };
}

export function clearConfig(): AiConfig {
  memoryConfig = sanitizeConfig(null);
  const storage = readStorage();
  if (storage) {
    try {
      storage.removeItem(AI_CONFIG_KEY);
    } catch {
      // ignore
    }
  }
  return { ...memoryConfig, fetchedModels: memoryConfig.fetchedModels.slice() };
}

export function hasApiKey(config?: AiConfig | null): boolean {
  const cfg = config ?? getConfig();
  return Boolean(cfg && typeof cfg.apiKey === 'string' && cfg.apiKey.trim());
}

export function isConfigured(config?: AiConfig | null): boolean {
  const cfg = config ?? getConfig();
  const key = cfg && typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
  const model = cfg && typeof cfg.model === 'string' ? cfg.model.trim() : '';
  return Boolean(key && model);
}
