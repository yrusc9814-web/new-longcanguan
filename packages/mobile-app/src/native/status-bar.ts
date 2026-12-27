import { registerPlugin } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';

interface SystemBarsNativePlugin {
  apply(options: { theme: StatusBarTheme; backgroundColor: string }): Promise<{
    lightNavigationBars: boolean;
    backgroundColor: string;
  }>;
}

const systemBarsPlugin = registerPlugin<SystemBarsNativePlugin>('SystemBars');

export type StatusBarTheme = 'light' | 'dark';

export interface StatusBarAppearance {
  style: 'DARK' | 'LIGHT';
  backgroundColor: string;
}

export const STATUS_BAR_BACKGROUNDS = {
  light: '#F9F5EB',
  dark: '#141A17',
} as const;

/**
 * 与 @capacitor/status-bar 定义一致：
 * - Style.DARK = 深色背景上配浅色文字/图标（用于 dark 主题 #141A17 背景）
 * - Style.LIGHT = 浅色背景上配深色文字/图标（用于 light 主题 #F9F5EB 背景）
 */
export function statusBarAppearance(theme: StatusBarTheme): StatusBarAppearance {
  if (theme === 'light') {
    return { style: 'LIGHT', backgroundColor: STATUS_BAR_BACKGROUNDS.light };
  }
  return { style: 'DARK', backgroundColor: STATUS_BAR_BACKGROUNDS.dark };
}

export function resolveThemeForStatusBar(
  theme: 'light' | 'dark' | 'system',
  prefersDark: boolean,
): StatusBarTheme {
  if (theme === 'system') return prefersDark ? 'dark' : 'light';
  return theme;
}

export interface StatusBarBridge {
  setStyle(options: { style: 'DARK' | 'LIGHT' }): Promise<void>;
  setBackgroundColor?(options: { color: string }): Promise<void>;
  setOverlaysWebView?(options: { overlay: boolean }): Promise<void>;
  setSystemBars?(options: {
    theme: StatusBarTheme;
    backgroundColor: string;
    lightNavigationBars: boolean;
  }): Promise<void>;
}

export function createStatusBarController(
  bridge: StatusBarBridge | undefined,
  isNative: () => boolean,
): { apply(theme: StatusBarTheme): Promise<boolean> } {
  let overlaysConfigured = false;
  let overlaysInFlight: Promise<void> | null = null;
  let applySeq = 0;

  return {
    async apply(theme) {
      if (!isNative() || !bridge) return false;
      const seq = (applySeq += 1);
      const appearance = statusBarAppearance(theme);
      try {
        if (bridge.setOverlaysWebView && !overlaysConfigured) {
          if (!overlaysInFlight) {
            overlaysInFlight = bridge
              .setOverlaysWebView({ overlay: false })
              .then(() => {
                overlaysConfigured = true;
              })
              .catch(() => {
                // 首次失败时不标记完成，后续切主题仍可重试；不阻塞后续设置。
              })
              .finally(() => {
                overlaysInFlight = null;
              });
          }
          await overlaysInFlight;
          if (seq !== applySeq) return false;
        }
        if (bridge.setBackgroundColor) {
          try {
            await bridge.setBackgroundColor({ color: appearance.backgroundColor });
          } catch {
            // 不阻塞后续设置。
          }
          if (seq !== applySeq) return false;
        }
        if (bridge.setSystemBars) {
          try {
            await bridge.setSystemBars({
              theme,
              backgroundColor: appearance.backgroundColor,
              lightNavigationBars: theme === 'light',
            });
          } catch {
            // 不阻塞后续设置。
          }
          if (seq !== applySeq) return false;
        }
        await bridge.setStyle({ style: appearance.style });
        return seq === applySeq;
      } catch {
        return false;
      }
    },
  };
}

/** 生产适配器：只在被调用时访问 @capacitor/status-bar 插件。 */
export function createCapacitorStatusBarBridge(): StatusBarBridge {
  return {
    async setStyle(options) {
      // 插件侧 Style 是 TS enum：DARK = 深色背景配浅色图标，LIGHT = 浅色背景配深色图标。
      await StatusBar.setStyle({
        style: options.style === 'DARK' ? Style.Dark : Style.Light,
      });
    },
    async setBackgroundColor(options) {
      await StatusBar.setBackgroundColor(options);
    },
    async setOverlaysWebView(options) {
      await StatusBar.setOverlaysWebView(options);
    },
    async setSystemBars(options) {
      await systemBarsPlugin.apply({
        theme: options.theme,
        backgroundColor: options.backgroundColor,
      });
    },
  };
}
