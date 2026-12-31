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

  child = spawn(process.execPath, ['server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: '0',
      VPE_HISTORY_FILE: historyFile,
      VPE_RETRY_FILE: retryFile,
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

test('健康检查可用', async () => {
  const r = await fetch(`${baseUrl()}/health`);
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.status, 'ok');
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
  assert.ok(html.includes('data-video-path="C:\\Users\\测试\\Tom&#39;s"'));
  assert.ok(html.includes('data-video-name="A&amp;B&#39;s.mp4"'));
  assert.ok(html.includes('data-action="retry"'));
  assert.doesNotMatch(html, /onclick="(?:playVideo|addRetry)\(/);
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
  const html = await (await fetch(baseUrl())).text();
  assert.match(html, /未发布<\/span>/);
  assert.match(html, /record\.status === 'unpublished' \? '未发布'/);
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
