const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER_DIR = process.env.VPE_TEST_SERVER_DIR || path.join(__dirname, '..', 'local-server');

let child = null;
let port = 0;
let tmpDir = null;
let videoFile = null;
const historyFile = path.join(os.tmpdir(), `vpe-test-history-${Date.now()}.json`);
const retryFile = path.join(os.tmpdir(), `vpe-test-retry-${Date.now()}.json`);

function baseUrl() { return `http://127.0.0.1:${port}`; }

function rawRequest(options) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test.before(async () => {
  // 临时视频目录 + 100 字节假视频
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-test-videos-'));
  videoFile = path.join(tmpDir, '测试视频.mp4');
  fs.writeFileSync(videoFile, Buffer.alloc(100, 7));

  const tokenFile = path.join(tmpDir, 'agent_token.json');
  child = spawn(process.execPath, ['server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: '0',
      VPE_HISTORY_FILE: historyFile,
      VPE_RETRY_FILE: retryFile,
      VPE_AGENT_TOKEN_FILE: tokenFile,
      VPE_LOG_DIR: path.join(tmpDir, 'logs'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('服务启动超时')), 10000);
    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      const m = text.match(/运行在 http:\/\/localhost:(\d+)/);
      if (m) {
        port = parseInt(m[1], 10);
        clearTimeout(timeout);
        resolve();
      }
    });
    child.on('exit', code => {
      clearTimeout(timeout);
      reject(new Error(`服务提前退出: ${code}`));
    });
  });
});

test.after(() => {
  if (child) child.kill();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  if (fs.existsSync(historyFile)) fs.rmSync(historyFile, { force: true });
  if (fs.existsSync(retryFile)) fs.rmSync(retryFile, { force: true });
});

test('健康检查可用并返回端口与磁盘扩展版本', async () => {
  const r = await fetch(`${baseUrl()}/health`);
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.status, 'ok');
  assert.strictEqual(d.port, port);
  assert.ok(d.diskExtensionVersion === null || /^\d+\.\d+\.\d+$/.test(d.diskExtensionVersion));
});

test('安全：恶意网页 Origin 被拒绝', async () => {
  const r = await fetch(`${baseUrl()}/api/videos?path=${encodeURIComponent(tmpDir)}`, {
    headers: { Origin: 'https://evil.com' }
  });
  assert.strictEqual(r.status, 403);
});

test('安全：跨站无 Origin 请求（媒体标签类）被拒绝', async () => {
  const r = await fetch(`${baseUrl()}/api/videos?path=${encodeURIComponent(tmpDir)}`, {
    headers: { 'Sec-Fetch-Site': 'cross-site' }
  });
  assert.strictEqual(r.status, 403);
});

test('安全：非回环 Host 被拒绝（防 DNS rebinding）', async () => {
  const r = await rawRequest({
    host: '127.0.0.1', port,
    path: '/api/videos',
    headers: { Host: 'evil.com' }
  });
  assert.strictEqual(r.status, 403);
});

test('内容脚本（平台 Origin）可访问视频列表', async () => {
  const r = await fetch(`${baseUrl()}/api/videos?path=${encodeURIComponent(tmpDir)}`, {
    headers: { Origin: 'https://creator.douyin.com' }
  });
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.videos.length, 1);
  assert.strictEqual(d.videos[0].name, '测试视频.mp4');
  assert.strictEqual(d.videos[0].size, 100);
});

test('无 Origin 无 Sec-Fetch-Site（本机工具）可访问', async () => {
  const r = await fetch(`${baseUrl()}/api/videos?path=${encodeURIComponent(tmpDir)}`);
  assert.strictEqual(r.status, 200);
});

test('视频文件 Range 请求返回 206 与正确字节', async () => {
  const r = await fetch(`${baseUrl()}/api/video/file?path=${encodeURIComponent(videoFile)}`, {
    headers: { Range: 'bytes=0-9' }
  });
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.headers.get('content-range'), 'bytes 0-9/100');
  const buf = Buffer.from(await r.arrayBuffer());
  assert.strictEqual(buf.length, 10);
  assert.strictEqual(r.headers.get('content-type'), 'video/mp4');
});

test('视频文件非法 Range 返回 416', async () => {
  const r = await fetch(`${baseUrl()}/api/video/file?path=${encodeURIComponent(videoFile)}`, {
    headers: { Range: 'bytes=999-1000' }
  });
  assert.strictEqual(r.status, 416);
});

test('发布记录：POST → 列表 → DELETE → 分页', async () => {
  const post = (name) => fetch(`${baseUrl()}/api/publish-record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoName: name, videoPath: tmpDir, platform: 'douyin', status: 'success' })
  });
  const r1 = await post('视频A.mp4');
  assert.strictEqual(r1.status, 200);
  const recA = (await r1.json()).record;
  await post('视频B.mp4');
  await post('视频C.mp4');

  const list = await (await fetch(`${baseUrl()}/api/publish-history?offset=1&limit=2`)).json();
  assert.strictEqual(list.total, 3);
  assert.strictEqual(list.history.length, 2);

  const del = await fetch(`${baseUrl()}/api/publish-record/${recA.id}`, { method: 'DELETE' });
  assert.strictEqual(del.status, 200);
  const after = await (await fetch(`${baseUrl()}/api/publish-history`)).json();
  assert.strictEqual(after.total, 2);
});

test('重发队列：POST 去重 → GET → DELETE', async () => {
  const add = () => fetch(`${baseUrl()}/api/retry-queue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoPath: tmpDir, videoName: '视频A.mp4' })
  });
  assert.strictEqual((await add()).status, 200);
  assert.strictEqual((await add()).status, 200);
  const items = (await (await fetch(`${baseUrl()}/api/retry-queue`)).json()).items;
  assert.strictEqual(items.length, 1); // 幂等去重

  const del = await fetch(`${baseUrl()}/api/retry-queue`, { method: 'DELETE' });
  assert.strictEqual(del.status, 200);
  const empty = (await (await fetch(`${baseUrl()}/api/retry-queue`)).json()).items;
  assert.strictEqual(empty.length, 0);
});

test('历史页保留 Windows 路径和带引号的文件名，不拼到点击脚本里', async () => {
  const record = { videoPath: "C:\\Users\\测试\\Tom's", videoName: "A&B's.mp4", status: 'failed' };
  await fetch(`${baseUrl()}/api/publish-record`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record)
  });
  const html = await (await fetch(`${baseUrl()}/`)).text();
  assert.ok(!html.includes(record.videoName));
  assert.ok(html.includes('src="/history.js"'));
  const data = await (await fetch(baseUrl() + '/api/publish-history?view=history&status=failed')).json();
  assert.strictEqual(data.history[0].videoPath, record.videoPath);
  assert.strictEqual(data.history[0].videoName, record.videoName);
  const script = await (await fetch(baseUrl() + '/history.js')).text();
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML/);
});

test('重发队列只移除已导入的视频，保留同名异目录和新增条目', async () => {
  const url = `${baseUrl()}/api/retry-queue`;
  const add = videoPath => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoPath, videoName: 'A.mp4' })
  });
  await add('目录一');
  await add('目录二');
  const { items, supportsPartialDelete } = await (await fetch(url)).json();
  assert.strictEqual(supportsPartialDelete, true);
  await add('目录三');
  const response = await fetch(url, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [items[0]] })
  });
  assert.strictEqual((await response.json()).count, 2);
  const remaining = (await (await fetch(url)).json()).items;
  assert.deepStrictEqual(remaining.map(item => item.videoPath), ['目录二', '目录三']);
});

test('手动停止的记录标为未发布，包括历史列表和分页展示', async () => {
  const result = await fetch(baseUrl() + '/api/publish-record', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoName: '停止.mp4', videoPath: tmpDir, status: 'unknown', stopped: true })
  });
  assert.strictEqual((await result.json()).record.status, 'unpublished');
  const data = await (await fetch(baseUrl() + '/api/publish-history?view=history&status=unpublished')).json();
  assert.strictEqual(data.history[0].videoName, '停止.mp4');
  assert.strictEqual(data.stats.totals.all.success, 2);
});

test('系统选择器不接受普通网页、无来源或格式不正确的请求', async () => {
  for (const origin of ['', 'https://creator.douyin.com', 'http://localhost:3000', 'chrome-extension://other']) {
    const r = await fetch(baseUrl() + '/api/choose-directory', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.strictEqual(r.status, 403);
  }
  const r = await fetch(baseUrl() + '/api/choose-directory', {
    method: 'POST', headers: { Origin: 'chrome-extension://' + 'a'.repeat(32) }, body: 'bad request'
  });
  assert.strictEqual(r.status, 403);
});

test('内置目录浏览保留本机父路径和中文目录', async () => {
  const folder = path.join(tmpDir, '视频 甲');
  fs.mkdirSync(folder, { recursive: true });
  const result = await (await fetch(baseUrl() + '/api/directories?path=' + encodeURIComponent(tmpDir))).json();
  assert.strictEqual(result.parentPath, path.dirname(tmpDir));
  assert.ok(result.directories.some(d => d.path === folder));
});

test('统计范围、成功计数、同一文件双平台与跨页筛选', () => {
  const { historyPage } = require(path.join(SERVER_DIR, 'insights.js'));
  const now = new Date().toISOString();
  const sample = (platform, status, batchId = 'b1') => ({
    platform, status, batchId, videoName: '同名.mp4', videoPath: '/movies', publishTime: now
  });
  const rows = [sample('douyin', 'success'), sample('weixin', 'success'), sample('weixin', 'failed'),
    sample('douyin', 'unknown'), sample('weixin', 'unpublished'), sample('weixin', 'success', 'b0')];
  const query = { scope: 'batch', batch: 'b1', q: '同名', platform: 'weixin' };
  const result = historyPage(rows, query, 1, 1);
  assert.strictEqual(result.total, 3);
  assert.strictEqual(result.history[0].status, 'failed');
  assert.deepStrictEqual(result.stats.totals.batch, { count: 5, success: 2, douyin: 1, weixin: 1, scheduled: 0, files: 1 });
  assert.strictEqual(result.stats.totals.all.success, 3);
  assert.strictEqual(result.stats.days.length, 7);
  assert.strictEqual(historyPage(rows, { ...query, status: 'other' }, 0, 2).total, 2);
});

test('真实服务拒绝普通站点、平台页面、无凭据的扩展及直接操作文件', async () => {
  for (const route of ['/api/desktop/session', '/api/shutdown/activate', '/api/publish-record/1/trash/confirm']) {
    for (const origin of ['', baseUrl(), 'https://channels.weixin.qq.com', 'chrome-extension://' + 'a'.repeat(32)]) {
      const r = await fetch(baseUrl() + route, { method: 'POST', headers: {
        Origin: origin, 'Content-Type': 'application/json'
      }, body: JSON.stringify({ videoPath: tmpDir, videoName: '测试视频.mp4', action: 'prepare' }) });
      assert.strictEqual(r.status, 403);
    }
  }
  assert.ok(fs.existsSync(videoFile));
});

// 只注入虚拟时间、计数器和临时文件，所有操作系统上均不会执行关机或回收命令。
test('一次性关机凭据、60 秒倒计时、取消与回收站确认均受校验', async t => {
  const { createPowerTimer, registerDesktop, rememberFile } = require(path.join(SERVER_DIR, 'desktop.js'));
  const express = require(path.join(SERVER_DIR, 'node_modules/express'));
  const router = express();
  router.use(express.json());
  const fake = { now: 0, count: 0,
    setTimeout(fn, ms) { this.fn = fn; this.delay = ms; return 1; },
    clearTimeout() { this.fn = null; }
  };
  const power = createPowerTimer(() => { fake.count++; }, fake, () => fake.now);
  const extensions = ['.mp4'];
  const record = { id: 1, videoPath: fs.realpathSync.native(tmpDir), videoName: path.basename(videoFile),
    batchId: 'test-batch', status: 'success', publishTime: new Date().toISOString() };
  record.fileSignature = rememberFile(record, extensions);
  assert.ok(record.fileSignature);
  const history = [record, { ...record, id: 2, status: 'unknown' }];
  const moved = [];
  const token = 'test-token';
  registerDesktop(router, {
    loadHistory: () => history, saveHistory() {}, extensions, token, power,
    recycle: file => moved.push(file)
  });
  const listener = router.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  t.after(() => listener.close());
  const port = listener.address().port;
  const post = async (url, data = {}, ext = false) => {
    const result = await rawRequest({ host: '127.0.0.1', port, path: url, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': ext ? 'cross-site' : 'same-origin',
        Origin: ext ? 'chrome-extension://' + 'a'.repeat(32) : 'http://127.0.0.1:' + port },
      body: JSON.stringify(data) });
    return result.status === 200 ? JSON.parse(result.body) : result.status;
  };
  const request = (action, count = 2) => post('/api/desktop/session', {
    action, count, batchId: record.batchId, token
  }, true);
  const activate = ticket => post('/api/shutdown/activate', { ticket });
  assert.strictEqual(await request('prepare'), 409);
  assert.strictEqual(await post('/api/desktop/session', { action: 'begin', token }), 403);
  assert.strictEqual((await request('begin')).ready, true);
  assert.strictEqual(await request('prepare'), 409);
  history[1].status = 'success';
  assert.strictEqual(await request('prepare', 1), 409);
  const expired = await request('prepare');
  fake.now += 31000;
  assert.strictEqual(await activate(expired.ticket), 409);
  for (const action of ['cancel', 'replace', 'stop', 'finish']) {
    await request('begin');
    const { ticket } = await request('prepare');
    assert.strictEqual(power.status().state, 'idle');
    assert.strictEqual(await activate('other'), 409);
    assert.strictEqual((await activate(ticket)).remaining, 60000);
    assert.strictEqual(fake.delay, 60000);
    assert.strictEqual(await activate(ticket), 409);
    fake.now += 59999;
    assert.strictEqual(power.status().remaining, 1);
    assert.strictEqual(fake.count, 0);
    if (action === 'cancel') {
      assert.strictEqual((await post('/api/shutdown/cancel')).state, 'idle');
      assert.strictEqual(fake.fn, null);
    } else if (action === 'stop') {
      assert.strictEqual((await request('stop')).stopped, true);
      assert.strictEqual(fake.fn, null);
    } else if (action === 'replace') {
      await request('begin');
      assert.strictEqual(fake.fn, null);
    } else {
      fake.now++;
      await fake.fn();
      assert.strictEqual(fake.count, 1);
    }
  }

  const trash = '/api/publish-record/1/trash/';
  assert.strictEqual(await post(trash + 'check', {}, true), 403);
  assert.strictEqual(await post(trash + 'confirm', { path: videoFile }), 409);
  const first = await post(trash + 'check');
  assert.strictEqual(first.references, 2);
  fs.appendFileSync(videoFile, 'changed');
  assert.strictEqual(await post(trash + 'confirm', first), 409);
  assert.strictEqual(moved.length, 0);
  record.fileSignature = rememberFile(record, extensions);
  const next = await post(trash + 'check');
  assert.strictEqual((await post(trash + 'confirm', next)).success, true);
  assert.strictEqual(moved.length, 1);
  assert.ok(history.every(r => r.trashed));
  assert.strictEqual(await post(trash + 'confirm', next), 404);
  assert.strictEqual(moved.length, 1);
  assert.ok(fs.existsSync(videoFile));
});

test('/api/videos 跳过目录中无法 stat 的悬空软链接而不返回 500', async () => {
  const brokenLink = path.join(tmpDir, '悬空链接.mp4');
  try {
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist-target.mp4'), brokenLink);
  } catch (_) {
    // 部分无软链权限的 Windows 环境直接跳过软链创建
    return;
  }
  try {
    const r = await fetch(`${baseUrl()}/api/videos?path=${encodeURIComponent(tmpDir)}`);
    assert.strictEqual(r.status, 200);
    const d = await r.json();
    assert.strictEqual(d.videos.length, 1);
    assert.strictEqual(d.videos[0].name, '测试视频.mp4');
  } finally {
    fs.rmSync(brokenLink, { force: true });
  }
});

test('/api/directories 不传 path 时回退用户主目录且返回 currentPath', async () => {
  const r = await fetch(`${baseUrl()}/api/directories`);
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.currentPath, os.homedir());
  assert.ok(Array.isArray(d.directories));
});

test('损坏的 JSON 历史文件启动时自动备份为 .corrupt.bak 并安全回退空数组', async () => {
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-corrupt-'));
  const badHistory = path.join(corruptDir, 'history.json');
  const goodRetry = path.join(corruptDir, 'retry.json');
  const fakeExtDir = path.join(corruptDir, 'ext');
  fs.mkdirSync(fakeExtDir);
  fs.writeFileSync(path.join(fakeExtDir, 'manifest.json'), JSON.stringify({ version: '9.8.7' }));
  fs.writeFileSync(badHistory, '{ broken json', 'utf8');

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: '0',
      VPE_HISTORY_FILE: badHistory,
      VPE_RETRY_FILE: goodRetry,
      VPE_AGENT_TOKEN_FILE: path.join(corruptDir, 'agent_token.json'),
      VPE_LOG_DIR: path.join(corruptDir, 'logs'),
      VPE_EXTENSION_DIR: fakeExtDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const srvPort = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('临时服务启动超时')), 10000);
      srv.stdout.on('data', chunk => {
        const m = chunk.toString().match(/运行在 http:\/\/localhost:(\d+)/);
        if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
      });
      srv.on('exit', code => { clearTimeout(t); reject(new Error(`临时服务提前退出: ${code}`)); });
    });

    const health = await (await fetch(`http://127.0.0.1:${srvPort}/health`)).json();
    assert.strictEqual(health.diskExtensionVersion, '9.8.7');

    const hist = await (await fetch(`http://127.0.0.1:${srvPort}/api/publish-history`)).json();
    assert.strictEqual(hist.total, 0);
    const files = fs.readdirSync(corruptDir);
    assert.ok(files.some(f => f.startsWith('history.json.corrupt.') && f.endsWith('.bak')), '应生成损坏备份文件');

    // 写入一条记录，确认原子写入不遗留 .tmp 文件
    await fetch(`http://127.0.0.1:${srvPort}/api/publish-record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoName: 'ok.mp4', videoPath: corruptDir, platform: 'douyin', status: 'success' })
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    const afterFiles = fs.readdirSync(corruptDir);
    assert.ok(!afterFiles.some(f => f.endsWith('.tmp')), '原子写入完成后不应残留 .tmp 文件');
    const saved = JSON.parse(fs.readFileSync(badHistory, 'utf8'));
    assert.strictEqual(saved.length, 1);
  } finally {
    srv.kill();
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }
});
