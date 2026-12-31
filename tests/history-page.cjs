// 真实本地服务和页面，操作系统相关请求全部用内存模拟。任何情况下都不会调用关机或回收命令。
const assert = require('node:assert/strict');

module.exports = async function testHistory(context, base, videoPath) {
  const batchId = 'demo-history';
  const sample = async (platform, status, videoName, batch = batchId) => {
    const response = await fetch(base + '/api/publish-record', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoName, videoPath, platform, status, batchId: batch })
    });
    assert.equal(response.status, 200);
  };
  await sample('weixin', 'success', '过去.mp4', 'older');
  await sample('douyin', 'success', '同名.mp4');
  await sample('weixin', 'success', '同名.mp4');
  const hostileName = '<img src=x onerror=alert(1)>' + '很长的名字'.repeat(50) + '.mp4';
  await sample('douyin', 'failed', hostileName);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const power = [];
  let moved = 0;
  await page.route('**/api/publish-history?**', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), canRecycle: true, windowsShutdown: true } });
  });
  await page.route('**/api/shutdown/*', route => {
    const action = route.request().url().split('/').pop();
    power.push(action);
    return route.fulfill({ json: { state: action === 'cancel' ? 'idle' : 'countdown', remaining: 60000 } });
  });
  await page.route('**/trash/*', route => {
    if (route.request().url().endsWith('/confirm')) moved++;
    return route.fulfill({ json: { ticket: 'mock', file: '同名.mp4', references: 2 } });
  });
  await page.goto(base + '/?batch=' + batchId + '#shutdown=mock');
  await page.waitForSelector('#cancel-power');
  assert.equal(await page.locator('nav, h1, .logo').count(), 0);
  assert.match((await page.innerText('#power-panel')).replace(/\s/g, ''), /^\d+秒后关机取消关机$/);
  await page.waitForFunction(() => location.hash === '' && document.querySelector('#countdown').textContent.includes('秒'));
  for (const [width, height] of [[1440, 900], [1024, 660], [390, 844], [320, 568], [820, 390]]) {
    await page.setViewportSize({ width, height });
    const fits = await page.evaluate(() => {
      const panel = document.querySelector('#power-panel').getBoundingClientRect();
      const cancel = document.querySelector('#cancel-power').getBoundingClientRect();
      return panel.top === 0 && panel.height >= innerHeight / 2 && panel.width === document.documentElement.clientWidth &&
        cancel.width >= 150 && cancel.height >= 40 && cancel.bottom <= innerHeight && document.body.scrollWidth <= document.documentElement.clientWidth;
    });
    assert.ok(fits, '上半屏倒计时或按钮布局异常 ' + width + 'x' + height);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('.preview-icon').last().click();
  await page.waitForSelector('#preview[open]');
  await page.click('#cancel-power');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#preview', { state: 'hidden' });
  await page.waitForSelector('#power-panel', { state: 'hidden' });
  assert.equal(power[0], 'activate');
  assert.ok(power.includes('cancel'));
  assert.equal(await page.innerText('#success'), '2');
  assert.equal(await page.innerText('#files'), '1 个视频');
  assert.equal(await page.innerText('#dy-count'), '1');
  assert.equal(await page.innerText('#wx-count'), '1');
  assert.equal(await page.locator('.history-item').count(), 3);
  assert.equal(await page.locator('.video-name img').count(), 0);
  assert.equal(await page.locator('.video-name').first().textContent(), hostileName);
  const first = await page.innerText('#headline');
  await page.click('#shuffle-btn');
  assert.notEqual(await page.innerText('#headline'), first);
  for (const width of [320, 390, 640, 768, 1200]) {
    await page.setViewportSize({ width, height: 780 });
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth &&
      [...document.querySelectorAll('.history-item')].every(el => el.scrollWidth <= el.clientWidth + 1)), '布局超出视口 ' + width);
  }
  await page.selectOption('#platform', 'weixin');
  await page.waitForFunction(() => document.querySelectorAll('.history-item').length === 1);
  await page.click('.trash');
  await page.waitForSelector('#confirm[open]');
  assert.match(await page.innerText('#confirm-info'), /2 条记录共用/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#confirm', { state: 'hidden' });
  assert.equal(moved, 0);
  const mediaRequest = page.waitForRequest(r => r.url().includes('/api/video/file?'));
  await page.click('.preview-icon');
  assert.ok(new URL((await mediaRequest).url()).searchParams.get('path').endsWith('/同名.mp4'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#preview', { state: 'hidden' });
  await page.click('[data-scope=all]');
  await page.waitForFunction(() => document.querySelectorAll('.history-item').length === 2);
  await page.fill('#query', '过去');
  await page.waitForFunction(() => document.querySelectorAll('.history-item').length === 1 &&
    document.querySelector('.video-name').textContent === '过去.mp4');
  await page.click('.remove');
  await page.click('#confirm-btn');
  await page.waitForSelector('.empty');
  assert.equal(moved, 0);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('已验证统计、筛选、长文件名、预览、关机取消、回收确认与仅删除记录');
};
