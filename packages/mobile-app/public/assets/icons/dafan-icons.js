/*
 * 搭饭小馆离线 UI 图标引擎（Android WebView 同步加载，普通脚本，非 module）。
 * 暴露 globalThis.DafanIcons：单色描边图标 + 手账插画，全部内联 SVG，零网络依赖。
 * 主题化：所有图形使用 currentColor，可通过 color 继承主题色。
 */
(function () {
  'use strict';

  var DEFAULT_SIZE = 24;
  var DEFAULT_ILLUSTRATION_SIZE = 96;
  var DEFAULT_STROKE = 1.75;
  var ICON_VIEW_BOX = '0 0 24 24';

  var ICONS = {
    // 顶栏与通用操作
    menu: '<path d="M4 6.5h16"/><path d="M4 12h16"/><path d="M4 17.5h16"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    back: '<path d="M19 12H5"/><path d="M11 18l-6-6 6-6"/>',
    'chevron-left': '<path d="M15 18l-6-6 6-6"/>',
    'chevron-right': '<path d="M9 6l6 6-6 6"/>',
    'chevron-up': '<path d="M6 15l6-6 6 6"/>',
    'chevron-down': '<path d="M6 9l6 6 6-6"/>',
    close: '<path d="M6 6l12 12"/><path d="M18 6L6 18"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/>',
    sliders:
      '<path d="M4 6h7"/><circle cx="13.5" cy="6" r="2.5"/><path d="M16 6h4"/>' +
      '<path d="M4 12h2"/><circle cx="8.5" cy="12" r="2.5"/><path d="M11 12h9"/>' +
      '<path d="M4 18h9"/><circle cx="15.5" cy="18" r="2.5"/><path d="M18 18h2"/>',
    refresh:
      '<path d="M20.5 11A8.5 8.5 0 0 0 5.6 5.7L3.5 8"/>' +
      '<path d="M3.5 3.5V8H8"/>' +
      '<path d="M3.5 13a8.5 8.5 0 0 0 14.9 5.3l2.1-2.3"/>' +
      '<path d="M20.5 20.5V16H16"/>',
    sync:
      '<path d="M9 18.5V6.5"/><path d="M5.8 9.6L9 6.4l3.2 3.2"/>' +
      '<path d="M15 5.5v12"/><path d="M11.8 14.4l3.2 3.2 3.2-3.2"/>',
    more:
      '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/>' +
      '<circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>' +
      '<circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    check: '<path d="M4.5 12.5l4.7 4.7L19.5 7"/>',
    copy:
      '<rect x="9" y="9" width="11" height="11" rx="2"/>' +
      '<path d="M6.5 15H5.5A1.5 1.5 0 0 1 4 13.5v-9A1.5 1.5 0 0 1 5.5 3h9A1.5 1.5 0 0 1 16 4.5v1"/>',
    external:
      '<path d="M14 4h6v6"/><path d="M20 4l-8.5 8.5"/>' +
      '<path d="M18 14.5v4a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6h4"/>',
    'arrow-right': '<path d="M4 12h15"/><path d="M13 6l6 6-6 6"/>',

    // 底部 5-Tab 与 13 栏目抽屉
    home:
      '<path d="M3.2 10.6 12 3.4l8.8 7.2"/>' +
      '<path d="M5.2 9.4V20a1 1 0 0 0 1 1h11.6a1 1 0 0 0 1-1V9.4"/>' +
      '<path d="M9.5 21v-6h5v6"/>',
    wheel:
      '<circle cx="12" cy="13" r="9"/>' +
      '<circle cx="12" cy="13" r="2.6"/>' +
      '<path d="M14.86 14.19L19.21 15.98"/>' +
      '<path d="M13.19 15.86L14.98 20.21"/>' +
      '<path d="M10.81 15.86L9.02 20.21"/>' +
      '<path d="M9.14 14.19L4.79 15.98"/>' +
      '<path d="M9.14 11.81L4.79 10.02"/>' +
      '<path d="M10.81 10.14L9.02 5.79"/>' +
      '<path d="M13.19 10.14L14.98 5.79"/>' +
      '<path d="M14.86 11.81L19.21 10.02"/>' +
      '<path d="M12 4V1.6"/>' +
      '<path d="M9.6 1.6h4.8L12 4.2z" fill="currentColor" stroke="none"/>',
    recipes:
      '<path d="M4.5 5.5A2 2 0 0 1 6.5 3.5h13v16h-13a2 2 0 0 0-2 2z"/>' +
      '<path d="M4.5 5.5v14a2 2 0 0 1 2-2h13"/>' +
      '<path d="M8 8h8"/><path d="M8 11.5h5.5"/><path d="M8 15h7"/>',
    discovery: '<circle cx="12" cy="12" r="8.5"/><path d="M16.2 7.8l-2.4 6-6 2.4 2.4-6z"/>',
    inventory:
      '<rect x="4" y="4" width="16" height="6" rx="1.5"/>' +
      '<rect x="4" y="13.5" width="7" height="6.5" rx="1.5"/>' +
      '<rect x="13" y="13.5" width="7" height="6.5" rx="1.5"/>',
    plans:
      '<rect x="5.5" y="4.5" width="13" height="16" rx="2"/>' +
      '<rect x="9" y="2.8" width="6" height="3.4" rx="1"/>' +
      '<path d="M8.5 11l1.6 1.6 2.6-2.9"/><path d="M8.5 16.5h6.5"/>',
    records:
      '<circle cx="5.5" cy="7" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 7H19"/>' +
      '<circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 12H19"/>' +
      '<circle cx="5.5" cy="17" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 17H19"/>',
    shopping:
      '<circle cx="9.5" cy="19" r="1.4"/><circle cx="17" cy="19" r="1.4"/>' +
      '<path d="M3 4h2.2l2.4 10.2a1.5 1.5 0 0 0 1.5 1.2h7.6a1.5 1.5 0 0 0 1.45-1.1L20 8H6"/>',
    tools:
      '<rect x="3.5" y="8" width="17" height="11" rx="2"/>' +
      '<path d="M8.5 8V6.5A1.5 1.5 0 0 1 10 5h4a1.5 1.5 0 0 1 1.5 1.5V8"/>' +
      '<path d="M3.5 13h17"/><rect x="10" y="11.5" width="4" height="3" rx="0.8"/>',
    calendar:
      '<rect x="4" y="5.5" width="16" height="14.5" rx="2"/>' +
      '<path d="M4 10h16"/><path d="M8.5 3.5V7"/><path d="M15.5 3.5V7"/>' +
      '<circle cx="12" cy="15" r="1.3" fill="currentColor" stroke="none"/>',
    statistics:
      '<path d="M4 20.5h16"/><path d="M7 20.5V14"/><path d="M12 20.5V7.5"/>' +
      '<path d="M17 20.5V11"/>',
    favorites:
      '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>' +
      '<path d="M12 16.6c-1-.8-2.7-2-2.7-3.4a1.7 1.7 0 0 1 2.7-1.3 1.7 1.7 0 0 1 2.7 1.3c0 1.4-1.7 2.6-2.7 3.4z"/>',
    settings:
      '<polygon points="22.07 10.4 22.07 13.6 19.68 13.84 18.74 16.13 20.25 18 18 20.25 16.13 18.74 13.84 19.68 13.6 22.07 10.4 22.07 10.16 19.68 7.87 18.74 6 20.25 3.75 18 5.26 16.13 4.32 13.84 1.93 13.6 1.93 10.4 4.32 10.16 5.26 7.87 3.75 6 6 3.75 7.87 5.26 10.16 4.32 10.4 1.93 13.6 1.93 13.84 4.32 16.13 5.26 18 3.75 20.25 6 18.74 7.87 19.68 10.16"/>' +
      '<circle cx="12" cy="12" r="3.2"/>',

    // 弹窗顶栏、业务卡片与状态反馈
    heart:
      '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z"/>',
    'heart-filled':
      '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z" fill="currentColor"/>',
    bookmark: '<path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2-6.5 4.2v-16a1 1 0 0 1 1-1z"/>',
    'bookmark-filled':
      '<path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2-6.5 4.2v-16a1 1 0 0 1 1-1z" fill="currentColor"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    trash:
      '<path d="M3.5 6.5h17"/>' +
      '<path d="M8.5 6.5V4.8A1.3 1.3 0 0 1 9.8 3.5h4.4a1.3 1.3 0 0 1 1.3 1.3v1.7"/>' +
      '<path d="M6.5 6.5 7.4 20a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4l.9-13.5"/>' +
      '<path d="M10 10.5v6.5"/><path d="M14 10.5v6.5"/>',
    share:
      '<circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/>' +
      '<circle cx="18" cy="18.5" r="2.5"/><path d="M8.3 10.8l7.4-4"/>' +
      '<path d="M8.3 13.2l7.4 4"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.4l3.4 2"/>',
    'map-pin':
      '<path d="M12 21s7-5.9 7-11a7 7 0 1 0-14 0c0 5.1 7 11 7 11z"/><circle cx="12" cy="10" r="2.6"/>',
    timer:
      '<circle cx="12" cy="13.8" r="7.2"/><path d="M9.5 3.2h5"/><path d="M12 3.2v3.4"/>' +
      '<path d="M12 10.2v3.6l2.6 1.6"/><path d="M18.4 7.4l1.5-1.5"/>',
    flame:
      '<path d="M12 21c3.9 0 6.5-2.6 6.5-6.1 0-4.5-4-6.3-3.2-11.1-2.6.6-4.3 2.7-4.6 5.2-.9-.7-1.5-1.6-1.7-2.8C7 8.1 5.5 10.7 5.5 14.9 5.5 18.4 8.1 21 12 21z"/>' +
      '<path d="M12 21c-1.6 0-2.7-1.2-2.7-2.7 0-1.7 1.4-2.6 1.2-4.6 1.7.5 2.7 1.9 2.7 3.6"/>',
    bell:
      '<path d="M6 9.5a6 6 0 0 1 12 0c0 3.9 1.2 5.4 2 6.2H4c.8-.8 2-2.3 2-6.2z"/>' +
      '<path d="M10 18.8a2.2 2.2 0 0 0 4 0"/>',
    star: '<polygon points="12 3.1 14.29 9.24 20.84 9.53 15.71 13.61 17.47 19.92 12 16.3 6.53 19.92 8.29 13.61 3.16 9.53 9.71 9.24"/>',
    'star-filled':
      '<polygon points="12 3.1 14.29 9.24 20.84 9.53 15.71 13.61 17.47 19.92 12 16.3 6.53 19.92 8.29 13.61 3.16 9.53 9.71 9.24" fill="currentColor"/>',
    camera:
      '<path d="M4 8.5h3l1.6-2.3A1.4 1.4 0 0 1 9.8 5.5h4.4a1.4 1.4 0 0 1 1.2.7L17 8.5h3a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V10A1.5 1.5 0 0 1 4 8.5z"/>' +
      '<circle cx="12" cy="13.8" r="3.4"/>',
    image:
      '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/>' +
      '<circle cx="8.5" cy="9.5" r="1.6"/><path d="M20.5 15.5 16 11 6.5 19.5"/>',
    utensils:
      '<path d="M8 3.5v6.2a2.4 2.4 0 0 0 4.8 0V3.5"/><path d="M10.4 9.7v10.8"/>' +
      '<path d="M17 20.5V8.2"/><path d="M17 3.5c1.9 1.4 3 3.6 3 6 0 1.7-1 2.8-3 2.8"/>',
    pot:
      '<path d="M4.5 10.5h15"/>' +
      '<path d="M6 10.5v6.5a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-6.5"/>' +
      '<path d="M2.5 13.5h2"/><path d="M19.5 13.5h2"/>' +
      '<path d="M9.5 3.5c0 1.3.9 1.7.9 2.8"/><path d="M13.6 3.5c0 1.3.9 1.7.9 2.8"/>',
    store:
      '<path d="M4 9.5h16V8.3L18.4 4H5.6L4 8.3z"/>' +
      '<path d="M5 9.5V20h14V9.5"/><path d="M9.5 20v-5.5h5V20"/>' +
      '<path d="M12 4v5.5"/>',
    basket:
      '<path d="M3.5 9.5h17l-1.8 9a2 2 0 0 1-2 1.6H7.3a2 2 0 0 1-2-1.6z"/>' +
      '<path d="M8.5 9.5 10.5 4"/><path d="M15.5 9.5 13.5 4"/>' +
      '<path d="M9.5 13v4"/><path d="M14.5 13v4"/>',
    fridge:
      '<rect x="5" y="2.5" width="14" height="19" rx="2.5"/>' +
      '<path d="M5 9.5h14"/>' +
      '<path d="M16 5v2.5"/><path d="M16 12v2.5"/>',
    lock:
      '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/>' +
      '<path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>' +
      '<circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/>',
    unlock:
      '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/>' +
      '<path d="M8 10.5V7.5a4 4 0 0 1 7.7-1.4"/>' +
      '<circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/>',
    shield:
      '<path d="M12 3 20 6v5.5c0 4.5-3.2 7.7-8 9.5-4.8-1.8-8-5-8-9.5V6z"/>' +
      '<path d="M9 12l2.2 2.2 4.3-4.4"/>',
    key:
      '<circle cx="8" cy="15.5" r="3.5"/><path d="M10.5 13 20 3.5"/>' +
      '<path d="M16.5 7 19 9.5"/><path d="M14 9.5 16.5 12"/>',
    cloud: '<path d="M7 18.5h10a4 4 0 0 0 .4-8A6 6 0 0 0 6 11.6 3.5 3.5 0 0 0 7 18.5z"/>',
    'cloud-off':
      '<path d="M7 18.5h10a4 4 0 0 0 .4-8A6 6 0 0 0 6 11.6 3.5 3.5 0 0 0 7 18.5z"/>' +
      '<path d="M3.5 3.5l17 17"/>',
    users:
      '<circle cx="9" cy="8" r="3.5"/><path d="M2.8 19.5a6.2 6.2 0 0 1 12.4 0"/>' +
      '<path d="M16.5 4.8a3.5 3.5 0 0 1 0 6.4"/><path d="M18.2 14.2a6.2 6.2 0 0 1 3 5.3"/>',
    'user-plus':
      '<circle cx="10" cy="8" r="3.5"/><path d="M3.8 19.5a6.2 6.2 0 0 1 12.4 0"/>' +
      '<path d="M18.5 8.5v5"/><path d="M16 11h5"/>',
    unlink:
      '<path d="M18.84 12.25l1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>' +
      '<path d="M5.16 11.75l-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71"/>' +
      '<path d="M8 2v3"/><path d="M2 8h3"/>' +
      '<path d="M16 22v-3"/><path d="M22 16h-3"/>',
    sun:
      '<circle cx="12" cy="12" r="4"/>' +
      '<path d="M12 2.5v2.2"/><path d="M12 19.3v2.2"/>' +
      '<path d="M2.5 12h2.2"/><path d="M19.3 12h2.2"/>' +
      '<path d="M5.3 5.3l1.6 1.6"/><path d="M17.1 17.1l1.6 1.6"/>' +
      '<path d="M18.7 5.3l-1.6 1.6"/><path d="M6.9 17.1l-1.6 1.6"/>',
    moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z"/>',
    'system-theme':
      '<circle cx="12" cy="12" r="8.5"/>' +
      '<path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/>',
    'alert-triangle':
      '<path d="M10.3 4.3 2.9 17a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z"/>' +
      '<path d="M12 9v4.2"/>' +
      '<circle cx="12" cy="16.6" r="0.9" fill="currentColor" stroke="none"/>',
    'alert-circle':
      '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.3"/>' +
      '<circle cx="12" cy="16.2" r="0.9" fill="currentColor" stroke="none"/>',
    info:
      '<circle cx="12" cy="12" r="8.5"/>' +
      '<circle cx="12" cy="8.2" r="0.9" fill="currentColor" stroke="none"/>' +
      '<path d="M12 11.2v5.3"/>',
    'check-circle': '<circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.3l2.6 2.6 5.2-5.4"/>',
    sparkles:
      '<path d="M12 3.2l1.9 5 5 1.9-5 1.9-1.9 5-1.9-5-5-1.9 5-1.9z"/>' +
      '<path d="M18.8 15.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>' +
      '<path d="M5.4 15.6l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z"/>',

    // v3.0 新增图标（6 瓣指针转盘、密钥显隐、4-Tab / 6 项画廊抽屉与厨具线稿）
    'wheel-dial':
      '<circle cx="12" cy="13" r="8"/>' +
      '<circle cx="12" cy="13" r="2"/>' +
      '<path d="M12 5v6M12 15v6M5.1 9l5.2 3M13.7 14l5.2 3M18.9 9l-5.2 3M10.3 14l-5.2 3"/>' +
      '<path d="M9.8 2.2h4.4L12 5.4z" fill="currentColor" stroke="none"/>',
    eye:
      '<path d="M3.5 12C5.8 8.6 8.6 6.5 12 6.5s6.2 2.1 8.5 5.5c-2.3 3.4-5.1 5.5-8.5 5.5S5.8 15.4 3.5 12z"/>' +
      '<circle cx="12" cy="12" r="2.6"/>',
    'eye-off':
      '<path d="M3.5 12C5.8 8.6 8.6 6.5 12 6.5s6.2 2.1 8.5 5.5c-2.3 3.4-5.1 5.5-8.5 5.5S5.8 15.4 3.5 12z"/>' +
      '<circle cx="12" cy="12" r="2.6"/>' +
      '<path d="M4.5 4.5l15 15"/>',
    'menu-drawer': '<path d="M4 7h16"/><path d="M4 12h11"/><path d="M4 17h16"/>',
    'bar-chart': '<path d="M5 19V11"/><path d="M12 19V5"/><path d="M19 19v-8"/>',
    'user-ban':
      '<circle cx="10" cy="8" r="3.5"/>' +
      '<path d="M4 19c0-3.2 2.7-5.5 6-5.5"/>' +
      '<circle cx="17.5" cy="16.5" r="3.5"/>' +
      '<path d="M15.1 14.1l4.8 4.8"/>',
    'sun-moon': '<path d="M12 4a8 8 0 1 0 8 8 6 6 0 0 1-8-8z"/>',
    'lock-open':
      '<rect x="5" y="11" width="14" height="9" rx="2.5"/>' +
      '<path d="M8 11V7.5a4 4 0 0 1 7.5-1.8"/>',
    'fork-spoon':
      '<path d="M7 4v6a2.5 2.5 0 0 0 5 0V4"/>' +
      '<path d="M9.5 4v16"/>' +
      '<path d="M16.5 4c1.7 0 3 1.6 3 3.8 0 1.9-1.1 3.4-2.5 3.7V20"/>',
    'menu-book':
      '<path d="M5 4.5h11a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3v-12z"/>' +
      '<path d="M9 9h6"/><path d="M9 13h4"/>',
    'fridge-pot':
      '<rect x="5" y="3.5" width="14" height="17" rx="2.5"/>' +
      '<path d="M5 10.5h14"/><path d="M8.5 6.8v1.6"/><path d="M8.5 13.5v3"/>',
    'basket-check':
      '<path d="M4 10h16l-1.6 8.5a2 2 0 0 1-2 1.5H7.6a2 2 0 0 1-2-1.5L4 10z"/>' +
      '<path d="M8.5 10L11 4.5"/><path d="M15.5 10L13 4.5"/>' +
      '<path d="M9.5 14.5l2 2 3.5-3.5"/>',
    'pot-pan':
      '<path d="M4 10h13v5.5a3.5 3.5 0 0 1-3.5 3.5h-6A3.5 3.5 0 0 1 4 15.5V10z"/>' +
      '<path d="M17 11.5h3.5"/><path d="M7 7h7"/>',
    'air-fryer':
      '<rect x="6" y="3.5" width="12" height="17" rx="3.5"/>' +
      '<path d="M6 11h12"/><circle cx="12" cy="15" r="1.8"/>',
    oven:
      '<rect x="4" y="5" width="16" height="14" rx="2.5"/>' +
      '<path d="M4 9h16"/><circle cx="8" cy="7" r="0.6" fill="currentColor" stroke="none"/>' +
      '<circle cx="12" cy="7" r="0.6" fill="currentColor" stroke="none"/>' +
      '<rect x="7.5" y="11.5" width="9" height="4.8" rx="1"/>',
    'rice-cooker':
      '<path d="M5 11h14v5a3.5 3.5 0 0 1-3.5 3.5h-7A3.5 3.5 0 0 1 5 16v-5z"/>' +
      '<path d="M6.5 11a5.5 5.5 0 0 1 11 0"/><path d="M10 6h4"/>',
    steamer:
      '<ellipse cx="12" cy="8.5" rx="7" ry="2.5"/>' +
      '<path d="M5 8.5v4c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-4"/>' +
      '<path d="M5 12.5v4c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-4"/>',
    'cast-iron':
      '<circle cx="11" cy="12" r="6.5"/><path d="M17.5 12h4"/><path d="M4.5 12h-2"/>',
    'wifi-sync':
      '<path d="M5 10a10 10 0 0 1 14 0"/><path d="M8 13.2a6 6 0 0 1 8 0"/>' +
      '<circle cx="12" cy="16.8" r="1.3" fill="currentColor" stroke="none"/>',
    navigation: '<polygon points="3 11 21 3 13 21 11 13 3 11"/>',
  };

  var ILLUSTRATIONS = {
    'mascot-pip': {
      viewBox: '0 0 96 96',
      body:
        '<path d="M20 46h56l-3.6 30.5A10 10 0 0 1 62.4 86H33.6A10 10 0 0 1 23.6 76.5z"/>' +
        '<path d="M14 46h68"/>' +
        '<path d="M30 46v-6a18 18 0 0 1 36 0v6"/>' +
        '<circle cx="48" cy="18.6" r="3.2"/>' +
        '<path d="M45.6 16.4c-2-4.8-6-7.6-10.6-8.4"/>' +
        '<path d="M35 8c-6-1-9 3-8 8 5 0 8-3 8-8z"/>' +
        '<path d="M50.4 16.4c2-4.8 6-7.6 10.6-8.4"/>' +
        '<path d="M61 8c6-1 9 3 8 8-5 0-8-3-8-8z"/>' +
        '<rect x="11" y="53" width="9" height="7" rx="3.5"/>' +
        '<rect x="76" y="53" width="9" height="7" rx="3.5"/>' +
        '<circle cx="38" cy="59" r="2.6" fill="currentColor" stroke="none"/>' +
        '<circle cx="58" cy="59" r="2.6" fill="currentColor" stroke="none"/>' +
        '<path d="M27.5 65c1.4 1.5 4 1.5 5.4 0"/>' +
        '<path d="M63.1 65c1.4 1.5 4 1.5 5.4 0"/>' +
        '<path d="M43 68c1.6 2.8 8.4 2.8 10 0"/>',
    },
    'bookmark-ribbon': {
      viewBox: '0 0 32 56',
      body:
        '<path d="M7 4.5h13v40l-6.5-6.6-6.5 6.6z" fill="currentColor" fill-opacity="0.15"/>' +
        '<path d="M7 4.5h13v40l-6.5-6.6-6.5 6.6z"/>' +
        '<path d="M11.5 8h13v36l-6.5-6.6-6.5 6.6z"/>',
    },
    squiggle: {
      viewBox: '0 0 96 16',
      body: '<path d="M4 9.5c5-7 11-7 16 0s11 7 16 0 11-7 16 0 11 7 16 0 11-7 16 0"/>',
    },
    'empty-basket': {
      viewBox: '0 0 96 96',
      body:
        '<path d="M22 42h52l-5.6 33.5A8 8 0 0 1 60.5 82h-25A8 8 0 0 1 27.6 75.5z"/>' +
        '<path d="M16 42h64"/>' +
        '<path d="M34 42c0-12 6-19 14-19s14 7 14 19"/>' +
        '<path d="M40 54v18"/><path d="M56 54v18"/>' +
        '<path d="M38 63h20" stroke-width="1.5" stroke-dasharray="3 5"/>',
    },
    'empty-fridge': {
      viewBox: '0 0 96 96',
      body:
        '<rect x="20" y="10" width="36" height="76" rx="6"/>' +
        '<path d="M20 36h36"/>' +
        '<path d="M50 18v9"/><path d="M50 44v13"/>' +
        '<path d="M28 62h20" stroke-dasharray="3 4"/>' +
        '<path d="M30 74h16" stroke-dasharray="3 4"/>' +
        '<path d="M58 14 80 6v72l-22 8z"/>',
    },
    'empty-recipe': {
      viewBox: '0 0 96 96',
      body:
        '<path d="M48 30c-6.5-6-16.5-9-30-8v50c13.5-1 23.5 2 30 8 6.5-6 16.5-9 30-8V22c-13.5-1-23.5 2-30 8z"/>' +
        '<path d="M48 30v50"/>' +
        '<path d="M24 38h13"/><path d="M24 47h13"/>' +
        '<path d="M59 38h13"/><path d="M59 47h13"/>',
    },
    'empty-store': {
      viewBox: '0 0 96 96',
      body:
        '<path d="M16 34 22 18h52l6 16z"/>' +
        '<path d="M16 34a8 8 0 0 0 16 0 8 8 0 0 0 16 0 8 8 0 0 0 16 0 8 8 0 0 0 16 0"/>' +
        '<path d="M22 34v46h52V34"/><path d="M14 80h68"/>' +
        '<path d="M40 80V60h16v20"/>' +
        '<rect x="28" y="44" width="10" height="10" rx="1.5"/>' +
        '<rect x="58" y="44" width="10" height="10" rx="1.5"/>',
    },
    'empty-record': {
      viewBox: '0 0 96 96',
      body:
        '<rect x="22" y="12" width="52" height="72" rx="6"/>' +
        '<path d="M34 12V7"/><path d="M48 12V7"/><path d="M62 12V7"/>' +
        '<path d="M34 30h28"/>' +
        '<rect x="32" y="42" width="8" height="8" rx="1.5"/><path d="M46 46h16"/>' +
        '<rect x="32" y="58" width="8" height="8" rx="1.5"/><path d="M46 62h16"/>',
    },
    'empty-favorite': {
      viewBox: '0 0 96 96',
      body:
        '<rect x="16" y="20" width="64" height="58" rx="8"/>' +
        '<path d="M16 33h64"/>' +
        '<path d="M24 26.5h9"/>' +
        '<polygon points="48 39 51.6 48.2 61.4 48.6 53.9 54.8 56.4 64.3 48 58.9 39.6 64.3 42.1 54.8 34.6 48.6 44.4 48.2"/>',
    },
    'empty-tool': {
      viewBox: '0 0 96 96',
      body:
        '<path d="M14 40h68"/>' +
        '<path d="M20 40v32a8 8 0 0 0 8 8h40a8 8 0 0 0 8-8V40"/>' +
        '<path d="M10 48h6"/><path d="M80 48h6"/>' +
        '<path d="M34 40V32a6 6 0 0 1 6-6h16a6 6 0 0 1 6 6v8"/>' +
        '<path d="M40 22c0-4 3-5 3-8"/><path d="M54 22c0-4 3-5 3-8"/>' +
        '<path d="M30 56h36" stroke-dasharray="3 4"/>',
    },
    'empty-plan': {
      viewBox: '0 0 96 96',
      body:
        '<rect x="20" y="16" width="56" height="68" rx="6"/>' +
        '<path d="M20 32h56"/>' +
        '<path d="M34 16v-6"/><path d="M62 16v-6"/>' +
        '<path d="M34 44l6 6 12-13"/>' +
        '<path d="M34 64h28" stroke-dasharray="3 4"/>' +
        '<path d="M34 74h18" stroke-dasharray="3 4"/>',
    },
  };

  function has(map, key) {
    return Object.prototype.hasOwnProperty.call(map, key);
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (char) {
      switch (char) {
        case '&':
          return '&amp;';
        case '<':
          return '&lt;';
        case '>':
          return '&gt;';
        case '"':
          return '&quot;';
        default:
          return '&#39;';
      }
    });
  }

  function toPositiveNumber(value, fallback) {
    var parsed = typeof value === 'number' ? value : NaN;
    if (typeof value === 'string' && value.trim() !== '') {
      parsed = Number(value.trim());
    }
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
    return fallback;
  }

  function normalizeOptions(options, defaultSize) {
    var raw = options && typeof options === 'object' ? options : {};
    var title = typeof raw.title === 'string' ? raw.title : '';
    var ariaLabel = typeof raw.ariaLabel === 'string' ? raw.ariaLabel : '';
    if (!ariaLabel && title) {
      ariaLabel = title;
    }
    return {
      size: toPositiveNumber(raw.size, defaultSize),
      strokeWidth: toPositiveNumber(raw.strokeWidth, DEFAULT_STROKE),
      className: typeof raw.className === 'string' ? raw.className : '',
      title: title,
      ariaLabel: ariaLabel,
    };
  }

  function render(entry, options, defaultSize) {
    var opt = normalizeOptions(options, defaultSize);
    var attrs = [
      '<svg viewBox="' + entry.viewBox + '"',
      'width="' + opt.size + '"',
      'height="' + opt.size + '"',
      'fill="none"',
      'stroke="currentColor"',
      'stroke-width="' + opt.strokeWidth + '"',
      'stroke-linecap="round"',
      'stroke-linejoin="round"',
    ];
    if (opt.className) {
      attrs.push('class="' + escapeHtml(opt.className) + '"');
    }
    if (opt.ariaLabel) {
      attrs.push('role="img"', 'aria-label="' + escapeHtml(opt.ariaLabel) + '"');
    } else {
      attrs.push('aria-hidden="true"', 'focusable="false"');
    }
    var title = opt.title ? '<title>' + escapeHtml(opt.title) + '</title>' : '';
    return attrs.join(' ') + '>' + title + entry.body + '</svg>';
  }

  function resolveKey(name) {
    return typeof name === 'string' ? name.trim() : '';
  }

  function svg(name, options) {
    var key = resolveKey(name);
    if (!key || !has(ICONS, key)) {
      return '';
    }
    return render({ viewBox: ICON_VIEW_BOX, body: ICONS[key] }, options, DEFAULT_SIZE);
  }

  function illustration(name, options) {
    var key = resolveKey(name);
    if (!key || !has(ILLUSTRATIONS, key)) {
      return '';
    }
    return render(ILLUSTRATIONS[key], options, DEFAULT_ILLUSTRATION_SIZE);
  }

  function sortedKeys(map) {
    return Object.keys(map).sort();
  }

  function mountOne(scope, attribute, marker, renderer) {
    var nodes = scope.querySelectorAll('[' + attribute + ']');
    var count = 0;
    for (var i = 0; i < nodes.length; i += 1) {
      var element = nodes[i];
      if (element.getAttribute(marker) === 'true') {
        continue;
      }
      var name = element.getAttribute(attribute);
      var options = {
        size: element.getAttribute(attribute + '-size'),
        className: element.getAttribute(attribute + '-class'),
        strokeWidth: element.getAttribute(attribute + '-stroke'),
        ariaLabel: element.getAttribute(attribute + '-label') || element.getAttribute('aria-label'),
      };
      var markup = renderer(name, options);
      if (!markup) {
        continue;
      }
      element.innerHTML = markup;
      element.setAttribute(marker, 'true');
      count += 1;
    }
    return count;
  }

  function mount(root) {
    var scope = root;
    if (scope === undefined || scope === null) {
      scope = globalThis.document;
    }
    if (!scope || typeof scope.querySelectorAll !== 'function') {
      return 0;
    }
    return (
      mountOne(scope, 'data-dafan-icon', 'data-dafan-icon-mounted', svg) +
      mountOne(scope, 'data-dafan-illustration', 'data-dafan-illustration-mounted', illustration)
    );
  }

  globalThis.DafanIcons = {
    has: function (name) {
      var key = resolveKey(name);
      return Boolean(key) && (has(ICONS, key) || has(ILLUSTRATIONS, key));
    },
    names: function () {
      return sortedKeys(ICONS);
    },
    illustrationNames: function () {
      return sortedKeys(ILLUSTRATIONS);
    },
    svg: svg,
    illustration: illustration,
    mount: mount,
  };
})();
