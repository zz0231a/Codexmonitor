# Codex Monitor for Cubic

把 Windows 上各个 AI 编程 agent 的工作状态和订阅用量，显示在一块 320×240 的 HoloCubic 桌面副屏上。

- **Codex**：通过 Codex CLI 生命周期 Hook 与 session JSONL 拿到任务级状态（working / needs_user / done / error）和最近活动。
- **Claude / Codex / Kimi / Antigravity 等订阅制 agent**：通过本机 Token Monitor 桌面应用的本地数据拿到 5 小时 / 7 天额度余量、当日用量和实时 token 速率。
- 所有数据先经 Windows 上的桥接程序做隐私过滤，再以**只读** HTTP JSON 提供给副屏；副屏每秒拉取一次。

## 屏幕

两页，设备 LEFT / RIGHT 键手动切换，HOME 退出；不自动轮播。屏幕只显示 ASCII。

**第 1 页：用量驾驶舱**

| 区域 | 内容 |
| --- | --- |
| 左上 | 状态大字（WORKING / NEEDS USER / DONE / IDLE / ERROR / OFFLINE）与当前活跃 agent 名 |
| 中上、右上 | 本地时钟（星期 / 时间 / 日期）、天气（固件内置天气服务） |
| 任务栏 | 状态 + 说明：Codex 工作时显示其最近活动；其他 agent 工作时显示 `WORKING · CLAUDE active` 等 |
| 用量环 | 4 个 agent 各一个圆环：上半圆 5 小时余量、下半圆 7 天余量，环右侧两行 5H / 7D 重置倒计时（`Nd` / `Nh` / `Nm`），下方 `5H%/7D%`；按余量四档配色（≥80 绿、≥50 蓝、≥20 琥珀、其余红） |
| 底栏 | 全机 RATE / TODAY / 7D / ALL token 汇总 |

**第 2 页：Agent Tank 水族箱**

每个 agent 一条鱼，体型按用量排名，颜色同用量环。每条鱼按自己 agent 最近 5 分钟的 token 速率游动；全部空闲或离线时沉底打盹；Codex 等待输入时主角鱼贴玻璃并提示 `NEED INPUT`，出错时翻白肚。

显示哪些 agent 由桥接配置 `tokenMonitorTools` 决定，默认 `claude`、`codex`、`kimi`、`antigravity`。

## 架构

```
Codex CLI Hook ──POST 127.0.0.1:8974（仅回环）──┐
Codex session JSONL（~/.codex/sessions）── tail ─┤
Token Monitor 本地库（%APPDATA%\Token Monitor）─ 每 5s ┤
                                                  ▼
                        bridge（Node.js / TypeScript，Windows 本机）
                        归一化 → 仲裁 → 隐私过滤 → 快照
                                                  │  GET /api/v1/status（0.0.0.0:8973，IP 白名单，只读）
                                                  ▼
                        HoloCubic 副屏 Lua 应用 codex_monitor（每秒轮询）
```

各模块职责、数据流细节和显示规则见 [项目解读报告](docs/项目解读报告.md)。

## 目录结构

```
bridge/                 Windows 桥接程序
  src/                  Hook 接收、JSONL 监控、Token Monitor 聚合、仲裁、只读 HTTP 服务
  scripts/              启动 / 开机自启 / Hook 安装脚本
  test/                 node:test 测试与样本数据
  config.example.json   配置模板（复制为 config.json，后者不入库）
cubic/                  HoloCubic 设备端
  package/              应用包本体：main.lua、管理页 main.html、app.info、assets/ 贴图
  scripts/              打包、开发期直传、素材生成、固件能力探测
  icon-src/             agent 图标源文件（生成 assets/tm_*.png 用）
  test/                 设备端契约测试
docs/                   说明文档
```

## 快速开始

需要：Windows、Node.js ≥ 22.15、已安装 Token Monitor（可选，没有则不显示用量）、一台固件 v1.212 的 HoloCubic，与电脑在同一局域网。

**1. 启动桥接**

```powershell
cd bridge
npm ci
copy config.example.json config.json   # 改 host 为 0.0.0.0，allow 填副屏 IP
npm test
npm run start                          # 前台调试用，关掉终端即停止
```

浏览器打开 `http://127.0.0.1:8973/api/v1/health` 能看到 JSON 即可。常驻运行靠第 2 步的开机自启；改了 `bridge/src` 或配置后用 `powershell -File scripts\restart-bridge.ps1` 重启（Bridge 独立运行，不随终端或 Claude 等程序退出，见 [部署说明](docs/deployment.md)「重启桥接」）。

**2. 接入 Codex 与开机自启**（会改 Codex 的 `hooks.json` / `config.toml` 和启动文件夹，可回滚）

```powershell
npm run install:dry-run                     # 先看会改哪些地方
npm run install:hooks
powershell -File scripts\install-startup.ps1
```

**3. 部署到副屏**

```powershell
cd ..\cubic
node --test test/*.test.mjs
node scripts/deploy-dev.mjs                 # 直传改动文件并重启应用，保留设备上的 config.json
```

首次安装、在副屏管理页填写电脑 IP 和端口、控制台正式安装流程，见 [部署说明](docs/deployment.md)。

## 隐私

- 桥接不读取、不转发提示词、回复正文、命令参数、文件内容、账户 ID、API Key 或令牌。
- session / 子代理标识只发单向短哈希；项目路径只保留末级目录名；任务标题只用项目目录名。
- 活动摘要剥离路径与密钥形态内容，截断 80 字符。
- 设备 API 只读：非 GET 一律 405，白名单外 403；Hook 入口只绑 `127.0.0.1` 且只收 `application/json`。

## 文档

| 文档 | 内容 |
| --- | --- |
| [项目解读报告](docs/项目解读报告.md) | 现行架构、各模块职责、两页显示规则、已知限制 |
| [部署说明](docs/deployment.md) | 构建、Hook 安装、白名单、设备安装与直传、排障 |
| [bridge/README.md](bridge/README.md) | 桥接配置项与接口字段 |
| [HoloCubic 开发要点](docs/holocubic-app-dev.md) | 固件 Lua / LVGL 接口与本机实测结论、设备控制台 API |
| [CHANGELOG](docs/CHANGELOG.md) | 每次修复的原因与验证记录 |

## License

MIT
