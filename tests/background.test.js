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
  const removed = [];
  const alarms = new Map();
  const chrome = {
    alarms: {
      onAlarm: events,
      create: (name, options) => alarms.set(name, options),
      clear: name => alarms.delete(name)
    },
    storage: {
      session: { get: async key => ({ [key]: state }), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {} }
    },
    tabs: {
      get: async id => { if (missingTab) throw Error('closed'); return { id }; },
      remove: async id => removed.push(id),
      create: async ({ url }) => { created.push(url); return { id: 101 }; },
      sendMessage: async (_id, msg) => onMessage(msg.action),
      onUpdated: events
    },
    debugger: { onEvent: events, onDetach: events, attach: async () => {}, sendCommand: async () => {} },
    sidePanel: { setPanelBehavior() {} },
    runtime: { onMessage: events, sendMessage: async () => {} }
  };
  const context = vm.createContext({
    chrome, setTimeout: fn => queueMicrotask(fn),
    importScripts: file => load(path.resolve(path.dirname(worker), file))
  });
  function load(file) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  load(worker);
  assert.ok(context.VPEPure.calculateScheduledTime);
  await new Promise(resolve => setImmediate(resolve));
  return { context, state: vm.runInContext('publishState', context), created, removed, alarms };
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
