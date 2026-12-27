package com.dafan.xiaoguan;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SystemBarsAppearanceTest {

    @Test
    public void resolvesLightAndDarkDefaults() {
        SystemBarsAppearance light = SystemBarsAppearance.resolve("light", null);
        assertTrue(light.lightNavigationBars);
        assertEquals("#F9F5EB", light.backgroundHex);
        assertEquals(0xFFF9F5EB, light.backgroundColor);

        SystemBarsAppearance dark = SystemBarsAppearance.resolve("dark", null);
        assertFalse(dark.lightNavigationBars);
        assertEquals("#141A17", dark.backgroundHex);
        assertEquals(0xFF141A17, dark.backgroundColor);

        SystemBarsAppearance unknown = SystemBarsAppearance.resolve("sepia", "invalid");
        assertTrue(unknown.lightNavigationBars);
        assertEquals("#F9F5EB", unknown.backgroundHex);
        assertEquals(0xFFF9F5EB, unknown.backgroundColor);
    }

    @Test
    public void parsesStrictHexOverrides() {
        SystemBarsAppearance custom = SystemBarsAppearance.resolve("dark", "#1a2b3c");
        assertFalse(custom.lightNavigationBars);
        assertEquals("#1A2B3C", custom.backgroundHex);
        assertEquals(0xFF1A2B3C, custom.backgroundColor);

        assertNull(SystemBarsAppearance.parseRgbHexColor("F9F5EB"));
        assertNull(SystemBarsAppearance.parseRgbHexColor("#FFF"));
        assertNull(SystemBarsAppearance.parseRgbHexColor("#GGGGGG"));
    }
}
