package com.dafan.xiaoguan.navigation;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.List;

public class MapNavigationPolicyTest {

    @Test
    public void blocksTakeoutStoreTypeCaseInsensitively() {
        assertTrue(MapNavigationPolicy.isTakeoutStoreType("TAKEOUT"));
        assertTrue(MapNavigationPolicy.isTakeoutStoreType(" takeout "));
        assertFalse(MapNavigationPolicy.isTakeoutStoreType("DINE_IN"));
        assertFalse(MapNavigationPolicy.isTakeoutStoreType(null));
        assertFalse(MapNavigationPolicy.isTakeoutStoreType(""));
    }

    @Test
    public void buildsAutoCandidateChainWithWebFallback() {
        List<MapNavigationPolicy.CandidateTarget> candidates = MapNavigationPolicy.buildCandidates(
            MapNavigationPolicy.Provider.AUTO,
            "淮海路 88 号",
            "老字号小馆"
        );
        assertEquals(5, candidates.size());
        assertEquals("app", candidates.get(0).mode);
        assertEquals(MapNavigationPolicy.PKG_AMAP, candidates.get(0).packageName);
        assertEquals(MapNavigationPolicy.PKG_BAIDU, candidates.get(1).packageName);
        assertEquals(MapNavigationPolicy.PKG_TENCENT, candidates.get(2).packageName);
        assertEquals("geo", candidates.get(3).mode);
        assertEquals("web", candidates.get(4).mode);
        assertTrue(candidates.get(4).uri.startsWith("https://uri.amap.com/search?keyword="));
        assertFalse(candidates.get(0).uri.contains(" "));
    }

    @Test
    public void deduplicatesStoreNameAlreadyInsideAddress() {
        String keyword = MapNavigationPolicy.buildSearchKeyword("静安寺老字号小馆 1 层", "老字号小馆");
        assertEquals("静安寺老字号小馆 1 层", keyword);
    }

    @Test
    public void webProviderOnlyReturnsExternalHttpsUrl() {
        List<MapNavigationPolicy.CandidateTarget> candidates = MapNavigationPolicy.buildCandidates(
            MapNavigationPolicy.Provider.WEB,
            "中山北路 1 号",
            ""
        );
        assertEquals(1, candidates.size());
        assertEquals("web", candidates.get(0).mode);
        assertTrue(candidates.get(0).uri.startsWith("https://"));
    }
}
