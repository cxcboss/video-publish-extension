// CI 用独立 Chromium 配置、临时视频和真实本地服务验证扩展，不访问发布平台。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-smoke-'));
  const extension = path.resolve(process.argv[2] || 'chrome-extension');
  const server = spawn(process.execPath, ['local-server/server.js'], {
    env: { ...process.env, PORT: '0', VPE_HISTORY_FILE: path.join(root, 'history.json'),
      VPE_RETRY_FILE: path.join(root, 'retry.json') },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  let context;
  try {
    const [output] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    const base = output.toString().match(/http:\/\/localhost:\d+/)[0];
    const queue = base + '/api/retry-queue';
    for (const sub of ['目录一', '目录二']) {
      const videoPath = path.join(root, sub);
      fs.mkdirSync(videoPath);
      fs.writeFileSync(path.join(videoPath, '同名.mp4'), 'test');
      fs.writeFileSync(path.join(videoPath, '其他.mp4'), 'test');
      const r = await fetch(queue, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoPath, videoName: '同名.mp4' }) });
      assert.equal(r.status, 200);
    }

    context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
      channel: 'chromium', headless: true,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(serverPort => chrome.storage.local.set({ serverPort }), new URL(base).port);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/popup/popup.html', worker.url()).href);
    assert.equal(await page.evaluate(async () => (await chrome.runtime.sendMessage({action: 'ping'})).ready), true);
    assert.equal(await page.evaluate(() => chrome.runtime.getManifest().version), require('../desktop-release.json').pluginVersion);
    await page.waitForSelector('#status-dot.on');
    await page.click('#retry-banner-btn');
    await page.waitForFunction(() => document.querySelector('#retry-banner-count').textContent === '1');
    assert.equal(await page.locator('#video-list input:checked').count(), 1);
    assert.match(await page.locator('#publish-queue').innerText(), /同名\.mp4/);
    const remaining = (await (await fetch(queue)).json()).items;
    assert.deepEqual(remaining.map(item => item.videoPath), [path.join(root, '目录二')]);
    assert.deepEqual(errors, []);
    console.log('已验证扩展后台、侧边栏、服务连接和跨目录重发队列');
  } finally {
    await context?.close();
    server.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
