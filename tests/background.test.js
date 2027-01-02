const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 在隔离的上下文里加载真正的后台脚本。没有网络访问，也不会打开平台页面。
async function startWorker(state, { missingTab = false, onMessage = () => ({}) } = {}) {
  const root = path.join(__dirname, '../chrome-extension');
  const worker = path.join(root, require('../chrome-extension/manifest.json').background.service_worker);
  const events = { addListener() {} };
  const created = [];
  const updated = [];
  const records = [];
  const storage = { _vpe_last_queue: { statuses: {} } };
  const listeners = {};
  const removed = [];
  const alarms = new Map();
  const chrome = {
    alarms: {
      onAlarm: { addListener: fn => { listeners.alarm = fn; } },
      create: (name, options) => alarms.set(name, options),
      clear: name => alarms.delete(name)
    },
    storage: {
      session: { get: async key => ({ [key]: state }), set: async () => {}, remove: async () => {} },
      local: { get: async key => ({ [key]: storage[key] }), set: async obj => Object.assign(storage, obj) }
    },
    tabs: {
      get: async id => { if (missingTab) throw Error('closed'); return { id }; },
      remove: async id => removed.push(id),
      update: async (id, data) => updated.push([id, data.autoDiscardable]),
      create: async ({ url }) => { created.push(url); return { id: 101 }; },
      sendMessage: async (_id, msg) => onMessage(msg.action),
      onUpdated: events
    },
    debugger: { onEvent: events, onDetach: events, attach: async () => {}, sendCommand: async () => {} },
    sidePanel: { setPanelBehavior() {} },
    runtime: { onMessage: { addListener: fn => { listeners.message = fn; } }, sendMessage: async () => {} }
  };
  const context = vm.createContext({
    chrome, crypto: require('node:crypto'), AbortSignal, setTimeout: fn => queueMicrotask(fn), clearTimeout() {},
    fetch: async (_url, options) => { records.push(JSON.parse(options.body)); },
    importScripts: file => load(path.resolve(path.dirname(worker), file))
  });
  function load(file) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  load(worker);
  assert.ok(context.VPEPure.calculateScheduledTime);
  await new Promise(resolve => setImmediate(resolve));
  return { context, state: vm.runInContext('publishState', context), created, removed, alarms, updated, listeners, storage, records };
}

function queue(stage) {
  return {
    isPublishing: true, currentIndex: 0, videos: [{ name: 'A.mp4' }, { name: 'B.mp4' }],
    settings: { autoRetry: true, maxRetries: 1 }, stage, platform: 'douyin',
    clickedPublish: stage === 'clicked', targetTabId: 42
  };
}

test('点击前的明确失败仍按配置重试同一条', async () => {
  const { context, state, created } = await startWorker(queue('uploading'));
  await context.handlePublishCompleted({ videoIndex: 0, status: 'failed' });
  assert.equal(state.currentIndex, 0);
  assert.equal(state.retryCounts[0], 1);
  assert.equal(created.length, 1);
});

test('已收到点击信号，即使失败回报遗漏 clicked，也不能重试', async () => {
  const { context, state, created } = await startWorker(queue('clicked'));
  await context.handlePublishCompleted({ videoIndex: 0, status: 'failed' });
  assert.equal(state.currentIndex, 1);
  assert.equal(state.publishRecords[0].status, 'failed');
  assert.equal(created.length, 0);
});

test('ping 后刚点击发布，尊重内容脚本拒绝中止的响应', async () => {
  const { context, state, created, removed, alarms } = await startWorker(queue('filling'), {
    onMessage: action => ({ clicked: action === 'abortPublish' })
  });
  await context.handlePublishTimeout();
  assert.equal(state.clickedPublish, true);
  assert.equal(state.currentIndex, 0);
  assert.ok(alarms.has('vpe-publish-timeout'));
  assert.deepEqual(removed, []);
  assert.deepEqual(created, []);
});

test('后台恢复时标签页消失，点击前继续当前条，点击后记录未知并推进', async () => {
  for (const stage of ['loading', 'clicked', 'verifying']) {
    const { state, alarms, created } = await startWorker(queue(stage), { missingTab: true });
    assert.equal(state.currentIndex, stage === 'loading' ? 0 : 1);
    assert.equal(state.publishRecords[0]?.status, stage === 'loading' ? undefined : 'unknown');
    assert.ok(alarms.has('vpe-publish-next'));
    assert.deepEqual(created, []);
  }
});

test('正常完成只推进一次，过期消息不干扰下一条', async () => {
  const { context, state } = await startWorker(queue('verifying'));
  const message = { videoIndex: 0, status: 'success' };
  await context.handlePublishCompleted(message);
  await context.handlePublishCompleted(message);
  assert.equal(state.currentIndex, 1);
  assert.equal(state.publishRecords.length, 1);
  assert.equal(state.publishRecords[0].status, 'success');
});

test('停止上传或验证中的视频，保留已成功记录，清除定时任务，不响应迟到消息', async () => {
  for (const stage of ['loading', 'uploading', 'filling', 'clicked', 'verifying']) {
    const start = queue(stage);
    start.videos.push({ name: 'C.mp4' });
    start.currentIndex = 1;
    start.publishRecords = [{ status: 'success', videoName: 'A.mp4' }];
    const { context, state, alarms, removed, created, listeners, storage, records } = await startWorker(start);
    const stop = context.stopPublishCompletely();
    assert.equal(state.isPublishing, false);
    assert.equal(alarms.size, 0);
    assert.deepEqual(removed, [42]);
    await stop;
    assert.equal(storage._vpe_last_queue.statuses['B.mp4'], 'unpublished');
    assert.equal(storage._vpe_last_queue.needsReview === 'B.mp4', ['clicked', 'verifying'].includes(stage));
    assert.equal(records.length, 2);
    assert.equal(records[0].status, 'success');
    assert.equal(records[1].stopped, true);
    assert.equal(records[1].videoName, 'B.mp4');
    assert.ok(storage._vpe_abort);
    listeners.alarm({ name: 'vpe-publish-next' });
    await context.handlePublishCompleted({ videoIndex: 1, status: 'success' });
    await context.handlePublishTimeout();
    await context.stopPublishCompletely();
    assert.deepEqual(created, []);
    assert.equal(records.length, 2);
  }
});

test('等待下一条时停止，不把尚未开始的下一条记入历史', async () => {
  const { context, state, alarms, records, created } = await startWorker(queue('clicked'));
  await context.handlePublishCompleted({ videoIndex: 0, status: 'success' });
  assert.ok(alarms.has('vpe-publish-next'));
  await context.stopPublishCompletely();
  assert.equal(state.currentIndex, 1);
  assert.equal(alarms.size, 0);
  assert.deepEqual(records.map(r => r.videoName), ['A.mp4']);
  assert.deepEqual(created, []);
});

test('建页中停止，迟到的新页面立即关闭，不挂接调试器或超时任务', async () => {
  const { context, state, alarms, removed } = await startWorker(queue('loading'));
  let opened;
  context.chrome.tabs.create = () => new Promise(resolve => { opened = resolve; });
  const task = context.publishNextVideo();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof opened, 'function');
  await context.stopPublishCompletely();
  opened({ id: 88 });
  await task;
  assert.ok(removed.includes(88));
  assert.equal(state.targetTabId, null);
  assert.equal(alarms.size, 0);
});

test('停止后立即重新开始，旧的重试、阶段和完成消息都不能推进新队列', async () => {
  const { context, created, listeners, updated } = await startWorker(queue('uploading'));
  let retry;
  context.setTimeout = fn => { retry = fn; };
  const attempt = context.handlePublishCompleted({ videoIndex: 0, status: 'failed' });
  await new Promise(resolve => setImmediate(resolve));
  await context.stopPublishCompletely();
  await context.handleStartPublishFlow({ videos: [{ name: '新.mp4' }], settings: {}, platform: 'douyin' });
  retry();
  await attempt;
  for (const action of ['publishStage', 'douyinPublishDone', 'weixinPublishDone']) {
    listeners.message({ action, stage: 'clicked', videoIndex: 0 }, { tab: { id: 42 } }, () => {});
  }
  const run = vm.runInContext('publishState', context);
  assert.equal(run.currentIndex, 0);
  assert.equal(run.stage, 'idle');
  assert.equal(run.targetTabId, 101);
  assert.equal(created.length, 1);
  assert.deepEqual(updated, [[101, false]]);
});

test('仅当前任务的页面可以委托短等待，无法为其他标签页启动定时器', async () => {
  const { listeners } = await startWorker(queue('filling'));
  const wait = (id, ms) => new Promise(resolve => listeners.message(
    { action: 'waitForStep', ms }, { tab: { id } }, resolve));
  assert.equal(await wait(42, 500), true);
  assert.equal(await wait(101, 500), false);
  assert.equal(await wait(42, 999999), false);
});

test('超时和明确失败独立控制，同一条任务交替失败也受重试上限保护', async () => {
  for (const [autoRetry, retryFailure, timedOut] of [[false, true, true], [true, false, false], [true, true, true], [false, true, false]]) {
    const start = queue('uploading');
    Object.assign(start.settings, { autoRetry, retryFailure });
    const { state, created, context, alarms } = await startWorker(start);
    if (timedOut) await context.handlePublishTimeout();
    else await context.handlePublishCompleted({ status: 'failed' });
    const retries = timedOut ? autoRetry : retryFailure;
    assert.equal(created.length, retries ? 1 : 0);
    if (retries) {
      assert.equal(state.stage, 'idle');
      assert.equal(state.currentIndex, 0);
      assert.equal(state.retryCounts[0], 1);
      assert.ok(alarms.has('vpe-publish-timeout'));
      await context.handlePublishCompleted({ status: 'failed', timedOut: !timedOut });
    }
    assert.equal(state.currentIndex, 1);
    assert.equal(state.publishRecords.length, 1);
    assert.equal(state.publishRecords[0].status, 'failed');
  }
});

test('重复提交请求只允许当前标签页的一个框架点击，随后超时不重发', async () => {
  const { state, context, listeners, storage, created } = await startWorker(queue('filling'));
  const submit = (id, frameId) => new Promise(resolve => listeners.message(
    { action: 'beginSubmit', videoIndex: 0 }, { tab: { id }, frameId }, resolve));
  assert.equal(await submit(41, 0), false);
  assert.deepEqual(await Promise.all([submit(42, 1), submit(42, 2)]), [true, false]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage._vpe_last_queue.statuses['A.mp4'], 'submitted');
  listeners.message({ action: 'douyinPublishDone', status: 'failed' }, { tab: { id: 42 }, frameId: 2 }, () => {});
  await context.handlePublishTimeout();
  assert.equal(state.currentIndex, 0);
  await context.handlePublishTimeout();
  assert.equal(state.publishRecords[0].status, 'unknown');
  assert.deepEqual(created, []);
});

test('双平台顺序推进，仅最后打开统计页，停止后只排除已成功平台', async () => {
  for (const stop of [false, true]) {
    const { context, created, records, storage, listeners, alarms } = await startWorker();
    const tasks = context.VPEPure.publishTasks([{ name: '同名.mp4' }], ['douyin', 'weixin']);
    await context.handleStartPublishFlow({ videos: tasks, settings: {}, platform: 'douyin' });
    const state = vm.runInContext('publishState', context);
    state.expectedTimestamp = 777;
    await context.handlePublishCompleted({ status: 'success', videoIndex: 0 });
    assert.equal(created.length, 1);
    listeners.alarm({ name: 'vpe-publish-next', scheduledTime: alarms.get('vpe-publish-next').when });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.platform, 'weixin');
    assert.equal(state.expectedTimestamp, null);
    assert.match(created[1], /channels\.weixin/);
    if (stop) {
      const res = await context.stopPublishCompletely();
      assert.deepEqual([...res.excludedKeys], [context.VPEPure.taskKey(tasks[0])]);
      assert.equal(created.length, 2);
    } else {
      await context.handlePublishCompleted({ status: 'success', videoIndex: 1 });
      assert.equal(created.length, 3);
      assert.match(created[2], /localhost:3000\/\?batch=/);
    }
    assert.equal(records.length, 2);
    assert.equal(records[0].platform, 'douyin');
    assert.equal(records[1].platform, 'weixin');
    assert.equal(records[0].batchId, records[1].batchId);
    const statuses = storage._vpe_last_queue.statuses;
    assert.equal(statuses[context.VPEPure.taskKey(tasks[0])], 'success');
    assert.equal(statuses[context.VPEPure.taskKey(tasks[1])], stop ? 'unpublished' : 'success');
  }
});

test('Windows 仅全部成功且本次显式开启才申请倒计时，Mac、失败、停止、缺失记录都不触发', async () => {
  for (const testCase of ['success', 'off', 'mac', 'failed', 'unknown', 'stop', 'writeError']) {
    const { context, created } = await startWorker();
    const calls = [];
    context.chrome.runtime.getPlatformInfo = async () => ({ os: testCase === 'mac' ? 'mac' : 'win' });
    context.chrome.runtime.getURL = () => 'chrome-extension://app/secret';
    context.fetch = async (url, options) => {
      if (url.startsWith('chrome-extension:')) return { json: async () => ({ token: 'private-session' }) };
      if (url.endsWith('/api/publish-record')) return { ok: testCase !== 'writeError' };
      const body = JSON.parse(options.body);
      calls.push(body.action);
      return { ok: true, json: async () => ({ ready: true, ticket: 'test-ticket' }) };
    };
    await context.handleStartPublishFlow({ videos: [{ name: 'a.mp4' }], platform: 'douyin',
      settings: { autoShutdown: !['off', 'mac'].includes(testCase) } });
    if (testCase === 'stop') await context.stopPublishCompletely();
    else await context.handlePublishCompleted({ status: ['failed', 'unknown'].includes(testCase) ? testCase : 'success' });
    assert.equal(calls.includes('prepare'), testCase === 'success');
    assert.equal(created.some(url => url.includes('#shutdown=test-ticket')), testCase === 'success');
    assert.equal(created.some(url => url.includes('private-session')), false);
    if (testCase === 'mac') assert.equal(calls.length, 0);
  }
});

test('setExpectedTimestamp 同步定时时间与顺延结果，不定时任务可显式清空防止残留', async () => {
  const { state, listeners } = await startWorker(queue('filling'));
  const send = msg => new Promise(resolve => listeners.message(msg, { tab: { id: 42 } }, resolve));

  await send({ action: 'setExpectedTimestamp', timestamp: 1799115000000, scheduledTime: '2027-01-05 10:10' });
  assert.equal(state.expectedTimestamp, 1799115000000);
  assert.equal(state.taskScheduledTime, '2027-01-05 10:10');

  await send({ action: 'setExpectedTimestamp', timestamp: null });
  assert.equal(state.expectedTimestamp, null);
});

test('队列预排程严格递增且单条重试时间不变；抖音绝不挂载 chrome.debugger', async () => {
  const { context, listeners } = await startWorker();
  const attachedTabs = [];
  context.chrome.debugger.attach = async ({ tabId }) => { attachedTabs.push(tabId); };

  const tasks = context.VPEPure.publishTasks([{ name: '1.mp4' }, { name: '2.mp4' }, { name: '3.mp4' }], ['douyin', 'weixin']);
  await context.handleStartPublishFlow({
    videos: tasks,
    platform: 'douyin',
    settings: { scheduledPublish: true, scheduleTime: '2027-03-01T10:00', autoRetry: true, maxRetries: 2 }
  });
  const state = vm.runInContext('publishState', context);

  // 1. 抖音任务不附加 debugger
  assert.deepEqual(attachedTabs, []);

  // 2. 验证每个平台预分配时间严格递增
  for (const platform of ['douyin', 'weixin']) {
    const group = state.videos.filter(v => v.platform === platform);
    for (let i = 1; i < group.length; i++) {
      const prev = context.VPEPure.parseDateTimeStr(group[i - 1].scheduledTime).timestamp;
      const cur = context.VPEPure.parseDateTimeStr(group[i].scheduledTime).timestamp;
      assert.ok(cur - prev >= 40 * 60000 && cur - prev <= 88 * 60000);
    }
  }

  // 3. 同一条视频多次查询（含失败重试后）拿到完全一致的确定性时间
  const getTime = (videoIndex) => new Promise(resolve => listeners.message(
    { action: 'getScheduledTime', videoIndex, firstVideoScheduled: true },
    { tab: { id: state.targetTabId } },
    resolve
  ));
  const firstCall = (await getTime(0)).scheduledTime;
  assert.equal(firstCall, '2027-03-01 10:00');
  await context.handlePublishCompleted({ videoIndex: 0, status: 'failed' });
  const afterRetry = (await getTime(0)).scheduledTime;
  assert.equal(afterRetry, firstCall);

  // 4. 切换到视频号且定时发布（整批或单条）时才会附加 debugger；未定时且首条不附加，仅第2条起自动定时顺延时附加
  state.platform = 'weixin';
  assert.equal(context.needsDebugger(state), true);
  state.settings.scheduledPublish = false;
  state.currentIndex = 3; // 视频号第 0 条（保留了单条 scheduledTime，应仍附加 debugger）
  assert.equal(context.needsDebugger(state), true);
  state.videos[3].scheduledTime = null; // 显式不定时时，首条不附加
  assert.equal(context.needsDebugger(state), false);
  state.currentIndex = 4; // 视频号第 1 条（platformIndex = 1）
  state.videos[4].scheduledTime = undefined; // 未显式禁止时，多视频第 2 条起自动定时，需附加
  assert.equal(context.needsDebugger(state), true);
  state.videos[4].scheduledTime = null; // 显式强制立即发布时无需附加
  assert.equal(context.needsDebugger(state), false);
  state.platform = 'douyin';
  assert.equal(context.needsDebugger(state), false);

  // 5. 抖音走预排程未调用 getScheduledTime，结算记录仍应写入当前视频自身的 scheduledTime
  state.currentIndex = 1;
  state.taskScheduledTime = null;
  const expectedSecondTime = state.videos[1].scheduledTime;
  await context.handlePublishCompleted({ videoIndex: 1, status: 'success', scheduled: true });
  assert.equal(state.publishRecords.at(-1).scheduledTime, expectedSecondTime);
});

test('Agent 草稿确认模式保留发布页不关闭，且视频号未登录可进入等待登录并恢复发布', async () => {
  const { context, removed, listeners } = await startWorker();
  const stateUpdates = [];
  let tabUpdatedListener = null;
  const updatedUrls = [];
  context.chrome.tabs.onUpdated = { addListener: fn => { tabUpdatedListener = fn; } };
  context.chrome.tabs.update = async (id, data) => { if (data.url) updatedUrls.push([id, data.url]); };
  context.fetch = async (url, options) => {
    stateUpdates.push([url, JSON.parse(options.body)]);
    return { ok: true, json: async () => ({}) };
  };

  // 1. 草稿模式（draft_ready）保留标签页不关闭
  await context.handleStartPublishFlow({
    videos: [{ name: 'draft.mp4', platform: 'weixin', autoPublish: false }],
    settings: { preferQuickLogin: true },
    videoPath: '/tmp',
    platform: 'weixin',
    agentJobId: 'job-draft-1'
  });
  const state = vm.runInContext('publishState', context);
  assert.equal(state.agentJobId, 'job-draft-1');
  const openTabId = state.targetTabId;
  await context.handlePublishCompleted({ videoIndex: 0, status: 'draft_ready' });
  assert.ok(!removed.includes(openTabId), '草稿确认模式不应关闭发布标签页');
  assert.equal(state.publishRecords[0].status, 'draft_ready');

  // 2. agentLoginPrompt 进入 waiting_login 并转发二维码给本地服务
  await context.handleStartPublishFlow({
    videos: [{ name: 'a.mp4', platform: 'weixin' }],
    settings: { preferQuickLogin: true },
    videoPath: '/tmp',
    platform: 'weixin',
    agentJobId: 'job-login-2'
  });
  const state2 = vm.runInContext('publishState', context);
  await new Promise(resolve => listeners.message(
    { action: 'agentLoginPrompt', platform: 'weixin', mode: 'quick_login', nickname: '测试号', message: '请确认' },
    { tab: { id: state2.targetTabId } },
    resolve
  ));
  assert.equal(state2.waitingLogin, true);
  assert.equal(state2.stage, 'waiting_login');
  assert.ok(stateUpdates.some(([u, b]) => u.includes('/api/agent/extension/login-prompt') && b.mode === 'quick_login'));
  assert.equal(updatedUrls.length, 0);

  // 3. waiting_login 超时不自动重试、不新开标签页，直接中止并上报 failed
  const beforeCreated = stateUpdates.length;
  await context.handlePublishTimeout();
  assert.equal(state2.isPublishing, false);
  assert.equal(state2.waitingLogin, false);
  assert.ok(stateUpdates.slice(beforeCreated).some(([u, b]) => u.includes('/api/agent/extension/update') && b.status === 'failed'));

  // 4. 单条视频号定时需要挂载 debugger，而显式 scheduledTime: null 的立即发布任务不挂载
  const singleSchedRun = {
    platform: 'weixin', currentIndex: 0, settings: { scheduledPublish: false },
    videos: [
      { name: '1.mp4', platform: 'weixin', platformIndex: 0, platformTotal: 2, scheduledTime: '2027-07-01 10:00' },
      { name: '2.mp4', platform: 'weixin', platformIndex: 1, platformTotal: 2, scheduledTime: null }
    ]
  };
  assert.equal(context.needsDebugger(singleSchedRun), true);
  singleSchedRun.currentIndex = 1;
  assert.equal(context.needsDebugger(singleSchedRun), false);
  void tabUpdatedListener;
});

test('MV3 Service Worker 休眠被 beginSubmit / weixinPublishDone 唤醒时必须等待 restoreReady 恢复后再放行', async () => {
  const root = path.join(__dirname, '../chrome-extension');
  const worker = path.join(root, require('../chrome-extension/manifest.json').background.service_worker);
  let resolveSession;
  const sessionPromise = new Promise(r => { resolveSession = r; });
  const listeners = {};
  const storage = { _vpe_last_queue: { statuses: {} } };
  const chrome = {
    alarms: { onAlarm: { addListener() {} }, create() {}, clear() {} },
    storage: {
      session: { get: () => sessionPromise, set: async () => {}, remove: async () => {} },
      local: { get: async key => ({ [key]: storage[key] }), set: async obj => Object.assign(storage, obj) }
    },
    tabs: {
      get: async id => ({ id }),
      remove: async () => {},
      update: async () => {},
      create: async () => ({ id: 201 }),
      sendMessage: async () => ({}),
      onUpdated: { addListener: fn => { listeners.tabUpdated = fn; } }
    },
    debugger: { onEvent: { addListener() {} }, onDetach: { addListener() {} }, attach: async () => {}, sendCommand: async () => {} },
    sidePanel: { setPanelBehavior() {} },
    runtime: { onMessage: { addListener: fn => { listeners.message = fn; } }, sendMessage: async () => {} }
  };
  const context = vm.createContext({
    chrome, crypto: require('node:crypto'), AbortSignal, setTimeout: fn => queueMicrotask(fn), clearTimeout() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    importScripts: file => vm.runInContext(fs.readFileSync(path.resolve(path.dirname(worker), file), 'utf8'), context)
  });
  vm.runInContext(fs.readFileSync(worker, 'utf8'), context, { filename: worker });

  // 此时 restoreReady 尚未 resolve（模拟 SW 休眠超过 30 秒被 beginSubmit 瞬间唤醒）
  const beginPromise = new Promise(resolve => {
    const keepOpen = listeners.message(
      { action: 'beginSubmit', videoIndex: 0 },
      { tab: { id: 88 }, frameId: 0 },
      resolve
    );
    assert.equal(keepOpen, true, 'restoreReady 未完成前应保持异步响应通道');
  });

  // 延迟返回 session 中持久化的发布状态
  resolveSession({
    _vpe_publish_state: {
      isPublishing: true, currentIndex: 0, videos: [{ name: '01-小游戏-僵尸潮来袭.mp4', platform: 'weixin' }],
      settings: { autoRetry: true, maxRetries: 1 }, stage: 'filling', platform: 'weixin',
      clickedPublish: false, targetTabId: 88, publishRecords: [], retryCounts: {}, totalVideos: 1
    }
  });

  const granted = await beginPromise;
  assert.equal(granted, true, '恢复后必须批准 beginSubmit，不可误拒导致卡死在点击发布');
  const state = vm.runInContext('publishState', context);
  assert.equal(state.stage, 'submitting');
  assert.equal(state.submittingFrame, 0);

  // progressUpdate 仅供侧边栏消费，后台必须返回 false 释放消息通道，不可返回 true 造成僵尸通道泄漏
  const keepProgressChannel = listeners.message({ action: 'progressUpdate', step: '点击发布...' }, { tab: { id: 88 } }, () => {});
  assert.equal(keepProgressChannel, false, 'progressUpdate 不应占用后台异步回复通道');
});
