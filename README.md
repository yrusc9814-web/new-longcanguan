# 陈饱饱饭桌

一个**纯离线优先**的家庭菜谱、库存与排餐应用（当前 Android 版本 `v3.0.2`，`versionCode = 5`；包名保持 `com.dafan.xiaoguan`，备份文件保持 `dafan-backup-YYYY-MM-DD.zip` 以兼容老版本无损覆盖升级）：日常数据全部落在手机本地 SQLite，家庭需要多人协作时才可一键上云同步。云端跑在 Cloudflare Workers 免费额度内，**无需信用卡**。

- 手机端：Capacitor + Android 原生壳（本地 SQLite、Keystore 令牌、物理擦除）
- 云端：Cloudflare Worker + 单个 SQLite Durable Object（业务库与图片全部在其中）
- 在线状态：离线可用；上云后多端实时同步、冲突自动收敛

## 目录结构

```text
packages/shared        协议、DTO、同步命令与快照表清单
packages/cloud-worker  Cloudflare Worker（HouseholdHub Durable Object）
packages/mobile-app    Capacitor Android 应用（Web 资源 + 原生插件 + E2E 测试）
release/               本地导出的安装包（已 gitignore，绝不入库）
```

## 一、给家庭用户

### 1. 安装

从发布渠道取得正式签名的 `陈饱饱饭桌-v3.0.2-release.apk`，在手机上安装并允许「安装未知来源应用」。首次打开会请求通知权限（用于步骤计时与排餐提醒），拒绝也不影响使用。

应用**首次安装即为完整可用**，所有功能都能在飞行模式下跑通：建菜谱、记库存、转盘推荐、排餐打卡、购物清单补缺与勾选入库、导出备份。

### 2. 纯离线使用

无需任何设置。数据保存在应用私有目录，其他应用无法读取；卸载应用会连同数据一起删除。

### 3. 家庭上云（可选）

云端由家庭自己部署（见第四节），部署后会得到一个形如
`https://<你的-worker-名>.<子域>.workers.dev` 的地址。

馆主（家庭创建人）：

1. 打开「系统设置 → 家庭云同步与成员管理」。
2. 选「我是馆主 → 首次创建」。
3. 填入 **Worker 地址**、**Bootstrap Secret**（部署时设置的初始密钥）和自己的**昵称**。
4. 点「创建家庭并上传本机账本」。本机现有数据会作为家庭初始数据上传到云端。

成员加入：

1. 馆主点「生成邀请码」，把邀请码和 Worker 地址发给家人（点复制分享即可带出完整文案）。
2. 家人在自己的手机上选「凭邀请码加入」，填 Worker 地址、邀请码、昵称。
3. 邀请码**一次性有效**；已被使用或已过期会提示重新索取。

### 4. 邀请与踢人

- 邀请码在「家庭云同步与成员管理」里一键生成，默认一次性。
- 馆主可在成员列表中对任一成员点「移出家庭」。被移出的手机会立刻收到撤权信号，进入清退流程：
  清 Keystore 令牌 → 关闭数据库 → 删除数据库文件与 `uploads/`、`uploads-restore/`、`safety-backups/` → 清理 WebView 存储 → 回到干净的单机版。
  被移出的人**只会失去这个家庭的数据**，自己的手机继续可当单机版使用。
- 馆主自己不能被移出。

### 5. 馆主换机

1. 旧手机不必先做任何操作。
2. 新手机打开「家庭云同步与成员管理」，选「我是馆主 → 换机找回」。
3. 填原家庭的 **Worker 地址** + **Bootstrap Secret** + 昵称。
4. 新手机将成为该家庭的新馆主设备，云端数据整库下载到本机。

> 换机会轮换馆主的成员令牌，旧手机上的令牌随即失效。

### 6. 备份与恢复

- **导出**：设置里的「导出备份」会生成 `dafan-backup-YYYY-MM-DD.zip`，包含 27 张业务表与全部引用的图片。
  备份是**脱敏**的：只含业务数据，不含成员令牌、绑定信息、Keystore 内容或任何端侧私有表。
- **恢复**：需要输入 PIN 换取一次性高风险授权。恢复是一次性整库覆盖，云端会同步切到新代次（`epoch + 1`），
  其他成员手机会自动拉取新代次；它们本地若有未上传的改动，会先落一份**本地安全备份**再切换。

### 7. 数据放在哪、删得掉吗

全部在应用私有目录：

| 内容                     | 位置                                                     |
| ------------------------ | -------------------------------------------------------- |
| 业务数据库               | `databases/dafanSQLite.db`（含 `-wal`/`-shm`）           |
| 图片                     | `files/uploads/`                                         |
| 本地安全备份             | `files/safety-backups/`                                  |
| 成员令牌（AES-GCM 加密） | `no_backup/security/member-token.bin` + Android Keystore |

被移出家庭时上述内容会被**物理删除**（删除两遍后逐项校验），任一项残留都会保持锁定并重试，不会出现"看起来清空了但文件还在"的情况。

## 二、免费额度与 4 GiB 硬封顶

云端刻意做成 Zero-Config 的免费形态：**不依赖 R2、不依赖 D1、不需要绑定信用卡**。

- 图片按 **1 MiB 分块**存入 `HouseholdHub` 这个 SQLite Durable Object 的 `image_chunks` 表（`packages/cloud-worker/src/image-protocol.ts` 中的 `IMAGE_CHUNK_BYTES`）。
- 图片总量默认硬封顶 **4 GiB（4,294,967,296 字节）**：`DEFAULT_MAX_IMAGE_STORAGE_BYTES`。
- 双保险机制：
  1. **写入前预检**（preflight）：已用量 + 本次大小超限时立刻返回 `413 STORAGE_QUOTA_EXCEEDED`，不写任何字节；
  2. **提交前复查**（commit）：在事务内再算一次用量，超限同样拒绝并回滚。
- 需要调整时，用 `wrangler secret put MAX_IMAGE_STORAGE_BYTES` 写入十进制字节数；非法值或非正数会自动回退到默认 4 GiB。
- 单个图片上限 `MAX_IMAGE_BYTES`，超出直接拒绝。

## 三、开发

### 环境

| 依赖        | 版本                                         |
| ----------- | -------------------------------------------- |
| Node.js     | 见 `.nvmrc`（`24.22.2`）                     |
| npm         | 随 Node 提供                                 |
| JDK         | 21（构建 Android）                           |
| Android SDK | platform 35 + build-tools 35（构建 Android） |

### 常用命令（仓库根目录）

```bash
npm ci                 # 安装依赖
npm run lint           # ESLint
npm run format:check   # Prettier 检查
npm run typecheck      # 三包类型检查
npm test               # 三个 workspace 的全部单测 / E2E（真实 workerd + 真实 SQLite）
npm run build          # 三个 workspace 构建
```

移动端单独构建：

```bash
cd packages/mobile-app
npm run build          # 生成 dist/ Web 资源
npx cap sync android   # 同步进 Android 工程
cd android && ./gradlew assembleDebug
```

### 发布签名 APK

仓库的 GitHub Actions `Android APK` 工作流使用 4 个仓库 Secret 产出**正式签名** Release APK：

| Secret                      | 内容                       |
| --------------------------- | -------------------------- |
| `ANDROID_KEYSTORE_BASE64`   | release keystore 的 base64 |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 口令              |
| `ANDROID_KEY_ALIAS`         | 密钥别名                   |
| `ANDROID_KEY_PASSWORD`      | 密钥口令                   |

工作流在 `ANDROID_KEYSTORE_BASE64` 存在时，会把 keystore 解码到临时目录、设置 `ANDROID_KEYSTORE_PATH`，
触发 `packages/mobile-app/android/app/build.gradle` 中的 `signingConfigs.release`，执行 `assembleRelease`，
并在 Step Summary 中打印 **`Signing: Release keystore (GitHub Secrets)`** 与证书 SHA-256。

本地复现同签名构建：

```powershell
$env:ANDROID_KEYSTORE_PATH = 'C:\Users\<你>\.dafan-release\dafan-release.jks'
$env:ANDROID_KEYSTORE_PASSWORD = '<keystore 口令>'
$env:ANDROID_KEY_ALIAS = '<别名>'
$env:ANDROID_KEY_PASSWORD = '<密钥口令>'
cd packages/mobile-app; npm run build; npx cap sync android
cd android; ./gradlew assembleRelease
```

签名指纹核对：

```bash
apksigner verify --print-certs -v <apk>
```

正式发布证书（公开指纹，可与安装包自查比对）：

```text
Signer #1 certificate DN: CN=Dafan Xiaoguan, OU=Release, O=Dafan, L=Shanghai, ST=Shanghai, C=CN
Signer #1 certificate SHA-256 digest: cf00e7c3723aa1747205b93224ad203205a8fed9ee32f41ffcdb6b8ad30867e9
Signer #1 key algorithm: RSA (4096 bits)
```

只要 `apksigner` 输出的证书 SHA-256 与上面一致，该 APK 就能与已安装版本**覆盖升级且保留数据**。

## 四、Cloudflare 部署手册

### 一次性准备

1. 注册 Cloudflare 账号（免费）。
2. 在 My Profile → API Tokens 创建一个 **Custom Token**，权限至少包含：
   - Account → Workers Scripts → Edit
   - Account → Account Settings → Read
   - Zone（如需自定义域名）→ Workers Routes → Edit
3. 记下 **Account ID**（账号概览页右下角）。

### 部署

```powershell
# 在仓库根目录
$env:PATH = "C:\path\to\node-24.22.2;$env:PATH"   # Node 24
$env:CLOUDFLARE_API_TOKEN = '<你的 API Token>'
$env:CLOUDFLARE_ACCOUNT_ID = '<你的 Account ID>'

cd packages/cloud-worker
npx wrangler deploy
```

成功后会输出：

```text
Deployed dafan-cloud-worker triggers
  https://dafan-cloud-worker.<你的子域>.workers.dev
```

### 写入初始密钥

`OWNER_BOOTSTRAP_SECRET` 是**馆主初始化家庭的唯一凭据**，只在部署时通过标准输入注入，绝不写进仓库：

```powershell
# 生成一个 32 字节随机串（示例：PowerShell）
$secret = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Max 256) })

# 通过管道注入，避免进入 shell 历史或仓库
$secret | npx wrangler secret put OWNER_BOOTSTRAP_SECRET
```

请把该值**离线保存**（密码管理器或本机私密文件）。换机找回、重建家庭都靠它。

### 验证部署

```bash
curl https://<你的-worker>.<子域>.workers.dev/api/cloud/health
# {"status":"ok","service":"cloud-worker","bindings":{"householdHub":true}}

curl -i https://<你的-worker>.<子域>.workers.dev/api/household/me
# HTTP/1.1 401
# {"code":"UNAUTHORIZED"}
```

第二条返回 401 说明鉴权在位——**没有任何令牌**的设备拿不到数据。

> 生产环境第一次部署后应保持**零测试数据**：不要用生产 Worker 做初始化试跑，否则真机首次激活时会看到别人的家庭。

### 换机重部署 / 灾难恢复

- Worker 代码重新部署**不会**清空数据（Durable Object 存储独立于脚本版本）。
- 若要彻底重建云端：在 Cloudflare 控制台删除该 Worker（会同时丢弃其 Durable Object 存储），再重新 `deploy` + `secret put`。
- 换机器部署时只需要 API Token 与 `OWNER_BOOTSTRAP_SECRET`；数据库内容可用应用内的「导出备份」在新的空云端上恢复。

### 调整图片配额

```powershell
# 例如放宽到 8 GiB
'8589934592' | npx wrangler secret put MAX_IMAGE_STORAGE_BYTES
```

## 五、M5-1 真实环境实测归档

2026-12-05 在真实 Cloudflare 环境（临时隔离验证实例，验证完毕后已删除）与 Android 模拟器上完成的量化验收。

### 云端与签名基线

| 项目                           | 值                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------- |
| 生产 Worker                    | `https://dafan-cloud-worker.qingdong-cloud-8419.workers.dev`                    |
| 健康检查 `/api/cloud/health`   | `200 {"status":"ok","service":"cloud-worker","bindings":{"householdHub":true}}` |
| 无令牌访问 `/api/household/me` | `401 {"code":"UNAUTHORIZED"}`                                                   |
| APK 字节大小                   | `26,257,430`                                                                    |
| APK SHA-256                    | `867BB6A53AA178CB5F4B2041D09F0B0CAA4BB535B7CC5F64D3A218134C651D5D`              |
| 签名方案                       | V1 / V2 / V3 全部通过                                                           |
| 证书 SHA-256                   | `cf00e7c3723aa1747205b93224ad203205a8fed9ee32f41ffcdb6b8ad30867e9`              |
| 密钥算法                       | RSA 4096                                                                        |

同签名的云端产线交叉核对（`Android APK` 工作流，commit `b4429c5`）：

| 项目         | 值                                                                          |
| ------------ | --------------------------------------------------------------------------- |
| 签名来源     | `Signing: Release keystore (GitHub Secrets)`                                |
| 证书 SHA-256 | `cf00e7c3723aa1747205b93224ad203205a8fed9ee32f41ffcdb6b8ad30867e9`          |
| 签名方案     | V1 / V2 通过（Gradle 不产 v3；本地包补签 v3，二者证书相同、可互相覆盖升级） |
| 产物字节大小 | `26,257,243`                                                                |
| 产物 SHA-256 | `D3431DC6C0BE5923E8AA5E525D9119DEC42C9F1979857FBBAF734B1875033100`          |

> 两个 APK 字节不同（构建环境差异），但证书指纹完全相同，因此 `adb install -r` 覆盖升级会被 Android 视为同一签名，数据保留。

### 场景 1：纯离线全业务 + 本地提交耗时

| 指标                         | 实测                                                         |
| ---------------------------- | ------------------------------------------------------------ |
| 网络请求次数（全程）         | `0`（`bound=false`，未发任何请求）                           |
| 建菜谱 + 步骤 + 食材         | 通过                                                         |
| WebP 图片写入并读回          | SHA-256 `1491cb6a…bf3c` 一致                                 |
| 转盘 / 厨房推荐              | 1 条 / 1 条                                                  |
| 排餐打卡 → 撤销 → 再完成     | 版本 2 → 3 → 4，`MealRecord` id 稳定，终态 `COMPLETED`       |
| 库存扣减                     | 2 kg → 1.5 kg                                                |
| 购物清单补缺 + 勾选入库      | 2 项入库、清单清空                                           |
| 导出脱敏 ZIP                 | 10,553 B，`PK` 头，SHA-256 `893de68e…8f4d`，不含令牌与私有表 |
| SQLite 事务提交（30 次采样） | **P50 = 1.6 ms，P95 = 2.1 ms**                               |

### 场景 2：真实云三方身份

| 指标                                | 实测                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| 馆主首次激活（含初始快照上传）      | `2,652.5 ms`                                                                      |
| 活跃身份                            | 3（1 OWNER + 2 MEMBER，3 个不同 memberId）                                        |
| 对等增删改同步                      | 成员建→馆主收、馆主改→成员收、馆主删→成员收，均收敛                               |
| WebP 主图 / 缩略图上传下载          | 主图 `cced702f…5b7d`、缩略图 `44210a25…8d99`，两端**逐字节一致**                  |
| WebSocket `SYNC_AVAILABLE` 唤醒延迟 | `175.9` / `255.7` / `113.7` ms                                                    |
| 切回前台 `pull` 补拉耗时            | `232` / `251` / `237.7` ms                                                        |
| 同餐位并发                          | `409 PLAN_SLOT_CONFLICT`，本地新建回滚、改期回到原槽位、三端一致                  |
| 同批库存并发超扣                    | `409`（服务端先判版本，实际返回 `VERSION_CONFLICT`），回滚后对齐权威余量 `0.5 kg` |
| 双成员同时勾选不同购物项            | 三端各 2 项完成，`VERSION_CONFLICT` 计数 **0**                                    |
| 27 张业务表逐表比对                 | 一致，`PRAGMA foreign_key_check` 为空                                             |

### 场景 3：馆主备份恢复切换 epoch

| 指标                          | 实测                                                            |
| ----------------------------- | --------------------------------------------------------------- |
| 恢复 + 切代次耗时             | `2,279.1 ms`                                                    |
| 新代次                        | `epoch = 2`                                                     |
| 旧代次成员安全留底            | `dafan-epoch-1-to-2-2026-12-05T08-24-48-340Z.zip`（存在且可读） |
| 三端 `(epoch, last_sync_seq)` | `2 / 0`、`2 / 0`、`2 / 0`                                       |
| 三端业务表 / 外键             | 逐表一致，外键检查为空                                          |
| 图片摘要                      | 三端一致（`1491cb6a…`、`cced702f…`）                            |
| 购物清单数量                  | 1（无隐藏第二清单）                                             |
| 成员 C 端                     | 零错误                                                          |

### 场景 4：踢出成员 + 安卓物理擦除

| 项目                                  | 结果                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------- |
| 馆主撤权接口                          | `204`                                                                       |
| 被踢端同步拦截                        | `403 MEMBER_REVOKED`，本地 API 一律 `403`「成员权限已移除，本地数据待清空」 |
| WebSocket 撤权帧                      | 收到 `MEMBER_REVOKED`，连接关闭码 `4003`                                    |
| 数据库文件擦除                        | `databases/dafanSQLite.db`、`-wal`、`-shm` 全部消失                         |
| Keystore 令牌擦除                     | `no_backup/security/member-token.bin` 消失                                  |
| 撤权提示落盘                          | `member-removed-notice.json` 写入正确的 householdId / memberId / wipedAt    |
| **`files/uploads/` 擦除**             | **通过：`uploadsRemoved:true`，目录与内含 WebP（含嵌套子目录）全部消失**    |
| `files/uploads-restore/` 擦除         | 通过：`restoreRemoved:true`，含 staged 恢复图片一并消失                     |
| `files/safety-backups/` 擦除          | 通过：`safetyBackupsRemoved:true`，安全备份 zip 消失                        |
| `purgeLocalData()` 最终返回           | `{"complete":true,"failed":[]}`（连续两次调用均完整）                       |
| 门禁解除                              | `gate-state.txt` 回到 `v1\|0\|0`（`lockedPendingWipe=0`）                   |
| 被踢端自动重载后单机可用              | 无需强杀进程：`/health` 正常、新建菜谱成功、`bound=false`                   |
| 馆主与第三成员 C 端                   | 零影响（`/api/household/me` 200，成员列表完整，C 端 `pull` 正常）           |
| 正式签名 APK 安装                     | 通过（`versionCode=1`、`versionName=1.0`、证书指纹一致）                    |
| `adb install -r` 同签名覆盖升级保数据 | 通过（升级后业务表与文件均保留）                                            |

> 场景 4 现在跑通的是修复后的正式签名 APK：撤权后 `AppSecurity.purgeLocalData()` 两次都返回
> `complete:true` / `failed:[]`，`databases/`、`files/uploads/`（含嵌套子目录中的真实 WebP 主图与缩略图）、
> `files/uploads-restore/`、`files/safety-backups/` 与 `no_backup/security/member-token.bin` 全部清零，
> 门禁写回 `v1|0|0`，被踢设备自动重载后立刻可以正常读写单机库（`/health` ok、新建菜谱成功）。
>
> 修复前同一套复现步骤会稳定得到 `complete:false` / `failed:["uploads"]`。根因与修复：
> `LocalDataPurge.isSymlink()` 原来把 `new File(parent.getCanonicalFile(), name).getCanonicalFile()` 的
> 路径字符串与 `file.getAbsolutePath()` 比较；应用私有目录的祖先 `/data/user/0` 是 `/data/data` 的别名，
> canonical 解析给出另一拼写，于是**每个普通子目录都被误判为链接**，`deleteTree` 不枚举子项，
> 非空目录必然删除失败。修复后比较的是「同一 canonical 父目录下」的规范化路径与绝对路径：
> 祖先别名被抵消，而真正的链接（`getCanonicalFile()` 解析到父目录之外的目标）仍判为链接，
> 只删链接本身、绝不越界遍历外部目录。
>
> 回归覆盖：`LocalDataPurgeTest` 新增「祖先别名下的非空目标擦除」（NTFS 8.3 短名 / Linux 符号链接构造
> 真实 `absolute ≠ canonical`，旧实现必败）与「真链接防越界」两项。模拟器侧另用 root 在 `files/uploads`
> 建了指向 purge 根之外（应用 cache 目录）的真符号链接并放入 `secret.txt`：`purgeLocalData()` 两次都返回
> `complete:true`，链接被移除，目标文件 SHA-256（`f556d838…6814`）与内容 `do-not-delete` 均未变
> （证据 `android-symlink-guard-before/after-t010c.txt`）。设备实测明细见
> `C:\Users\VIVI\.m5-evidence\T010c-fix-and-reverify.md`。

## 六、安全与隐私要点

- **令牌只存哈希**：云端成员表只保存令牌的 SHA-256，不存明文。
- **令牌加密落盘**：手机端令牌经 Android Keystore 派生的 AES-GCM 密钥加密，密钥不可导出、不参与备份。
- **严格同源**：同步 HTTP 客户端拒绝跨源重定向与跨源响应，`http` 一律不走。
- **撤权证据可信才清退**：必须同时满足 `403` + `code=MEMBER_REVOKED` + 家庭/成员 ID 与本地绑定一致 + 请求代际未变，
  伪造或迟到的撤销帧不会清空用户数据。
- **备份脱敏**：导出 ZIP 只含 27 张业务表与引用图片，不含任何端侧私有表或令牌。
- **仓库零密钥**：`.apk`、`*.jks`、`*.keystore`、`credentials.json`、`.dev.vars` 与 `release/` 均在 `.gitignore` 中。
