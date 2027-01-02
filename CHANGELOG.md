# 更新日志

本项目的所有重要变更都会记录在此文件中。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循语义化版本规范（见 [docs/RELEASING.md](docs/RELEASING.md)）。

## [2.13.2] - 2027-01-02

> **更新范围**：关键稳定性修复（Chrome 插件 + Mac/Windows 同步打包）。根治部分 Windows 浏览器环境下在「发表按钮已就绪，点击: 发表」后卡死不点发表的问题。

### 严重 Bug 修复

1. **修复后台消息监听器默认 `return true` 导致进度广播泄漏大量挂起通道**
   - `background.js` 处理 `progressUpdate` 及同步响应消息时不再无条件 `return true;`，杜绝僵尸 IPC 通道堆积拖死后续消息。
2. **提交锁 `beginSubmit` 改为零阻塞同步秒回，并升级双端跨进程通信为回调+硬超时模式**
   - `background.js` 的 `beginSubmit` 在内存中完成防重锁定后立即同步 `sendResponse(true)`，`updateLastQueueStatus` 改在后台异步落盘不阻塞点击。
   - `weixin.js` 与 `douyin.js` 新增统一 `sendRuntimeMessage(payload, timeoutMs)`（同时兼容传统回调模式、Promise 桩与硬超时保护），彻底消除无回音永久死等；点击发表前 150ms 改用本地定时器，避免切后台时走 `waitForStep` 挂死；补充完整提交锁诊断日志。

## [2.13.1] - 2027-01-01

> **更新范围**：稳定性热修复（Chrome 插件 + 本地历史页样式 + Mac/Windows 同步打包）。根治视频号大视频/慢网场景下“表单全部填好但停在「点击发布...」不点发表”以及“莫名触发重试 1 次”问题。

### 严重 Bug 修复

1. **修复 MV3 Service Worker 休眠被 `beginSubmit` 唤醒时误拒提交导致卡死在「点击发布...」（根因）**
   - 当视频上传与填表耗时超过 30 秒，Chrome 回收空闲的 MV3 Service Worker；随后内容脚本发送 `beginSubmit` / `weixinPublishDone` 唤醒 SW 时，`onMessage`、`tabs.onUpdated` 与 `debugger.onEvent` 未等待 `restoreReady` 从 `chrome.storage.session` 恢复状态，导致 `isPublishing` 仍为 `false`、`beginSubmit` 直接返回 `false`，脚本静默中止不点发表且停在「点击发布...」。
   - 修复：所有发布态消息、标签页监听与调试器事件统一在 `!_restoreDone` 时等待 `restoreReady` 完成后再处理；同时在视频号等待上传超过 20 秒时定期轻量 `ping` 保活。
2. **修复视频号 Wujie 同源隐藏沙箱 iframe 并发抢跑误杀主页面并触发「重试 1 次」**
   - 视频号采用 Wujie 微前端（顶层 `<wujie-app>` ShadowDOM + 同源隐藏 JS 沙箱 iframe）。旧版广播 `startPublish` 会同时触发隐藏沙箱 iframe，该 iframe 无上传入口，12 秒超时即上报失败把正常上传/填表的主页面杀掉重试。
   - 修复：`background.js` 对视频号优先定向发送到顶层主框架 `{ frameId: 0 }`；`content/weixin.js` 新增 `isIgnoredWujieSandboxFrame()` 自动忽略 Wujie 隐藏沙箱 iframe 的 `ping` 与 `startPublish`。
3. **加固视频号「发表」按钮查找、禁用判断、定时框失焦与结果检测**
   - 修复 `isButtonDisabled()` 使用 `/\bdisabled\b/` 误匹配 `-disabled` 无害类名的问题；`findPublishButton()` 改为遍历全部 ShadowRoot 且始终优先返回可用（非禁用）按钮，防止前置禁用按钮遮死底部真正发表按钮。
   - 定时选择关闭面板后显式 `blur()` 失焦输入框，避免焦点残留；`verifyPublishAfterClick()` 同时检测主文档与全部 ShadowRoot 中的成功/失败提示。
4. **修复历史统计页最近 7 天空数据柱状图被 `.empty` 样式撑大挡住文字**
   - `local-server/history.css` 将 `.empty` 留白限定为 `.records .empty`，不再误作用于 `.bar.empty`。

## [2.13.0] - 2027-01-01

> **更新范围**：全量发布（Chrome 插件 + 本地服务/MCP 桥接 + Mac APP + Windows APP）。新增主流 AI 助手一键接入（Claude Desktop / Claude Code / Codex / OpenCode）、跨目录每条视频独立定制、未开浏览器自动拉起默认 Chrome 以及未登录自动快捷登录与二维码回传能力。

### 新增核心功能

1. **AI Agent / MCP 一键接入（零依赖标准 MCP 协议）**
   - 新增 `local-server/mcp-server.js`（零外部依赖，同时兼容 NDJSON 与 `Content-Length` 帧格式，自动拉起未运行的本地服务）与 `local-server/agent.js`（任务收件箱、安全密钥鉴权与状态管理）。
   - 向 AI 暴露 6 个工具：`check_publisher_status`、`publish_videos`、`get_publish_status`、`request_login_qrcode`、`stop_publish`、`list_publish_history`。
   - **Mac & Windows 桌面助手新增「AI 助手一键接入」卡片**：一键配置/同步/断开 **Claude 桌面版**、**Claude Code**、**Codex**、**OpenCode**，并提供「复制通用配置」；写入前自动保留初始备份 `.vpe-initial.bak` 与最新备份，仅增删 `video-publisher` 项，不破坏用户原有 JSON/TOML 配置；修改端口时自动重同步已接入 AI 工具。
2. **跨任意目录 & 单条视频完全独立定制**
   - 打破旧版“单文件夹 + 整批共用配置”限制：AI 单次可混合提交电脑任意文件夹的视频，每条视频独立配置目标平台（抖音/视频号/双发）、**作品标题/短标题**、正文文案、话题标签、活动/星图任务（支持分平台指定或明确不参加）、是否声明原创、独立定时时间或立即发布。
   - 新增「草稿待确认」模式（`autoPublish: false`）：上传并填完全部表单后保留发布页不自动点击发表，方便人工核对后手动提交；本地完工页新增「待确认草稿」状态展示。
3. **自动启动默认 Chrome 并秒级唤醒扩展接单**
   - 当 AI 下发任务且 Chrome 未启动或扩展 Service Worker 处于休眠态时，本地服务自动唤起用户默认 Chrome 打开极简 `/agent-wake` 唤醒页，由 `content/wake.js` 在 1 秒内叫醒扩展认领任务并在安全确认剩余标签页后自动关闭唤醒页（冷启动 Chrome 仅单标签页时不误关退出浏览器）。
4. **未登录自动处理：微信视频号快捷登录优先 + 扫码保底，抖音高清扫码**
   - 新增 `chrome-extension/content/weixin-login.js`（注入 `https://open.weixin.qq.com/connect/qrconnect*` iframe）并增加 `https://open.weixin.qq.com/*` 权限：
     - 检测到视频号未登录且本机 Mac 微信已启动时，自动点击「微信快捷登录」并通知 AI 提醒用户在电脑微信确认；
     - 若 20 秒内未确认、本机未开微信、或 AI 调用 `request_login_qrcode`，自动点击「使用其他头像、昵称或账号」切换扫码视图，提取二维码并直接通过 MCP 原生 `image` 内容块 + 本地临时 PNG 文件返回给 AI；二维码过期时自动点击刷新并推送新图；
   - 抖音未登录时自动识别登录页并直接回传 `512×512` 高清扫码二维码图片，自动监控 60 秒换新与 SPA 登录后无缝继续上传发布；
   - 登录确认或任务结束后自动删除临时二维码图片，登录等待超时（5 分钟）直接清晰报错终止、绝不循环重开登录页。

### 安全与稳定性保障
- 本机专属 `agent_token.json` 采用排他原子创建与 `0600` 权限，仅由本机进程通过 `Authorization: Bearer` 恒定时间比对认证；第三方 AI 配置文件仅存路径不落明文密钥；`/health` 不泄露任何密钥。
- `/api/agent/extension/*` 强制校验合法 `chrome-extension://[a-p]{32}` Origin + `application/json` 并锁定首个活跃扩展来源，防止同浏览器其他扩展抢单或注入伪造二维码。
- 同步加固打包脚本 `scripts/package-runtime.sh`、`scripts/package-mac.sh` 与 `scripts/package-windows.ps1`，在双端安装包成品中同时验证 `server.test.js` 与 `agent.test.js`。

## [2.12.0] - 2027-01-01

> **更新范围**：全量发布（Chrome 插件 + 本地服务 + Mac APP + Windows APP），建议桌面端用户下载新版安装包升级以获得日志排障、端口同步、版本刷新提醒、防降级保护、离线 ZIP 更新及 Windows 持久化静默自启等能力。

### 核心修复（Chrome 插件）

1. **修复多视频定时发布时间倒挂与单条重试漂移**
   - **根因**：此前 `calculateScheduledTime` 在每条视频执行时从基准时间独立随机累加 `videoIndex` 次 `40~88` 分钟，导致排在后面的视频可能比前一条更早发布或撞在同一分钟，单条失败重试时时间还会漂移。
   - **修复**：在 `shared/pure.js` 新增 `assignScheduledTimes`，启动发布前按平台顺序累加生成严格单调递增的确定性排程并持久化到队列与 `storage.session`；`background.js` 优先返回预分配时间，单条重试时间不变；侧边栏发布队列直接展示每条预计发布时间徽标。
2. **抖音脚本 `douyin.js` 全面现代化重构**
   - 引入条件轮询 `waitFor`、安全步骤重试 `withRetry` 与统一禁用态门禁 `isButtonDisabled`（覆盖原生 `disabled`、`aria-disabled` 与 Semi/AntD 禁用类），全面替代旧版固定长盲等并随时响应中止信号。
   - 星图任务搜索改为原生 `HTMLInputElement.prototype.value` setter **一次性写入完整搜索词并仅触发 1 次 `input`**，彻底消除逐字输入竞态，并缩短渐进懒加载滚动耗时。
   - 定时发布接入 `VPEPure.ensureFutureScheduleTime` 过期自动顺延，并将失败兜底由 UTC `toISOString()`（中国时区少 8 小时）修复为本地时区 `VPEPure.formatDateTime`。
   - 清理在 Chrome Isolated World 永不生效的 `__reactFiber$` 死代码；上传等待检测补充上传进度文本判断；大视频（`>= 500MB`）输出内存告警并在注入 `DataTransfer` 后及时释放局部引用。
3. **移除抖音任务多余的 `chrome.debugger` 挂载**
   - `needsDebugger` 改为仅视频号确需定时发布时才附加调试器，不再拦截抖音分片上传请求，消除抖音发布时的上传拖慢与浏览器顶部“正在调试此浏览器”黄条。
4. **插件更新后 Chrome 未重载自动感知与常驻提醒**
   - 本地服务 `/health` 实时返回磁盘插件版本 `diskExtensionVersion`；侧边栏对比运行版本与磁盘版本不一致时，在顶部常驻显示提醒横幅并提供「复制 `chrome://extensions`」按钮。
5. **侧边栏与运行期细节优化**
   - 恢复已过期的定时发布时间时自动更新为 `当前+10分钟` 并给出提示。
   - `background.js`、`weixin.js`、`douyin.js` 控制台日志前缀统一带上版本号（如 `[视频号发布助手 v2.12.0]`），便于多扩展并存排障。
   - 多视频切换间隔由固定 `8s` 提速至 `4s`，旧标签页清理延迟缩至 `2s`；`weixin.js` 同样增加大视频内存告警与引用释放。

### 本地服务加固（`local-server/server.js`）

- **原子落盘与损坏自动备份**：`publish_history.json` 与 `retry_queue.json` 改为写临时文件 `.tmp` 后 `rename` 原子替换（兼容 Windows 短暂锁重试）；启动读取 JSON 损坏时自动备份为 `.corrupt.<timestamp>.bak` 后安全回退空数组，杜绝断电/强杀丢失数据。
- **目录与文件容错**：`/api/videos` 对单文件 `statSync` 增加 `try/catch` 隔离，悬空软链或无权限文件不再拖垮整个目录返回 500；`/api/directories` 默认路径改为 `os.homedir()`，并在 Windows 下支持顶层多盘符（`C:\`、`D:\` 等）浏览与切换。
- **健康检查增强**：`/health` 新增返回实际监听 `port` 与磁盘插件版本 `diskExtensionVersion`。

### Mac 与 Windows 桌面端 APP 升级

- **彻底修复 Windows 开机“静默自启”一次性 Bug**：取消开机后即删的 `_silent_start` 临时文件，改为在 Windows 注册表启动项中持久化写入 `"$exePath" --silent` 参数，由 `main(args)` 判断静默启动到托盘；老版本用户升级启动时自动迁移补齐参数。
- **双端本地服务日志落盘与排障**：不再丢弃 Node.js 子进程 `stdout`/`stderr`，改为追加写入用户目录 `logs/server.log`（超过 `5MB` 自动轮转为 `.1`），实时捕获 `EADDRINUSE` 端口占用并给出清晰错误提示，双端界面新增「日志」一键查看按钮。
- **「重新安装插件」防降级覆盖保护**：安装前比对已装版本与 APP 内置版本，若已装版本更高则弹出二次确认，防止误操作将在线更新的新版覆盖回旧版。
- **更新完成刷新指引弹窗**：在线更新或离线导入完成后弹出明确指引对话框（含一键复制 `chrome://extensions`），不再 2 秒闪退提示。
- **在线更新体验升级与离线兜底**：GitHub API 请求新增 `User-Agent` 与 `ETag` (`If-None-Match`) 缓存减少 60 次/小时限流并区分 403/429 限流提示；支持真实下载百分比进度条；双端新增「导入本地 ZIP」与「发布页」快捷入口。
- **全链路端口配置统一**：`manifest.json` 放宽本地回环权限为 `http://localhost/*` 与 `http://127.0.0.1/*`；Mac 与 Windows APP 均开放本地服务端口配置并自动持久化（`PORT` 环境变量传入），同时传递 `VPE_EXTENSION_DIR` 支撑版本感知；Windows 自动关机兼容自定义端口。

### 工程与发布流程治理

- **统一主干分支**：将 `desktop-installers` 合并回 `main`，消除默认分支长期落后的问题。
- **解耦纯插件发版与桌面端 CI**：`.github/workflows/test.yml` 移除 `on: release` 自动触发安装包编译，改为仅在 `workflow_dispatch` 显式传入 `tag` 时才触发 Mac/Windows 打包上传，避免纯插件小版本发布重复编译 DMG/EXE。

## [2.11.2] - 2027-01-01

> **更新范围**：仅发布 Chrome 插件更新（`chrome-extension-v2.11.2.zip`），修复 `v2.11.1` 在 CI Chromium 冒烟测试（`tests/topic-fields.cjs`）中的契约兼容性问题，无需更新桌面 APP。

- 视频号活动未匹配目标项时保持原有兼容行为（内部已完成 2 次重试与 12s 弱网等待，未命中时记告警日志并继续，不中断整批任务），对齐 `tests/topic-fields.cjs` 预期。
- `setScheduledPublish` 仅在明确返回 `false` 时中止抛错，兼容测试桩与原有调用契约；`waitFor` 支持异步断言并统一调用 `findUploadInputInDocument`。

## [2.11.1] - 2027-01-01

> **更新范围**：仅发布 Chrome 插件更新（`chrome-extension-v2.11.1.zip`），桌面端助手直接点击「检测更新 → 更新插件」即可，无需重新安装 Mac/Windows APP。

### 严重 Bug 修复（基于视频号真实发表页抓包与 DOM 实测）

1. **活动搜索命中完全不相关结果（并发请求竞态覆盖）**
   - **根因**：视频号 `mp-search` 的 `@input="handleInputQuery"` 直接请求 `post_search_event`，**0 防抖且无旧请求取消/序号校验**，谁晚回来谁直接覆盖下拉列表。旧代码先清空触发 `query=""` 再每 `120ms` 逐字触发 `input`（`"便"` → `"便当"` → `"便当小"` → `"便当小家"`）；单字查询命中全站海量活动、耗时显著高于完整词（实测 `"便"` 耗时 `1859ms`，`"便当小家"` 耗时 `1201ms`），旧响应晚到将正确列表覆盖成无关单字结果。
   - **修复**：改为**一次性写入完整关键词并仅派发 1 次 `input` 事件**（`searchRequests = 1`），监听 `.search-loading` 出现/消失与列表变化（弱网最长等 12s），按「微信小游戏+精确名 → 微信小游戏+包含 → 任意匹配」优先级选择。
   - **连带修复**：
     - 活动搜索框实测宽 `508px`，删除旧版 `r.width < 500` 兜底（此前会跳过真搜索框、误选 `334px` 短标题框），改为精准定位 `.activity-filter-wrap input[placeholder*="搜索活动"]`。
     - 收紧结果验证：移除 `|| displayText.includes('小游戏')` 及 `else { return true }` 宽松放行，必须严格包含目标活动名才通过；失败时抛出错误进入安全阶段重试，防止漏挂活动错发。

2. **定时发布日期/时间选择错乱（7 处叠加缺陷）**
   - **根因**：
     1. 日历单元格 `<a>` 文本无前导零（`"1"~"9"`），旧代码拿补零字符串 `"01"~"09"` 严格比对，**每月 1~9 号永远选不中**。
     2. 跨月灰字/禁用类（`weui-desktop-picker__faded` / `weui-desktop-picker__disabled`）挂在子元素 `<a>` 而非 `<td>` 上，旧代码查 `td.className` 失效，选 `27~31` 号会误点第一行上月禁用日期。
     3. 旧版 `getCurrentMonth` 只比月份忽略年份，**跨年（如 12 月 → 次年 1 月）会往回翻错方向**；且表头年月为两个独立 `<span>`（`"2027年" "01月"`），翻月按钮类名为 `weui-desktop-btn__icon__left` / `__right`。
     4. 旧代码把小时列 `<ol class="weui-desktop-picker__time__hour">` 与分钟列 `<ol class="weui-desktop-picker__time__minute">` 混在一起遍历，且两个独立 `if` 非互斥，导致 `hour === minute`（如 `10:10`）或 `minute > hour && minute <= 23`（如 `04:15`、`09:20`）在小时列重复误点、分钟不生效。
     5. 视频号 `mp-date-picker` **无确定按钮**，仅在 `mp-time-picker` 触发 `picker-hide`（关闭内层时间面板）时才调用 `handleTimeSelect` 将时间提交到 `postStore.effectiveTime`。
     6. 未检查 `weui-desktop-picker__disabled` 与 `.pub-time-err-tip` 错误提示，也未校验外层输入框最终值。
     7. `background.js` 更新 `expectedTimestamp` 时未持久化到 `storage.session` 且未同步更新校准后的 `taskScheduledTime`。
   - **修复与安全兜底**：
     - 在 `shared/pure.js` 新增 `formatDateTime` / `parseDateTimeStr` / `parsePickerYearMonth` / `compareYearMonth` / `ensureFutureScheduleTime` 并补齐单元测试。
     - 若因大视频上传耗时长导致预设时间已过期或不足 5 分钟，自动顺延至当前 `+5 分钟`（向上取整分钟）并同步更新 `background.js` 拦截时间戳与 `taskScheduledTime`。
     - 按 `(year*12+month)` 翻页、过滤 `<a>` 的 `faded`/`disabled` 整数匹配日期、分列独立选时与分（含临界禁用顺延兜底）、显式关闭内层时间面板触发 `picker-hide` 提交、最终严格校验外层输入框文本且无报错提示；同时保留 `background.js` 拦截 `post_create` 改写 `effectiveTime` 作为双保险，不定时任务显式清空 `expectedTimestamp`。

3. **原创声明假阳性与点击禁用按钮**
   - **根因**：
     1. 点击外层原创复选框打开弹窗的瞬间，原生 `input.checked` 就会被浏览器切为 `true`（即使在弹窗点「取消」仍为 `true`），旧代码查 `checkbox.checked` 造成假阳性。
     2. 弹窗条款 `<label>` 文本为空（文案在兄弟 `.protocol-text` 中），导致第一轮 10 次重试白白空耗 ~4 秒；且页面存在 2 个 `.original-proto-wrapper`（其中 1 个隐藏），旧兜底不判可见性可能误勾隐藏复选框。
     3. WeUI 禁用按钮使用 `weui-desktop-btn_disabled` 类名而非原生 `btn.disabled`（原生属性恒为 `false`），旧代码直接点击灰色「声明原创」按钮并误判成功。
   - **修复与安全兜底**：以 `.declare-original-checkbox .ant-checkbox-checked` 且弹窗已关闭作为唯一真实已声明判定；仅在当前可见弹窗内勾选条款，等待「声明原创」按钮去除 `weui-desktop-btn_disabled` 后再点击并验证终态；失败前自动关闭滞留弹窗再重试。

4. **位置选择“不显示位置”点错静态标签且无验证**
   - **根因**：旧代码 `(className.includes('location') || text === '位置') && text.length < 20` 首个命中静态标签 `<div class="label">位置</div>`（点不开下拉），随后点隐藏 `.location-item` 且无终态验证。
   - **修复**：精准点击 `.post-position-wrap .position-display-wrap` → 条件等待 `.location-filter-wrap` 展开 → 点击可见「不显示位置」`.option-item` → 校验显示文本为「不显示位置」且下拉关闭。

5. **上传完成检测查错文档 + 发表按钮缺少 WeUI 禁用态门禁**
   - **根因**：`waitForUploadComplete` 只查主 `document`（`wujie-app` 表单全在 `shadowRoot` 内，主文档匹配恒为 0），每次都硬等满超时秒数；`clickPublish` 未检查 `weui-desktop-btn_disabled`，弱网上传未完成时会直接点灰按钮并锁死 `clickedPublish = true`（禁止重试）。
   - **修复**：`waitForUploadComplete` 改为轮询 `wujie-app` `shadowRoot` 的上传进度/视频预览/发表按钮就绪状态；`clickPublish` 点击前增加解除 `weui-desktop-btn_disabled` 门禁（最长等 60s），超时仍禁用绝不点击、绝不调用 `beginSubmit` 锁死提交，安全上报失败交由 `background` 重试。
   - **连带修复**：`fillDescription` 与 `clearShortTitleInput` 补充过滤新版短标题占位符「填写短标题」；`closeAllPickers` 改为定向关闭日期/活动/位置弹层，不再盲点页面 `.close` 按钮。

### 提速与弱网稳定性优化

- 引入通用条件等待 `waitFor(predicate, { timeout, interval })`（底层复用支持后台标签页防节流的 `delay`）与安全重试 `withRetry`，全面替换无条件长延时（`delay(2000)` / `delay(3000)` / `randomDelay()`），快网毫秒级推进、弱网耐心等待不抢跑。
- 真机页面实测耗时对比：
  - 位置切换：`~1000ms` → **`251ms`**
  - 活动搜索选择：`~8000ms`（且常错） → **`1.5–2.1s`**（仅发 1 次请求，缓存命中 `294ms`）
  - 原创声明：`~6800ms` → **`254ms`**（脏 `checked` 恢复实测 `255ms`）
  - 定时发布（8 组跨月/个位日/同数时分/月末/过期顺延全通过）：`~11000ms` → **`425–483ms`**

## [2.11.0] - 2027-01-01

- 平台可多选。双选时先发抖音再发视频号，定时、重试和恢复进度分别计算。修复拖动排序后取消勾选的视频又被选中的问题。
- 默认识别两个平台文件名中“小游戏-”前面的编号。新增「自定义活动」和「分平台设置活动」，默认关闭。可共用活动名或单独填写两个平台的名称。
- 新增「视频号全部声明原创」，默认开启，所有视频号视频都勾选原创。关闭后按原文件名规则判断，队列仅为需要声明的视频标记「原创」。
- 分开控制超时和失败重试。修复抖音找不到按钮却被误认为已提交、多个页面框架可能重复点击、旧任务结果影响新任务的问题。
- 发布历史页支持本次、今日和累计统计、近 7 天趋势、趣味文案、按条件筛选和按需预览。移到系统回收站与仅删除记录分别确认。
- Windows 应用支持本次任务全部成功后自动关机，默认关闭。统计页上半屏显示 60 秒环形倒计时和大号取消按钮，最后 10 秒加强提醒。
- 移除插件的 AI 设置、生成逻辑及对应域名权限。新增「自定义话题标签」，默认关闭。开启后整批使用输入原文，保留空格和换行。
- 新版桌面助手提供系统文件夹选择窗口，取消时保留当前目录，旧服务和不支持的环境仍可内置浏览。
- 手动停止时立即取消队列、重试和等待，关闭发布页，保留成功记录，当前未确认成功的视频标为「未发布」。旧任务的延迟响应不能推进新队列。
- 对插件创建的发布页关闭自动丢弃，隐藏时将短等待交给扩展后台。休眠、浏览器冻结和平台验证仍可能中断任务。
- 独立插件 ZIP 同步桌面补发版的修复，修正后台共享脚本路径，避免点击后重复提交，保留其他目录和未导入的重发条目。
- Mac 安装包仅支持 Apple 芯片，移除 Intel 二进制。两端采用更高压缩率，精简依赖文档与测试文件，保留 Node.js、服务依赖和许可证。
- 新增 Mac 应用图标，Windows 安装程序、应用和托盘使用同一套多尺寸图标。

## [2.10.0 桌面安装包补发]

保留原始 v2.10.0 标签和插件 ZIP。以下改动适用于补发的安装包和其中的插件。

- 新增 Windows x64 安装程序与 macOS 通用 DMG，内置 Node.js、服务依赖和插件，运行数据独立保存。
- 更新插件时按文件名选择对应版本的 ZIP，检查解压结果与版本后再替换。Windows 重新安装按钮实际恢复内置插件，停止服务只操作本次启动的子进程。
- 修正扩展后台共享脚本路径。点击发布后收到迟到的失败消息、中止被拒绝或恢复时标签页丢失，均不重复提交。
- 重发队列保留未导入的条目。修复历史页中包含反斜杠或引号的路径，服务限定本机请求。
- 增加 Chromium 加载、原生更新器和成品包内服务测试。发布流程只补缺失的安装包。

## [2.10.0] - 2026-08-13

### 安全
- 本地服务新增三层防护中间件：Host 回环校验（防 DNS rebinding）、Origin 白名单
  （扩展/平台页/本机页面）、Sec-Fetch-Site 跨站拦截。此前任意网页可枚举并读取用户磁盘视频
- 扩展权限裁剪：删除未使用的 `activeTab` / `scripting` / `nativeMessaging` / `webRequest`
- 修复 popup 目录浏览器未转义导致的 HTML 注入（目录名可控）

### 稳定性
- **SW 状态持久化**：`publishState` 写入 `chrome.storage.session`，超时/下一视频定时器改用
  `chrome.alarms`，SW 被回收后自动恢复发布状态并重建定时器，消除流程静默卡死
- 上传等待按视频大小自适应（每 30MB +5s，上限 180s），替换原固定 8/12 秒，
  大视频不再因等待不足而填表失败
- 完成信号双通道统一携带 `videoIndex` 校验（残留标签页延迟跳转不再误判完成）
- 本地服务历史记录：内存缓存 + 串行写队列（防并发覆盖丢失）、上限 5000 条、首页分页加载
- 视频文件流错误处理 + 按扩展名映射 Content-Type
- 发布历史写入失败不再影响发布流程（记录保存失败静默降级）

### 新功能
- **断点恢复**：发布中断后（手动停止/崩溃），popup 显示「恢复上次队列」按钮，一键恢复未完成视频
- **失败重发**：历史页失败/结果未知记录可一键加入重发队列，popup 每 5 秒轮询并提示导入
- 队列实时显示每个视频的重试次数徽标
- 本地服务端口可配置（`PORT` 环境变量 + 扩展设置），默认 3000
- 平台改版应急：`storage.local.selectorOverrides` 可覆盖关键 DOM 选择器，无需改代码

### 工程质量
- 新增 `shared/pure.js` 共享纯函数模块（命名解析/定时计算/上传等待），三端复用
- 引入 node:test 测试（命名规则/定时计算/服务 API/安全中间件/Range 请求/分页/重发队列），
  新增 CI test workflow（语法检查 + 测试）
- Mac 打包版本号改为从 manifest.json 动态注入，消除 CI 硬编码漂移
- 视频号高频日志降级为 `console.debug`，正式版默认不显示
- 移除本地服务死代码（`/check-update`、`/update`）与 `cors` 依赖

### 修复
- `getScheduledTime` 响应为空时不再抛异常（回退到原始定时时间）
- 视频号发布过程进度通知失效（`publishProgress` 死消息），统一为 `progressUpdate`，
  视频号流程现在有完整进度显示
- 死代码清理：content script 冗余的双消息发送

## [2.9.1] - 2026-08-05

### 修复
- 发布失败的视频不自动重试：内容脚本明确失败（找不到上传入口、无法获取视频文件、
  填表报错等）此前直接跳过，现按阶段自动重试（未点击发布的安全阶段失败受
  `maxRetries` 限制自动重试；已点击发布后的失败/未知仍不重试，防止重复发布）

## [2.9.0] - 2026-08-04

### 重构
- **失败重试功能整体重构**（此前一直不生效）：
  - 阶段机架构：内容脚本实时上报发布阶段（`loading / uploading / filling / clicked / verifying`），
    阶段推进自动重置超时定时器，正常流程不再被误判超时
  - 安全边界：点击发布按钮后**绝不自动重试**（防止重复发布），验证结果不明时记录「结果未知」，
    由用户人工确认
  - 上传阶段超时按视频大小自适应（每 10MB 额外 +5s，上限 30 分钟）
  - 修复竞态：超时 abort 前先 ping 内容脚本确认未点击发布；发布完成信号统一判定器 + videoIndex 校验
  - 内容脚本明确失败（找不到上传入口等）时立即上报，background 不再干等超时

### 修复
- 抖音批量定时发布时间重叠（按视频序号累加 40~88 分钟）
- 抖音第一个视频定时时间偏移 40~88 分钟（参数传递错误）
- 抖音发布结果假成功：新增发布后验证（成功/失败/未知三态）
- 视频号发布成功检测不到（wujie iframe 内跳转不触发 tabs.onUpdated）：
  改为内容脚本点击发布后主动验证并上报
- 拖拽排序后被任意勾选即还原的问题
- popup 内文件名 HTML 注入、历史页 onclick 单引号注入
- 本地服务 Range 请求未校验（非法/越界返回 416）
- 发布记录 ID 冲突（改为现有最大 ID + 1）
- 定时发布请求改写未校验平台（防止抖音请求被注入残留时间戳）
- 发布流程异常时 `isPublishing` 永久卡死
- 版本号硬编码（popup 改为从 manifest 动态读取）

### 工程
- 删除无引用的 `shared/` 目录（AI 服务死代码）
- 移除未使用的 `multer` 依赖
- 清理 git 仓库中的 `.DS_Store`、`*.app` 二进制包、`publish_history.json`（运行时数据）

## [2.8.0] - 2026-07-24

- 修复定时发布时间叠加问题

## [2.7.0] - 2026-07-10

- 超时重试 abort 机制 + 发布状态实时显示

## [2.6.8] - 2026-07-10

- 修复超时重试功能：content script 未就绪时不再停止发布流程

## [2.6.0] - 2026-07-04

- 插件重大优化：视频排序、发布队列 UI、停止功能修复

## [2.5.3] - 2026-07-04

- 修复 Win 版全部功能问题

## [2.5.1] - 2026-07-03

- Mac Swift App + Windows Flutter 桌面工具
- 整理 README，统一中文名「视频发布助手」

## [2.4.0] - 2026-07-03

- Go 重写桌面工具（8.6MB vs Electron 200MB+）

## [2.3.0] - 2026-07-03

- 清理调试代码，星图任务方法文档化
