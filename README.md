# OneUptime for Dopame OS

> OneUptime 的核心监控流程已经跑在 Dopame OS 上：注册登录、HTTP 监控、失败自动建故障、状态页展示，全部由同一个本地后端进程完成，数据落在 `ACDE_APP_DATA`，不依赖外部服务，也不需要联网访问任何 OneUptime 实例。另外新增了两个原项目没有的功能——内置测试接口与响应时间上限（见「新功能」）。

## 原项目

- 项目：[OneUptime](https://github.com/OneUptime/oneuptime)，开源监控与可观测平台。
- 基线：`18.3.0`，提交 `cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c`。
- 许可证：Apache-2.0。根目录保留上游 `LICENSE` 与 `NOTICE`；不包含 `ee/` 企业版目录。
- 本仓库按功能迁移，**未引入 `upstream` 子模块**，也不需要 `git submodule update --init`；上游代码只在上游仓库（地址与基线提交见上）。选择按功能迁移而不是挂子模块的原因见「迁移方式」一节。

## 改了什么

| 改动 | 为什么 |
| --- | --- |
| 按功能重写核心服务，而不是把上游整仓塞进包里 | 上游 App 与 Probe 是多进程服务，依赖 `isolated-vm`（V8 插件）等 `acdev check` 直接拒绝的原生模块，Dopame 的进程内运行也装不下三条外部服务链。沿用上游表名与业务语义，取舍详见「迁移方式」 |
| PostgreSQL 改为 PGlite（PostgreSQL 19 引擎编译为 WASM，进程内） | 干净 Dopame OS 上不需要安装数据库服务，数据落在 `ACDE_APP_DATA/pgdata` |
| Redis 改为进程内 RESP2 子集缓存 | 本应用只用到登录限流与会话辅助，不需要常驻服务 |
| ClickHouse 改为进程内列式事件存储 | 承接检查事件的时序追加写，保留按天分区、一列一文件的模型，并暴露 ClickHouse 风格 SQL 子集（见「ClickHouse 兼容层」） |
| 探针改为单定时器循环 | 一个循环驱动所有到期监控且不重叠执行，避免每个监控一个定时器 |
| 首启改为还原随包集群模板 | initdb 在 WebAssembly 里要 5–7 秒，模板还原能把首屏压到约 1.5 秒（见「首次启动」） |
| `window.confirm` 删除确认改为页内两步按钮 | Dopame 运行时 `confirm()` 恒返回 `false`，原生确认框会让删除按钮点不动 |
| 应用声明为单窗口（`multiple: false`） | PGlite 数据目录不支持多进程同时打开；第二个窗口会再起一个后端进程把同一集群写坏 |
| 新增两个原项目没有的功能 | 内置测试接口（离线演练监控→故障→恢复链路）与响应时间上限（慢即失败），见「新功能」 |

## 迁移方式

上游 App 与 Probe 是 Express + TypeORM + BullMQ + Socket.IO 的多进程服务，依赖 PostgreSQL、ClickHouse、Redis 三套外部系统，还引入了 `isolated-vm`（V8 插件）、`playwright`、`onnxruntime` 等原生模块。`acdev check` 会直接拒绝 V8 API 插件，Dopame 的进程内运行方式也装不下三条常驻服务链。

因此这里采用**按功能迁移**，而不是把整棵仓库塞进包里：

- **复用上游的数据模型与业务语义**：`User`、`Project`、`Monitor`、`MonitorStatus`、`Incident`、`StatusPage` 的表结构与字段沿用上游命名，HTTP 检查失败判定、连续失败阈值触发故障、恢复后自动解决，都对齐上游行为。
- **在 Dopame 运行时内重新实现服务**：后端入口是单个 `src/server.ts`，探针、调度、状态页渲染都在同一进程内完成，没有外部端口、没有额外守护进程。
- **数据服务用合规的进程内实现替代**（规则允许）：PostgreSQL 用 PGlite（PostgreSQL 19 引擎编译为 WebAssembly）在进程内运行；Redis 用实现 RESP2 协议子集的缓存替代；ClickHouse 用进程内的列式追加存储替代，承载每次检查的时序事件。WASM 资产随包分发，运行时不下载任何东西。

ClickHouse 在原项目里承担时序数据的写入与聚合（检查事件、日志、追踪）。这里保留它的核心模型——**追加写、按天分区、一列一个文件、读取时只碰用到的列**——并对外暴露一个 ClickHouse 风格的 SQL 子集入口，因此“数据库随包”这一条对三个组件都成立，而不是把 ClickHouse 划到范围外。

## ClickHouse 兼容层

`src/backend/events.ts` 实现了 `monitor_events` 表，落在 `ACDE_APP_DATA/clickhouse/tables/monitor_events/<YYYYMMDD>/`：

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `timestamp.bin` | `DateTime64(3)` | Float64，一行一个 |
| `monitor_id.bin` + `.off` | `String` | UTF-8 拼接 + Uint32 偏移索引 |
| `success.bin` | `UInt8` | 1 成功 / 0 失败 |
| `response_code.bin` | `Int32` | 0 表示没有拿到响应 |
| `response_time_ms.bin` | `Float64` | 端到端耗时 |
| `error_message.bin` + `.off` | `String` | 失败原因 |

写入串行化，避免并发检查把偏移写乱；分区缺失或偏移文件与行数不匹配时直接报错，不会静默错位。支持的 SQL 子集：

```sql
INSERT INTO monitor_events (timestamp, monitor_id, success, response_code, response_time_ms, error_message)
VALUES (1796381365076, '<monitor-id>', 0, 0, 2, 'TypeError: fetch failed')

SELECT count() AS total, countIf(success = 0) AS failed, avg(response_time_ms) AS avg_rt
FROM monitor_events
WHERE monitor_id = '<monitor-id>' AND timestamp >= now() - INTERVAL 1 DAY
```

`POST /api/clickhouse`（需登录）接收 `{ "query": "..." }`，返回 ClickHouse `FORMAT JSON` 的 `{ meta, data, rows }` 形状。子集之外的语句（`DROP`、未知表、未知列、不支持的 `WHERE`）一律返回 `400 bad_query`，而不是猜着执行。

界面上的「近 24 小时检查趋势」就是这个存储的读取端：每小时的成功率、平均响应、P95 都由 `monitor_events` 聚合得出，不是从 PostgreSQL 的状态行推算的。

## 服务

| 组件 | 实现 | 说明 |
| --- | --- | --- |
| PostgreSQL | PGlite 0.6.1（PostgreSQL 19 引擎，WASM，进程内） | 数据目录 `ACDE_APP_DATA/pgdata`，随包携带 `pglite.wasm`、`pglite.data`、`initdb.wasm`，以及预初始化集群模板 `pgdata.template.gz`（见下文「首次启动」） |
| Redis / Valkey | 进程内 RESP2 兼容缓存 | 支持 `PING`、`GET`、`SET`（`EX`/`PX`/`NX`/`XX`）、`DEL`、`EXISTS`、`INCR`、`EXPIRE`、`TTL`、`DBSIZE`；用于登录限流与会话辅助，未知命令返回错误而不是假装成功 |
| App | Dopame 后端（`src/server.ts`） | REST API + 服务端渲染的公开状态页，无外部框架依赖 |
| Probe | 进程内探测循环（`src/backend/probe.ts`） | 单个定时器驱动所有到期监控，不重叠执行，检查结果写入 PostgreSQL |
| ClickHouse | 进程内列式事件存储（`src/backend/events.ts`） | 表 `monitor_events`，按 UTC 天分区、一列一个文件，数据在 `ACDE_APP_DATA/clickhouse/`；提供 ClickHouse 风格 SQL 子集与 `POST /api/clickhouse` |

**通信方式**：三个数据服务全部在应用后端的同一进程内，彼此是函数调用，不经过套接字或 TCP，也没有任何「现场安装」的服务。后端自己的 HTTP 入口由运行时改写为应用私有套接字（`$ACDE_APP_SOCKETS/3000.sock`），页面用同源 `fetch('/api/...')` 访问，外部客户端连不进来。WASM 与集群模板都在 `backend.files` 里随包分发，运行时不下载任何东西。

数据库迁移文件在 `src/backend/db/migrations/`，随包复制到 `backend/`，启动时按文件名顺序在事务中执行，已执行的记录在 `Migration` 表。重启不会重复执行，也不会丢数据。

## 核心功能怎么验

四条验收功能都在真实窗口里可用。下方步骤使用应用内置的测试接口（见「新功能」），不依赖外网，也不需要任何外部服务。

1. **注册登录**：打开应用 → 切到「注册」标签 → 填姓名、邮箱、密码（至少 8 位）→「创建账号」→ 应直接进入「HTTP 监控」页，右上角显示邮箱；完全退出应用再打开，应保持登录。
2. **新建对测试接口的 HTTP 监控**：「监控」页填名称与 URL（可直接用「测试接口」页里的内置地址，例如 `http://localhost:3000/mock/ok`）→「添加 HTTP 监控」→ 列表出现该监控，状态「待检查」→ 点「立即检查」→ 应看到「检查成功」的提示，状态变「正常」，响应码与耗时写入检查记录与趋势。
3. **监控失败时自动建故障**：「测试接口」页点「开始演练（返回 503）」→ 回到「监控」页，对可控故障接口的监控点「立即检查」（连续失败达到阈值）→「故障」页应自动出现「×× is down」的故障；回「测试接口」点「结束演练」后再「立即检查」→ 故障自动变为「已解决」。
4. **建状态页显示监控**：「状态页」页填名称 →「创建状态页」→ 勾选要展示的监控 →「保存」→ 点公开链接打开 `/status/<slug>` → 不登录也应看到所选监控与当前状态（以及按设置的可用率）。

自动化覆盖：`tests/core-flow.test.ts` 把四条流程与设置持久化、重开数据库断言一遍；`e2e/oneuptime.e2e.ts` 在真实窗口里逐条走完（6 项），包含对内置测试接口演练链路和 actions 调用的验证。

## 新功能

下面两个功能是原项目 18.3.0 没有的（已对照上游源码核实），不是改样式或改文案。

### 1. 内置测试接口（故障演练场）

**用途**：上游 OneUptime 是托管多租户服务，应用内没有任何可供监控的内置端点。这里提供三个随应用内置的演练接口，让「监控 → 故障 → 恢复」整条链路离线、按需、可重复地跑通：稳定接口永远 200；可控故障接口平时 200、演练时 503，由界面开关控制；慢速接口延迟可调（默认 6 秒，`?delayMs=` 指定 0–30000 毫秒）。探测循环对指向本应用 `/mock/` 地址的监控直接在进程内应答（Dopame 后端没有 TCP 端口），耗时照实计时。开关状态保存在内存里，重启应用后恢复为正常。

**验证步骤**：「测试接口」页应列出三个地址与当前开关状态 →「监控」页用 `http://localhost:3000/mock/unstable` 建监控（阈值 1）→「立即检查」应成功 →「测试接口」点「开始演练」→ 再「立即检查」应失败，且「故障」页自动出现该监控的故障 → 点「结束演练」→「立即检查」应成功、故障自动「已解决」。`e2e/oneuptime.e2e.ts` 的 drill 用例走的就是这套步骤。

### 2. 响应时间上限（慢即失败）

**用途**：上游的 HTTP 检查只按状态码与超时判活，响应时间只展示、不参与判定（慢于 10 秒只会触发重试，仍成功就算成功；SLO 里的延迟阈值是滚动窗口的达成率指标，不是单次检查的判定）。一个「返回 200 但很慢」的服务在上游不会产生任何故障。这里给每个监控一个可选的响应时间上限（1–60000 毫秒，留空不限）：答案慢过上限即判该次检查失败，进入连续失败计数，达到阈值自动建故障——与状态码失败是同一套语义，恢复同样自动解决。

**验证步骤**：「监控」页建监控指向 `http://localhost:3000/mock/slow?delayMs=3000`，「响应时间上限（毫秒）」填 1000、阈值 1 →「立即检查」→ 应看到「Slower than 1000 ms」的失败说明，「故障」页出现该监控的故障；把上限清空再检查（或 `PATCH {"maxResponseTimeMs": null}`）→ 应成功。单元测试与 e2e 均已覆盖。

## 设置与持久化

「设置」页有四项，写进 `ProjectSetting` 表，和监控数据一起落在 `ACDE_APP_DATA/pgdata`：

| 设置 | 作用 |
| --- | --- |
| 时区 | 界面与公开状态页的时间显示都按这个时区 |
| 新监控的默认间隔 | 新建监控表单预填这个值 |
| 新监控的默认连续失败阈值 | 新建监控表单预填这个值 |
| 状态页显示近 24 小时可用率 | 关掉后公开状态页只显示当前状态 |

`tests/core-flow.test.ts` 的 `settings persist across a restart...` 用例改完设置后关闭数据库、重开同一个数据目录，再断言四项值原样返回；`e2e/oneuptime.e2e.ts` 在真实窗口里改设置、离开页面再回来，确认表单显示的是存下来的值。

列式事件存储另有一组验证：`tests/events.test.ts` 覆盖追加、跨天分区、聚合、并发写不串位、重启后仍可读、SQL 子集以及对损坏分区的拒绝；构建产物上 `GET /api/monitors/<id>/trend` 与 `POST /api/clickhouse` 都返回真实聚合结果。

## 首次启动

PGlite 的冷启动 `initdb` 要在 WebAssembly 里建三个系统库、写近千个文件，实测占掉 5–7 秒，几乎等于「首次打开转圈」的全部时间。因此仓库里带了 `src/backend/vendor/pgdata.template.gz`：一个已经 `initdb` 完成、跑完迁移、正常关闭的集群，压缩后 4.2 MB（解压 38.7 MB、1028 个文件）。

首次启动时不再执行 `initdb`，而是把这个模板并行还原到 `ACDE_APP_DATA/pgdata`（16 路并发写文件），再照常执行 `applyMigrations`（幂等，模板已记录的迁移直接跳过）。每次启动都会把各阶段耗时写进日志和 `/api/migration/status` 的 `persistence.boot`：

```text
[oneuptime] database ready in 1562ms (template: wasm 66ms, cluster 1474ms, migrations 19ms)
```

| 场景 | 优化前 | 优化后（同一台 Windows 机器） |
| --- | --- | --- |
| 全新数据目录首次启动 | 6972 ms | 1417–1562 ms |
| 再次启动（复用已有数据） | 360 ms | 360–380 ms |

模板只影响速度，不影响正确性：模板缺失、损坏、或与当前 WASM 的 PostgreSQL 版本不匹配时，会清空这个尚未初始化过的目录并退回 `initdb`，日志里会写明原因；已有数据的目录永远不会被模板覆盖。两个进程同时首次启动时用一个原子目录锁串行化，后来者等前者初始化完再打开。

模板在 `@electric-sql/pglite` 升级、vendor WASM 变更或新增迁移后重新生成即可（不影响正确性，只是让快路径继续快）：

```sh
bun run scripts/pack-pgdata.ts
```

本地验证：

```sh
bun install
bun test            # 单元 + 核心流程 + 事件存储 + 启动路径 + 演练链路，32 项
acdev check --platform linux
acdev build
acdev test e2e      # 真实窗口内跑完注册、监控、故障、状态页、设置、内置测试接口演练与 actions，6 项
```

手工验证（构建产物）：

```sh
cd .acde/backend/src
ACDE_APP_DATA=/tmp/ou-data ACDE_APP_SOCKETS=/tmp/ou-sock \
  bun --preload ./acde-listen.js server.js
curl --unix-socket /tmp/ou-sock/3000.sock http://localhost/api/health
```

打开应用后：注册 → 添加一个指向测试接口的监控（「测试接口」页有内置地址）→ 点「立即检查」看到状态变化 → 在「测试接口」页开始演练，让检查失败后到「故障」页看到自动创建的故障，结束演练后确认它自动解决 → 在「状态页」勾选监控并打开公开链接 → 在「设置」页改一项设置，退出应用再打开，值仍在。

## 数据落地

```
$ACDE_APP_DATA/
├── pgdata/                 PostgreSQL 数据目录（含 WAL）
├── clickhouse/
│   └── tables/monitor_events/<YYYYMMDD>/   每次检查的事件（列式，一列一个文件）
├── services/
│   └── encryption-secret   首次启动生成、后续复用的 256 位密钥
└── logs/
```

关闭应用再打开，监控、检查历史、故障、状态页、设置和登录会话都保留；`tests/core-flow.test.ts` 会关闭并重新打开数据库后再次断言。检查事件另外由 `tests/events.test.ts` 验证：新建 `EventStore` 读同一目录能取回之前的行，追加后行数继续增长。

## 总管

**总管能操作**：界面按语义树组织，总管只靠读元素的角色和名字即可完成核心清单，不依赖像素或坐标。

- 导航、表单、表格都用原生元素并绑定可读标签（`label for`、`th scope`、`table caption`）；每张表带 caption（如「共 N 个监控」），状态用带文字的 pill（正常/故障/待检查/已暂停/已解决），不只靠颜色。
- 操作结果用 `role="status"` + `aria-live` 播报成文字：「监控已创建…」「检查成功：HTTP 200，xx ms」「演练开始：可控故障接口现在返回 503」——加载、出错、完成都写成文字。
- 删除类操作用页内两步按钮（「删除」→「确认删除「××」？」），不使用 `window.confirm`（Dopame 上恒为 `false`）。
- 「测试接口」页的演练开关状态用 `role="status"` 文字呈现（「当前状态：正常（返回 200）/故障（返回 503）」）。

**总管能调用**：`acde.config.jsonc` 声明了 7 个 action，页面通过 `acde:actions` 注册处理函数，与界面走同一套 HTTP API（同一套校验、会话与持久化）。覆盖三条核心功能：新建 HTTP 监控（第 2 条）、检查并自动建故障（第 3 条）、建状态页并读取（第 4 条）。

| action | 作用 | 对应核心功能 |
| --- | --- | --- |
| `list_monitors` | 列出监控及当前状态 | 2（读） |
| `create_monitor` | 新建 HTTP 监控（可带响应时间上限） | 2 |
| `check_monitor` | 立即执行一次检查并返回结果 | 2、3 |
| `list_incidents` | 列出故障 | 3（读） |
| `create_status_page` | 建状态页并可挂监控，返回公开地址 | 4 |
| `get_status_page` | 按 slug 读取公开状态页 | 4（读） |
| `get_monitor_trend` | 从列式事件存储读最近 N 小时成功率、平均响应、P95 | —（扩展能力） |

`e2e/oneuptime.e2e.ts` 用 `acde.action('oneuptime', ...)` 真实调用这些 action（含 `create_status_page`），断言返回结果与界面一致。

## 界面

- 单页应用（原生 ES 模块，无前端框架），`index.html` + `src/ui/`，由 `acdev build` 打包。
- 语义化结构：`header`/`nav`/`main`/`section`/`table`（带 `caption` 与 `scope`）、表单 `label` 绑定、`role="status"` + `aria-live` 提示、跳过导航链接、`prefers-color-scheme` 深浅色与可见焦点环。
- 删除确认是页内两步按钮，不使用 `window.confirm`（Dopame 运行时上它恒返回 `false`）。
- 文本通过 `textContent` 写入，公开状态页服务端渲染时统一转义，避免注入。

## 已知限制

- 只迁移 `HTTP` 监控类型；上游的 Ping、端口、SSL、数据库等监控类型未迁移。
- 未迁移告警通知（邮件、短信、Webhook）、团队权限、标签、监控分组、维护窗口、SLO 等周边模块（上游均有对应模型）。
- 内置测试接口只在监控指向本应用自己的 `/mock/` 地址时进程内应答；监控其他本机 3000 端口上的真实服务不受影响。演练开关状态保存在内存里，重启后恢复为正常。
- ClickHouse 兼容层只覆盖本应用用到的部分：`monitor_events` 一张表、单机追加写、SQL 子集（`INSERT`、`SELECT count()/countIf/avg/min/max`、`WHERE monitor_id` 与 `timestamp` 过滤、`LIMIT`）。上游用到的合并树、分布式查询、日志与追踪表都没有实现。
- 事件按天分区、不删除也不合并；长期运行会累积文件，尚未做 TTL 或分区清理。
- PGlite 是单进程嵌入式数据库，适合单用户本地工作负载；多实例共享同一数据目录不受支持。列式存储同样是单进程独占。因此应用配置为单窗口（`multiple: false`），避免第二个后端进程打开同一数据目录把集群写坏。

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
- ZCode（GLM）：官方规则与上游 18.3.0 功能比对核查、内置测试接口与响应时间上限的实现与测试、README 重写。
- 未向外部 AI 工具提供未公开的开发文档。
