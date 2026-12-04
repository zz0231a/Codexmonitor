# Codex Monitor 部署说明

本阶段把 Windows Bridge 接到 Codex Hook + session JSONL，并把 `codex_monitor` 打成 Cubic 控制台可安装的本地应用包。默认不改防火墙、不改 Codex 配置、不上传设备；这些步骤必须在动作发生时单独确认。

## 1. 本地构建与测试

```powershell
cd bridge
npm ci
npm test
npm run typecheck
npm run install:dry-run
cd ..\cubic
node --test test/*.test.mjs
node scripts/build-package.mjs
```

产物：`cubic/dist/codex_monitor.zip`（本地归档）。设备控制台的本地安装入口实际消费 **tar + manifest**，不是直接丢 zip。压缩包/tar 根目录应直接包含 `app.info`、`main.lua`、`main.html`、`info.html`、`main.png`、`assets/`。当前设备包版本为 `0.6.0`，屏幕文案为 ASCII。

Dry-run 只打印将要改动的路径和事件数量，不会写入 `%CODEX_HOME%`、`~/.codex`、注册表或启动文件夹。

## 2. 确认后安装 Hook 与登录启动

将改动这些位置：

- `%CODEX_HOME%\hooks.json`（若未设置 `CODEX_HOME`，则为 `%USERPROFILE%\.codex\hooks.json`）
- `%CODEX_HOME%\config.toml` 仅增加或更新 `[features] hooks = true`
- 当前用户启动文件夹中的 `Codex Monitor Bridge.lnk`

确认后再执行：

```powershell
cd bridge
npm run install:hooks
powershell -File scripts\install-startup.ps1
```

安装器会留下 `hooks.json.codex-monitor.bak` 与 `config.toml.codex-monitor.bak`（若目标原先存在）。若 Codex `/hooks` 弹出批准提示，只批准本应用的 `codex-monitor-hook` 命令。

回滚：

```powershell
cd bridge
npm run uninstall:hooks
powershell -File scripts\uninstall-startup.ps1
```

卸载只删除本应用创建的 Hook 条目和 `Codex Monitor Bridge.lnk`，不改其他 Hook，也不改防火墙。

## 3. 确认 Windows 局域网地址

在本机查看 IPv4 地址（不要把该地址提交进仓库）：

```powershell
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.PrefixOrigin -ne "WellKnown" }
```

Bridge 示例配置监听 `0.0.0.0:8973`，白名单默认包含设备 `10.23.2.209`。Hook 入口只绑定 `127.0.0.1:8974`。

## 4. 先在本机验证 Bridge

```powershell
cd bridge
copy config.example.json config.json
npm run start
```

另开终端：

```powershell
curl http://127.0.0.1:8973/api/v1/health
curl http://127.0.0.1:8973/api/v1/status
```

确认：

- `/api/v1/status` 的 `schemaVersion` 为 `1`
- `/api/v1/health` 含 `sources.hook`、`sources.jsonl` 与 `sources.token_monitor`
- 监听地址是 `0.0.0.0:8973`，Hook 入口不是局域网地址

触发一个可丢弃的 Codex 任务，确认状态能从 working 到 done。不要把 payload 正文贴到日志或工单里。

## 5. 确认后上传设备应用

上传会改 `10.23.2.209` 上的文件；打开应用会停止或切走当前正在运行的应用。确认后按控制台本地安装路径部署（不要只把 zip 丢到 SD 卡）：

1. 将包打成 tar（根目录即 `app.info` 等文件），与 `manifest.json` 一起放到 `/sd/data/codex_monitor/`；
2. `POST /api/system/apps`，body 为 `{"manifest_url":"http://127.0.0.1/api/system/fs/file?path=/sd/data/codex_monitor/manifest.json"}`；
3. 轮询 `/api/system/state` 的 `app_install.phase` 直到 `done`；
4. 安装会清掉应用目录里的 `config.json`。若设备上已有主机配置，安装后立即回写，例如 `{"host":"<本机局域网 IPv4>","port":8973}`；
5. `POST /api/system/launch?id=codex_monitor` 打开或重载应用。

当前本机以太网地址为 `10.23.2.0`（`/16` 下的合法主机地址，不是网段号）。管理页已按此填写过的，回写时保持原值。

在应用管理页填写已核实的 Windows 局域网 IPv4 与端口 `8973`，保存，测试 `/api/v1/health`，然后核对：

- 第 1 页：working、needs_user、done、离线/恢复；顶部时钟 / 天气卡完整不裁切；一行 4 个订阅制 agent 圆环，上半圆 5 小时、下半圆 7 天，环下 `5H%/7D%` 两段各自着色、缺数据为 `--`；底部 `RATE / TODAY / 7D / ALL`
- 第 2 页：4 条鱼随状态游动、沉底、贴玻璃或翻白肚，交错时标签不压鱼；不自动轮播
- LEFT / RIGHT / HOME
- 320×240 下必要文字不被裁切；屏幕只出现 ASCII。中文标题被剥掉后显示 `[zh]`，天气城市显示 `--`
- 连续 30 分钟无卡死

开发期迭代（只改 Lua/网页/资源文件）不必走上面的安装流程，用 `cubic/scripts/deploy-dev.mjs` 直传改动文件并重启应用即可（支持 `--dry-run` / `--force` / `--no-restart`）。注意：直传会保留设备上的 `config.json`，这正是它相对控制台安装的优势。接口细节见 `docs/holocubic-app-dev.md`。

脚本判断“未改动”的方式：大小不同直接上传；大小相同时下载设备副本逐字节比对，一致才跳过（整包比对约多 13 秒）。只比大小会漏掉等长改动，例如 `app.info` 的 `version = 0.5.5` → `0.6.0`。

设备包里的 `.lua` / `.html` / `.info` 由仓库根 `.gitattributes` 固定为 LF 检出，保证从主目录或任一 worktree 部署的字节相同。若某个检出早于该规则，执行一次 `git checkout -- cubic/package` 刷新换行，再部署。

2026-12-04 实测：直传更新 `app.info` 并重启应用后，固件应用列表（`/api/system/state` 的 `current_app.version`）仍显示旧版本，推测记录的是控制台安装时的元数据（未查到固件文档确认）。需要它正确显示时，走上面的控制台安装流程（会清掉设备 `config.json`，安装后要回写）。

Bridge 源码改动后需重启本机 Bridge 进程，设备才会拿到新的 ASCII 摘要与按会话隔离的 Hook 窗口。

不要把该应用设为开机自启动，除非另外确认。

## 6. 网络策略

本应用不修改 Windows 防火墙。若设备打不开 `8973`：

- Bridge 未启动或只绑在 `127.0.0.1`
- Bridge 启动失败：`config.json` 不是合法 JSON（如多余逗号）或 `8973` 端口被占用时会直接退出，`start-bridge.ps1` 提示“没有在 8 秒内启动成功”，具体原因看 `bridge/logs/bridge-*.err.log`
- 白名单未包含当前设备 IP
- Windows 防火墙拦截了入站 8973

出现这些症状时，单独说明阻断点并取得授权后再改防火墙。

## 7. 不要提交的内容

不要提交生成的 ZIP、本机 IP、Codex Hook 配置、备份、设备导出、日志、session 数据或密钥。
