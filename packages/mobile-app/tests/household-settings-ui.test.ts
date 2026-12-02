import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../src/db/database.js';
import { registerDomainRoutes } from '../src/local-api/domains.js';
import { createLocalApiRouter } from '../src/local-api/router.js';
import { createSettingsService } from '../src/modules/settings/service.js';
import { createMemoryAppSecurity } from '../src/native/app-security.js';
import { createPinSession } from '../src/native/pin-session.js';
import { ADAPTER_PATH } from './local-api-adapter-harness.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';
import { createMiniDocument, mount, MiniElement, type MiniDocument } from './helpers/mini-dom.js';

/**
 * M4-1 家庭云设置页 adapter 的可执行契约测试。
 *
 * 用 Node vm + 极简 DOM 加载真实的 public/google2-adapter.js，注入受控宿主
 * window.DafanHouseholdSync，验证绑定/成员/邀请/退家/冲突/被踢提示与 XSS 红线。
 */

interface Snapshot {
  phase: string;
  bound: boolean;
  householdId: string | null;
  memberId: string | null;
  role: 'OWNER' | 'MEMBER' | null;
  epoch: number;
  lastSeq: number;
  pendingOperations: number;
  lastError: string | null;
  lastSyncedAt: string | null;
  latestSafetyBackup: string | null;
  cloudOrigin: string | null;
  pendingInitialUpload: boolean;
  pendingImageUploads: number;
  lastErrorCode: string | null;
}

interface Member {
  id: string;
  nickname: string;
  role: 'OWNER' | 'MEMBER';
  status: 'ACTIVE' | 'REVOKED';
  createdAt: string;
  revokedAt: string | null;
}

interface Identity {
  householdId: string;
  epoch: number;
  memberId: string;
  role: 'OWNER' | 'MEMBER';
  nickname: string;
}

interface PlanConflictDetail {
  planId: string;
  winner: Record<string, unknown>;
  claimedPlan: Record<string, unknown>;
  removed?: boolean;
}

interface ConflictState {
  plan: boolean;
  ingredient: boolean;
}

interface Adapter {
  validateWorkerOrigin(raw: string): string;
  deriveSyncBadge(
    status: Partial<Snapshot> | null,
    conflicts?: Partial<ConflictState>,
  ): { tone: string; text: string };
  formatMemberJoinedAt(iso: string): string;
  buildInviteShareText(input: {
    origin: string;
    inviteCode: string;
    expiresAt: string;
    ownerNickname?: string;
  }): string;
  applyHouseholdDefaultNickname(defaultName?: string): void;
  renderMemberList(
    container: MiniElement,
    members: Member[],
    role: 'OWNER' | 'MEMBER',
    handlers?: { onRevoke?: (member: Member) => void },
  ): void;
  renderPlanConflict(container: MiniElement, detail: PlanConflictDetail): void;
  setBindMode(mode: 'owner' | 'join'): void;
  setOwnerMode(mode: 'create' | 'recover'): void;
  wireHouseholdSettings(): void;
  refreshHousehold(): Promise<void>;
  submitHouseholdBind(event?: unknown): Promise<boolean>;
  createInvite(): Promise<void>;
  leaveHousehold(): void;
  handlePlanConflict(detail: PlanConflictDetail): void;
  handleIngredientConflict(detail: { ingredientId: string }): Promise<void>;
  consumeRemovedNotice(): Promise<unknown>;
  getConflictState(): ConflictState;
}

interface Host {
  status: ReturnType<typeof vi.fn<() => Promise<Snapshot>>>;
  getMe: ReturnType<typeof vi.fn<() => Promise<Identity>>>;
  listMembers: ReturnType<typeof vi.fn<() => Promise<{ members: Member[] }>>>;
  createInvite: ReturnType<typeof vi.fn<() => Promise<{ inviteCode: string; expiresAt: string }>>>;
  revokeMember: ReturnType<typeof vi.fn<(memberId: string) => Promise<void>>>;
  leaveAndWipe: ReturnType<typeof vi.fn<() => Promise<void>>>;
  pushNow: ReturnType<typeof vi.fn<() => Promise<void>>>;
  consumeRemovedNotice: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  initOwner: ReturnType<
    typeof vi.fn<(body: unknown, options: unknown) => Promise<Record<string, unknown>>>
  >;
  recoverOwner: ReturnType<
    typeof vi.fn<(body: unknown, options: unknown) => Promise<Record<string, unknown>>>
  >;
  join: ReturnType<
    typeof vi.fn<(body: unknown, options: unknown) => Promise<Record<string, unknown>>>
  >;
}

interface Harness {
  readonly adapter: Adapter;
  readonly document: MiniDocument;
  readonly window: Record<string, unknown>;
  readonly host: Host;
  readonly status: Snapshot;
  readonly identity: Identity;
  readonly toast: ReturnType<typeof vi.fn>;
  readonly clipboardWrite: ReturnType<typeof vi.fn>;
  readonly fetchMock: ReturnType<typeof vi.fn>;
  readonly get: (id: string) => MiniElement;
}

const ORIGIN = 'https://cloud.example';

function createStatus(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    phase: 'ok',
    bound: true,
    householdId: 'hh-1',
    memberId: 'm-1',
    role: 'OWNER',
    epoch: 1,
    lastSeq: 3,
    pendingOperations: 0,
    lastError: null,
    lastSyncedAt: '2026-12-02T04:00:00.000Z',
    latestSafetyBackup: null,
    cloudOrigin: ORIGIN,
    pendingInitialUpload: false,
    pendingImageUploads: 0,
    lastErrorCode: null,
    ...overrides,
  };
}

function createHost(): Host {
  return {
    status: vi.fn(async () => createStatus()),
    getMe: vi.fn(async () => ({
      householdId: 'hh-1',
      epoch: 1,
      memberId: 'm-1',
      role: 'OWNER' as const,
      nickname: '馆主',
    })),
    listMembers: vi.fn(async () => ({
      members: [
        {
          id: 'm-1',
          nickname: '馆主',
          role: 'OWNER' as const,
          status: 'ACTIVE' as const,
          createdAt: '2026-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
    })),
    createInvite: vi.fn(async () => ({
      inviteCode: 'ABC123',
      expiresAt: '2026-12-03T00:00:00.000Z',
    })),
    revokeMember: vi.fn(async () => undefined),
    leaveAndWipe: vi.fn(async () => undefined),
    pushNow: vi.fn(async () => undefined),
    consumeRemovedNotice: vi.fn(async () => null),
    initOwner: vi.fn(async () => ({ householdId: 'hh-1', memberId: 'm-1', epoch: 1 })),
    recoverOwner: vi.fn(async () => ({ householdId: 'hh-1', memberId: 'm-1', epoch: 1 })),
    join: vi.fn(async () => ({ householdId: 'hh-1', memberId: 'm-2', epoch: 1 })),
  };
}

function mountAll(documentStub: MiniDocument): void {
  const layout: Array<[string, string]> = [
    ['page-home', 'section'],
    ['page-plans', 'section'],
    ['page-settings', 'section'],
    ['householdSyncCard', 'div'],
    ['householdSyncSubtitle', 'p'],
    ['householdSyncBadge', 'span'],
    ['householdSyncNow', 'button'],
    ['householdSyncMeta', 'p'],
    ['householdUnavailable', 'p'],
    ['householdActionError', 'p'],
    ['householdUnbound', 'div'],
    ['householdModeOwner', 'button'],
    ['householdModeJoin', 'button'],
    ['householdOwnerModeGroup', 'div'],
    ['householdOwnerModeCreate', 'button'],
    ['householdOwnerModeRecover', 'button'],
    ['householdBindForm', 'form'],
    ['householdOriginInput', 'input'],
    ['householdBootstrapSecretField', 'div'],
    ['householdBootstrapSecret', 'input'],
    ['householdOwnerNickname', 'input'],
    ['householdOwnerFields', 'div'],
    ['householdOwnerCreateFields', 'div'],
    ['householdOwnerRecoverFields', 'div'],
    ['householdJoinFields', 'div'],
    ['householdInviteCode', 'input'],
    ['householdJoinNickname', 'input'],
    ['householdBindError', 'p'],
    ['householdBindSubmit', 'button'],
    ['householdBound', 'div'],
    ['householdIdentityRole', 'span'],
    ['householdIdentityNickname', 'span'],
    ['householdIdentityOrigin', 'span'],
    ['householdOwnerPanel', 'div'],
    ['householdInviteButton', 'button'],
    ['householdInviteShare', 'p'],
    ['householdInviteCopy', 'button'],
    ['householdMemberList', 'ul'],
    ['householdMemberPanel', 'div'],
    ['householdLeaveButton', 'button'],
    ['householdConflictBar', 'div'],
    ['householdConflictText', 'p'],
    ['householdConflictReselect', 'button'],
    ['householdConflictReplace', 'button'],
    ['householdConflictClose', 'button'],
    ['modalHouseholdOverwrite', 'div'],
    ['householdOverwriteTitle', 'h3'],
    ['householdOverwriteMessage', 'p'],
    ['householdOverwriteExport', 'button'],
    ['householdOverwriteConfirm', 'button'],
    ['householdOverwriteCancel', 'button'],
    ['householdOverwriteClose', 'button'],
    ['modalHouseholdConfirm', 'div'],
    ['householdConfirmTitle', 'h3'],
    ['householdConfirmMessage', 'p'],
    ['householdConfirmAccept', 'button'],
    ['householdConfirmCancel', 'button'],
    ['householdConfirmClose', 'button'],
    ['modalHouseholdRemoved', 'div'],
    ['householdRemovedMessage', 'p'],
    ['householdRemovedClose', 'button'],
    ['google2RestoreButton', 'button'],
  ];
  for (const [id, tag] of layout) {
    const node = mount(documentStub, id, tag);
    if (
      id.startsWith('modalHousehold') ||
      [
        'householdUnavailable',
        'householdActionError',
        'householdSyncBadge',
        'householdSyncNow',
        'householdSyncMeta',
        'householdBound',
        'householdOwnerPanel',
        'householdMemberPanel',
        'householdInviteCopy',
        'householdConflictBar',
        'householdOwnerRecoverFields',
        'householdJoinFields',
      ].includes(id)
    ) {
      node.classList.add('hidden');
    }
  }
}

function loadAdapter(documentStub: MiniDocument): Harness {
  const source = readFileSync(ADAPTER_PATH, 'utf8');
  const listeners = new Map<string, Array<(event: { type: string; detail: unknown }) => void>>();
  const toast = vi.fn();
  const clipboardWrite = vi.fn(async () => undefined);
  const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  const windowStub: Record<string, unknown> = {
    location: { origin: 'https://localhost' },
    showToast: toast,
    navigator: { clipboard: { writeText: clipboardWrite } },
    addEventListener(type: string, listener: (event: { type: string; detail: unknown }) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener() {},
    dispatchEvent(event: { type: string; detail: unknown }) {
      for (const listener of listeners.get(event.type) ?? []) listener(event);
      return true;
    },
  };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  };
  const context: Record<string, unknown> = {
    window: windowStub,
    document: documentStub,
    localStorage,
    fetch: fetchMock,
    navigator: windowStub.navigator,
    location: windowStub.location,
    console,
    URL,
    URLSearchParams,
    Request,
    Response,
    Headers,
    FormData,
    Blob,
    File,
    AbortController,
    JSON,
    Math,
    Date,
    Promise,
    Error,
    TypeError,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    RegExp,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'google2-adapter.js' });
  const adapter = windowStub.DafanHouseholdAdapter as Adapter | undefined;
  if (!adapter) throw new Error('adapter 未导出 DafanHouseholdAdapter');
  const host = createHost();
  const status = createStatus();
  const identity: Identity = {
    householdId: 'hh-1',
    epoch: 1,
    memberId: 'm-1',
    role: 'OWNER',
    nickname: '馆主',
  };
  host.status.mockImplementation(async () => status);
  host.getMe.mockImplementation(async () => identity);
  mountAll(documentStub);
  return {
    adapter,
    document: documentStub,
    window: windowStub,
    host,
    status,
    identity,
    toast,
    clipboardWrite,
    fetchMock,
    get: (id) => {
      const node = documentStub.byId.get(id);
      if (!node) throw new Error(`缺少测试节点 ${id}`);
      return node;
    },
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function apiJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ success: status >= 200 && status < 300, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function dispatchWindow(harness: Harness, type: string, detail: unknown): void {
  const dispatch = harness.window.dispatchEvent as (event: {
    type: string;
    detail: unknown;
  }) => boolean;
  dispatch({ type, detail });
}

function allNodes(root: MiniElement): MiniElement[] {
  return [root, ...root.children.flatMap((child) => allNodes(child))];
}

function isHidden(harness: Harness, id: string): boolean {
  return harness.get(id).classList.contains('hidden');
}

function text(id: string, harness: Harness): string {
  return harness.get(id).textContent;
}

describe('家庭云状态机与安全校验', () => {
  it('Worker 地址只接受干净的 https 源', () => {
    const harness = loadAdapter(createMiniDocument());
    const { adapter } = harness;
    expect(adapter.validateWorkerOrigin('https://cloud.example')).toBe('https://cloud.example');
    expect(adapter.validateWorkerOrigin(' https://cloud.example/ ')).toBe('https://cloud.example');
    for (const value of [
      '',
      'http://cloud.example',
      'https://user:pass@cloud.example',
      'https://cloud.example?x=1',
      'https://cloud.example#x',
      'https://cloud.example/path',
      'not-a-url',
    ]) {
      expect(() => adapter.validateWorkerOrigin(value)).toThrow();
    }
  });

  it('只有全部条件满足且无冲突才显示已同步', () => {
    const harness = loadAdapter(createMiniDocument());
    const { adapter } = harness;
    const badge = (overrides: Partial<Snapshot>, conflicts?: Partial<ConflictState>) =>
      adapter.deriveSyncBadge(createStatus(overrides), conflicts);

    expect(badge({}).text).toBe('已同步');
    expect(badge({ phase: 'epoch-reset' }).text).toBe('已同步');
    expect(badge({ phase: 'ok', pendingOperations: 2 }).text).toBe('离线待同步 2 项');
    expect(badge({ pendingInitialUpload: true }).text).toBe('等待首次上传');
    expect(badge({ pendingImageUploads: 3 }).text).toBe('图片待同步 3 张');
    expect(badge({ phase: 'syncing' }).text).toBe('同步中');
    expect(badge({ phase: 'offline' }).text).toBe('网络/配额延迟（保留本地重试）');
    expect(badge({ lastErrorCode: 'RATE_LIMITED', phase: 'error' }).text).toBe(
      '网络/配额延迟（保留本地重试）',
    );
    expect(badge({ lastErrorCode: 'SERVER_ERROR', phase: 'error' }).text).toBe(
      '网络/配额延迟（保留本地重试）',
    );
    expect(badge({ lastErrorCode: 'FORBIDDEN', phase: 'error' }).text).toBe('权限不足');
    expect(badge({ lastErrorCode: 'UNAUTHORIZED', phase: 'error' }).text).toBe('权限不足');
    expect(badge({ lastErrorCode: 'MEMBER_REVOKED', phase: 'revoked' }).text).toBe('已被移出');
    expect(badge({ lastErrorCode: 'MEMBER_REVOKED', phase: 'error' }).text).toBe('已被移出');
    expect(badge({}, { plan: true }).text).toBe('存在未处理冲突');
    expect(badge({}, { ingredient: true }).text).toBe('存在未处理冲突');
    expect(badge({ bound: false, phase: 'idle' }).text).toBe('尚未绑定');
    expect(badge({ phase: 'idle' }).text).toBe('尚未同步');
    expect(badge({ phase: 'ok', pendingOperations: 0, lastErrorCode: 'FORBIDDEN' }).text).not.toBe(
      '已同步',
    );
  });

  it('成员昵称与菜名中的 HTML 只作为纯文本渲染', () => {
    const harness = loadAdapter(createMiniDocument());
    const container = harness.document.createElement('ul');
    const malicious = `"><img src=x onerror=alert(1)><script>alert(2)</script>&'"`;
    harness.adapter.renderMemberList(
      container,
      [
        {
          id: 'm-x',
          nickname: malicious,
          role: 'MEMBER',
          status: 'ACTIVE',
          createdAt: '2026-12-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      'OWNER',
      { onRevoke: () => undefined },
    );
    expect(container.textContent).toContain(malicious);
    expect(allNodes(container).some((node) => node.tagName === 'IMG')).toBe(false);
    expect(allNodes(container).some((node) => node.tagName === 'SCRIPT')).toBe(false);

    const conflict = harness.document.createElement('p');
    harness.adapter.renderPlanConflict(conflict, {
      planId: 'p1',
      winner: {
        id: 'p0',
        version: 2,
        planDate: '2026-12-02',
        mealType: 'LUNCH',
        title: `<img src=x onerror=alert(1)>`,
      },
      claimedPlan: { planDate: '2026-12-02', mealType: 'LUNCH' },
    });
    expect(conflict.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(allNodes(conflict).some((node) => node.tagName === 'IMG')).toBe(false);
  });

  it('403/401/429 只显示权限或重试状态，绝不弹被踢提示', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    for (const [code, expected] of [
      ['FORBIDDEN', '权限不足'],
      ['UNAUTHORIZED', '权限不足'],
      ['RATE_LIMITED', '网络/配额延迟（保留本地重试）'],
    ] as const) {
      harness.status.phase = 'error';
      harness.status.lastErrorCode = code;
      await harness.adapter.refreshHousehold();
      expect(text('householdSyncBadge', harness)).toBe(expected);
      expect(isHidden(harness, 'modalHouseholdRemoved')).toBe(true);
    }
    expect(harness.host.consumeRemovedNotice).toHaveBeenCalledTimes(1);
  });

  it('Web 预览无宿主时优雅降级且不抛错', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.adapter.wireHouseholdSettings();
    await flush();
    expect(isHidden(harness, 'householdUnavailable')).toBe(false);
    expect(isHidden(harness, 'householdUnbound')).toBe(true);
    expect(isHidden(harness, 'householdBound')).toBe(true);
    expect(harness.toast).not.toHaveBeenCalled();
  });
});

describe('绑定、邀请与成员管理', () => {
  it('馆主创建、换机找回、凭邀请码加入分别调用受控宿主', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.status.bound = false;
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    harness.get('householdOriginInput').value = ORIGIN;
    harness.get('householdBootstrapSecret').value = 'secret';
    harness.get('householdOwnerNickname').value = '老王';
    await harness.adapter.submitHouseholdBind();
    expect(harness.host.initOwner).toHaveBeenCalledWith(
      { bootstrapSecret: 'secret', nickname: '老王' },
      { origin: ORIGIN },
    );

    harness.adapter.setOwnerMode('recover');
    harness.get('householdBootstrapSecret').value = 'recover-secret';
    await harness.adapter.submitHouseholdBind();
    expect(harness.host.recoverOwner).toHaveBeenCalledWith(
      { bootstrapSecret: 'recover-secret', nickname: '老王' },
      { origin: ORIGIN },
    );

    harness.adapter.setBindMode('join');
    expect(isHidden(harness, 'householdBootstrapSecretField')).toBe(true);
    harness.get('householdBootstrapSecret').value = '';
    const html = readFileSync(resolve(import.meta.dirname, '..', 'index.html'), 'utf8');
    const inviteMax = Number(/id="householdInviteCode"[^>]*maxlength="(\d+)"/.exec(html)?.[1]);
    const joinNicknameMax = Number(
      /id="householdJoinNickname"[^>]*maxlength="(\d+)"/.exec(html)?.[1],
    );
    expect(inviteMax).toBe(2048);
    expect(joinNicknameMax).toBe(128);
    const invite = 'A'.repeat(43);
    const inviteInput = harness.get('householdInviteCode');
    inviteInput.maxLength = inviteMax;
    inviteInput.typeText(invite);
    expect(inviteInput.value).toHaveLength(43);
    const joinNickname = harness.get('householdJoinNickname');
    joinNickname.maxLength = joinNicknameMax;
    joinNickname.typeText('小李');
    await harness.adapter.submitHouseholdBind();
    expect(harness.host.join).toHaveBeenCalledWith(
      { inviteCode: invite, nickname: '小李' },
      { origin: ORIGIN },
    );
  });

  it('默认昵称只预填未手改的空输入，换机找回昵称输入保持可见', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.status.bound = false;
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    harness.adapter.applyHouseholdDefaultNickname('默认馆主');
    const owner = harness.get('householdOwnerNickname');
    const join = harness.get('householdJoinNickname');
    expect(owner.value).toBe('默认馆主');
    expect(join.value).toBe('默认馆主');

    owner.maxLength = 128;
    owner.typeText('自定义馆主');
    owner.typeText('');
    harness.adapter.applyHouseholdDefaultNickname('默认馆主');
    expect(owner.value).toBe('');

    harness.adapter.setOwnerMode('recover');
    expect(isHidden(harness, 'householdOwnerFields')).toBe(false);
    expect(isHidden(harness, 'householdOwnerCreateFields')).toBe(true);
    expect(isHidden(harness, 'householdOwnerRecoverFields')).toBe(false);
    expect(owner.classList.contains('hidden')).toBe(false);
  });

  it('loadSettings 完成后预填默认昵称；挂起或抛错时同步事件监听已就绪', async () => {
    const html = readFileSync(resolve(import.meta.dirname, '..', 'index.html'), 'utf8');
    const ownerMax = Number(/id="householdOwnerNickname"[^>]*maxlength="(\d+)"/.exec(html)?.[1]);
    const joinMax = Number(/id="householdJoinNickname"[^>]*maxlength="(\d+)"/.exec(html)?.[1]);
    expect(ownerMax).toBe(128);
    expect(joinMax).toBe(128);

    const loaded = loadAdapter(createMiniDocument());
    loaded.window.DafanHouseholdSync = loaded.host;
    loaded.get('householdOwnerNickname').maxLength = ownerMax;
    loaded.get('householdJoinNickname').maxLength = joinMax;
    loaded.fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/settings')) {
        return apiJson({ userNickname: '默认馆主', pinEnabled: false });
      }
      if (url.includes('/api/v1/diners')) return apiJson([]);
      return apiJson({});
    });
    const settingsAdapter = loaded.window.DafanSettingsAdapter as {
      wireSettings(): Promise<void>;
    };
    await settingsAdapter.wireSettings();
    expect(loaded.get('householdOwnerNickname').value).toBe('默认馆主');
    expect(loaded.get('householdJoinNickname').value).toBe('默认馆主');

    for (const mode of ['pending', 'throw'] as const) {
      const harness = loadAdapter(createMiniDocument());
      harness.window.DafanHouseholdSync = harness.host;
      harness.fetchMock.mockImplementation((input) => {
        const url = String(input);
        if (url.includes('/api/v1/settings')) {
          if (mode === 'pending') return new Promise<Response>(() => undefined);
          return Promise.resolve(
            new Response(JSON.stringify({ success: false, error: { code: 'INTERNAL_ERROR' } }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        if (url.includes('/api/v1/diners')) return Promise.resolve(apiJson([]));
        return Promise.resolve(apiJson({}));
      });
      const adapter = harness.window.DafanSettingsAdapter as {
        wireSettings(): Promise<void>;
      };
      void adapter.wireSettings();
      dispatchWindow(harness, 'dafan:sync:state', {
        ...createStatus(),
        phase: 'ok',
        pendingOperations: 2,
      });
      expect(text('householdSyncBadge', harness)).toBe('离线待同步 2 项');
      dispatchWindow(harness, 'dafan:sync:plan-slot-conflict', {
        planId: 'p1',
        winner: { id: 'p1', planDate: '2026-12-02', mealType: 'LUNCH', title: '胜出菜' },
        claimedPlan: { title: '本机菜' },
      });
      expect(isHidden(harness, 'householdConflictBar')).toBe(false);
      expect(harness.toast).toHaveBeenCalledWith(
        '检测到排餐冲突，请选择改选其他餐次或确认替换',
        'warning',
      );
    }
  });

  it('非法地址不调用宿主，REQUIRES_LOCAL_BACKUP_CONFIRMATION 先留底再覆盖', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.status.bound = false;
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    harness.get('householdOriginInput').value = 'http://insecure.example';
    harness.get('householdBootstrapSecret').value = 'secret';
    harness.get('householdOwnerNickname').value = '老王';
    await harness.adapter.submitHouseholdBind();
    expect(harness.host.initOwner).not.toHaveBeenCalled();
    expect(text('householdBindError', harness)).not.toBe('');

    harness.get('householdOriginInput').value = ORIGIN;
    const confirmation = Object.assign(new Error('需要确认'), {
      code: 'REQUIRES_LOCAL_BACKUP_CONFIRMATION',
    });
    harness.host.initOwner
      .mockRejectedValueOnce(confirmation)
      .mockRejectedValueOnce(confirmation)
      .mockResolvedValueOnce({ householdId: 'hh-1', memberId: 'm-1', epoch: 1 });

    await harness.adapter.submitHouseholdBind();
    expect(harness.host.initOwner).toHaveBeenCalledTimes(1);
    expect(isHidden(harness, 'modalHouseholdOverwrite')).toBe(false);

    harness.get('householdOverwriteCancel').click();
    expect(isHidden(harness, 'modalHouseholdOverwrite')).toBe(true);
    expect(harness.host.initOwner).toHaveBeenCalledTimes(1);

    await harness.adapter.submitHouseholdBind();
    expect(harness.host.initOwner).toHaveBeenCalledTimes(2);
    harness.get('householdOverwriteConfirm').click();
    await flush();
    expect(harness.host.initOwner).toHaveBeenCalledTimes(3);
    expect(harness.host.initOwner.mock.calls[2]?.[1]).toEqual({
      origin: ORIGIN,
      confirmOverwriteLocal: true,
    });
    expect(isHidden(harness, 'modalHouseholdOverwrite')).toBe(true);
  });

  it('馆主生成邀请并复制分享文本，成员列表仅对活跃普通成员显示移出', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.host.listMembers.mockResolvedValue({
      members: [
        {
          id: 'm-1',
          nickname: '馆主',
          role: 'OWNER',
          status: 'ACTIVE',
          createdAt: '2026-01-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          id: 'm-2',
          nickname: '<img src=x onerror=alert(1)>',
          role: 'MEMBER',
          status: 'ACTIVE',
          createdAt: '2026-02-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          id: 'm-3',
          nickname: '已离开',
          role: 'MEMBER',
          status: 'REVOKED',
          createdAt: '2026-03-01T00:00:00.000Z',
          revokedAt: '2026-03-02T00:00:00.000Z',
        },
      ],
    });
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    expect(isHidden(harness, 'householdOwnerPanel')).toBe(false);
    expect(isHidden(harness, 'householdMemberPanel')).toBe(true);
    expect(isHidden(harness, 'google2RestoreButton')).toBe(false);
    expect(harness.get('householdMemberList').children).toHaveLength(3);
    expect(harness.get('householdMemberList').textContent).toContain(
      '<img src=x onerror=alert(1)>',
    );

    const revokeButtons = allNodes(harness.get('householdMemberList')).filter(
      (node) => node.tagName === 'BUTTON',
    );
    expect(revokeButtons).toHaveLength(1);
    revokeButtons[0]!.click();
    expect(isHidden(harness, 'modalHouseholdConfirm')).toBe(false);
    expect(text('householdConfirmMessage', harness)).toContain('<img src=x onerror=alert(1)>');
    harness.get('householdConfirmAccept').click();
    await flush();
    expect(harness.host.revokeMember).toHaveBeenCalledWith('m-2');

    await harness.adapter.createInvite();
    expect(harness.host.createInvite).toHaveBeenCalledTimes(1);
    const share = text('householdInviteShare', harness);
    expect(share).toContain(ORIGIN);
    expect(share).toContain('ABC123');
    expect(share).toContain('2026');
    expect(isHidden(harness, 'householdInviteCopy')).toBe(false);
    expect(harness.clipboardWrite).toHaveBeenCalledWith(share);
  });

  it('同步元数据展示当前代际与自动留底名称', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.status.epoch = 3;
    harness.status.latestSafetyBackup = 'dafan-epoch-2-to-3.zip';
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();
    const meta = text('householdSyncMeta', harness);
    expect(meta).toContain('代际 v3');
    expect(meta).toContain('已自动留底：dafan-epoch-2-to-3.zip');
  });

  it('普通成员隐藏馆主能力与全库恢复，主动退家不触发被踢提示', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    harness.status.role = 'MEMBER';
    harness.status.memberId = 'm-2';
    harness.identity.role = 'MEMBER';
    harness.identity.memberId = 'm-2';
    harness.identity.nickname = '小李';
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    expect(isHidden(harness, 'householdOwnerPanel')).toBe(true);
    expect(isHidden(harness, 'householdMemberPanel')).toBe(false);
    expect(isHidden(harness, 'google2RestoreButton')).toBe(true);

    harness.adapter.leaveHousehold();
    expect(isHidden(harness, 'modalHouseholdOverwrite')).toBe(false);
    expect(text('householdOverwriteTitle', harness)).toBe('退出家庭并清理本机');
    expect(text('householdOverwriteConfirm', harness)).toBe('确认退出并清理');
    harness.get('householdOverwriteCancel').click();
    expect(harness.host.leaveAndWipe).not.toHaveBeenCalled();

    const removedCallsBefore = harness.host.consumeRemovedNotice.mock.calls.length;
    harness.adapter.leaveHousehold();
    harness.get('householdOverwriteConfirm').click();
    await flush();
    expect(harness.host.leaveAndWipe).toHaveBeenCalledTimes(1);
    expect(harness.host.consumeRemovedNotice.mock.calls.length).toBe(removedCallsBefore);
    expect(isHidden(harness, 'modalHouseholdRemoved')).toBe(true);
    expect(isHidden(harness, 'householdBound')).toBe(true);
    expect(isHidden(harness, 'householdUnbound')).toBe(false);
  });
});

describe('冲突与被踢提示', () => {
  it('排餐冲突保留为文本，改选与确认替换分别工作', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    const modalOpen = vi.fn(async () => true);
    harness.window.BentoModal = { open: modalOpen, close: vi.fn(), currentOpen: null };
    const reload = vi.fn(async () => undefined);
    const winner = {
      id: 'winner-1',
      version: 4,
      planDate: '2026-12-02',
      mealType: 'LUNCH',
      dinerCount: 1,
      status: 'PLANNED',
      notes: null,
      time: '12:30',
      title: '对方计划',
      subtext: null,
      icon: '🍱',
      items: [
        {
          itemType: 'STORE',
          mealRole: null,
          recipeId: null,
          storeId: 's1',
          customName: null,
          sortOrder: 0,
          recipe: null,
          store: { id: 's1', name: '云端胜出店' },
        },
      ],
      diners: [],
    };
    harness.window.BentoService = {
      plans: {
        reload,
        getById: vi.fn(() => winner),
      },
    };
    harness.fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { id: 'winner-1', version: 5 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    const detail: PlanConflictDetail = {
      planId: 'winner-1',
      winner: {
        id: 'winner-1',
        version: 4,
        planDate: '2026-12-02',
        mealType: 'LUNCH',
        title: `<img src=x onerror=alert(1)>`,
      },
      claimedPlan: {
        id: 'local-1',
        planDate: '2026-12-02',
        mealType: 'LUNCH',
        title: `<img src=x onerror=alert(1)>`,
        dinerCount: 2,
        status: 'PLANNED',
        notes: null,
        time: '12:30',
        subtext: null,
        icon: '🍱',
        items: [
          {
            itemType: 'RECIPE',
            mealRole: null,
            recipeId: 'r1',
            storeId: null,
            customName: null,
            sortOrder: 0,
            recipe: { id: 'r1', name: '红烧肉' },
            store: null,
          },
        ],
        diners: [{ id: 'd1' }],
      },
    };

    const emit = vi.fn();
    harness.window.BentoBus = { emit };
    harness.adapter.handlePlanConflict(detail);
    expect(isHidden(harness, 'householdConflictBar')).toBe(false);
    expect(text('householdConflictText', harness)).toContain('<img src=x onerror=alert(1)>');
    expect(harness.toast).toHaveBeenCalledWith(
      '检测到排餐冲突，请选择改选其他餐次或确认替换',
      'warning',
    );
    expect(
      harness.adapter.deriveSyncBadge(harness.status, harness.adapter.getConflictState()).text,
    ).toBe('存在未处理冲突');

    harness.get('householdConflictReselect').click();
    expect(modalOpen).toHaveBeenCalledWith('planPicker', {
      targetType: 'recipe',
      targetId: 'r1',
      targetName: '红烧肉',
      channel: 'cook',
    });
    expect(isHidden(harness, 'householdConflictBar')).toBe(true);

    harness.adapter.handlePlanConflict(detail);
    harness.get('householdConflictReplace').click();
    await flush();
    await flush();
    expect(reload).toHaveBeenCalled();
    const putCall = harness.fetchMock.mock.calls.find(([input, init]) => {
      const url = String(input);
      return url.endsWith('/api/v1/plans/winner-1') && init?.method === 'PUT';
    });
    expect(putCall).toBeDefined();
    const body = JSON.parse(String(putCall?.[1]?.body));
    expect(body).toMatchObject({
      version: 4,
      planDate: '2026-12-02',
      mealType: 'LUNCH',
      dinerCount: 2,
      items: [
        {
          itemType: 'RECIPE',
          recipeId: 'r1',
          storeId: null,
          customName: null,
          sortOrder: 0,
        },
      ],
      dinerIds: ['d1'],
    });
    expect(harness.host.pushNow).toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('dashboard:dirty');
    expect(isHidden(harness, 'householdConflictBar')).toBe(true);
    expect(
      harness.adapter.deriveSyncBadge(harness.status, harness.adapter.getConflictState()).text,
    ).toBe('已同步');
  });

  it('本机 RECIPE 覆盖云端 STORE 时真实 PUT /api/v1/plans/:id 返回 200 且字段不污染', async () => {
    const now = () => new Date('2026-12-02T04:00:00.000Z');
    const database = await openDatabase({
      driver: createNodeSqliteDriver({ path: ':memory:' }),
      now,
    });
    const security = createMemoryAppSecurity(() => now().getTime());
    const pinSession = createPinSession(security, () => now().getTime());
    const settings = createSettingsService(async () => database, pinSession, now);
    await settings.initialize();
    const router = createLocalApiRouter({
      now,
      isPinTokenValid: pinSession.isValid,
      async readGateState() {
        const state = await security.getGateState();
        return { pinRequired: state.pinRequired, pendingWipe: state.lockedPendingWipe };
      },
    });
    registerDomainRoutes(router, async () => database, settings);
    try {
      const stamp = now().toISOString();
      await database.withWriteTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO "Recipe" ("id","name","version","createdAt","updatedAt") VALUES ('r1','本机红烧肉',1,?,?)`,
          [stamp, stamp],
        );
        await tx.run(
          `INSERT INTO "Store" ("id","name","version","createdAt","updatedAt") VALUES ('s1','云端胜出店',1,?,?)`,
          [stamp, stamp],
        );
      });
      const created = await router.handle(
        new Request('https://localhost/api/v1/plans', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            planDate: '2026-12-02',
            mealType: 'LUNCH',
            dinerCount: 1,
            status: 'PLANNED',
            notes: null,
            time: '12:30',
            title: null,
            subtext: null,
            icon: null,
            items: [
              {
                itemType: 'STORE',
                mealRole: null,
                recipeId: null,
                storeId: 's1',
                customName: null,
                sortOrder: 0,
              },
            ],
            dinerIds: [],
          }),
        }),
      );
      expect(created.status).toBe(201);
      const winner = (await created.json()).data as Record<string, unknown> & {
        id: string;
        version: number;
      };

      const harness = loadAdapter(createMiniDocument());
      harness.window.DafanHouseholdSync = harness.host;
      harness.window.BentoService = {
        plans: {
          reload: vi.fn(async () => undefined),
          getById: vi.fn(() => winner),
        },
      };
      let putStatus = 0;
      harness.fetchMock.mockImplementation(async (input, init) => {
        const href = new URL(String(input), 'https://localhost').href;
        const response = await router.handle(
          new Request(href, {
            method: init?.method ?? 'GET',
            headers: init?.headers,
            body: init?.body,
          }),
        );
        if (init?.method === 'PUT' && href.includes(`/api/v1/plans/${winner.id}`)) {
          putStatus = response.status;
        }
        return response;
      });
      harness.adapter.wireHouseholdSettings();
      await harness.adapter.refreshHousehold();

      harness.adapter.handlePlanConflict({
        planId: winner.id,
        winner: {
          id: winner.id,
          version: winner.version,
          planDate: '2026-12-02',
          mealType: 'LUNCH',
          title: null,
          subtext: null,
        },
        claimedPlan: {
          planDate: '2026-12-02',
          mealType: 'LUNCH',
          title: '本机红烧肉',
          dinerCount: 1,
          status: 'PLANNED',
          notes: null,
          time: '12:30',
          subtext: null,
          icon: null,
          items: [
            {
              itemType: 'RECIPE',
              mealRole: null,
              recipeId: 'r1',
              storeId: null,
              customName: null,
              sortOrder: 0,
              recipe: { id: 'r1', name: '本机红烧肉' },
              store: null,
            },
          ],
          diners: [],
        },
      });
      harness.get('householdConflictReplace').click();
      for (let attempt = 0; attempt < 100 && putStatus === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(putStatus).toBe(200);
      expect(harness.toast).toHaveBeenCalledWith('已用本机安排替换云端冲突计划', 'success');
      const items = await database.query<{
        itemType: string;
        recipeId: string | null;
        storeId: string | null;
        customName: string | null;
      }>(
        `SELECT "itemType","recipeId","storeId","customName" FROM "MealPlanItem" WHERE "mealPlanId" = ?`,
        [winner.id],
      );
      expect(items).toEqual([
        { itemType: 'RECIPE', recipeId: 'r1', storeId: null, customName: null },
      ]);
    } finally {
      await database.close();
    }
  });

  it('winner.title 为空时异步刷新真实胜出菜名，绝不回退本机菜名', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    const winnerPlan = {
      id: 'winner-1',
      version: 4,
      date: '2026-12-02',
      slot: '午餐',
      title: null,
      targetType: 'recipe',
      targetId: 'r9',
      items: [
        {
          itemType: 'RECIPE',
          recipeId: 'r9',
          storeId: null,
          customName: null,
          sortOrder: 0,
          recipe: { id: 'r9', name: '胜出红烧肉' },
          store: null,
        },
      ],
      diners: [],
    };
    const reload = vi.fn(async () => undefined);
    harness.window.BentoService = {
      plans: { reload, getById: vi.fn(() => winnerPlan) },
    };
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    harness.adapter.handlePlanConflict({
      planId: 'winner-1',
      winner: {
        id: 'winner-1',
        version: 4,
        planDate: '2026-12-02',
        mealType: 'LUNCH',
        title: null,
        subtext: null,
      },
      claimedPlan: {
        title: '本机红绕肉',
        planDate: '2026-12-02',
        mealType: 'LUNCH',
      },
    });
    expect(text('householdConflictText', harness)).not.toContain('本机红绕肉');
    expect(text('householdConflictText', harness)).toContain('其他餐品');
    await flush();
    expect(reload).toHaveBeenCalled();
    expect(text('householdConflictText', harness)).toContain('胜出红烧肉');
  });

  it('食材超扣刷新库存、自动打开详情，关闭详情后才解除阻塞', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    const reload = vi.fn(async () => undefined);
    const open = vi.fn(async () => {
      modal.currentOpen = 'ingredientDetail';
      return true;
    });
    const close = vi.fn(() => {
      modal.currentOpen = null;
      return true;
    });
    const modal = { currentOpen: null as string | null, open, close };
    harness.window.BentoModal = modal;
    harness.window.BentoService = { pantry: { reload } };
    harness.adapter.wireHouseholdSettings();
    await harness.adapter.refreshHousehold();

    await harness.adapter.handleIngredientConflict({ ingredientId: 'ing-1' });
    expect(reload).toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith('ingredientDetail', 'ing-1');
    expect(harness.toast).toHaveBeenCalledWith('库存超扣已按云端回滚，本地扣减未生效', 'warning');
    expect(
      harness.adapter.deriveSyncBadge(harness.status, harness.adapter.getConflictState()).text,
    ).toBe('存在未处理冲突');

    modal.close();
    expect(
      harness.adapter.deriveSyncBadge(harness.status, harness.adapter.getConflictState()).text,
    ).toBe('已同步');
  });

  it('被移出提示只在物理擦除完成后消费一次，主动退家路径不弹', async () => {
    const harness = loadAdapter(createMiniDocument());
    harness.window.DafanHouseholdSync = harness.host;
    const notice = {
      version: 1,
      householdId: 'hh-1',
      memberId: 'm-1',
      wipedAt: '2026-12-02T04:00:00.000Z',
    };
    harness.host.consumeRemovedNotice.mockResolvedValueOnce(notice);
    harness.adapter.wireHouseholdSettings();
    await flush();
    expect(isHidden(harness, 'modalHouseholdRemoved')).toBe(false);
    expect(text('householdRemovedMessage', harness)).toContain(
      '你已被馆主移出家庭空间，本机家庭数据已清理',
    );
    expect(harness.host.consumeRemovedNotice).toHaveBeenCalledTimes(1);

    await harness.adapter.consumeRemovedNotice();
    expect(harness.host.consumeRemovedNotice).toHaveBeenCalledTimes(1);

    harness.get('householdRemovedClose').click();
    expect(isHidden(harness, 'modalHouseholdRemoved')).toBe(true);
  });
});

describe('静态安全与契约', () => {
  it('index.html 保留既有四行设置，并包含新面板/深色规则', () => {
    const html = readFileSync(resolve(import.meta.dirname, '..', 'index.html'), 'utf8');
    for (const title of ['外观主题', '食用者忌口偏好', '🔒 本地 PIN 保护', '数据备份与导出']) {
      expect(html).toContain(title);
    }
    for (const id of [
      'google2RestoreButton',
      'google2RestoreFile',
      'householdSyncCard',
      'householdConflictBar',
      'modalHouseholdOverwrite',
      'modalHouseholdConfirm',
      'modalHouseholdRemoved',
      'householdRemovedMessage',
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('html[data-theme="dark"] .household-badge-ok');
    expect(html).toContain('html[data-theme="dark"] .household-conflict-bar');
    expect(html).toContain('html[data-theme="dark"] #modalHouseholdOverwrite .modal-dialog');
    expect(html).toContain('maxlength="2048"');
    expect(html).toMatch(/id="householdOwnerNickname"[^>]*maxlength="128"/);
    expect(html).toMatch(/id="householdJoinNickname"[^>]*maxlength="128"/);
    expect(html).toContain('placeholder="https://your-worker.workers.dev"');
    const settingsStart = html.indexOf('id="page-settings"');
    const sectionStart = html.lastIndexOf('<section', settingsStart);
    const barIndex = html.indexOf('id="householdConflictBar"');
    expect(barIndex).toBeGreaterThanOrEqual(0);
    expect(barIndex).toBeLessThan(sectionStart);
    expect(html).toContain('household-conflict-global');
    const external = [...html.matchAll(/https?:\/\/[^\s"'`)<>]+/g)]
      .map((match) => match[0])
      .filter(
        (url) => !url.startsWith('http://www.w3.org/') && url !== 'https://your-worker.workers.dev',
      );
    expect(external).toEqual([]);
  });

  it('adapter 不暴露敏感字段，新增代码不做 HTML 字符串拼接', () => {
    const harness = loadAdapter(createMiniDocument());
    const keys = Object.keys(harness.adapter);
    for (const forbidden of ['token', 'memberToken', 'engine', 'http', 'host']) {
      expect(keys).not.toContain(forbidden);
    }
    expect(JSON.stringify(keys)).not.toContain('memberToken');
    const source = readFileSync(ADAPTER_PATH, 'utf8');
    expect(source).not.toMatch(/\.(innerHTML|outerHTML)\s*=/);
    expect(source).not.toContain('insertAdjacentHTML(');
    expect(source).not.toContain('document.write(');
  });
});
