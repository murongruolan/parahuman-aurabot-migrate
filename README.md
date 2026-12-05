# parahuman-aurabot-migrate

给 [Aurabot](https://github.com/aureth-labs/dsh-aurabot-qq) 用的一键**备份 / 恢复 / 迁移**用户模块。

不依赖 ParaHuman 系列模块：普通 Aurabot 用户装上就能用；如果装了 ParaHuman Memory Core，会自动把她的长期记忆库一起备份。

> 版本：0.1.7 · 模块 API：1 · 适用：Aurabot 1.2.x

## 更新日志

### 0.1.7
- **恢复阶段进度**：解包 x/y、暂存 Aurabot 数据/会话、恢复 Core、恢复附件 x/y；面板实时显示。
- **恢复完成提醒**：显示「需要重启 DSH」卡片；点「我知道了」关闭（/restore/ack）。
- restore 测试 **8/8**（含进度步骤）。

### 0.1.6
- **从 S3 恢复也显示下载进度**：`s3GetFile` 流式下载到本地，面板显示「下载 x% · 已下载 MB / 总 MB」；下载完成后转为「恢复中…」。
- 下载阶段同样进度条；R2 返回 content-length 时百分比准确。
- unit **31/31**（含 s3GetFile 分块下载进度）。

### 0.1.5
- **进度显示**：备份打包按文件数（当前/总数）、S3 上传按字节百分比；面板每 2 秒刷新并显示进度条。
-  支持 onProgress； 通过 Transform 统计已上传字节。
- unit **29/29**。

### 0.1.4
- 修复 0.1.3 的 S3 上传调用仍引用旧 `s3Put`，导致 `s3Put is not defined`；改为 `s3PutFile` 流式上传。

### 0.1.3
- **恢复也改为流式解包**：`listZipEntries` + `extractZipEntryToFile`，不再把整个备份 zip 读进内存；恢复大包不会再 OOM。
- 从 S3 恢复：先流式下载到本地，再流式解包；新机器只要填好 S3 配置即可直接拉取恢复，不需要手动下载。
- 新增 restore 测试（假插件 + 附件恢复 + 临时目录清理）**7/7 PASS**。
- unit **27/27**、Fake API **9/9**。

### 0.1.2
- **ENOSPC 兜底**：备份前检查磁盘可用空间（`statfsSync`），不足时给出明确提示，不再写到一半报 `no space left on device`。
- 每次备份前/失败后自动清理 `build-*` 临时目录，避免半成品占用空间。
- 面板新增「刷新」按钮；显示实际备份目录。
- 实测全量 106 MB 备份约 4 秒完成，临时目录无残留。

### 0.1.1
- **修复大备份 `Failed to allocate memory`**：ZIP 改为流式写盘（`writeZipFile`），S3 改为流式上传（`s3PutFile`）；不再把所有文件读进内存。实测全量备份 106 MB 时进程 RSS 约 71 MB、堆 6 MB。
- **真实 DSH 根发现**：从 `api.dataDir()` 反推 `DSH_HOME`，支持云电脑的 `%APPDATA%\dsh-desktop\harness`，不再只认 `~/.dsh`。
- S3：新增从 S3 直接下载并恢复；修正 endpoint 带 basePath 时的 SigV4 签名。
- 备份/恢复显式传递 `dataRoot`/`dshHome`，避免备错目录。

### 0.1.0
- 初版：Aurabot 数据 + DSH 会话备份/恢复，可选 Core/附件，S3、定时、保留份数。

---

## 为什么需要它

Aurabot 自带「备份」已经能打包 `plugins-data/aurabot` 和 Aurabot 工作区的 DSH 会话。但换机器/迁移时还缺三样：

1. **ParaHuman Memory Core 的数据库**（长期记忆，不在 `plugins-data` 里）
2. **DSH 全局附件**（`~/.dsh/attachments`，主人发过的图片）
3. **定时 + 云端留存**（S3 兼容存储、保留最近 N 份）

这个模块在自带备份的基础上补齐这些，并且把「恢复」也做成一键流程。

## 功能

| 功能 | 说明 |
|---|---|
| 一键备份 | Aurabot 数据全量 + Aurabot 工作区 DSH 会话；`memory.sqlite` 用 `VACUUM INTO` 做一致性快照，不带半截 WAL |
| 一键恢复 | Aurabot 数据/会话走官方「下次启动替换」；Core 自动停→备份→替换→修 `data_dir`→重启；附件补缺 |
| 可选 Core | 检测到 `C:\ParaHuman\experience\memory-core` 才包含；没装自动跳过 |
| 可选附件 | `~/.dsh/attachments` 可开关 |
| S3 兼容存储 | 自实现 SigV4，支持 MinIO / Cloudflare R2 / B2 / 阿里云 OSS（S3 兼容）等；面板可直接从 S3 下载并恢复 |
| 定时备份 | 间隔小时可配；用 `setTimeout` 链，不依赖宿主 `api.every` 长回调 |
| 保留份数 | 本地保留 N 份、S3 保留 N 份，自动清理旧的 |
| 面板 | 状态、立即备份、恢复/删除、测试 S3、应用定时设置 |

## 安装

把仓库根目录整个复制到 Aurabot 的用户模块目录：

```powershell
# 方式一：git clone 到 modules 下
cd "$env:USERPROFILE\.dsh\plugins-data\aurabot\modules"
git clone https://github.com/murongruolan/parahuman-aurabot-migrate.git

# 方式二：下载 zip 解压成 modules\parahuman-aurabot-migrate
```

Aurabot 几秒内热加载，面板「扩展」页出现「迁移与备份」。改设置不用重启。

## 使用

### 备份

面板「迁移与备份」→「立即备份」。产物在：

```
%USERPROFILE%\.dsh\plugins-data\aurabot\modules-data\aurabot-migrate\aurabot-migrate-<时间戳>.zip
```

包结构：

```
aurabot-migrate-<stamp>.zip
├── aurabot-backup-<stamp>.zip     ← Aurabot 官方格式：data/ + dsh-sessions/ + aurabot-backup.json
├── extras/core/data/memory-core.sqlite
├── extras/core/config/config.json
├── extras/dsh-attachments/…
└── migrate-manifest.json
```

### 恢复

面板选一个备份 →「恢复」：

1. Aurabot 数据/会话：调用官方 `stageRestore`，暂存到 `.restore/`，**重启 DSH 后生效**；
2. Core：停 `memorycore.exe` → 备份旧库到 `backup/pre-migrate-*` → 替换 → 修 `data_dir` → 重启 Core；
3. 附件：缺失的补进 `.dsh\attachments\`（已有不覆盖）。

恢复完**重启 DSH**。

### 设置

| 设置 | 默认 | 说明 |
|---|---|---|
| 定时备份 | 关 | 打开后按间隔自动备份 |
| 备份间隔（小时） | 24 | 1–720 |
| 本地保留份数 | 7 | 只删本模块生成的 `aurabot-migrate-*.zip` |
| S3 保留份数 | 30 | 开启 S3 后生效 |
| 包含 ParaHuman Core | 开 | 检测到才包含 |
| 包含 DSH 全局附件 | 开 | 体积可能较大 |
| 启用 S3 兼容存储 | 关 | 见下 |
| S3 Endpoint | — | 如 `https://s3.example.com`、`http://127.0.0.1:9000` |
| S3 Region | `us-east-1` | R2 可填 `auto` |
| Bucket / 对象前缀 | — / `aurabot-backups/` | |
| Path-style | 开 | MinIO/多数兼容存储用开 |
| Access Key / Secret Key | — | 密码字段，不回显 |

改完定时设置后点面板「应用定时设置」立即生效。

## 安全

- 备份含 **API Key、B站 Cookie、connector token**（`config.json` 与 `modules-data` 内）。
- 只放本机或你自己的 S3；不要上传公共网盘、不要提交 Git。
- S3 凭据保存在 Aurabot 的模块设置里（本机 `config.json`），面板密码字段不回显。

## 测试状态（如实）

| 层级 | 结果 |
|---|---|
| UNIT（`node --test test/unit.test.mjs`） | **27/27 PASS**（ZIP 往返/流式写、备份构建含 memory/session、S3 PUT/GET/List/Prune/stream mock、流式解包） |
| MOCK_HOST（`node --test test/module.test.mjs`，Fake API） | **9/9 PASS**（setup、路由、/run 生成备份、/status、/delete） |
| RESTORE（`node --test test/restore.test.mjs`，假插件） | **7/7 PASS**（流式解包、stageRestore、附件恢复、临时目录清理） |
| REAL DSH Runtime | **PASS（0.1.2）**：面板备份成功（78.7 MB，Core 553 events/296 claims、27 会话、SQLite integrity ok）；0.1.3 流式恢复待热重载 |
| 真实 S3（Cloudflare R2） | **PASS**（2026-12-04，测试桶 `test-migrate`：PUT/GET/LIST/DELETE + 模块备份上传/下载 **9/9 PASS**；region=`auto`、path-style=true） |

## 兼容性与边界

- 依赖 Aurabot 的模块 API 1（`api.route` / `api.settings` / `api.dataDir` / `api.onDispose`）。
- 恢复 Aurabot 数据用的是 Aurabot 自带 `backup.js` 的 `stageRestore`；Aurabot 大版本升级后如果备份格式变了，需要同步更新。
- 只备份 Aurabot 工作区（`config.workspaceDir` 或默认 `~/Aurabot/qq-chats`）的 DSH 会话；其它工作区的会话不在范围。
- 不迁移：NapCat/QQ 登录态、B站扫码登录、DSH 模型 provider 配置（这些必须在新机器现场配置）。

## 开发

```powershell
# 单元测试
node --test test/unit.test.mjs

# 模块级（Fake API）
node --test test/module.test.mjs
```

## License

MIT