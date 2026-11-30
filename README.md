# Cold Fish

面向 Foundry V13 + `dnd5e` `5.3.x` 的静态合集冷库管理器：把低频使用的第三方只读合集离线封存为本地不可变冷快照并从世界热挂载中移出，运行期按需拉取正文分片、通过私有 LRU 缓存自动淘汰回收，并在确认取用时连同同包引用闭包一键解冻为标准原生世界文档。

产品目标、工程路线与 Phase 0 实测数据分别见 [DESIGN.md](DESIGN.md)、[ROADMAP.md](ROADMAP.md) 与 [docs/probe-2026-11-29.md](docs/probe-2026-11-29.md)。

## 目录结构

| 路径 | 职责 |
| --- | --- |
| `module/` | Foundry V13 可安装模块源码（原生 ESM，零构建） |
| `module/scripts/domain/` | 纯领域逻辑（准入判定、LRU 分片缓存、同包引用闭包） |
| `tools/` | 离线准入审计、冷快照构建、静态校验与打包脚本 |
| `types/` | TypeScript 声明契约（不进入发行包） |
| `tests/` | `node --test` 单元测试与集成测试 |
| `docs/` | 摸底报告与阶段实现记录 |
| `dist/` | 本地打包产物目录（不纳入 Git） |

## 常用命令

```bash
npm test
npm run typecheck
npm run check
npm run package
npm run vault -- --help
```

## 冷快照存放约定与 CLI 操作

冷快照存放在模组目录之外的 Foundry 持久化数据路径，默认相对于 Foundry `Data/` 为 `cold-fish`（即 `Data/cold-fish/<snapshot-id>/`），使模组代码升级与冷快照数据生命周期完全分离；原第三方模组保留在 `Data/modules/` 并保持停用状态，直接由 Foundry 静态服务提供其原有图片与音频资源。

准入审计与不可变冷快照的显式维护命令：

```bash
node tools/vault.mjs audit --data-root "<Foundry>/Data" --world "<worldId>"
node tools/vault.mjs build --store "<Foundry>/Data/cold-fish" --id "<snapshot-id>" --data-root "<Foundry>/Data" --world "<worldId>" --tiers tier1,tier2
node tools/vault.mjs list --store "<Foundry>/Data/cold-fish"
node tools/vault.mjs inspect --store "<Foundry>/Data/cold-fish" --id "<snapshot-id>"
node tools/vault.mjs activate --store "<Foundry>/Data/cold-fish" --id "<snapshot-id>"
node tools/vault.mjs delete --store "<Foundry>/Data/cold-fish" --id "<snapshot-id>"
```

## 隔离调试

在工作区根目录使用隔离调试启动器将本模块软链到 Foundry V13 测试世界：

```bash
node tools/fvtt-dev.mjs --world arenae --link cold-fish
```

## 运行期公共 API 与界面入口（M2 – M5）

可通过合集包侧边栏顶部的**“冷库目录”**按钮、模块设置菜单中的**“打开冷库目录”**，或 `game.modules.get("cold-fish").api` 访问冷库目录、只读预览、缓存控制、闭包解冻与桌边检索白名单：

- `openBrowser(options?)`：打开轻量 `ApplicationV2` 冷库浏览、LRU 缓存观测、全局搜索冷包白名单与 GM 快照切换窗口（目录行支持直接拖拽到角色卡、画布或快捷栏触发自动解冻）
- `listSnapshots()` / `activateSnapshot(snapshotId)` / `resolveActiveSnapshot(snapshotId?)`：读取快照注册表与切换/回退当前激活冷快照
- `getManifest(snapshotId?)` / `searchCatalog(filter?, options?)` / `getCatalogFacets(options?)` / `getCatalogEntry(uuid, options?)`
- `getSealedModules()` / `loadSealedModules(options?)`：仅读取激活冷快照 `manifest.json` 汇总各来源模组的封存包与条目统计（供 Mod Manager 被动读取，不拉取大索引）
- `inspectSealedSourceModules(options?)` / `disableSealedSourceModules(options?)`：核对已封存原模组的启用与依赖阻塞状态（保护必需与活跃非封存依赖），存在 Mod Manager 时委托其批量计划停用，未启用 Mod Manager 时提供带二次确认的独立停用回退与重载提示；对应能力同步集成于冷库目录提示条与“快照与缓存”管理面板
- `getGlobalSearchPacks()` / `setGlobalSearchPacks(collections)` / `syncEcosystem(options?)`：管理纳入 `Quick Insert` 与 `Truesight` / `Slow Insert` 全局检索的冷包白名单并触发动态增删；默认留空即保持零启动拉取，禁用任意联动模组仍各自独立运行
- `readDocument(uuid, options?)`：按需拉取分片并经私有 `LruShardCache` 托管，返回隔离克隆文档与命中状态
- `buildPreviewModel(uuid, options?)` / `openPreview(uuid, options?)`：打开独立于世界目录的 `ApplicationV2` 只读预览窗，并支持一键解冻到世界
- `planThaw(uuid, options?)` / `thawEntry(uuid, options?)`：按拓扑序将冷条目连同同模组依赖闭包解冻为原生 Foundry 世界文档，重写内部 `@UUID` 并写入可追溯元数据
- `getCacheStats()` / `pruneCache()` / `clearShardCache()` / `clearCache()`：查看、清理过期分片或清空运行期缓存
