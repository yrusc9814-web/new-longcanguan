# 搭饭小馆 Android 版 · 二期唯一视觉与排版权威规范

> 本文件是「搭饭小馆」Android 版二期（`P-VAN-16` 前端 UI 大换血）**唯一视觉与排版权威规范**，
> 直接指导 M1–M7 全部编码工作。任何与本文件冲突的旧实现、旧类名、旧色值一律以本文件为准。
> 参考输入：`UI_REDESIGN_HANDOFF.md`、`design-refs/card-mossy-spoon.md`、
> `design-refs/card-butter-hatch.md`。三份参考均为 iOS 语境（New York / SF Pro Rounded /
> 「禁止任何照片」），本项目运行在 Android Capacitor WebView、中文为主、用户会上传真实菜品照片，
> 因此本文件对参考卡做了系统性改写，改写依据在各章节内注明，**严禁机械照抄 iOS 参考卡**。

## iOS 参考卡 → Android WebView 改写依据（总纲）

1. **字体**：iOS 的 New York 与 SF Pro Rounded 是系统私有字体，Android WebView 不可用。
   展示衬线改用内置离线的 EB Garamond 700 WOFF2 子集（仅 Latin + 数字 + 常用标点，≤ 80KB）；
   中文 UI 全部走 Android 系统无衬线字体栈，废除 `font-black (900)` 糊字。
2. **单位**：参考卡以 iPhone 17 Pro（402pt 宽）为基准，本项目目标视口为 360–375px。
   展示级字号（31pt 及以上）按参考卡自带规则乘以约 0.9 折算（31 → 28px），
   其余组件尺寸 1pt ≈ 1px 直接沿用，全部以 px 表达。
3. **照片禁令改写**：Mossy Spoon「Don't use photographs」与 Butter Hatch「Not for photos」
   是 iOS 演示语境的插画纪律。搭饭小馆的核心业务是**用户上传的真实菜品与随餐实拍照片**，
   因此改写为：真实照片**只允许**装在 Butter Hatch 的微倾拍立得白边贴纸相框内出现
   （见 `## Project overrides` 覆写一第 ② 条）；UI 骨架层仍严禁照片与彩色 Emoji。
4. **食物插画纪律保留**：无实拍图时的食材/菜谱占位仍走手绘插画与受控 Emoji 数据层协议，
   不引入任何第三方图库或网络图片。

---

## Project overrides

以下五条为项目级覆写铁律，优先级高于一切参考卡描述。M1–M7 每个里程碑编码前先对照本章。

### 覆写一：Mossy Spoon 主骨架 × Butter Hatch 三处点缀的融合边界

1. **主骨架**：全站以 `Mossy Spoon` 为主。
   画布浅色 `#F9F5EB` 燕麦奶白、深色 `#141A17` 苔夜深绿；主品牌森林绿 `#1F4D40`；
   一切可触控表面 = 卡片面 + `1.5px` 边框 + `3~5px` 同色系**实体下唇 Bottom Lip**，
   零虚浮大阴影、零毛玻璃。未列入下述三处点缀的任何界面，一律回到 Mossy Spoon 骨架。
2. **Butter Hatch 仅限以下三处手账点缀，一处都不得扩散**：

   | #   | 点缀                                | 落地参数                                                                                                                                                                        |
   | --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | ①   | 黄油书签丝带 Bookmark Ribbon        | 首页「今日下一餐 Hero 卡」与已收藏卡片右上角；V 口错位套印 `#F8E098`，`1.5~1.6px` 描边，右下 `2px / 1.5px` 错位套印，悬挂出卡顶边缘 `6~11px`                                    |
   | ②   | 微倾拍立得贴纸相框 Polaroid Sticker | 仅承载**用户真实菜品/随餐实拍图片**（饮食记录「随餐实拍 3 张」）与统计高光贴纸；贴纸白 `#FDFCF7` + 温润短阴影，微倾 `-2° ~ +3°`；严禁倾斜列表/顶栏/底栏，严禁遮挡文字或操作控件 |
   | ③   | Squiggle 波浪下划线 + 铅笔便签卡    | 仅用于二级短文字筛选 Tab（推荐页 4 模式、收藏页 4 分类）与就餐心得铅笔便签卡；Squiggle 为 `1.5px` 手绘波浪，振幅约 `2px`、波长 `9px`                                            |

3. **判定口径（防 M1–M7 漂移）**：实现任何元素前先问三问——
   它是不是「今日/进行中/已收藏」的唯一标记（→ ①）、它是不是承载用户实拍照片
   （→ ②）、它是不是 2~5 个短文字筛选 Tab 或用户手写心得（→ ③）。
   三问皆否 → 回 Mossy Spoon 骨架，不得套用 butter 套印、微倾、贴纸阴影或手绘波浪。
   每屏黄油点缀合计 ≤ 2 处；贴纸相框每屏 ≤ 3 张；Squiggle 同时只允许激活 Tab 一条。

### 覆写二：Android 离线衬线 + 中文无衬线混排与四级字重阶梯

1. **离线衬线展示字体**：变量 `--font-serif-display`，实际已落盘文件
   （文件名逐字准确，位于 `packages/mobile-app/public/assets/fonts/`）：
   - `eb-garamond-700.woff2`（EB Garamond Bold 700，18,480 B）
   - `eb-garamond-700-italic.woff2`（EB Garamond Bold Italic 700，20,048 B）
   - 许可 SIL OFL 1.1；子集含 Basic Latin `U+0020-007E` 与
     `¥ ° · × ÷ – — ‘’“” • … ‰ € ℃`；保留 `tnum` / `lnum` / `kern` OpenType 特性；
     字体目录总大小 ≤ 80KB（当前 38,528 B）。
   - 用途（仅此清单）：大标题数字、克重（g / ml）、热量 kcal、金额 `¥`、倒计时、
     英文/数字编号。衬线**永远 700**，启用等宽数字。

   ```css
   .serif-figure {
     font-family: var(--font-serif-display);
     font-feature-settings:
       'tnum' 1,
       'lnum' 1;
     font-variant-numeric: tabular-nums lining-nums;
     font-weight: 700;
   }
   ```

2. **中文无衬线字体栈**（逐字采用）：

   ```text
   /* 逐字采用，与 index.html 内联样式保持一致（双引号形式为权威写法） */
   --font-sans-ui: "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
   ```

3. **彻底废除中文 `font-black (900)`**：Android 系统黑体在 900 字重下笔画粘连糊字。
   强制四级字重阶梯，全站不得出现 800/900：

   | 字重 | 用途                               |
   | ---- | ---------------------------------- |
   | 700  | 页面/卡片大标题                    |
   | 600  | 按钮、行标题、筛选胶囊             |
   | 500  | 正文、对话气泡（中文正文最低 500） |
   | 400  | 辅助说明、日期、次要元数据         |

4. **中英混排规则**：中文字符一律走 `--font-sans-ui`；纯数字、金额 `¥`、英文/数字编号
   走 `--font-serif-display`。**不得让衬线字体直接渲染中文**——EB Garamond 子集无 CJK 字形，
   逐字回退到系统字体会造成基线抖动。实现上给数字/金额节点单独挂 `.serif-figure` 类，
   或在混排段落内用 `<span>` 包裹数字段；衬线段内若出现单位汉字（如「克」「大卡」），
   单位部分用 `--font-sans-ui` 400/500 渲染。等宽数字两种等价写法（二选一，全站统一第一种）：
   `font-feature-settings: 'tnum' 1, 'lnum' 1;` 与 `font-variant-numeric: tabular-nums lining-nums;`。

### 覆写三：360px 窄屏防断字与弹窗动作分层死规矩

1. **单行铁律**：全站所有按钮、筛选胶囊、底部 Tab 强制
   `white-space: nowrap; flex-shrink: 0;`；按钮文案精炼在 2~5 字。
2. **严禁**：按钮内两行折字、孤字掉行、竖排立碑字。历史反例（修复验收口径）：
   菜谱详情弹窗底栏的 `收 / 藏 / 菜 / 谱`、`排 / 入 / 便 / 当` 竖排立碑；
   购物补货清单胶囊的 `购` / `箱` / `品` 孤字。
3. **弹窗动作分层**：详情弹窗统一将低频管理操作（收藏 / 编辑 / 删除 / 分享）
   上移至弹窗顶栏右侧 `36~40px` 圆形立体单色 SVG 按钮组（Bottom Lip 唇高 2px）；
   **弹窗底栏最多只放 2 颗主次动作大按钮**，推荐宽度比 `1 : 1.4`；
   页面级 `+ 新增` 统一提至页头右侧，禁止悬浮 FAB 叠加底栏。
4. **卡片分层**：列表卡片多元数据与操作按钮必须上下分层（标题行 → 元数据行 → 操作行），
   严禁同行硬塞 4~5 个元素挤压主标题；所有可点击热区 `≥ 36~44px`（列表行 44px、图标键 36px）。
5. **360px 视口量化预算**：页面左右边距 `20px × 2 = 40px`，内容宽 `320px`；
   卡片内边距 `14~16px`；双按钮 gap `10px`（每颗约 `(320 − 10) / 2.4` ≈ 主 187px / 次 133px）；
   最小可点高 `44px`；弹窗顶栏图标键 `36~40px`；筛选胶囊高 `36px`、内边距 `10~14px`。
   任何一行水平元素总和超出 320px 即视为违规，必须分层或精简文案，不得缩字号凑数。

### 覆写四：UI 骨架 SVG 与数据层受控 Emoji 双层隔离

1. **UI 骨架层 100% 定制单色矢量 SVG**：顶栏、底栏、抽屉、设置、按钮、弹窗操作、
   确认框、空状态，一律使用 `1.75px` 圆角线宽定制图标，统一规格：

   ```html
   <svg
     viewBox="0 0 24 24"
     fill="none"
     stroke="currentColor"
     stroke-width="1.75"
     stroke-linecap="round"
     stroke-linejoin="round"
   >
     <!-- 24 栅格单色路径，颜色继承 currentColor -->
   </svg>
   ```

   图标统一由 `globalThis.DafanIcons` 图标引擎注册与提供（M0-2 交付），
   严禁在模板里散落内联第三方图标库或系统彩色 Emoji。

2. **数据内容层受控 Emoji 兼容协议保留**：食材/菜谱在**无上传图片**时，
   沿用 `google2-adapter.js` 的受控 Emoji 占位协议（数据来自用户数据/协议契约，不属 UI 骨架）。
3. **系统通知测试契约保留**：受测字面量 `'⏱️ 做菜计时完成'`
   （`tests/mobile-native-html.test.ts`）按测试契约原样保留，不得改写。
4. **判定表**：

   | 场景                                       | 用什么                     | 依据              |
   | ------------------------------------------ | -------------------------- | ----------------- |
   | 顶栏/底栏/抽屉/设置/按钮/确认框/空状态图标 | 必须定制 SVG（DafanIcons） | UI 骨架层禁 Emoji |
   | 弹窗顶栏圆形操作键、Toast 图标             | 必须定制 SVG               | 同上              |
   | 食材/菜谱无实拍图时的占位                  | 受控 Emoji（数据层协议）   | 数据内容层兼容    |
   | 用户上传的真实菜品/随餐实拍照片            | 拍立得贴纸相框内 `<img>`   | 覆写一第 ② 条     |
   | 新增的系统通知/测试契约文案                | 按测试契约原样保留         | 测试门禁          |
   | 任何新写的 UI 骨架元素                     | 一律 SVG，禁止 Emoji       | 防回潮            |

### 覆写五：18 项 60fps 动效矩阵、3 项禁用套路与无障碍降级

1. **通用 60fps 预算**：每帧只动画化合成友好属性（`transform` / `opacity` /
   `clip-path` 等不触发 Layout/Paint 的属性）；JS 侧零逐帧 `style` 写入（rAF 批量除外）；
   单个动效主线程占用 ≤ 4ms/帧；粒子数按各条上限执行。
2. **18 项锁定动效矩阵**（编号沿用交接文档 §3.3）：

   | #   | 动效                                            | 触发 → 结束状态                                                                                   | 时长                        | 缓动 / 弹簧                        | 仅动画属性                     |
   | --- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------- | ------------------------------ |
   | 1   | 全站立体按键物理下压回弹                        | 按下 → 下沉吃掉唇高；松开 → 回弹复位                                                              | 120ms                       | cubic-bezier(0.2, 0.8, 0.2, 1)     | transform, box-shadow 档位切换 |
   | 2   | `#mobileDrawerRoot` 杂志画廊舞台退让侧边目录    | 打开抽屉 → 舞台 `translateX(-72px)` + `scale(0.96)`；关闭复位（关闭后必须 `transform: none`）     | 280ms                       | cubic-bezier(0.32, 0.72, 0.24, 1)  | transform                      |
   | 3   | `.mobile-floating-dock` 5-Tab 弹簧滑块追随      | 切 Tab → 滑块位移至目标格                                                                         | 420ms                       | spring stiffness 420 / damping 32  | transform                      |
   | 4   | 卡片 → 详情弹窗原地流态生长 + 幻影退场          | 点卡片 → 弹窗自卡片矩形 `scale(0.92 → 1)` 生长；关闭 → 独立视觉克隆层缩回（不异步延迟 `.hidden`） | 240ms / 退场 200ms          | cubic-bezier(0.22, 1.2, 0.36, 1)   | transform, opacity             |
   | 5   | 手账书页斜角掀页昼夜切换                        | 切主题 → 斜角掀页揭示新主题（View Transitions）                                                   | ≤ 320ms                     | cubic-bezier(0.4, 0, 0.2, 1)       | clip-path, transform           |
   | 6   | 首页小羊早/午/晚时段氛围流转与绿芽微摆          | 进入首页 → 时段氛围层交叉淡入；绿芽往复微摆                                                       | 600ms；摆动 3.2s 循环       | ease-out；摆动 ease-in-out         | transform, opacity             |
   | 7   | 统计纯数字段 3D 滚筒跳字                        | 数值变更 → 旧数字 `rotateX` 滚出、新数字滚入                                                      | 500ms                       | spring 260 / 24                    | transform, opacity             |
   | 8   | 搜索框展开 + 分类胶囊滑块 + 列表错峰上浮        | 聚焦 → 搜索框展开；列表项 `translateY(12px) → 0` 每项错峰 30ms                                    | 260ms                       | cubic-bezier(0.2, 0.8, 0.2, 1)     | transform, opacity             |
   | 9   | 灵动胶囊通知条（Toast / 烹饪计时胶囊 / 冲突条） | 进入 → 自顶部 `translateY(-16px)` + `scale(0.96)` 就位；退出反向                                  | 320ms                       | spring 380 / 28                    | transform, opacity             |
   | 10  | `#page-wheel` 圆弧实体料理卡滚轮                | 手搓跟手位移 → 松手惯性衰减 → 真实 API `targetIndex` 弹簧定格                                     | 惯性 900~1400ms；定格 300ms | 摩擦衰减 + spring 300 / 22         | transform                      |
   | 11  | 命中卡片 3D 翻牌 + 手绘星芒彩屑庆典             | 推荐命中 → 卡片 `rotateY(0 → 180deg)` 翻面；彩屑迸发（≤ 24 颗）                                   | 600ms；彩屑 700ms           | cubic-bezier(0.3, 1.1, 0.4, 1)     | transform, opacity             |
   | 12  | 烹饪步骤倒计时卡片液面刻度上升                  | 每 tick → 液面层 `scaleY` 抬升一格（顶部锚点）                                                    | 300ms / 步                  | ease-out                           | transform                      |
   | 13  | 库存消耗弹性跳字 + 保质期水位回缩               | 消耗提交 → 数字 Q 弹 + 水位宽度回缩                                                               | 400ms                       | spring 300 / 20                    | transform, opacity             |
   | 14  | 收藏书签/红心星屑粒子迸发                       | 收藏成功 → 星屑粒子（≤ 16 粒）自书签/红心散开淡出                                                 | 500ms                       | ease-out                           | transform, opacity             |
   | 15  | 打卡五星逐颗 Q 弹点亮 + 随餐照片拍立得贴纸入框  | 点星 → 每颗 `scale(0.4 → 1.15 → 1)` 错峰 60ms；照片贴纸微转入框                                   | 300ms / 颗                  | spring 500 / 26                    | transform, opacity             |
   | 16  | 月历周月切换过渡 + 统计柱状图蓄力生长           | 周月切换 → 面板位移过渡；柱状先压缩 `scaleY(0.85)` 蓄力再释放生长                                 | 400ms                       | cubic-bezier(0.3, 1.25, 0.4, 1)    | transform, opacity             |
   | 17  | PIN 锁弹窗锁扣弹开 + 输错水平急震               | 解锁成功 → 锁扣 `rotate + scale` 弹开；输错 → 水平急震关键帧                                      | 320ms；急震 300ms           | spring 400 / 24；急震 steps 关键帧 | transform                      |
   | 18  | 家庭云同步进行中同心信号波纹脉冲                | 同步开始 → 同心圆环 `scale(1 → 1.6)` + 淡出循环；结束停止                                         | 1400ms / 循环               | ease-out                           | transform, opacity             |

3. **3 项明确禁令（防回退旧套路）**：
   - 禁用「多档位吸附底部抽屉」（`multi-detent-spring-sheet`）；
   - 禁用「墨滴圆圈扩散切暗黑」（`ink-drop-circular-theme-flip`），主题切换改用
     手账书页斜角掀页 View Transitions ≤ 320ms；
   - 禁用旧版圆饼扇形抽奖大转盘 / 仪表盘指针转盘，`#page-wheel` 一律采用
     `arc-rainbow-wheel-list` 圆弧实体料理卡滚轮。
4. **无障碍降级契约**（全局必须实现）：

   ```css
   @media (prefers-reduced-motion: reduce) {
     *,
     *::before,
     *::after {
       animation-duration: 0.01ms !important;
       animation-iteration-count: 1 !important;
       transition-duration: 0.01ms !important;
     }
     /* 位移归零：仅保留 ≤ 120ms 的透明度过渡表达状态变化 */
   }
   ```

   降级口径：所有位移类动效归零（`transform` 不产生可见位移）、保留 ≤ 120ms 透明度过渡、
   禁用全部粒子与视差（11/14/15 的粒子部分直接跳过）、View Transitions 直接跳过（瞬切主题）。

---

## 明暗双色语义 CSS Token 对照表

浅色为主题基准（Mossy Spiral 浅色板），深色经 `html[data-theme="dark"]` 覆写。
共 18 个颜色 Token × 明暗两态 = 36 值，**0 缺失**。其中 4 个深色值为派生值，依据随表注明。

| Token                   | 浅色      | 深色                                                                | 语义与唯一用途                                                 |
| ----------------------- | --------- | ------------------------------------------------------------------- | -------------------------------------------------------------- |
| `--color-canvas`        | `#F9F5EB` | `#141A17`                                                           | 页面画布，唯一页面底色；禁止纯白做页面底色                     |
| `--color-card`          | `#FFFFFF` | `#1D2521`                                                           | 卡片面、气泡、图标键面                                         |
| `--color-border-lip`    | `#E7E0CE` | `#2E3833`                                                           | 全部 1.5px 边框与中性下唇                                      |
| `--color-track`         | `#EAE4D4` | `#28312C`                                                           | 进度/水位未填充轨道、空日占位                                  |
| `--color-forest`        | `#1F4D40` | `#8FCDB6`                                                           | 主色：衬线标题、主按钮面、进度/圆环填充、选中边框              |
| `--color-forest-deep`   | `#12352B` | `#5FA48C`                                                           | 森林绿表面的下唇基座、深底座                                   |
| `--color-sage`          | `#D7E2D4` | `#26382F`                                                           | **只表示「选中」**：选中卡填充、选中 Tab 底片                  |
| `--color-sage-soft`     | `#E9EFE3` | `#20312A`（派生：比 sage 暗槽再深一档的选中底衬）                   | 选中态柔和底衬、Hero 插画背景晕                                |
| `--color-leaf`          | `#7FB069` | `#7FB069`（派生：保持原值，仅图形不承载文字）                       | **不做文字**：吉祥物绿芽、图表次级条（75% 透明度）             |
| `--color-apricot`       | `#F2A65A` | `#F2A65A`                                                           | **只在「今日/临期」出现**：今日柱、临期标记、打卡火焰          |
| `--color-apricot-soft`  | `#FBE6CB` | `#40301A`                                                           | 杏橘标签浅底                                                   |
| `--color-apricot-ink`   | `#9A5A12` | `#F6C98C`                                                           | 杏橘标签上的文字（与浅底配对使用）                             |
| `--color-ink`           | `#2E2418` | `#F4EFE2`                                                           | 主文字、行内强调                                               |
| `--color-ink-secondary` | `#6F6455` | `#B5AD9C`                                                           | 次级文字、元数据                                               |
| `--color-ink-tertiary`  | `#A79E8C` | `#7D776A`                                                           | 三级文字：日期、chevron、未选中 Tab                            |
| `--color-butter`        | `#F8E098` | `#F8E098`（派生：保持原值，暗色下点缀辨识度更高）                   | 黄油套印点缀（覆写一①③），非表面色：禁止做卡片底/按钮填充/文字 |
| `--color-sticker-white` | `#FDFCF7` | `#E8E4D8`（派生：暗色下降级为低亮度暖白，保拍立得白边识别且不刺眼） | 拍立得贴纸相框白边、贴纸卡（覆写一②）                          |
| `--color-danger`        | `#B4533C` | `#E0856A`（派生：砖红提亮以满足暗色 4.5:1 文字对比）                | 危险操作：仅文字与 1.5px 描边，禁止大面积红色填充              |

**强制语义纪律**：杏橘（apricot 三件套）只在「今日/临期」语义出现；鼠尾草（sage）只表示
「选中」；叶绿不做文字；禁止纯白做页面底色；**禁止任何蓝色**（全站无蓝色 Token，
图表系列色只用森林绿 / 叶绿 / 杏橘）。

深色主题落地片段（规范示例，M1 落地到 `index.html`，本文件不改动任何源码）：

```css
html[data-theme='dark'] {
  --color-canvas: #141a17;
  --color-card: #1d2521;
  --color-border-lip: #2e3833;
  --color-track: #28312c;
  --color-forest: #8fcdb6;
  --color-forest-deep: #5fa48c;
  --color-sage: #26382f;
  --color-sage-soft: #20312a;
  --color-apricot-soft: #40301a;
  --color-apricot-ink: #f6c98c;
  --color-ink: #f4efe2;
  --color-ink-secondary: #b5ad9c;
  --color-ink-tertiary: #7d776a;
  --color-sticker-white: #e8e4d8;
  --color-danger: #e0856a;
}
```

---

## 圆角与间距梯度

| 圆角档       | 值     | 用途                               |
| ------------ | ------ | ---------------------------------- |
| `tile`       | 13px   | 小图块、Emoji 占位砖、迷你贴片     |
| `thumb`      | 16px   | 缩略图、小图键                     |
| `bubble`     | 18px   | 小羊对话气泡（含左向尖角）、贴纸卡 |
| `card`       | 20px   | 常规卡片、主按钮                   |
| `card-large` | 24px   | 大卡、弹窗                         |
| `hero`       | 28px   | Hero 卡                            |
| `chip`       | 9999px | 筛选胶囊、状态胶囊                 |

| 间距档     | 值    | 用途                                   |
| ---------- | ----- | -------------------------------------- |
| 页面边距   | 20px  | 屏幕左右安全边距                       |
| 卡片内边距 | 16px  | 窄屏双列卡可降到 14px                  |
| 卡片间距   | 13px  | 列表纵向/横向卡片间隙                  |
| 区块间距   | 18px  | Section 之间                           |
| 边框       | 1.5px | 全站统一线宽                           |
| 下唇       | 3px   | 常规卡 / 圆形图标键 2px / 筛选胶囊 2px |
| 大卡下唇   | 4px   | Hero、大卡                             |
| 按钮下唇   | 5px   | 主按钮、Tab 滑块                       |
| 按钮高     | 56px  | 主次动作大按钮                         |
| 底栏高     | 64px  | 5-Tab 悬浮 dock                        |

**360px 换算与触控**：内容宽 = 360 − 40 = 320px；双列卡每列 `(320 − 13) / 2 ≈ 153px`；
最小触控热区：列表行 `44px`、图标键 `36~40px`、筛选胶囊 `36px` 高、Tab 格 `≥ 44px`。
热区不足时用透明 padding 扩展，不得缩小可见图形。

---

## Bottom Lip 立体下唇卡片与按键的几何/按压物理

**方案取舍**：卡片下唇采用 `box-shadow: 0 Npx 0 var(--color-border-lip)` 实体投影方案
（备选 `::after` 伪元素方案：兼容性相同但多一层合成，且 `::after` 会被内容 `overflow` 裁剪，
弹窗圆角场景需额外处理；box-shadow 不参与布局、单次绘制开销极低，全站统一 box-shadow）。
按压时 `:active` 面板沿 Y 轴真实下沉**吃掉唇高**、同时把唇高设为 0；
**零虚浮大阴影、零 opacity 变化**——透明度变化会破坏「实体按键」质感。

```css
.lip-card {
  background: var(--color-card);
  border: 1.5px solid var(--color-border-lip);
  border-radius: var(--radius-card);
  box-shadow: 0 3px 0 var(--color-border-lip);
  transition: transform 120ms cubic-bezier(0.2, 0.8, 0.2, 1);
}

.lip-card:active {
  transform: translateY(3px);
  box-shadow: 0 0 0 var(--color-border-lip);
}

.lip-button {
  background: var(--color-forest);
  color: var(--color-canvas);
  border: 1.5px solid var(--color-forest-deep);
  border-radius: var(--radius-card);
  box-shadow: 0 5px 0 var(--color-forest-deep);
  height: 56px;
  font-weight: 600;
  font-size: 17px;
  white-space: nowrap;
  flex-shrink: 0;
  transition: transform 120ms cubic-bezier(0.2, 0.8, 0.2, 1);
}

.lip-button:active {
  transform: translateY(5px);
  box-shadow: 0 0 0 var(--color-forest-deep);
}

.lip-icon-btn {
  /* 弹窗顶栏圆形立体单色 SVG 键：唇高 2px */
  width: 38px;
  height: 38px;
  border-radius: 9999px;
  background: var(--color-card);
  border: 1.5px solid var(--color-border-lip);
  box-shadow: 0 2px 0 var(--color-border-lip);
}

.lip-icon-btn:active {
  transform: translateY(2px);
  box-shadow: 0 0 0 var(--color-border-lip);
}

@media (prefers-reduced-motion: reduce) {
  .lip-card,
  .lip-button,
  .lip-icon-btn {
    transition: none;
    /* 降级为瞬时档位切换，仍保留唇高归零的按压反馈 */
  }
}
```

**唇高差异表**：常规卡 3px；大卡/Hero 4px；主按钮与 Tab 滑块 5px；圆形图标键与
筛选胶囊 2px；对话气泡无唇（Mossy Spoon 规定）。
**禁用**：`filter: drop-shadow`、毛玻璃 backdrop-filter、灰底卡片（卡片面只用
`--color-card`，不用任何灰色填充）。

---

## 排版阶梯

字号单位为 px（Android WebView 直接可用，**不得出现 iOS pt 或 New York / SF Pro Rounded
作为实际字体**）。serif 只用于文字层级的显示标题与数字且恒为 700；中文正文最低 500。

| Role       | 字体变量               | 字号    | 字重 | 行高 | 字距   | 用途                                            |
| ---------- | ---------------------- | ------- | ---- | ---- | ------ | ----------------------------------------------- |
| Display    | `--font-serif-display` | 28px    | 700  | 1.1  | −0.6px | 页面大标题、菜谱名（≤ 2 行）、大标题数字        |
| Question   | `--font-serif-display` | 22px    | 700  | 1.2  | −0.3px | 小羊气泡提问（中文短语走 sans 600 混排）        |
| Card Title | `--font-serif-display` | 20px    | 700  | 1.2  | −0.3px | 精选卡名                                        |
| Figure     | `--font-serif-display` | 26~30px | 700  | 1.0  | 0      | 圆环数字、统计大数、金额 ¥、倒计时（tnum 必开） |
| Button     | `--font-sans-ui`       | 17px    | 600  | 1.0  | 0      | 主次按钮标签（2~5 字单行）                      |
| Row Title  | `--font-sans-ui`       | 16px    | 600  | 1.2  | 0      | 列表行标题                                      |
| Section    | `--font-sans-ui`       | 16px    | 700  | 1.2  | 0      | 卡片分组标题                                    |
| Body       | `--font-sans-ui`       | 15px    | 500  | 1.4  | 0      | 正文、小羊气泡陈述（中文最低 500）              |
| Meta       | `--font-sans-ui`       | 13px    | 400  | 1.2  | 0      | 时间、份量、来源、日期（数字用 serif tnum）     |
| Tag        | `--font-sans-ui`       | 12px    | 600  | 1.0  | 0      | 胶囊标签、Tab 文字                              |

中文 Display 标题注意事项：EB Garamond 无 CJK 字形，纯中文大标题用
`--font-sans-ui` 700 渲染；「中文 + 数字」混排标题里数字段用 `<span class="serif-figure">`
隔离（见覆写二第 4 条）。

---

## 组件规范

- **顶栏**：立体顶栏，左标题区（tertiary 日期行 + serif Display 标题）、右侧页头级
  `+ 新增` 圆形图标键；状态栏底色与主题实时联动（`src/native/status-bar.ts`）。
- **13 栏目抽屉**（`#mobileDrawerRoot`）：杂志画廊风格侧边目录，打开时舞台退让
  （动效 #2）；抽屉自身是 Mossy Spoon 卡片语言，**严禁套用 Butter Hatch 点缀**。
- **5-Tab 底栏**（`.mobile-floating-dock`）：悬浮 lipped 卡片，64px 高，均分 5 格，
  选中格为 sage 底片 + 森林绿 SVG 图标，弹簧滑块追随（动效 #3）。
- **Hero 卡**：首页「今日下一餐」，28px 圆角 + 4px 下唇，右上角黄油书签丝带（覆写一①），
  内容含小羊时段氛围与今日杏橘标记。
- **列表卡**：20px 圆角 + 3px 下唇，标题/元数据/操作上下分层；今日/临期条目可用
  杏橘浅底标签。
- **筛选 Tab（含 Squiggle）**：仅推荐页 4 模式、收藏页 4 分类使用手绘波浪下划线；
  其余筛选一律 Mossy 胶囊（选中 = forest 面 + canvas 字）。
- **详情弹窗**：24px 圆角大卡；顶栏右侧 36~40px 圆形 SVG 键组（收藏/编辑/删除/分享），
  底栏 ≤ 2 颗大按钮（宽比 1 : 1.4，56px 高）；生长展开 + 幻影退场（动效 #4）。
- **表单动态行**：行内输入 + 删除图标键热区 ≥ 36px；新增行走「页头 + 新增」
  或行尾追加键，禁止行内多按钮挤压。
- **空状态插画**：手绘线稿（SVG 1.75px 线宽）+ 一句 sans 500 文案 + 主按钮；
  禁止系统彩色 Emoji 撑场。
- **Toast / 计时胶囊 / 冲突条**：灵动胶囊通知（动效 #9），胶囊语言，顶部下滑入位。
- **PIN 锁**：锁扣弹开 + 输错急震（动效 #17）；输入格用大号 serif tnum 数字。

---

## 数据展示

- **进度环**：13px 森林绿描边、圆帽端点、track 轨道，中央 serif tnum 数字。
- **柱状条**：统计柱今日用杏橘 `#F2A65A`（底座暗杏橘 `#C97F2E` 下唇 3px），
  其余日用森林绿 + 深绿下唇；计划日虚线描边、跳过日 12px track 短桩；
  柱状图蓄力生长动效见 #16。
- **图例**：禁止换行，超长时精简文案或收进「全部」胶囊；图例项热区 ≥ 36px。
- **数字**：所有统计/金额/克重数字一律 `tabular-nums lining-nums`（serif 700），
  多行数字列右对齐。
- **排名条**：9px 胶囊条于 track 上，首行森林绿，其余叶绿 75%（叶绿不做文字）。

---

## 无障碍

- **对比度目标**：森林绿 on 画布 ≈ 9:1（浅色）；正文 ink on card ≥ 12:1；
  次级文字 ≥ 4.5:1；danger 在明暗两态均按 ≥ 4.5:1 校验（深色派生值 `#E0856A` 即此依据）。
- **焦点环**：所有可聚焦元素提供 `2px` 森林绿 outline（offset 2px），键盘/切换辅助可达。
- **aria**：纯图标键必须 `aria-label`（如「收藏」「删除」）；装饰性 SVG / 吉祥物 /
  贴纸相框必须 `aria-hidden="true"`；通知胶囊用 `role="status"` 播报。
- **热区**：44px（列表行）/ 36px（图标键）下限；`prefers-reduced-motion` 降级契约见覆写五。
- **动效安全**：粒子、视差、循环脉冲在降级模式下全部停用；液面、滚筒等位移动效
  降级为最终态直出。

---

## Do / Don't

**Do**

- 每个可触控表面都有边框与同色系下唇；按压 = 下沉吃唇，不做透明度渐隐。
- sage 表达「选中」、杏橘表达「今日/临期」，一屏一处杏橘焦点。
- 数字、金额、倒计时一律 serif 700 + tabular-nums；中文一律 sans 四级字重。
- 真实照片只出现在拍立得贴纸相框内；UI 骨架图标一律 DafanIcons 定制 SVG。
- 360px 下先分层、再精简文案，绝不折字。

**Don't**

- 不加 drop-shadow、毛玻璃、灰底卡片；下唇是唯一深度暗示。
- 不用纯白做页面底色、不用任何蓝色、不用叶绿做文字。
- 不用 `font-black (900)` 渲染中文；不让衬线字体直接渲染中文。
- 不用照片当 UI 骨架装饰、不在骨架层用彩色 Emoji。
- 不倾斜列表/顶栏/底栏，不让贴纸遮挡文字或控件，不把 Butter Hatch 点缀扩散到三处以外。
- 不复刻 3 项禁令套路（多档位抽屉 / 墨滴切暗黑 / 圆饼大转盘）。

---

## M1–M7 落地检查清单

| 里程碑        | 自检项（逐条可验证）                                                                   |
| ------------- | -------------------------------------------------------------------------------------- |
| M1 Token      | `index.html` 仅保留本文件 18 Token 的语义变量，零散装色值类名清零                      |
| M1 Token      | 深色经 `html[data-theme='dark']` 单选择器覆写，两态 36 值与本表逐值一致                |
| M1 Token      | `.lip-card` / `.lip-button` 基类落盘且按压吃唇、零 opacity 变化                        |
| M2 App Shell  | 顶栏/抽屉/底栏图标全部走 `globalThis.DafanIcons`，骨架层零 Emoji                       |
| M2 App Shell  | 抽屉关闭后舞台 `transform: none` 复位，`fixed` 安区检测不受退让影响                    |
| M2 App Shell  | 5-Tab 底栏 64px、滑块弹簧参数 420/32、Tab 文字单行不折                                 |
| M3 设置       | 设置页三组卡片收纳，家庭云 URL 单处输出、空昵称圆点消除、文案零网页化                  |
| M3 设置       | 折叠手风琴用独立 `data-collapsed` 容器，不与 60+ ID 的 `.hidden` 冲突                  |
| M4 弹窗       | 27 个弹窗顶栏圆形键组 + 底栏 ≤ 2 颗大按钮，全站零断字/立碑/孤字                        |
| M4 弹窗       | 弹窗关闭同步加 `.hidden`，幻影退场走独立克隆层，返回键零竞态                           |
| M5 首页与列表 | Hero 卡书签丝带、Squiggle Tab、拍立得贴纸严格限定在覆写一三处                          |
| M5 首页与列表 | 8 大列表页热区 ≥ 36px、页头 `+ 新增`、卡片分层，360px 双态零折行                       |
| M6 滚轮与图表 | `#page-wheel` 为 arc-rainbow-wheel-list 圆弧卡滚轮并衔接 `DafanWheelAdapter` 全套钩子  |
| M6 滚轮与图表 | 图例不换行、柱状今日杏橘/底 `#C97F2E`、数字全部 tnum、蓄力生长动效达标                 |
| M7 验收       | 18 项动效全部实装且带降级；3 项禁令全站零出现                                          |
| M7 验收       | `prefers-reduced-motion` 下粒子/视差/位移归零，View Transitions 跳过                   |
| M7 验收       | `lint` / `format:check` / `typecheck` / `test` 全绿，360×800 与 375×812 双态走查零违规 |

---

_本规范由 M0-1（`VAN-258`）落盘；后续里程碑若需偏离本文件，必须先在本文件修订并说明
依据，禁止在代码里静默偏离。_
