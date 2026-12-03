import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLAN_CHANNEL_ID,
  PLAN_NOTIFICATION_ID_BASE,
  TIMER_CHANNEL_ID,
  TIMER_NOTIFICATION_ID_BASE,
  createNotificationScheduler,
  planNotificationId,
  timerNotificationId,
  timerNotificationSuppressedByForeground,
  type LocalNotificationsBridge,
  type NotificationPermissionState,
} from '../src/native/notifications.js';

function createFakeBridge(): LocalNotificationsBridge & {
  scheduled: Array<{ id: number; channelId: string; sound?: string; allowWhileIdle?: boolean }>;
  pending: Array<{ id: number }>;
  delivered: Array<{ id: number }>;
  scheduleCalls: number;
} {
  const state = {
    scheduled: [] as Array<{
      id: number;
      channelId: string;
      sound?: string;
      allowWhileIdle?: boolean;
    }>,
    pending: [] as Array<{ id: number }>,
    delivered: [] as Array<{ id: number }>,
    scheduleCalls: 0,
  };
  const bridge: LocalNotificationsBridge & typeof state = {
    ...state,
    async checkPermissions(): Promise<NotificationPermissionState> {
      return { display: 'granted' };
    },
    async requestPermissions(): Promise<NotificationPermissionState> {
      return { display: 'granted' };
    },
    async createChannel() {},
    async schedule(options) {
      state.scheduleCalls += 1;
      for (const notification of options.notifications) {
        state.scheduled.push({
          id: notification.id,
          channelId: notification.channelId,
          sound: notification.sound,
          allowWhileIdle: notification.schedule.allowWhileIdle,
        });
        state.pending.push({ id: notification.id });
      }
    },
    async cancel(options) {
      const ids = new Set(options.notifications.map((n) => n.id));
      const keep = state.pending.filter((n) => !ids.has(n.id));
      state.pending.length = 0;
      state.pending.push(...keep);
    },
    async getPending() {
      return { notifications: [...state.pending] };
    },
    async getDeliveredNotifications() {
      return { notifications: [...state.delivered] };
    },
    async removeDeliveredNotifications(options) {
      const ids = new Set(options.notifications.map((n) => n.id));
      const keep = state.delivered.filter((n) => !ids.has(n.id));
      state.delivered.length = 0;
      state.delivered.push(...keep);
    },
    async removeAllDeliveredNotifications() {
      state.delivered.length = 0;
    },
  };
  return bridge;
}

function createScheduler(
  bridge: LocalNotificationsBridge,
  overrides: Record<string, unknown> = {},
) {
  return createNotificationScheduler({
    bridge,
    now: () => 10_000,
    appVisible: () => true,
    ...overrides,
  });
}

describe('通知 ID 稳定性与范围', () => {
  it('timerNotificationId 稳定且落在 100000..899999', () => {
    const id = timerNotificationId('step-1');
    expect(id).toBe(timerNotificationId('step-1'));
    expect(Number.isInteger(id)).toBe(true);
    expect(id).toBeGreaterThanOrEqual(TIMER_NOTIFICATION_ID_BASE);
    expect(id).toBeLessThan(900_000);
    expect(id).toBeLessThan(2 ** 31 - 1);
  });

  it('planNotificationId 稳定且落在 1000000..1999999，与 timer 空间不重叠', () => {
    const id = planNotificationId('plan-1');
    expect(id).toBe(planNotificationId('plan-1'));
    expect(id).toBeGreaterThanOrEqual(PLAN_NOTIFICATION_ID_BASE);
    expect(id).toBeLessThan(2_000_000);
    expect(id).toBeLessThan(2 ** 31 - 1);
    for (let i = 0; i < 200; i += 1) {
      expect(timerNotificationId(`k${i}`)).toBeLessThan(PLAN_NOTIFICATION_ID_BASE);
    }
  });

  it('相同 key 不同前缀不碰撞；不同 key 大概率不同 ID', () => {
    const samples = new Set<string>();
    for (let i = 0; i < 50; i += 1) samples.add(String(timerNotificationId(`s${i}`)));
    expect(samples.size).toBeGreaterThan(40);
  });

  it('空 stepKey/planId 抛 Error', () => {
    expect(() => timerNotificationId('')).toThrow();
    expect(() => planNotificationId('')).toThrow();
  });
});

describe('initialize', () => {
  let bridge: ReturnType<typeof createFakeBridge>;

  beforeEach(() => {
    bridge = createFakeBridge();
  });

  it('创建 timer 与 plan 两个渠道，参数正确', async () => {
    const createChannel = vi.spyOn(bridge, 'createChannel');
    const scheduler = createScheduler(bridge);
    const result = await scheduler.initialize();
    expect(result).toEqual({ permissionGranted: true });
    expect(createChannel).toHaveBeenCalledTimes(2);
    expect(createChannel).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        id: TIMER_CHANNEL_ID,
        name: '做菜计时提醒',
        importance: 5,
        sound: 'timer_alarm',
        vibration: true,
        lights: true,
      }),
    );
    expect(createChannel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        id: PLAN_CHANNEL_ID,
        name: '排餐提醒',
        importance: 4,
        vibration: true,
      }),
    );
  });

  it('display=prompt 时请求权限；granted 时不请求', async () => {
    const promptBridge = createFakeBridge();
    vi.spyOn(promptBridge, 'checkPermissions').mockResolvedValue({ display: 'prompt' });
    const request = vi
      .spyOn(promptBridge, 'requestPermissions')
      .mockResolvedValue({ display: 'granted' });
    const scheduler = createScheduler(promptBridge);
    const result = await scheduler.initialize();
    expect(result).toEqual({ permissionGranted: true });
    expect(request).toHaveBeenCalledTimes(1);

    const grantedBridge = createFakeBridge();
    const grantedRequest = vi.spyOn(grantedBridge, 'requestPermissions');
    const grantedScheduler = createScheduler(grantedBridge);
    expect(await grantedScheduler.initialize()).toEqual({ permissionGranted: true });
    expect(grantedRequest).not.toHaveBeenCalled();
  });

  it('拒绝后返回 granted=false；渠道创建异常吞掉不抛', async () => {
    const deniedBridge = createFakeBridge();
    vi.spyOn(deniedBridge, 'checkPermissions').mockResolvedValue({ display: 'denied' });
    const deniedScheduler = createScheduler(deniedBridge);
    expect(await deniedScheduler.initialize()).toEqual({ permissionGranted: false });

    const brokenBridge = createFakeBridge();
    vi.spyOn(brokenBridge, 'createChannel').mockRejectedValue(new Error('channel failure'));
    const brokenScheduler = createScheduler(brokenBridge);
    expect(await brokenScheduler.initialize()).toEqual({ permissionGranted: false });
  });
});

describe('scheduleStepTimer / cancelStepTimer', () => {
  it('参数正确：id、channelId、sound、allowWhileIdle、Date', async () => {
    const bridge = createFakeBridge();
    const scheduler = createScheduler(bridge);
    const ok = await scheduler.scheduleStepTimer({
      stepKey: 'step-a',
      endTime: 20_000,
      title: '计时',
      body: '已完成',
    });
    expect(ok).toBe(true);
    expect(bridge.scheduled).toEqual([
      {
        id: timerNotificationId('step-a'),
        channelId: TIMER_CHANNEL_ID,
        sound: 'timer_alarm',
        allowWhileIdle: true,
      },
    ]);
  });

  it('schedule.at 是对应 endTime 的 Date', async () => {
    const schedule = vi.fn().mockResolvedValue(undefined);
    const bridge = createFakeBridge();
    vi.spyOn(bridge, 'schedule').mockImplementation(schedule);
    const scheduler = createScheduler(bridge);
    await scheduler.scheduleStepTimer({
      stepKey: 'step-a',
      endTime: 123_456,
      title: 't',
      body: 'b',
    });
    const notification = schedule.mock.calls[0][0].notifications[0];
    expect(notification.schedule.at).toEqual(new Date(123_456));
  });

  it('endTime <= now 直接返回 false 且不调用 schedule', async () => {
    const bridge = createFakeBridge();
    const schedule = vi.spyOn(bridge, 'schedule');
    const scheduler = createScheduler(bridge);
    expect(
      await scheduler.scheduleStepTimer({ stepKey: 's', endTime: 10_000, title: '', body: '' }),
    ).toBe(false);
    expect(
      await scheduler.scheduleStepTimer({ stepKey: 's', endTime: 9_999, title: '', body: '' }),
    ).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('首次失败后去掉 allowWhileIdle 重试一次；两次均失败返回 false 不抛', async () => {
    const schedule = vi
      .fn<(options: { notifications: unknown[] }) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first attempt failed'))
      .mockRejectedValueOnce(new Error('retry failed'));
    const bridge = createFakeBridge();
    vi.spyOn(bridge, 'schedule').mockImplementation(schedule);
    const scheduler = createScheduler(bridge);
    const ok = await scheduler.scheduleStepTimer({
      stepKey: 'retry-step',
      endTime: 20_000,
      title: '',
      body: '',
    });
    expect(ok).toBe(false);
    expect(schedule).toHaveBeenCalledTimes(2);
    const first = schedule.mock.calls[0][0].notifications[0];
    const second = schedule.mock.calls[1][0].notifications[0];
    expect(first).toHaveProperty('schedule.allowWhileIdle', true);
    expect(second).not.toHaveProperty('schedule.allowWhileIdle');
  });

  it('重试成功返回 true', async () => {
    const schedule = vi
      .fn<(options: { notifications: unknown[] }) => Promise<void>>()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(undefined);
    const bridge = createFakeBridge();
    vi.spyOn(bridge, 'schedule').mockImplementation(schedule);
    const scheduler = createScheduler(bridge);
    expect(
      await scheduler.scheduleStepTimer({ stepKey: 'r', endTime: 20_000, title: '', body: '' }),
    ).toBe(true);
  });

  it('cancelStepTimer 同时清 pending 与 delivered，异常吞掉', async () => {
    const bridge = createFakeBridge();
    const scheduler = createScheduler(bridge);
    await scheduler.scheduleStepTimer({ stepKey: 'step-x', endTime: 20_000, title: '', body: '' });
    bridge.delivered.push({ id: timerNotificationId('step-x') });
    await scheduler.cancelStepTimer('step-x');
    expect(bridge.pending).toEqual([]);
    expect(bridge.delivered).toEqual([]);

    const brokenBridge = createFakeBridge();
    vi.spyOn(brokenBridge, 'cancel').mockRejectedValue(new Error('cancel failure'));
    const brokenScheduler = createScheduler(brokenBridge);
    await expect(brokenScheduler.cancelStepTimer('any')).resolves.toBeUndefined();
  });

  it('权限被拒不阻塞 schedule，且 schedule 失败 fail-soft 不抛', async () => {
    const bridge = createFakeBridge();
    vi.spyOn(bridge, 'checkPermissions').mockResolvedValue({ display: 'denied' });
    const scheduler = createScheduler(bridge);
    expect(await scheduler.initialize()).toEqual({ permissionGranted: false });
    expect(
      await scheduler.scheduleStepTimer({ stepKey: 's', endTime: 20_000, title: '', body: '' }),
    ).toBe(true);

    const failingBridge = createFakeBridge();
    vi.spyOn(failingBridge, 'schedule').mockRejectedValue(new Error('no permission'));
    const failingScheduler = createScheduler(failingBridge);
    expect(
      await failingScheduler.scheduleStepTimer({
        stepKey: 's',
        endTime: 20_000,
        title: '',
        body: '',
      }),
    ).toBe(false);
  });
});

describe('schedulePlanReminder / cancelPlanReminder', () => {
  it('使用 PLAN_CHANNEL_ID 且无 sound', async () => {
    const bridge = createFakeBridge();
    const scheduler = createScheduler(bridge);
    const ok = await scheduler.schedulePlanReminder({
      planId: 'p1',
      triggerAt: 20_000,
      title: '排餐',
      body: '提醒',
    });
    expect(ok).toBe(true);
    expect(bridge.scheduled).toEqual([
      {
        id: planNotificationId('p1'),
        channelId: PLAN_CHANNEL_ID,
        sound: undefined,
        allowWhileIdle: true,
      },
    ]);
  });

  it('triggerAt <= now 返回 false', async () => {
    const bridge = createFakeBridge();
    const schedule = vi.spyOn(bridge, 'schedule');
    const scheduler = createScheduler(bridge);
    expect(
      await scheduler.schedulePlanReminder({ planId: 'p', triggerAt: 10_000, title: '', body: '' }),
    ).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('cancelPlanReminder 清 pending + delivered', async () => {
    const bridge = createFakeBridge();
    const scheduler = createScheduler(bridge);
    await scheduler.schedulePlanReminder({ planId: 'p2', triggerAt: 20_000, title: '', body: '' });
    bridge.delivered.push({ id: planNotificationId('p2') });
    await scheduler.cancelPlanReminder('p2');
    expect(bridge.pending).toEqual([]);
    expect(bridge.delivered).toEqual([]);
  });
});

describe('syncPlanReminders', () => {
  it('新增、更新同 ID、取消 stale（含 knownPlanIds）', async () => {
    const bridge = createFakeBridge();
    const scheduler = createScheduler(bridge);

    // 第一轮：记录 p1、p2。
    await scheduler.syncPlanReminders([
      { planId: 'p1', triggerAt: 20_000, title: '', body: '' },
      { planId: 'p2', triggerAt: 30_000, title: '', body: '' },
    ]);
    expect(bridge.pending.map((n) => n.id)).toEqual([
      planNotificationId('p1'),
      planNotificationId('p2'),
    ]);

    // 第二轮：p1 更新（同 ID 覆盖），p2 消失被取消，p3 新增；knownPlanIds 中的 p4 也被取消。
    const cancel = vi.spyOn(bridge, 'cancel');
    await scheduler.syncPlanReminders(
      [
        { planId: 'p1', triggerAt: 40_000, title: '新标题', body: '' },
        { planId: 'p3', triggerAt: 50_000, title: '', body: '' },
      ],
      { knownPlanIds: ['p4'] },
    );
    const canceledIds = cancel.mock.calls.flatMap((call) => call[0].notifications.map((n) => n.id));
    expect(canceledIds).toContain(planNotificationId('p2'));
    expect(canceledIds).toContain(planNotificationId('p4'));
    expect(bridge.pending.map((n) => n.id)).toEqual(
      expect.arrayContaining([planNotificationId('p1'), planNotificationId('p3')]),
    );
  });

  it('过期提醒（triggerAt <= now）不进入期望集合', async () => {
    const bridge = createFakeBridge();
    const schedule = vi.spyOn(bridge, 'schedule');
    const scheduler = createScheduler(bridge);
    await scheduler.syncPlanReminders([
      { planId: 'p-old', triggerAt: 10_000, title: '', body: '' },
    ]);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('跨重启对账：清理插件里残留的 plan 通知，且不碰 timer 空间', async () => {
    const bridge = createFakeBridge();
    // 模拟上一次进程留下的待触发通知：一个已删除的 plan + 一个仍在跑的计时。
    const orphanPlanId = planNotificationId('p-deleted-in-previous-process');
    const timerId = timerNotificationId('recipe_step_0');
    bridge.pending.push({ id: orphanPlanId }, { id: timerId });
    const cancel = vi.spyOn(bridge, 'cancel');

    const scheduler = createScheduler(bridge);
    await scheduler.syncPlanReminders([
      { planId: 'p-live', triggerAt: 20_000, title: '', body: '' },
    ]);

    const canceledIds = cancel.mock.calls.flatMap((call) => call[0].notifications.map((n) => n.id));
    expect(canceledIds).toContain(orphanPlanId);
    expect(canceledIds).not.toContain(timerId);
    expect(bridge.pending.map((n) => n.id)).toEqual(
      expect.arrayContaining([timerId, planNotificationId('p-live')]),
    );
  });

  it('单条失败不中断其它项', async () => {
    const bridge = createFakeBridge();
    const originalSchedule = bridge.schedule.bind(bridge);
    vi.spyOn(bridge, 'schedule').mockImplementation(async (options) => {
      const failingId = planNotificationId('p-bad');
      if (options.notifications.some((n) => n.id === failingId)) {
        throw new Error('single failure');
      }
      await originalSchedule(options);
    });
    const scheduler = createScheduler(bridge);
    await expect(
      scheduler.syncPlanReminders([
        { planId: 'p-bad', triggerAt: 20_000, title: '', body: '' },
        { planId: 'p-good', triggerAt: 30_000, title: '', body: '' },
      ]),
    ).resolves.toBeUndefined();
    expect(bridge.pending.map((n) => n.id)).toEqual([planNotificationId('p-good')]);
  });
});

describe('cancelAll / shouldPlayPageAlarm / 前台抑制', () => {
  it('cancelAll 清空全部 pending 与 delivered，异常吞掉', async () => {
    const bridge = createFakeBridge();
    const scheduler = createScheduler(bridge);
    await scheduler.scheduleStepTimer({ stepKey: 's1', endTime: 20_000, title: '', body: '' });
    await scheduler.schedulePlanReminder({ planId: 'p1', triggerAt: 30_000, title: '', body: '' });
    bridge.delivered.push({ id: timerNotificationId('s1') });
    await scheduler.cancelAll();
    expect(bridge.pending).toEqual([]);
    expect(bridge.delivered).toEqual([]);

    const brokenBridge = createFakeBridge();
    vi.spyOn(brokenBridge, 'getPending').mockRejectedValue(new Error('pending failure'));
    const brokenScheduler = createScheduler(brokenBridge);
    await expect(brokenScheduler.cancelAll()).resolves.toBeUndefined();
  });

  it('shouldPlayPageAlarm 直接透传 appVisible', () => {
    const bridge = createFakeBridge();
    let visible = true;
    const scheduler = createScheduler(bridge, { appVisible: () => visible });
    expect(scheduler.shouldPlayPageAlarm()).toBe(true);
    visible = false;
    expect(scheduler.shouldPlayPageAlarm()).toBe(false);
  });

  it('timerNotificationSuppressedByForeground 真值表', () => {
    expect(
      timerNotificationSuppressedByForeground({ appVisible: true, pageAlarmPlaying: true }),
    ).toBe(true);
    expect(
      timerNotificationSuppressedByForeground({ appVisible: true, pageAlarmPlaying: false }),
    ).toBe(false);
    expect(
      timerNotificationSuppressedByForeground({ appVisible: false, pageAlarmPlaying: true }),
    ).toBe(false);
    expect(
      timerNotificationSuppressedByForeground({ appVisible: false, pageAlarmPlaying: false }),
    ).toBe(false);
  });
});
