# AGENTS

本文件指导自动化助手在 `cold-fish` 项目中工作。开始任务前，先阅读工作区公共规则 [../../AGENTS.md](../../AGENTS.md)，再阅读本文件。

## 项目入口

- [DESIGN.md](DESIGN.md)：产品愿景、冷热边界与成功标准。
- [ROADMAP.md](ROADMAP.md)：工程基线、阶段路线（M0–M6）、验收门槛与暂缓项。
- [docs/probe-2026-11-29.md](docs/probe-2026-11-29.md)：Phase 0 隔离摸底实测事实（30 个第三方内容模组分级、引用扫描、A/B/C 开世界耗时与 HTTP 资源探针）。
- [README.md](README.md)：仓库目录布局、开发验证命令与冷快照存放约定；用户安装与离线 CLI 手册见 [module/README.md](module/README.md)。
- `module/`：Foundry V13 可安装源码（原生 ESM，零构建，内含 `module/tools/` 随包分发的离线 CLI）；`tools/`：仓库静态校验、共享桥接同步与打包维护脚本；`types/`：静态检查声明；`tests/`：测试套件。

## 语言与术语

区分以下核心概念：

- **冷包 / 冷快照（`coldPack` / `snapshotId`）**：离线封存进 `Data/cold-fish/` 的只读静态合集快照及其版本标识。
- **准入分级（`tier1` / `tier2` / `blocked`）**：`tier1` 为严格零脚本纯数据；`tier2` 为仅含字体/迎宾弹窗/日志样式等轻胶水脚本（经用户确认后可冷迁）；`blocked` 为含自定义 `documentTypes`、运行期钩子、下游依赖或外部活引用的阻断模组。
- **历史出处（`provenance`）与活引用（`liveRef`）**：`_stats.compendiumSource`、`flags.*.sourceId`、`flags.512-library.source` 与插件缓存仅作来源追溯，不构成停用阻断；成长授予、活动引用与正文 `@UUID` 属于活引用。
- **解冻（`thaw`）**：将冷库条目连同同包依赖闭包实例化为标准原生 Foundry 世界文档并重写内部 UUID。

## 工作原则

- 严格保持“离线封存 CLI（`module/tools/`）/ 纯领域逻辑（`module/scripts/domain/`）/ Foundry 运行壳层（`module/scripts/`）”三层分离；`module/scripts/` 不导入 `module/tools/` 或 Node 内置模块，纯领域模块不导入 Node 内置模块，也不直接访问 Foundry 全局状态。`tools/` 仅保留仓库检查、同步与打包等开发维护脚本。
- 不修改 Foundry 服务端程序，不强行改写原生 `game.packs` 挂载，不把运行期热依赖或自定义 `documentTypes` 模组静默纳入冷迁。
- 跑团期间正文分片缓存保持私有托管，不向外暴露长生命周期可变引用，确保 LRU 与空闲 TTL 回收可控；已解冻文档必须完全独立于 Cold Fish。

## 验证

- 变更后运行 `npm test` 与 `npm run check`（含 `node tools/check.mjs` 与 `tsc --noEmit`）。
- 界面或 Foundry 实机交互变更通过工作区隔离调试入口 `node ../../tools/fvtt-dev.mjs --world arenae --link cold-fish` 在真实 Foundry V13 页面验证，并明确区分夹具测试与实机观察。
