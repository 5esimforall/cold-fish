# Cold Fish 开发路线图

本文确立 Cold Fish 的工程基线、分阶段里程碑、各阶段验收门槛与早期暂缓范围，确保冷热分层、按需预览、可控回收与无损解冻在实际开发中不走样。产品目标与体验边界见 [DESIGN.md](DESIGN.md)，Phase 0 隔离摸底数据见 [docs/probe-2026-11-29.md](docs/probe-2026-11-29.md)。

## 一、已确立的基线决策

| 维度 | 基线选择 | 依据与边界 |
| --- | --- | --- |
| **目标运行基线** | Foundry V13（`13.351`）+ `dnd5e` `5.3.x` | 与工作区隔离调试入口 [fvtt-dev.mjs](../../tools/fvtt-dev.mjs) 及现有跑团环境保持一致；首发期不分散精力兼顾 V14 / `6.x`。 |
| **工程与静态检查** | 原生 ESM（`.mjs`）零构建 + `types/*.d.ts` + JSDoc + `// @ts-check` + `tsc --noEmit` + `node --test` | 遵循 [工作区开发规则](../../AGENTS.md)，模组源码可直接软链调试；准入判定、LRU 缓存与引用闭包脱离浏览器即可独立验证。 |
| **首期冷迁范围** | **同时纳入 Tier 1（15 模组 / 56 合集）与 Tier 2（7 模组 / 64 合集），合计 22 模组 / 120 合集 / 12,167 主文档** | Phase 0 实测 Tier 1+2 全部停用可将 `arenae` 活跃合集从 `442` 降至 `322`，开世界耗时从 `5,949.2 ms` 降至 `4,069.5 ms`（`-31.6%`）；Tier 2 封存前显式提示“停用后仅失去专属日志排版或迎宾弹窗”；Tier 3（8 模组 / 91 合集）默认阻断。 |
| **准入安全规则** | 校验 `module.json` 的 `documentTypes`、`scripts`/`esmodules`、下游启用 `requires` 与外部活 `@UUID` 入边；排除历史出处字段与设置缓存 | 防止 `tome-of-intangible-treasures` 等自定义类型模组误冷迁后解冻失败，同时避免把 `_stats.compendiumSource` 与 `truesight.review` 误判为阻塞。 |
| **冷快照存储与素材策略** | 不可变冷快照落盘于 `Data/cold-fish/`；原模组保留在 `Data/modules/` 并保持停用状态，直接复用原图与音频 URL | Phase 0 已实机验证：停用模组下的 `.jpg`/`.webp`/`.ogg` 与 `Data/cold-fish/` JSON 均无需登录即可由原生 HTTP 200（带 `ETag`）提供，免去素材重复拷贝。 |
| **运行期分片缓存与回收** | 客户端按块 `fetch` 正文分片并由私有 `LruShardCache` 托管，受最大条目数、字节预算与空闲 TTL 共同约束 | 不向外部模组暴露长生命周期引用，保证超预算或过期分片可立即从缓存表淘汰并交由 JS GC 回收。 |
| **桌边检索分级对接** | 冷库自带轻量目录；全局搜索按冷包粒度开关，开启后双层对接 Quick Insert 与 Truesight（进而进入 Slow Insert） | 避免把全部 1.2 万+ 冷条目一次塞入全局索引，兼顾检索顺手与玩家端初始内存。 |

## 二、阶段路线与验收门槛（M0 – M6）

### M0 · 仓库地基、类型契约与纯领域核心

- **交付内容**：
  - 建立项目专属 `AGENTS.md`、`README.md`、`ROADMAP.md`、`package.json`、`tsconfig.json` 及静态检查/打包脚本。
  - 在 `types/` 下沉淀三份核心契约：`admission.d.ts`（准入分级与阻断/告警语义）、`vault.d.ts`（冷快照清单、分片、LRU 缓存与引用闭包）、`foundry.d.ts`（Foundry 边界与模组公共 API）。
  - 在 `module/scripts/domain/` 实现零依赖纯领域模块：`admission.mjs`（出处/缓存过滤与 Tier 1/2/阻断判定）、`lru-cache.mjs`（条目/字节预算/空闲 TTL 淘汰缓存）、`closure.mjs`（`Compendium.` UUID 解析、同包传递闭包解析与保持历史出处不变的 UUID 重写）。
  - 建立 `module/module.json`、`lang/en.json`、`lang/cn.json` 与 `scripts/main.mjs` 最小运行壳层。
- **验收门槛**：`npm test`、`npm run check`（`node tools/check.mjs` + `tsc --noEmit`）零报错；`tools/fvtt-dev.mjs --link cold-fish --prepare-only` 可正确发现并软链模组到隔离实例。

### M1 · 离线准入体检与不可变冷快照构建 CLI

- **交付内容**：
  - 提供纯 Node 离线工具链（`audit` / `build` / `list` / `inspect` / `delete`）：自动扫描本机 `Data/modules`、当前世界文档与热层合集，生成可执行准入报告。
  - 读取 Tier 1 与经显式确认的 Tier 2 模组 LevelDB 数据库，离线合并既有 Babele 与本地汉化补丁（保留英文原名与译文对照），生成紧凑检索索引、分片正文 JSON、缩略图映射与同包依赖邻接表，写入不可变快照目录 `Data/cold-fish/<snapshot-id>/`。
  - 实现激活指针保护：正在激活的快照禁止被 `delete` 误删。
- **验收门槛**：离线夹具测试覆盖准入分级、Babele 译文离线合并、确定性构建与激活保护；拿本机 22 个 Tier 1+2 模组跑通全量试建，产出可核对的准入报告与冷快照索引。

### M2 · 运行期冷库加载器、分片 LRU 缓存与只读预览

- **交付内容**：
  - 客户端运行期仅拉取激活快照的清单与轻量检索索引；按需 `fetch` 对应正文分片并写入 `LruShardCache`，支持按容量水位与空闲时间自动逐出冷分片。
  - 提供独立于世界目录的只读条目预览渲染（覆盖 `Item`、`Actor`、`JournalEntry`、`RollTable`、`Scene` 摘要与缩略图/原图展示），确保预览过程中不向世界数据库写入任何文档，也不暴露外部长引用。
- **验收门槛**：夹具测试验证分片按需加载、命中计数与内存预算驱逐；在隔离 Foundry V13 页面连续浏览大量冷条目时，缓存字节占用严格受控于设定上限且无世界污染。

### M3 · 一键解冻落盘与同包引用闭包重写

- **交付内容**：
  - 实现从冷库分片将单条目及其同包依赖闭包按拓扑顺序实例化为标准 Foundry 世界文档（`createDocuments`），为每个已解冻文档写入可追溯来源元数据（`flags.cold-fish` 与 `_stats.compendiumSource`）。
  - 将内部 `@UUID`、成长授予项（`Advancement`）、活动施放/召唤链接与日志交叉引用统一重写为新落盘的世界文档 UUID；对被保留在热层的外部系统引用（如 `dnd5e.*`、`jb2a_patreon.*`）保持原样。
- **验收门槛**：在隔离 Foundry V13 实例停用全部 22 个 Tier 1+2 模组，完成“自包含怪物/物品单条解冻 + 含同包依赖的职业/日志/召唤物整组解冻”实机验收，随后停用 Cold Fish 重载世界，已解冻文档仍完整可用且无断链报错。

### M4 · 轻量冷库目录、缓存观测与 GM 管理界面

- **交付内容**：
  - 基于 `ApplicationV2` 实现克制界面：支持按冷包、文档类型、来源、中英文名与已解冻状态浏览与筛选冷库；展示快照列表、切换/回退操作以及实时 LRU 缓存占用/命中率与一键清理按钮。
  - 全部界面文案接入 `game.i18n`，并同步维护 `lang/en.json` 与 `lang/cn.json`。
- **验收门槛**：隔离 Foundry V13 实机验证 GM 与玩家权限边界、键盘焦点、窗口缩放及切换快照后界面状态一致恢复。

### M5 · 桌边检索生态分级对接（Quick Insert / Truesight / Mod Manager）

- **交付内容**：
  - 实现“全局搜索冷包白名单”设置：仅将用户显式勾选纳入全局搜索的冷包注入 Quick Insert 只读索引，点击触发按需分片预览，拖放直接触发解冻落盘；未勾选的超冷包零全局索引开销。
  - 对 Truesight 暴露只读身份、英文原名、出版出处与权限证据，使纳入全局搜索的冷库条目可进入 Slow Insert 共享规则聚类并同屏比较。
  - 与 Mod Manager 协作标示已封存冷包，提示避免将已封存模组重复热启用。
- **验收门槛**：在隔离实例同时启用 Quick Insert、Truesight、Slow Insert 与 Mod Manager 验证完整查阅、归组、拖放解冻流程，且关闭任一外部模组时 Cold Fish 自身浏览与解冻仍完全可用。

### M6 · 源模组漂移检测与增量重封

- **交付内容**：
  - 基于源模组清单版本与 LevelDB 文件摘要检测冷快照漂移，支持对单模组增量重封并生成新不可变快照。
  - 评估 Tier 3 中部分模组（如将仅因单包依赖或可剥离日志脚本阻塞的子合集拆出）是否具备安全降级接入条件。
- **验收门槛**：模拟第三方模组版本升级后能准确检出漂移并完成单包重封，旧版快照可安全清理且世界内已解冻文档不受影响。

## 三、关键风险与工程防线

| 风险 | 应对防线 |
| --- | --- |
| **漏拦自定义 `documentTypes` 或运行期规则钩子** | 准入体检强校验 `documentTypes` 与脚本源码分类；Tier 3 一律默认阻断，Tier 2 仅放行已核实无规则类型修改的轻胶水包并在封存前显式提示损失项。 |
| **历史出处或插件缓存误判为跨包依赖** | 将 `_stats.compendiumSource`、`_stats.duplicateSource`、`flags.*.sourceId`、`flags.512-library.source` 与 `truesight.review` 隔离在非阻塞桶，仅针对真实活引用触发阻断。 |
| **同包循环引用或缺失引用导致解冻失败** | `closure.mjs` 在图遍历中强制维护访问集合防死循环，缺失内部节点显式记录并中止或标注降级，不在世界写入半残缺对象。 |
| **冷包全量接入 Quick Insert 反推初始内存上涨** | 强制按冷包粒度显式开关全局搜索注入；默认只保留最常用冷包接入 Quick Insert/Truesight，其余冷库仅通过冷库目录按需读取。 |
| **原模组被删或资产路径失效** | 明确区分“在世界停用”与“从磁盘删除 `Data/modules/`”；CLI 检查与提示说明原模组目录需保留以继续提供图片与音频静态资源。 |

## 四、早期明确不做（暂缓项）

在 M0–M4 闭环稳固之前，明确暂缓以下能力，避免范围膨胀：

- **不接管热层系统、自动化与底座合集**：`dnd5e`、CPR / GPS / MISC、JB2A、核心规则书与本地建卡底座始终留在热层，不做动态装卸原生 `game.packs`。
- **不修改 Foundry 服务端程序**：不通过服务端补丁拦截 LevelDB 打开过程，全部冷迁基于标准世界模组开关与 `Data/cold-fish/` 静态快照。
- **不在运行期模拟缺失的 `DataModel` 或扩展脚本**：`tome-of-intangible-treasures`、`heliana-core`、`valdas` 等 Tier 3 模组留给热层或后期专项评估，不在冷库内强行兼容。
- **不替代 5etools 转换与外部地图库**：5etools 规则转换归 [Neptunium](../neptunium/DESIGN.md)，外部素材镜像压缩包归地图库；不同步兼顾 Foundry V14 / `dnd5e` `6.x`。
