package com.dafan.xiaoguan;

/**
 * Pure geometry helper for soft-keyboard bottom padding across Android 15 edge-to-edge
 * and older Android versions where {@code adjustResize} may already shrink the content frame.
 */
public final class ImeInsetHelper {

    public static final int API_EDGE_TO_EDGE = 35;

    private ImeInsetHelper() {
    }

    /**
     * Computes the extra bottom padding needed on {@code android.R.id.content} so the WebView
     * sits cleanly above the IME without adding double spacing when {@code adjustResize} has
     * already lifted the view.
     */
    public static int computeNeededBottomPadding(
        int imeBottomPx,
        int rootBottomPx,
        int viewBottomPx,
        int rootHeightPx,
        int sdkInt
    ) {
        if (imeBottomPx <= 0) {
            return 0;
        }
        if (rootHeightPx > 0) {
            int alreadyLifted = Math.max(0, rootBottomPx - viewBottomPx);
            return Math.max(0, imeBottomPx - alreadyLifted);
        }
        return sdkInt >= API_EDGE_TO_EDGE ? imeBottomPx : 0;
    }

    /**
     * Converts a non-negative pixel height into rounded integer dp for safe JS callbacks.
     */
    public static int computeImeDp(int imeBottomPx, float density) {
        if (imeBottomPx <= 0 || density <= 0f) {
            return 0;
        }
        return Math.round(imeBottomPx / density);
    }
}
