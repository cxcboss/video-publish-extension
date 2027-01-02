importScripts('../shared/pure.js');

// ========== 常量与持久化键 ==========

const TIMEOUT_ALARM = 'vpe-publish-timeout';
const NEXT_ALARM = 'vpe-publish-next';
const AGENT_POLL_ALARM = 'vpe-agent-poll';
const PERSIST_KEY = '_vpe_publish_state';
const LAST_QUEUE_KEY = '_vpe_last_queue';
const SKIP_KEY = '_vpe_skip_names';
const ABORT_KEY = '_vpe_abort';
const EXT_VERSION = chrome.runtime?.getManifest?.()?.version || 'dev';
const BG_LOG = `[视频发布助手 v${EXT_VERSION}][BG]`;

let publishState = {
  isPublishing: false, videos: [], settings: {}, videoPath: '',
  currentIndex: 0, targetTabId: null, platform: null, commandSent: false,
  scheduledTime: null, expectedTimestamp: null, debuggerAttached: false,
  publishRecords: [], retryCounts: {}, timeoutTimer: null, nextVideoTimer: null,
  totalVideos: 0,
  // AI Agent 任务联动状态
  agentJobId: null,
  waitingLogin: false,
  // 重试重构：阶段机状态
  stage: 'idle',          // loading | uploading | filling | waiting_login | clicked | verifying | done | failed
  clickedPublish: false,  // 已点击发布按钮（安全边界：此阶段后绝不自动重试）
  verifyWaited: false,    // 验证阶段是否已延长过等待
  // 持久化恢复用
  timeoutDeadline: null,  // 超时定时器的绝对时间（chrome.alarms）
  nextVideoDeadline: null,
  publishStartTime: null,
};

// 阶段安全边界：clicked（含）之后已实际提交发布请求，禁止自动重试
const STAGE_CLICKED_OR_AFTER = ['submitting', 'clicked', 'verifying', 'done'];

let _doneLock = false;
let _finishCalled = false;
let _restoreDone = false;
let stopping = null;

// 每次开始都创建独立的状态对象，旧任务在异步返回后不得操作新队列。
function isCurrent(run, tabId) {
  return publishState === run && run.isPublishing && (tabId === undefined || run.targetTabId === tabId);
}
let debuggerTargets = new Map();

// ========== 状态持久化（MV3 Service Worker 防休眠丢失） ==========

async function persistState() {
  try {
    await chrome.storage.session.set({
      [PERSIST_KEY]: {
        isPublishing: publishState.isPublishing,
        batchId: publishState.batchId,
        videos: publishState.videos,
        videoPath: publishState.videoPath,
        currentIndex: publishState.currentIndex,
        targetTabId: publishState.targetTabId,
        closingTabId: publishState.closingTabId,
        platform: publishState.platform,
        commandSent: publishState.commandSent,
        scheduledTime: publishState.scheduledTime,
        taskScheduledTime: publishState.taskScheduledTime,
        originalScheduledTime: publishState._originalScheduledTime || null,
        expectedTimestamp: publishState.expectedTimestamp,
        debuggerAttached: publishState.debuggerAttached,
        publishRecords: publishState.publishRecords,
        retryCounts: publishState.retryCounts,
        totalVideos: publishState.totalVideos,
        stage: publishState.stage,
        agentJobId: publishState.agentJobId || null,
        waitingLogin: !!publishState.waitingLogin,
        clickedPublish: publishState.clickedPublish,
        submittingFrame: publishState.submittingFrame,
        verifyWaited: publishState.verifyWaited,
        settings: publishState.settings,
        publishStartTime: publishState.publishStartTime || null,
        timeoutDeadline: publishState.timeoutDeadline || null,
        nextVideoDeadline: publishState.nextVideoDeadline || null,
      }
    });
  } catch (_) {}
}

async function clearPersistedState() {
  try { await chrome.storage.session.remove(PERSIST_KEY); } catch (_) {}
}

// ========== 跳过管理 ==========

async function getSkipNames() {
  try {
    const data = await chrome.storage.local.get(SKIP_KEY);
    return new Set(data[SKIP_KEY] || []);
  } catch (_) { return new Set(); }
}

async function clearSkipNames() {
  try { await chrome.storage.local.set({ [SKIP_KEY]: [] }); } catch (_) {}
}

// ========== 中止标志 ==========

async function setAbortFlag() {
  try { await chrome.storage.local.set({ [ABORT_KEY]: Date.now() }); } catch (_) {}
}

async function clearAbortFlag() {
  try { await chrome.storage.local.set({ [ABORT_KEY]: 0 }); } catch (_) {}
}

// ========== 断点恢复：上次队列记录（popup 提供"恢复上次队列"入口） ==========

async function saveLastQueue(videoPath, videos) {
  try {
    await chrome.storage.local.set({
      [LAST_QUEUE_KEY]: {
        videoPath,
        videos: videos.map(v => ({ name: v.name, platform: v.platform })),
        statuses: {},
        startedAt: Date.now(),
        finished: false
      }
    });
  } catch (_) {}
}

// 同一批次的多次读改写按顺序落盘，避免快速跳过、停止、结束互相覆盖。
let queueWrite = Promise.resolve();
function updateLastQueueStatus(video, status, review = false) {
  const videoName = VPEPure.taskKey(video);
  queueWrite = queueWrite.then(async () => {
    const data = await chrome.storage.local.get(LAST_QUEUE_KEY);
    const q = data[LAST_QUEUE_KEY];
    if (!q) return;
    q.statuses[videoName] = status;
    if (review) q.needsReview = videoName;
    if (q.needsReview === videoName && !review) delete q.needsReview;
    await chrome.storage.local.set({ [LAST_QUEUE_KEY]: q });
  }).catch(() => {});
  return queueWrite;
}

async function markLastQueueFinished() {
  await queueWrite;
  try {
    const data = await chrome.storage.local.get(LAST_QUEUE_KEY);
    const q = data[LAST_QUEUE_KEY];
    if (!q) return;
    q.finished = true;
    await chrome.storage.local.set({ [LAST_QUEUE_KEY]: q });
  } catch (_) {}
}

// ========== 本地服务地址（端口可配置，默认 3000） ==========

async function serverBaseUrl() {
  try {
    const d = await chrome.storage.local.get('serverPort');
    const port = VPEPure.normalizeServerPort(d.serverPort, 3000);
    return `http://localhost:${port}`;
  } catch (_) { return 'http://localhost:3000'; }
}

// 凭据只在服务工作线程中读取，不进入发布记录、会话存储、页面 URL 或内容脚本。
async function desktopRequest(action, run) {
  try {
    if (!chrome.runtime.getPlatformInfo || (await chrome.runtime.getPlatformInfo()).os !== 'win') return null;
    const base = await serverBaseUrl();
    const file = await fetch(chrome.runtime.getURL('desktop-session.json'), { cache: 'no-store' });
    const { token } = await file.json();
    if (!token) return null;
    const response = await fetch(`${base}/api/desktop/session`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, token, batchId: run?.batchId, count: run?.videos.length })
    });
    return response.ok ? await response.json() : null;
  } catch (_) { return null; }
}

// ========== 调试器 ==========

async function attachDebugger(tabId) {
  const run = publishState;
  if (debuggerTargets.has(tabId)) return true;
  // 仅视频号定时发布需要 CDP 拦截 post_create 兜底改写 effectiveTime；抖音绝不挂载
  if (publishState.platform !== 'weixin') return false;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    if (!isCurrent(run, tabId)) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
      return false;
    }
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.enable', {
      patterns: [{ urlPattern: '*channels.weixin.qq.com*/post_create*', requestStage: 'Request' }]
    });
    if (!isCurrent(run, tabId)) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
      return false;
    }
    debuggerTargets.set(tabId, true);
    publishState.debuggerAttached = true;
    return true;
  } catch (e) {
    // SW 重启后标签页可能仍处于已 attach 状态，此时视为已附加
    if (isCurrent(run, tabId) && String(e?.message || '').includes('already attached')) {
      debuggerTargets.set(tabId, true);
      publishState.debuggerAttached = true;
      return true;
    }
    return false;
  }
}

async function detachDebugger(tabId) {
  if (!debuggerTargets.has(tabId)) return;
  try { await chrome.debugger.detach({ tabId }); debuggerTargets.delete(tabId); } catch (_) {}
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (method === 'Fetch.requestPaused') {
    if (!_restoreDone) await restoreReady;
    // #16: 仅视频号平台启用请求改写，防止抖音请求被注入残留的时间戳
    if (source.tabId === publishState.targetTabId && params.request.url.includes('post_create') && publishState.platform === 'weixin' && publishState.expectedTimestamp) {
      let modifiedBodyBase64 = null;
      if (params.request.postData) {
        try {
          const bodyObj = JSON.parse(params.request.postData);
          bodyObj.effectiveTime = Math.floor(publishState.expectedTimestamp / 1000);
          modifiedBodyBase64 = btoa(unescape(encodeURIComponent(JSON.stringify(bodyObj))));
        } catch (_) {}
      }
      try {
        const cp = { requestId: params.requestId };
        if (modifiedBodyBase64) cp.postData = modifiedBodyBase64;
        await chrome.debugger.sendCommand(source, 'Fetch.continueRequest', cp);
      } catch (_) {
        try { await chrome.debugger.sendCommand(source, 'Fetch.continueRequest', { requestId: params.requestId }); } catch (_) {}
      }
      return;
    }
    try { await chrome.debugger.sendCommand(source, 'Fetch.continueRequest', { requestId: params.requestId }); } catch (_) {}
  }
});

chrome.debugger.onDetach.addListener((s) => { if (s.tabId) debuggerTargets.delete(s.tabId); });
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// ========== 定时器（chrome.alarms：SW 被回收后仍可唤醒） ==========

function startPublishTimeout(overrideMs) {
  clearPublishTimeout();
  const timeoutMs = overrideMs || getTimeoutMs();
  publishState.timeoutDeadline = Date.now() + timeoutMs;
  try { chrome.alarms.create(TIMEOUT_ALARM, { when: publishState.timeoutDeadline }); } catch (_) {}
  console.log(`${BG_LOG} 启动阶段定时器: ${timeoutMs}ms (stage=${publishState.stage}, autoRetry=${publishState.settings.autoRetry})`);
  persistState();
}

function clearPublishTimeout() {
  try { chrome.alarms.clear(TIMEOUT_ALARM); } catch (_) {}
  publishState.timeoutDeadline = null;
  if (publishState.timeoutTimer) { clearTimeout(publishState.timeoutTimer); publishState.timeoutTimer = null; }
}

function scheduleNextVideo(ms) {
  try { chrome.alarms.clear(NEXT_ALARM); } catch (_) {}
  publishState.nextVideoDeadline = Date.now() + ms;
  try { chrome.alarms.create(NEXT_ALARM, { when: publishState.nextVideoDeadline }); } catch (_) {}
  persistState();
}

function clearNextVideoSchedule() {
  try { chrome.alarms.clear(NEXT_ALARM); } catch (_) {}
  publishState.nextVideoDeadline = null;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AGENT_POLL_ALARM) {
    restoreReady.then(() => pollAgentBridge()).catch(() => {});
    return;
  }
  restoreReady.then(() => {
    if (!publishState.isPublishing) return;
    if (alarm.name === TIMEOUT_ALARM) {
      if (!publishState.timeoutDeadline || alarm.scheduledTime < publishState.timeoutDeadline) return;
      publishState.timeoutDeadline = null;
      handlePublishTimeout().catch(e => console.error(`${BG_LOG} 超时处理异常:`, e));
    } else if (alarm.name === NEXT_ALARM) {
      if (!publishState.nextVideoDeadline || alarm.scheduledTime < publishState.nextVideoDeadline) return;
      publishState.nextVideoDeadline = null;
      if (publishState.isPublishing) publishNextVideo().catch(e => console.error(`${BG_LOG} 下一视频推进异常:`, e));
    }
  }).catch(() => {});
});

// ========== AI Agent 桥接（心跳、自动认领、状态同步与远程控制指令） ==========

let agentPollTimer = null;
let agentClaiming = false;

async function reportAgentUpdate(payload) {
  const jobId = payload?.jobId || publishState.agentJobId;
  if (!jobId) return;
  try {
    const base = await serverBaseUrl();
    await fetch(`${base}/api/agent/extension/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, jobId }),
      signal: AbortSignal.timeout(4000)
    });
  } catch (_) {}
}

async function reportAgentLoginPrompt(message) {
  const jobId = message?.jobId || publishState.agentJobId;
  if (!jobId) return;
  try {
    const base = await serverBaseUrl();
    await fetch(`${base}/api/agent/extension/login-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId,
        platform: message.platform || publishState.platform,
        mode: message.mode || 'qr_code',
        nickname: message.nickname || null,
        message: message.message || '',
        qrDataUrl: message.qrDataUrl || null
      }),
      signal: AbortSignal.timeout(6000)
    });
  } catch (_) {}
}

async function handleAgentCommands(commands) {
  if (!Array.isArray(commands) || !commands.length) return;
  for (const cmd of commands) {
    if (cmd.type === 'switch_to_qr') {
      if (publishState.isPublishing && publishState.targetTabId &&
          (!cmd.jobId || cmd.jobId === publishState.agentJobId)) {
        publishState.settings.preferQuickLogin = false;
        chrome.tabs.sendMessage(publishState.targetTabId, {
          action: 'switchToWeixinQr',
          jobId: publishState.agentJobId
        }).catch(() => {});
      }
    } else if (cmd.type === 'stop_job') {
      if (publishState.isPublishing && (!cmd.jobId || cmd.jobId === publishState.agentJobId)) {
        await stopPublishCompletely();
      }
    }
  }
}

async function pollAgentBridge({ claimIfReady = true } = {}) {
  if (!chrome.runtime?.id) return;
  await restoreReady;
  try {
    const base = await serverBaseUrl();
    const resp = await fetch(`${base}/api/agent/extension/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: EXT_VERSION,
        isPublishing: !!(publishState.isPublishing || publishState.finishing),
        currentJobId: publishState.agentJobId || null
      }),
      signal: AbortSignal.timeout(2500)
    });
    if (!resp.ok) return;
    const data = await resp.json().catch(() => ({}));
    if (data.commands?.length) await handleAgentCommands(data.commands);
    if (claimIfReady && data.hasPendingJob && !publishState.isPublishing && !publishState.finishing && !agentClaiming) {
      agentClaiming = true;
      try {
        const claimResp = await fetch(`${base}/api/agent/extension/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(3000)
        });
        if (!claimResp.ok) return;
        const { job } = await claimResp.json().catch(() => ({}));
        if (!job?.tasks?.length) return;
        console.log(BG_LOG, '已认领 AI Agent 发布任务:', job.id, '共', job.tasks.length, '条');
        await handleStartPublishFlow({
          videos: job.tasks,
          settings: job.settings || {},
          videoPath: job.tasks[0]?.videoDir || '',
          platform: job.tasks[0]?.platform || 'douyin',
          agentJobId: job.id
        });
      } catch (err) {
        console.error(BG_LOG, '启动 AI Agent 任务失败:', err);
        if (data.pendingJobId) {
          await reportAgentUpdate({ jobId: data.pendingJobId, status: 'failed', error: err.message, summary: '启动失败' });
        }
      } finally {
        agentClaiming = false;
      }
    }
  } catch (_) {}
}

function ensureAgentBridgePolling() {
  if (!chrome.runtime?.id) return;
  try { chrome.alarms.create(AGENT_POLL_ALARM, { periodInMinutes: 0.5 }); } catch (_) {}
  if (!agentPollTimer) {
    // SW 活跃期间每 2 秒心跳一次，既保持秒级接单响应，又能即时接收切换扫码/停止指令
    agentPollTimer = setInterval(() => { pollAgentBridge().catch(() => {}); }, 2000);
  }
  pollAgentBridge().catch(() => {});
}

chrome.runtime?.onStartup?.addListener?.(() => ensureAgentBridgePolling());
chrome.runtime?.onInstalled?.addListener?.(() => ensureAgentBridgePolling());

// ========== 消息处理 ==========

function handleRuntimeMessage(message, sender, sendResponse) {
  // 旧页面的阶段和结果可能在用户停止并重新开始后才送达。
  if (sender.tab && sender.tab.id !== publishState.targetTabId &&
      ['publishStage', 'douyinPublishDone', 'weixinPublishDone', 'setExpectedTimestamp', 'agentLoginPrompt', 'agentLoginCompleted'].includes(message.action)) {
    sendResponse({ ignored: true });
    return;
  }
  if (sender.tab && publishState.submittingFrame != null && sender.frameId !== publishState.submittingFrame &&
      ['publishStage', 'douyinPublishDone', 'weixinPublishDone', 'setExpectedTimestamp'].includes(message.action)) {
    sendResponse({ ignored: true });
    return;
  }
  switch (message.action) {
    case 'agentWake': {
      // 由 /agent-wake 极简页面触发：
      // 1) 严格校验顶级框架且端口匹配当前配置的 serverPort，绝不误关其他端口页面
      // 2) 先认领待办任务创建新发布页，再检查同窗口至少剩 2 个标签页时才关闭唤醒页，防止冷启动 Chrome 进程退出
      const wakeTabId = sender.tab?.id;
      const wakeWindowId = sender.tab?.windowId;
      const wakeUrl = sender.tab?.url || '';
      const isTopFrame = sender.frameId === 0 || sender.frameId === undefined;
      (async () => {
        ensureAgentBridgePolling();
        await pollAgentBridge();
        if (wakeTabId && isTopFrame) {
          const base = await serverBaseUrl();
          const expectedPort = new URL(base).port || '3000';
          const exactRe = new RegExp(`^http:\\/\\/(localhost|127\\.0\\.0\\.1):${expectedPort}\\/agent-wake\\/?$`);
          if (exactRe.test(wakeUrl)) {
            const tabs = wakeWindowId !== undefined && chrome.tabs.query
              ? await chrome.tabs.query({ windowId: wakeWindowId }).catch(() => [])
              : [];
            if (!chrome.tabs.query || tabs.length > 1) {
              await chrome.tabs.remove(wakeTabId).catch(() => {});
            }
          }
        }
      })().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    case 'weixinLoginFrameReady': {
      const tabId = sender.tab?.id;
      const shouldHandle = Boolean(
        tabId && isCurrent(publishState, tabId) &&
        publishState.platform === 'weixin' &&
        (publishState.waitingLogin || (sender.tab?.url || '').includes('channels.weixin.qq.com/login'))
      );
      if (shouldHandle && !publishState.waitingLogin) {
        publishState.waitingLogin = true;
        publishState.stage = 'waiting_login';
        startPublishTimeout(300000);
      }
      sendResponse({
        shouldHandle,
        preferQuickLogin: publishState.settings?.preferQuickLogin !== false,
        jobId: publishState.agentJobId || null
      });
      break;
    }
    case 'agentLoginCompleted': {
      const tabId = sender.tab?.id;
      if (tabId && isCurrent(publishState, tabId) && publishState.waitingLogin) {
        publishState.waitingLogin = false;
        publishState.commandSent = false;
        publishState.stage = 'loading';
        startPublishTimeout();
        reportAgentUpdate({
          status: 'running',
          currentIndex: publishState.currentIndex,
          summary: `${publishState.platform === 'douyin' ? '抖音' : '微信视频号'}登录成功，正在自动继续发布...`,
          clearLogin: true
        }).catch(() => {});
        const publishUrl = publishState.platform === 'douyin'
          ? 'https://creator.douyin.com/creator-micro/content/publish'
          : 'https://channels.weixin.qq.com/platform/post/create';
        chrome.tabs.update(tabId, { url: publishUrl }).catch(() => {});
      }
      sendResponse({ ok: true });
      break;
    }
    case 'agentLoginPrompt': {
      if (publishState.isPublishing) {
        publishState.waitingLogin = true;
        publishState.stage = 'waiting_login';
        // 进入登录等待态，将超时放宽至 5 分钟，避免用户扫码期间误判超时关闭登录页
        startPublishTimeout(300000);
        sendProgress(message.message || '等待账号登录确认...', 'publishing', publishState.currentIndex, publishState.videos.length);
        reportAgentLoginPrompt(message).finally(() => sendResponse({ success: true }));
        return true;
      }
      sendResponse({ success: true });
      break;
    }
    case 'beginSubmit': {
      // 同一发布页可能有多个 iframe。最终点击之前在内存中同步占用本次提交并立即回复，
      // 异步落盘 last_queue 不再阻塞 sendResponse，防止存储波动或异步通道异常卡死点击发表。
      const run = publishState;
      const tabId = sender.tab?.id;
      if (!tabId || !isCurrent(run, tabId) || _doneLock || message.videoIndex !== run.currentIndex ||
          run.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(run.stage)) {
        sendResponse(false);
        return false;
      }
      run.submittingFrame = sender.frameId;
      run.stage = 'submitting';
      startPublishTimeout();
      updateLastQueueStatus(run.videos[run.currentIndex], 'submitted');
      sendResponse(true);
      return false;
    }
    case 'waitForStep':
      // 隐藏页面的短定时器可能被合并。仅为本次任务的页面等待，不改变平台的计时器。
      if (!isCurrent(publishState, sender.tab?.id) || !sender.tab ||
          !Number.isFinite(message.ms) || message.ms < 0 || message.ms > 5000) {
        sendResponse(false);
        return false;
      }
      sleep(message.ms).then(() => sendResponse(isCurrent(publishState, sender.tab.id)));
      return true;
    case 'shutdownAvailable':
      desktopRequest('check').then(result => sendResponse(!!result?.ready));
      return true;
    case 'startPublishFlow':
      handleStartPublishFlow(message)
        .then(() => sendResponse({ success: true }))
        .catch(e => sendResponse({ success: false, error: e.message }));
      return true;
    case 'getPublishState':
      sendResponse({ ...publishState, isPublishing: !!(publishState.isPublishing || (publishState.finishing && !publishState.stopped)) });
      break;
    case 'stopPublish':
      if (!stopping) stopping = stopPublishCompletely().finally(() => { stopping = null; });
      stopping.then(sendResponse).catch(() => sendResponse({ success: false }));
      return true;
    case 'ping': sendResponse({ ready: true, state: publishState }); break;
    case 'getScheduledTime': {
      // 优先使用队列初始化时按平台严格递增预排好的确定性时间，保证不倒挂且单条重试不漂移
      const curVideo = publishState.videos[publishState.currentIndex];
      const preset = curVideo?.scheduledTime;
      const matchesCurrent = sender.tab && isCurrent(publishState, sender.tab.id) &&
        typeof preset === 'string' && preset.length > 0 &&
        (message.videoIndex === undefined ||
         message.videoIndex === (curVideo.platformIndex ?? publishState.currentIndex) ||
         message.videoIndex === publishState.currentIndex);
      const scheduledTime = matchesCurrent
        ? preset
        : calculateScheduledTime(message.videoIndex, message.firstVideoScheduled);
      if (sender.tab && isCurrent(publishState, sender.tab.id)) publishState.taskScheduledTime = scheduledTime;
      sendResponse({ scheduledTime });
      break;
    }
    case 'setExpectedTimestamp':
      publishState.expectedTimestamp = message.timestamp || null;
      if (message.scheduledTime && sender.tab && isCurrent(publishState, sender.tab.id)) {
        publishState.taskScheduledTime = message.scheduledTime;
      }
      persistState();
      sendResponse({ success: true });
      break;
    case 'douyinPublishDone':
      handlePublishCompleted(message).catch(() => {});
      sendResponse({ success: true });
      break;
    case 'weixinPublishDone':
      handlePublishCompleted(message).catch(() => {});
      sendResponse({ success: true });
      break;
    case 'publishStage':
      handleStageUpdate(message);
      sendResponse({ success: true });
      break;
    case 'getStage':
      sendResponse({ stage: publishState.stage, currentIndex: publishState.currentIndex });
      break;
    case 'progressUpdate':
      // 进度广播仅供侧边栏 popup 消费，后台不响应且必须立刻返回 false 释放消息通道
      return false;
  }
  // 所有需要异步 sendResponse 的分支均已各自显式 return true；此处返回 false 杜绝僵尸通道泄漏
  return false;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'progressUpdate') return false;
  // MV3 Service Worker 休眠被消息（如大视频上传 >30s 后的 beginSubmit / weixinPublishDone）唤醒时，
  // 必须先等待从 chrome.storage.session 恢复 publishState，防止误判 isPublishing=false 拒绝提交或吞掉完成信号！
  if (!_restoreDone) {
    restoreReady.then(() => {
      try {
        handleRuntimeMessage(message, sender, sendResponse);
      } catch (e) {
        console.error(BG_LOG, '恢复后消息处理异常:', e);
        try { sendResponse({ success: false, error: e?.message || '内部错误' }); } catch (_) {}
      }
    });
    return true;
  }
  return handleRuntimeMessage(message, sender, sendResponse);
});

// ========== 阶段机（重试重构核心） ==========

// 内容脚本上报阶段：推进阶段 = 流程存活，重置超时定时器
async function handleStageUpdate(message) {
  if (!publishState.isPublishing) return;
  if (message.videoIndex !== undefined && message.videoIndex !== publishState.currentIndex) return;
  const stage = message.stage;
  if (!stage || _doneLock) return;
  if ((publishState.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(publishState.stage)) &&
      !STAGE_CLICKED_OR_AFTER.includes(stage)) return;
  publishState.stage = stage;
  console.log(BG_LOG, '阶段:', stage, '视频', publishState.currentIndex);
  if (publishState.agentJobId) {
    reportAgentUpdate({
      status: stage === 'waiting_login' ? 'waiting_login' : 'running',
      currentIndex: publishState.currentIndex,
      taskUpdate: { index: publishState.currentIndex, status: 'publishing', stage }
    }).catch(() => {});
  }

  if (stage === 'uploading' && message.videoSize) {
    // 上传阶段超时按视频大小自适应：每 10MB 额外 5s，上限 30 分钟
    const extra = Math.min(Math.ceil(message.videoSize / (10 * 1024 * 1024)) * 5000, 30 * 60 * 1000);
    if (extra > 0) startPublishTimeout(getTimeoutMs() + extra);
    else startPublishTimeout();
    return;
  }

  if (stage === 'clicked' || stage === 'verifying') {
    // 已点击发布按钮：进入安全区。绝不自动重试，转为验证等待兜底
    publishState.clickedPublish = true;
    publishState.verifyWaited = false;
    startPublishTimeout();
    return;
  }

  // 其他阶段：流程存活，重置超时定时器
  if (stage !== 'done' && stage !== 'failed') startPublishTimeout();
  else persistState();
}

// ========== 发布控制 ==========

async function stopPublishCompletely() {
  if (!publishState.isPublishing && !publishState.finishing) await restoreReady;
  const run = publishState;
  if (!run.isPublishing && !run.finishing) return { success: true };
  const tabId = run.targetTabId;
  const video = run.videos[run.currentIndex];
  // 先同步关闭所有推进通道。等待下一条时没有正在上传的视频。
  const inProgress = run.isPublishing && video && (tabId || run.attempting);
  let submitted = run.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(run.stage);
  run.isPublishing = false;
  run.stopped = true;
  _doneLock = false;
  clearPublishTimeout();
  clearNextVideoSchedule();
  cancelWaits();
  if (run.nextVideoTimer) clearTimeout(run.nextVideoTimer);
  const cleanup = [clearSkipNames(), clearPersistedState(), setAbortFlag()];
  // 若统计页恰好正在打开，同步撤销该批次还未使用的票据和已启动的倒计时。
  if (run.finishing && run.settings.autoShutdown) cleanup.push(desktopRequest('stop', run));
  if (run.closingTabId) cleanup.push(chrome.tabs.remove(run.closingTabId).catch(() => {}));
  run.closingTabId = null;
  if (tabId) {
    // 中止信号、注销调试器、关闭发布页并行发出，不能等页面回应后再关闭。
    cleanup.push(chrome.tabs.sendMessage(tabId, { action: 'abortPublish', force: true })
      .then(r => { if (r?.clicked) submitted = true; }).catch(() => {}));
    cleanup.push(detachDebugger(tabId), chrome.tabs.remove(tabId).catch(() => {}));
  }
  run.targetTabId = null;
  run.debuggerAttached = run.commandSent = false;
  run.stage = 'idle';
  run.waitingLogin = false;
  run.clickedPublish = run.verifyWaited = false;
  if (run.agentJobId) {
    cleanup.push(reportAgentUpdate({
      jobId: run.agentJobId,
      status: 'stopped',
      currentIndex: run.currentIndex,
      summary: '发布任务已停止',
      clearLogin: true,
      taskUpdate: inProgress ? { index: run.currentIndex, status: 'unpublished', stage: 'stopped' } : undefined
    }));
  }
  await Promise.all(cleanup);
  if (inProgress) {
    run.publishRecords.push({
      videoName: video.name, videoPath: run.videoPath || '', platform: run.platform,
      publishTime: new Date().toISOString(), status: 'unpublished',
      error: '',
      scheduled: false
    });
    await updateLastQueueStatus(video, 'unpublished', submitted);
  }
  // 正常完成才会批量写入历史。停止时仅保存已产生的记录，不打开历史页。
  await queueWrite;
  if (!run.finishing) for (const record of run.publishRecords) await savePublishRecord(record, run.batchId);
  const excludedKeys = run.publishRecords
    .filter(r => r.status === 'success' || r.status === 'unknown' || r.submitted)
    .map(r => VPEPure.taskKey({ name: r.videoName, platform: r.platform || run.platform }));
  if (inProgress && submitted) excludedKeys.push(VPEPure.taskKey({ ...video, platform: run.platform }));
  return { success: true, submitted, excludedKeys, unpublished: inProgress ? video.name : null,
    completed: run.publishRecords.filter(r => r.status === 'success').map(r => r.videoName) };
}

async function handleStartPublishFlow(message) {
  await restoreReady;
  if (stopping) await stopping;
  if (publishState.isPublishing || publishState.finishing) throw new Error('已有发布任务正在运行');
  if (!message.videos?.length) throw new Error('没有待发视频');
  for (const video of message.videos) {
    const platform = video.platform || message.platform;
    if (!['douyin', 'weixin'].includes(platform)) throw new Error('请选择平台');
    VPEPure.customActivityName(message.settings, platform);
  }
  let t = null;
  if (message.settings.scheduledPublish && message.settings.scheduleTime) {
    t = message.settings.scheduleTime.replace('T', ' ');
  }
  const hasPresetSchedule = message.videos.some(v => Object.prototype.hasOwnProperty.call(v, 'scheduledTime'));
  const normalizedVideos = hasPresetSchedule
    ? message.videos.map(v => ({ ...v, platform: v.platform || message.platform }))
    : VPEPure.assignScheduledTimes(
        message.videos.map(v => ({ ...v, platform: v.platform || message.platform })),
        message.settings
      );
  publishState = {
    isPublishing: true, videos: normalizedVideos, settings: message.settings,
    batchId: crypto.randomUUID(),
    agentJobId: message.agentJobId || null,
    waitingLogin: false,
    videoPath: message.videoPath, currentIndex: 0, targetTabId: null,
    platform: normalizedVideos[0].platform || message.platform, commandSent: false, scheduledTime: t,
    _originalScheduledTime: t,  // 保存原始定时时间，不被覆盖
    expectedTimestamp: null, debuggerAttached: false, publishRecords: [],
    retryCounts: {}, timeoutTimer: null, nextVideoTimer: null,
    totalVideos: normalizedVideos.length,
    // 重试重构：阶段机初始状态
    stage: 'idle', clickedPublish: false, verifyWaited: false,
    timeoutDeadline: null, nextVideoDeadline: null, publishStartTime: Date.now(),
  };
  _doneLock = false;
  _finishCalled = false;
  const run = publishState;
  // 启动新批次同时撤销同一应用可能仍在倒数的上一批次。
  const desktop = await desktopRequest('begin', run);
  if (!isCurrent(run)) return;
  if (run.settings.autoShutdown && !desktop?.ready) {
    run.isPublishing = false;
    throw new Error('关机功能不可用，请重新启动 Windows 应用或关闭关机开关');
  }
  await queueWrite;
  if (!isCurrent(run)) return;
  await Promise.all([clearSkipNames(), clearAbortFlag(), saveLastQueue(message.videoPath, message.videos)]);
  if (!isCurrent(run)) return;
  await persistState();
  if (!isCurrent(run)) return;
  console.log(BG_LOG, '开始发布，共', normalizedVideos.length, '个');
  try {
    await publishNextVideo();
  } catch (e) {
    if (!isCurrent(run)) return;
    // #20: 流程启动/推进异常时清理状态，避免 isPublishing 永久卡死
    console.error(BG_LOG, '发布流程异常终止:', e);
    publishState.isPublishing = false;
    _doneLock = false;
    _finishCalled = false;
    clearPublishTimeout();
    clearNextVideoSchedule();
    if (publishState.nextVideoTimer) { clearTimeout(publishState.nextVideoTimer); publishState.nextVideoTimer = null; }
    if (publishState.targetTabId) {
      detachDebugger(publishState.targetTabId);
      chrome.tabs.remove(publishState.targetTabId).catch(() => {});
      publishState.targetTabId = null;
    }
    publishState.debuggerAttached = false;
    publishState.commandSent = false;
    clearSkipNames();
    clearAbortFlag();
    clearPersistedState();
    if (run.agentJobId) {
      reportAgentUpdate({
        jobId: run.agentJobId,
        status: 'failed',
        error: e.message || '发布流程异常终止',
        summary: '发布流程异常终止',
        clearLogin: true
      }).catch(() => {});
    }
    sendProgress('发布流程异常终止: ' + e.message, 'error', publishState.currentIndex, publishState.videos.length, true);
  }
}

// ★ 核心：不修改数组，只跳过被标记的视频
async function publishNextVideo() {
  if (!publishState.isPublishing) return;

  const run = publishState;
  const skipNames = await getSkipNames();
  if (!isCurrent(run)) return;

  // 跳过所有被标记的视频（不修改数组，不调整 currentIndex 以外的状态）
  while (publishState.currentIndex < publishState.videos.length &&
         skipNames.has(VPEPure.taskKey(publishState.videos[publishState.currentIndex]))) {
    const skipped = publishState.videos[publishState.currentIndex];
    console.log(BG_LOG, '跳过:', skipped.name, 'index:', publishState.currentIndex);
    updateLastQueueStatus(skipped, 'skipped');
    // 通知 popup 该视频被跳过
    sendProgress(`跳过: ${skipped.name}`, 'skipped', publishState.currentIndex, publishState.videos.length);
    publishState.currentIndex++;
  }

  if (publishState.currentIndex >= publishState.videos.length) {
    await finishAllPublish();
    return;
  }

  _doneLock = false;
  publishState.publishStartTime = Date.now();
  await clearAbortFlag();
  if (!isCurrent(run)) return;
  const video = run.videos[run.currentIndex];
  run.platform = video.platform || run.platform;
  run.stage = 'idle';
  run.waitingLogin = false;
  run.submittingFrame = null;
  run.clickedPublish = run.verifyWaited = false;
  run.expectedTimestamp = null;
  run.taskScheduledTime = null;
  console.log(BG_LOG, '发布:', publishState.currentIndex, video.name);
  if (run.agentJobId) {
    reportAgentUpdate({
      status: 'running',
      currentIndex: run.currentIndex,
      summary: `正在处理第 ${run.currentIndex + 1}/${run.videos.length} 条: ${video.name}`,
      clearLogin: true,
      taskUpdate: { index: run.currentIndex, status: 'publishing', stage: 'loading', scheduledTime: video.scheduledTime || null }
    }).catch(() => {});
  }
  sendProgress(`发布中: ${video.name}`, 'publishing', publishState.currentIndex, publishState.videos.length);

  clearPublishTimeout();

  const url = publishState.platform === 'douyin'
    ? 'https://creator.douyin.com/creator-micro/content/publish'
    : 'https://channels.weixin.qq.com/platform/post/create';

  publishState.commandSent = false;
  publishState.debuggerAttached = false;

  if (publishState.targetTabId) {
    detachDebugger(publishState.targetTabId);
    chrome.tabs.remove(publishState.targetTabId).catch(() => {});
    publishState.targetTabId = null;
  }

  run.attempting = true;
  let tab;
  try {
    tab = await chrome.tabs.create({ url });
  } catch (error) {
    run.attempting = false;
    if (isCurrent(run)) await handlePublishCompleted({ status: 'failed', error: error.message });
    return;
  }
  if (!isCurrent(run)) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    return;
  }
  run.attempting = false;
  publishState.targetTabId = tab.id;
  // 只保护插件新建的发布页，不切换用户窗口，也不改变全局节能选项。
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});

  const needDbg = needsDebugger(publishState);
  if (needDbg) await attachDebugger(tab.id);
  if (isCurrent(run, tab.id)) startPublishTimeout();
}

function needsDebugger(run) {
  // 仅视频号且当前视频确需定时发布（支持单条定时、整批定时或多视频自动顺延）时才附加调试器
  if (run.platform !== 'weixin') return false;
  const video = run.videos[run.currentIndex];
  const count = video?.platformTotal ?? run.videos.length;
  const pos = video?.platformIndex ?? run.currentIndex;
  return Boolean(
    (typeof video?.scheduledTime === 'string' && video.scheduledTime.length > 0) ||
    run.settings.scheduledPublish ||
    (count > 1 && pos >= 1 && video?.scheduledTime !== null)
  );
}

// ========== 超时重试（重试重构：按阶段分流） ==========

function getTimeoutMs() { return (parseInt(publishState.settings?.timeoutSeconds) || 120) * 1000; }

async function handlePublishTimeout() {
  if (!publishState.isPublishing || !publishState.targetTabId) return;

  const run = publishState;
  // ★ 立即锁定，防止 done 处理器并发执行导致重复发布
  if (_doneLock) return;
  _doneLock = true;

  const idx = publishState.currentIndex;
  const stage = run.stage;
  // 登录等待超时：直接中止本批未登录任务，绝不触发自动重试反复开新标签页弹登录
  if (stage === 'waiting_login' || run.waitingLogin) {
    const loginErr = '等待账号登录超时（5 分钟未完成登录），请登录后重新发起';
    const currentVideo = run.videos[idx];
    run.waitingLogin = false;
    run.isPublishing = false;
    clearPublishTimeout();
    clearNextVideoSchedule();
    if (run.targetTabId) {
      detachDebugger(run.targetTabId);
      chrome.tabs.sendMessage(run.targetTabId, { action: 'abortPublish', force: true }).catch(() => {});
      run.targetTabId = null;
    }
    if (currentVideo) {
      run.publishRecords.push({
        videoName: currentVideo.name,
        videoPath: currentVideo.videoDir || run.videoPath || '',
        platform: run.platform,
        publishTime: new Date().toISOString(),
        status: 'failed',
        submitted: false,
        error: loginErr,
        scheduled: false
      });
      await updateLastQueueStatus(currentVideo, 'failed');
    }
    if (run.agentJobId) {
      await reportAgentUpdate({
        jobId: run.agentJobId,
        status: 'failed',
        currentIndex: idx,
        summary: loginErr,
        error: loginErr,
        clearLogin: true,
        taskUpdate: { index: idx, status: 'failed', stage: 'waiting_login', error: loginErr }
      });
    }
    await clearPersistedState();
    sendProgress(loginErr, 'error', idx, run.videos.length, true);
    _doneLock = false;
    return;
  }
  if (run.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(stage)) {
    _doneLock = false;
    // 提交后再给一次验证时间。仍无明确结果时记为未知，绝不再次提交。
    if (!run.verifyWaited) {
      run.verifyWaited = true;
      sendProgress('等待发布确认...', 'publishing', idx, run.videos.length);
      startPublishTimeout();
      return;
    }
    await handlePublishCompleted({ videoIndex: idx, status: 'unknown', clicked: true,
      error: '已提交，未检测到发布结果' });
    return;
  }

  const tabId = run.targetTabId;
  for (const action of ['ping', 'abortPublish']) {
    let response;
    try { response = await chrome.tabs.sendMessage(tabId, { action }); } catch (_) {}
    if (!isCurrent(run, tabId)) return;
    if (response?.clicked || run.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(run.stage)) {
      run.stage = 'clicked';
      run.clickedPublish = true;
      _doneLock = false;
      startPublishTimeout();
      return;
    }
  }
  await setAbortFlag();
  if (!isCurrent(run, tabId)) return;
  _doneLock = false;
  await handlePublishCompleted({ videoIndex: idx, status: 'failed', timedOut: true,
    error: `阶段停滞(${stage})超时，已重试 ${run.retryCounts[idx] || 0} 次` });
}

// ========== 完成 ==========

async function finishAllPublish() {
  if (_finishCalled) return;
  _finishCalled = true;
  console.log(BG_LOG, '全部完成');
  publishState.isPublishing = false;
  clearSkipNames();
  clearAbortFlag();
  clearPublishTimeout();
  clearNextVideoSchedule();
  const run = publishState;
  const tabId = run.targetTabId;
  run.finishing = true;
  await Promise.all([markLastQueueFinished(), clearPersistedState()]);
  if (tabId && !run.stopped) {
    detachDebugger(tabId);
    await sleep(3000);
    if (!run.stopped) chrome.tabs.remove(tabId).catch(() => {});
    run.targetTabId = null;
  }
  let saved = true;
  for (const record of run.publishRecords) {
    if (!await savePublishRecord(record, run.batchId)) saved = false;
  }
  const base = await serverBaseUrl();
  const allSuccess = run.videos.length > 0 && run.publishRecords.length === run.videos.length &&
    run.publishRecords.every(record => record.status === 'success' || record.status === 'draft_ready');
  let ticket;
  if (run.settings.autoShutdown === true && !run.stopped && saved && allSuccess) {
    ticket = (await desktopRequest('prepare', run))?.ticket;
  }
  if (run.stopped || publishState !== run) { run.finishing = false; return; }
  const draftCount = run.publishRecords.filter(r => r.status === 'draft_ready').length;
  let summary = allSuccess
    ? (draftCount > 0 ? `全部处理完成（${draftCount} 条已填好待人工确认发表）` : '全部完成')
    : '已结束，部分任务未成功';
  if (run.settings.autoShutdown && !ticket) summary += '，未启动关机';
  if (!saved) summary += '，部分记录未保存';
  if (run.agentJobId) {
    const anySucceeded = run.publishRecords.some(r => r.status === 'success' || r.status === 'draft_ready');
    const firstError = run.publishRecords.find(r => r.error)?.error || '';
    await reportAgentUpdate({
      jobId: run.agentJobId,
      status: anySucceeded ? 'completed' : 'failed',
      currentIndex: run.videos.length,
      summary,
      error: anySucceeded ? '' : (firstError || '全部任务均未成功'),
      clearLogin: true
    });
  }
  if (!run.agentJobId) {
    const query = run.batchId ? '?batch=' + encodeURIComponent(run.batchId) : '';
    const hash = ticket ? '#shutdown=' + encodeURIComponent(ticket) : '';
    try { await chrome.tabs.create({ url: base + '/' + query + hash }); }
    catch (_) { summary += '，未打开统计页'; }
  }
  run.finishing = false;
  if (publishState === run && !run.stopped) sendProgress(summary, 'done', 1, 1, true);
}

// ========== 标签页监听 ==========

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!_restoreDone) await restoreReady;
  if (!publishState.isPublishing || publishState.targetTabId !== tabId) return;
  const needDbg = needsDebugger(publishState);
  if (needDbg && !publishState.debuggerAttached && (changeInfo.status === 'loading' || changeInfo.status === 'complete')) {
    await attachDebugger(tabId);
  }
  if (!publishState.isPublishing || publishState.targetTabId !== tabId) return;
  const url = changeInfo.url || tab?.url || '';
  // 同时响应 SPA 路由变化（不触发整页 complete 的前端跳转）
  if (changeInfo.url && publishState.waitingLogin) {
    if (publishState.platform === 'weixin' && url.includes('channels.weixin.qq.com/platform') && !url.includes('oauth-callback')) {
      publishState.waitingLogin = false;
      publishState.commandSent = false;
      publishState.stage = 'loading';
      startPublishTimeout();
      await reportAgentUpdate({
        status: 'running',
        currentIndex: publishState.currentIndex,
        summary: '微信视频号登录成功，正在自动继续发布...',
        clearLogin: true
      });
      if (!url.includes('/platform/post/create')) {
        chrome.tabs.update(tabId, { url: 'https://channels.weixin.qq.com/platform/post/create' }).catch(() => {});
        return;
      }
    } else if (publishState.platform === 'douyin' && url.includes('creator.douyin.com/creator-micro/')) {
      publishState.waitingLogin = false;
      publishState.commandSent = false;
      publishState.stage = 'loading';
      startPublishTimeout();
      await reportAgentUpdate({
        status: 'running',
        currentIndex: publishState.currentIndex,
        summary: '抖音登录成功，正在自动继续发布...',
        clearLogin: true
      });
      if (!url.includes('/creator-micro/content/publish')) {
        chrome.tabs.update(tabId, { url: 'https://creator.douyin.com/creator-micro/content/publish' }).catch(() => {});
        return;
      }
    }
  }
  // 抖音打开 /publish 后前端 JS 跳转至登录首页时，复位 commandSent 以便对登录页下发二维码检测命令
  if (changeInfo.url && publishState.platform === 'douyin' && !publishState.clickedPublish && !publishState.waitingLogin &&
      url.includes('creator.douyin.com') && !url.includes('/creator-micro/content/publish')) {
    publishState.commandSent = false;
  }
  if (changeInfo.status === 'complete') {
    if (publishState.platform === 'weixin') {
      if (url.includes('/platform/post/list') &&
          (publishState.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(publishState.stage))) {
        await handleVideoPublishDone();
        return;
      }
      // 检测到视频号跳转到登录页：幂等进入登录等待，并通过带回执有限重试 + iframe 反向就绪握手双保险唤醒
      if (url.includes('channels.weixin.qq.com/login')) {
        if (publishState.waitingLogin) return;
        publishState.waitingLogin = true;
        publishState.commandSent = false;
        publishState.stage = 'waiting_login';
        startPublishTimeout(300000);
        const runRef = publishState;
        await reportAgentUpdate({
          status: 'waiting_login',
          currentIndex: runRef.currentIndex,
          summary: '检测到微信视频号未登录，正在检查微信快捷登录或二维码...'
        });
        (async () => {
          for (let attempt = 0; attempt < 5; attempt++) {
            await sleep(800);
            if (!isCurrent(runRef, tabId) || !runRef.waitingLogin) return;
            try {
              const resp = await chrome.tabs.sendMessage(tabId, {
                action: 'startWeixinLogin',
                preferQuickLogin: runRef.settings?.preferQuickLogin !== false,
                jobId: runRef.agentJobId || null
              });
              if (resp?.ok) return;
            } catch (_) {}
          }
        })();
        return;
      }
      // 登录完成自动回到平台首页时，重定向回发表页继续执行
      if (publishState.waitingLogin && url.includes('channels.weixin.qq.com/platform') && !url.includes('oauth-callback')) {
        publishState.waitingLogin = false;
        publishState.commandSent = false;
        publishState.stage = 'loading';
        startPublishTimeout();
        await reportAgentUpdate({
          status: 'running',
          currentIndex: publishState.currentIndex,
          summary: '微信视频号登录成功，正在自动继续发布...',
          clearLogin: true
        });
        if (!url.includes('/platform/post/create')) {
          chrome.tabs.update(tabId, { url: 'https://channels.weixin.qq.com/platform/post/create' }).catch(() => {});
          return;
        }
      }
      if (url.includes('/platform/post/create') && !publishState.commandSent) await sendPublishCommand(tabId);
    } else {
      if (publishState.waitingLogin && url.includes('creator.douyin.com/creator-micro/')) {
        publishState.waitingLogin = false;
        publishState.commandSent = false;
        publishState.stage = 'loading';
        startPublishTimeout();
        await reportAgentUpdate({
          status: 'running',
          currentIndex: publishState.currentIndex,
          summary: '抖音登录成功，正在自动继续发布...',
          clearLogin: true
        });
        if (!url.includes('/creator-micro/content/publish')) {
          chrome.tabs.update(tabId, { url: 'https://creator.douyin.com/creator-micro/content/publish' }).catch(() => {});
          return;
        }
      }
      if (!publishState.waitingLogin) await sendPublishCommand(tabId);
    }
  }
});

// ★ 统一完成判定器（抖音/视频号/阶段上报共用）
// 校验完成信号属于当前视频（防止残留/延迟消息误判完成）
async function handlePublishCompleted(message) {
  if (!publishState.isPublishing || _doneLock) return;
  if (message.videoIndex !== undefined && message.videoIndex !== publishState.currentIndex) {
    console.log(BG_LOG, '忽略过期发布完成信号:', message.videoIndex, '当前:', publishState.currentIndex);
    return;
  }
  _doneLock = true;
  clearPublishTimeout();
  const idx = publishState.currentIndex;
  const run = publishState;
  const status = message.status || (message.success === false ? 'failed' : 'success');
  const videoName = run.videos[idx]?.name || message.videoName || '未知视频';

  // 两种重试独立开关，同一平台同一条视频共用次数，避免交替失败时无限重试。
  const submitted = !!message.clicked || run.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(run.stage);
  const retryEnabled = message.timedOut ? run.settings.autoRetry : (run.settings.retryFailure ?? run.settings.autoRetry);
  const retries = run.retryCounts[idx] || 0;
  const max = Math.min(10, Math.max(1, parseInt(run.settings.maxRetries, 10) || 1));
  if (status === 'failed' && !submitted && retryEnabled && retries < max) {
    run.retryCounts[idx] = retries + 1;
    const old = run.targetTabId;
    run.targetTabId = null;
    run.commandSent = run.debuggerAttached = false;
    run.stage = 'idle';
    run.expectedTimestamp = null;
    if (old) {
      detachDebugger(old);
      chrome.tabs.remove(old).catch(() => {});
    }
    const reason = message.timedOut ? '超时' : '发布失败';
    sendProgress(`${reason}，自动重试 (${retries + 1}/${max})`, 'publishing', idx, run.videos.length);
    // 休眠恢复时，空标签页与已保存的重试计数会继续同一次重试。
    await persistState();
    if (!isCurrent(run)) return;
    await sleep(1500);
    if (isCurrent(run)) await publishNextVideo();
    return;
  }

  const detail = (status === 'success' || status === 'draft_ready') ? 'done' : 'error';
  const statusText = status === 'success'
    ? '完成'
    : (status === 'draft_ready' ? '已填好待确认' : (status === 'unknown' ? '结果未知' : '失败'));
  sendProgress(`${statusText}: ${videoName}`, detail, idx + 1, publishState.videos.length);
  const recordScheduledTime = message.scheduled ? (run.taskScheduledTime || run.videos[idx]?.scheduledTime || run.scheduledTime) : null;
  publishState.publishRecords.push({
    videoName, videoPath: message.videoPath || run.videos[idx]?.videoDir || publishState.videoPath || '',
    platform: publishState.platform, publishTime: new Date().toISOString(),
    status, submitted, error: (status === 'success' || status === 'draft_ready') ? '' : (message.error || '发布失败'),
    scheduled: message.scheduled || false,
    scheduledTime: recordScheduledTime
  });
  if (run.agentJobId) {
    reportAgentUpdate({
      currentIndex: idx,
      clearLogin: true,
      taskUpdate: {
        index: idx,
        status,
        stage: status === 'draft_ready' ? 'draft_ready' : 'done',
        error: (status === 'success' || status === 'draft_ready') ? '' : (message.error || '发布失败'),
        scheduledTime: recordScheduledTime
      }
    }).catch(() => {});
  }
  updateLastQueueStatus(run.videos[idx], submitted && status === 'failed' ? 'submitted' : status);
  run.submittingFrame = null;
  publishState.stage = 'idle';
  publishState.waitingLogin = false;
  publishState.clickedPublish = false;
  publishState.verifyWaited = false;
  if (publishState.targetTabId) detachDebugger(publishState.targetTabId);
  // autoPublish=false（草稿待人工确认）时必须保留该标签页不自动关闭
  const keepTabOpen = status === 'draft_ready';
  if (keepTabOpen) publishState.targetTabId = null;
  publishState.currentIndex++; publishState.debuggerAttached = false; publishState.commandSent = false;
  if (publishState.currentIndex < publishState.videos.length) {
    const old = publishState.targetTabId; publishState.targetTabId = null;
    if (old && !keepTabOpen) {
      run.closingTabId = old;
      sleep(2000).then(() => {
        if (!run.stopped && run.closingTabId === old) chrome.tabs.remove(old).catch(() => {});
        run.closingTabId = null;
      });
    }
    scheduleNextVideo(4000);
    await persistState();
  } else { await finishAllPublish(); }
}

async function handleVideoPublishDone() {
  const video = publishState.videos[publishState.currentIndex];
  await handlePublishCompleted({
    videoName: video?.name,
    // 统一判定器支持 videoIndex 校验，防止残留标签页延迟跳转误判当前视频完成
    videoIndex: publishState.currentIndex,
    status: 'success',
    scheduled: !!(publishState.settings.scheduledPublish || video?.platformIndex > 0)
  });
}

// ========== 发布命令 ==========

async function sendPublishCommand(tabId) {
  const run = publishState;
  if (run.commandSent || !isCurrent(run, tabId) || _doneLock || run.clickedPublish ||
      STAGE_CLICKED_OR_AFTER.includes(run.stage)) return;
  // 视频号发布页采用 Wujie 微前端（顶层 ShadowDOM + 同源隐藏 JS 沙箱 iframe），
  // 优先定向发送到主框架 (frameId: 0)，彻底避免 Wujie 隐藏沙箱 iframe 并发抢跑导致误报“未找到上传入口”。
  const sendToTargetFrame = async (msg) => {
    if (run.platform === 'weixin') {
      try {
        const res = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
        if (res !== undefined) return res;
      } catch (_) {}
    }
    return chrome.tabs.sendMessage(tabId, msg);
  };
  let best = null, max = 0;
  for (let i = 0; i < 15; i++) {
    if (!isCurrent(run, tabId)) return;
    try {
      const r = await sendToTargetFrame({ action: 'ping' });
      if (r?.ready) { const c = r.elementCount || 0; if (c > max) { max = c; best = r; } if (c > 50) break; }
    } catch (_) {}
    await sleep(1000);
  }
  if (!isCurrent(run, tabId) || run.commandSent || _doneLock) return;
  if (!best || max < 10) {
    console.log(BG_LOG, '内容脚本未就绪，等待超时重试...');
    publishState.commandSent = false;
    return;
  }
  publishState.commandSent = true;
  const videoIndexForCommand = publishState.currentIndex;
  const video = publishState.videos[videoIndexForCommand];
  try {
    const r = await sendToTargetFrame({
      action: 'startPublish', videos: [video], settings: publishState.settings,
      videoPath: publishState.videoPath, videoIndex: publishState.currentIndex, totalVideos: publishState.totalVideos
    });
    // 内容脚本明确报错（如找不到上传入口）→ 立即处理失败（含自动重试），不用等超时
    if (r && r.success === false && isCurrent(run, tabId) && run.submittingFrame == null && publishState.currentIndex === videoIndexForCommand) {
      console.error(BG_LOG, '内容脚本发布失败:', r.error);
      await handlePublishCompleted({
        videoName: video.name, videoPath: publishState.videoPath || '',
        videoIndex: publishState.currentIndex, status: 'failed', error: r.error || '内容脚本执行失败',
        clicked: r.clicked || false
      });
    }
  } catch (e) {
    if (!isCurrent(run, tabId)) return;
    console.error(BG_LOG, '发送发布命令失败:', e.message, '等待超时重试...');
    // 页面跳转也会关闭消息通道。等待超时判定，避免再次发送同一条命令。
  }
}

// ========== 进度通知 ==========

function sendProgress(step, detail, current, total, done) {
  const platformName = publishState.platform === 'douyin' ? '抖音' : '视频号';
  chrome.runtime.sendMessage({
    action: 'progressUpdate', step, detail, current, total, done: !!done,
    videoIndex: publishState.currentIndex,
    platformName, totalVideos: publishState.totalVideos,
    publishStartTime: publishState.publishStartTime || Date.now(),
    retryCount: publishState.retryCounts[publishState.currentIndex] || 0,
    timeoutSeconds: parseInt(publishState.settings?.timeoutSeconds) || 120,
    status: detail === 'done' ? 'done' : (detail === 'error' ? 'error' : (detail === 'publishing' ? 'publishing' : (detail === 'skipped' ? 'skipped' : 'pending')))
  }).catch(() => {});
}

const waits = new Map();
function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => { waits.delete(timer); resolve(); }, ms);
    waits.set(timer, resolve);
  });
}
function cancelWaits() {
  for (const [timer, resolve] of waits) { clearTimeout(timer); resolve(); }
  waits.clear();
}

// 定时时间计算委托给共享纯函数（可单测）
function calculateScheduledTime(videoIndex, firstVideoScheduled = false) {
  const baseStr = publishState._originalScheduledTime || publishState.scheduledTime;
  return VPEPure.calculateScheduledTime(videoIndex, firstVideoScheduled, baseStr || null);
}

async function savePublishRecord(record, batchId) {
  try {
    const base = await serverBaseUrl();
    // 旧服务会把陌生状态当成成功。用它能识别的状态传输，新服务单独保存为未发布。
    const payload = record.status === 'unpublished' ? { ...record, status: 'unknown', stopped: true } : record;
    const response = await fetch(`${base}/api/publish-record`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, batchId })
    });
    return response?.ok;
  } catch (_) { return false; }
}

// ========== SW 唤醒恢复 ==========
// MV3 的 Service Worker 在无事件 30 秒后可能被回收，内存态全部丢失。
// 每次唤醒（重启）时从 chrome.storage.session 恢复发布状态并重建定时器。

const restoreReady = (async function restorePublishState() {
  try {
    const initial = publishState;
    const data = await chrome.storage.session.get(PERSIST_KEY);
    if (initial !== publishState) return;
    const s = data[PERSIST_KEY];
    if (!s || !s.isPublishing) return;

    publishState = {
      ...publishState,
      ...s,
      timeoutTimer: null,
      nextVideoTimer: null,
      _originalScheduledTime: s.originalScheduledTime || null,
      timeoutDeadline: s.timeoutDeadline || null,
      nextVideoDeadline: s.nextVideoDeadline || null,
    };
    _doneLock = false;
    _finishCalled = false;

    const run = publishState;
    // 校验目标标签页是否仍存在
    if (s.targetTabId) {
      try {
        await chrome.tabs.get(s.targetTabId);
      } catch (_) {
        if (!isCurrent(run)) return;
        publishState.targetTabId = null;
        publishState.commandSent = false;
        publishState.debuggerAttached = false;
      }
    }

    if (!isCurrent(run)) return;
    // 重建定时器：有标签页在跑 → 重建超时定时器；无标签页且队列未完 → 重建推进定时器
    if (publishState.targetTabId) {
      if (publishState.timeoutDeadline) {
        const remain = publishState.timeoutDeadline - Date.now();
        if (remain > 2000) {
          try { chrome.alarms.create(TIMEOUT_ALARM, { when: publishState.timeoutDeadline }); } catch (_) {}
        } else {
          handlePublishTimeout().catch(() => {});
        }
      } else {
        startPublishTimeout();
      }
    } else if (publishState.currentIndex < publishState.videos.length) {
      if (publishState.clickedPublish || STAGE_CLICKED_OR_AFTER.includes(publishState.stage)) {
        // 恢复时原标签页已关闭，无法确认结果，不得重新提交同一条视频。
        await handlePublishCompleted({
          videoIndex: publishState.currentIndex, status: 'unknown',
          error: '已点击发布，原标签页已关闭，请人工确认'
        });
      } else {
        scheduleNextVideo(2000);
      }
    }

    console.log(BG_LOG, '已从会话恢复发布状态 (index=', publishState.currentIndex, ', stage=', publishState.stage, ')');
  } catch (e) {
    console.error(BG_LOG, '恢复发布状态失败:', e);
  } finally {
    _restoreDone = true;
  }
})();

console.log(BG_LOG, 'Service Worker started');
ensureAgentBridgePolling();
