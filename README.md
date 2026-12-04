# OneUptime for Dopame OS

> OneUptime 的核心监控流程已经跑在 Dopame OS 上：注册登录、HTTP 监控、失败自动建故障、状态页展示，全部由同一个本地后端进程完成，数据落在 `ACDE_APP_DATA`，不依赖外部服务，也不需要联网访问任何 OneUptime 实例。

## 原项目

- 项目：[OneUptime](https://github.com/OneUptime/oneuptime)，开源监控与可观测平台。
- 基线：`18.3.0`，提交 `cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c`。
- 许可证：Apache-2.0。根目录保留上游 `LICENSE` 与 `NOTICE`；不包含 `ee/` 企业版目录。
- `upstream` 子模块固定到上述提交，`shallow = true`，避免拉取上游庞大的历史。

## 迁移方式

上游 App 与 Probe 是 Express + TypeORM + BullMQ + Socket.IO 的多进程服务，依赖 PostgreSQL、ClickHouse、Redis 三套外部系统，还引入了 `isolated-vm`（V8 插件）、`playwright`、`onnxruntime` 等原生模块。`acdev check` 会直接拒绝 V8 API 插件，Dopame 的进程内运行方式也装不下三条常驻服务链。

因此这里采用**按功能迁移**，而不是把整棵仓库塞进包里：

- **复用上游的数据模型与业务语义**：`User`、`Project`、`Monitor`、`MonitorStatus`、`Incident`、`StatusPage` 的表结构与字段沿用上游命名，HTTP 检查失败判定、连续失败阈值触发故障、恢复后自动解决，都对齐上游行为。
- **在 Dopame 运行时内重新实现服务**：后端入口是单个 `src/server.ts`，探针、调度、状态页渲染都在同一进程内完成，没有外部端口、没有额外守护进程。
- **数据服务用合规的进程内实现替代**（规则允许）：PostgreSQL 用 PGlite（PostgreSQL 19 引擎编译为 WebAssembly）在进程内运行；Redis 用实现 RESP2 协议子集的缓存替代。WASM 资产随包分发，运行时不下载任何东西。

明确不在迁移范围：ClickHouse 只服务遥测、日志、链路追踪，这些能力不属于四条核心验收功能，因此没有迁移（`/api/migration/status` 里如实标记为 `out_of_scope` 并给出原因）。

## 组件

| 组件 | 实现 | 说明 |
| --- | --- | --- |
| PostgreSQL | PGlite 0.6.1（PostgreSQL 19 引擎，WASM，进程内） | 数据目录 `ACDE_APP_DATA/pgdata`，随包携带 `pglite.wasm`、`pglite.data`、`initdb.wasm` |
| Redis / Valkey | 进程内 RESP2 兼容缓存 | 支持 `PING`、`GET`、`SET`（`EX`/`PX`/`NX`/`XX`）、`DEL`、`EXISTS`、`INCR`、`EXPIRE`、`TTL`、`DBSIZE`；用于登录限流与会话辅助，未知命令返回错误而不是假装成功 |
| App | Dopame 后端（`src/server.ts`） | REST API + 服务端渲染的公开状态页，无外部框架依赖 |
| Probe | 进程内探测循环（`src/backend/probe.ts`） | 单个定时器驱动所有到期监控，不重叠执行，检查结果写入 PostgreSQL |
| ClickHouse | 未迁移 | 仅遥测相关，不属于核心验收范围 |

数据库迁移文件在 `src/backend/db/migrations/`，随包复制到 `backend/`，启动时按文件名顺序在事务中执行，已执行的记录在 `Migration` 表。重启不会重复执行，也不会丢数据。

## 核心功能与验证

四项验收功能均已实现，且有自动化测试覆盖：

| 功能 | 验证方式 |
| --- | --- |
| 注册登录 | `tests/core-flow.test.ts` 注册、登录、会话 Cookie、重复邮箱与错误密码；`e2e/oneuptime.e2e.ts` 在真实窗口内完成注册 |
| 新建 HTTP 监控 | 创建后状态为「待检查」，首次探测写入 `MonitorStatus`，界面显示响应码与耗时 |
| 失败自动建故障 | 连续失败达到 `failureThreshold` 时创建 `Monitor Down` 故障，且同一监控只保留一条未解决故障；恢复后自动置为 `Resolved` |
| 状态页显示监控 | 状态页可勾选监控，公开链接 `/status/<slug>` 服务端渲染，未登录也能访问 |

本地验证：

```sh
bun install
bun test            # 单元 + 端到端流程，18 项
acdev check --platform linux
acdev build
acdev test e2e      # 真实窗口内跑完注册、监控、故障、状态页与 actions
```

手工验证（构建产物）：

```sh
cd .acde/backend/src
ACDE_APP_DATA=/tmp/ou-data ACDE_APP_SOCKETS=/tmp/ou-sock \
  bun --preload ./acde-listen.js server.js
curl --unix-socket /tmp/ou-sock/3000.sock http://localhost/api/health
```

打开应用后：注册 → 添加一个指向测试接口的监控 → 点「立即检查」看到状态变化 → 在「故障」页看到自动创建的故障 → 在「状态页」勾选监控并打开公开链接。

## 数据落地

```
$ACDE_APP_DATA/
├── pgdata/                 PostgreSQL 数据目录（含 WAL）
├── services/
│   └── encryption-secret   首次启动生成、后续复用的 256 位密钥
└── logs/
```

关闭应用再打开，监控、检查历史、故障、状态页和登录会话都保留；`tests/core-flow.test.ts` 会关闭并重新打开数据库后再次断言。

## 总管

`acde.config.jsonc` 声明了 5 个 action，页面通过 `acde:actions` 注册处理函数，与界面走同一套 HTTP API（同一套校验与权限）：

| action | 作用 |
| --- | --- |
| `list_monitors` | 列出监控及其当前状态 |
| `create_monitor` | 新建 HTTP 监控 |
| `check_monitor` | 立即执行一次检查并返回结果 |
| `list_incidents` | 列出故障 |
| `get_status_page` | 按 slug 读取公开状态页 |

`e2e/oneuptime.e2e.ts` 用 `acde.action(...)` 真实调用这些 action，验证返回结果与界面一致。

## 界面

- 单页应用（原生 ES 模块，无前端框架），`index.html` + `src/ui/`，由 `acdev build` 打包。
- 语义化结构：`header`/`nav`/`main`/`section`/`table`（带 `caption` 与 `scope`）、表单 `label` 绑定、`role="status"` + `aria-live` 提示、跳过导航链接、`prefers-color-scheme` 深浅色与可见焦点环。
- 文本通过 `textContent` 写入，公开状态页服务端渲染时统一转义，避免注入。

## 已知限制

- 只迁移 `HTTP` 监控类型；上游的 Ping、端口、SSL、数据库等监控类型未迁移。
- 未迁移告警通知（邮件、短信、Webhook）、团队权限、标签、维护窗口等周边模块。
- ClickHouse 及其遥测能力不在范围内。
- PGlite 是单进程嵌入式数据库，适合单用户本地工作负载；多实例共享同一数据目录不受支持。

## 构建与检查

需要 Bun 1.4+ 和 acdev 1.2.3（与仓库 CI 一致）：

```sh
bun install
bun test
acdev check --platform linux
acdev build
```

每次推送由 `.github/workflows/check.yml` 自动运行检查和构建。

## AI 工具

- WorkBuddy（Kimi）：赛事规则整理、上游代码分析、迁移实现、测试与文档编写。
- 未向外部 AI 工具提供未公开的开发文档。
