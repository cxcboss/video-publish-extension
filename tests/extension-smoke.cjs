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
      channel: 'chromium', headless: !process.env.DISPLAY,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
    });
    await context.route(/^https:\/\/(creator\.douyin\.com|channels\.weixin\.qq\.com)\//, route => route.abort());
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(serverPort => chrome.storage.local.set({
      serverPort, autoGenerate: true, videoContent: '旧设置', aiKey: 'test-placeholder'
    }), new URL(base).port);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/popup/popup.html', worker.url()).href);
    assert.equal(await page.evaluate(() => chrome.runtime.getManifest().version),
      require('../chrome-extension/manifest.json').version);
    assert.equal(await page.evaluate(async () => (await chrome.runtime.sendMessage({action: 'ping'})).ready), true);
    await page.waitForSelector('#status-dot.on');
    assert.equal(await page.locator('#custom-topics-enabled').isChecked(), false);
    assert.equal(await page.locator('#custom-topics').isVisible(), false);
    assert.equal(await page.locator('#ai-config-wrap, #ai-key, #auto-generate').count(), 0);
    assert.deepEqual(await page.evaluate(() => chrome.runtime.getManifest().host_permissions),
      ['https://creator.douyin.com/*', 'https://channels.weixin.qq.com/*', 'https://open.weixin.qq.com/*', 'http://localhost/*', 'http://127.0.0.1/*']);
    // 验证 /agent-wake 唤醒页在真实 Chromium 随机端口下自动触发 wake.js 唤醒扩展并秒关
    const wakePage = await context.newPage();
    const wakeClosed = new Promise(resolve => wakePage.once('close', () => resolve(true)));
    await wakePage.goto(base + '/agent-wake', { waitUntil: 'commit' }).catch(() => {});
    const closedInTime = await Promise.race([
      wakeClosed,
      new Promise(resolve => setTimeout(() => resolve(false), 5000))
    ]);
    assert.equal(closedInTime, true, '/agent-wake 应被扩展 wake.js 触发唤醒并自动关闭');
    // 默认磁盘版本与运行版本一致，未重载提醒横幅应隐藏；当磁盘版本更高时横幅展示
    assert.equal(await page.isVisible('#reload-banner'), false);
    await page.route('**/health', async route => {
      const resp = await route.fetch();
      const body = await resp.json();
      await route.fulfill({ response: resp, json: { ...body, diskExtensionVersion: '9.9.9' } });
    });
    await page.evaluate(() => document.getElementById('server-port').dispatchEvent(new Event('change')));
    await page.waitForSelector('#reload-banner:not(.hidden)');
    assert.match(await page.innerText('#reload-banner-text'), /v9\.9\.9/);
    await page.unroute('**/health');
    await page.evaluate(() => document.getElementById('server-port').dispatchEvent(new Event('change')));
    await page.waitForSelector('#reload-banner', { state: 'hidden' });
    const toggle = page.locator('#custom-topics-enabled + .toggle-switch');
    const activityToggle = page.locator('#custom-activity-enabled + .toggle-switch');
    assert.equal(await page.isChecked('#custom-activity-enabled'), false);
    assert.equal(await page.isVisible('#custom-activity'), false);
    await activityToggle.click();
    await page.fill('#custom-activity', '夏日推广');
    await toggle.click();
    const text = '原样输入  #游戏\n#新话题';
    await page.fill('#custom-topics', text);
    await page.waitForFunction(async value => (await chrome.storage.local.get('customTopics')).customTopics === value, text);
    await page.reload();
    await page.waitForSelector('#custom-topics');
    assert.equal(await page.inputValue('#custom-topics'), text);
    assert.equal(await page.inputValue('#custom-activity'), '夏日推广');
    assert.equal(await page.isChecked('#custom-activity-enabled'), true);
    for (const width of [280, 320, 345, 380]) {
      await page.setViewportSize({ width, height: 720 });
      assert.ok(await page.evaluate(() => {
        const panel = document.getElementById('app-container');
        return panel.scrollWidth <= innerWidth &&
          ['publish-btn', 'browse-btn', 'custom-activity', 'custom-topics'].every(id =>
            document.getElementById(id).getBoundingClientRect().right <= innerWidth);
      }), '窄侧边栏超出视口 ' + width);
    }
    await toggle.click();
    assert.equal(await page.isVisible('#custom-topics'), false);
    await toggle.click();
    // Linux 或旧服务无法打开系统窗口时，自动使用内置浏览。
    const pickerResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/choose-directory') && response.request().method() === 'POST');
    await page.click('#browse-btn');
    assert.equal((await pickerResponse).status(), 501, '本地服务应接受扩展请求，但测试机没有系统选择器');
    await page.waitForSelector('#dir-mask');
    await page.click('#dir-close');
    await page.click('#retry-banner-btn');
    await page.waitForFunction(() => document.querySelector('#retry-banner-count').textContent === '1');
    assert.equal(await page.locator('#video-list input:checked').count(), 1);
    assert.equal(await page.isVisible('#queue-section'), false);
    assert.match(await page.locator('#video-list').innerText(), /同名\.mp4/);
    assert.equal(await page.isChecked('#declare-original'), true);
    assert.equal(await page.isVisible('#shutdown-wrap'), false);
    const remaining = (await (await fetch(queue)).json()).items;
    assert.deepEqual(remaining.map(item => item.videoPath), [path.join(root, '目录二')]);
    // 模拟系统返回选择、取消和迟到响应。禁止把测试发布消息发往真实后台。
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = msg => {
        if (msg.action === 'getPublishState') return Promise.resolve({ isPublishing: window.mockRunning });
        if (msg.action === 'startPublishFlow') {
          window.mockRunning = true;
          window.testFlow = msg;
          return Promise.resolve({ success: true });
        }
        if (msg.action === 'stopPublish') {
          window.mockRunning = false;
          return Promise.resolve({ success: true, completed: ['其他.mp4'], unpublished: '同名.mp4' });
        }
        return send(msg);
      };
      const request = window.fetch;
      window.fetch = (url, opts) => {
        if (!url.endsWith('/api/choose-directory')) return request(url, opts);
        if (window.delayPicker) return new Promise(resolve => {
          window.finishPicker = path => resolve(Response.json({ path }));
        });
        return Promise.resolve(Response.json({ path: window.testPath ?? null }));
      };
    });
    await page.click('#browse-btn');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '已取消选择');
    assert.equal(await page.inputValue('#video-path'), path.join(root, '目录一'));
    await page.evaluate(dir => { window.testPath = dir; }, path.join(root, '目录二'));
    await page.click('#browse-btn');
    await page.waitForFunction(() => document.querySelectorAll('#video-list input:checked').length === 2);
    assert.equal(await page.inputValue('#video-path'), path.join(root, '目录二'));
    await page.evaluate(() => { window.delayPicker = true; });
    await page.click('#browse-btn');
    await page.waitForFunction(() => !!window.finishPicker);
    assert.equal(await page.isDisabled('#browse-btn'), true);
    await page.click('#browse-local');
    await page.waitForSelector('#dir-mask');
    await page.evaluate(dir => window.finishPicker(dir), path.join(root, '目录一'));
    await page.click('#dir-close');
    assert.equal(await page.inputValue('#video-path'), path.join(root, '目录二'));
    await page.click('#douyin-btn');
    await page.fill('#custom-topics', '   ');
    await page.click('#publish-btn');
    assert.match(await page.textContent('#status-text'), /请填写自定义话题/);
    assert.equal(await page.evaluate(() => window.testFlow), undefined);
    await page.fill('#custom-topics', text);
    await page.fill('#custom-activity', '   ');
    await page.click('#publish-btn');
    assert.match(await page.textContent('#status-text'), /请填写活动名称/);
    assert.equal(await page.evaluate(() => window.testFlow), undefined);
    await page.fill('#custom-activity', ' 夏日推广 ');
    await page.click('#publish-btn');
    await page.waitForFunction(() => !!window.testFlow);
    const settings = await page.evaluate(() => window.testFlow.settings);
    assert.equal(settings.customTopics, text);
    assert.equal(settings.customTopicsEnabled, true);
    assert.equal(settings.customActivityEnabled, true);
    assert.equal(settings.customActivity, '夏日推广');
    assert.equal('aiKey' in settings || 'autoGenerate' in settings, false);
    await page.click('#publish-btn');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '已停止');
    assert.equal(await page.locator('#video-list input:checked').count(), 1);
    assert.equal(await page.isVisible('#queue-section'), false);
    assert.equal(await page.isVisible('#video-list'), true);
    await toggle.click();
    await activityToggle.click();
    await page.evaluate(() => { delete window.testFlow; });
    await page.click('#publish-btn');
    await page.waitForFunction(() => !!window.testFlow);
    assert.equal(await page.evaluate(() => window.testFlow.settings.customTopics), '');
    assert.equal(await page.evaluate(() => window.testFlow.settings.customActivity), '');
    await page.click('#publish-btn');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '已停止');
    await page.click('#weixin-btn');
    assert.equal(await page.locator('.platform-btn.active').count(), 2);
    await page.click('#douyin-btn');
    assert.equal(await page.locator('.platform-btn.active').count(), 1);
    await page.click('#douyin-btn');
    await activityToggle.click();
    const split = page.locator('#split-activity-enabled + .toggle-switch');
    await split.click();
    assert.equal(await page.isDisabled('#custom-activity-enabled'), true);
    assert.equal(await page.isVisible('#custom-activity'), false);
    await page.fill('#douyin-activity', '星图推广');
    await page.fill('#weixin-activity', '视频号活动');
    await split.click();
    assert.equal(await page.isDisabled('#custom-activity-enabled'), false);
    assert.equal((await page.inputValue('#custom-activity')).trim(), '夏日推广');
    await split.click();
    await page.click('#declare-original + .toggle-switch');
    await page.click('#auto-retry + .toggle-switch');
    await page.fill('#weixin-activity', ' ');
    await page.click('#publish-btn');
    assert.match(await page.textContent('#status-text'), /请填写视频号活动名称/);
    await page.fill('#weixin-activity', '新活动');
    await page.click('#publish-btn');
    await page.waitForSelector('#queue-section');
    const flow = await page.evaluate(() => window.testFlow);
    assert.deepEqual(flow.videos.map(v => v.platform), ['douyin', 'weixin']);
    assert.equal(flow.settings.declareOriginal, false);
    assert.equal(await page.locator('.queue-original').count(), 0);
    assert.equal(flow.settings.autoShutdown, false);
    assert.equal(flow.settings.splitActivityEnabled, true);
    assert.equal(flow.settings.customActivityEnabled, false);
    assert.equal(flow.settings.douyinActivity, '星图推广');
    assert.equal(flow.settings.weixinActivity, '新活动');
    assert.equal(flow.settings.autoRetry, false);
    assert.equal(flow.settings.retryFailure, true);
    assert.equal(await page.locator('.queue-item').count(), 2);
    assert.equal(await page.isVisible('#video-list'), false);
    await page.click('#publish-btn');
    await page.waitForSelector('#queue-section', { state: 'hidden' });
    await page.click('#declare-original + .toggle-switch');
    await page.click('#publish-btn');
    await page.waitForSelector('.queue-original');
    assert.equal(await page.innerText('.queue-original'), '原创');
    assert.equal(await page.locator('.queue-original').count(), 1);
    await page.click('#publish-btn');
    assert.deepEqual(errors, []);
    await require('./topic-fields.cjs')(context, extension);
    await require('./history-page.cjs')(context, base, path.join(root, '目录一'));
    console.log('已验证扩展后台、侧边栏、服务连接和跨目录重发队列');
  } finally {
    await context?.close();
    server.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
