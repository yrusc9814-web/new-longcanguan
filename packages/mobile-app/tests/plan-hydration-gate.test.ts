import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const htmlPath = resolve(repoRoot, 'packages', 'mobile-app', 'index.html');
const adapterPath = resolve(repoRoot, 'packages', 'mobile-app', 'public', 'google2-adapter.js');
const bootstrapPath = resolve(
  repoRoot,
  'packages',
  'mobile-app',
  'src',
  'local-api',
  'bootstrap.ts',
);

const htmlText = readFileSync(htmlPath, 'utf8');
const adapterText = readFileSync(adapterPath, 'utf8');
const bootstrapText = readFileSync(bootstrapPath, 'utf8');

interface SyncRemindersCall {
  reminders: Array<{ planId: string; triggerAt: number }>;
  options: { knownPlanIds: string[] };
}

interface TestPlan {
  id: string;
  isCompleted?: boolean;
  date: string;
  time?: string;
  slot?: string;
  title?: string;
}

/** 从 index.html 内联脚本中截取 syncSystemNotifications() 的方法体；失败抛清晰错误。 */
function extractSyncSystemNotificationsBody(): string {
  const marker = 'syncSystemNotifications() {';
  const start = htmlText.indexOf(marker);
  if (start < 0) throw new Error('index.html must contain "syncSystemNotifications() {"');
  const openBrace = start + marker.length - 1;
  let depth = 0;
  for (let i = openBrace; i < htmlText.length; i++) {
    const ch = htmlText[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return htmlText.slice(openBrace + 1, i);
    }
  }
  throw new Error('Failed to find matching closing brace for syncSystemNotifications body');
}

/**
 * 行为级验证：把截取的 syncSystemNotifications 方法体编译为可执行函数。
 * 源码中的 getScheduledTimestamp 通过参数注入最小实现；this.getRemindStates 由 fakeThis 提供。
 */
function compileSyncFunction(): (
  window: Record<string, unknown>,
  getScheduledTimestamp: (plan: TestPlan) => number,
) => Array<SyncRemindersCall> {
  const body = extractSyncSystemNotificationsBody();
  const wrapper = new Function(
    'window',
    'getScheduledTimestamp',
    `"use strict";
      return (function () {
        ${body}
      }).call(this);`,
  ) as unknown as (
    window: Record<string, unknown>,
    getScheduledTimestamp: (plan: TestPlan) => number,
  ) => Array<SyncRemindersCall>;
  return wrapper;
}

const compileSync = compileSyncFunction();

function runSync(options: { hydrated: boolean; plans: TestPlan[] }): Array<SyncRemindersCall> {
  const calls: Array<SyncRemindersCall> = [];
  const fakeWindow = {
    DafanNativeNotifications: {
      syncPlanReminders: (
        reminders: Array<{ planId: string; triggerAt: number }>,
        opts: { knownPlanIds: string[] },
      ) => {
        calls.push({ reminders, options: opts });
        return undefined;
      },
    },
    BentoService: { plans: { _hydrated: options.hydrated, data: options.plans } },
  };
  const getScheduledTimestamp = (plan: TestPlan) => {
    const ts = new Date(`${plan.date}T${plan.time || '23:59'}:00+08:00`).getTime();
    return Number.isFinite(ts) ? ts : NaN;
  };
  const fakeThis = { getRemindStates: () => ({}) as Record<string, unknown> };
  compileSync.call(
    fakeThis,
    fakeWindow as unknown as Record<string, unknown>,
    getScheduledTimestamp,
  );
  return calls;
}

function futureDate(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

describe('plan hydration gate (static contract)', () => {
  it('syncSystemNotifications gates on _hydrated before reading plans.data', () => {
    const body = extractSyncSystemNotificationsBody();
    const hydratedIndex = body.indexOf('_hydrated !== true');
    expect(
      hydratedIndex,
      'syncSystemNotifications body must reference _hydrated !== true',
    ).toBeGreaterThan(-1);
    const plansDataIndex = body.indexOf('plansService.data');
    expect(plansDataIndex).toBeGreaterThan(-1);
    expect(hydratedIndex).toBeLessThan(plansDataIndex);
    expect(body).toMatch(
      /if\s*\(!plansService\s*\|\|\s*plansService\._hydrated !== true\)\s*return;/,
    );
  });

  it('clearMockState resets plans hydration flag to false', () => {
    const start = adapterText.indexOf('function clearMockState()');
    expect(start).toBeGreaterThan(-1);
    const body = adapterText.slice(start, start + 400);
    expect(body).toContain('_hydrated = false');
  });

  it('reload() sets _hydrated = true only after successful /plans fetch, before emit', () => {
    const serviceStart = adapterText.indexOf('function replacePlanService(service) {');
    expect(serviceStart).toBeGreaterThan(-1);
    const reloadStart = adapterText.indexOf('const reload = async () => {', serviceStart);
    expect(reloadStart).toBeGreaterThan(-1);
    const reloadEnd = reloadStart + 500;
    const body = adapterText.slice(reloadStart, reloadEnd);
    const earlyExitIndex = body.indexOf('if (seq !== listSeq) return service.data;');
    const hydratedTrueIndex = body.indexOf('service._hydrated = true;');
    const emitIndex = body.indexOf("emit('plans:changed')");
    expect(earlyExitIndex).toBeGreaterThan(-1);
    expect(hydratedTrueIndex).toBeGreaterThan(-1);
    expect(hydratedTrueIndex).toBeGreaterThan(earlyExitIndex);
    expect(emitIndex).toBeGreaterThan(-1);
    expect(hydratedTrueIndex).toBeLessThan(emitIndex);
  });

  it('bootstrap clearNotifications is not gated by _hydrated', () => {
    expect(bootstrapText).toContain('clearNotifications: () => notificationScheduler?.cancelAll()');
  });
});

describe('plan hydration gate (behavior)', () => {
  it('skips syncPlanReminders entirely when plans are not hydrated', () => {
    const calls = runSync({
      hydrated: false,
      plans: [{ id: 'plan-1', date: futureDate(1), time: '12:00', slot: 'lunch', title: '午餐' }],
    });
    expect(calls).toHaveLength(0);
  });

  it('syncs once with the plan id when hydrated and a future plan exists', () => {
    const date = futureDate(1);
    const calls = runSync({
      hydrated: true,
      plans: [{ id: 'plan-1', date, time: '12:00', slot: 'lunch', title: '午餐' }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].reminders.map((r) => r.planId)).toContain('plan-1');
    expect(calls[0].options.knownPlanIds).toContain('plan-1');
  });

  it('passes an empty reminder list when hydrated but plans are empty (no orphan-cancel risk since gate only opens after hydration)', () => {
    const calls = runSync({ hydrated: true, plans: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].reminders).toHaveLength(0);
  });
});
