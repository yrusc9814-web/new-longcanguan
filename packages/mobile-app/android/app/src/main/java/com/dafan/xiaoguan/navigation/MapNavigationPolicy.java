package com.dafan.xiaoguan.navigation;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Pure policy & URI builder for external map navigation (dine-in restaurants only).
 *
 * <p>Kept independent of Android framework classes so JVM unit tests verify takeout blocking,
 * provider resolution order, and UTF-8 query encoding directly.</p>
 */
public final class MapNavigationPolicy {

    public static final String PKG_AMAP = "com.autonavi.minimap";
    public static final String PKG_BAIDU = "com.baidu.BaiduMap";
    public static final String PKG_TENCENT = "com.tencent.map";

    public enum Provider {
        AUTO("auto", null),
        AMAP("amap", PKG_AMAP),
        BAIDU("baidu", PKG_BAIDU),
        TENCENT("tencent", PKG_TENCENT),
        GEO("geo", null),
        WEB("web", null);

        public final String id;
        public final String packageName;

        Provider(String id, String packageName) {
            this.id = id;
            this.packageName = packageName;
        }

        public static Provider fromString(String raw) {
            if (raw == null || raw.trim().isEmpty()) return AUTO;
            String normalized = raw.trim().toLowerCase(Locale.ROOT);
            for (Provider value : values()) {
                if (value.id.equals(normalized)) return value;
            }
            return AUTO;
        }
    }

    public static final class CandidateTarget {
        public final Provider provider;
        public final String mode;
        public final String uri;
        public final String packageName;

        public CandidateTarget(Provider provider, String mode, String uri, String packageName) {
            this.provider = provider;
            this.mode = mode;
            this.uri = uri;
            this.packageName = packageName;
        }
    }

    private MapNavigationPolicy() {}

    /** Double defense: pure takeout stores must never open map navigation. */
    public static boolean isTakeoutStoreType(String storeType) {
        return storeType != null && "TAKEOUT".equalsIgnoreCase(storeType.trim());
    }

    public static String normalizeAddress(String address) {
        if (address == null) return "";
        return address.replace('\r', ' ').replace('\n', ' ').trim();
    }

    public static String buildSearchKeyword(String address, String storeName) {
        String cleanAddress = normalizeAddress(address);
        String cleanName = storeName == null ? "" : storeName.replace('\r', ' ').replace('\n', ' ').trim();
        if (cleanAddress.isEmpty()) return "";
        if (cleanName.isEmpty() || cleanAddress.contains(cleanName)) return cleanAddress;
        return cleanAddress + " " + cleanName;
    }

    public static String buildAppUri(Provider provider, String address, String storeName) {
        String keyword = buildSearchKeyword(address, storeName);
        String encoded = encodeQuery(keyword);
        switch (provider) {
            case AMAP:
                return "androidamap://poi?sourceApplication=dafanxiaoguan&keywords=" + encoded + "&dev=0";
            case BAIDU:
                return "baidumap://map/geocoder?address=" + encoded + "&src=com.dafan.xiaoguan";
            case TENCENT:
                return "qqmap://map/search?keyword=" + encoded + "&referer=dafanxiaoguan";
            case GEO:
            default:
                return "geo:0,0?q=" + encoded;
        }
    }

    public static String buildWebFallbackUri(Provider provider, String address, String storeName) {
        String keyword = buildSearchKeyword(address, storeName);
        String encoded = encodeQuery(keyword);
        switch (provider) {
            case BAIDU:
                return "https://api.map.baidu.com/geocoder?address=" + encoded + "&output=html&src=com.dafan.xiaoguan";
            case TENCENT:
                return "https://apis.map.qq.com/uri/v1/search?keyword=" + encoded + "&referer=dafanxiaoguan";
            case AMAP:
            case AUTO:
            case GEO:
            case WEB:
            default:
                return "https://uri.amap.com/search?keyword=" + encoded + "&src=dafanxiaoguan";
        }
    }

    /** Builds ordered launch attempts: specific/installed map apps -> geo: -> external web search. */
    public static List<CandidateTarget> buildCandidates(Provider requested, String address, String storeName) {
        List<CandidateTarget> list = new ArrayList<>();
        if (requested == Provider.WEB) {
            list.add(new CandidateTarget(Provider.WEB, "web", buildWebFallbackUri(Provider.AMAP, address, storeName), null));
            return list;
        }
        if (requested == Provider.AMAP || requested == Provider.BAIDU || requested == Provider.TENCENT) {
            list.add(new CandidateTarget(requested, "app", buildAppUri(requested, address, storeName), requested.packageName));
            list.add(new CandidateTarget(Provider.GEO, "geo", buildAppUri(Provider.GEO, address, storeName), null));
            list.add(new CandidateTarget(requested, "web", buildWebFallbackUri(requested, address, storeName), null));
            return list;
        }
        if (requested == Provider.GEO) {
            list.add(new CandidateTarget(Provider.GEO, "geo", buildAppUri(Provider.GEO, address, storeName), null));
            list.add(new CandidateTarget(Provider.WEB, "web", buildWebFallbackUri(Provider.AMAP, address, storeName), null));
            return list;
        }
        // AUTO: prefer Amap -> Baidu -> Tencent -> system geo: -> external browser search
        list.add(new CandidateTarget(Provider.AMAP, "app", buildAppUri(Provider.AMAP, address, storeName), PKG_AMAP));
        list.add(new CandidateTarget(Provider.BAIDU, "app", buildAppUri(Provider.BAIDU, address, storeName), PKG_BAIDU));
        list.add(new CandidateTarget(Provider.TENCENT, "app", buildAppUri(Provider.TENCENT, address, storeName), PKG_TENCENT));
        list.add(new CandidateTarget(Provider.GEO, "geo", buildAppUri(Provider.GEO, address, storeName), null));
        list.add(new CandidateTarget(Provider.WEB, "web", buildWebFallbackUri(Provider.AMAP, address, storeName), null));
        return list;
    }

    private static String encodeQuery(String value) {
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (UnsupportedEncodingException ex) {
            throw new IllegalStateException("UTF-8 unavailable", ex);
        }
    }
}
