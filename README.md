# OneUptime for Dopame OS

> **当前状态：迁移进行中。** 本次提交完成 Dopame 工程基线、持久化运行时、健康检查和上游源码固定。四条核心功能尚未接入，界面与本文均明确标记为 Pending；这不是完成验收的版本。

## 原项目

- 项目：[OneUptime](https://github.com/OneUptime/oneuptime)，监控与可观测平台。
- 版本：`18.3.0`，提交 `cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c`。
- 许可证：Apache-2.0。根目录保留上游 `LICENSE` 与 `NOTICE`；不包含 `ee/` 企业版目录。
- `upstream` 子模块固定到上述提交，`shallow = true`，避免拉取上游庞大的历史。

## 改了什么

- `acde.config.jsonc`：设置应用 ID、名称、图标、多窗口和后端入口。
- `src/backend/runtime.mjs`：在 `ACDE_APP_DATA` 下创建服务、日志与 socket 目录；首次启动生成 256 位加密密钥，后续启动复用；密钥不通过 API 或页面暴露。
- `src/server.ts`：提供 `/api/health` 与 `/api/migration/status`，供本地检查和后续服务编排使用。
- `index.html`、`src/main.js`：提供具有原生语义和状态文本的迁移阶段页，健康检查按钮调用真实同源 API。
- `tests/runtime.test.mjs`：验证目录和密钥持久化、公开状态不泄露密钥或本机路径。

这些改动属于适配层基础，不替代上游核心服务，也不宣称完成核心功能。

## 服务

目标架构是由同一个 Dopame 后端拉起 OneUptime App、Probe 和数据服务，数据写入 `ACDE_APP_DATA`，服务间优先使用 `ACDE_APP_SOCKETS` 中的 Unix socket。

| 服务 | 目标版本 | 目标通信方式 | 当前状态 |
| --- | --- | --- | --- |
| PostgreSQL | 15 或兼容版本 | Unix socket / 回环地址 | 未接入 |
| ClickHouse | 26.7.x 或兼容版本 | 仅 `127.0.0.1` 动态空闲端口 | 未接入；核心模式可设为非致命 |
| Redis / Valkey | Redis 兼容协议 | Unix socket / 回环地址 | 未接入 |
| OneUptime App | 18.3.0 | Dopame 后端私有 socket | 未接入 |
| OneUptime Probe | 18.3.0 | 仅回环连接 App | 未接入 |

现场安装服务：无。当前版本也不会连接远程 OneUptime 网页或云端实例来代替迁移。

## 核心功能怎么验

以下均为验收目标，**当前均未通过**：

1. 注册登录：Pending。
2. 新建对测试接口的 HTTP 监控：Pending。
3. 监控失败时自动建故障：Pending。
4. 建状态页显示监控：Pending。

当前可验证的适配层功能：

1. 运行 `bun install`、`acdev check`、`acdev build`，应全部成功。
2. 运行 `npm test`，应通过运行时持久化测试。
3. 运行 `acdev dev`，点击 **Check adapter health**，应显示适配层健康且持久化已初始化。
4. 完全关闭再打开应用，密钥文件保持不变；`GET /api/migration/status` 不包含密钥或本机绝对路径。

## 新功能

- 尚无声明加分的原项目外新功能。迁移阶段状态页不作为新功能申报。

## 总管

- 页面使用原生按钮、标题、列表与 `role="status"` 状态输出，为后续“总管能操作”提供语义基础。
- 当前未声明 `actions`，不申报“总管能调用”加分；后续至少覆盖三条核心功能后再补充。

## 已知问题与后续工作

- 上游 App、Probe、PostgreSQL、ClickHouse、Redis/Valkey 尚未随包启动。
- 四条核心验收流程尚未实现或验证。
- 当前阶段页不是 OneUptime 原仪表盘；后续会接入上游前端和核心服务，而不是以阶段页冒充迁移完成。
- 尚需验证干净 Dopame OS 上的一次安装、两轮核心流程以及关闭重开后的数据保留。

## 构建与检查

需要 Bun 1.4+ 和 acdev 1.2.3（与仓库 CI 一致）：

```sh
bun install
npm test
acdev check
acdev build
```

每次推送由 `.github/workflows/check.yml` 自动运行检查和构建。

## AI 工具

- WorkBuddy（Kimi）：赛事规则整理、上游代码分析、Dopame 适配层与测试编写。
- 未向外部 AI 工具提供未公开的开发文档。
