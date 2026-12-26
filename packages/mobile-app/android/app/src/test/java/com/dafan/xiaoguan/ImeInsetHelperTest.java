package com.dafan.xiaoguan;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class ImeInsetHelperTest {

    @Test
    public void android15EdgeToEdgeAppliesFullImePaddingWhenNotLifted() {
        int needed = ImeInsetHelper.computeNeededBottomPadding(
            900,   // imeBottomPx
            2400,  // rootBottomPx
            2400,  // viewBottomPx (content not yet shrunk)
            2400,  // rootHeightPx
            35     // Android 15
        );
        assertEquals(900, needed);
    }

    @Test
    public void android11To14ProducesZeroDoublePaddingWhenAlreadyResized() {
        int needed = ImeInsetHelper.computeNeededBottomPadding(
            900,   // imeBottomPx
            2400,  // rootBottomPx
            1500,  // viewBottomPx (already lifted by 900px via adjustResize)
            2400,  // rootHeightPx
            34     // Android 14
        );
        assertEquals(0, needed);
    }

    @Test
    public void partialLiftAppliesOnlyRemainingDelta() {
        int needed = ImeInsetHelper.computeNeededBottomPadding(
            900,   // imeBottomPx
            2400,  // rootBottomPx
            2100,  // viewBottomPx (lifted by 300px)
            2400,  // rootHeightPx
            35
        );
        assertEquals(600, needed);
    }

    @Test
    public void overLiftNeverReturnsNegativePadding() {
        int needed = ImeInsetHelper.computeNeededBottomPadding(
            900,
            2400,
            1200,  // lifted by 1200px
            2400,
            33
        );
        assertEquals(0, needed);
    }

    @Test
    public void keyboardClosedAlwaysReturnsZero() {
        assertEquals(0, ImeInsetHelper.computeNeededBottomPadding(0, 2400, 2400, 2400, 35));
        assertEquals(0, ImeInsetHelper.computeNeededBottomPadding(-10, 2400, 2400, 2400, 35));
        assertEquals(0, ImeInsetHelper.computeNeededBottomPadding(0, 2400, 1500, 2400, 34));
    }

    @Test
    public void beforeFirstLayoutFallsBackByApiLevel() {
        assertEquals(850, ImeInsetHelper.computeNeededBottomPadding(850, 0, 0, 0, 35));
        assertEquals(850, ImeInsetHelper.computeNeededBottomPadding(850, 0, 0, 0, 36));
        assertEquals(0, ImeInsetHelper.computeNeededBottomPadding(850, 0, 0, 0, 34));
        assertEquals(0, ImeInsetHelper.computeNeededBottomPadding(850, 0, 0, 0, 31));
    }

    @Test
    public void convertsPixelsToRoundedIntegerDp() {
        assertEquals(300, ImeInsetHelper.computeImeDp(900, 3.0f));
        assertEquals(320, ImeInsetHelper.computeImeDp(960, 3.0f));
        assertEquals(0, ImeInsetHelper.computeImeDp(0, 3.0f));
        assertEquals(0, ImeInsetHelper.computeImeDp(-50, 3.0f));
        assertEquals(0, ImeInsetHelper.computeImeDp(900, 0f));
    }
}
