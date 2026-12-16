# 变更与修复记录

按日期倒序。现行设计以 [项目解读报告](项目解读报告.md) 为准，本文只记录“为什么改、怎么验证的”。

## 2026-12-16

### 副屏用量全空：Token Monitor 改用 SQLite 存储

- **现象**：副屏“断联”：用量环与鱼全无数据。桥接进程、端口正常，设备每秒照常拉取；健康检查里 `token_monitor.available` 为 `false`。
- **根因**：Token Monitor 当日 11:33 升级到 0.109，把 `hub-devices.json` 迁进 `hub-devices.sqlite`（原文件改名 `.bak`，不再更新）。桥接只认 JSON，读不到就输出空快照。
- **修复**：桥接优先读 `hub-devices.sqlite`：`hub_records` 表每行 `(name, part, value)`，`name` 与 `part` 拼成原 JSON 路径，浅层行是留空子对象的外壳，按路径由短到长写回即还原原结构，之后的计算不变。只取根与 `devices` 行；用 Node 自带 `node:sqlite` 只读打开（busy 超时 2 秒）、读完即关，WAL 模式下不阻塞 Token Monitor 写入；没有该库时仍读 JSON，读不出时与原先一样输出空快照。跳过 `__proto__` 等键与损坏行。常驻启动加 `--disable-warning=ExperimentalWarning`，避免 Node 22 的 SQLite 实验提示写进错误日志（部署说明以“错误日志为空”作排障线索）。
- **验证**：桥接 82/82（新增：拆分后还原与原 JSON 一致、跳过原型键与坏行、SQLite 优先于 JSON、坏库报不可用）、`tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过；真实库读一次约 50ms，四个 agent 的 5H / 7D 余量与重置时间与 Token Monitor 一致；重启后健康检查 `token_monitor.available: true`，错误日志为空，设备持续轮询。

## 2026-12-08

### 精简冗余代码

- **设备端 `main.lua`**（2592 → 2416 行）：
  - 删除从未调用的函数：旧进度条版的 `render_usage_bar`、`make_bar`、`set_indicator_color`、`fmt_reset`，以及 `make_float`、`apply_dim`、`cancel_timer`、`compact_money`；删除未用的 `FONT_14`。删除后复查无新的死代码。
  - 不再解析屏幕上不显示的字段：Codex 自身的 `usage.windows`（连同 `find_window`）、费用金额、各工具的 `rank` / `remainingPercent` / `window`、`primary_task` 除 `lastActiveAt` 以外的字段、`other_active_task_count`。
- **桥接**：删除各工具的 `remainingPercent` / `window` 字段及只为它们服务的 `nextResetWindow`、`windowLabel`（约 50 行，含 Kimi 月度额度的特殊规则）。它们服务于拆分前的单个整圆环，现已无人使用。公开接口只减字段，`schemaVersion` 仍为 1。
- **保留**：约 70 处 `elseif lv and lv.xxx` 旧式固件接口兜底分支（固件升级时的退路）；桥接发出的费用、任务标题等字段（发送成本极低，留给以后的界面）。
- **测试**：引用已删代码的断言改为验证现行行为，并新增“不再解析已删字段”“工具不再带 remainingPercent / window”的断言。桥接 78/78（含 `--noUnusedLocals --noUnusedParameters` 编译检查）、设备端 63/63。

### 圆环旁显示重置倒计时

- **追加（字号调大）**：倒计时由 8 号字改为 10 号字（实测最宽 `45m` 24px）。环右侧原只有 18px，为此把圆环、图标在格内左移 5px，环下百分比与名称随环心对齐，倒计时列宽 24px，第 4 格正好到面板右缘，相邻圆环间仍有 13px。
- 桥接为每个上榜工具新增 `fiveHourResetsAt` / `sevenDayResetsAt`（取自 Token Monitor 对应窗口的 `resetsAt`，epoch 秒整数；没有该窗口时为 `null`，不借用其他窗口）。
- 设备端每个圆环右侧加两行 8 号字倒计时：上半圆高度为 5 小时、下半圆高度为 7 天。格式先在真机实测宽度后确定：8 号字下 `45m` 18px、`23h` 15px、`6d` 10px，而 `23:59` 22px、`6d23h` 25px 放不进环右侧 18px，所以只取一个单位（≥1 天 `Nd`、≥1 小时 `Nh`、否则 `Nm`）。按桥接 `server_time` 计算。
- 验证：桥接 78/78、设备端 63/63；真实数据下四个 agent 均有两档重置时间；设备新版本运行并持续轮询。屏幕效果需目测确认。

### 副屏离线：桥接随 Claude 桌面应用退出

- **现象**：副屏离线。端口 8973 无人监听，Bridge 进程不存在；最后一份错误日志为空，电脑自 12-04 起未重启，系统日志无 node 崩溃记录。
- **根因**：12-04 18:45 PR #7 合并后，Bridge 是从 Claude 会话的命令行里直接重启的，成了 Claude 桌面应用的子进程；12-05 07:54 Claude 应用更新重启，Bridge 被一起结束。由登录快捷方式启动的 Bridge 不受影响。
- **修复**：新增 `bridge/scripts/restart-bridge.ps1`：结束旧 Bridge，经 WMI（`Win32_Process.Create`）用开机自启同一个启动器拉起，等健康检查回应。部署说明新增「重启桥接」一节，并在排障中加入“进程消失且无错误日志”的判断。
- **验证**：Windows PowerShell 5.1 下实测：旧进程被结束、新 Bridge 健康检查 `up`、其父进程已退出（独立运行）；设备随即恢复每秒轮询。

## 2026-12-04

### 第七批：密钥遮蔽补漏（取自旧分支 `codex-monitor-impl`）

- **问题**：活动摘要的密钥遮蔽只认 `token=` / `api_key=` / `sk-`，`access_token=`、`password=`、`secret:` 等会原样保留（`token` 在 `access_token` 中间不构成词边界）。正常情况下摘要不含命令参数，属于纵深防护缺口。
- **修复**：遮蔽名字以 `api_key` / `token` / `secret` / `password` / `passwd` / `pwd` 结尾的赋值，值遮到空白或标点为止，不在 `.` 处截断（JWT 整段遮掉）。用量窗口的时长与重置时间向下取整，重置时间 ≤ 0 视为无效。
- 旧分支 9 月 17 日的其余改动（测试命令只跑 2 个文件、开发报告、对象形式用量窗口）或是倒退、或已被现行实现覆盖，未采用；分支随后删除。
- **验证**：桥接 78/78、`tsc --noEmit` 通过；新增遮蔽与不误伤的用例。

### 第六批：项目整理

- 删除开发过程中废弃的部分（均可从 Git 历史找回）：
  - 设备包内未被引用的素材 40 个：`tm_c_*.png`（8）、`usage_5h/7d.png`、26×12 与 30×14 两种鱼形（各 15）。设备上的对应文件一并删除。
  - 设计迭代稿：`cubic/design-preview/` 下的截图、HTML 原型与 `main.lua.bak-device`，根目录 `mockups/`（约 4.9MB）。矢量图标源移到 `cubic/icon-src/`。
  - 一次性脚本：`probe-glyphs.lua`、`probe-hidden.lua`、`probe-time.lua`、`diag-device.lua`、`make_tm_deepseek.py`、`render-tm-icons.html`、`tm-icon-sheet.png`、9 月的旧版 `bridge/scripts/restart-bridge.ps1`（12-08 另写新版，见上文“副屏离线”）。
  - 9 月的设计与计划文档 `docs/superpowers/`（6 条鱼、8 个槽位等旧方案，与现状冲突）。
  - `bridge/src/codex-protocol.ts` 里只会抛错、无调用方的 `connectCodex()`。
- `make_fish.py` 只生成现用的 4 种体型。
- `cubic/test/long-run-check.mjs` 因文件名不符合 `*.test.mjs` 一直没被执行，改名为 `package-integrity.test.mjs` 纳入测试，并新增“包内每张素材都被 `main.lua` 用到”的检查。
- 文档重组：README 改为项目入口；本文件承接原报告末尾的修复记录；报告只描述现状。

### 第五批：鱼速按工具单独计算

- **症状**：第 2 页所有鱼同速。
- **根因**：鱼速只挂全机速率，且映射在每分钟 6000 token 封顶；实际全机速率常达每分钟百万级，所有鱼一直以最高速 38 px/s 游动。
- **修复**：桥接为每个上榜工具输出 `tokensPerMin`（最近 5 分钟增量 ÷ 固定 5 分钟）；设备端每条鱼按自己工具的速率分档定速（`AQ_SPEED_STEPS`，不依赖 `math.log`）。实测中发现当日未用的工具（kimi）原为空值、会退回全机速率，已改为 0。
- **验证**：桥接 76/76、设备端 54/54；实测 claude 约 33.5 万/分（≈25 px/s），codex / antigravity / kimi 为 0（7 px/s）。PR #5。

### 第四批：任务栏不再停在 Codex 的旧 DONE

- **症状**：用 Claude 等 agent 工作时，副屏任务栏一直显示 `DONE`。
- **根因**：任务栏只跟 Codex；Codex 最后一次活动是 14 小时前的 task done。桥接已提供 `activeToolId`，设备端未使用。另外 Token Monitor 对 Claude 等工具的当日 token 是批量刷新，实测连续工作时刷新间隔可达约 125 秒，桥接 60 秒的活跃保持会让信号约 2/3 时间为空。
- **修复**：设备端新增 `display_status()`，两页共用；桥接 `ACTIVE_TOOL_IDLE_AFTER_MS` 60 秒 → 3 分钟，代价是 agent 停下后 `WORKING` 最多再挂 3 分钟。
- **追加**：24 号 `WORKING`（实测 127px）末字母被时钟卡遮挡，改为按状态选字号：`WORKING` 20 号、`NEEDS USER` 16 号（24 号 160px，同样超宽），其余仍 24 号。宽度由 `probe-text-width.lua` 在真机测得。
- **验证**：桥接 75/75、设备端 53/53；新桥接下 4 分钟采样，信号首次出现后持续为 `claude` 不再跳空。PR #4。

### 第三批：界面调整（按用户要求）

- **只显示订阅制 agent**：桥接新增 `tokenMonitorTools` 白名单（默认 `claude` / `codex` / `kimi` / `antigravity`），workbuddy、grok、dsh、cursor 不再上榜，`activeToolId` 也只在白名单内挑。过滤放在桥接而不是设备：桥接只发前 8 名，工具增多后用量小的工具可能被挤出，设备端过滤会拿不到。
- **第 1 页**：原两行四列 8 个 30px 整圆，改为一行 4 个 40px 圆环，上半圆 5 小时、下半圆 7 天，数字 `5H%/7D%`。原整圆显示的是“最先重置的一档”，codex / kimi / cursor / antigravity 实际显示的是 7 天余量，拆分后两档分开。顶部时钟 / 天气卡由 58px 加高到 76px，时间 24 → 28 号、温度 16 → 20 号、星期 / 日期 / 城市 / 概况 8 → 10 号；用量环板相应缩到 86px。
- **第 2 页**：鱼从 6 条减为 4 条，泳道与沉底位按 4 条重排；`antigravity` 标签为 `AG`。
- **antigravity 图标**：取自本机 Antigravity 安装包 `resources/app.asar` 内的 `/icon.png`（512px），由 `normalize_tm_icons.py` 按非白像素取形。PR #3。
- **固件实测**（`probe-arc.lua`、`probe-fonts.lua`）：结论见 [holocubic-app-dev.md](holocubic-app-dev.md)。
- 顺带修复：顶部温度用的 `FONT_20` 原先未声明，会读到 nil 全局、字号静默失效；已补声明并加测试校验所有用到的 `FONT_n` 均已声明。
- PR #2。

### 第二批：性能与部署

- **JSONL 扫描开销**：平时只检查当前文件、会话根目录、今天/昨天的日期目录（本地与 UTC）以及上次全量扫描选中的文件；全量遍历降为每 60 秒一次。本机单次轮询约 58ms → 4.2ms。代价：旧日期会话被恢复时，JSONL 侧最多晚 60 秒发现。
- **部署脚本按内容比对**：`deploy-dev.mjs` 对大小相同的文件下载设备副本逐字节比较。此前等长改动（如 `app.info` 的 `0.5.5` → `0.6.0`）会被漏传。
- **设备包换行固定为 LF**：新增 `.gitattributes`，`cubic/package` 下的 `.lua` / `.html` / `.info` 一律以 LF 检出，保证从主目录或任一 worktree 部署的字节相同。
- **清理**：删除根目录误提交的 `package.json`；删除设备端空函数 `render_details()` 与未引用的 `STAGE_ICON` / `STAGE_TONE` / `ICON_TONE`。

### 第一批：项目检查修复

| 问题 | 根因 | 修复 |
| --- | --- | --- |
| Codex 被强杀后副屏一直显示 working | 收不到 Stop；仲裁器只驱逐终态会话，working 永不过期 | working 30 分钟、needs_user 2 小时无新事件降为 idle；live 模式每 15 秒 `refresh()` |
| 超过 8MB 的 session JSONL 丢失会话身份 | 只读尾部 8MB，首行 `session_meta` 被截掉；会话信息切换文件时不重置 | 大文件另读首行；每次 attach 重置 |
| 隐私说明与实现不一致 | `primary_task.title` 取自提示词首行，经明文 HTTP 发到局域网 | 不再读取任何提示词字段，标题只用项目目录名或 `Codex Task`（用户选方案 a） |
| 本机网页可伪造 Hook 事件 | Hook 入口不检查 `Content-Type` | 只接受 `application/json`，否则 415 |
| 设备端退出后的迟到回调 | 回调不检查运行状态；请求可叠加 | 在途守卫 + 请求序号，回调先检查 `app.running` |
| `config.json` 写错时静默回退到 `127.0.0.1` | 解析失败走默认值 | 读不了或非法 JSON 时报错退出；去除 BOM；端口占用明确报错 |

- 验证：bridge 70/70、cubic 45/45；原复现脚本 48 小时后状态为 `idle`；PR #1。
- 已知：固件应用列表仍显示安装时的版本号 `0.5.5`，推测是控制台安装时记录的元数据；改正需走控制台安装（会清掉设备 `config.json`），未做。

## 2026-11-20

### 副屏离线：状态响应膨胀

- **现象**：副屏显示离线。Bridge 进程与 8973 端口正常，设备 TCP 连接持续建立。
- **根因**：`/api/v1/status` 膨胀到 303KB，`usage.windows` 累积了 4194 条（应为 2 条）。`source-arbiter.ts` 的会话表只进不出，`project()` 对全部会话 `flatMap(session.usage)`；`normalizeUsageWindows` 不去重。设备 2 秒超时内下载解析不完，判定 offline。
- **修复**：
  1. `normalizeUsageWindows` 按 `windowDurationMins` 去重，输出恒为 2 条。
  2. 终态会话 12 小时无活动后驱逐。判据用桥接收到事件的墙钟时间（`lastSeenAt`），不用事件时间——否则 Bridge 重启回放旧 JSONL 时会立即清掉刚回放的会话。
  3. `start-bridge-hidden.vbs` 每次拉起向 `bridge/logs/startup-launcher.log` 追加时间戳（只写 ASCII）。
- **验证**：`npm test` 60/60；修复后响应 2091 字节 / 2 个窗口，设备自行恢复；开机启动链路（启动文件夹 `.lnk` → wscript → vbs → `start-bridge.ps1`）逐级实测通过。
- **同日清理**：删除无触发器的计划任务 `CodexMonitorBridgeAdHoc` 与桌面手动启动入口。
- **编码注意**：含中文的 `.ps1` 必须带 BOM 保存，否则 PowerShell 5.1 按 GBK 误读；VBScript `TextStream` 不能写含中文路径的日志。旧 `bridge.err.log` 中的“不是内部或外部命令”是一次从类 Unix shell 手动执行时的引号转义误报，不是开机自启故障。
