# 开发规范

本文档描述项目的目录职责、核心架构、代码约定与开发流程。

## 目录结构

```
├── chrome-extension/          # Chrome 扩展（核心）
│   ├── manifest.json          # 扩展配置 + 版本号（主版本来源）
│   ├── background/            # MV3 Service Worker：发布流程编排、超时重试、状态持久化
│   ├── content/               # 页面自动化脚本（douyin.js / weixin.js）
│   ├── shared/pure.js         # 三端共用纯函数（命名解析/定时计算/上传等待，UMD 模式）
│   ├── popup/                 # 侧边栏 UI（发布控制面板）
│   └── icons/
├── local-server/              # Node.js 本地服务（Express）
│   └── server.js              # 视频文件读取 + 发布历史 + 重发队列（含安全中间件）
├── tests/                     # node:test 与 Chromium 加载测试
├── scripts/                   # 打包、资源同步与 Release 附件校验
├── mac-app/                   # Mac 桌面工具（Swift/SwiftUI）
├── win_app/                   # Windows 桌面工具（Flutter）
│   └── assets/                # 扩展/服务的打包副本（node scripts/check-assets.mjs --sync）
├── docs/                      # 文档
│   ├── DEVELOPMENT.md         # 本文档
│   └── RELEASING.md           # 版本发布准则
├── .github/workflows/         # 测试、平台构建和 Release 附件上传
├── CHANGELOG.md               # 更新日志
└── README.md
```

## 核心架构

### 发布流程（background ↔ content 消息协议）

```
popup ──startPublishFlow──> background ──(创建标签页)──> 平台发布页
                                │  tabs.onUpdated(complete) → sendPublishCommand
                                │  ──startPublish──> content 脚本执行发布
                                │  <──publishStage── 阶段上报（见下）
                                │  <──douyinPublishDone / weixinPublishDone── 完成上报
                                └──progressUpdate──> popup 进度显示
```

### 阶段机（失败重试核心，v2.9.0 起）

内容脚本在关键节点上报阶段，background 据此管理超时与重试：

| 阶段 | 含义 | 超时行为 |
|------|------|----------|
| `loading` | 页面加载 | 停滞超时 → 安全重试 |
| `uploading` | 上传视频（带文件大小） | 停滞超时 → 安全重试（上传超时按大小自适应） |
| `filling` | 填写表单 | 停滞超时 → 安全重试 |
| `clicked` | **已点击发布按钮** | **安全边界：绝不自动重试**，延长验证等待 |
| `verifying` | 验证发布结果 | 同上；仍无结果 → 记录「结果未知」 |
| `done/failed` | 完成 | 通过完成消息上报 |

**铁律**：`clicked` 之后禁止自动重试（视频可能已发出，重试 = 重复发布）。
内容脚本收到 abort 信号时若 `clickedPublish = true`，必须拒绝中止。

### 发布结果三态

| 状态 | 含义 | 历史页显示 |
|------|------|-----------|
| `success` | 已验证发布成功 | 绿色「已发」 |
| `failed` | 明确失败（页面报错/停滞超时） | 红色「失败」 |
| `unknown` | 已点击发布但结果不明 | 紫色「结果未知」 |

### SW 状态持久化（v2.10.0）

MV3 Service Worker 无事件 30 秒后可能被回收，内存态全部丢失。防护机制：

1. `publishState` 每次关键变更写入 `chrome.storage.session`（浏览器会话级，跨 SW 重启保留）；
2. 超时/下一视频定时器改用 `chrome.alarms`（SW 回收后仍能唤醒）；
3. SW 每次启动执行恢复逻辑：从 session 恢复状态 → 校验目标标签页 → 重建定时器。

### 本地服务安全模型（v2.10.0）

服务监听 localhost，但浏览器任意网页可发起请求。三层防护（server.js 顶部中间件）：

1. **连接来源与 Host 校验**：仅接受回环连接，Host 必须为 `localhost` / `127.0.0.1` / `::1`；
2. **Origin 白名单**：`chrome-extension://`、抖音/视频号创作者平台、回环地址；
   （内容脚本 fetch 携带页面 Origin，因此平台域名必须在白名单内）
3. **Sec-Fetch-Site 校验**：无 Origin 的跨站请求（img/video/script 标签）一律 403。

### 断点恢复与重发队列（v2.10.0）

- background 在 `storage.local._vpe_last_queue` 记录本次队列与每个视频的状态；popup 据此显示
  「恢复上次队列」按钮（只选中未成功视频）。
- 历史页失败/未知记录可加入重发队列（`local-server/retry_queue.json`），popup 每 5 秒轮询
  `/api/retry-queue` 并提示导入。

## 代码约定

- 扩展为 MV3，background 是 Service Worker（无 DOM；定时器必须用 `chrome.alarms`，
  状态必须持久化到 `chrome.storage.session`，不得依赖 `setTimeout` 长定时器）
- 消息协议新增 action 时，同时更新 background 的 `onMessage` 与发送方
- 用户可控文本（视频文件名/目录名）进入 `innerHTML` / `onclick` 前必须转义
- 内容脚本与 background 之间的完成信号必须携带 `videoIndex` 供校验
- 扩展不引入外部依赖。默认和自定义话题由共享函数 `VPEPure.topicText()` 生成。
- 可复用的纯逻辑（命名解析、定时计算、上传等待）放入 `shared/pure.js` 并补测试，
  content script 通过 `VPEPure` 全局对象使用，background 通过 `importScripts` 使用
- 平台改版应急：优先通过 `storage.local.selectorOverrides` 覆盖选择器，再考虑改代码

## 视频号页面自动化踩坑与约束（v2.11.1 实测沉淀）

后续 AI 或开发者修改 `chrome-extension/content/weixin.js` 前，务必遵守以下经微信视频号真实发表页（`wujie-app` 微前端 + Vue 2 + WeUI/AntD）抓包与 DOM 实测验证的硬约束：

1. **所有表单 DOM 均在 `wujie-app` 的 `shadowRoot` 内**
   - 统一通过 `this.getWujieShadow()` 获取根节点；不要只在主 `document` 查询表单元素（曾导致 `waitForUploadComplete` 永远超时）。
   - Content Script 运行在 Chrome Isolated World，无法直接访问页面 Vue 实例（`__vue__`），所有操作与校验必须基于标准 DOM/CSS 类名/事件与 `background` 请求拦截。
2. **WeUI 按钮禁用不设原生 `disabled` 属性**
   - 「声明原创」「发表」等按钮禁用时原生 `btn.disabled === false`，仅带有 `weui-desktop-btn_disabled` 类名。判断按钮可用必须统一用 `this.isButtonDisabled(btn)`；点击「发表」前必须等待其解除禁用，绝不点击灰按钮导致 `beginSubmit`/`clickedPublish` 锁死。
3. **活动搜索框无防抖且无请求竞态保护（严禁逐字输入）**
   - `mp-search` 的 `@input` 会对每次 `input` 事件立刻发出 `post_search_event` 请求，且不做防抖与旧响应丢弃。先清空派发 `""` 或逐字派发 `input` 会导致慢返回的单字请求（如 `"便"` 耗时 `1859ms`）覆盖完整词（`"便当小家"` `1201ms`）的正确结果。
   - **铁律**：一次性写入完整 `searchInput.value = activityName` 并**只派发 1 次** `new Event('input', { bubbles: true })`。
   - 活动搜索框实际宽度约 `508px`，不可用 `width < 500` 兜底（会误选 `334px` 短标题框）；结果校验不得用 `includes('小游戏')` 放行错选。
4. **原创声明原生 `checkbox.checked` 存在假阳性**
   - 点击外层复选框弹出「原创权益」弹窗瞬间，原生 `input.checked` 即变为 `true`（即使弹窗点「取消」仍保持 `true`）。真实已声明状态唯一依据是 `.declare-original-checkbox .ant-checkbox-checked` 且弹窗已关闭。
   - 页面 DOM 存在 2 个 `.original-proto-wrapper`（仅弹窗内可见），且 `<label>` 文本为空，必须限定在当前可见 `.weui-desktop-dialog__wrp` 内勾选并等待按钮去掉 `weui-desktop-btn_disabled`。
5. **定时发布日期时间选择器（`mp-date-picker` + `mp-time-picker`）特殊机制**
   - 打开日历：`input` 监听 `focus`（打开），`.weui-desktop-picker__icon-wrap` 监听 `click`（toggle 开关），避免先 `focus` 再盲目 `click` 导致立刻关掉。
   - 翻月：表头为两个独立 `<span>`（`2027年` / `01月`），必须用 `VPEPure.compareYearMonth` 按年月翻页以支持跨年；翻月按钮为 `.weui-desktop-btn__icon__left` / `__right`。
   - 选日：日期数字无前导零（`"1"~"9"`），且 `weui-desktop-picker__faded` / `weui-desktop-picker__disabled` 挂在 `<a>` 而非 `<td>` 上，必须过滤后按整数匹配并点击 `<a>`。
   - 选时分：小时与分钟在独立的 `ol.weui-desktop-picker__time__hour` 与 `ol.weui-desktop-picker__time__minute` 两列，必须分列选择，且严格按「先选日期 → 再选小时 → 最后选分钟」顺序以解锁禁用态。
   - **提交生效**：无「确定」按钮，必须**先关闭内层时间面板**触发 `picker-hide` → `handleTimeSelect` 才会提交到 `postStore.effectiveTime`，最后关外层日期面板并校验 `input.value` 且无 `.pub-time-err-tip`。
   - **双保险兜底**：上传耗时可能令预设时间过期，先通过 `VPEPure.ensureFutureScheduleTime` 校准；同时 `background.js` 持久化 `expectedTimestamp` 并在 `post_create` 请求阶段兜底改写 `effectiveTime`，不定时/切换视频时显式清空防止残留。
6. **等待策略与后台兼容原则**
   - 禁止新增无条件长 `delay(2000)` / `delay(3000)`；统一使用 `this.waitFor(predicate, { timeout, interval })`（底层复用支持隐藏标签页委托后台 `waitForStep` 的 `this.delay`，并带 `maxAttempts` 防同步 mock 忙等）+ 明确终态校验 + `this.withRetry` 安全重试。

## v2.12.0 架构加固与跨端约定

1. **队列确定性定时预排程（`VPEPure.assignScheduledTimes`）**
   - 多视频定时发布不得在单条执行时独立随机累加，必须由 `assignScheduledTimes` 在队列创建阶段按平台顺序累加生成严格递增的 `scheduledTime` 并存入 `publishState.videos` 与 `storage.session`；`background.js` 处理 `getScheduledTime` 时优先返回当前任务的预分配值，确保单条重试时间不漂移。
2. **抖音页面脚本（`content/douyin.js`）约束**
   - 抖音任务禁止挂载 `chrome.debugger`（无拦截需求且会拖慢分片上传、触发调试黄条）。
   - Chrome Content Script 运行在 Isolated World，无法访问主页面的 `__reactFiber$`，React 元素点击统一使用完整 `PointerEvent` + `MouseEvent` 序列；React 受控输入框（星图搜索、定时日期）统一通过原生 `HTMLInputElement.prototype.value` setter 一次性赋值并仅触发 1 次 `input` 避免搜索竞态。
   - 定时发布必须经 `VPEPure.ensureFutureScheduleTime` 校准过期时间，兜底严禁使用 UTC `toISOString()`，必须使用本地时区 `VPEPure.formatDateTime`。
3. **版本重载感知与日志规范**
   - 桌面 APP 启动 `node server.js` 时统一注入 `PORT` 与 `VPE_EXTENSION_DIR`，`/health` 返回 `diskExtensionVersion` 与 `port`；侧边栏 `popup.js` 对比 `chrome.runtime.getManifest().version` 与磁盘版本不一致时顶部常驻提醒用户刷新。
   - `background.js`、`weixin.js`、`douyin.js` 日志前缀均动态包含当前插件版本号；大视频（`>= 500MB`）打印体积告警并在注入 `DataTransfer` 后及时释放局部引用。
4. **本地服务原子落盘与跨平台目录浏览**
   - `publish_history.json` / `retry_queue.json` 写盘必须经 `atomicWriteFile`（写 `.tmp` 后 `rename`，兼容 Windows 锁重试），损坏文件加载前自动备份为 `.corrupt.<timestamp>.bak`。
   - `/api/videos` 单文件 `statSync` 必须独立 `try/catch`；`/api/directories` 默认回退 `os.homedir()`，Windows 下支持 `__DRIVES__` 多盘符根视图。
5. **桌面 APP 统一约束（Mac & Windows）**
   - 双端均将本地服务 `stdout`/`stderr` 持久化写入用户目录 `logs/server.log`（超过 `5MB` 自动轮转为 `.1`），识别 `EADDRINUSE` 端口占用并提供「日志」快捷查看。
   - 「重新安装插件」必须先用 `shouldWarnDowngrade(installed, bundled)` 防止把在线更新的新版静默降级回内置旧版；更新/离线导入 ZIP 完成后必须弹出刷新引导对话框。
   - Windows 开机自启注册表值固定为 `"$exePath" --silent`，禁止使用一次性临时标记文件。

## v2.13.0 AI Agent / MCP 接入与未登录自动处理架构

1. **三层通信与安全边界**
   - `local-server/mcp-server.js`（零外部依赖 stdio MCP Server）↔ `local-server/agent.js`（`/api/agent/*` 强制 `Authorization: Bearer <token>`，恒定时间比对，`agent_token.json` `0600` 排他创建）↔ `chrome-extension/background/background.js`（`/api/agent/extension/*` 强制合法 `chrome-extension://[a-p]{32}` + `application/json` + 活跃扩展身份锁定）。
   - 严禁在 `/health`、日志或第三方配置文件明文暴露 `agentToken`（配置文件只传 `VPE_AGENT_TOKEN_FILE` 路径）。
2. **默认 Chrome 自动启动与秒级唤醒（`/agent-wake` + `content/wake.js`）**
   - `launchDefaultChrome` 仅接受严格匹配 `/^http:\/\/(localhost|127\.0\.0\.1):\d{1,5}\/agent-wake$/` 的本地地址。
   - `background.js` 处理 `agentWake` 时必须先 `await pollAgentBridge()` 创建新发布页，校验 `sender.frameId === 0` 与精确端口后，仅在窗口标签页数 `> 1` 时关闭唤醒页，防止冷启动 Chrome 唯一标签页被关导致浏览器退出。
3. **跨平台登录自动化约束（基于真机实测）**
   - 微信视频号登录控件位于跨域 iframe `https://open.weixin.qq.com/connect/qrconnect*`，由 `content/weixin-login.js` 承担交互并通过 `weixinLoginFrameReady` 反向握手消除父页 `complete` 与 iframe 延迟加载竞态：
     - Mac 微信快捷登录按钮：`button.js_quick_login_btn`（`微信快捷登录`），昵称 `.js_quick_login_nickname`；
     - 切扫码按钮：`button.js_switchToNormal`（`使用其他头像、昵称或账号`），二维码图 `img.web_qrcode_img`，过期刷新 `button.js_refresh_qrcode`；
     - 同一 `jobId` 必须幂等防重，20 秒未确认自动切扫码兜底。
   - 抖音登录二维码位于主文档 `img[aria-label="二维码"]`（`512×512` PNG data URL，60 秒自动换新），登录完成后通过 `agentLoginCompleted` + `tabs.onUpdated` 双通道兼容 SPA 路由跳回发布页。
   - `waiting_login` 超时（5 分钟）严禁走自动重试循环，必须直接终止任务并上报清晰失败原因；登录完成或任务终态自动清理 `0600` 临时二维码文件。
4. **桌面端一键接入（`AIConfigManager.swift` / `ai_config.dart`）**
   - 支持 Claude Desktop、Claude Code、Codex（TOML 节头解析须剔除引号外 `#` 注释，严禁破坏带行尾注释的邻居节）、OpenCode；写盘前自动保存 `.vpe-initial.bak` 与 `.vpe-backup.bak` 并采用原子替换。
   - 新增 `local-server/` 运行脚本时，**必须同步登记到 `scripts/package-runtime.sh` 和 `win_app/pubspec.yaml`**，防止打包后的 DMG/EXE 缺模块启动崩溃。

## 本地开发

```bash
# 本地服务
cd local-server && npm install && node server.js

# 扩展调试
# chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选择 chrome-extension/

# 语法检查
node --check chrome-extension/background/background.js
node --check chrome-extension/content/douyin.js
node --check chrome-extension/content/weixin.js
node --check chrome-extension/popup/popup.js
node --check chrome-extension/shared/pure.js
node --check local-server/server.js

# 测试（node:test，零额外依赖）
npm test --prefix local-server
```

## 提交约定

- 提交消息：`vX.Y.Z: 简短描述`（版本发布提交），日常修复可用 `fix: 描述`
- 发布流程见 [RELEASING.md](RELEASING.md)
