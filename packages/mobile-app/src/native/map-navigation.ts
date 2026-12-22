import { Capacitor, registerPlugin } from '@capacitor/core';

export type MapProvider = 'auto' | 'amap' | 'baidu' | 'tencent' | 'geo' | 'web';

export interface AvailableMapApps {
  readonly amap: boolean;
  readonly baidu: boolean;
  readonly tencent: boolean;
  readonly geo: boolean;
}

export interface OpenMapOptions {
  readonly address: string;
  readonly name?: string;
  readonly storeType?: 'DINE_IN' | 'TAKEOUT' | string;
  readonly provider?: MapProvider;
}

export interface OpenMapResult {
  readonly opened: boolean;
  readonly mode: 'app' | 'geo' | 'web' | 'copied' | 'none';
  readonly provider: string;
  readonly uri?: string;
  readonly webUrl?: string;
}

export interface MapNavigationNativeBridge {
  getAvailableApps(): Promise<AvailableMapApps>;
  openMap(options: OpenMapOptions): Promise<OpenMapResult>;
}

const nativePlugin = registerPlugin<MapNavigationNativeBridge>('MapNavigation');

export function buildMapWebUrl(
  address: string,
  name?: string,
  provider: MapProvider = 'amap',
): string {
  const cleanAddress = address.replace(/[\r\n]+/g, ' ').trim();
  const cleanName = (name ?? '').replace(/[\r\n]+/g, ' ').trim();
  const keyword =
    cleanName && !cleanAddress.includes(cleanName) ? `${cleanAddress} ${cleanName}` : cleanAddress;
  const encoded = encodeURIComponent(keyword);
  if (provider === 'baidu') {
    return `https://api.map.baidu.com/geocoder?address=${encoded}&output=html&src=com.dafan.xiaoguan`;
  }
  if (provider === 'tencent') {
    return `https://apis.map.qq.com/uri/v1/search?keyword=${encoded}&referer=dafanxiaoguan`;
  }
  return `https://uri.amap.com/search?keyword=${encoded}&src=dafanxiaoguan`;
}

/** 剪贴板三级兜底复制地址（Web/无地图 App 场景）。 */
export async function copyAddressText(text: string): Promise<boolean> {
  const value = text.trim();
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy.
  }
  try {
    if (
      typeof document !== 'undefined' &&
      document.body &&
      typeof document.execCommand === 'function'
    ) {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      return Boolean(copied);
    }
  } catch {
    // Ignore copy failure.
  }
  return false;
}

export interface MapNavigationController {
  getAvailableApps(): Promise<AvailableMapApps>;
  openMap(options: OpenMapOptions): Promise<OpenMapResult>;
  copyAddress(address: string): Promise<boolean>;
}

export interface MapNavigationDeps {
  readonly isNativeAndroid: () => boolean;
  readonly plugin?: MapNavigationNativeBridge;
  readonly openExternalWeb?: (url: string) => boolean;
  readonly copyText?: (text: string) => Promise<boolean>;
}

/**
 * 堂食餐厅外部地图导航门面：
 * - 双重拦截 `storeType === 'TAKEOUT'`（纯外卖严禁导航）；
 * - Android 端通过原生 `Intent.ACTION_VIEW` 外部唤起，绝不在 WebView 顶层赋值 `location.href`；
 * - Web 端仅通过 `window.open(..., '_blank', 'noopener,noreferrer')` 打开并在受阻时自动降级复制地址。
 */
export function createMapNavigationController(deps: MapNavigationDeps): MapNavigationController {
  const plugin = deps.plugin ?? nativePlugin;
  const copyText = deps.copyText ?? copyAddressText;
  const openExternalWeb =
    deps.openExternalWeb ??
    ((url: string) => {
      if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      return win !== null;
    });

  return {
    async getAvailableApps() {
      if (!deps.isNativeAndroid()) {
        return { amap: false, baidu: false, tencent: false, geo: false };
      }
      try {
        return await plugin.getAvailableApps();
      } catch {
        return { amap: false, baidu: false, tencent: false, geo: false };
      }
    },

    async openMap(options) {
      if (
        typeof options.storeType === 'string' &&
        options.storeType.trim().toUpperCase() === 'TAKEOUT'
      ) {
        throw new Error('外卖店铺不支持地图导航');
      }
      const address = (options.address ?? '').replace(/[\r\n]+/g, ' ').trim();
      if (!address) {
        throw new Error('店铺地址不能为空');
      }
      const provider = options.provider ?? 'auto';
      const webUrl = buildMapWebUrl(address, options.name, provider);

      if (deps.isNativeAndroid()) {
        const result = await plugin.openMap({
          address,
          ...(options.name ? { name: options.name } : {}),
          storeType: options.storeType ?? 'DINE_IN',
          provider,
        });
        if (result.opened) return result;
        if (await copyText(address)) {
          return { opened: false, mode: 'copied', provider: 'clipboard', webUrl };
        }
        return { opened: false, mode: 'none', provider: 'none', webUrl };
      }

      if (openExternalWeb(webUrl)) {
        return {
          opened: true,
          mode: 'web',
          provider: provider === 'auto' ? 'amap' : provider,
          uri: webUrl,
          webUrl,
        };
      }
      if (await copyText(address)) {
        return { opened: false, mode: 'copied', provider: 'clipboard', webUrl };
      }
      return { opened: false, mode: 'none', provider: 'none', webUrl };
    },

    copyAddress(address) {
      return copyText(address);
    },
  };
}

export const mapNavigation = createMapNavigationController({
  isNativeAndroid: () => Capacitor.getPlatform() === 'android',
});
