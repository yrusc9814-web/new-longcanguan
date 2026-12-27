package com.dafan.xiaoguan;

import java.util.Locale;

/**
 * Pure-JVM appearance resolver for Android 15 edge-to-edge system bars and window background.
 */
public final class SystemBarsAppearance {

    public static final String LIGHT_BACKGROUND_HEX = "#F9F5EB";
    public static final String DARK_BACKGROUND_HEX = "#141A17";
    public static final int LIGHT_BACKGROUND_INT = 0xFFF9F5EB;
    public static final int DARK_BACKGROUND_INT = 0xFF141A17;

    public final boolean lightNavigationBars;
    public final String backgroundHex;
    public final int backgroundColor;

    public SystemBarsAppearance(boolean lightNavigationBars, String backgroundHex, int backgroundColor) {
        this.lightNavigationBars = lightNavigationBars;
        this.backgroundHex = backgroundHex;
        this.backgroundColor = backgroundColor;
    }

    /**
     * Resolves system-bar appearance and canvas color from JS theme name and optional hex override.
     * Unknown theme values default to light mode; invalid color strings fall back to theme canvas.
     */
    public static SystemBarsAppearance resolve(String rawTheme, String rawBackgroundHex) {
        boolean isLight = !isDarkTheme(rawTheme);
        String defaultHex = isLight ? LIGHT_BACKGROUND_HEX : DARK_BACKGROUND_HEX;
        int defaultColor = isLight ? LIGHT_BACKGROUND_INT : DARK_BACKGROUND_INT;

        if (rawBackgroundHex != null) {
            String trimmed = rawBackgroundHex.trim();
            Integer parsed = parseRgbHexColor(trimmed);
            if (parsed != null) {
                return new SystemBarsAppearance(isLight, trimmed.toUpperCase(Locale.ROOT), parsed);
            }
        }
        return new SystemBarsAppearance(isLight, defaultHex, defaultColor);
    }

    public static boolean isDarkTheme(String rawTheme) {
        return rawTheme != null && "dark".equalsIgnoreCase(rawTheme.trim());
    }

    /**
     * Parses a strict {@code #RRGGBB} string into an opaque ARGB color integer without Android SDK
     * dependencies so it can be unit-tested on the host JVM.
     */
    public static Integer parseRgbHexColor(String hex) {
        if (hex == null || hex.length() != 7 || hex.charAt(0) != '#') {
            return null;
        }
        int rgb = 0;
        for (int i = 1; i < 7; i += 1) {
            int digit = Character.digit(hex.charAt(i), 16);
            if (digit < 0) return null;
            rgb = (rgb << 4) | digit;
        }
        return 0xFF000000 | rgb;
    }
}
