/**
 * 【视频号发布助手】
 * 
 * 此类用于自动化视频号发布流程
 * 
 * 主要功能：
 * 1. 自动上传视频文件
 * 2. 自动填写默认或自定义话题
 * 3. 按自定义名称或文件名自动选择活动
 * 4. 自动设置定时发布
 * 5. 自动声明原创
 * 6. 自动点击发布
 * 
 * 关键规则：
 * - 关闭自定义活动时，文件名包含"原创"会跳过活动选择
 * - 多视频发布：第二个及后续视频自动定时发布
 * 
 * 【警告】核心函数已标记，请勿随意修改！
 */
class WeixinPublisher {
  constructor() {
    this.isReady = false;
    this.isInIframe = window !== window.top;
    this.domReady = false;
    this.overrides = {}; // 平台改版应急：storage.selectorOverrides.weixin 覆盖默认选择器
    this.init();
  }

  randomDelay() {
    const ms = 120 + Math.floor(Math.random() * 130);
    return this.delay(ms);
  }

  /**
   * 统一日志前缀（含插件版本号，方便与同类扩展区分排查）
   */
  logPrefix() {
    const ver = (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || '';
    return ver ? `[视频号发布助手 v${ver}]` : '[视频号发布助手]';
  }

  /**
   * 获取视频号微前端 wujie-app 的 ShadowRoot
   */
  getWujieShadow() {
    const wujieApp = document.querySelector('wujie-app');
    if (wujieApp?.shadowRoot) return wujieApp.shadowRoot;
    for (const host of document.querySelectorAll('*')) {
      if (host.shadowRoot && host.shadowRoot.querySelector('.form-item, .post-activity-wrap, .post-time-wrap, input[type="file"]')) {
        return host.shadowRoot;
      }
    }
    return null;
  }

  /**
   * 判断当前 iframe 是否为视频号 Wujie 微前端的同源隐藏 JS 沙箱 iframe
   * 避坑：Wujie 会创建一个同源隐藏 iframe 执行子应用脚本，所有表单 DOM 都在顶层页面的 <wujie-app> ShadowRoot 中；
   * 若此隐藏 iframe 响应 startPublish，会在 12s 后抛出“未找到上传入口”并误杀正在上传/填表的主页面！
   */
  isIgnoredWujieSandboxFrame() {
    if (!this.isInIframe) return false;
    try {
      const fe = window.frameElement;
      if (fe) {
        const name = (fe.getAttribute('name') || '').toLowerCase();
        const cls = (typeof fe.className === 'string' ? fe.className : '').toLowerCase();
        const style = window.top?.getComputedStyle?.(fe);
        const rect = fe.getBoundingClientRect?.();
        if (name.includes('wujie') || cls.includes('wujie') ||
            fe.hasAttribute('data-wujie-flag') ||
            style?.display === 'none' || style?.visibility === 'hidden' ||
            (rect && rect.width === 0 && rect.height === 0)) {
          return true;
        }
      }
      if (window.top && window.top !== window && window.top.document?.querySelector?.('wujie-app')) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  /**
   * 判断按钮是否处于禁用态
   * 注意：视频号使用的 WeUI 按钮禁用时仅添加 weui-desktop-btn_disabled 类名，原生 btn.disabled 仍为 false；
   * 不可用 /\bdisabled\b/（会把 not-disabled 等连字符无害类名误判为禁用）。
   */
  isButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return true;
    const cls = typeof btn.className === 'string' ? btn.className : (btn.getAttribute?.('class') || '');
    const hasDisabledToken = btn.classList
      ? btn.classList.contains('disabled')
      : /(?:^|\s)disabled(?:\s|$)/.test(cls);
    return hasDisabledToken ||
           cls.includes('weui-desktop-btn_disabled') ||
           cls.includes('ant-btn-disabled') ||
           cls.includes('is-disabled') ||
           cls.includes('btn-disabled');
  }

  /**
   * 条件轮询等待（快网毫秒级通过，弱网耐心等待至超时，并随时响应中止信号；
   * 支持同步或异步 predicate，底层复用支持后台防节流的 this.delay；
   * 附带 maxAttempts 上限防止同步 mock delay 时忙等）
   */
  async waitFor(predicate, { timeout = 5000, interval = 100, maxAttempts = null, label = '' } = {}) {
    const deadline = Date.now() + timeout;
    const limit = maxAttempts ?? (Math.ceil(timeout / Math.max(interval, 1)) + 5);
    let attempts = 0;
    while (Date.now() <= deadline && attempts < limit) {
      if (this.aborted) return null;
      attempts++;
      try {
        const res = await predicate();
        if (res) return res;
      } catch (e) {
        console.debug(`${this.logPrefix()} waitFor(${label}) 异常:`, e.message);
      }
      if (Date.now() >= deadline || attempts >= limit) break;
      await this.delay(interval);
    }
    if (label) console.log(`${this.logPrefix()} 等待超时 (${timeout}ms): ${label}`);
    return null;
  }

  /**
   * 安全步骤重试封装（仅用于点击发布前的填表步骤）
   */
  async withRetry(fn, { attempts = 2, retryDelay = 300, label = '' } = {}) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (this.aborted) return false;
      try {
        const ok = await fn(attempt);
        if (ok) return true;
      } catch (e) {
        console.warn(`${this.logPrefix()} ${label} 第${attempt}次异常:`, e.message);
      }
      if (attempt < attempts && !this.aborted) {
        console.log(`${this.logPrefix()} ${label} 第${attempt}次未通过，准备重试 (${attempt + 1}/${attempts})...`);
        await this.delay(retryDelay);
      }
    }
    return false;
  }

  async serverBaseUrl() {
    try {
      const d = await chrome.storage.local.get('serverPort');
      const port = VPEPure.normalizeServerPort(d.serverPort, 3000);
      return `http://localhost:${port}`;
    } catch (_) { return 'http://localhost:3000'; }
  }

  async loadSelectorOverrides() {
    try {
      const data = await chrome.storage.local.get('selectorOverrides');
      this.overrides = (data.selectorOverrides && data.selectorOverrides.weixin) || {};
    } catch (_) { this.overrides = {}; }
  }

  init() {
    console.log(`${this.logPrefix()} 初始化中...`, this.isInIframe ? '(iframe内)' : '(主页面)');

    this.aborted = false;
    this.clickedPublish = false; // 已点击发布按钮：此后拒绝中止，防止重复发布
    this.abortCheckInterval = null;
    this.setupMutationObserver();

    // ★ storage 变化监听 — 最可靠的中止信号通道
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes['_vpe_abort'] && changes['_vpe_abort'].newValue) {
        if (this.clickedPublish) {
          console.log(`${this.logPrefix()} 已点击发布，忽略中止信号`);
        } else {
          this.aborted = true;
          console.log(`${this.logPrefix()} storage 中止信号`);
        }
      }
    });

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message.action === 'startPublish') {
        if (this.isIgnoredWujieSandboxFrame()) {
          console.log(`${this.logPrefix()} 忽略 Wujie 隐藏沙箱 iframe 中的 startPublish`);
          return false;
        }
        this.aborted = false;
        this.clickedPublish = false;
        this.loadSelectorOverrides();
        this.startAbortCheck();
        const videoNameCache = message.videos[0]?.name;
        this.handlePublish(message, sendResponse, videoNameCache);
        return true;
      }

      if (message.action === 'ping') {
        if (this.isIgnoredWujieSandboxFrame()) return false;
        const elementCount = this.getAllElements().length;
        sendResponse({
          ready: true,
          isInIframe: this.isInIframe,
          elementCount: elementCount,
          url: window.location.href,
          clicked: this.clickedPublish
        });
        return true;
      }

      if (message.action === 'abortPublish') {
        if (message.force) {
          this.aborted = true;
          this.stopAbortCheck();
          sendResponse({ aborted: true, clicked: this.clickedPublish });
          return;
        }
        if (this.clickedPublish) {
          console.log(`${this.logPrefix()} 已点击发布，拒绝中止`);
          sendResponse({ aborted: false, clicked: true });
        } else {
          this.aborted = true;
          console.log(`${this.logPrefix()} 消息中止信号`);
          sendResponse({ aborted: true });
        }
        return true;
      }
    });

    this.isReady = true;
    console.log(`${this.logPrefix()} 初始化完成`);
  }

  startAbortCheck() {
    this.stopAbortCheck();
    this.abortCheckInterval = setInterval(() => {
      if (this.aborted) {
        console.log(`${this.logPrefix()} 定时检查: 已中止`);
        this.stopAbortCheck();
      }
    }, 200);
  }

  stopAbortCheck() {
    if (this.abortCheckInterval) { clearInterval(this.abortCheckInterval); this.abortCheckInterval = null; }
  }

  setupMutationObserver() {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.addedNodes.length > 0) {
          this.domReady = true;
          break;
        }
      }
    });
    
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true
    });
  }

  async handlePublish(message, sendResponse, videoNameCache) {
    try {
      if (this.isInIframe) {
        await this.publishSingleVideo(
          message.videos[0],
          message.settings,
          message.videoPath,
          message.videoIndex,
          message.totalVideos
        );
        this.stopAbortCheck();
        if (this.aborted) return;
        sendResponse({ success: true });
      } else {
        await this.publishFromMainPage(message);
        this.stopAbortCheck();
        if (this.aborted) return;
        sendResponse({ success: true });
      }
    } catch (error) {
      this.stopAbortCheck();
      if (this.aborted) return;
      console.error(`${this.logPrefix()} 发布失败:`, error);
      this.notifyProgress('发布失败: ' + error.message, message.videoIndex + 1, message.totalVideos, 'error');
      // 明确失败 → 立即上报，background 按阶段决定重试或记录
      this.reportPublishDone(message.videoIndex, videoNameCache || message.videos[0]?.name, {
        status: 'failed', error: error.message
      });
      sendResponse({ success: false, error: error.message, clicked: this.clickedPublish });
    }
  }

  async publishFromMainPage(message) {
    await this.waitForDomReady();
    // 条件等待上传入口就绪，替代固定 3 秒盲等（快网即刻继续，弱网最多等 12 秒）
    const uploadInput = await this.waitFor(() => this.findUploadInputInDocument(), {
      timeout: 12000,
      interval: 200,
      label: '上传入口'
    });
    if (this.aborted) return;
    if (uploadInput) {
      await this.doUpload(uploadInput, message);
      return;
    }

    await this.publishSingleVideo(
      message.videos[0],
      message.settings,
      message.videoPath,
      message.videoIndex,
      message.totalVideos
    );
  }

  async waitForDomReady() {
    const ready = await this.waitFor(() => {
      const shadow = this.getWujieShadow();
      if (shadow && shadow.querySelectorAll('*').length > 10) return true;
      return this.getAllElements().length > 10;
    }, { timeout: 25000, interval: 250, label: '页面DOM就绪' });
    return !!ready;
  }

  getAllElements() {
    let all = [];
    all = all.concat(Array.from(document.querySelectorAll('*')));
    
    const iframes = document.querySelectorAll('iframe');
    for (const iframe of iframes) {
      try {
        const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
        if (iframeDoc) {
          all = all.concat(Array.from(iframeDoc.querySelectorAll('*')));
        }
      } catch (e) {}
    }
    
    return all;
  }

  parseVideoName(videoName) {
    return VPEPure.parseWeixinVideoName(videoName);
  }

  /**
   * 发布单个视频的完整流程
   *
   * 流程顺序（不可打乱）：
   * 1. 等待页面 DOM 加载完成
   * 2. 找到 file input 并上传视频文件
   * 3. 注入文件并通知页面
   * 4. 等待视频上传完成（必须等待，不可缩短）
   * 5. 填写描述文案 + 话题标签
   * 6. 设置位置为"不显示位置"
   * 7. 选择活动（如果文件名含"小游戏-xxx"）
   * 8. 全部声明原创，或按文件名中的“原创”标记判断
   * 9. 设置定时发布（如果开启）
   * 10. 点击发布
   * 11. 等待发布完成，检测页面跳转
   *
   * 每步操作都有重试机制，失败后重试最多3次
   */
  async publishSingleVideo(video, settings, videoPath, videoIndex, totalVideos) {
    const step = (msg) => console.log(`${this.logPrefix()} [${videoIndex+1}/${totalVideos}] ${msg}`);
    step(`开始发布: ${video.name}`);

    const videoInfo = this.parseVideoName(video.name);

    // ── 步骤1: 等待页面加载 ──
    step('等待页面加载...');
    this.reportStage('loading', videoIndex);
    await this.waitForDomReady();
    if (this.aborted) return;
    step('页面加载完成');

    // ── 步骤2: 查找上传入口（条件等待，快网毫秒级命中，弱网最长等 12 秒） ──
    step('查找上传入口...');
    let uploadInput = await this.waitFor(() => this.findUploadInputInDocument(), {
      timeout: 12000,
      interval: 200,
      label: '视频上传入口'
    });
    if (!uploadInput) {
      uploadInput = await this.simulateDragUpload(videoPath, video.name);
    }
    if (!uploadInput) {
      throw new Error('未找到上传入口，请确保在正确的发布页面');
    }
    step('找到上传入口');

    // ── 步骤3: 上传视频 ──
    step('获取视频文件...');
    let file = await this.getVideoFile(videoPath, video.name, video);
    if (!file) throw new Error('无法获取视频文件');
    const fileSize = file.size;
    const fileSizeMB = fileSize / (1024 * 1024);
    step(`视频文件大小: ${fileSizeMB.toFixed(1)}MB`);
    if (fileSizeMB >= 500) {
      console.warn(`${this.logPrefix()} 视频体积较大 (${fileSizeMB.toFixed(1)}MB)，可能占用较多浏览器内存`);
    }
    this.reportStage('uploading', videoIndex, fileSize);

    step('上传视频中...');
    let dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    uploadInput.files = dataTransfer.files;
    file = null;
    dataTransfer = null;
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));

    // ── 步骤4: 等待上传完成（按视频大小自适应，超时则继续填写表单） ──
    step('等待视频上传完成...');
    const uploadOk = await this.waitForUploadComplete(VPEPure.waitSecondsForFileSize(fileSize));
    if (!uploadOk) step('上传检测超时，继续填写表单...');
    if (this.aborted) return;

    this.reportStage('filling', videoIndex);
    await this.fillFormAfterUpload({ video, videoInfo, settings, videoIndex, totalVideos });
  }

  /**
   * #18: 公共填表发布流程（publishSingleVideo 与 doUpload 共用）
   * 填写话题 → 设置位置 → 选择活动 → 声明原创 → 定时发布 → 点击发布
   */
  async fillFormAfterUpload({ video, videoInfo, settings, videoIndex, totalVideos }) {
    const step = (msg) => console.log(`${this.logPrefix()} [${videoIndex+1}/${totalVideos}] ${msg}`);
    const progress = (msg) => this.notifyProgress(msg, videoIndex + 1, totalVideos, 'publishing');

    const fullDescription = VPEPure.resolveTaskDescription(video, settings, false);
    const customTitle = VPEPure.resolveTaskTitle(video);
    const autoPublish = VPEPure.resolveTaskAutoPublish(video, settings);
    if (this.aborted) return;

    // ── 填写描述（带重试） ──
    step('填写描述...');
    progress('填写描述...');
    let descOk = await this.fillDescription(fullDescription);
    if (!descOk) {
      step('描述填写失败，重试...');
      await this.delay(500);
      descOk = await this.fillDescription(fullDescription);
    }
    step(`描述填写${descOk ? '成功' : '失败'}`);
    if (this.aborted) return;

    if (!descOk && settings.customTopicsEnabled) throw new Error('未找到自定义话题输入框');

    // ── 设置位置 ──
    step('设置位置...');
    progress('设置位置...');
    const locOk = await this.setLocationNone();
    step(`位置设置${locOk ? '成功' : '失败（已跳过）'}`);
    if (this.aborted) return;

    // ── 选择活动（优先单条定制，其次批量自定义，其次文件名规则） ──
    const activityName = VPEPure.resolveTaskActivity(video, settings, 'weixin');
    if (activityName) {
      step(`选择活动: ${activityName}`);
      progress('选择活动...');
      const actOk = await this.joinActivity(activityName);
      step(`活动选择${actOk ? '成功' : '失败（未匹配到目标活动，按原有规则继续）'}`);
      if (this.aborted) return;
    } else if (videoInfo.isOriginal) {
      console.log(`${this.logPrefix()} 视频文件名包含"原创"，跳过活动选择`);
    }

    // ── 如单条任务指定了标题，在活动选择之后填写短标题，避免被活动步骤的清除兜底覆盖 ──
    if (customTitle) {
      step(`填写短标题: ${customTitle}`);
      progress('填写短标题...');
      const titleOk = await this.fillShortTitle(customTitle);
      step(`短标题填写${titleOk ? '成功' : '未命中输入框（已继续）'}`);
      if (this.aborted) return;
    }

    // ── 声明原创（支持单条布尔覆盖） ──
    if (VPEPure.resolveTaskOriginal(video, settings)) {
      step('声明原创...');
      progress('声明原创...');
      const origOk = await this.declareOriginal();
      if (!origOk) throw new Error('原创声明失败，请手动完成声明后点击发布');
      step('原创声明成功');
    }

    // ── 定时发布（支持单条指定定时时间、整批定时或多视频自动顺延） ──
    const position = video.platformIndex ?? videoIndex;
    const count = video.platformTotal ?? totalVideos;
    const needSchedule = Boolean(
      video.scheduledTime ||
      settings.scheduledPublish ||
      (count > 1 && position >= 1 && video.scheduledTime !== null)
    );
    if (needSchedule) {
      step('设置定时发布...');
      progress('设置定时发布...');
      const schedOk = await this.setScheduledPublish(position, count, settings.scheduledPublish === true, video.scheduledTime || null);
      await this.closeAllPickers();
      if (schedOk === false) {
        throw new Error('定时发布时间设置失败，已中止以防按错误时间发表');
      }
      step('定时发布设置成功');
      if (this.aborted) return;
    } else {
      this.syncExpectedTimestamp(null, null);
    }

    // ── 草稿确认模式：填完所有字段后保留页面不点击发表 ──
    if (!autoPublish) {
      step('草稿确认模式：已上传并填完全部表单内容，保留页面等待人工确认发表');
      this.notifyProgress('已填好待人工确认', videoIndex + 1, totalVideos, 'done');
      this.reportPublishDone(videoIndex, video.name, {
        status: 'draft_ready',
        videoPath: video.videoDir || '',
        scheduled: !!needSchedule
      });
      return;
    }

    // ── 点击发布 ──
    step('点击发布...');
    progress('点击发布...');
    if (this.aborted) return;
    await this.clickPublish(video.name, videoIndex, totalVideos, !!needSchedule);
    step('发布完成');
  }

  /**
   * 检测当前 wujie shadowRoot 内视频是否已上传完成
   * 避坑：旧版只查主 document 且以描述框出现为条件（主 document 永远查不到，且新版发布页未上传时描述框也可见）
   */
  isVideoUploadReadyInShadow(shadow) {
    if (!shadow) return false;
    const progressTexts = ['上传中', '转码中', '处理中', '正在上传'];
    const uploadWrap = shadow.querySelector('.post-upload-wrap, [class*="upload-wrap"], [class*="video-upload"]');
    if (uploadWrap) {
      const wrapText = (uploadWrap.textContent || '').trim();
      if (progressTexts.some(t => wrapText.includes(t)) || /\b\d{1,2}%\b/.test(wrapText)) {
        return false;
      }
    }
    const publishBtn = this.findPublishButton(shadow);
    if (publishBtn && !this.isButtonDisabled(publishBtn)) {
      return true;
    }
    const videoEl = shadow.querySelector('video');
    if (videoEl && this.isElementVisible(videoEl)) {
      return true;
    }
    const dragTip = shadow.querySelector('.ant-upload-drag .upload-tip');
    if (!dragTip || !this.isElementVisible(dragTip)) {
      const desc = shadow.querySelector('.input-editor, [contenteditable="true"]');
      if (desc && this.isElementVisible(desc)) return true;
    }
    return false;
  }

  /**
   * 动态检测视频上传是否完成
   * 快网下上传一完成立刻返回（400ms 轮询）；弱网下等待进度消失或达到 maxSeconds
   */
  async waitForUploadComplete(maxSeconds) {
    const start = Date.now();
    const maxMs = Math.max(5, maxSeconds) * 1000;
    let lastKeepAliveAt = start;
    await this.delay(400);

    const ready = await this.waitFor(() => {
      // 大视频/弱网上传超过 20 秒时定期轻量 ping 保活后台 Service Worker
      if (Date.now() - lastKeepAliveAt >= 20000) {
        lastKeepAliveAt = Date.now();
        try { chrome.runtime?.sendMessage?.({ action: 'ping' }).catch?.(() => {}); } catch (_) {}
      }
      const shadow = this.getWujieShadow();
      return this.isVideoUploadReadyInShadow(shadow);
    }, { timeout: maxMs, interval: 400, label: `视频上传完成(${maxSeconds}s)` });

    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    if (ready) {
      console.log(`${this.logPrefix()} 上传完成检测通过: ${elapsed}秒`);
      return true;
    }
    console.log(`${this.logPrefix()} 上传检测超时(${elapsed}秒)，后续点击发表前仍有按钮就绪门禁兜底`);
    return false;
  }

  findUploadInputSync() {
    const selectors = [
      'input[type="file"]',
      'input[accept*="video"]',
      'input[accept*=".mp4"]',
      'input[accept*="*"]'
    ];

    const shadow = this.getWujieShadow();
    if (shadow) {
      for (const selector of selectors) {
        const inp = shadow.querySelector(selector);
        if (inp && inp.type === 'file') return inp;
      }
    }

    for (const selector of selectors) {
      const inputs = document.querySelectorAll(selector);
      for (const input of inputs) {
        if (input.type === 'file') return input;
      }
    }

    for (const host of document.querySelectorAll('*')) {
      if (host.shadowRoot) {
        const inp = host.shadowRoot.querySelector('input[type="file"]');
        if (inp) return inp;
      }
    }
    return null;
  }

  async findUploadInputInDocument() {
    return this.findUploadInputSync();
  }

  async simulateDragUpload(videoPath, videoName) {
    const file = await this.getVideoFile(videoPath, videoName);
    if (!file) {
      return null;
    }
    
    const shadowHosts = document.querySelectorAll('*');
    for (const host of shadowHosts) {
      if (host.shadowRoot) {
        const allDivs = host.shadowRoot.querySelectorAll('div');
        
        for (const div of allDivs) {
          const text = (div.textContent || '').trim();
          
          if (text.includes('上传时长') || text.includes('大小不超过')) {
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(file);
            
            const dropEvent = new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              dataTransfer: dataTransfer
            });
            
            div.dispatchEvent(dropEvent);
            
            await this.delay(1000);
            
            const input = await this.findUploadInputInDocument();
            if (input) {
              return input;
            }
            
            const hiddenInput = host.shadowRoot.querySelector('input[type="file"]');
            if (hiddenInput) {
              const dt = new DataTransfer();
              dt.items.add(file);
              hiddenInput.files = dt.files;
              hiddenInput.dispatchEvent(new Event('change', { bubbles: true }));
              return hiddenInput;
            }
          }
        }
      }
    }
    
    return null;
  }

  async doUpload(uploadInput, message) {
    const video = message.videos[0];
    const settings = message.settings;
    const videoPath = message.videoPath;
    const videoIndex = message.videoIndex;
    const totalVideos = message.totalVideos;

    console.log(`${this.logPrefix()} 开始上传视频:`, video.name);

    const videoInfo = this.parseVideoName(video.name);

    let file = await this.getVideoFile(videoPath, video.name, video);
    if (!file) {
      throw new Error('无法获取视频文件');
    }
    const fileSize = file.size;
    const fileSizeMB = fileSize / (1024 * 1024);
    if (fileSizeMB >= 500) {
      console.warn(`${this.logPrefix()} 视频体积较大 (${fileSizeMB.toFixed(1)}MB)，可能占用较多浏览器内存`);
    }

    let dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    uploadInput.files = dataTransfer.files;
    file = null;
    dataTransfer = null;
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    this.reportStage('uploading', videoIndex, fileSize);

    // 按视频大小自适应等待上传完成（快网即刻通过，弱网耐心等待）
    await this.waitForUploadComplete(VPEPure.waitSecondsForFileSize(fileSize, 12));
    if (this.aborted) return;

    // #18: 与 publishSingleVideo 共用填表发布流程
    this.reportStage('filling', videoIndex);
    await this.fillFormAfterUpload({ video, videoInfo, settings, videoIndex, totalVideos });
  }

  async getVideoFile(videoPath, videoName, video = null) {
    const fullPath = VPEPure.resolveVideoFilePath(video || { name: videoName }, videoPath);

    try {
      const base = await this.serverBaseUrl();
      const response = await fetch(`${base}/api/video/file?path=${encodeURIComponent(fullPath)}`);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      let blob = await response.blob();
      const file = new File([blob], videoName, { type: VPEPure.mimeForName(videoName) });
      blob = null;
      return file;
    } catch (error) {
      console.error(`${this.logPrefix()} 获取视频文件失败:`, error);
      return null;
    }
  }

  /**
   * 【重要】填写视频描述/话题
   * 
   * 此函数用于在视频号发布页面填写描述内容（包含话题标签）
   * 
   * 关键逻辑：
   * 1. 使用多种选择器查找描述输入框（shadow DOM 中）
   * 2. 跳过"短标题"输入框（通过 placeholder 识别）
   * 3. 选择宽度最大的输入框作为描述输入框
   * 4. 最多重试 10 次，每次间隔 1 秒
   * 
   * 选择器列表（按优先级）：
   * - [contenteditable="true"]
   * - textarea
   * - [data-placeholder]
   * - .editor, .ql-editor
   * - [class*="editor"], [class*="Editor"]
   * - div[contenteditable]
   * 
   * 短标题识别（跳过）：
   * - placeholder 包含 "概括视频主要内容"
   * - placeholder 包含 "字数建议"
   * - placeholder 包含 "6-16个字符"
   * 
   * 【警告】不要随意修改此函数，可能导致描述无法填写！
   */
  async fillDescription(description) {
    console.log(`${this.logPrefix()} 开始填写描述，内容:`, description);
    
    for (let retry = 0; retry < 10; retry++) {
      let largestElement = null;
      let largestWidth = 0;
      
      const allShadowHosts = document.querySelectorAll('*');
      console.debug(`${this.logPrefix()} 第`, retry + 1, '次尝试，查找所有元素数量:', allShadowHosts.length);
      
      for (const host of allShadowHosts) {
        if (host.shadowRoot) {
          const selectors = [
            '[contenteditable="true"]',
            'textarea',
            '[data-placeholder]',
            '.editor',
            '.ql-editor',
            '[class*="editor"]',
            '[class*="Editor"]',
            'div[contenteditable]'
          ];
          
          for (const selector of selectors) {
            const allInputs = host.shadowRoot.querySelectorAll(selector);
            
            for (const element of allInputs) {
              const rect = element.getBoundingClientRect();
              const style = window.getComputedStyle(element);
              const isVisible = this.isElementVisible(element) && style.display !== 'none' && style.visibility !== 'hidden';
              
              console.debug(`${this.logPrefix()} 检查输入框 - selector:`, selector, 'visible:', isVisible, 'width:', rect.width, 'height:', rect.height, 'display:', style.display);
              
              if (!isVisible || rect.width === 0) {
                continue;
              }
              
              const placeholder = (element.placeholder || element.getAttribute('data-placeholder') || '').trim();
              
              if (placeholder.includes('概括视频主要内容') || 
                  placeholder.includes('填写短标题') ||
                  placeholder.includes('字数建议') ||
                  placeholder.includes('6-16个字符')) {
                console.log(`${this.logPrefix()} 跳过短标题输入框(placeholder):`, placeholder);
                continue;
              }
              
              if (rect.width > largestWidth) {
                largestWidth = rect.width;
                largestElement = element;
                console.debug(`${this.logPrefix()} 更新最大宽度输入框:`, rect.width);
              }
            }
          }
        }
      }
      
      console.log(`${this.logPrefix()} 最大宽度:`, largestWidth);
      
      if (largestElement && largestWidth > 100) {
        console.log(`${this.logPrefix()} 找到描述输入框，宽度:`, largestWidth);
        largestElement.focus();
        await this.delay(80);
        
        if (largestElement.contentEditable === 'true') {
          largestElement.innerHTML = '';
          document.execCommand('insertText', false, description);
          if (!largestElement.textContent?.trim() && description) {
            largestElement.textContent = description;
          }
        } else {
          largestElement.value = description;
        }
        
        largestElement.dispatchEvent(new Event('input', { bubbles: true }));
        largestElement.dispatchEvent(new Event('change', { bubbles: true }));

        const actual = (largestElement.contentEditable === 'true' ? largestElement.textContent : largestElement.value) || '';
        if (!description || actual.trim().length > 0) {
          console.log(`${this.logPrefix()} 描述填写完成`);
          return true;
        }
      }
      
      console.log(`${this.logPrefix()} 未找到合适的描述输入框，等待300ms后重试...`);
      await this.delay(300);
    }
    
    console.log(`${this.logPrefix()} 10次尝试后仍未找到描述输入框`);
    return false;
  }

  /**
   * 【重要】设置位置为"不显示位置"
   *
   * 避坑说明：
   * - 必须点击 .post-position-wrap 内的 .position-display-wrap 打开下拉
   *   （不能按 text === "位置" 模糊匹配，否则会点中静态表单标签 <div class="label">位置</div>）
   * - 下拉展开后点击可见的 .option-item（"不显示位置"），并验证显示文本已更新
   */
  async setLocationNone() {
    const shadow = this.getWujieShadow();
    if (!shadow) {
      console.log(`${this.logPrefix()} setLocationNone: 未找到 wujie-app shadow root`);
      return false;
    }

    const isAlreadyNone = () => {
      const display = shadow.querySelector('.post-position-wrap .position-display-wrap');
      const text = (display?.textContent || '').trim();
      return text === '不显示位置' || text === '不显示';
    };

    if (isAlreadyNone()) {
      console.log(`${this.logPrefix()} 当前位置已是"不显示位置"，直接跳过`);
      return true;
    }

    return this.withRetry(async () => {
      const posWrap = shadow.querySelector('.post-position-wrap');
      const displayWrap = posWrap?.querySelector('.position-display-wrap') ||
                          shadow.querySelector('.position-display-wrap');
      if (!displayWrap) {
        console.log(`${this.logPrefix()} 未找到位置选择器 .position-display-wrap`);
        return false;
      }

      const filterWrap = posWrap?.querySelector('.location-filter-wrap') ||
                         shadow.querySelector('.location-filter-wrap');

      if (!filterWrap || !this.isElementVisible(filterWrap)) {
        displayWrap.scrollIntoView({ behavior: 'instant', block: 'center' });
        displayWrap.click();
      }

      const openedFilter = await this.waitFor(() => {
        const fw = shadow.querySelector('.location-filter-wrap');
        return fw && this.isElementVisible(fw) ? fw : null;
      }, { timeout: 4000, interval: 80, label: '位置下拉框展开' });

      if (!openedFilter) return false;

      const noneOption = await this.waitFor(() => {
        const options = openedFilter.querySelectorAll('.option-item, .location-item');
        for (const item of options) {
          if (!this.isElementVisible(item)) continue;
          const nameEl = item.querySelector('.name');
          const text = (nameEl ? nameEl.textContent : item.textContent || '').trim();
          if (text === '不显示位置' || text === '不显示') return item;
        }
        return null;
      }, { timeout: 3000, interval: 80, label: '"不显示位置"选项' });

      if (!noneOption) return false;
      noneOption.click();

      const verified = await this.waitFor(() => {
        const fw = shadow.querySelector('.location-filter-wrap');
        const closed = !fw || !this.isElementVisible(fw);
        return isAlreadyNone() && closed;
      }, { timeout: 3000, interval: 80, label: '位置切换验证' });

      if (verified) {
        console.log(`${this.logPrefix()} 位置已设置为"不显示位置"（已验证）`);
        return true;
      }
      return false;
    }, { attempts: 2, retryDelay: 250, label: '设置不显示位置' });
  }

  /**
   * 获取活动列表项的轻量签名，用于判断搜索请求是否已刷新列表
   */
  getActivityListSignature(filterWrap) {
    if (!filterWrap) return '';
    const items = filterWrap.querySelectorAll('.activity-item, .option-item');
    return Array.from(items).slice(0, 6).map(el => (el.textContent || '').trim()).join('|');
  }

  /**
   * 按优先级在可见活动列表中匹配目标项
   * 优先级：1) 微信小游戏 + 精确名/名+推广；2) 微信小游戏 + 包含；3) 任意包含（排除不参与活动）
   */
  findBestActivityOption(listArea, activityName) {
    const itemSelectors = this.overrides?.activityItemSelectors || ['.option-item', '.activity-item'];
    const candidates = [];
    const seen = new Set();

    for (const sel of itemSelectors) {
      for (const item of listArea.querySelectorAll(sel)) {
        if (seen.has(item) || !this.isElementVisible(item)) continue;
        const text = (item.textContent || '').trim();
        if (!text || text === '不参与活动' || text === '不参加活动') continue;
        if (!text.includes(activityName)) continue;
        seen.add(item);

        const creatorText = (item.querySelector('.creator-name')?.textContent || '').trim();
        const nameText = (item.querySelector('.name')?.textContent || text).trim();
        const isMiniGame = creatorText.includes('微信小游戏') || text.includes('微信小游戏');
        const isExactName = nameText === activityName || nameText === `${activityName}推广`;

        let score = 1;
        if (isMiniGame && isExactName) score = 4;
        else if (isMiniGame) score = 3;
        else if (isExactName) score = 2;
        candidates.push({ el: item, text, score });
      }
      if (candidates.length > 0) break;
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0];
  }

  /**
   * 【重要】选择活动
   *
   * 避坑说明（v2.11.1 实测根因修复）：
   * 1. 视频号 mp-search 监听 @input 直接调用 post_search_event，无防抖且无请求竞态保护；
   *    切勿先清空派发 input 或逐字循环派发 input！单字查询耗时远长于完整词，旧响应晚到会覆盖正确结果。
   *    必须一次性写入完整关键词并仅派发 1 次 input 事件。
   * 2. 活动搜索框实际宽度约 508px，禁止使用 width < 500 兜底，否则会误选 334px 的短标题输入框。
   * 3. 结果验证必须严格包含目标 activityName，禁止用 includes('小游戏') 或无条件返回 true 放行错选。
   */
  async joinActivity(activityName) {
    console.log(`${this.logPrefix()} 开始选择活动:`, activityName);
    const shadow = this.getWujieShadow();
    if (!shadow) {
      console.log(`${this.logPrefix()} 未找到 wujie-app shadow root`);
      return false;
    }

    const isTargetSelected = () => {
      const display = shadow.querySelector('.activity-display-wrap') || shadow.querySelector('.activity-display');
      const displayText = (display?.textContent || '').trim();
      return displayText.includes(activityName) &&
             !displayText.includes('不参与') &&
             !displayText.includes('不参加');
    };

    if (isTargetSelected()) {
      console.log(`${this.logPrefix()} 目标活动已选中，直接跳过:`, activityName);
      await this.clearShortTitleInput();
      return true;
    }

    return this.withRetry(async (attempt) => {
      const activityWrap = shadow.querySelector('.activity-display-wrap') ||
                           shadow.querySelector('.activity-display');
      if (!activityWrap) {
        console.log(`${this.logPrefix()} 未找到 activity-display`);
        return false;
      }

      let filterWrap = shadow.querySelector('.activity-filter-wrap');
      if (!filterWrap || !this.isElementVisible(filterWrap)) {
        activityWrap.scrollIntoView({ behavior: 'instant', block: 'center' });
        activityWrap.click();
      }

      const searchInput = await this.waitFor(() => {
        const fw = shadow.querySelector('.activity-filter-wrap');
        if (!fw || !this.isElementVisible(fw)) return null;
        const inp = fw.querySelector('input[placeholder*="搜索活动"]') || fw.querySelector('input[type="text"]') || fw.querySelector('input');
        return inp && this.isElementVisible(inp) ? inp : null;
      }, { timeout: 5000, interval: 80, label: '活动搜索框' });

      if (!searchInput) {
        console.log(`${this.logPrefix()} 未找到可见的活动搜索框`);
        return false;
      }

      filterWrap = shadow.querySelector('.activity-filter-wrap');

      const alreadyMatched = attempt === 1 && searchInput.value === activityName
        ? this.findBestActivityOption(filterWrap, activityName)
        : null;

      let matched = alreadyMatched;
      if (!matched) {
        const beforeSig = this.getActivityListSignature(filterWrap);
        const searchStart = Date.now();
        console.log(`${this.logPrefix()} 一次性输入完整活动关键词:`, activityName);
        searchInput.focus();
        // 关键：直接赋完整值并仅触发 1 次 input，杜绝清空/逐字引发的多请求竞态覆盖
        searchInput.value = activityName;
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));

        let sawLoading = false;
        let listSettledAt = 0;

        matched = await this.waitFor(() => {
          const fw = shadow.querySelector('.activity-filter-wrap');
          if (!fw || !this.isElementVisible(fw)) return null;
          const loadingEl = fw.querySelector('.search-loading');
          const isLoading = !!(loadingEl && this.isElementVisible(loadingEl));
          if (isLoading) {
            sawLoading = true;
            listSettledAt = 0;
            return null;
          }

          const elapsed = Date.now() - searchStart;
          const curSig = this.getActivityListSignature(fw);
          const listChanged = curSig !== beforeSig;

          if (sawLoading || listChanged || elapsed >= 400) {
            const best = this.findBestActivityOption(fw, activityName);
            if (best) return best;

            if (sawLoading || (listChanged && elapsed >= 1200)) {
              if (!listSettledAt) listSettledAt = Date.now();
              if (Date.now() - listSettledAt >= 600) {
                return { notFound: true };
              }
            }
          }
          return null;
        }, { timeout: 12000, interval: 120, label: `活动搜索结果(${activityName})` });

        if (!matched || matched.notFound) {
          console.log(`${this.logPrefix()} 未搜索到匹配活动:`, activityName);
          if (this.isElementVisible(filterWrap)) activityWrap.click();
          return false;
        }
      }

      console.log(`${this.logPrefix()} 点击匹配活动:`, matched.text.substring(0, 50), `(score=${matched.score})`);
      matched.el.scrollIntoView({ behavior: 'instant', block: 'nearest' });
      matched.el.click();

      const verified = await this.waitFor(() => {
        const fw = shadow.querySelector('.activity-filter-wrap');
        const closed = !fw || !this.isElementVisible(fw);
        return isTargetSelected() && closed;
      }, { timeout: 4000, interval: 100, label: `活动选择验证(${activityName})` });

      if (verified) {
        const finalText = (shadow.querySelector('.activity-display-wrap')?.textContent || '').trim();
        console.log(`${this.logPrefix()} 活动选择验证通过:`, finalText);
        await this.clearShortTitleInput();
        return true;
      }

      const currentText = (shadow.querySelector('.activity-display-wrap')?.textContent || '').trim();
      console.log(`${this.logPrefix()} 活动选择验证失败，当前显示:`, currentText);
      if (filterWrap && this.isElementVisible(filterWrap)) activityWrap.click();
      return false;
    }, { attempts: 2, retryDelay: 400, label: `选择活动(${activityName})` });
  }

  async verifySelectedActivity(expectedActivityText) {
    console.log(`${this.logPrefix()} 核对选择的活动，期望:`, expectedActivityText);
    
    await this.delay(500);
    
    const shadowHosts = document.querySelectorAll('*');
    for (const host of shadowHosts) {
      if (host.shadowRoot) {
        const allElements = host.shadowRoot.querySelectorAll('div, span, p');
        
        for (const el of allElements) {
          const text = (el.textContent || '').trim();
          
          if (text.includes('微信小游戏 ·') && text.length < 50) {
            console.log(`${this.logPrefix()} 找到已选活动:`, text);
            
            if (text === expectedActivityText || text.includes(expectedActivityText.replace('微信小游戏 · ', ''))) {
              console.log(`${this.logPrefix()} 核对通过`);
              return true;
            } else {
              console.log(`${this.logPrefix()} 核对不通过，已选:`, text, '期望:', expectedActivityText);
              return false;
            }
          }
        }
      }
    }
    
    console.log(`${this.logPrefix()} 未找到已选活动元素`);
    return false;
  }

  /**
   * 填写视频号短标题（当单条任务显式指定 title 时调用）
   */
  async fillShortTitle(title) {
    if (!title) return true;
    const shadow = this.getWujieShadow();
    const roots = [shadow, document].filter(Boolean);
    let target = null;
    for (const root of roots) {
      for (const input of root.querySelectorAll('input[type="text"], input:not([type]), [contenteditable="true"]')) {
        if (!this.isElementVisible(input)) continue;
        const placeholder = (input.placeholder || input.getAttribute('data-placeholder') || '').trim();
        if (placeholder.includes('概括视频主要内容') ||
            placeholder.includes('填写短标题') ||
            placeholder.includes('字数建议') ||
            placeholder.includes('短标题') ||
            placeholder.includes('6-16个字符')) {
          target = input;
          break;
        }
      }
      if (target) break;
    }
    if (!target) return false;

    target.focus();
    await this.delay(80);
    if (target.contentEditable === 'true') {
      target.textContent = title;
    } else {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(target, title);
      else target.value = title;
    }
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    target.blur();
    return true;
  }

  async clearShortTitleInput() {
    console.log(`${this.logPrefix()} 尝试清除短标题输入框...`);
    
    const shadowHosts = document.querySelectorAll('*');
    for (const host of shadowHosts) {
      if (host.shadowRoot) {
        const allInputs = host.shadowRoot.querySelectorAll('input[type="text"], [contenteditable="true"]');
        
        for (const input of allInputs) {
          if (!this.isElementVisible(input)) continue;
          
          const placeholder = (input.placeholder || '').trim();
          
          if (placeholder.includes('概括视频主要内容') || 
              placeholder.includes('填写短标题') ||
              placeholder.includes('字数建议') ||
              placeholder.includes('短标题') ||
              placeholder.includes('6-16个字符')) {
            
            console.log(`${this.logPrefix()} 找到短标题输入框，清除内容`);
            
            input.focus();
            await this.delay(100);
            
            if (input.contentEditable === 'true') {
              input.innerHTML = '';
            } else {
              input.value = '';
            }
            
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            
            input.blur();
            
            console.log(`${this.logPrefix()} 短标题输入框已清除`);
            return true;
          }
        }
      }
    }
    
    return false;
  }

  /**
   * 同步期望定时时间戳与格式化时间到 background（作为 Fetch 拦截改写 effectiveTime 的安全兜底）
   */
  syncExpectedTimestamp(timestamp, scheduledTime = null) {
    try {
      chrome?.runtime?.sendMessage?.({
        action: 'setExpectedTimestamp',
        timestamp: timestamp || null,
        scheduledTime: scheduledTime || null
      });
    } catch (_) {}
  }

  /**
   * 【重要】设置定时发布
   *
   * 安全兜底机制：
   * 1. 若因视频上传耗时较长导致定时时间临近/过期，自动顺延至当前时间 +5 分钟后，防止落入禁用时段
   * 2. UI 选完日期与时间后严格校验外层输入框文本等于目标时间且无 .pub-time-err-tip 报错
   * 3. 同步写入 expectedTimestamp 到 background，在 post_create 请求阶段提供第二道 effectiveTime 兜底
   */
  async setScheduledPublish(videoIndex, totalVideos, firstVideoScheduled = false, explicitScheduledTime = null) {
    const rawScheduledTime = explicitScheduledTime || await this.getScheduledTime(videoIndex, firstVideoScheduled);
    console.log(`${this.logPrefix()} 原始计划发布时间:`, rawScheduledTime);

    if (videoIndex === 0 && rawScheduledTime) {
      this._originalScheduledTime = rawScheduledTime;
    }

    const safe = VPEPure.ensureFutureScheduleTime(rawScheduledTime, 5);
    if (!safe) {
      console.error(`${this.logPrefix()} 定时时间格式无效:`, rawScheduledTime);
      return false;
    }
    if (safe.adjusted) {
      console.log(`${this.logPrefix()} 定时时间已过或不足5分钟，已自动顺延为:`, safe.scheduledTime);
    }

    const parsed = VPEPure.parseDateTimeStr(safe.scheduledTime);
    if (!parsed) return false;

    this.syncExpectedTimestamp(parsed.timestamp, parsed.formatted);
    console.log(`${this.logPrefix()} 已同步期望定时时间戳到 background:`, parsed.formatted, parsed.timestamp);

    const shadow = this.getWujieShadow();
    if (!shadow) {
      console.log(`${this.logPrefix()} setScheduledPublish: 未找到 wujie-app shadow root`);
      return false;
    }

    return this.withRetry(async () => {
      const postTimeWrap = shadow.querySelector('.post-time-wrap');
      if (!postTimeWrap) {
        console.log(`${this.logPrefix()} 未找到 .post-time-wrap 定时发表容器`);
        return false;
      }

      const radios = Array.from(postTimeWrap.querySelectorAll('input[type="radio"]'));
      const schedRadio = radios.find(r => {
        const t = (r.closest('label')?.textContent || '').trim();
        return t === '定时' || (t.includes('定时') && !t.includes('不定时'));
      });
      if (!schedRadio) {
        console.log(`${this.logPrefix()} 未找到"定时"单选按钮`);
        return false;
      }

      if (!schedRadio.checked) {
        const label = schedRadio.closest('label') || schedRadio;
        label.scrollIntoView({ behavior: 'instant', block: 'center' });
        label.click();
      }

      const datePickerDl = await this.waitFor(() => {
        const dl = postTimeWrap.querySelector('dl.weui-desktop-picker__date-time');
        return dl && this.isElementVisible(dl) ? dl : null;
      }, { timeout: 5000, interval: 80, label: '定时发表日期选择器' });

      if (!datePickerDl) return false;

      return this.selectDateTime(
        shadow,
        parsed.year,
        parsed.month,
        parsed.day,
        parsed.hour,
        parsed.minute
      );
    }, { attempts: 2, retryDelay: 350, label: `定时发布(${parsed.formatted})` });
  }

  /**
   * 【重要】选择日期与时间（针对微信 WeUI mp-date-picker + mp-time-picker 精准适配）
   *
   * 避坑说明（v2.11.1 浏览器实测修复）：
   * 1. 日历表头年月为两个独立 <span>（如 "2027年" "01月"），必须按 (year*12+month) 翻页以支持跨年
   * 2. 跨月灰字/禁用类（weui-desktop-picker__faded / __disabled）挂在 <a> 上而非 <td> 上；
   *    且日期文本无前导零（"1"~"9"），必须用整数比对并点击 <a>
   * 3. 时/分分别位于 ol.weui-desktop-picker__time__hour 与 ol.weui-desktop-picker__time__minute，
   *    必须分列选择，避免 hour===minute 或 minute<=23 时在小时列误选
   * 4. mp-date-picker 仅在 mp-time-picker 触发 picker-hide（关闭内层时间面板）时才调用 handleTimeSelect
   *    提交时间到 postStore.effectiveTime，因此必须先关内层时间面板再关外层日期面板
   */
  async selectDateTime(shadowOrHost, year, month, day, hour, minute) {
    const shadow = shadowOrHost?.shadowRoot || shadowOrHost || this.getWujieShadow();
    if (!shadow) return false;

    const targetYear = parseInt(year, 10);
    const targetMonth = parseInt(month, 10);
    const targetDay = parseInt(day, 10);
    let targetHour = String(hour).padStart(2, '0');
    let targetMinute = String(minute).padStart(2, '0');

    const pad2 = n => String(n).padStart(2, '0');
    let expectedStr = `${targetYear}-${pad2(targetMonth)}-${pad2(targetDay)} ${targetHour}:${targetMinute}`;
    console.log(`${this.logPrefix()} 开始选择日期时间:`, expectedStr);

    const postTimeWrap = shadow.querySelector('.post-time-wrap');
    const dateDl = postTimeWrap?.querySelector('dl.weui-desktop-picker__date-time') ||
                   shadow.querySelector('dl.weui-desktop-picker__date-time');
    if (!dateDl) {
      console.log(`${this.logPrefix()} 未找到日期时间选择器 dl`);
      return false;
    }

    const dateInput = dateDl.querySelector(':scope > dt input');
    const dateIcon = dateDl.querySelector(':scope > dt .weui-desktop-picker__icon-wrap');
    const dateDd = dateDl.querySelector(':scope > dd.weui-desktop-picker__dd');
    if (!dateInput || !dateDd) return false;

    const errTipInit = postTimeWrap?.querySelector('.pub-time-err-tip');
    if (dateInput.value === expectedStr && (!errTipInit || !this.isElementVisible(errTipInit))) {
      console.log(`${this.logPrefix()} 当前定时值已精确匹配:`, expectedStr);
      return true;
    }

    // 1. 打开外层日期面板（避免先 focus 打开再 click 图标导致 toggle 关闭）
    if (!this.isElementVisible(dateDd)) {
      dateInput.scrollIntoView({ behavior: 'instant', block: 'center' });
      dateInput.focus();
      dateInput.dispatchEvent(new FocusEvent('focus', { bubbles: false }));
      const openedByFocus = await this.waitFor(() => this.isElementVisible(dateDd), { timeout: 600, interval: 60 });
      if (!openedByFocus && dateIcon) {
        dateIcon.click();
      }
    }

    const datePanelReady = await this.waitFor(() => this.isElementVisible(dateDd), {
      timeout: 4000,
      interval: 80,
      label: '日历面板展开'
    });
    if (!datePanelReady) return false;

    // 2. 按 (year, month) 精确翻页（支持跨月、跨年、往回翻月）
    for (let step = 0; step < 24; step++) {
      const curYM = this.getCurrentYearMonth(dateDd);
      if (!curYM) {
        console.log(`${this.logPrefix()} 无法解析日历当前年月`);
        return false;
      }
      const diff = VPEPure.compareYearMonth(curYM.year, curYM.month, targetYear, targetMonth);
      if (diff === 0) break;

      const navBtn = diff > 0 ? this.findNextMonthButton(dateDd) : this.findPrevMonthButton(dateDd);
      if (!navBtn || !this.isElementVisible(navBtn) || this.isButtonDisabled(navBtn)) {
        console.error(`${this.logPrefix()} 无法切换到目标月份 ${targetYear}-${pad2(targetMonth)}（可能超出平台允许范围）`);
        return false;
      }

      const prevKey = `${curYM.year}-${curYM.month}`;
      navBtn.click();
      const changed = await this.waitFor(() => {
        const next = this.getCurrentYearMonth(dateDd);
        return next && `${next.year}-${next.month}` !== prevKey;
      }, { timeout: 2000, interval: 50, label: '日历翻月' });
      if (!changed) break;
    }

    const finalYM = this.getCurrentYearMonth(dateDd);
    if (!finalYM || finalYM.year !== targetYear || finalYM.month !== targetMonth) {
      console.error(`${this.logPrefix()} 翻页后年月不匹配，当前:`, finalYM, '目标:', targetYear, targetMonth);
      return false;
    }

    // 3. 选择日期（严格跳过 weui-desktop-picker__faded 和 weui-desktop-picker__disabled，点击 <a>）
    const dayLinks = Array.from(dateDd.querySelectorAll('.weui-desktop-picker__table td a'));
    const targetDayLink = dayLinks.find(a => {
      const cls = a.className || '';
      if (cls.includes('weui-desktop-picker__faded') || cls.includes('weui-desktop-picker__disabled')) return false;
      return parseInt((a.textContent || '').trim(), 10) === targetDay;
    });

    if (!targetDayLink) {
      console.error(`${this.logPrefix()} 未找到可选日期: ${targetYear}-${pad2(targetMonth)}-${pad2(targetDay)}（可能已过期或超出最大天数）`);
      return false;
    }

    targetDayLink.click();
    await this.waitFor(() => (targetDayLink.className || '').includes('weui-desktop-picker__selected'), {
      timeout: 2000,
      interval: 50,
      label: `日期选中(${targetDay}日)`
    });

    // 4. 打开内层时间选择器（mp-time-picker）
    const timeDl = dateDd.querySelector('dl.weui-desktop-picker__time');
    const timeInput = timeDl?.querySelector(':scope > dt input');
    const timeIcon = timeDl?.querySelector(':scope > dt .weui-desktop-icon__time');
    const timeDd = timeDl?.querySelector(':scope > dd.weui-desktop-picker__dd__time');
    if (!timeDl || !timeDd) {
      console.log(`${this.logPrefix()} 未找到内层时间选择器`);
      return false;
    }

    if (!this.isElementVisible(timeDd)) {
      if (timeIcon) timeIcon.click();
      const openedByIcon = await this.waitFor(() => this.isElementVisible(timeDd), { timeout: 600, interval: 60 });
      if (!openedByIcon && timeInput) {
        timeInput.focus();
        timeInput.dispatchEvent(new FocusEvent('focus', { bubbles: false }));
      }
    }

    const timePanelReady = await this.waitFor(() => this.isElementVisible(timeDd), {
      timeout: 4000,
      interval: 80,
      label: '时分面板展开'
    });
    if (!timePanelReady) return false;

    // 5. 分列精准选择小时与分钟
    const hourOl = timeDd.querySelector('ol.weui-desktop-picker__time__hour');
    const minOl = timeDd.querySelector('ol.weui-desktop-picker__time__minute');
    if (!hourOl || !minOl) {
      console.log(`${this.logPrefix()} 未找到时/分独立列`);
      return false;
    }

    const findValidLi = (ol, val) => Array.from(ol.querySelectorAll('li')).find(li => {
      if ((li.className || '').includes('weui-desktop-picker__disabled')) return false;
      return (li.textContent || '').trim() === val;
    });

    let hourLi = findValidLi(hourOl, targetHour);
    if (!hourLi) {
      hourLi = Array.from(hourOl.querySelectorAll('li')).find(
        li => !(li.className || '').includes('weui-desktop-picker__disabled')
      );
      if (!hourLi) {
        console.error(`${this.logPrefix()} 当前日期无任何可选小时`);
        return false;
      }
      targetHour = (hourLi.textContent || '').trim();
      console.log(`${this.logPrefix()} 目标小时不可选，已安全顺延至首个可选小时:`, targetHour);
    }

    hourLi.scrollIntoView({ behavior: 'instant', block: 'center' });
    hourLi.click();
    await this.waitFor(() => (hourLi.className || '').includes('weui-desktop-picker__selected'), {
      timeout: 1500,
      interval: 40,
      label: `小时选中(${targetHour})`
    });
    await this.delay(60);

    let minLi = findValidLi(minOl, targetMinute);
    if (!minLi) {
      minLi = Array.from(minOl.querySelectorAll('li')).find(
        li => !(li.className || '').includes('weui-desktop-picker__disabled')
      );
      if (!minLi) {
        console.error(`${this.logPrefix()} 当前小时无任何可选分钟`);
        return false;
      }
      targetMinute = (minLi.textContent || '').trim();
      console.log(`${this.logPrefix()} 目标分钟不可选，已安全顺延至首个可选分钟:`, targetMinute);
    }

    minLi.scrollIntoView({ behavior: 'instant', block: 'center' });
    minLi.click();
    await this.waitFor(() => (minLi.className || '').includes('weui-desktop-picker__selected'), {
      timeout: 1500,
      interval: 40,
      label: `分钟选中(${targetMinute})`
    });

    expectedStr = `${targetYear}-${pad2(targetMonth)}-${pad2(targetDay)} ${targetHour}:${targetMinute}`;
    const updatedParsed = VPEPure.parseDateTimeStr(expectedStr);
    if (updatedParsed) this.syncExpectedTimestamp(updatedParsed.timestamp, updatedParsed.formatted);

    // 6. 关键：关闭内层时间面板触发 picker-hide → handleTimeSelect 提交时间到 postStore
    if (this.isElementVisible(timeDd)) {
      if (timeIcon) timeIcon.click();
      const timeClosed = await this.waitFor(() => !this.isElementVisible(timeDd), { timeout: 1000, interval: 50 });
      if (!timeClosed && timeInput) {
        timeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', keyCode: 9, which: 9, bubbles: true }));
        await this.waitFor(() => !this.isElementVisible(timeDd), { timeout: 1000, interval: 50 });
      }
    }

    // 7. 关闭外层日期面板并显式失焦输入框，避免光标滞留影响后续点击发表
    if (this.isElementVisible(dateDd)) {
      if (dateIcon) dateIcon.click();
      await this.waitFor(() => !this.isElementVisible(dateDd), { timeout: 1500, interval: 50 });
    }
    try { dateInput.blur(); } catch (_) {}

    // 8. 严格终态验证：外层输入框文本必须精确等于目标时间，且无报错提示
    const verified = await this.waitFor(() => {
      const val = (dateInput.value || '').trim();
      const errEl = postTimeWrap?.querySelector('.pub-time-err-tip');
      const hasErr = !!(errEl && this.isElementVisible(errEl) && errEl.textContent?.trim());
      return val === expectedStr && !hasErr;
    }, { timeout: 2500, interval: 80, label: `定时结果验证(${expectedStr})` });

    if (verified) {
      console.log(`${this.logPrefix()} 定时日期时间选择验证通过:`, dateInput.value);
      return true;
    }

    const errText = postTimeWrap?.querySelector('.pub-time-err-tip')?.textContent?.trim() || '';
    console.error(`${this.logPrefix()} 定时日期时间校验未通过: 期望="${expectedStr}", 实际="${dateInput.value}", 错误="${errText}"`);
    return false;
  }

  /**
   * 解析日历面板表头的当前年份与月份（如 "2027年" "01月"）
   */
  getCurrentYearMonth(panel) {
    const hd = panel.querySelector('.weui-desktop-picker__panel__hd') ||
               panel.querySelector('[class*="header"], [class*="title"]');
    if (hd) {
      const labels = Array.from(hd.querySelectorAll('.weui-desktop-picker__panel__label'))
        .map(el => (el.textContent || '').trim())
        .join(' ');
      const parsed = VPEPure.parsePickerYearMonth(labels || hd.textContent);
      if (parsed) return parsed;
    }
    const fallback = VPEPure.parsePickerYearMonth(panel.textContent?.slice(0, 120));
    if (fallback) return fallback;
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
  }

  getCurrentMonth(panel) {
    return this.getCurrentYearMonth(panel).month;
  }

  findNextMonthButton(panel) {
    const direct = panel.querySelector('.weui-desktop-picker__panel__hd .weui-desktop-btn__icon__right');
    if (direct) return direct;
    const selectors = [
      '.weui-desktop-btn__icon__right',
      '[class*="next"]',
      '[class*="arrow-right"]',
      'a[title*="下"]',
      'button[title*="下"]'
    ];
    for (const selector of selectors) {
      const btn = panel.querySelector(selector);
      if (btn) return btn;
    }
    return null;
  }

  findPrevMonthButton(panel) {
    const direct = panel.querySelector('.weui-desktop-picker__panel__hd .weui-desktop-btn__icon__left');
    if (direct) return direct;
    const selectors = [
      '.weui-desktop-btn__icon__left',
      '[class*="prev"]',
      '[class*="arrow-left"]',
      'a[title*="上"]',
      'button[title*="上"]'
    ];
    for (const selector of selectors) {
      const btn = panel.querySelector(selector);
      if (btn) return btn;
    }
    return null;
  }

  async getScheduledTime(videoIndex, firstVideoScheduled = false) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({
        action: 'getScheduledTime',
        videoIndex: videoIndex,
        firstVideoScheduled: firstVideoScheduled
      }, (response) => {
        if (chrome.runtime.lastError) {
          const fallbackTime = this.calculateScheduledTime(videoIndex, firstVideoScheduled);
          resolve(fallbackTime);
        } else {
          resolve((response && response.scheduledTime) || this.calculateScheduledTime(videoIndex, firstVideoScheduled));
        }
      });
    });
  }

  calculateScheduledTime(videoIndex, firstVideoScheduled = false) {
    return VPEPure.calculateScheduledTime(videoIndex, firstVideoScheduled, this._originalScheduledTime || null);
  }

  formatTimeForDisplay(date) {
    return VPEPure.formatDateTime(date);
  }

  /**
   * 查找当前可见的"原创权益"弹窗
   */
  findVisibleOriginalDialog(shadow) {
    if (!shadow) return null;
    for (const wrp of shadow.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog')) {
      if (!this.isElementVisible(wrp)) continue;
      const text = (wrp.textContent || '').trim();
      if (text.includes('原创权益') || (text.includes('原创声明须知') && wrp.querySelector('.original-proto-wrapper'))) {
        return wrp;
      }
    }
    return null;
  }

  /**
   * 准确判断当前是否已真正完成原创声明
   * 避坑：点击外层 checkbox 打开弹窗瞬间，原生 input.checked 就会变成 true（哪怕随后点取消仍为 true）；
   * 必须以 AntD 的 .ant-checkbox-checked / .ant-checkbox-wrapper-checked 且弹窗已关闭为准！
   */
  isOriginalDeclared(shadow) {
    if (!shadow) return false;
    const box = shadow.querySelector('.declare-original-checkbox');
    if (!box) return false;
    const isCheckedByClass = !!(
      box.querySelector('.ant-checkbox-checked') ||
      box.querySelector('.ant-checkbox-wrapper-checked')
    );
    const dialogOpen = !!this.findVisibleOriginalDialog(shadow);
    return isCheckedByClass && !dialogOpen;
  }

  /**
   * 关闭可能滞留的原创弹窗（失败重试前的安全清理）
   */
  async dismissOriginalDialogIfOpen(shadow) {
    const dialog = this.findVisibleOriginalDialog(shadow);
    if (!dialog) return;
    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      b => (b.textContent || '').trim() === '取消' && this.isElementVisible(b)
    ) || dialog.querySelector('.weui-desktop-dialog__close-btn');
    if (cancelBtn) {
      cancelBtn.click();
      await this.waitFor(() => !this.findVisibleOriginalDialog(shadow), { timeout: 2000, interval: 60 });
    }
  }

  /**
   * 【重要】声明原创（快速条件等待 + 真实状态校验 + 弹窗安全清理重试）
   */
  async declareOriginal() {
    console.log(`${this.logPrefix()} ========== 开始原创声明流程 ==========`);
    const shadow = this.getWujieShadow();
    if (!shadow) {
      console.log(`${this.logPrefix()} declareOriginal: 未找到 wujie-app shadow root`);
      return false;
    }

    if (this.isOriginalDeclared(shadow)) {
      console.log(`${this.logPrefix()} 原创声明已勾选（ant-checkbox-checked），直接跳过`);
      return true;
    }

    return this.withRetry(async () => {
      await this.dismissOriginalDialogIfOpen(shadow);

      const declareBox = shadow.querySelector('.declare-original-checkbox');
      const clickTarget = declareBox?.querySelector('input[type="checkbox"]') ||
                          declareBox?.querySelector('.ant-checkbox-wrapper');
      if (!declareBox || !clickTarget) {
        console.log(`${this.logPrefix()} 未找到原创声明复选框 .declare-original-checkbox`);
        return false;
      }

      declareBox.scrollIntoView({ behavior: 'instant', block: 'center' });
      clickTarget.click();

      const dialog = await this.waitFor(() => this.findVisibleOriginalDialog(shadow), {
        timeout: 5000,
        interval: 80,
        label: '原创声明弹窗'
      });

      if (!dialog) {
        if (this.isOriginalDeclared(shadow)) return true;
        console.log(`${this.logPrefix()} 未检测到原创声明弹窗`);
        return false;
      }

      const popupOk = await this.handleOriginalPopupV2(dialog, shadow);
      if (!popupOk) {
        await this.dismissOriginalDialogIfOpen(shadow);
        return false;
      }

      const verified = await this.waitFor(() => this.isOriginalDeclared(shadow), {
        timeout: 4000,
        interval: 80,
        label: '原创声明生效验证'
      });

      if (verified) {
        console.log(`${this.logPrefix()} 原创声明成功（ant-checkbox-checked 已确认）`);
        return true;
      }

      console.log(`${this.logPrefix()} 原创声明未生效，清理弹窗准备重试`);
      await this.dismissOriginalDialogIfOpen(shadow);
      return false;
    }, { attempts: 2, retryDelay: 300, label: '声明原创' });
  }

  async findOriginalCheckbox() {
    return this.isOriginalDeclared(this.getWujieShadow());
  }

  async handleOriginalPopupV2(dialog, shadow) {
    const targetDialog = dialog || this.findVisibleOriginalDialog(shadow || this.getWujieShadow());
    if (!targetDialog) return false;

    const protoWrap = await this.waitFor(() => {
      const wraps = targetDialog.querySelectorAll('.original-proto-wrapper');
      for (const w of wraps) {
        if (this.isElementVisible(w)) return w;
      }
      return null;
    }, { timeout: 4000, interval: 80, label: '原创条款复选框' });

    if (!protoWrap) {
      console.log(`${this.logPrefix()} 弹窗内未找到可见的 .original-proto-wrapper`);
      return false;
    }

    const protoCb = protoWrap.querySelector('input[type="checkbox"]');
    if (!protoCb) return false;

    const isProtoChecked = () => !!(protoWrap.querySelector('.ant-checkbox-checked') || protoCb.checked);
    if (!isProtoChecked()) {
      protoCb.click();
      await this.waitFor(isProtoChecked, { timeout: 2000, interval: 50, label: '原创条款勾选' });
    }

    const confirmBtn = await this.waitFor(() => {
      for (const btn of targetDialog.querySelectorAll('button')) {
        if ((btn.textContent || '').trim() === '声明原创' &&
            this.isElementVisible(btn) &&
            !this.isButtonDisabled(btn)) {
          return btn;
        }
      }
      return null;
    }, { timeout: 4000, interval: 60, label: '声明原创按钮变为可用' });

    if (!confirmBtn) {
      console.log(`${this.logPrefix()} "声明原创"按钮仍处于禁用态(weui-desktop-btn_disabled)`);
      return false;
    }

    confirmBtn.click();
    console.log(`${this.logPrefix()} 已点击"声明原创"确认按钮`);
    return true;
  }

  isElementVisible(element) {
    if (!element) return false;
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * 收集页面上所有可能包含发布按钮的根节点（优先 wujie shadowRoot，并兜底遍历全部 shadowRoot 与主文档）
   */
  collectSearchRoots(shadow) {
    const roots = new Set();
    const primary = shadow || this.getWujieShadow();
    if (primary) roots.add(primary);
    for (const host of document.querySelectorAll('*')) {
      if (host.shadowRoot) roots.add(host.shadowRoot);
    }
    roots.add(document);
    return Array.from(roots);
  }

  /**
   * 查找页面上最优的可见"发表/发布"按钮（优先返回可用非禁用按钮，防止前置禁用按钮遮死底部真正发表按钮）
   */
  findPublishButton(shadow) {
    const p1Texts = this.overrides?.publishButtonTextsP1 || ['发表', '发布'];
    const p2Texts = this.overrides?.publishButtonTextsP2 || ['立即发表', '立即发布'];
    const roots = this.collectSearchRoots(shadow);
    const seen = new Set();
    const publishButtons = [];

    const collectFromSelector = (selector, basePenalty) => {
      for (const root of roots) {
        for (const btn of root.querySelectorAll(selector)) {
          if (seen.has(btn) || !this.isElementVisible(btn)) continue;
          seen.add(btn);
          const text = (btn.textContent || '').trim();
          if (!text || text.length > 20) continue;
          let textPriority = 0;
          if (p1Texts.includes(text)) textPriority = 1;
          else if (p2Texts.includes(text)) textPriority = 2;
          else if ((text.includes('发表') || text.includes('发布')) && !text.includes('定时')) textPriority = 3;
          else continue;

          const disabled = this.isButtonDisabled(btn) ? 1 : 0;
          const inFormBtns = btn.closest?.('.form-btns, [class*="btn-wrap"], [class*="footer"], [class*="action"]') ? 0 : 1;
          publishButtons.push({ btn, text, disabled, textPriority: textPriority + basePenalty, inFormBtns });
        }
      }
    };

    collectFromSelector('button', 0);
    if (!publishButtons.some(item => item.disabled === 0)) {
      collectFromSelector('.weui-desktop-btn, [role="button"]', 10);
    }

    publishButtons.sort((a, b) =>
      (a.disabled - b.disabled) ||
      (a.textPriority - b.textPriority) ||
      (a.inFormBtns - b.inFormBtns)
    );
    return publishButtons[0]?.btn || null;
  }

  async clickPublish(videoName, videoIndex, totalVideos, scheduledFlag = false) {
    console.log(`${this.logPrefix()} 查找并等待发布按钮就绪...`);

    // 弱网与大视频兜底门禁：每次轮询动态获取最新 ShadowRoot，必须等待可用发表按钮出现才进入提交！
    const readyBtn = await this.waitFor(() => {
      const curShadow = this.getWujieShadow();
      const btn = this.findPublishButton(curShadow);
      return btn && !this.isButtonDisabled(btn) ? btn : null;
    }, { timeout: 60000, interval: 400, label: '发表按钮解除禁用' });

    if (this.aborted) return;

    if (readyBtn) {
      const text = (readyBtn.textContent || '').trim();
      console.log(`${this.logPrefix()} 发表按钮已就绪，准备提交:`, text);
      // 点击发表前先释放定时输入框等残留焦点
      try {
        this.getWujieShadow()?.activeElement?.blur?.();
        if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur?.();
      } catch (_) {}
      readyBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
      // 点击前短等待直接使用页面本地定时器，不经后台 waitForStep 跨进程转发，杜绝切后台挂死
      await new Promise(resolve => setTimeout(resolve, 150));

      if (this.aborted) {
        console.warn(`${this.logPrefix()} 点击发表前检测到已中止，跳过提交`);
        return;
      }
      if (!readyBtn.isConnected || this.isButtonDisabled(readyBtn)) {
        throw new Error('发布按钮暂不可用');
      }
      // 保留并发框架提交锁：使用兼容全部 Chromium 内核的回调模式 + 3 秒硬超时，绝不永久挂死
      console.log(`${this.logPrefix()} 向后台申请提交锁(beginSubmit, videoIndex=${videoIndex})...`);
      const submitRes = await this.sendRuntimeMessage({ action: 'beginSubmit', videoIndex }, 3000);
      if (this.aborted) {
        console.warn(`${this.logPrefix()} 等待提交锁期间收到中止信号，跳过点击`);
        return;
      }
      if (!submitRes.ok) {
        const reason = submitRes.timedOut ? '后台提交锁响应超时(3s)' : `后台提交锁通信异常(${submitRes.error || '未知'})`;
        console.error(`${this.logPrefix()} ${reason}，中止本次点击以防卡死`);
        throw new Error(reason);
      }
      if (!submitRes.value) {
        console.warn(`${this.logPrefix()} beginSubmit 被后台明确拒绝 (granted=${submitRes.value})，停止本次提交`);
        this.aborted = true;
        return;
      }
      readyBtn.click();
      console.log(`${this.logPrefix()} 已点击发布按钮`);

      // 进入安全边界：已实际提交发布请求，background 禁止自动重试
      this.clickedPublish = true;
      this.reportStage('clicked', videoIndex);

      this.notifyProgress('验证发布结果...', videoIndex + 1, totalVideos, 'publishing');

      const result = await this.verifyPublishAfterClick(videoIndex);
      this.reportPublishDone(videoIndex, videoName, {
        status: result.status, error: result.error, scheduled: scheduledFlag
      });

      return { success: true };
    }

    const existsBtn = this.findPublishButton(this.getWujieShadow());
    const errMsg = existsBtn
      ? '发表按钮60秒内仍处于禁用状态（可能视频尚未上传完成或表单校验未通过）'
      : '未找到发布按钮';
    console.error(this.logPrefix(), errMsg);
    // 未实际点击发布 → 仍处于安全阶段，上报失败由 background 决定重试
    this.reportPublishDone(videoIndex, videoName, { status: 'failed', error: errMsg });
    return { success: false };
  }

  /**
   * 发布后验证：轮询检测成功信号（URL 跳转 post/list / 主文档与 shadowRoot 中的成功提示文本）
   * 60 秒内无明确结果 → unknown（可能已发出，禁止重试）
   */
  async verifyPublishAfterClick(videoIndex, timeoutMs = 60000) {
    this.reportStage('verifying', videoIndex);
    const start = Date.now();
    const successTexts = ['发表成功', '发布成功', '已发布', '已提交'];
    const failTexts = ['发表失败', '发布失败', '发表异常', '请重试'];
    while (Date.now() - start < timeoutMs) {
      if (this.aborted) return { status: 'unknown', error: '已中止' };
      // URL 跳转到发布列表 = 成功
      const href = window.location.href;
      if (href.includes('/platform/post/list') || href.includes('/platform/post/publish')) {
        return { status: 'success', error: '' };
      }
      const roots = this.collectSearchRoots();
      for (const root of roots) {
        for (const el of root.querySelectorAll('[class*="toast"], [class*="message"], [class*="notice"], [role="alert"], [class*="dialog"]')) {
          if (!this.isElementVisible(el)) continue;
          const t = (el.textContent || '').trim();
          if (!t || t.length > 300) continue;
          if (failTexts.some(f => t.includes(f))) return { status: 'failed', error: `页面提示: ${t.substring(0, 100)}` };
          if (successTexts.some(s => t.includes(s))) return { status: 'success', error: '' };
        }
      }
      await this.delay(2000);
    }
    return { status: 'unknown', error: '60秒内未检测到发布结果，请人工确认' };
  }

  /**
   * 定向关闭残留的日期时间/活动/位置弹层，避免无差别点击页面上的 .close 按钮误删已挂载链接
   */
  async closeAllPickers() {
    const shadow = this.getWujieShadow();
    if (shadow) {
      const timeDd = shadow.querySelector('dl.weui-desktop-picker__time > dd.weui-desktop-picker__dd__time');
      if (timeDd && this.isElementVisible(timeDd)) {
        shadow.querySelector('dl.weui-desktop-picker__time .weui-desktop-icon__time')?.click();
        await this.delay(80);
      }
      const dateDd = shadow.querySelector('dl.weui-desktop-picker__date-time > dd.weui-desktop-picker__dd');
      if (dateDd && this.isElementVisible(dateDd)) {
        shadow.querySelector('dl.weui-desktop-picker__date-time > dt .weui-desktop-picker__icon-wrap')?.click();
        await this.delay(80);
      }
      const actFilter = shadow.querySelector('.activity-filter-wrap');
      if (actFilter && this.isElementVisible(actFilter)) {
        shadow.querySelector('.activity-display-wrap')?.click();
        await this.delay(80);
      }
      const locFilter = shadow.querySelector('.location-filter-wrap');
      if (locFilter && this.isElementVisible(locFilter)) {
        shadow.querySelector('.position-display-wrap')?.click();
        await this.delay(80);
      }
      try { shadow.activeElement?.blur?.(); } catch (_) {}
    }

    const escEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true
    });
    document.dispatchEvent(escEvent);
    await this.delay(80);
  }

  notifyProgress(step, current, total, status) {
    try {
      chrome.runtime.sendMessage({
        action: 'progressUpdate',
        step,
        detail: status || 'publishing',
        current, total,
        videoIndex: current - 1,
        status: status || 'publishing'
      }).catch(() => {});
    } catch (e) {}
  }

  // 阶段上报：background 据此重置超时定时器 / 判定安全边界
  reportStage(stage, videoIndex, videoSize) {
    try {
      chrome.runtime.sendMessage({ action: 'publishStage', stage, videoIndex, videoSize }).catch(() => {});
    } catch (_) {}
  }

  // 完成上报：status = success | failed | unknown
  // clicked 标志：是否已点击发布（true 时 background 禁止自动重试，防止重复发布）
  reportPublishDone(videoIndex, videoName, extra = {}) {
    try {
      chrome.runtime.sendMessage({
        action: 'weixinPublishDone',
        videoName,
        videoIndex,
        videoPath: extra.videoPath || '',
        scheduled: extra.scheduled || false,
        status: extra.status || 'success',
        error: extra.error || '',
        clicked: this.clickedPublish
      }).catch(() => {});
    } catch (_) {}
  }

  /**
   * 带硬超时且同时兼容回调模式与测试 Promise 桩的 runtime.sendMessage 封装，彻底杜绝无回音死等
   */
  sendRuntimeMessage(payload, timeoutMs = 3000) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => done({ ok: false, timedOut: true, value: undefined }), timeoutMs);
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
          done({ ok: false, error: 'runtime unavailable', value: undefined });
          return;
        }
        const maybePromise = chrome.runtime.sendMessage(payload, (response) => {
          const err = chrome.runtime?.lastError;
          if (err) done({ ok: false, error: err.message, value: undefined });
          else done({ ok: true, value: response });
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            (val) => done({ ok: true, value: val }),
            (err) => done({ ok: false, error: err?.message || String(err), value: undefined })
          );
        }
      } catch (err) {
        done({ ok: false, error: err?.message || String(err), value: undefined });
      }
    });
  }

  async delay(ms) {
    if (document.hidden && ms <= 5000) {
      const res = await this.sendRuntimeMessage({ action: 'waitForStep', ms }, Math.max(ms + 1500, 2000));
      if (res.ok && res.value) return;
    }
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

console.log(`[视频号发布助手 v${chrome.runtime?.getManifest?.()?.version || ''}] 脚本加载`);
const publisher = new WeixinPublisher();
