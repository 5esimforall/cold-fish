# Cold Fish · 静态合集冷库管理器

面向 Foundry VTT V13 与 `dnd5e` `5.3.x` 的静态合集冷库管理器：将低频使用的第三方只读合集离线封存为本地不可变冷快照并移出世界热挂载，运行期按需拉取正文分片、通过私有 LRU 缓存自动淘汰回收，并在确认取用时连同同包引用闭包一键解冻为独立原生世界文档。

## 环境要求

- Foundry VTT V13（已验证 `13.351`）与 `dnd5e` `5.3.x` 系统。
- 若需在本地审计世界与合集并构建冷快照，需安装 **Node.js**；本模组自带的离线工具 `tools/vault.mjs` 仅使用 Node.js 内置模块，无需安装额外依赖。

## 安装

1. 将发行 ZIP 解压到 Foundry 数据目录的 `<FoundryData>/Data/modules/`，确保目录结构为 `<FoundryData>/Data/modules/cold-fish/`，其中直接包含 `module.json` 与 `tools/vault.mjs`。
2. 启动或刷新 Foundry，在目标世界的 **管理模块** 中启用 **Cold Fish**，保存并重载世界。

## 界面一键封存（推荐，无需命令行）

对于新电脑或不想打开终端的用户，可直接在 Foundry 内完成从扫描到冷迁移的全流程：

1. 点击合集包侧边栏顶部的 **冷库目录**（雪花按钮），或从 **配置设定 → Cold Fish → 打开冷库目录** 启动窗口，切换到 **冷迁封存** 页签（仅具备 `FILES_UPLOAD` 权限的 GM 可见）。
2. 点击 **全面准入扫描**：扫描当前世界文档、世界设置与全部已启用热合集，自动列出推荐冷迁的 `Tier 1`（零脚本纯数据）、可确认纳入的 `Tier 2`（轻胶水脚本）、沿用已有冷数据的已封存模组，以及因自定义 `documentTypes`、运行期钩子或外部活引用被阻断的模组。
3. 核对并勾选需转为懒加载的模组，填入或沿用建议的快照 ID，点击 **封存并激活快照**：Cold Fish 会直接读取运行期合集数据与当前世界已生效的 Babele 译文（保留英文原名与 `system.identifier`），写入 `<FoundryData>/Data/cold-fish/<snapshot-id>/` 并激活该快照。
4. 封存完成后，点击弹窗或顶栏提示中的 **停用已封存原模组**（已装 Mod Manager 时联动规划，未装时由内置安全核查弹窗确认），重载世界即可立即释放原模组的 LevelDB 挂载与内存。

> [!NOTE]
> - 浏览器端只能直接读取当前在 Foundry 中处于**启用**状态的模组；若需补充封存已停用的模组，可先临时启用再扫描封存，或使用下方离线 CLI。
> - **快照与缓存** 页签对非激活快照提供 **归档隐藏** 操作（从 `registry.json` 移除）；受限于 Foundry `FilePicker` 权限，浏览器端不会物理删除磁盘文件，如需彻底清理旧快照磁盘占用，可手动删除对应目录或执行下方 `vault.mjs delete`。

## 离线冷快照维护（CLI）

冷快照默认存放在 `<FoundryData>/Data/cold-fish/<snapshot-id>/`，与模组安装目录分离，以便模组升级和冷库数据各自独立维护。

执行离线扫描与构建前，先关闭目标世界以避免数据库并发写入。进入 `<FoundryData>/Data/modules/cold-fish/` 目录执行以下命令（也可在其他目录通过完整路径 `node "<FoundryData>/Data/modules/cold-fish/tools/vault.mjs"` 调用）：

1. **准入审计**：检查已安装的第三方合集包，区分 `tier1`（零脚本纯数据）、`tier2`（仅含轻胶水脚本，可按需纳入）与 `blocked`（含运行期逻辑或活引用阻断）：

   ```bash
   node tools/vault.mjs audit --data-root "<FoundryData>/Data" --world "<worldId>"
   ```

2. **构建不可变冷快照**：默认纳入 `tier1,tier2` 合集；可通过 `--modules` 指定模组列表，通过重复 `--translations-dir` 合并 Babele 汉化 JSON（后传入的目录优先覆盖）：

   ```bash
   node tools/vault.mjs build \
     --store "<FoundryData>/Data/cold-fish" \
     --id "<snapshot-id>" \
     --data-root "<FoundryData>/Data" \
     --world "<worldId>" \
     --tiers tier1,tier2
   ```

3. **校验并激活快照**：`build` 仅生成不可变快照目录，不会改动激活指针；需执行 `inspect` 与 `activate` 写入 `registry.json`（也可稍后在 Foundry 界面切换）：

   ```bash
   node tools/vault.mjs inspect --store "<FoundryData>/Data/cold-fish" --id "<snapshot-id>"
   node tools/vault.mjs activate --store "<FoundryData>/Data/cold-fish" --id "<snapshot-id>"
   ```

4. **列举与清理旧快照**：查看存储中的快照及当前激活项，并安全删除不再使用的非激活快照：

   ```bash
   node tools/vault.mjs list --store "<FoundryData>/Data/cold-fish"
   node tools/vault.mjs delete --store "<FoundryData>/Data/cold-fish" --id "<old-snapshot-id>"
   ```

> [!IMPORTANT]
> 冷快照只封存文档数据与检索索引，不复制图片、立绘与音频文件。被封存的第三方模组需继续留在 `<FoundryData>/Data/modules/` 下并保持**停用**状态，由 Foundry 静态文件服务继续提供其中的媒体资源。

## Foundry 内使用

- **打开冷库目录**：点击合集包侧边栏顶部的 **冷库目录**（雪花按钮），或在 **配置设定 → Cold Fish → 打开冷库目录** 中启动窗口。
- **检索、只读预览与解冻**：支持按中英文名、来源模组、冷包、文档类型与解冻状态筛选条目；打开预览仅按需拉取对应分片且不写入世界。拖拽目录行到角色卡、画布、快捷栏或世界目录，或在窗口内点击解冻，都会自动解析同模组引用闭包并重写内部 `@UUID` 后落盘为原生世界文档。已解冻文档完全独立，停用或移除 Cold Fish 不影响其继续使用。
- **停用已封存原模组**：在冷库目录顶栏提示条或 **快照与缓存** 页签中一键核查并停用已封存原模组。若启用了 Mod Manager，会跳转委托其生成安全停用计划；未启用时由 Cold Fish 核对必需与活跃依赖保护后弹窗确认停用，重载世界即可释放原 LevelDB 挂载。
- **快照切换与分片缓存**：在 **快照与缓存** 页签可刷新观测驻留分片数、内存占用、命中率，并手动清理过期或全部缓存；GM 可切换当前世界使用的冷快照版本或回退上一快照。
- **可选全局搜索白名单**：若安装了 `Quick Insert`、`Truesight` 或 `Slow Insert`，GM 可在管理页按冷包勾选纳入全局搜索的白名单；默认留空，即进入世界时零加载开销。

## 模块设置

| 设置项 | 作用域 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 冷库存放路径（`vaultStorePath`） | 世界 | `cold-fish` | 相对于 Foundry `Data/` 的冷快照根目录。 |
| 当前激活冷快照 ID（`activeSnapshotId`） | 世界 | 空 | 为空时读取冷库目录 `registry.json` 的默认激活项；填写后覆盖世界使用的快照。 |
| 允许玩家浏览冷库（`allowPlayerBrowse`） | 世界 | 开启 | 控制非 GM 玩家是否可查看冷库目录与只读预览条目。 |
| 纳入全局搜索的冷包（`globalSearchPacks`） | 世界 | 空 | 以逗号分隔的冷包集合 ID 列表，控制注入 `Quick Insert` 与 `Truesight` 的范围。 |
| 分片缓存预算 MB（`cacheBudgetMb`） | 客户端 | `24` | 内存分片缓存容量上限，超出后触发 LRU 淘汰。 |
| 分片空闲过期时间（`cacheIdleMinutes`） | 客户端 | `10` | 缓存分片闲置超时（分钟），到期后自动回收。 |
