import { LocalNotifications } from '@capacitor/local-notifications';
import type {
  DeliveredNotificationSchema,
  Importance,
  Visibility,
} from '@capacitor/local-notifications';
import { isFreeMealPlanDate } from '@dafan/shared/contracts';

export const TIMER_CHANNEL_ID = 'dafan-timer';
export const PLAN_CHANNEL_ID = 'dafan-plan';
const SENTINEL_TRIGGER_UTC = Date.UTC(9999, 0, 1);

export interface NotificationPermissionState {
  display: 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale';
}

export interface LocalNotificationSchemaInput {
  id: number;
  title: string;
  body: string;
  channelId: string;
  schedule: { at: Date; allowWhileIdle?: boolean };
  sound?: string;
}

export interface LocalNotificationsBridge {
  checkPermissions(): Promise<NotificationPermissionState>;
  requestPermissions(): Promise<NotificationPermissionState>;
  createChannel(channel: {
    id: string;
    name: string;
    description?: string;
    importance?: number;
    sound?: string;
    vibration?: boolean;
    lights?: boolean;
    visibility?: number;
  }): Promise<void>;
  schedule(options: { notifications: LocalNotificationSchemaInput[] }): Promise<void>;
  cancel(options: { notifications: { id: number }[] }): Promise<void>;
  getPending?(): Promise<{ notifications: { id: number }[] }>;
  getDeliveredNotifications?(): Promise<{ notifications: { id: number }[] }>;
  removeDeliveredNotifications?(options: { notifications: { id: number }[] }): Promise<void>;
  removeAllDeliveredNotifications?(): Promise<void>;
}

export const TIMER_NOTIFICATION_ID_BASE = 100_000;
export const PLAN_NOTIFICATION_ID_BASE = 1_000_000;

/** timer 空间宽度：100000..899999（plan 空间 1000000..1999999 不重叠）。 */
export const TIMER_ID_SPAN = 800_000;
/** plan 空间宽度：1000000..1999999（timer 空间 100000..899999 不重叠）。 */
export const PLAN_ID_SPAN = 1_000_000;

/** FNV-1a 32bit 哈希（十进制字符串形式参与散列）。 */
function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    // 32 位乘法拆分为 16 位乘法，避免超出 2^53 精度。
    hash = (Math.imul(hash, 0x01000193) >>> 0) % 0x100000000;
    hash = hash >>> 0;
  }
  return hash >>> 0;
}

/** timer 空间 100000..899999；plan 空间 1000000..1999999，两空间不重叠。 */
export function timerNotificationId(stepKey: string): number {
  if (stepKey === '') throw new Error('stepKey is required');
  const span = TIMER_ID_SPAN;
  return TIMER_NOTIFICATION_ID_BASE + (fnv1a32(`timer:${stepKey}`) % span);
}

export function planNotificationId(planId: string): number {
  if (planId === '') throw new Error('planId is required');
  const span = PLAN_ID_SPAN;
  return PLAN_NOTIFICATION_ID_BASE + (fnv1a32(`plan:${planId}`) % span);
}

export function timerNotificationSuppressedByForeground(input: {
  appVisible: boolean;
  pageAlarmPlaying: boolean;
}): boolean {
  return input.appVisible && input.pageAlarmPlaying;
}

export interface TimerNotificationInput {
  stepKey: string;
  endTime: number;
  title: string;
  body: string;
}

export interface PlanReminderNotificationInput {
  planId: string;
  triggerAt: number;
  title: string;
  body: string;
  planDate?: string;
}

function isSentinelPlanReminder(input: PlanReminderNotificationInput): boolean {
  return isFreeMealPlanDate(input.planDate) || input.triggerAt >= SENTINEL_TRIGGER_UTC;
}

export interface NotificationSchedulerDeps {
  bridge: LocalNotificationsBridge;
  now(): number;
  appVisible(): boolean;
}

export function createNotificationScheduler(deps: NotificationSchedulerDeps): {
  initialize(): Promise<{ permissionGranted: boolean }>;
  scheduleStepTimer(input: TimerNotificationInput): Promise<boolean>;
  cancelStepTimer(stepKey: string): Promise<void>;
  schedulePlanReminder(input: PlanReminderNotificationInput): Promise<boolean>;
  cancelPlanReminder(planId: string): Promise<void>;
  syncPlanReminders(
    reminders: readonly PlanReminderNotificationInput[],
    options?: { knownPlanIds?: readonly string[] },
  ): Promise<void>;
  cancelAll(): Promise<void>;
  shouldPlayPageAlarm(): boolean;
} {
  const recordedPlanIds = new Set<string>();

  async function createChannels(): Promise<void> {
    await deps.bridge.createChannel({
      id: TIMER_CHANNEL_ID,
      name: '做菜计时提醒',
      importance: 5,
      sound: 'timer_alarm',
      vibration: true,
      lights: true,
    });
    await deps.bridge.createChannel({
      id: PLAN_CHANNEL_ID,
      name: '排餐提醒',
      importance: 4,
      vibration: true,
    });
  }

  async function scheduleWithRetry(notification: LocalNotificationSchemaInput): Promise<void> {
    try {
      await deps.bridge.schedule({ notifications: [notification] });
      return;
    } catch {
      // 首次失败后去掉 allowWhileIdle 重试一次。
      const { allowWhileIdle: _retryOmitted, ...schedule } = notification.schedule;
      void _retryOmitted;
      await deps.bridge.schedule({
        notifications: [{ ...notification, schedule }],
      });
    }
  }

  return {
    async initialize() {
      try {
        await createChannels();
        let permission = await deps.bridge.checkPermissions();
        if (permission.display === 'prompt' || permission.display === 'prompt-with-rationale') {
          permission = await deps.bridge.requestPermissions();
        }
        return { permissionGranted: permission.display === 'granted' };
      } catch {
        return { permissionGranted: false };
      }
    },

    async scheduleStepTimer(input) {
      if (input.stepKey === '') throw new Error('stepKey is required');
      if (input.endTime <= deps.now()) return false;
      const notification: LocalNotificationSchemaInput = {
        id: timerNotificationId(input.stepKey),
        title: input.title,
        body: input.body,
        channelId: TIMER_CHANNEL_ID,
        sound: 'timer_alarm',
        schedule: { at: new Date(input.endTime), allowWhileIdle: true },
      };
      try {
        await scheduleWithRetry(notification);
        return true;
      } catch {
        return false;
      }
    },

    async cancelStepTimer(stepKey) {
      if (stepKey === '') throw new Error('stepKey is required');
      const id = timerNotificationId(stepKey);
      try {
        await deps.bridge.cancel({ notifications: [{ id }] });
        if (deps.bridge.removeDeliveredNotifications) {
          await deps.bridge.removeDeliveredNotifications({ notifications: [{ id }] });
        }
      } catch {
        // 清理失败不抛。
      }
    },

    async schedulePlanReminder(input) {
      if (input.planId === '') throw new Error('planId is required');
      if (isSentinelPlanReminder(input)) return false;
      if (input.triggerAt <= deps.now()) return false;
      const notification: LocalNotificationSchemaInput = {
        id: planNotificationId(input.planId),
        title: input.title,
        body: input.body,
        channelId: PLAN_CHANNEL_ID,
        schedule: { at: new Date(input.triggerAt), allowWhileIdle: true },
      };
      try {
        await scheduleWithRetry(notification);
        recordedPlanIds.add(input.planId);
        return true;
      } catch {
        return false;
      }
    },

    async cancelPlanReminder(planId) {
      if (planId === '') throw new Error('planId is required');
      recordedPlanIds.delete(planId);
      const id = planNotificationId(planId);
      try {
        await deps.bridge.cancel({ notifications: [{ id }] });
        if (deps.bridge.removeDeliveredNotifications) {
          await deps.bridge.removeDeliveredNotifications({ notifications: [{ id }] });
        }
      } catch {
        // 清理失败不抛。
      }
    },

    async syncPlanReminders(reminders, options) {
      const expected = reminders.filter(
        (reminder) => !isSentinelPlanReminder(reminder) && reminder.triggerAt > deps.now(),
      );
      const expectedIds = new Set(expected.map((reminder) => reminder.planId));

      const staleIds = new Set<string>(recordedPlanIds);
      if (options?.knownPlanIds) {
        for (const planId of options.knownPlanIds) staleIds.add(planId);
      }
      for (const planId of staleIds) {
        if (!expectedIds.has(planId)) {
          await this.cancelPlanReminder(planId);
        }
      }

      // 跨进程重启对账：recordedPlanIds 只存在内存，重启后插件里仍可能留着旧排餐通知。
      // 只清理 plan ID 空间（>= PLAN_NOTIFICATION_ID_BASE）且不属于期望集合的 ID，
      // 绝不碰 timer 空间，避免误删仍在进行的做菜计时。
      if (deps.bridge.getPending) {
        try {
          const { notifications } = await deps.bridge.getPending();
          const expectedNotificationIds = new Set(
            [...expectedIds].map((planId) => planNotificationId(planId)),
          );
          const orphans = notifications
            .map((notification) => notification.id)
            .filter(
              (id) =>
                id >= PLAN_NOTIFICATION_ID_BASE &&
                id < PLAN_NOTIFICATION_ID_BASE + PLAN_ID_SPAN &&
                !expectedNotificationIds.has(id),
            );
          if (orphans.length > 0) {
            await deps.bridge.cancel({ notifications: orphans.map((id) => ({ id })) });
          }
        } catch {
          // 对账失败不影响正常排程。
        }
      }

      for (const reminder of expected) {
        // 覆盖同 ID 即更新；单项失败不中断其它项。
        try {
          await this.schedulePlanReminder(reminder);
        } catch {
          // 忽略单项失败。
        }
      }
    },

    async cancelAll() {
      try {
        if (deps.bridge.getPending) {
          const { notifications } = await deps.bridge.getPending();
          if (notifications.length > 0) {
            await deps.bridge.cancel({ notifications });
          }
        }
        if (deps.bridge.removeAllDeliveredNotifications) {
          await deps.bridge.removeAllDeliveredNotifications();
        }
      } catch {
        // 清理失败不抛。
      }
    },

    shouldPlayPageAlarm() {
      return deps.appVisible();
    },
  };
}

/** 生产适配器：只在被调用时访问 @capacitor/local-notifications 插件。 */
export function createCapacitorNotificationBridge(): LocalNotificationsBridge {
  return {
    async checkPermissions() {
      return LocalNotifications.checkPermissions();
    },
    async requestPermissions() {
      return LocalNotifications.requestPermissions();
    },
    async createChannel(channel) {
      // 插件侧 Importance/Visibility 是字面量联合类型，桥接口契约用 number，此处收窄转换。
      const { importance, visibility, ...rest } = channel;
      await LocalNotifications.createChannel({
        ...rest,
        ...(importance !== undefined ? { importance: importance as Importance } : {}),
        ...(visibility !== undefined ? { visibility: visibility as Visibility } : {}),
      });
    },
    async schedule(options) {
      await LocalNotifications.schedule(options);
    },
    async cancel(options) {
      await LocalNotifications.cancel(options);
    },
    async getPending() {
      return LocalNotifications.getPending();
    },
    async getDeliveredNotifications() {
      return LocalNotifications.getDeliveredNotifications();
    },
    async removeDeliveredNotifications(options) {
      await LocalNotifications.removeDeliveredNotifications(
        options as { notifications: DeliveredNotificationSchema[] },
      );
    },
    async removeAllDeliveredNotifications() {
      await LocalNotifications.removeAllDeliveredNotifications();
    },
  };
}
