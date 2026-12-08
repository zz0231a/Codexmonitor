# Codex Monitor Bridge

Windows 桥接程序：接收本机 Codex Hook 事件，并用 session JSONL 元数据兜底，把任务状态与用量归一化后通过**只读** HTTP JSON 接口提供给 Cubic 副屏设备。设备公开模型保持 `schemaVersion: 1`。

## 快速开始

```powershell
cd bridge
npm install
copy config.example.json config.json
npm run start
```

样本数据模式（不启动 Hook / JSONL，用于联调设备端）：

```powershell
npm run start -- --fixture test/fixtures/app-server-snapshot.json
```

## 配置（config.json）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 设备 API 监听地址。局域网访问需显式改为 `0.0.0.0` |
| `port` | `8973` | 设备 API 端口 |
| `allow` | `[]` | 允许访问的设备 IP 列表；为空不限制，非空时白名单外一律 403 |
| `hookHost` | `127.0.0.1` | Hook 接收口，仅允许回环 |
| `hookPort` | `8974` | Hook 接收口端口 |
| `jsonlPollIntervalMs` | `1200` | JSONL 增量扫描间隔 |
| `pollIntervalMs` | `5000` | fixture 模式快照轮询间隔 |
| `tokenMonitorPollMs` | `5000` | Token Monitor 本地库读盘间隔 |
| `tokenMonitorTools` | `["claude","codex","kimi","antigravity"]` | 副屏上榜的工具（Token Monitor client id）；空数组表示全部。只影响圆环与鱼，底部 TODAY / 7D / ALL 仍为全机合计 |

示例配置把设备 `10.23.2.209` 列入白名单，并把设备 API 绑到 `0.0.0.0:8973`。Hook 入口始终只绑 `127.0.0.1:8974`。

`config.json` 不存在时使用上表默认值并打印警告；文件存在但不是合法 JSON 对象时，Bridge 直接报错退出（原因见 `logs/*.err.log`），不会静默回退到 `127.0.0.1`。用记事本保存带 BOM 的文件可以正常读取。

## 登录启动（当前用户，无需管理员）

```powershell
powershell -File scripts/install-startup.ps1    # 创建启动文件夹快捷方式
powershell -File scripts/uninstall-startup.ps1  # 只移除本应用创建的快捷方式
powershell -File scripts/restart-bridge.ps1     # 重启：结束旧进程，经 WMI 独立拉起并等健康检查
```

常驻运行请用上面的快捷方式或 `restart-bridge.ps1`。`npm run start` 起的 Bridge 是当前终端的子进程，终端（或 Claude 等宿主程序）退出时会被一起结束，只适合前台调试。

Codex Hook 安装（会改 `hooks.json` / `config.toml`，执行前需确认）：

```powershell
npm run install:dry-run
npm run install:hooks
npm run uninstall:hooks
```

## 接口

- `GET /api/v1/status` — 设备端单一快照（`schemaVersion: 1`），数据过期也保持 200，并带 `codex_connected`、`last_updated_at`、`token_monitor.activeToolId`，以及每个上榜工具的 `tokensPerMin` 与 `fiveHourResetsAt` / `sevenDayResetsAt`（5 小时 / 7 天窗口重置时间，epoch 秒；没有该窗口时为 `null`）。`tokensPerMin` 是该工具当日 token 在最近 5 分钟内的增量按分钟平均（分母固定 5 分钟，桥接刚启动时偏低；当日未用为 0；跨日清零不计负增长），设备端用来决定各条鱼的游速。后者表示最近一次采样中当日 Token 增长最多的工具，连续 3 分钟无增长后为 `null`（Token Monitor 批量刷新，间隔可达 2 分钟）。会话在 working 超过 30 分钟、needs_user 超过 2 小时没有新事件时降为 `idle`（Codex 被强杀时不会再一直显示 working）
- `GET /api/v1/health` — 安装与故障检查；分别报告 Bridge、Codex、Hook、JSONL。任一数据源可用时返回 200，两个来源都无法提供 Codex 状态时返回 503
- `POST http://127.0.0.1:8974/internal/event` — 仅本机 Hook 入口，单事件不超过 64 KiB，不在局域网暴露；只接受 `Content-Type: application/json`，其他类型返回 415，防止浏览器网页伪造事件

只读约束：设备 API 任何非 GET 方法返回 405；响应带 `Cache-Control: no-store`。程序不会修改 Windows 防火墙。

## 隐私保证

- 响应与日志不含提示词（包括首行）、回复正文、命令参数、文件内容、账户 ID、API Key 或令牌
- session / 子代理标识只发送单向短哈希；项目路径只保留末级目录名
- `primary_task.title` 只取项目目录名，没有时为 `Codex Task`，不从提示词生成
- 活动摘要经 `normalizer.sanitizeLabel` 处理：剥离绝对路径与密钥形态内容、去换行、截断 80 字符
- 不提供任何写操作，不调用额度消费或重置接口，不替用户批准 `PermissionRequest`

## 开发

```powershell
npm test           # node:test + tsx
npm run typecheck  # tsc --noEmit
```
