import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * T-M5-3 五大业务列表页契约测试。
 *
 * 1) 五页静态切片红线：零 font-black / 800·900 字重、零旧硬编码色值、零骨架 Emoji、
 *    零 squiggle / bookmark-ribbon 越界、零「小卖部」「排入便当」与 .plan-* 死类，
 *    并冻结各页既有 DOM ID 与页头结构。
 * 2) 五个 render* 函数体契约：100% createElement + textContent，零 innerHTML 系 API；
 *    动效 #13 水位 / 勾选弹跳、空备注零便签、拍立得只承载真实照片。
 * 3) #modalRecordForm 五星组件与 3 槽拍立得：隐藏 select 的 5 档 + null / unrepresentable
 *    三态契约、adapter 提交端读取口径、拍立得双端同步函数。
 *
 * 浏览器几何/动效断言见 `chromium-safe-area.test.ts` 的 M5-AC4 / M5-AC5。
 */

const HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');
const ADAPTER_PATH = resolve(import.meta.dirname, '..', 'public', 'google2-adapter.js');
const ICONS_PATH = resolve(
  import.meta.dirname,
  '..',
  'public',
  'assets',
  'icons',
  'dafan-icons.js',
);

const html = readFileSync(HTML_PATH, 'utf8');
const adapter = readFileSync(ADAPTER_PATH, 'utf8');
const iconsSource = readFileSync(ICONS_PATH, 'utf8');

function anchorIndex(marker: string, label: string): number {
  const index = html.indexOf(marker);
  if (index < 0) throw new Error(`index.html 未能定位 ${label}（锚点：${marker}）`);
  return index;
}

const sliceCache = new Map<string, string>();
function cachedSlice(key: string, factory: () => string): string {
  if (!sliceCache.has(key)) sliceCache.set(key, factory());
  return sliceCache.get(key)!;
}

/** 页面切片：从 `id="page-x"` 起到下一个 `<section`。 */
function pageSlice(id: string): string {
  return cachedSlice('page:' + id, () => {
    const start = anchorIndex(`id="${id}"`, `# ${id}`);
    const end = html.indexOf('<section', start + 1);
    if (end < 0) throw new Error(`index.html 未能定位 #${id} 之后的下一个 section`);
    return html.slice(start, end);
  });
}

/** 函数体切片：从起点到下一个锚点。 */
function functionSlice(startMarker: string, endMarker: string, label: string): string {
  return cachedSlice('fn:' + label, () => {
    const start = anchorIndex(startMarker, label);
    const end = html.indexOf(endMarker, start + startMarker.length);
    if (end < 0) throw new Error(`index.html 未能定位 ${label} 的结束锚点 ${endMarker}`);
    return html.slice(start, end);
  });
}

const PAGE_IDS = ['page-inventory', 'page-shopping', 'page-tools', 'page-plans', 'page-records'];

const pages = PAGE_IDS.map((id) => ({ id, slice: pageSlice(id) }));

const renderers = [
  {
    label: 'renderInventory',
    body: () =>
      functionSlice('function renderInventory(', 'function setInventoryFilter(', 'renderInventory'),
  },
  {
    label: 'renderPlans',
    body: () => functionSlice('function renderPlans(', 'function renderRecords(', 'renderPlans'),
  },
  {
    label: 'renderRecords',
    body: () =>
      functionSlice('function renderRecords(', '// 【VAN-140】购物清单渲染', 'renderRecords'),
  },
  {
    label: 'renderShoppingList',
    body: () =>
      functionSlice('function renderShoppingList(', '// 【补量入库弹窗】', 'renderShoppingList'),
  },
  {
    label: 'renderTools',
    body: () =>
      functionSlice('function renderTools(', 'function handleToolFormSubmit(', 'renderTools'),
  },
];

/** 旧皮肤硬编码色值与 Tailwind 灰阶残留：五页必须清零。 */
const LEGACY_TOKENS = [
  '#FF6B57',
  '#FFE4DE',
  '#FFF9F6',
  '#FFFDF0',
  '#FEE8B8',
  '#F0E8DC',
  '#FEDBC5',
  '#FAF7F2',
  '#FCFAF7',
  '#2D2621',
  '#FFF0ED',
  'font-black',
  'text-stone-',
  'bg-stone-',
  'text-emerald-',
  'bg-emerald-',
  'text-amber-',
  'bg-amber-',
  'text-red-',
  'bg-red-',
  'neo-card',
  'neo-btn',
  'pill-btn',
  'shadow-[var(--shadow-bento',
];

/** 骨架层 Emoji：数据层 icon 槽位（sanitizeIconText）不在此切片内。 */
const SKELETON_EMOJI = [
  '🥬',
  '🥩',
  '🐟',
  '🥚',
  '🍚',
  '🧂',
  '📦',
  '🧹',
  '📥',
  '✏️',
  '✕',
  '🗑️',
  '⚠️',
  '🥢',
  '🍱',
  '🥗',
  '🍵',
  '🍙',
  '★',
  '✓',
  '🍳',
];

describe('五页静态切片红线（AC1~AC5）', () => {
  it('五页切片零 font-black / 800·900 字重 / 8px 字号', () => {
    for (const { id, slice } of pages) {
      expect(slice, `#${id} 残留 font-black`).not.toContain('font-black');
      expect(slice, `#${id} 残留 800/900 字重`).not.toMatch(/font-weight\s*:\s*(800|900)/i);
      expect(slice, `#${id} 残留 8px 字号`).not.toContain('8px');
    }
  });

  it('五页切片零旧硬编码色值与旧畸形类名', () => {
    for (const { id, slice } of pages) {
      const lower = slice.toLowerCase();
      for (const token of LEGACY_TOKENS) {
        expect(lower, `#${id} 残留旧标记 ${token}`).not.toContain(token.toLowerCase());
      }
    }
  });

  it('五页切片零骨架 Emoji（数据层受控 Emoji 只在 render 函数内）', () => {
    for (const { id, slice } of pages) {
      for (const emoji of SKELETON_EMOJI) {
        expect(slice, `#${id} 残留骨架 Emoji ${emoji}`).not.toContain(emoji);
      }
    }
  });

  it('五页均使用 .m5-page-head 页头 + 单行 .lip-button 主操作', () => {
    for (const { id, slice } of pages) {
      expect(slice, `#${id} 缺少 .m5-page-head`).toContain('m5-page-head');
      expect(slice, `#${id} 缺少 .lip-button 主操作`).toContain('lip-button');
      expect(slice, `#${id} 页头主操作必须 nowrap 单行`).toContain('m5-head-action');
      expect(slice, `#${id} 页头动作必须带 plus SVG`).toContain('data-dafan-icon="plus"');
    }
  });

  it('Butter Hatch 边界：五页零 squiggle / 零 bookmark-ribbon', () => {
    for (const { id, slice } of pages) {
      expect(slice, `#${id} 出现 squiggle（仅收藏页允许）`).not.toContain('squiggle');
      expect(slice, `#${id} 出现 bookmark-ribbon（本批无已收藏卡）`).not.toContain(
        'bookmark-ribbon',
      );
    }
  });

  it('五页零 position: fixed（M2-AC1 fixedDescendantCount 必须为 0）', () => {
    for (const { id, slice } of pages) {
      expect(slice, `#${id} 新增 position: fixed`).not.toMatch(/position\s*:\s*fixed/);
    }
  });

  it('五页内严禁「小卖部」「排入便当」等旧文案与 .plan-* 死类', () => {
    expect(html, 'index.html 残留「小卖部」').not.toContain('小卖部');
    expect(html, 'index.html 残留「排入便当」').not.toContain('排入便当');
    for (const dead of [
      'plan-desktop-title',
      'plan-mobile-title',
      'plan-inline-edit-btn',
      'plan-col-edit-btn',
    ]) {
      expect(html, `index.html 残留死类 ${dead}`).not.toContain(dead);
    }
  });
});

describe('#page-inventory（AC1）', () => {
  const slice = pageSlice('page-inventory');

  it('页头计数 statInventoryCount 走衬线数字，保留录入食材按钮', () => {
    expect(slice).toContain('id="statInventoryCount"');
    expect(slice).toMatch(/id="statInventoryCount"[^>]*class="font-serif-display"/);
    expect(slice).toContain("BentoModal.open('ingredientForm')");
  });

  it('8 颗分类胶囊在单行 .pill-scroll-track 内，保留全部 ID / data-category / onclick', () => {
    const groupIndex = slice.indexOf('id="inventoryFilterGroup"');
    expect(groupIndex).toBeGreaterThan(-1);
    const groupTagStart = slice.lastIndexOf('<div', groupIndex);
    expect(slice.slice(groupTagStart, groupIndex)).toContain('pill-scroll-track');
    // 禁止折行容器
    expect(slice.slice(groupTagStart, groupIndex)).not.toContain('flex-wrap');

    const categories: Array<[string, string]> = [
      ['tabInv-all', 'all'],
      ['tabInv-veg', '蔬菜'],
      ['tabInv-meat', '肉禽'],
      ['tabInv-seafood', '水产'],
      ['tabInv-dairy', '蛋奶豆制'],
      ['tabInv-staple', '主食粮油'],
      ['tabInv-seasoning', '调味'],
      ['tabInv-other', '其他'],
    ];
    for (const [tabId, category] of categories) {
      expect(slice, `缺少胶囊 #${tabId}`).toContain(`id="${tabId}"`);
      expect(slice, `胶囊 #${tabId} 缺少 data-category="${category}"`).toContain(
        `data-category="${category}"`,
      );
      expect(slice, `胶囊 #${tabId} 未绑定 setInventoryFilter`).toContain(
        `setInventoryFilter('${category}')`,
      );
    }
    expect(slice).toContain('id="countInv-all"');
    for (const category of ['蔬菜', '肉禽', '水产', '蛋奶豆制', '主食粮油', '调味', '其他']) {
      expect(slice, `缺少计数 #countInv-${category}`).toContain(`id="countInv-${category}"`);
    }
    // 胶囊全部是 .lip-chip（非旧 .pill-btn）
    const chips = [...slice.matchAll(/class="lip-chip m5-chip[^"]*"/g)].length;
    expect(chips, `分类胶囊数量=${chips}（应为 8）`).toBe(8);
  });

  it('renderInventory 空态用 col-span-full 全宽卡片 + empty-fridge 96px 插画，区分双态文案', () => {
    const body = renderers[0]!.body();
    expect(body, '空态缺少 col-span-full').toContain('col-span-full');
    expect(body, '空态缺少 empty-fridge 插画').toContain('empty-fridge');
    expect(body, '空态插画未用 96px').toContain("'96'");
    expect(body, '空态未区分筛选态（currentInventoryFilter）').toContain('currentInventoryFilter');
    expect(body, '空态缺少全库为空文案').toContain('冰箱食材库还空着');
    expect(body, '空态缺少分类为空文案').toContain('这个分类下还没有食材');
    expect(body, '空态缺少快捷录入按钮').toContain("BentoModal.open('ingredientForm')");
  });

  it('食材卡挂 .lip-card 并携带 data-pantry-id（morph 源命中）', () => {
    const body = renderers[0]!.body();
    expect(body, '食材卡缺少 lip-card').toContain('lip-card');
    expect(body, '食材卡缺少 data-pantry-id').toContain('data-pantry-id');
    expect(body, '食材卡未绑定 ingredientDetail').toContain("BentoModal.open('ingredientDetail'");
    expect(body, '残留旧「档案 →」裸字符链接').not.toContain('档案 →');
  });

  it('动效 #13 液态水位：420ms cubic-bezier(0.22, 1, 0.36, 1) + scaleX 变量 + 语义分档', () => {
    const body = renderers[0]!.body();
    expect(body, '缺少水位填充节点').toContain('m5-meter-fill');
    expect(body, '缺少 --m5-meter-scale 写入').toContain('--m5-meter-scale');
    expect(body, '缺少语义分档 tone-danger').toContain('tone-danger');
    expect(html, '缺少 420ms 水位过渡').toMatch(
      /\.m5-meter-fill\s*\{[^}]*transition\s*:\s*transform\s+420ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/,
    );
    expect(body, '水位未按 expireDaysLeft 映射').toContain('expireDaysLeft');
  });

  it('confirmDeletePantryItem 文案已净化为「冰箱食材库」', () => {
    const body = functionSlice(
      'function confirmDeletePantryItem(',
      'function confirmDeleteStore(',
      'confirmDeletePantryItem',
    );
    expect(body).toContain('确定要从冰箱食材库中移除');
  });
});

describe('#page-shopping（AC2）', () => {
  const slice = pageSlice('page-shopping');

  it('主操作 + 添加提到页头，副标题实时显示待买/总项数', () => {
    expect(slice).toContain('id="shoppingPendingCount"');
    expect(slice).toContain('id="shoppingTotalCount"');
    expect(slice).toMatch(/id="shoppingPendingCount"[^>]*class="font-serif-display"/);
    expect(slice).toContain("BentoModal.open('shoppingForm')");
    // 页头按钮文案已精炼为「添加」，不再出现「+ 添加物品」长文案
    expect(slice).not.toContain('添加物品');
  });

  it('次级批量工具栏独立成行，移除裸 Emoji 并调用真实批量入口', () => {
    expect(slice).toContain('id="shoppingBulkToolbar"');
    expect(slice).toContain('id="btnShoppingImport"');
    expect(slice).toContain('id="btnShoppingClear"');
    expect(slice).toContain('已购入库');
    expect(slice).toContain('清理已购');
    expect(slice).toContain('importCheckedShoppingToPantry()');
    expect(slice).toContain('clearCompletedShoppingItems()');
    expect(slice).toContain('data-dafan-icon="basket"');
    expect(slice).toContain('data-dafan-icon="check-circle"');
  });

  it('renderShoppingList 空清单隐藏工具栏 / 零勾选禁用双键 / 空态引导', () => {
    const body = renderers[3]!.body();
    expect(body, '未读取 shoppingBulkToolbar').toContain('shoppingBulkToolbar');
    expect(body, '空清单未隐藏工具栏').toContain(
      "toolbar.classList.toggle('hidden', items.length === 0)",
    );
    expect(body, '零勾选未禁用按钮').toContain('bulkDisabled');
    expect(body, '未写 aria-disabled').toContain('aria-disabled');
    expect(body, '空态缺少 empty-basket 插画').toContain('empty-basket');
    expect(body, '空态缺少 lip-card').toContain('lip-card');
  });

  it('购物条目规格：仅纯数字走衬线等宽，中文单位保持普通文本', () => {
    const body = renderers[3]!.body();
    // 规格文本可能混排中文（「10 个」「1份」「适量」），绝不能整段塞进 .font-serif-display
    expect(body, '规格未按数字片段切分').toContain('amountText.split(');
    expect(body, '数字片段未包裹衬线等宽类').toContain("'font-serif-display m5-meta-num'");
    expect(body, '非数字片段未走普通文本节点').toContain('document.createTextNode(part)');
    expect(body, '数字片段缺少正则判定').toMatch(/\^\\d\+\(\?:\[.,\]\\d\+\)\?\$/);
    // 源码层面不允许再出现「整段 amountText 直接进衬线 span」的旧写法
    expect(body).not.toContain("'font-serif-display m5-meta-num', amountText");
  });

  it('toolsCountBadge 数字走衬线等宽、中文单位走普通文本，文案仍为「N 件设备在库」', () => {
    const body = renderers[4]!.body();
    expect(body, '缺少数字衬线片段').toMatch(
      /createDomElement\('span',\s*'font-serif-display',\s*String\(tools\.length\)\)/,
    );
    expect(body, '缺少中文单位文本节点').toContain("document.createTextNode(' 件设备在库')");
    expect(body, '仍残留整段 textContent 直写').not.toContain('`${tools.length} 件设备在库`');
  });

  it('购物条目卡：原生 checkbox + 乐观切换回滚 + 动效 #13 勾选弹跳 + 36px 图标键', () => {
    const body = renderers[3]!.body();
    expect(body, '缺少原生 checkbox').toContain("checkbox.type = 'checkbox'");
    expect(body, '缺少乐观切换回滚').toContain('rollback');
    expect(body, '缺少勾选弹簧动画类').toContain('is-check-pop');
    expect(body, '缺少 prefersReducedMotion 降级守卫').toContain('prefersReducedMotion()');
    expect(body, '缺少 .lap-icon-btn 列表圆键').toContain('lip-icon-btn');
    expect(body, '编辑键缺少 edit 图标').toContain("createM5Icon('', 'edit'");
    expect(body, '删除键缺少 trash 图标').toContain("createM5Icon('', 'trash'");
    expect(body, '残留裸铅笔字符').not.toContain('✏️');
    expect(body, '残留裸叉号字符').not.toContain('✕');
  });
});

describe('#page-tools（AC3）', () => {
  const slice = pageSlice('page-tools');

  it('toolsCountBadge 收归页头副标题，消除页头三元素对撞', () => {
    expect(slice).toContain('id="toolsCountBadge"');
    const headIndex = slice.indexOf('m5-page-head');
    const badgeIndex = slice.indexOf('id="toolsCountBadge"');
    const headEnd = slice.indexOf('</header>', headIndex);
    expect(headIndex).toBeGreaterThan(-1);
    expect(badgeIndex, 'toolsCountBadge 必须在页头内').toBeGreaterThan(headIndex);
    expect(badgeIndex).toBeLessThan(headEnd);
    expect(slice, '页头副标题未包裹 toolsCountBadge').toMatch(
      /<p class="m5-page-sub">[^<]*<span id="toolsCountBadge"/,
    );
  });

  it('renderTools 卡片 .lip-card + 36px 图标圆键 + 长标题安全截断，移除 w-5 h-5 绝对定位角点', () => {
    const body = renderers[4]!.body();
    expect(body, '工具卡缺少 lip-card').toContain('lip-card');
    expect(body, '工具卡缺少 data-tool-id').toContain('data-tool-id');
    expect(body, '缺少 m5-row-title 长标题').toContain('m5-row-title');
    expect(body, '缺少 lip-icon-btn 圆键').toContain('lip-icon-btn');
    expect(body, '残留 20px 绝对定位角点').not.toContain('w-5 h-5');
    expect(body, '残留裸叉号').not.toContain('✕');
    expect(body, '残留裸铅笔').not.toContain('✏️');
    expect(body, '空态残留裸煎锅 Emoji').not.toContain('🍳');
    expect(body, '空态缺少 empty-tool 插画').toContain('empty-tool');
    expect(body, '空态缺少录入设备按钮').toContain('录入设备');
    expect(body, '分类徽标应走 m5-state-chip').toContain('m5-state-chip');
  });
});

describe('#page-plans（AC4）', () => {
  const slice = pageSlice('page-plans');
  const body = () => renderers[1]!.body();

  it('页头 .m5-page-head + 添加排餐按钮', () => {
    expect(slice).toContain('m5-page-head');
    expect(slice).toContain('添加排餐');
    expect(slice).toContain("BentoModal.open('planPicker')");
  });

  it('保留滚动位置保持 / 逾期判定 / 活跃记录三态 / 全部事件闭包', () => {
    const source = body();
    expect(source, '缺少 prevScrollY 滚动保持').toContain('prevScrollY');
    expect(source, '缺少 isOverdue 逾期判定').toContain('isOverdue');
    expect(source, '缺少 findPlanActiveRecord').toContain('findPlanActiveRecord');
    expect(source, '缺少 DRAFT 草稿判定').toContain("'DRAFT'");
    expect(source, '缺少 CONFIRMED 已确认判定').toContain("'CONFIRMED'");
    expect(source, '缺少 checkin 打卡').toContain('plans.checkin(planId)');
    expect(source, '缺少 uncheckin 取消打卡').toContain('plans.uncheckin(planId)');
    expect(source, '缺少 confirmMealRecord 确认已用餐').toContain('confirmMealRecord(');
    expect(source, '缺少 openEditPlan').toContain('openEditPlan(planId)');
    expect(source, '缺少 confirmDeletePlan').toContain('confirmDeletePlan(planId)');
  });

  it('上下双层：上层 36px 编辑删除圆键，下层打卡行动条 nowrap 按钮', () => {
    const source = body();
    expect(source, '缺少上层行容器').toContain('m5-row-head');
    expect(source, '缺少下层行动条').toContain('m5-plan-actionbar');
    expect(source, '缺少 36px 圆键组').toContain('m5-row-actions');
    expect(source, '缺少打卡按钮类').toContain('m5-plan-btn');
    expect(source, '逾期徽标应使用 alert-triangle 单色 SVG').toContain(
      "createM5Icon('m5-meta-icon', 'alert-triangle'",
    );
    expect(source, '已打卡徽标应使用 check-circle 单色 SVG').toContain(
      "createM5Icon('m5-meta-icon', 'check-circle'",
    );
    expect(source, '残留裸警告 Emoji').not.toContain('⚠️');
    expect(source, '残留裸勾字符').not.toContain('✓');
    expect(source, '残留裸铅笔').not.toContain('✏️');
    expect(source, '残留裸垃圾桶').not.toContain('🗑️');
    // 标题必须 1~2 行舒展，不再与编辑按钮同行
    expect(source, '标题未使用 m5-row-title').toContain("'m5-row-title'");
    expect(source, '标题仍残留 truncate 单行挤压写法').not.toContain('truncate');
  });

  it('空态 .lip-card.m5-empty + empty-plan 插画 + 添加排餐引导', () => {
    const source = body();
    expect(source).toContain('empty-plan');
    expect(source).toContain('还没有排餐计划');
    expect(source).toContain("BentoModal.open('planPicker')");
  });
});

describe('#page-records（AC5）', () => {
  const slice = pageSlice('page-records');
  const body = () => renderers[2]!.body();

  it('页头 .m5-page-head + 记录这一餐按钮', () => {
    expect(slice).toContain('m5-page-head');
    expect(slice).toContain('记录这一餐');
    expect(slice).toContain("BentoModal.open('recordForm')");
  });

  it('顶行只放图标 + 标题 + 36px 编辑删除圆键，元数据独立成行', () => {
    const source = body();
    expect(source, '缺少 m5-row-head 顶行').toContain('m5-row-head');
    expect(source, '缺少 m5-record-meta 元数据行').toContain('m5-record-meta');
    expect(source, '缺少 lip-icon-btn 圆键组').toContain('m5-row-actions');
    expect(source, '编辑键缺少 edit 图标').toContain("createM5Icon('', 'edit'");
    expect(source, '删除键缺少 trash 图标').toContain("createM5Icon('', 'trash'");
    expect(source, '元数据行缺少 ¥ 衬线数字').toContain("'font-serif-display m5-meta-num', '¥'");
    expect(source, '元数据行缺少 kcal 衬线数字').toContain(
      "'font-serif-display m5-meta-num', String(rec.calories)",
    );
    expect(source, '饱腹感残留裸 Emoji').not.toContain('🥢');
    expect(source, '饱腹感残留裸 Emoji').not.toContain('🍱 八分饱');
  });

  it('只读星级用 star / star-filled 单色 SVG，支持小数比例填充', () => {
    const source = body();
    expect(source, '缺少 m5-rating-read').toContain('m5-rating-read');
    expect(source, '缺少 m5-rating-fill 比例裁切').toContain('m5-rating-fill');
    expect(source, '缺少 star-filled 图标').toContain("'star-filled'");
    expect(source, '残留裸 ★ repeat 写法').not.toContain("'★'.repeat");
  });

  it('心得便签：仅非空白 notes 才渲染 m5-note-card', () => {
    const source = body();
    expect(source, '缺少 m5-note-card').toContain('m5-note-card');
    expect(source, '便签渲染未做非空白判定').toContain(
      "if (rec.notes && String(rec.notes).trim() !== '')",
    );
    expect(source, '注释必须声明空备注零便签').toContain('空备注');
  });

  it('随餐实拍：3 张以内微倾拍立得 + 图1..3 角标 + 灯箱点击', () => {
    const source = body();
    expect(source, '缺少 m5-polaroid-row').toContain('m5-polaroid-row');
    expect(source, '缺少 m5-polaroid 贴纸').toContain('m5-polaroid');
    expect(source, '未限制最多 3 张').toContain('photos.slice(0, 3)');
    expect(source, '缺少 图1..3 角标').toContain('图${pIdx + 1}');
    expect(source, '未绑定灯箱').toContain('openImageLightbox(safeSrc)');
    expect(source, '拍立得必须经 safeImageSource 过滤').toContain('safeImageSource(src)');
  });

  it('草稿行动条仅在 isDraft 渲染且按钮单行', () => {
    const source = body();
    expect(source).toContain('m5-record-draftbar');
    expect(source).toContain('确认已用餐');
    expect(source).toMatch(/if \(isDraft\) \{[\s\S]*?m5-record-draftbar/);
  });

  it('CSS：拍立得纸底走 token，三档受控倾角，且不倾斜空白槽', () => {
    expect(html).toMatch(/\.m5-polaroid\s*\{[^}]*background\s*:\s*var\(--color-sticker-white\)/);
    expect(html, '缺少 -2deg 倾角').toContain('--m5-tilt:-2deg');
    expect(html, '缺少 1.8deg 倾角').toContain('--m5-tilt:1.8deg');
    expect(html, '缺少 -1.2deg 倾角').toContain('--m5-tilt:-1.2deg');
    expect(html, '空相框不得带倾角').not.toMatch(/\.m4-photo-slot\s*\{[^}]*transform\s*:\s*rotate/);
  });
});

describe('#modalRecordForm 五星组件与拍立得（AC5 动效 #15）', () => {
  const modalSlice = functionSlice(
    'id="modalRecordForm"',
    'id="modalShoppingForm"',
    'modalRecordForm',
  );

  it('隐藏 select 保留 5 档且五档齐全（5/4/3/2/1）', () => {
    expect(modalSlice).toContain('id="formRecordRating"');
    expect(modalSlice).toContain('m5-sr-select');
    for (const value of ['5', '4', '3', '2', '1']) {
      expect(modalSlice, `缺少 value="${value}" 档位`).toContain(`<option value="${value}">`);
    }
  });

  it('五星交互组件：5 颗 40px button + data-star + aria-label + 清除按钮 + 状态文案', () => {
    expect(modalSlice).toContain('id="recordRatingStars"');
    const starButtons = [...modalSlice.matchAll(/class="m5-star-btn" data-star="(\d)"/g)].map(
      (m) => m[1],
    );
    expect(starButtons).toEqual(['1', '2', '3', '4', '5']);
    for (const star of ['1', '2', '3', '4', '5']) {
      expect(modalSlice, `缺少 ${star} 星 aria-label`).toContain(`aria-label="${star} 星"`);
    }
    expect(modalSlice).toContain('id="btnClearRecordRating"');
    expect(modalSlice).toContain('id="recordRatingState"');
    expect(modalSlice).toContain('aria-live="polite"');
    expect(html).toMatch(/\.m5-star-btn\s*\{[^}]*width\s*:\s*40px[^}]*height\s*:\s*40px/);
  });

  it('动效 #15 关键帧：scale(0.4 → 1.15 → 1) + 280ms + 60ms 错峰', () => {
    expect(html).toContain('@keyframes m5-star-pop');
    expect(html).toMatch(/@keyframes m5-star-pop\s*\{[^}]*scale\(0\.4\)/);
    expect(html).toMatch(/@keyframes m5-star-pop\s*\{[\s\S]*?scale\(1\.15\)/);
    expect(html).toMatch(/\.m5-star-btn\.is-star-pop\s*\{[^}]*280ms/);
    expect(html).toMatch(
      /\.m5-star-btn\.is-star-pop\s*\{[^}]*cubic-bezier\(0\.34,\s*1\.56,\s*0\.64,\s*1\)/,
    );
    const sync = functionSlice(
      'function syncRecordRatingStars(',
      'function applyRecordRatingSelection(',
      'syncRecordRatingStars',
    );
    expect(sync, '错峰步长必须为 60ms').toContain('index * 60');
    expect(sync, '初始化回显不得播动画（缺少 animate 开关）').toContain('options.animate');
    expect(sync, '缺少动效开关守卫').toContain('prefersReducedMotion()');
    expect(sync, '图标切换后必须重挂父容器').toContain('window.DafanIcons?.mount?.(button)');
    expect(sync, '切换图标前必须移除 mounted 标记').toContain(
      "removeAttribute('data-dafan-icon-mounted')",
    );
  });

  it('点击第 k 颗星写入 select 并标 filled；再次点击同值或清除按钮回到 empty', () => {
    const apply = functionSlice(
      'function applyRecordRatingSelection(',
      'function installRecordRatingStars(',
      'applyRecordRatingSelection',
    );
    expect(apply, '未写 select.value').toContain('select.value = String(numeric)');
    expect(apply, '未标 filled').toContain("select.dataset.valueState = 'filled'");
    expect(apply, '未标 empty').toContain("select.dataset.valueState = 'empty'");

    const install = functionSlice(
      'function installRecordRatingStars(',
      'window.clearRecordRating =',
      'installRecordRatingStars',
    );
    expect(install, '再次点击当前星级未清除').toContain('current === starIndex');
    expect(install, '点击后未触发错峰动画').toContain('{ animate: true }');

    const clear = functionSlice(
      'function clearRecordRating(',
      'function installRecordRatingStars(',
      'clearRecordRating',
    );
    expect(clear, 'clearRecordRating 必须重置到未评态').toContain(
      'applyRecordRatingSelection(null)',
    );
  });

  it('同步组件对 unrepresentable 小数评分如实显示原值且不破状态', () => {
    const sync = functionSlice(
      'function syncRecordRatingStars(',
      'function applyRecordRatingSelection(',
      'syncRecordRatingStars:unrepresentable',
    );
    expect(sync, '缺少 unrepresentable 分支').toContain("state === 'unrepresentable'");
    expect(sync, '未保留原评分用于文案').toContain('unrepresentableValue');
    expect(sync, '状态文案未如实显示原值').toContain('当前 ${storedValue} 分');
  });

  it('setNullableSelectValue 三态：filled / empty / unrepresentable 且评分高亮同步', () => {
    const setter = functionSlice(
      'function setNullableSelectValue(',
      '// 用户主动清除饱腹感',
      'setNullableSelectValue',
    );
    expect(setter, '缺少 unrepresentable 标记').toContain(
      "select.dataset.valueState = 'unrepresentable'",
    );
    expect(setter, '缺少 empty 标记').toContain("select.dataset.valueState = 'empty'");
    expect(setter, '缺少 filled 标记').toContain("select.dataset.valueState = 'filled'");
    expect(setter, '评分 select 写入后未同步五星').toContain(
      'if (isRecordRating) syncRecordRatingStars();',
    );
    expect(setter, 'unrepresentable 原值未写入 dataset').toContain(
      'select.dataset.unrepresentableValue = String(value)',
    );
  });

  it('setupRecordForm 末尾装配五星交互（初始化回显不播动画）', () => {
    const setup = functionSlice(
      'setupRecordForm(payload) {',
      'handleRecipeFormSubmit(e) {',
      'setupRecordForm',
    );
    expect(setup).toContain('installRecordRatingStars();');
    expect(setup).toContain('syncRecordRatingStars();');
    expect(setup).not.toContain('syncRecordRatingStars({ animate: true })');
  });

  it('adapter 提交端 tri-state：unrepresentable → undefined；空 → null；1..5 → 数值', () => {
    expect(adapter, 'adapter 未读取 dataset.valueState').toContain(
      "document.getElementById('formRecordRating')?.dataset.valueState",
    );
    const iifeStart = adapter.indexOf('rating: (() => {');
    expect(iifeStart, 'adapter 未找到 rating 三态解析').toBeGreaterThan(-1);
    const body = adapter.slice(iifeStart, iifeStart + 700);
    expect(body, 'unrepresentable 未省略字段').toMatch(
      /if \(ratingState === 'unrepresentable'\) return undefined;/,
    );
    expect(body, '空字符串未返回 null').toMatch(/if \(raw === ''\) return null;/);
    expect(body, '1..5 未返回数值').toMatch(/return value;/);
    expect(body, '缺少 0..5 范围校验').toContain('value < 0 || value > 5');
  });

  it('3 槽拍立得：index.html 与 adapter 双端共用 syncRecordPhotoSlotState', () => {
    const sync = functionSlice(
      'function syncRecordPhotoSlotState(',
      'window.syncRecordPhotoSlotState =',
      'syncRecordPhotoSlotState',
    );
    expect(sync, '缺少 is-polaroid-filled 有图态').toContain(
      "classList.toggle('is-polaroid-filled'",
    );
    expect(sync, '缺少 is-polaroid-pop 贴入动画').toContain("classList.add('is-polaroid-pop')");
    expect(sync, '动画后必须清场').toContain(
      "setTimeout(() => slotBox.classList.remove('is-polaroid-pop'), 340)",
    );
    expect(sync, 'reduce 降级必须跳过贴入动画').toContain('prefersReducedMotion()');

    const update = functionSlice(
      'function updatePhotoSlotPreview(',
      'function syncRecordPhotoSlotState(',
      'updatePhotoSlotPreview',
    );
    expect(update, 'index.html 未调用统一同步').toContain('syncRecordPhotoSlotState(slot');
    expect(update, '有图态未传 pop').toContain('pop: Boolean(options && options.pop)');
    expect(update, 'img[src] 契约被破坏').toContain('image.src = safeSrc');

    expect(adapter, 'adapter 未调用统一同步').toContain(
      'window.syncRecordPhotoSlotState(slot, true, { pop: true })',
    );
    expect(adapter, 'removeRecordPhoto 未收回有图态').toContain(
      'window.syncRecordPhotoSlotState(slot, false)',
    );
    // 移除必须在「确认后槽内确无 img」的条件分支内部才收回有图态：
    // 写在分支外面会让用户在确认框点「取消」时也剥离 .is-polaroid-filled（照片还在却变空槽）。
    const removeStart = adapter.indexOf('window.removeRecordPhoto = async');
    expect(removeStart, 'adapter 未找到 removeRecordPhoto 包装').toBeGreaterThan(-1);
    const removeBody = adapter.slice(removeStart, removeStart + 1200);
    const confirmGuardIndex = removeBody.indexOf("querySelector('img') == null");
    const syncFalseIndex = removeBody.indexOf('window.syncRecordPhotoSlotState(slot, false)');
    expect(confirmGuardIndex, 'removeRecordPhoto 未校验槽内已无 img').toBeGreaterThan(-1);
    expect(syncFalseIndex, 'removeRecordPhoto 未收回有图态').toBeGreaterThan(-1);
    expect(
      syncFalseIndex,
      'syncRecordPhotoSlotState(slot, false) 必须位于「无 img」条件分支内部（取消时不得剥离 filled）',
    ).toBeGreaterThan(confirmGuardIndex);
    expect(removeBody, '取消确认时不得清理 adapter 槽位（清理语句必须在无 img 分支内）').toMatch(
      /querySelector\('img'\) == null\s*\)\s*\{[\s\S]{0,320}?recordPhotoSlots\[slot\] = null[\s\S]{0,320}?syncRecordPhotoSlotState\(slot, false\)/,
    );
    expect(adapter, '关闭表单未复位三槽').toMatch(
      /resetRecordPhotoState[\s\S]{0,900}?syncRecordPhotoSlotState\(slot,/,
    );
    // 复位必须按本次打开的真实照片来源同步，不得一律置空（否则已有照片会短暂丢失 filled 态）
    const resetBody = adapter.slice(
      adapter.indexOf('function resetRecordPhotoState('),
      adapter.indexOf('function installRecordPhotoCapture('),
    );
    expect(resetBody, 'reset 不得把三槽一律置空').not.toContain(
      'syncRecordPhotoSlotState(slot, false)',
    );
    expect(resetBody, 'reset 应按照片来源决定 filled').toContain('typeof value === ');
    expect(adapter, 'adapter 提交仍读 photoSlotView img[src]').toContain("?.getAttribute('src')");
  });

  it('三槽结构：data-polaroid-index 1..3 + 空槽端平虚线上传槽 + 移除键 28px 有图态', () => {
    for (const index of ['1', '2', '3']) {
      expect(modalSlice, `缺少相框 data-polaroid-index="${index}"`).toContain(
        `data-polaroid-index="${index}"`,
      );
    }
    expect(modalSlice, '主图相框缺少 camera 占位').toContain('data-dafan-icon="camera"');
    expect(modalSlice, '非主图相框缺少 plus 占位').toContain('data-dafan-icon="plus"');
    expect(html).toMatch(
      /\.m4-photo-slot\.is-polaroid-filled \.m4-photo-remove\s*\{[^}]*width\s*:\s*28px[^}]*height\s*:\s*28px/,
    );
  });
});

describe('安全 DOM 与图标资产', () => {
  const FORBIDDEN = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write'];

  it('五个 render* 函数体零 HTML 注入 API', () => {
    for (const { label, body } of renderers) {
      const source = body();
      for (const api of FORBIDDEN) {
        expect(source, `${label} 残留 ${api}`).not.toContain(api);
      }
    }
  });

  it('评分 / 相框 / 勾选交互闭包零 innerHTML，且不使用内联 onclick', () => {
    for (const label of [
      'syncRecordRatingStars',
      'applyRecordRatingSelection',
      'installRecordRatingStars',
      'syncRecordPhotoSlotState',
      'updatePhotoSlotPreview',
    ]) {
      const start = html.indexOf(`function ${label}(`);
      expect(start, `缺少函数 ${label}`).toBeGreaterThan(-1);
      const end = html.indexOf('\n    function ', start + 10);
      const source = html.slice(start, end > start ? end : start + 3000);
      for (const api of FORBIDDEN) {
        expect(source, `${label} 残留 ${api}`).not.toContain(api);
      }
    }
  });

  it('adapter 全文零 innerHTML / outerHTML / insertAdjacentHTML / document.write（含注释）', () => {
    for (const api of FORBIDDEN) {
      expect(adapter, `google2-adapter.js 残留 ${api}`).not.toContain(api);
    }
  });

  it('dafan-icons.js 新增 empty-tool / empty-plan 单色线性插画', () => {
    const context = vm.createContext({ console });
    vm.runInContext(iconsSource, context, { filename: 'dafan-icons.js' });
    const icons = (context as Record<string, unknown>).DafanIcons as {
      illustrationNames(): string[];
      illustration(name: string, options?: { size?: number }): string;
    };
    expect(icons, 'DafanIcons 未导出').toBeTruthy();
    const names = icons.illustrationNames();
    for (const key of [
      'empty-fridge',
      'empty-basket',
      'empty-record',
      'empty-tool',
      'empty-plan',
    ]) {
      expect(names, `缺少插画 ${key}`).toContain(key);
    }
    for (const key of ['empty-tool', 'empty-plan']) {
      const markup = icons.illustration(key, { size: 96 });
      expect(markup, `${key} 未渲染 SVG`).toContain('<svg');
      expect(markup, `${key} 线宽必须 1.75`).toContain('stroke-width="1.75"');
      expect(markup, `${key} 必须是单色 currentColor`).toContain('stroke="currentColor"');
    }
  });

  it('五星 / 勾选 / 行动条按钮样式均 nowrap 且 hot area ≥36px', () => {
    expect(html, '评分按钮未 nowrap').toMatch(/\.m5-star-btn\s*\{[^}]*white-space\s*:\s*nowrap/);
    expect(html, '计划按钮未 nowrap').toMatch(/\.m5-plan-btn\s*\{[^}]*white-space\s*:\s*nowrap/);
    expect(html, '计划按钮高度不足 36').toMatch(/\.m5-plan-btn\s*\{[^}]*min-height\s*:\s*36px/);
    expect(html, '批量按钮高度不足 44').toMatch(/\.m5-bulk-btn\s*\{[^}]*min-height\s*:\s*44px/);
    expect(html, '图标圆键未 ≥36').toMatch(
      /\.m5-row-actions \.lip-icon-btn\s*\{[^}]*width\s*:\s*36px[^}]*height\s*:\s*36px/,
    );
  });

  it('reduce 降级：水位 / 勾选 / 五星 / 拍立得贴入全部关闭', () => {
    const reduceBlock = html.slice(html.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduceBlock).toContain('.m5-meter-fill { transition:none; }');
    expect(reduceBlock).toContain('.m5-check.is-check-pop .m5-check-box { animation:none; }');
    expect(reduceBlock).toContain('.m5-star-btn.is-star-pop { animation:none; }');
    expect(reduceBlock).toContain('.m4-photo-slot.is-polaroid-pop { animation:none; }');
  });
});

describe('M5 独立交叉审核回归加固（T-VAN-280）', () => {
  it('[MAJOR-1] adapter 关闭记录表单先校验真实关闭态，脏检查拦截时不得清空照片/日期/cookContext', () => {
    const start = adapter.indexOf('modal.close = (...args) => {');
    expect(start, 'adapter 未找到 modal.close 包装').toBeGreaterThan(-1);
    const body = adapter.slice(start, start + 1800);
    expect(body, '缺少关闭前记录态捕获').toContain('recordWasOpen');
    expect(body, '缺少关闭后 .hidden 复核').toMatch(
      /recordWasOpen\s*&&\s*recordNode\.classList\.contains\('hidden'\)/,
    );
    expect(body, '缺少无 DOM 单测环境兜底').toMatch(/:\s*true;/);
    // 三个复位动作必须在 recordClosed 分支内部（被拦下时一个都不许执行）
    expect(body, '复位未收敛进 recordClosed 分支').toMatch(
      /if \(recordClosed\) \{[\s\S]{0,320}?recordFormContext = null;[\s\S]{0,320}?modal\.__google2CookContext = null;[\s\S]{0,320}?resetRecordPhotoState\(\[\]\);/,
    );
    // 日记日期只在「栈中确实没有 dailyDiary」时才清空（叠栈时 recordForm 在顶也不许清）
    expect(body, '缺少栈内 dailyDiary 扫描').toContain('hasDiaryInStack');
    expect(body, '日期清理条件仍只看栈顶').not.toMatch(
      /if \(modal\.getTop\?\.\(\)\?\.name !== 'dailyDiary'\) currentDiaryDate = null;/,
    );
    expect(body, '日期清理条件未按栈内扫描').toMatch(
      /if \(!hasDiaryInStack\) currentDiaryDate = null;/,
    );
  });

  it('[MINOR-2] switchPage 切到计划页实时重绘，renderPlans 滚动宿主命中 .app-scroller', () => {
    const switchBody = functionSlice(
      'function switchPage(pageId, triggerEl) {',
      'function updateDockActivePill() {',
      'switchPage',
    );
    expect(switchBody, 'switchPage 缺少计划页实时重绘').toMatch(
      /if \(pageId === 'plans'\) renderPlans\(\);/,
    );
    // 必须保留既有四页分支，不得用 else-if 吞掉
    for (const page of ['home', 'recipes', 'records', 'tools']) {
      expect(switchBody, `switchPage 丢失 ${page} 分支`).toContain(`if (pageId === '${page}')`);
    }
    const plansBody = renderers[1]!.body();
    expect(plansBody, 'renderPlans 滚动宿主未包含 .app-scroller').toContain(
      "closest('.app-scroller, .overflow-y-auto')",
    );
    expect(plansBody, 'renderPlans 仍在只找 .overflow-y-auto').not.toContain(
      "closest('.overflow-y-auto')",
    );
  });

  it('[MINOR-3] 脏检查快照纳入 select valueState 与三槽真实 img[src]', () => {
    const stateBody = functionSlice(
      'getFormCurrentState(formName) {',
      'isFormDirty(formName) {',
      'getFormCurrentState',
    );
    expect(stateBody, 'SELECT 快照未纳入 valueState').toMatch(
      /el\.tagName === 'SELECT'[\s\S]{0,600}?el\.dataset\.valueState/,
    );
    expect(stateBody, 'SELECT 快照未拼 value + valueState').toMatch(
      /\$\{el\.value\}@@\$\{el\.dataset\.valueState \|\| ''\}/,
    );
    expect(stateBody, 'recordForm 照片快照未读 DOM').toContain("'photoSlotView-' + i");
    expect(stateBody, 'recordForm 照片快照缺少 currentRecordPhotos 兜底').toContain(
      'currentRecordPhotos[i]',
    );
    expect(stateBody, 'recordForm 快照仍只读 currentRecordPhotos JSON').not.toContain(
      "typeof currentRecordPhotos !== 'undefined' ? JSON.stringify(currentRecordPhotos)",
    );

    // 内联兜底提交：unrepresentable 必须保留后端原值，不得写成 null
    const fallback = functionSlice(
      'handleRecordFormSubmit(e) {',
      '// 真实提交由 adapter 接管；兜底实现区分新建与编辑',
      'handleRecordFormSubmit 兜底',
    );
    expect(fallback, '兜底提交未判 unrepresentable').toContain(
      "ratingField?.dataset.valueState === 'unrepresentable'",
    );
    expect(fallback, '兜底提交未沿用既有评分').toMatch(
      /unrepresentable'[\s\S]{0,160}?existingRecordForRating\?\.rating \?\? null/,
    );
    expect(fallback, '兜底提交缺少既有记录评分读取').toContain(
      'BentoService.records.getById(existingId)',
    );
  });

  it('[MINOR-4] 深色模式黄油书签套印描边转深墨，两处书签选择器全覆盖', () => {
    const darkRule = html.match(
      /html\[data-theme="dark"\] \.home-hero-ribbon svg,\s*html\[data-theme="dark"\] \.m5-bookmark svg\s*\{([^}]*)\}/,
    );
    expect(darkRule, '缺少深色模式书签描边规则').not.toBeNull();
    expect(darkRule![1], '深色书签描边必须指向 canvas 深墨').toMatch(
      /stroke\s*:\s*var\(--color-canvas\)/,
    );
    // 亮色下的旧描边契约保持不变
    expect(html).toMatch(/\.m5-bookmark svg\s*\{[^}]*stroke\s*:\s*var\(--color-ink\)/);
  });

  it('[MINOR-5] 首页滚筒改正交双面几何：父级不置 opacity，旧数字挂 -90deg 面滚出', () => {
    const rollerBlock = html.slice(
      html.indexOf('.home-roller-num.is-rolling {'),
      html.indexOf('@keyframes homeRollerOut'),
    );
    expect(rollerBlock, '缺少 preserve-3d').toContain('transform-style: preserve-3d');
    expect(rollerBlock, '父级伪元素未挂到正交 -90deg 面').toContain('transform: rotateX(-90deg)');
    expect(rollerBlock, '伪元素缺少 backface-visibility').toContain('backface-visibility: hidden');
    // 父级起始帧不得 opacity: 0（会把子伪元素旧数字一起乘没）
    const inKeyframes = html.slice(
      html.indexOf('@keyframes homeRollerIn'),
      html.indexOf('@keyframes homeRollerOut'),
    );
    expect(inKeyframes, 'homeRollerIn 起始帧仍置 opacity: 0').not.toMatch(
      /from\s*\{[^}]*opacity\s*:\s*0/,
    );
    expect(inKeyframes, 'homeRollerIn 缺少 rotateX(90deg) 起点').toContain('rotateX(90deg)');
    expect(inKeyframes, 'homeRollerIn 缺少 rotateX(0deg) 终点').toContain('rotateX(0deg)');
    const outKeyframes = html.slice(
      html.indexOf('@keyframes homeRollerOut'),
      html.indexOf('@keyframes homeRollerOut') + 200,
    );
    expect(outKeyframes, 'homeRollerOut 必须只做 opacity 淡出（几何由父级带出）').toMatch(
      /from\s*\{\s*opacity\s*:\s*1;\s*\}\s*to\s*\{\s*opacity\s*:\s*0;\s*\}/,
    );
    expect(outKeyframes, 'homeRollerOut 不得再自带 transform 旋转').not.toContain('rotateX');
    // reduce 降级契约不变
    expect(html).toMatch(
      /prefers-reduced-motion: reduce\)[\s\S]{0,400}?\.home-roller-num\.is-rolling::before\s*\{\s*content:\s*none;/,
    );
  });
});
