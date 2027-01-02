// 仅在 about:blank 中模拟页面。使用真实 contenteditable、Shadow DOM、File 和表单填写逻辑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function testTopicFields(context, extension) {
  const defaultText = '#动画 #奇葩游戏 #游戏视频 #小游戏 #休闲游戏';
  const custom = '今天玩什么？\n#游戏  #新话题 🎮';
  for (const platform of ['douyin', 'weixin']) {
    const page = await context.newPage();
    await page.setContent('<input type="file" accept="video/*"><section></section>');
    await page.addScriptTag({ path: path.join(extension, 'shared/pure.js') });
    const code = fs.readFileSync(path.join(extension, 'content', platform + '.js'), 'utf8');
    // 测试环境不注册平台或扩展监听器。
    await page.addScriptTag({ content: code.replace(/const publisher = new (\w+)\(\);/, 'window.publisher = Object.create($1.prototype);') });
    const other = await context.newPage();
    await other.bringToFront();
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const results = await page.evaluate(async ({ platform, custom }) => {
      const target = document.querySelector('section');
      const root = platform === 'douyin' ? target : target.attachShadow({ mode: 'open' });
      root.innerHTML = '<div contenteditable="true" data-placeholder="话题" style="width:480px;height:96px;white-space:pre-wrap"></div>';
      const field = root.firstElementChild;
      const calls = [];
      const searches = [];
      let originalCount = 0;
      const search = name => { searches.push(name); return false; };
      let scheduled = false;
      const noop = () => {};
      const input = document.querySelector('input');
      const p = window.publisher;
      const actualClick = p.clickPublish.bind(p);
      Object.assign(p, {
        overrides: {}, notifyProgress: noop, reportStage: noop, reportPublishDone: noop,
        delay: noop, waitForDomReady: noop, waitForPageReady: noop, waitForUploadComplete: () => true,
        findUploadInputInDocument: () => input, getVideoFile: () => new File(['video'], '测试.mp4'),
        setLocationNone: noop, joinActivity: search, selectStarTask: search,
        declareOriginal: () => { originalCount++; return true; },
        getScheduledTime: () => '2030-01-01 12:00', closeAllPickers: noop,
        setScheduledPublish: () => { scheduled = true; },
        clickPublish: (...args) => { calls.push([field.innerText.trimEnd(), scheduled, args[3]]); return true; },
        verifyPublishResult: () => ({ success: true })
      });
      for (const [name, enabled] of [['普通.mp4', false], ['小游戏-测试.mp4', false], ['小游戏-测试.mp4', true]]) {
        field.textContent = '';
        scheduled = false;
        const settings = { customTopicsEnabled: enabled, customTopics: custom, scheduledPublish: enabled, scheduleTime: '2030-01-01T12:00' };
        await p.publishSingleVideo({ name }, settings, '/test', 0, 1);
      }
      const manual = { customActivityEnabled: true, customActivity: '  夏日活动推广  ' };
      for (const [name, settings] of [
        ['01-小游戏-原活动.mp4', { ...manual, customActivityEnabled: false }],
        ['002普通.mp4', manual],
        ['小游戏-不同的活动.mp4', { ...manual, customTopicsEnabled: true, customTopics: custom }],
        ['003原创.mp4', manual],
        ['004原创.mp4', { ...manual, splitActivityEnabled: true, douyinActivity: '抖音专属', weixinActivity: '视频号专属', declareOriginal: false }]
      ]) {
        field.textContent = '';
        await p.publishSingleVideo({ name }, settings, '/test', 0, 1);
      }
      if (platform === 'weixin') {
        field.textContent = '';
        scheduled = false;
        // 全局第 3/4、4/4 条分别是视频号的第 1、2 条。
        for (const platformIndex of [0, 1]) {
          field.textContent = '';
          await p.publishSingleVideo({ name: '原创.mp4', platformIndex, platformTotal: 2 }, { declareOriginal: false }, '/test', platformIndex + 2, 4);
        }
        field.textContent = '';
        await p.doUpload(input, { videos: [{ name: '123.mp4' }], videoIndex: 0, totalVideos: 1,
          settings: { ...manual, declareOriginal: true, customTopicsEnabled: true, customTopics: custom } });
        field.textContent = '';
        await p.publishSingleVideo({ name: '01-小游戏-保留活动.mp4' }, { declareOriginal: true }, '/test', 0, 1);
        field.textContent = '';
        await p.publishSingleVideo({ name: '普通.mp4' }, { declareOriginal: false }, '/test', 0, 1);
      }
      // 真正的按钮查找与点击，在本地空白页面验证授权、拒绝、按钮缺失及前置禁用按钮跳过。
      const disabledDecoy = document.createElement('button');
      disabledDecoy.textContent = '发表';
      disabledDecoy.className = 'weui-desktop-btn weui-desktop-btn_disabled';
      const submit = document.createElement('button');
      submit.textContent = '发布';
      submit.className = 'weui-desktop-btn btn-not-disabled';
      document.body.appendChild(disabledDecoy);
      document.body.appendChild(submit);
      let clicks = 0, decoyClicks = 0, grant = false;
      disabledDecoy.addEventListener('click', () => decoyClicks++);
      submit.addEventListener('click', () => clicks++);
      window.chrome.runtime = { sendMessage: async msg => msg.action === 'beginSubmit' && msg.videoIndex === 3 && grant };
      p.verifyPublishAfterClick = () => ({ status: 'success' });
      const click = () => platform === 'weixin' ? actualClick('测试.mp4', 3, 4) : actualClick(3);
      await click();
      const denied = p.aborted && clicks === 0;
      p.aborted = false;
      grant = true;
      await click();
      // 验证传统回调模式 sendMessage（返回 undefined，通过 callback 回传 true）以及无响应超时保护
      window.chrome.runtime = {
        sendMessage: (msg, cb) => {
          if (msg.action === 'beginSubmit' && typeof cb === 'function') setTimeout(() => cb(true), 10);
        }
      };
      p.aborted = false;
      p.clickedPublish = false;
      await click();
      const callbackClicked = clicks === 2;
      window.chrome.runtime = { sendMessage: () => {} }; // 模拟永不回复
      const timeoutRes = await p.sendRuntimeMessage({ action: 'beginSubmit', videoIndex: 3 }, 60);
      if (!callbackClicked) throw Error('回调模式 beginSubmit 未能触发点击');
      if (!timeoutRes.timedOut) throw Error('sendRuntimeMessage 无响应时未触发超时保护');
      disabledDecoy.remove();
      submit.remove();
      if (decoyClicks !== 0) throw Error('误点了前置禁用态发表按钮');
      p.clickedPublish = false;
      if (platform === 'douyin') {
        p.clickPublish = actualClick;
        try {
          await p.publishSingleVideo({ name: '普通.mp4' }, {}, '/test', 0, 1);
          throw Error('缺少按钮时没有上报失败');
        } catch (error) {
          if (!error.message.includes('未找到可用的发布按钮') || p.clickedPublish) throw error;
        }
      }
      field.remove();
      let stopped = false;
      try {
        await p.publishSingleVideo({ name: '测试.mp4' }, { customTopicsEnabled: true, customTopics: custom }, '/test', 0, 1);
      } catch (err) { stopped = /未找到自定义话题/.test(err.message); }
      return { calls, searches, originalCount, stopped, clicks, denied, focused: document.hasFocus(), hidden: document.hidden };
    }, { platform, custom });
    assert.equal(results.denied, true);
    assert.equal(results.clicks, 2);
    assert.equal(results.focused, false);
    assert.equal(results.stopped, true);
    const taskText = platform === 'douyin' ? '#抖音小游戏' : defaultText;
    const texts = [defaultText, taskText, custom, taskText, taskText, custom, taskText, taskText];
    const searches = ['测试', '测试', '原活动', ...Array(3).fill('夏日活动推广'),
      platform === 'douyin' ? '抖音专属' : '视频号专属'];
    if (platform === 'weixin') {
      texts.push(defaultText, defaultText, custom, defaultText, defaultText);
      searches.push('夏日活动推广', '保留活动');
      assert.equal(results.calls[8][1], false);
      assert.equal(results.calls[9][1], true);
      assert.equal(results.calls[9][2], true);
      // 003、004 和两个文件名带“原创”的视频，以及强制勾选的两个普通视频。
      assert.equal(results.originalCount, 6);
    }
    assert.deepEqual(results.searches, searches);
    assert.deepEqual(results.calls.map(r => r[0]), texts);
    assert.equal(results.calls[2][1], true);
    if (platform === 'weixin') assert.equal(results.calls[2][2], true);
    console.log(platform, '已验证失焦页面、活动搜索名、话题及未匹配时的原有行为，页面隐藏状态', results.hidden);
    await other.close();
    await page.close();
  }
};
