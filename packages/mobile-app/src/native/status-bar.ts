import { StatusBar, Style } from '@capacitor/status-bar';

export type StatusBarTheme = 'light' | 'dark';

export interface StatusBarAppearance {
  style: 'DARK' | 'LIGHT';
  backgroundColor: string;
}

export const STATUS_BAR_BACKGROUNDS = {
  light: '#FFFFFF',
  dark: '#1C1917',
} as const;

/** light 主题内容为深色文字，状态栏样式 DARK；dark 主题反之。 */
export function statusBarAppearance(theme: StatusBarTheme): StatusBarAppearance {
  if (theme === 'light') {
    return { style: 'DARK', backgroundColor: STATUS_BAR_BACKGROUNDS.light };
  }
  return { style: 'LIGHT', backgroundColor: STATUS_BAR_BACKGROUNDS.dark };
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
}

export function createStatusBarController(
  bridge: StatusBarBridge | undefined,
  isNative: () => boolean,
): { apply(theme: StatusBarTheme): Promise<boolean> } {
  return {
    async apply(theme) {
      if (!isNative() || !bridge) return false;
      const appearance = statusBarAppearance(theme);
      try {
        if (bridge.setOverlaysWebView) {
          try {
            await bridge.setOverlaysWebView({ overlay: false });
          } catch {
            // 不阻塞后续设置。
          }
        }
        if (bridge.setBackgroundColor) {
          try {
            await bridge.setBackgroundColor({ color: appearance.backgroundColor });
          } catch {
            // 不阻塞后续设置。
          }
        }
        await bridge.setStyle({ style: appearance.style });
        return true;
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
      // 插件侧 Style 是 TS enum，按主题映射到对应枚举成员。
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
  };
}
