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
    chrome, setTimeout: fn => queueMicrotask(fn), clearTimeout() {},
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
