import { describe, expect, it, vi } from 'vitest';

import type { SyncStatusSnapshot } from '../src/sync/events.js';

/**
 * 受控宿主接口 `window.DafanHouseholdSync` 的暴露面。
 *
 * 要求：只列业务动作与只读状态，绝不导出 member token、裸 engine 或 http 客户端；一次性被移出提示
 * 通过 `consumeRemovedNotice()` 读取，且只出现一次。
 */

const EXPECTED_METHODS = [
  'initOwner',
  'recoverOwner',
  'join',
  'leave',
  'pushNow',
  'pullNow',
  'status',
  'getMe',
  'listMembers',
  'createInvite',
  'revokeMember',
  'leaveAndWipe',
  'consumeRemovedNotice',
];

const status: SyncStatusSnapshot = {
  phase: 'ok',
  bound: true,
  householdId: 'hh-1',
  memberId: 'm-1',
  role: 'MEMBER',
  epoch: 1,
  lastSeq: 7,
  pendingOperations: 0,
  latestSafetyBackup: null,
  lastError: null,
  lastSyncedAt: '2026-03-04T05:06:07.000Z',
  cloudOrigin: 'https://cloud.example',
  pendingInitialUpload: false,
  pendingImageUploads: 0,
  lastErrorCode: null,
};

function engineStub() {
  return {
    initOwner: vi.fn(async () => ({
      binding: { householdId: 'hh-1', memberId: 'm-1', role: 'OWNER', epoch: 1, token: 'secret' },
      initialized: true,
    })),
    recoverOwner: vi.fn(async () => ({
      binding: { householdId: 'hh-1', memberId: 'm-1', role: 'OWNER', epoch: 2, token: 'secret' },
      initialized: false,
    })),
    join: vi.fn(async () => ({
      binding: { householdId: 'hh-1', memberId: 'm-2', role: 'MEMBER', epoch: 2, token: 'secret' },
      initialized: false,
    })),
    leave: vi.fn(async () => undefined),
    pushNow: vi.fn(async () => undefined),
    pullNow: vi.fn(async () => undefined),
    status: vi.fn(async () => status),
    http: { request: vi.fn<(path: string) => Promise<unknown>>(async () => ({})) },
    start: vi.fn(),
    stop: vi.fn(),
    wake: vi.fn(async () => undefined),
  };
}

async function loadBootstrap(engine: ReturnType<typeof engineStub>) {
  vi.resetModules();
  const notice = {
    version: 1,
    householdId: 'hh-1',
    memberId: 'm-1',
    wipedAt: '2026-03-04T05:06:07.000Z',
  };
  const noticeQueue: unknown[] = [{ ...notice }];
  const gate = { lockedPendingWipe: false, pinRequired: false, pinUnlocked: false };
  const gateWrites: Partial<typeof gate>[] = [];
  const security = {
    async getGateState() {
      return { ...gate };
    },
    async setGateState(update: Partial<typeof gate>) {
      gateWrites.push({ ...update });
      if (update.lockedPendingWipe !== undefined) gate.lockedPendingWipe = update.lockedPendingWipe;
      if (update.pinRequired !== undefined) gate.pinRequired = update.pinRequired;
      if (update.pinUnlocked !== undefined) gate.pinUnlocked = update.pinUnlocked;
      if (gate.lockedPendingWipe || !gate.pinRequired) gate.pinUnlocked = false;
      return { ...gate };
    },
    async getMemberToken() {
      return { memberToken: null };
    },
    setMemberToken: vi.fn(async () => undefined),
    clearMemberToken: vi.fn(async () => undefined),
    purgeLocalData: vi.fn(async () => ({
      complete: true,
      databaseRemoved: true,
      uploadsRemoved: true,
      restoreRemoved: true,
      safetyBackupsRemoved: true,
      failed: [],
    })),
    async getMemberRemovedNotice() {
      return { notice: noticeQueue.length ? noticeQueue[0] : null };
    },
    async consumeMemberRemovedNotice() {
      const next = noticeQueue.shift() ?? null;
      return { notice: next };
    },
    setMemberRemovedNotice: vi.fn(async () => undefined),
    clearWebViewData: vi.fn(async () => ({ cleared: true })),
  };

  vi.doMock('@capacitor/core', () => ({
    Capacitor: { getPlatform: () => 'android' },
    registerPlugin: () => ({}),
  }));
  vi.doMock('@capacitor-community/sqlite', () => ({ CapacitorSQLite: {} }));
  vi.doMock('../src/native/app-security.js', () => ({ appSecurity: security }));
  vi.doMock('../src/sync/engine.js', () => ({
    createSyncEngine: () => engine,
  }));
  vi.doMock('../src/db/index.js', () => ({
    openCapacitorDatabase: async () => ({
      query: async () => [{ pinEnabled: 0 }],
      close: async () => undefined,
    }),
  }));
  vi.doMock('../src/modules/backup/service.js', () => ({
    recoverBackupFiles: async () => undefined,
  }));
  vi.doMock('../src/local-api/sync-cache.js', () => ({
    installSyncCacheRefresh: () => undefined,
  }));

  vi.stubGlobal('window', {});
  const bootstrap = await import('../src/local-api/bootstrap.js');
  return { bootstrap, security, gate, gateWrites };
}

describe('受控家庭同步宿主', () => {
  it('只暴露约定方法，不泄漏 token、engine 或 http', async () => {
    const engine = engineStub();
    const { bootstrap } = await loadBootstrap(engine);

    const host = (globalThis as unknown as { window: { DafanHouseholdSync?: object } }).window
      .DafanHouseholdSync as Record<string, unknown>;
    expect(host).toBeDefined();
    const { DafanHouseholdSync } = (
      globalThis as unknown as { window: { DafanHouseholdSync?: object } }
    ).window;
    expect(DafanHouseholdSync).toBe(bootstrap.householdSyncHost);

    const methods = Object.keys(host).sort();
    expect(methods).toEqual([...EXPECTED_METHODS].sort());
    for (const forbidden of ['token', 'memberToken', 'engine', 'http', 'socket', 'deviceId']) {
      expect(host[forbidden]).toBeUndefined();
    }
    expect(JSON.stringify(Object.keys(host))).not.toContain('token');
  });

  it('绑定类动作只回传身份摘要，不含 member token', async () => {
    const engine = engineStub();
    const { bootstrap } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;

    await expect(
      host.join({ inviteCode: 'invite', nickname: '小周' }, { origin: 'https://cloud.example' }),
    ).resolves.toEqual({ householdId: 'hh-1', memberId: 'm-2', epoch: 2 });
    await expect(
      host.initOwner(
        { bootstrapSecret: 'secret', nickname: '馆主' },
        { origin: 'https://cloud.example' },
      ),
    ).resolves.toEqual({ householdId: 'hh-1', memberId: 'm-1', epoch: 1 });
    // 摘要里绝不能出现云端返回的 token。
    const summaries = [
      await host.recoverOwner({ bootstrapSecret: 'secret' }, { origin: 'https://cloud.example' }),
      await host.status(),
    ];
    expect(JSON.stringify(summaries)).not.toContain('"secret"');
  });

  it('家庭查询与邀请动作走绑定 HTTP 通道', async () => {
    const engine = engineStub();
    engine.http.request.mockImplementation(async (path: string) => {
      if (path === '/api/household/me') {
        return { householdId: 'hh-1', memberId: 'm-1', role: 'MEMBER', epoch: 1, nickname: '小周' };
      }
      if (path === '/api/household/members') {
        return { members: [{ id: 'm-1', nickname: '小周', role: 'MEMBER', status: 'ACTIVE' }] };
      }
      return { inviteCode: 'ABC123', expiresAt: '2026-03-05T00:00:00.000Z' };
    });
    const { bootstrap } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;

    await expect(host.getMe()).resolves.toMatchObject({ householdId: 'hh-1', memberId: 'm-1' });
    await expect(host.listMembers()).resolves.toMatchObject({
      members: [expect.objectContaining({ id: 'm-1' })],
    });
    await expect(host.createInvite()).resolves.toMatchObject({ inviteCode: 'ABC123' });

    expect(engine.http.request).toHaveBeenNthCalledWith(1, '/api/household/me');
    expect(engine.http.request).toHaveBeenNthCalledWith(2, '/api/household/members');
    expect(engine.http.request).toHaveBeenNthCalledWith(3, '/api/household/invites', {
      method: 'POST',
    });
  });

  it('revokeMember 编码路径，空 ID 直接拒绝且不发请求', async () => {
    const engine = engineStub();
    const { bootstrap } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;

    await host.revokeMember(' m 1 ');
    expect(engine.http.request).toHaveBeenCalledWith(
      `/api/household/members/${encodeURIComponent('m 1')}/revoke`,
      { method: 'POST' },
    );

    engine.http.request.mockClear();
    await expect(host.revokeMember('   ')).rejects.toThrow();
    expect(engine.http.request).not.toHaveBeenCalled();
  });

  it('consumeRemovedNotice 读原生一次性提示且只返回一次', async () => {
    const engine = engineStub();
    const { bootstrap } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;

    await expect(host.consumeRemovedNotice()).resolves.toMatchObject({
      householdId: 'hh-1',
      memberId: 'm-1',
    });
    await expect(host.consumeRemovedNotice()).resolves.toBeNull();
    await expect(bootstrap.consumeMemberRemovedNotice()).resolves.toBeNull();
  });

  it('解绑与手动同步直接转交给引擎', async () => {
    const engine = engineStub();
    const { bootstrap } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;

    await host.leave();
    await host.pushNow();
    await host.pullNow();

    expect(engine.leave).toHaveBeenCalledTimes(1);
    expect(engine.pushNow).toHaveBeenCalledTimes(1);
    expect(engine.pullNow).toHaveBeenCalledTimes(1);
  });

  it('leaveAndWipe 停同步、清令牌、双遍擦除、清 WebView、解锁门禁且不写被移出提示', async () => {
    const engine = engineStub();
    const { bootstrap, security, gate, gateWrites } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;

    await host.leaveAndWipe();

    expect(engine.stop).toHaveBeenCalled();
    expect(security.clearMemberToken).toHaveBeenCalledTimes(1);
    expect(security.purgeLocalData).toHaveBeenCalledTimes(2);
    expect(security.clearWebViewData).toHaveBeenCalledTimes(1);
    expect(security.setMemberRemovedNotice).not.toHaveBeenCalled();
    // 门禁最终回到解锁态。
    expect(gateWrites.at(-1)).toEqual({
      lockedPendingWipe: false,
      pinRequired: false,
      pinUnlocked: false,
    });
    expect(gate).toEqual({ lockedPendingWipe: false, pinRequired: false, pinUnlocked: false });
    await expect(host.consumeRemovedNotice()).resolves.toBeNull();
  });

  it('非普通成员调用 leaveAndWipe 直接拒绝且不擦除本机', async () => {
    const engine = engineStub();
    const { bootstrap, security } = await loadBootstrap(engine);
    const host = bootstrap.householdSyncHost!;
    engine.status.mockResolvedValueOnce({ ...status, role: 'OWNER' });

    await expect(host.leaveAndWipe()).rejects.toThrow('仅普通成员可退出家庭并清理本机');
    expect(engine.stop).not.toHaveBeenCalled();
    expect(security.purgeLocalData).not.toHaveBeenCalled();
  });
});
