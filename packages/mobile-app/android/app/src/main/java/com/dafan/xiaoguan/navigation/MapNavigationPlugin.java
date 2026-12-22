package com.dafan.xiaoguan.navigation;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

/**
 * Android native bridge for external dine-in restaurant map navigation.
 *
 * <p>Uses {@link Intent#ACTION_VIEW} to open an external map app or external browser directly,
 * never navigating the Capacitor WebView so {@code MainActivity.onDocumentReload()} does not
 * re-lock the 12-hour PIN session.</p>
 */
@CapacitorPlugin(name = "MapNavigation")
public final class MapNavigationPlugin extends Plugin {

    @PluginMethod
    public void getAvailableApps(PluginCall call) {
        Context context = getContext();
        PackageManager pm = context.getPackageManager();
        JSObject result = new JSObject();
        result.put("amap", isAppNavigable(pm, MapNavigationPolicy.Provider.AMAP));
        result.put("baidu", isAppNavigable(pm, MapNavigationPolicy.Provider.BAIDU));
        result.put("tencent", isAppNavigable(pm, MapNavigationPolicy.Provider.TENCENT));
        result.put("geo", canResolveUri(pm, "geo:0,0?q=restaurant", null, false));
        call.resolve(result);
    }

    @PluginMethod
    public void openMap(PluginCall call) {
        String storeType = call.getString("storeType");
        if (MapNavigationPolicy.isTakeoutStoreType(storeType)) {
            call.reject("外卖店铺不支持地图导航", "TAKEOUT_FORBIDDEN");
            return;
        }
        String address = MapNavigationPolicy.normalizeAddress(call.getString("address"));
        if (address.isEmpty()) {
            call.reject("店铺地址不能为空", "ADDRESS_REQUIRED");
            return;
        }
        String name = call.getString("name");
        MapNavigationPolicy.Provider requested = MapNavigationPolicy.Provider.fromString(call.getString("provider"));
        List<MapNavigationPolicy.CandidateTarget> candidates =
            MapNavigationPolicy.buildCandidates(requested, address, name);

        Context context = getContext();
        PackageManager pm = context.getPackageManager();
        for (MapNavigationPolicy.CandidateTarget target : candidates) {
            boolean isWeb = "web".equals(target.mode);
            Intent intent = createViewIntent(target.uri, target.packageName, isWeb);
            if (intent.resolveActivity(pm) == null) continue;
            try {
                context.startActivity(intent);
                JSObject result = new JSObject();
                result.put("opened", true);
                result.put("mode", target.mode);
                result.put("provider", target.provider.id);
                result.put("uri", target.uri);
                call.resolve(result);
                return;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Fall through to the next candidate (geo / external web browser).
            }
        }

        JSObject fallback = new JSObject();
        fallback.put("opened", false);
        fallback.put("mode", "none");
        fallback.put("provider", "none");
        fallback.put("webUrl", MapNavigationPolicy.buildWebFallbackUri(requested, address, name));
        call.resolve(fallback);
    }

    private static boolean isAppNavigable(PackageManager pm, MapNavigationPolicy.Provider provider) {
        String sample = MapNavigationPolicy.buildAppUri(provider, "美食", "");
        return canResolveUri(pm, sample, provider.packageName, false);
    }

    private static boolean canResolveUri(
        PackageManager pm,
        String uri,
        String packageName,
        boolean browsable
    ) {
        return createViewIntent(uri, packageName, browsable).resolveActivity(pm) != null;
    }

    private static Intent createViewIntent(String uri, String packageName, boolean browsable) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (browsable) intent.addCategory(Intent.CATEGORY_BROWSABLE);
        if (packageName != null && !packageName.isEmpty()) intent.setPackage(packageName);
        return intent;
    }
}
