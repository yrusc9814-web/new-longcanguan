package com.dafan.xiaoguan;

import android.app.Activity;
import android.view.View;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Synchronizes Android 15 edge-to-edge navigation-bar icon lightness and root window background
 * colors with the web app theme without introducing extra margin insets.
 */
@CapacitorPlugin(name = "SystemBars")
public final class SystemBarsPlugin extends Plugin {

    @PluginMethod
    public void apply(PluginCall call) {
        String theme = call.getString("theme", "light");
        String backgroundColor = call.getString("backgroundColor");
        SystemBarsAppearance appearance = SystemBarsAppearance.resolve(theme, backgroundColor);
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Activity unavailable", "ACTIVITY_UNAVAILABLE");
            return;
        }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                call.reject("Activity unavailable", "ACTIVITY_UNAVAILABLE");
                return;
            }
            applyToActivity(activity, appearance.lightNavigationBars, appearance.backgroundColor);
            JSObject result = new JSObject();
            result.put("lightNavigationBars", appearance.lightNavigationBars);
            result.put("backgroundColor", appearance.backgroundHex);
            call.resolve(result);
        });
    }

    public static void applyToActivity(Activity activity, boolean isLight, int backgroundColor) {
        if (activity == null) return;
        Window window = activity.getWindow();
        if (window == null) return;
        View decorView = window.getDecorView();
        if (decorView != null) {
            decorView.setBackgroundColor(backgroundColor);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                controller.setAppearanceLightNavigationBars(isLight);
            }
        }
        View content = activity.findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(backgroundColor);
        }
    }
}
