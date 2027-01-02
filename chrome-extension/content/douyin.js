/**
 * 抖音发布助手 - Content Script
 *
 * 负责在抖音创作者平台 (creator.douyin.com) 自动发布视频：
 * 1. 接收 background 的发布命令
 * 2. 上传视频文件（DataTransfer API 注入 input[type="file"]）
 * 3. 填写定时发布、星图任务、话题标签等表单（条件轮询 + 一次性输入防竞态）
 * 4. 确认发布按钮非禁用并向 background 申请提交锁后点击发布，验证发布结果
 *
 * 关键技术点：
 * - React 合成事件：Chrome Isolated World 无法访问页面 __reactFiber$，统一派发完整 PointerEvent/MouseEvent 序列
 * - React 受控输入框：通过原生 HTMLInputElement.prototype.value setter 一次性写入完整值并仅触发 1 次 input 事件，防止旧搜索响应覆盖新结果
 * - React 懒加载：星图任务区域在页面底部，需渐进式滚动触发渲染
 * - contenteditable 填写：使用 document.execCommand('insertText') 触发编辑器内部状态同步
 */
class DouyinPublisher {
  constructor() {
    this.isReady = false;
    this.aborted = false;
    this.abortCheckInterval = null;
    this.overrides = {}; // 平台改版应急：storage.selectorOverrides.douyin 覆盖默认选择器
    this.init();
  }

  /**
   * 统一日志前缀（含插件版本号，兼容无 constructor 调用的测试桩实例）
   */
  logPrefix() {
    const ver = (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || '';
    return ver ? `[抖音发布助手 v${ver}]` : '[抖音发布助手]';
  }

  /**
   * 判断按钮是否处于禁用态（兼容原生 disabled、aria-disabled 与 Semi/AntD 自定义禁用类）
   */
  isButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return true;
    const cls = typeof btn.className === 'string' ? btn.className : (btn.getAttribute?.('class') || '');
    const hasDisabledToken = btn.classList
      ? btn.classList.contains('disabled')
      : /(?:^|\s)disabled(?:\s|$)/.test(cls);
    return hasDisabledToken ||
           cls.includes('semi-button-disabled') ||
           cls.includes('ant-btn-disabled') ||
           cls.includes('weui-desktop-btn_disabled') ||
           cls.includes('is-disabled') ||
           cls.includes('btn-disabled');
  }

  /**
   * 通过原生属性 setter 写入 React 受控输入框，确保只触发一次完整 input 事件避免搜索竞态
   */
  setNativeInputValue(input, value) {
    const isTextArea = typeof HTMLTextAreaElement !== 'undefined' && input instanceof HTMLTextAreaElement;
    const proto = isTextArea
      ? window.HTMLTextAreaElement?.prototype
      : window.HTMLInputElement?.prototype;
    const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    if (nativeSetter) nativeSetter.call(input, value);
    else input.value = value;
  }

  /**
   * 条件轮询等待（快网毫秒级命中，弱网耐心等待至超时，并随时响应中止信号；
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

  init() {
    this.clickedPublish = false; // 已点击发布按钮：此后拒绝中止，防止重复发布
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
        this.aborted = false;
        this.clickedPublish = false;
        this.loadSelectorOverrides();
        this.startAbortCheck();
        const videoNameCache = message.videos[0]?.name;
        this.publishSingleVideo(message.videos[0], message.settings, message.videoPath, message.videoIndex, message.totalVideos)
          .then(() => {
            this.stopAbortCheck();
            if (this.aborted) return;
            sendResponse({ success: true });
          })
          .catch(error => {
            this.stopAbortCheck();
            if (this.aborted) return;
            console.error(`${this.logPrefix()} 发布失败:`, error);
            this.notifyProgress('发布失败: ' + error.message, message.videoIndex + 1, message.totalVideos, 'error');
            // 明确失败 → 立即上报，background 按阶段决定重试或记录
            this.reportPublishDone(message.videoIndex, videoNameCache, { status: 'failed', error: error.message });
            sendResponse({ success: false, error: error.message, clicked: this.clickedPublish });
          });
        return true;
      }
      if (message.action === 'ping') {
        sendResponse({ ready: true, elementCount: document.querySelectorAll('*').length, clicked: this.clickedPublish });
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
    if (this._loginQrWatcher) { clearInterval(this._loginQrWatcher); this._loginQrWatcher = null; }
  }

  // 平台改版应急：从 storage 读取选择器覆盖配置（无 UI，高级用户手动写入）
  async loadSelectorOverrides() {
    try {
      const data = await chrome.storage.local.get('selectorOverrides');
      this.overrides = (data.selectorOverrides && data.selectorOverrides.douyin) || {};
    } catch (_) { this.overrides = {}; }
  }

  async serverBaseUrl() {
    try {
      const d = await chrome.storage.local.get('serverPort');
      const port = VPEPure.normalizeServerPort(d.serverPort, 3000);
      return `http://localhost:${port}`;
    } catch (_) { return 'http://localhost:3000'; }
  }

  async publishSingleVideo(video, settings, videoPath, videoIndex, totalVideos) {
    const idx = videoIndex + 1;
    const step = (msg) => console.log(`${this.logPrefix()} [${idx}/${totalVideos}] ${msg}`);
    step(`开始发布: ${video.name}`);

    // 步骤1: 等待页面加载
    this.notifyProgress('等待页面加载...', idx, totalVideos);
    this.reportStage('loading', videoIndex);
    await this.waitForPageReady();
    if (this.aborted) return;

    // 登录检测：若当前停留在抖音登录页（扫码登录卡片），自动抓取高清二维码回传并等待登录完成
    if (await this.checkAndHandleLoginPage()) return;
    if (this.aborted) return;

    const taskName = VPEPure.resolveTaskActivity(video, settings, 'douyin');
    const customTitle = VPEPure.resolveTaskTitle(video);
    const autoPublish = VPEPure.resolveTaskAutoPublish(video, settings);

    // 步骤2: 查找上传入口并上传视频
    this.notifyProgress('查找上传入口...', idx, totalVideos);
    const uploadInput = await this.findUploadInput();
    if (!uploadInput) {
      if (await this.checkAndHandleLoginPage()) return;
      throw new Error('未找到上传入口，请确保在正确的发布页面');
    }
    if (this.aborted) return;

    this.notifyProgress('上传视频中...', idx, totalVideos);
    let file = await this.getVideoFile(videoPath, video.name, video);
    if (!file) throw new Error('无法获取视频文件');
    if (this.aborted) return;
    const fileSize = file.size;
    const fileSizeMB = fileSize / (1024 * 1024);
    step(`视频大小: ${fileSizeMB.toFixed(1)}MB`);
    if (fileSizeMB >= 500) {
      console.warn(`${this.logPrefix()} 视频体积较大 (${fileSizeMB.toFixed(1)}MB)，可能占用较多浏览器内存`);
    }
    // 上报上传阶段 + 视频大小（background 自适应延长上传超时）
    this.reportStage('uploading', videoIndex, fileSize);

    // DataTransfer API 注入文件到 input[type="file"]（注入后及时释放大文件引用）
    let dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    uploadInput.files = dataTransfer.files;
    file = null;
    dataTransfer = null;
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));

    // 轮询等待上传完成（按视频大小自适应，超时则继续填写表单）
    this.notifyProgress('等待视频处理...', idx, totalVideos);
    const uploadOk = await this.waitForUploadComplete(VPEPure.waitSecondsForFileSize(fileSize));
    if (!uploadOk) step('上传检测超时，继续填写表单（点击发布前仍有按钮门禁兜底）...');
    if (this.aborted) return;

    // 步骤3: 定时发布（支持整批定时或单条视频独立指定 scheduledTime）
    const needSchedule = Boolean(video.scheduledTime || (settings.scheduledPublish && settings.scheduleTime));
    if (needSchedule) {
      this.notifyProgress('设置定时发布...', idx, totalVideos);
      // 保存原始定时时间用于 fallback
      if (!this._originalScheduleTime && settings.scheduleTime) {
        this._originalScheduleTime = settings.scheduleTime.replace('T', ' ');
      }
      // 优先使用任务预分配或单条指定的确定性时间（保证多视频严格递增且重试不变）
      const scheduledTime = video.scheduledTime ||
        await this.getScheduledTime(video.platformIndex ?? videoIndex, !!settings.scheduledPublish);
      const schedOk = await this.setScheduledPublish(scheduledTime);
      if (schedOk === false) {
        throw new Error('抖音定时发布时间设置失败，已中止以防立即发布');
      }
      if (this.aborted) return;
    }

    // 步骤4: 选择星图任务
    if (taskName) {
      this.notifyProgress('选择星图任务...', idx, totalVideos);
      const taskOk = await this.selectStarTask(taskName);
      step(`星图任务${taskOk ? '选择成功' : '选择失败'}`);
      await this.delay(250);
      if (this.aborted) return;
    }

    // 步骤5: 填写标题（如单条指定）与文案/话题
    this.reportStage('filling', videoIndex);
    if (customTitle) {
      this.notifyProgress('填写作品标题...', idx, totalVideos);
      const titleOk = await this.fillTitle(customTitle);
      step(`作品标题填写${titleOk ? '成功' : '未命中输入框（已继续）'}`);
      if (this.aborted) return;
    }

    const topicText = VPEPure.resolveTaskDescription(video, settings, !!taskName);
    this.notifyProgress('填写话题标签...', idx, totalVideos);
    if (!await this.fillTopics(topicText)) {
      await this.delay(350);
      const filled = await this.fillTopics(topicText);
      if (!filled && settings.customTopicsEnabled) throw new Error('未找到自定义话题输入框');
    }

    // 若为草稿待确认模式（autoPublish=false），填完后不点击发布，保留页面交由人工核对
    if (!autoPublish) {
      step('草稿确认模式：已上传并填完全部表单内容，保留页面等待人工确认发表');
      this.notifyProgress('已填好待人工确认', idx, totalVideos, 'done');
      this.reportPublishDone(videoIndex, video.name, {
        status: 'draft_ready',
        videoPath: video.videoDir || videoPath,
        scheduled: needSchedule
      });
      return;
    }

    // 步骤6: 点击发布
    await this.delay(250);
    if (this.aborted) return;
    this.notifyProgress('点击发布...', idx, totalVideos);
    const publishResult = await this.clickPublish(videoIndex);
    if (this.aborted) return;
    if (!publishResult) throw new Error('未找到可用的发布按钮');

    // 只有实际点击后才进入结果验证。
    this.clickedPublish = true;
    this.reportStage('clicked', videoIndex);

    // 步骤6.5: 验证发布结果（轮询检测成功/失败信号，最多 60 秒）
    this.notifyProgress('验证发布结果...', idx, totalVideos);
    this.reportStage('verifying', videoIndex);
    const verifyResult = await this.verifyPublishResult();
    step(`发布验证: ${verifyResult.success ? '成功' : '失败'} ${verifyResult.error}`);

    // 步骤7: 通知 background 保存发布记录（带 videoIndex 供后台校验）
    await this.delay(600);
    const status = verifyResult.success ? 'success' : (verifyResult.unknown ? 'unknown' : 'failed');
    this.reportPublishDone(videoIndex, video.name, {
      status, error: verifyResult.error || '',
      videoPath: video.videoDir || videoPath, scheduled: needSchedule
    });
  }

  async waitForPageReady() {
    if (document.readyState === 'complete') return;
    await new Promise((resolve) => {
      const done = () => resolve();
      window.addEventListener('load', done, { once: true });
      setTimeout(done, 10000);
    });
  }

  /**
   * 检查当前页面是否仍处于视频上传/转码进行中状态
   */
  isUploadInProgress() {
    const progressTexts = ['上传中', '正在上传', '转码中', '视频处理中'];
    const nodes = document.querySelectorAll('[class*="upload"], [class*="progress"], [class*="Upload"], [class*="Progress"]');
    for (const el of nodes) {
      if (!this.isElementVisible(el)) continue;
      const t = (el.textContent || '').trim();
      if (!t || t.length > 120) continue;
      if (progressTexts.some(k => t.includes(k))) return true;
      if (/\b\d{1,2}%\b/.test(t) && !t.includes('100%')) return true;
    }
    return false;
  }

  /**
   * 条件轮询等待上传完成：编辑器可见且无上传进度提示（快网毫秒级通过，弱网耐心等待并随时响应中止）
   */
  async waitForUploadComplete(maxSeconds) {
    const maxMs = Math.max(5, maxSeconds) * 1000;
    const ready = await this.waitFor(() => {
      if (this.isUploadInProgress()) return false;
      const editors = document.querySelectorAll(
        '[contenteditable="true"], textarea, [class*="editor"], [class*="Editor"], [class*="desc"], [class*="Desc"]'
      );
      for (const el of editors) {
        if (this.isElementVisible(el)) return true;
      }
      return false;
    }, { timeout: maxMs, interval: 400, label: `视频上传完成(${maxSeconds}s)` });
    return !!ready;
  }

  /**
   * 查找 file input 元素（条件等待，按优先级匹配 accept 类型）
   */
  async findUploadInput() {
    const selectors = this.overrides?.uploadInputSelectors || [
      'input[type="file"][accept*="video"]',
      'input[type="file"][accept*=".mp4"]',
      'input[type="file"][accept*=".mov"]',
      'input[type="file"]'
    ];
    return this.waitFor(() => {
      for (const selector of selectors) {
        for (const input of document.querySelectorAll(selector)) {
          if (input.type === 'file') return input;
        }
      }
      return null;
    }, { timeout: 10000, interval: 250, label: '上传入口' });
  }

  /**
   * 定位抖音登录页高清扫码二维码（基于实测：主文档内 img[aria-label="二维码"] / data:image/png;base64）
   */
  findDouyinLoginQrImage() {
    const direct = document.querySelector('img[aria-label="二维码"], img[alt="二维码"]');
    if (direct && this.isElementVisible(direct) && /^data:image\/png;base64,/i.test(direct.src || '')) {
      return direct;
    }
    const bodyText = document.body?.innerText || '';
    if (!bodyText.includes('扫码登录') && !bodyText.includes('抖音APP')) return null;
    for (const img of document.querySelectorAll('img[src^="data:image/png;base64,"]')) {
      if (!this.isElementVisible(img)) continue;
      const r = img.getBoundingClientRect();
      if (r.width >= 100 && r.height >= 100) return img;
    }
    return null;
  }

  /**
   * 检测当前是否处于抖音未登录页面；若是，直接抓取高清二维码发回 background/Agent 并持续监控 60s 自动换新，
   * 检测到登录完成（含 SPA 路由跳转）立即通知 background 恢复发布流程
   */
  async checkAndHandleLoginPage() {
    if (window.location.href.includes('/creator-micro/content/publish') && !this.findDouyinLoginQrImage()) {
      return false;
    }
    // 兼容需要先点击“扫码登录”标签页才展示二维码的情况
    if (!this.findDouyinLoginQrImage()) {
      for (const el of document.querySelectorAll('div, span, button')) {
        if (!this.isElementVisible(el)) continue;
        if ((el.textContent || '').trim() === '扫码登录') {
          el.click();
          break;
        }
      }
    }
    const qrImg = await this.waitFor(() => this.findDouyinLoginQrImage(), {
      timeout: 8000,
      interval: 250,
      maxAttempts: 35
    });
    if (!qrImg) return false;

    let lastSrc = '';
    const emitQr = (img) => {
      if (!img?.src || img.src === lastSrc) return;
      lastSrc = img.src;
      try {
        chrome.runtime.sendMessage({
          action: 'agentLoginPrompt',
          platform: 'douyin',
          mode: 'qr_code',
          message: '检测到抖音创作者平台未登录，请使用抖音 App 扫码登录，登录成功后将自动继续发布。',
          qrDataUrl: img.src
        }).catch(() => {});
      } catch (_) {}
    };

    emitQr(qrImg);
    if (this._loginQrWatcher) clearInterval(this._loginQrWatcher);
    this._loginQrWatcher = setInterval(() => {
      if (this.aborted) {
        clearInterval(this._loginQrWatcher);
        this._loginQrWatcher = null;
        return;
      }
      if (window.location.href.includes('/creator-micro/')) {
        clearInterval(this._loginQrWatcher);
        this._loginQrWatcher = null;
        try {
          chrome.runtime.sendMessage({ action: 'agentLoginCompleted', platform: 'douyin' }).catch(() => {});
        } catch (_) {}
        return;
      }
      const cur = this.findDouyinLoginQrImage();
      if (cur) emitQr(cur);
    }, 2500);
    return true;
  }

  /**
   * 填写抖音作品标题（仅当单条任务显式指定 title 时调用）
   */
  async fillTitle(title) {
    if (!title) return true;
    const selectors = [
      'input[placeholder*="填写作品标题"]',
      'input[placeholder*="作品标题"]',
      'input[placeholder*="添加作品标题"]',
      'input[placeholder*="标题"]'
    ];
    let titleInput = null;
    for (const sel of selectors) {
      for (const inp of document.querySelectorAll(sel)) {
        if (!this.isElementVisible(inp)) continue;
        const ph = (inp.placeholder || '').toLowerCase();
        if (ph.includes('搜索') || ph.includes('话题') || ph.includes('任务')) continue;
        titleInput = inp;
        break;
      }
      if (titleInput) break;
    }
    if (!titleInput) return false;
    titleInput.focus();
    await this.delay(80);
    this.setNativeInputValue(titleInput, title);
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    titleInput.dispatchEvent(new Event('change', { bubbles: true }));
    titleInput.blur();
    return true;
  }

  async getVideoFile(videoPath, videoName, video = null) {
    const fullPath = VPEPure.resolveVideoFilePath(video || { name: videoName }, videoPath);
    try {
      const base = await this.serverBaseUrl();
      const response = await fetch(`${base}/api/video/file?path=${encodeURIComponent(fullPath)}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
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
   * 查找主编辑器：选面积最大的 contenteditable，排除话题/标签输入框
   */
  findMainEditor() {
    const allEditable = document.querySelectorAll('[contenteditable="true"]');
    const candidates = [];
    for (const el of allEditable) {
      if (!this.isElementVisible(el)) continue;
      const placeholder = el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '';
      const cls = String(el.className || '');
      const isTagInput = placeholder.includes('话题') || placeholder.includes('tag') ||
                         placeholder.includes('搜索') || placeholder.includes('Tag') ||
                         cls.includes('tag') || cls.includes('Tag') ||
                         cls.includes('topic') || cls.includes('Topic');
      if (isTagInput) continue;
      const rect = el.getBoundingClientRect();
      candidates.push({ el, area: rect.width * rect.height });
    }
    candidates.sort((a, b) => b.area - a.area);
    return candidates[0]?.el || null;
  }

  // ===== 话题填写 =====

  /**
   * 查找话题/标签输入框
   * 优先匹配 placeholder 含"话题""tag""#""搜索"的元素，兜底选最小的 contenteditable
   */
  findTagInput() {
    const keywords = this.overrides?.tagInputKeywords || ['话题', 'tag', 'topic', '搜索', '#'];
    const allEditable = document.querySelectorAll('[contenteditable="true"]');
    for (const el of allEditable) {
      if (!this.isElementVisible(el)) continue;
      const cls = String(el.className || '').toLowerCase();
      const placeholder = ((el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '')).toLowerCase();
      if (keywords.some(k => placeholder.includes(k) || cls.includes(k))) {
        return el;
      }
    }
    const all = Array.from(document.querySelectorAll('[contenteditable="true"]'))
      .filter(el => this.isElementVisible(el));
    if (all.length > 1) {
      all.sort((a, b) => (a.getBoundingClientRect().width * a.getBoundingClientRect().height) -
                          (b.getBoundingClientRect().width * b.getBoundingClientRect().height));
      return all[0];
    }
    return null;
  }

  async fillTopics(topicText) {
    const tagInput = this.findTagInput();
    if (tagInput) {
      tagInput.focus();
      await this.delay(80);
      tagInput.click();
      await this.delay(80);
      document.execCommand('insertText', false, topicText + ' ');
      tagInput.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    const editor = this.findMainEditor();
    if (editor) {
      editor.focus();
      await this.delay(80);
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('insertText', false, '\n' + topicText + ' ');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    return false;
  }

  isElementVisible(element) {
    if (!element) return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' &&
           style.visibility !== 'hidden' &&
           style.opacity !== '0' &&
           element.offsetWidth > 0 &&
           element.offsetHeight > 0;
  }

  // ===== 发布按钮 =====

  /**
   * 查找页面上最优的可见发布按钮（不提前过滤禁用态，供门禁轮询使用）
   */
  findPublishButton() {
    const allButtons = document.querySelectorAll('button');
    const publishButtons = [];
    const p1Texts = this.overrides?.publishButtonTextsP1 || ['发布', '发表'];
    const p2Texts = this.overrides?.publishButtonTextsP2 || ['立即发布', '立即发表'];
    for (const btn of allButtons) {
      if (!this.isElementVisible(btn)) continue;
      const text = (btn.textContent || '').trim();
      let priority = 0;
      if (p1Texts.includes(text)) priority = 1;
      else if (p2Texts.includes(text)) priority = 2;
      else if (text.includes('发布') && !text.includes('高清') && !text.includes('定时')) priority = 3;
      else continue;
      publishButtons.push({ btn, disabled: this.isButtonDisabled(btn) ? 1 : 0, priority });
    }
    publishButtons.sort((a, b) => (a.disabled - b.disabled) || (a.priority - b.priority));
    return publishButtons[0]?.btn || null;
  }

  /**
   * 查找并点击发布按钮（带禁用态门禁等待与提交锁校验）
   */
  async clickPublish(videoIndex) {
    const existing = this.findPublishButton();
    const waitOptions = existing
      ? { timeout: 30000, interval: 300, label: '发布按钮解除禁用' }
      : { timeout: 1500, interval: 200, maxAttempts: 6, label: '查找发布按钮' };
    const button = await this.waitFor(() => {
      const btn = this.findPublishButton();
      return btn && !this.isButtonDisabled(btn) ? btn : null;
    }, waitOptions);

    if (!button || this.aborted || !button.isConnected || this.isButtonDisabled(button)) return false;
    const submitRes = await this.sendRuntimeMessage({ action: 'beginSubmit', videoIndex }, 3000);
    if (this.aborted) return false;
    if (!submitRes.ok) {
      const reason = submitRes.timedOut ? '后台提交锁响应超时(3s)' : `后台提交锁通信异常(${submitRes.error || '未知'})`;
      console.error(`${this.logPrefix()} ${reason}，中止本次点击以防卡死`);
      throw new Error(reason);
    }
    if (!submitRes.value) {
      console.warn(`${this.logPrefix()} beginSubmit 被后台明确拒绝 (granted=${submitRes.value})，停止本次提交`);
      this.aborted = true;
      return false;
    }
    button.click();
    return true;
  }

  /**
   * 验证发布结果，避免假成功
   * 明确失败信号（错误提示）→ 失败；页面跳转/成功提示 → 成功；
   * 超时未确定 → 返回 unknown（已点击发布，可能已发出，禁止重试）
   */
  async verifyPublishResult(timeoutMs = 60000) {
    const start = Date.now();
    const successTexts = ['发布成功', '已发布', '已设置定时发布', '已预约发布', '定时发布已设置', '提交成功'];
    const failTexts = ['发布失败', '发布异常', '上传失败', '发表失败', '发布不成功', '请重新提交'];
    while (Date.now() - start < timeoutMs) {
      if (this.aborted) return { success: false, error: '已中止' };
      const toasts = document.querySelectorAll('[class*="toast"], [class*="message"], [class*="dialog"], [class*="modal"], [class*="notice"], [role="alert"]');
      for (const el of toasts) {
        if (!this.isElementVisible(el)) continue;
        const t = (el.textContent || '').trim();
        if (!t || t.length > 300) continue;
        if (failTexts.some(f => t.includes(f))) {
          return { success: false, error: `页面提示: ${t.substring(0, 100)}` };
        }
        if (successTexts.some(s => t.includes(s))) {
          return { success: true, error: '' };
        }
      }
      // 页面跳转（离开发布页）= 发布成功
      if (!window.location.href.includes('/publish')) {
        return { success: true, error: '' };
      }
      await this.delay(1000);
    }
    return { success: false, error: '60秒内未检测到发布成功信号', unknown: true };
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
        action: 'douyinPublishDone',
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

  // ===== 进度通知 =====

  notifyProgress(step, current, total, status) {
    try {
      chrome.runtime.sendMessage({
        action: 'progressUpdate', step, detail: status || 'publishing',
        current, total, videoIndex: current - 1, status: status || 'publishing'
      }).catch(() => {});
    } catch (e) {}
  }

  // ===== 定时发布 =====

  /**
   * 同步实际生效（含过期顺延后）的定时时间到 background，保证历史记录准确
   */
  syncScheduledTime(scheduledTime) {
    try {
      chrome?.runtime?.sendMessage?.({
        action: 'setExpectedTimestamp',
        timestamp: null,
        scheduledTime: scheduledTime || null
      });
    } catch (_) {}
  }

  /**
   * 查找抖音定时发布日期时间输入框（仅匹配严格具备日期/时间语义的输入框，绝不误命中“选择合集/地点”等无关框）
   */
  findScheduleInputs() {
    for (const input of document.querySelectorAll('input[placeholder*="日期"], input[placeholder*="时间"], input[type="datetime-local"]')) {
      if (!this.isElementVisible(input)) continue;
      const ph = (input.placeholder || '').toLowerCase();
      if ((ph.includes('日期') && ph.includes('时间')) ||
          input.type === 'datetime-local' ||
          (input.value && /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(input.value))) {
        return { combined: input };
      }
    }
    const dateInput = Array.from(document.querySelectorAll('input[type="date"], input[placeholder*="日期"], input[placeholder*="选择日期"]'))
      .find(el => this.isElementVisible(el)) || null;
    const timeInput = Array.from(document.querySelectorAll('input[type="time"], input[placeholder*="时间"], input[placeholder*="选择时间"]'))
      .find(el => el !== dateInput && this.isElementVisible(el)) || null;
    if (dateInput || timeInput) return { dateInput, timeInput };
    return null;
  }

  /**
   * 设置定时发布：先校准过期时间 → 开启定时开关 → 条件等待输入框出现 → 写入并校验终态
   */
  async setScheduledPublish(scheduleTime) {
    const safe = VPEPure.ensureFutureScheduleTime(scheduleTime, 5);
    const effectiveStr = safe ? safe.scheduledTime : String(scheduleTime || '').replace('T', ' ');
    if (safe?.adjusted) {
      console.log(`${this.logPrefix()} 原定时时间 ${scheduleTime} 已临近或过期，自动顺延至 ${effectiveStr}`);
    }
    const parsed = VPEPure.parseDateTimeStr(effectiveStr);
    if (!parsed) {
      console.warn(`${this.logPrefix()} 无法解析定时时间:`, scheduleTime);
      return false;
    }
    const pad = n => String(n).padStart(2, '0');
    const datePart = `${parsed.year}-${pad(parsed.month)}-${pad(parsed.day)}`;
    const timePart = `${parsed.hour}:${parsed.minute}`;
    const fullDatetime = parsed.formatted;
    this.syncScheduledTime(fullDatetime);

    // 若定时发布日期/时间框尚未出现，则先点击"定时发布"开关展开
    if (!this.findScheduleInputs()) {
      let scheduleToggle = null;
      for (const el of document.querySelectorAll('*')) {
        if (!this.isElementVisible(el)) continue;
        const text = el.textContent?.trim() || '';
        if (text === '定时发布' || text === '定时' || text === '预约发布') {
          let target = el;
          for (let i = 0; i < 5; i++) {
            if (target.tagName === 'BUTTON' || target.tagName === 'LABEL' ||
                target.tagName === 'INPUT' || target.getAttribute('role') === 'switch' ||
                target.getAttribute('role') === 'checkbox' || target.onclick) {
              scheduleToggle = target; break;
            }
            target = target.parentElement;
            if (!target) break;
          }
          if (!scheduleToggle) scheduleToggle = el;
          break;
        }
      }
      if (!scheduleToggle) {
        for (const sw of document.querySelectorAll('[role="switch"], [class*="switch"], [class*="toggle"]')) {
          if (sw.textContent?.includes('定时') || sw.parentElement?.textContent?.includes('定时')) {
            scheduleToggle = sw; break;
          }
        }
      }
      if (!scheduleToggle) return false;
      scheduleToggle.click();
    }

    const inputs = await this.waitFor(() => this.findScheduleInputs(), {
      timeout: 5000,
      interval: 100,
      label: '抖音定时发布时间输入框'
    });
    if (!inputs || this.aborted) return false;

    if (inputs.combined) {
      const targetVal = inputs.combined.type === 'datetime-local' ? `${datePart}T${timePart}` : fullDatetime;
      inputs.combined.focus();
      inputs.combined.click();
      await this.delay(150);
      this.setNativeInputValue(inputs.combined, targetVal);
      inputs.combined.dispatchEvent(new Event('input', { bubbles: true }));
      inputs.combined.dispatchEvent(new Event('change', { bubbles: true }));
      inputs.combined.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      inputs.combined.blur();
      await this.delay(150);
      const actualVal = String(inputs.combined.value || '').trim();
      if (!actualVal.includes(datePart) || !actualVal.includes(timePart)) {
        console.warn(`${this.logPrefix()} 定时时间输入框写入校验未通过，期望 ${fullDatetime}，实际: ${actualVal}`);
        return false;
      }
      return true;
    }

    if (inputs.dateInput) {
      inputs.dateInput.focus();
      inputs.dateInput.click();
      await this.delay(120);
      this.setNativeInputValue(inputs.dateInput, datePart);
      inputs.dateInput.dispatchEvent(new Event('input', { bubbles: true }));
      inputs.dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (inputs.timeInput) {
      const val = inputs.timeInput.type === 'datetime-local' ? `${datePart}T${timePart}` : timePart;
      inputs.timeInput.focus();
      inputs.timeInput.click();
      await this.delay(120);
      this.setNativeInputValue(inputs.timeInput, val);
      inputs.timeInput.dispatchEvent(new Event('input', { bubbles: true }));
      inputs.timeInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await this.delay(120);
    const dateOk = !inputs.dateInput || String(inputs.dateInput.value || '').includes(datePart);
    const timeOk = !inputs.timeInput || String(inputs.timeInput.value || '').includes(timePart);
    if (!dateOk || !timeOk) {
      console.warn(`${this.logPrefix()} 分体定时输入框写入校验未通过: date=${inputs.dateInput?.value}, time=${inputs.timeInput?.value}`);
      return false;
    }
    return true;
  }

  /**
   * 从 background 获取当前任务的确定性定时时间（兜底使用本地时区格式化，绝不用 UTC toISOString）
   */
  async getScheduledTime(videoIndex, firstVideoScheduled = false) {
    const localFallback = () => this._originalScheduleTime ||
      VPEPure.formatDateTime(new Date(Date.now() + 10 * 60000));
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({
        action: 'getScheduledTime',
        videoIndex: videoIndex,
        firstVideoScheduled: firstVideoScheduled
      }, (response) => {
        if (chrome.runtime.lastError) {
          resolve(localFallback());
        } else {
          resolve((response && response.scheduledTime) || localFallback());
        }
      });
    });
  }

  // ===== 星图任务 =====

  /**
   * 从文件名解析星图任务：匹配 "小游戏-xxx" 格式，去尾"推广"
   */
  parseTaskFromName(fileName) {
    return VPEPure.parseTaskFromName(fileName);
  }

  findStarTaskButton() {
    const starTexts = this.overrides?.starTaskBtnTexts || ['请选择星图任务'];
    const direct = document.querySelector('[class*="star-btn"]');
    if (direct && this.isElementVisible(direct)) return direct;
    for (const el of document.querySelectorAll('span, div, button')) {
      if (starTexts.includes(el.textContent?.trim()) && this.isElementVisible(el)) return el;
    }
    for (const el of document.querySelectorAll('[class*="star"]')) {
      if (this.isElementVisible(el) && (el.textContent || '').includes('星图') && el.getBoundingClientRect().width > 50) {
        return el;
      }
    }
    return null;
  }

  findStarSearchInput() {
    for (const inp of document.querySelectorAll('input[type="text"], input:not([type])')) {
      if (!this.isElementVisible(inp)) continue;
      const ph = (inp.placeholder || '').toLowerCase();
      if (ph.includes('搜索') || ph.includes('任务') || ph.includes('search')) {
        return inp;
      }
    }
    return null;
  }

  isStarListLoading() {
    const loading = document.querySelector('[class*="loading"], [class*="skeleton"], [class*="spinner"]');
    return !!(loading && this.isElementVisible(loading));
  }

  findMatchingStarItem(searchTerm) {
    const excludeClass = ['semi-modal', 'modal', 'drawer', 'popover', 'popup'];
    for (const item of document.querySelectorAll('div, span, li, label')) {
      if (!this.isElementVisible(item)) continue;
      const cls = String(item.className || '').toLowerCase();
      if (excludeClass.some(ex => cls.includes(ex))) continue;
      const r = item.getBoundingClientRect();
      if (r.width < 30 || r.height < 10 || r.height > 200) continue;
      const text = (item.textContent || '').trim();
      if (!text || text.length > 150 || !text.includes(searchTerm)) continue;
      return item;
    }
    return null;
  }

  /**
   * 选择抖音星图任务（条件轮询 + 一次性输入防竞态 + 随时响应中止）
   */
  async selectStarTask(searchTerm) {
    // 步骤1: 渐进式滚动触发 React 懒加载，找到即刻停止
    let starBtn = this.findStarTaskButton();
    if (!starBtn) {
      const viewportH = window.innerHeight || 800;
      for (let round = 0; round < 10 && !starBtn; round++) {
        if (this.aborted) return false;
        const pageHeight = document.body.scrollHeight;
        window.scrollTo({ top: Math.min((round + 1) * viewportH, pageHeight), behavior: 'instant' });
        starBtn = await this.waitFor(() => this.findStarTaskButton(), {
          timeout: 300,
          interval: 80
        });
      }
    }
    if (!starBtn) {
      starBtn = await this.waitFor(() => this.findStarTaskButton(), {
        timeout: 4000,
        interval: 200,
        label: '星图任务入口按钮'
      });
    }
    if (!starBtn || this.aborted) return false;

    return this.withRetry(async () => {
      // 步骤2: 点击星图任务按钮并等待搜索弹窗就绪
      let searchInput = this.findStarSearchInput();
      if (!searchInput) {
        starBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
        await this.delay(150);
        this.reactClick(starBtn);
        searchInput = await this.waitFor(() => this.findStarSearchInput(), {
          timeout: 6000,
          interval: 120,
          label: '星图任务搜索框'
        });
      }
      if (!searchInput || this.aborted) return false;

      // 步骤3: 一次性写入完整搜索词并仅触发 1 次 input，杜绝逐字输入的旧响应竞态覆盖
      searchInput.focus();
      await this.delay(80);
      this.setNativeInputValue(searchInput, searchTerm);
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      searchInput.dispatchEvent(new Event('change', { bubbles: true }));

      // 步骤4: 等待加载结束并命中匹配项（快网数百毫秒完成，弱网最多等 10s）
      await this.delay(250);
      const matchedItem = await this.waitFor(() => {
        if (this.isStarListLoading()) return null;
        return this.findMatchingStarItem(searchTerm);
      }, { timeout: 10000, interval: 200, label: `星图任务结果(${searchTerm})` });
      if (!matchedItem || this.aborted) return false;

      // 步骤5: 在匹配行内查找并点击 radio/circle 选择控件
      let ctrl = matchedItem.querySelector(
        'input[type="radio"], input[type="checkbox"], ' +
        '[class*="radio"], [class*="circle"], [class*="check"], [class*="Radio"], [class*="Check"]'
      );
      if (!ctrl && matchedItem.previousElementSibling) {
        const prevCls = String(matchedItem.previousElementSibling.className || '').toLowerCase();
        if (prevCls.includes('radio') || prevCls.includes('circle') || prevCls.includes('check')) {
          ctrl = matchedItem.previousElementSibling;
        }
      }
      if (!ctrl && matchedItem.parentElement) {
        ctrl = matchedItem.parentElement.querySelector('input[type="radio"], [class*="radio"], [class*="circle"], [class*="Radio"]');
      }
      if (!ctrl) {
        for (const radio of document.querySelectorAll('[class*="radio"], [class*="circle"], input[type="radio"]')) {
          if (!this.isElementVisible(radio)) continue;
          const rr = radio.getBoundingClientRect();
          if (rr.width < 10 || rr.width > 80) continue;
          const container = radio.closest('[class*="item"], [class*="row"], [class*="task"], li') || radio.parentElement;
          if (container && (container.textContent || '').includes(searchTerm)) { ctrl = radio; break; }
        }
      }
      this.reactClick(ctrl || matchedItem);

      // 步骤6: 等待确认按钮可用并点击
      const confirmBtn = await this.waitFor(() => {
        for (const btn of document.querySelectorAll('button')) {
          if (!this.isElementVisible(btn) || this.isButtonDisabled(btn)) continue;
          const text = (btn.textContent || '').trim();
          if (text === '确认' || text === '确定' || text === '完成' || text.includes('确认') || text.includes('确定')) {
            return btn;
          }
        }
        return null;
      }, { timeout: 4000, interval: 100, label: '星图任务确认按钮' });

      if (confirmBtn) {
        this.reactClick(confirmBtn);
        await this.waitFor(() => !this.findStarSearchInput(), {
          timeout: 4000,
          interval: 100,
          label: '星图任务弹窗关闭'
        });
      }
      return true;
    }, { attempts: 2, retryDelay: 400, label: `星图任务(${searchTerm})` });
  }

  /**
   * 派发完整 PointerEvent + MouseEvent 序列以可靠触发 React 合成事件
   */
  reactClick(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    };
    if (typeof PointerEvent !== 'undefined') {
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
    }
    el.dispatchEvent(new MouseEvent('click', opts));
    return true;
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

const publisher = new DouyinPublisher();
