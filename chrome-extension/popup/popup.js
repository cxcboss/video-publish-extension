class PopupController {
  constructor() {
    this.selectedPlatform = null;
    this.selectedVideos = [];
    this.videoPath = '';
    this.isPublishing = false;
    this.videos = [];
    this.loadTimeout = null;
    this.draggedItem = null;
    this.videoStatuses = [];
    this.videoRetries = [];
    this.skipConfirmIndex = -1;
    this.timerInterval = null;
    this.publishStartTime = 0;
    this.timerPlatform = '';
    this.timerVideoIndex = 0;
    this.timerTotal = 0;
    this.timerRetry = 0;
    this.timerTimeout = 120;
    this.lastQueue = null;
    this.retryQueuePollInterval = null;
    this.init();
  }

  init() {
    this.bindEvents();
    this.loadSettings();
    this.checkServerStatus();
    this.pollPublishState();
    this.listenProgress();
    this.loadLastQueueRestore();
    this.startRetryQueuePolling();
    // #19: 版本号从 manifest 动态读取，避免与 manifest 不同步
    const manifest = chrome.runtime.getManifest();
    if (manifest?.version) document.getElementById('version-text').textContent = 'v' + manifest.version;
  }

  // 本地服务地址（端口可配置，默认 3000）
  async serverBaseUrl() {
    try {
      const d = await chrome.storage.local.get('serverPort');
      const port = parseInt(d.serverPort, 10) || 3000;
      return `http://localhost:${port}`;
    } catch (_) { return 'http://localhost:3000'; }
  }

  // ========== 事件绑定 ==========

  bindEvents() {
    document.getElementById('douyin-btn').addEventListener('click', () => this.selectPlatform('douyin'));
    document.getElementById('weixin-btn').addEventListener('click', () => this.selectPlatform('weixin'));
    document.getElementById('open-douyin').addEventListener('click', () => chrome.tabs.create({ url: 'https://creator.douyin.com/creator-micro/home' }));
    document.getElementById('open-weixin').addEventListener('click', () => chrome.tabs.create({ url: 'https://channels.weixin.qq.com/platform' }));
    document.getElementById('browse-btn').addEventListener('click', () => this.chooseDirectory());
    document.getElementById('browse-local').addEventListener('click', () => {
      this.picker?.abort();
      this.showDirBrowser();
    });
    document.getElementById('refresh-btn').addEventListener('click', () => { if (this.videoPath) this.loadVideos(this.videoPath); });
    document.getElementById('publish-btn').addEventListener('click', () => this.togglePublish());

    document.getElementById('scheduled-publish').addEventListener('change', (e) => {
      document.getElementById('schedule-time-wrap').classList.toggle('hidden', !e.target.checked);
      this.updateScheduleHint();
    });
    for (const [id, key] of [['custom-topics', 'customTopics'], ['custom-activity', 'customActivity']]) {
      document.getElementById(id + '-enabled').addEventListener('change', (e) => {
        document.getElementById(id + '-wrap').classList.toggle('hidden', !e.target.checked);
        chrome.storage.local.set({ [key + 'Enabled']: e.target.checked }).catch(console.error);
      });
      document.getElementById(id).addEventListener('input', (e) => {
        chrome.storage.local.set({ [key]: e.target.value }).catch(console.error);
      });
    }
    document.getElementById('auto-retry').addEventListener('change', (e) => {
      document.getElementById('retry-options').classList.toggle('hidden', !e.target.checked);
    });
    document.getElementById('server-port').addEventListener('change', () => { this.saveSettings(); this.checkServerStatus(); });
    const restoreBtn = document.getElementById('restore-btn');
    if (restoreBtn) restoreBtn.addEventListener('click', () => this.restoreLastQueue());
    const retryBannerBtn = document.getElementById('retry-banner-btn');
    if (retryBannerBtn) retryBannerBtn.addEventListener('click', () => this.applyRetryQueue());

    const pathInput = document.getElementById('video-path');
    pathInput.addEventListener('input', (e) => {
      this.picker?.abort();
      this.videoPath = e.target.value;
      if (this.loadTimeout) clearTimeout(this.loadTimeout);
      this.loadTimeout = setTimeout(() => { if (e.target.value.trim()) this.loadVideos(e.target.value.trim()); }, 600);
    });
    pathInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') { if (this.loadTimeout) clearTimeout(this.loadTimeout); this.loadVideos(e.target.value); }
    });
  }

  // ========== 服务状态 ==========

  async checkServerStatus() {
    const dot = document.getElementById('status-dot');
    const text = document.getElementById('status-text');
    const hint = document.getElementById('server-hint');
    try {
      const base = await this.serverBaseUrl();
      const r = await fetch(`${base}/health`);
      if (r.ok) { dot.className = 'status-dot on'; text.textContent = '服务已连接'; hint.classList.add('hidden'); return; }
    } catch (_) {}
    dot.className = 'status-dot off'; text.textContent = '服务未启动'; hint.classList.remove('hidden');
  }

  // ========== 设置管理 ==========

  async loadSettings() {
    try {
      const r = await chrome.storage.local.get([
        'videoPath', 'scheduledPublish', 'scheduleTime',
        'customTopicsEnabled', 'customTopics', 'customActivityEnabled', 'customActivity',
        'autoRetry', 'maxRetries', 'timeoutSeconds', 'serverPort'
      ]);
      if (r.videoPath) { document.getElementById('video-path').value = r.videoPath; this.videoPath = r.videoPath; this.loadVideos(r.videoPath); }
      document.getElementById('custom-topics-enabled').checked = r.customTopicsEnabled === true;
      document.getElementById('custom-topics-wrap').classList.toggle('hidden', r.customTopicsEnabled !== true);
      if (typeof r.customTopics === 'string') document.getElementById('custom-topics').value = r.customTopics;
      document.getElementById('custom-activity-enabled').checked = r.customActivityEnabled === true;
      document.getElementById('custom-activity-wrap').classList.toggle('hidden', r.customActivityEnabled !== true);
      if (typeof r.customActivity === 'string') document.getElementById('custom-activity').value = r.customActivity;
      if (r.scheduledPublish) { document.getElementById('scheduled-publish').checked = true; document.getElementById('schedule-time-wrap').classList.remove('hidden'); }
      if (r.scheduleTime) document.getElementById('schedule-time').value = r.scheduleTime;
      else this.setDefaultScheduleTime();
      if (r.autoRetry !== undefined) document.getElementById('auto-retry').checked = r.autoRetry;
      else document.getElementById('auto-retry').checked = true; // 默认开启
      if (r.maxRetries) document.getElementById('max-retries').value = r.maxRetries;
      if (r.timeoutSeconds) document.getElementById('timeout-seconds').value = r.timeoutSeconds;
      if (r.serverPort) document.getElementById('server-port').value = r.serverPort;
      // 根据 auto-retry 状态显示/隐藏选项
      document.getElementById('retry-options').classList.toggle('hidden', !document.getElementById('auto-retry').checked);
    } catch (e) { console.error(e); }
  }

  setDefaultScheduleTime() {
    const n = new Date(); n.setMinutes(n.getMinutes() + 10);
    const p = v => String(v).padStart(2, '0');
    document.getElementById('schedule-time').value = `${n.getFullYear()}-${p(n.getMonth()+1)}-${p(n.getDate())}T${p(n.getHours())}:${p(n.getMinutes())}`;
  }

  async saveSettings() {
    try {
      await chrome.storage.local.set({
        videoPath: this.videoPath,
        scheduledPublish: document.getElementById('scheduled-publish').checked,
        scheduleTime: document.getElementById('schedule-time').value,
        autoRetry: document.getElementById('auto-retry').checked,
        maxRetries: parseInt(document.getElementById('max-retries').value) || 1,
        timeoutSeconds: parseInt(document.getElementById('timeout-seconds').value) || 120,
        serverPort: parseInt(document.getElementById('server-port').value) || 3000
      });
    } catch (e) { console.error(e); }
  }

  updateScheduleHint() {
    const hint = document.getElementById('schedule-hint');
    const on = document.getElementById('scheduled-publish').checked;
    hint.textContent = on
      ? (this.selectedPlatform === 'douyin' ? '抖音：调用平台原生定时发布' : '视频号：首个定时，后续延后40-88分钟')
      : '抖音：调用平台原生定时发布';
  }

  // ========== 平台选择 ==========

  selectPlatform(p) {
    this.selectedPlatform = p;
    document.querySelectorAll('.platform-btn').forEach(b => b.classList.remove('active'));
    document.getElementById(`${p}-btn`).classList.add('active');
    this.updateStatus(`已选择${p === 'douyin' ? '抖音' : '视频号'}`);
    this.updateScheduleHint();
  }

  // ========== 视频目录 ==========

  async loadVideos(path) {
    if (!path?.trim()) { this.updateStatus('请输入目录路径'); return; }
    path = path.trim();
    this.videoPath = path;
    const request = this.videoRequest = Symbol();
    this.updateStatus('加载中...');
    try {
      const base = await this.serverBaseUrl();
      const r = await fetch(`${base}/api/videos?path=${encodeURIComponent(path)}`);
      if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || r.status); }
      const d = await r.json();
      if (request !== this.videoRequest || this.videoPath !== path) return;
      if (d.videos?.length > 0) {
        const sorted = this.sortVideosByNumber(d.videos);
        this.videos = sorted;
        this.selectedVideos = [...sorted];
        this.renderVideoList(sorted);
        this.renderQueue();
        this.updateStatus(`已加载 ${sorted.length} 个视频`);
      } else {
        this.updateStatus(d.error || '未找到视频');
        this.clearList();
      }
    } catch (e) {
      if (request !== this.videoRequest || this.videoPath !== path) return;
      this.updateStatus(e.message.includes('Failed') ? '服务未连接' : `错误: ${e.message}`);
      this.clearList();
    }
  }

  sortVideosByNumber(videos) {
    if (!videos || videos.length === 0) return videos;
    const hasNum = v => /^\d+/.test(v.name);
    if (videos.every(hasNum)) return [...videos].sort((a, b) => parseInt(a.name.match(/^(\d+)/)[1]) - parseInt(b.name.match(/^(\d+)/)[1]));
    const withNum = [], withoutNum = [];
    videos.forEach(v => (hasNum(v) ? withNum : withoutNum).push(v));
    withNum.sort((a, b) => parseInt(a.name.match(/^(\d+)/)[1]) - parseInt(b.name.match(/^(\d+)/)[1]));
    return [...withNum, ...withoutNum];
  }

  clearList() {
    document.getElementById('video-list').innerHTML = '';
    this.videos = [];
    this.selectedVideos = [];
    this.renderQueue();
  }

  // #6: 转义用户可控文本（视频文件名），防止 HTML 注入
  escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  renderVideoList(videos) {
    const c = document.getElementById('video-list');
    c.innerHTML = videos.map((v, i) => `
      <div class="video-item" data-index="${i}" draggable="true">
        <input type="checkbox" id="v-${i}" checked>
        <span class="idx">${i+1}</span>
        <span class="name" title="${this.escapeHtml(v.name)}">${this.escapeHtml(v.name)}</span>
        <span class="size">${this.fmtSize(v.size)}</span>
      </div>
    `).join('');
    c.querySelectorAll('.video-item').forEach(item => {
      item.addEventListener('click', (e) => { if (e.target.tagName !== 'INPUT') item.querySelector('input').checked = !item.querySelector('input').checked; this.syncSelected(); });
      item.querySelector('input').addEventListener('change', () => this.syncSelected());
      item.addEventListener('dragstart', () => { this.draggedItem = item; item.classList.add('dragging'); });
      item.addEventListener('dragend', () => { item.classList.remove('dragging'); this.draggedItem = null; c.querySelectorAll('.video-item').forEach(i => i.classList.remove('drag-over')); });
      item.addEventListener('dragover', (e) => { e.preventDefault(); return false; });
      item.addEventListener('dragenter', () => { if (item !== this.draggedItem) item.classList.add('drag-over'); });
      item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
      item.addEventListener('drop', (e) => {
        e.stopPropagation();
        if (this.draggedItem && item !== this.draggedItem) {
          // #5: 重排 this.videos（而非仅 selectedVideos），保持 checkbox id 映射一致，
          // 否则后续 syncSelected 会把排序还原
          const vids = [...this.videos];
          const from = parseInt(this.draggedItem.dataset.index), to = parseInt(item.dataset.index);
          const [m] = vids.splice(from, 1); vids.splice(to, 0, m);
          this.videos = vids;
          this.selectedVideos = [...vids];
          this.renderVideoList(vids);
          this.renderQueue();
        }
        item.classList.remove('drag-over');
        return false;
      });
    });
  }

  syncSelected() {
    const checked = document.querySelectorAll('#video-list input:checked');
    this.selectedVideos = Array.from(checked).map(cb => this.videos[parseInt(cb.id.replace('v-', ''))]).filter(Boolean);
    this.renderQueue();
  }

  renderQueue() {
    const c = document.getElementById('publish-queue');
    const n = document.getElementById('queue-count');
    n.textContent = this.selectedVideos.length;
    if (!this.selectedVideos.length) {
      c.innerHTML = '<div style="color:var(--text-3);font-size:10px;text-align:center;padding:6px">无视频</div>';
      return;
    }
    c.innerHTML = this.selectedVideos.map((v, i) => {
      const status = this.videoStatuses[i] || 'pending';
      const isSkipped = status === 'skipped';
      const retries = this.videoRetries[i] || 0;
      const showConfirm = this.isPublishing && this.skipConfirmIndex === i;
      return `<div class="queue-item${isSkipped ? ' skipped' : ''}" data-index="${i}">
        <span class="dot ${status}"></span>
        <span class="queue-name">${i+1}. ${this.escapeHtml(v.name)}</span>
        ${retries > 0 ? `<span class="queue-retry">重试${retries}次</span>` : ''}
        ${isSkipped ? '<span class="queue-status">已跳过</span>' : ''}
        ${status === 'unpublished' ? '<span class="queue-status">未发布</span>' : ''}
        ${showConfirm ? `<span class="skip-inline">
          <button class="skip-yes" data-skip="${i}">跳过</button>
          <button class="skip-no" data-cancel="${i}">取消</button>
        </span>` : ''}
      </div>`;
    }).join('');

    c.querySelectorAll('.skip-yes').forEach(btn => {
      btn.addEventListener('click', (e) => { e.stopPropagation(); this.confirmSkip(parseInt(btn.dataset.skip)); });
    });
    c.querySelectorAll('.skip-no').forEach(btn => {
      btn.addEventListener('click', (e) => { e.stopPropagation(); this.skipConfirmIndex = -1; this.renderQueue(); });
    });

    // 跳过功能暂时隐藏
    // if (this.isPublishing) {
    //   c.querySelectorAll('.queue-item').forEach(item => {
    //     const idx = parseInt(item.dataset.index);
    //     if (this.videoStatuses[idx] === 'pending') {
    //       item.style.cursor = 'pointer';
    //       item.addEventListener('click', () => this.showSkipConfirm(idx));
    //     }
    //   });
    // }
  }

  showSkipConfirm(index) {
    if (this.videoStatuses[index] !== 'pending') return;
    this.skipConfirmIndex = this.skipConfirmIndex === index ? -1 : index;
    this.renderQueue();
  }

  async confirmSkip(index) {
    const videoName = this.selectedVideos[index]?.name;
    // ★ 写入 storage：只记录视频名，不修改数组
    try {
      const data = await chrome.storage.local.get('_vpe_skip_names');
      const arr = data['_vpe_skip_names'] || [];
      if (!arr.includes(videoName)) arr.push(videoName);
      await chrome.storage.local.set({ '_vpe_skip_names': arr });
    } catch (_) {}
    // 标记状态为 skipped（不从 selectedVideos 移除，保持索引对齐）
    this.videoStatuses[index] = 'skipped';
    this.skipConfirmIndex = -1;
    this.renderQueue();
    this.updateStatus(`已跳过: ${videoName}`);
  }

  fmtSize(b) {
    if (!b) return '0B';
    if (b < 1024) return b + 'B';
    if (b < 1048576) return (b/1024).toFixed(1) + 'K';
    if (b < 1073741824) return (b/1048576).toFixed(1) + 'M';
    return (b/1073741824).toFixed(1) + 'G';
  }

  // ========== 发布按钮 ==========

  togglePublish() {
    if (this.isPublishing) this.stopPublish();
    else this.startPublish();
  }

  setPublishButtonState(running) {
    const btn = document.getElementById('publish-btn');
    const container = document.getElementById('app-container');
    const anim = document.getElementById('publish-animation');
    this.isPublishing = running;
    if (running) {
      btn.textContent = '停止'; btn.classList.add('running');
      container.classList.add('publishing-mode');
      anim.classList.remove('hidden');
    } else {
      btn.textContent = '发布'; btn.classList.remove('running');
      container.classList.remove('publishing-mode');
      anim.classList.add('hidden');
      this.stopPublishTimer();
    }
  }

  // ========== 发布状态 ==========

  startPublishTimer(platformName, videoIndex, total, retryCount, timeoutSec) {
    this.stopPublishTimer();
    this.timerPlatform = platformName || '发布中';
    this.timerVideoIndex = videoIndex;
    this.timerTotal = total;
    this.timerRetry = retryCount || 0;
    this.timerTimeout = timeoutSec || 120;
    this.updateTimerDisplay();
    this.timerInterval = setInterval(() => this.updateTimerDisplay(), 1000);
  }

  updateTimerDisplay() {
    const elapsed = Math.floor((Date.now() - this.publishStartTime) / 1000);
    const min = Math.floor(elapsed / 60);
    const sec = elapsed % 60;
    const timer = document.getElementById('anim-timer');
    const label = document.getElementById('anim-label');
    const detail = document.getElementById('anim-detail');
    if (timer) timer.textContent = `${String(min).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
    if (label) label.textContent = `在${this.timerPlatform}发布第${this.timerVideoIndex + 1}个，共${this.timerTotal}个`;
    if (detail) detail.textContent = `超时 ${this.timerTimeout}s${this.timerRetry ? ' · 已重试 ' + this.timerRetry + ' 次' : ''}`;
  }

  stopPublishTimer() {
    if (this.timerInterval) { clearInterval(this.timerInterval); this.timerInterval = null; }
  }

  hideAnimation() {
    this.stopPublishTimer();
    ['anim-label', 'anim-timer', 'anim-detail'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = '';
    });
  }

  // ========== 进度 ==========

  hideProgress() {
    document.getElementById('progress-section').classList.add('hidden');
    document.getElementById('progress-fill').style.width = '0%';
  }

  updateQueueStatus(index, status) {
    this.videoStatuses[index] = status;
    this.renderQueue();
  }

  listenProgress() {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.action === 'progressUpdate') this.handleProgressUpdate(msg);
    });
  }

  handleProgressUpdate(msg) {
    if (!this.isPublishing || this.stopping) return;
    const { step, detail, current, total, videoIndex, status, done,
            platformName, totalVideos, publishStartTime, retryCount, timeoutSeconds } = msg;
    if (videoIndex !== undefined && status) this.updateQueueStatus(videoIndex, status);
    if (videoIndex !== undefined && retryCount !== undefined) {
      this.videoRetries[videoIndex] = retryCount;
      this.renderQueue();
    }

    if (step) {
      document.getElementById('progress-section').classList.remove('hidden');
      const pct = total > 0 ? Math.round((current / total) * 100) : 0;
      document.getElementById('progress-fill').style.width = pct + '%';
      document.getElementById('progress-step').textContent = step;
      document.getElementById('progress-detail').textContent = detail || `${current} / ${total}`;
    }

    if (status === 'publishing' && !done) {
      if (platformName) this.timerPlatform = platformName;
      if (videoIndex !== undefined) this.timerVideoIndex = videoIndex;
      if (totalVideos) this.timerTotal = totalVideos;
      if (retryCount !== undefined) this.timerRetry = retryCount;
      if (timeoutSeconds) this.timerTimeout = timeoutSeconds;
      if (publishStartTime) this.publishStartTime = publishStartTime;
      if (!this.timerInterval) {
        this.startPublishTimer(this.timerPlatform, this.timerVideoIndex, this.timerTotal, this.timerRetry, this.timerTimeout);
      } else {
        this.updateTimerDisplay();
      }
    }

    if (done) {
      this.finishTimer = setTimeout(() => {
        this.setPublishButtonState(false);
        this.hideProgress();
        this.hideAnimation();
        this.updateStatus('全部完成');
        this.videoStatuses = [];
        this.skipConfirmIndex = -1;
      }, 1500);
    }
  }

  // ========== 发布流程 ==========

  async startPublish() {
    this.picker?.abort();
    clearTimeout(this.finishTimer);
    if (!this.selectedPlatform) { this.updateStatus('请选择平台'); return; }
    if (!this.selectedVideos.length) { this.updateStatus('请选择视频'); return; }

    const customTopicsEnabled = document.getElementById('custom-topics-enabled').checked;
    const topicsInput = document.getElementById('custom-topics');
    const customTopics = customTopicsEnabled ? topicsInput.value : '';
    if (customTopicsEnabled && !customTopics.trim()) {
      this.updateStatus('请填写自定义话题或关闭开关');
      topicsInput.focus();
      return;
    }
    const customActivityEnabled = document.getElementById('custom-activity-enabled').checked;
    const activityInput = document.getElementById('custom-activity');
    const customActivity = customActivityEnabled ? activityInput.value.trim() : '';
    if (customActivityEnabled && !customActivity) {
      this.updateStatus('请填写活动名称或关闭开关');
      activityInput.focus();
      return;
    }

    await this.saveSettings();
    this.setPublishButtonState(true);
    this.videoStatuses = this.selectedVideos.map(() => 'pending');
    this.videoRetries = this.selectedVideos.map(() => 0);
    this.skipConfirmIndex = -1;
    this.renderQueue();

    const platformName = this.selectedPlatform === 'douyin' ? '抖音' : '视频号';
    this.publishStartTime = Date.now();
    this.timerPlatform = platformName;
    this.timerVideoIndex = 0;
    this.timerTotal = this.selectedVideos.length;
    this.timerRetry = 0;
    this.timerTimeout = parseInt(document.getElementById('timeout-seconds').value) || 120;
    this.startPublishTimer(platformName, 0, this.selectedVideos.length, 0, this.timerTimeout);

    const settings = {
      customTopicsEnabled, customTopics,
      customActivityEnabled, customActivity,
      scheduledPublish: document.getElementById('scheduled-publish').checked,
      scheduleTime: document.getElementById('schedule-time').value,
      autoRetry: document.getElementById('auto-retry').checked,
      maxRetries: parseInt(document.getElementById('max-retries').value) || 1,
      timeoutSeconds: parseInt(document.getElementById('timeout-seconds').value) || 120
    };

    try {
      const r = await chrome.runtime.sendMessage({
        action: 'startPublishFlow',
        videos: this.selectedVideos,
        settings, videoPath: this.videoPath,
        platform: this.selectedPlatform
      });
      if (!r?.success) throw new Error('启动失败');
    } catch (e) {
      this.updateStatus(`失败: ${e.message}`);
      this.setPublishButtonState(false);
      this.hideProgress();
      this.hideAnimation();
    }
  }

  async stopPublish() {
    const button = document.getElementById('publish-btn');
    this.stopping = true;
    clearTimeout(this.finishTimer);
    this.hideAnimation();
    this.hideProgress();
    button.disabled = true;
    button.textContent = '停止中';
    try {
      const result = await chrome.runtime.sendMessage({ action: 'stopPublish' });
      if (!result?.success) throw new Error();
      this.setPublishButtonState(false);
      this.hideProgress();
      this.hideAnimation();
      this.updateStatus('已停止');
      this.skipConfirmIndex = -1;
      // 下一次手动开始时，不再选中已成功和可能已提交的视频。
      const exclude = new Set(result.completed);
      if (result.submitted) exclude.add(result.unpublished);
      this.videos.forEach((video, i) => {
        const cb = document.getElementById(`v-${i}`);
        if (cb && exclude.has(video.name)) cb.checked = false;
      });
      this.syncSelected();
      this.videoStatuses = this.selectedVideos.map(v => v.name === result.unpublished ? 'unpublished' : 'pending');
      this.videoRetries = [];
      this.renderQueue();
      await this.loadLastQueueRestore();
    } catch (_) {
      button.textContent = '停止';
      this.updateStatus('未确认停止，请检查发布页面');
    } finally {
      this.stopping = false;
      button.disabled = false;
    }
  }

  async pollPublishState() {
    setInterval(async () => {
      try {
        const s = await chrome.runtime.sendMessage({ action: 'getPublishState' });
        if (this.stopping) return;
        if (s?.isPublishing && !this.isPublishing) this.setPublishButtonState(true);
        else if (!s?.isPublishing && this.isPublishing) { this.setPublishButtonState(false); this.hideProgress(); this.hideAnimation(); }
      } catch (_) {}
    }, 2000);
  }

  updateStatus(t) { document.getElementById('status-text').textContent = t; }

  // ========== 目录浏览器 ==========

  async chooseDirectory() {
    if (this.picker) return;
    const picker = this.picker = new AbortController();
    const button = document.getElementById('browse-btn');
    button.disabled = true;
    this.updateStatus('未弹出窗口可点「内置浏览」');
    const timeout = setTimeout(() => {
      picker.abort();
      this.showDirBrowser();
    }, 120000);
    try {
      const base = await this.serverBaseUrl();
      const response = await fetch(base + '/api/choose-directory', {
        method: 'POST', signal: picker.signal,
        headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
      if (!response.ok) throw new Error();
      const { path } = await response.json();
      if (picker.signal.aborted) return;
      if (path === null) { this.updateStatus('已取消选择'); return; }
      if (typeof path !== 'string' || !path) throw new Error();
      clearTimeout(this.loadTimeout);
      document.getElementById('video-path').value = path;
      this.loadVideos(path);
    } catch (_) {
      if (!picker.signal.aborted) {
        this.updateStatus('已切换到内置浏览');
        this.showDirBrowser();
      }
    } finally {
      clearTimeout(timeout);
      this.picker = null;
      button.disabled = false;
    }
  }

  showDirBrowser() {
    if (document.getElementById('dir-mask')) return;
    const cur = document.getElementById('video-path').value.trim() || '';
    const mask = document.createElement('div');
    mask.id = 'dir-mask'; mask.className = 'dir-modal-mask';
    mask.innerHTML = `<div class="dir-modal">
      <div class="dir-modal-head"><span>选择目录</span><button id="dir-close">✕</button></div>
      <div class="dir-modal-path" id="dir-path"></div>
      <div class="dir-modal-list" id="dir-list"></div>
      <div class="dir-modal-foot"><button id="dir-ok">选择此目录</button></div>
    </div>`;
    document.body.appendChild(mask);
    mask.querySelector('#dir-close').onclick = () => mask.remove();
    mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
    mask.querySelector('#dir-ok').onclick = () => {
      const p = mask.dataset.path || '';
      if (p) { document.getElementById('video-path').value = p; this.videoPath = p; this.loadVideos(p); }
      mask.remove();
    };
    this.loadDir(mask, cur || '/');
  }

  async loadDir(mask, dir) {
    const list = mask.querySelector('#dir-list');
    const pathEl = mask.querySelector('#dir-path');
    pathEl.textContent = dir; mask.dataset.path = dir;
    list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-3)">加载中...</div>';
    try {
      const base = await this.serverBaseUrl();
      const r = await fetch(`${base}/api/directories?path=${encodeURIComponent(dir)}`);
      const d = await r.json();
      const dirs = d.directories || [];
      let html = '';
      if (dir !== '/' && dir !== d.parentPath) {
        const parent = d.parentPath || dir.split('/').slice(0, -1).join('/') || '/';
        html += `<div class="dir-item up" data-path="${this.escapeHtml(parent)}"><span class="arrow">▴</span>返回上级</div>`;
      }
      // 目录名/路径为用户可控文本（本地目录名可含 HTML 特殊字符），必须转义
      html += dirs.map(dd => `<div class="dir-item" data-path="${this.escapeHtml(dd.path)}"><span class="arrow">▸</span>${this.escapeHtml(dd.name)}</div>`).join('');
      list.innerHTML = html || '<div style="padding:16px;text-align:center;color:var(--text-3)">无子目录</div>';
      list.querySelectorAll('.dir-item').forEach(el => el.addEventListener('click', () => this.loadDir(mask, el.dataset.path)));
    } catch (_) { list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--dot-off)">加载失败</div>'; }
  }

  // ========== 断点恢复：上次发布队列 ==========

  async loadLastQueueRestore() {
    try {
      const data = await chrome.storage.local.get('_vpe_last_queue');
      this.lastQueue = data['_vpe_last_queue'];
      this.renderRestoreButton();
    } catch (_) {}
  }

  pendingVideos() {
    const q = this.lastQueue;
    if (!Array.isArray(q?.videos)) return [];
    return q.videos.filter(v => v.name !== q.needsReview && !['success', 'unknown'].includes(q.statuses[v.name]));
  }

  renderRestoreButton() {
    const wrap = document.getElementById('restore-wrap');
    if (!wrap) return;
    const n = this.pendingVideos().length;
    if (n > 0) {
      wrap.classList.remove('hidden');
      document.getElementById('restore-btn').textContent = `恢复上次队列（${n} 个未完成）`;
    } else {
      wrap.classList.add('hidden');
    }
  }

  async restoreLastQueue() {
    if (!this.lastQueue) return;
    const q = this.lastQueue;
    const pendingNames = new Set(this.pendingVideos().map(v => v.name));
    if (!pendingNames.size) return;
    if (q.videoPath) {
      document.getElementById('video-path').value = q.videoPath;
      this.videoPath = q.videoPath;
      await this.loadVideos(q.videoPath);
    }
    // 选中未完成的视频
    this.videos.forEach((v, i) => {
      const cb = document.getElementById(`v-${i}`);
      if (cb) cb.checked = pendingNames.has(v.name);
    });
    this.syncSelected();
    this.lastQueue = null;
    try { await chrome.storage.local.remove('_vpe_last_queue'); } catch (_) {}
    this.renderRestoreButton();
    this.updateStatus(`已恢复队列：${pendingNames.size} 个未完成视频`);
  }

  // ========== 历史页重发队列接入 ==========

  startRetryQueuePolling() {
    this.stopRetryQueuePolling();
    this.retryQueuePollInterval = setInterval(() => this.pollRetryQueue(), 5000);
    this.pollRetryQueue();
  }

  stopRetryQueuePolling() {
    if (this.retryQueuePollInterval) { clearInterval(this.retryQueuePollInterval); this.retryQueuePollInterval = null; }
  }

  async pollRetryQueue() {
    try {
      const base = await this.serverBaseUrl();
      const r = await fetch(`${base}/api/retry-queue`);
      if (!r.ok) return;
      const d = await r.json();
      const items = d.items || [];
      const banner = document.getElementById('retry-banner');
      if (banner) {
        if (items.length > 0) {
          banner.classList.remove('hidden');
          document.getElementById('retry-banner-count').textContent = items.length;
        } else {
          banner.classList.add('hidden');
        }
      }
    } catch (_) {}
  }

  async applyRetryQueue() {
    try {
      const base = await this.serverBaseUrl();
      const r = await fetch(`${base}/api/retry-queue`);
      const d = await r.json();
      const items = d.items || [];
      if (!items.length) return;
      const path = items[0].videoPath;
      const batch = items.filter(item => item.videoPath === path);
      const names = new Set(batch.map(item => item.videoName));
      document.getElementById('video-path').value = path;
      this.videoPath = path;
      await this.loadVideos(path);
      if (this.videoPath !== path) return;
      this.videos.forEach((v, i) => {
        const cb = document.getElementById(`v-${i}`);
        if (cb) cb.checked = names.has(v.name);
      });
      this.syncSelected();
      const selected = new Set(this.selectedVideos.map(video => video.name));
      const imported = batch.filter(item => selected.has(item.videoName));
      if (!imported.length) {
        this.updateStatus('未找到对应视频，已保留重发队列，请检查目录');
        return;
      }
      // 旧版服务只支持全部清空，部分导入时必须保留队列。
      if (d.supportsPartialDelete || imported.length === items.length) {
        const options = { method: 'DELETE' };
        if (d.supportsPartialDelete) {
          options.headers = { 'Content-Type': 'application/json' };
          options.body = JSON.stringify({ items: imported });
        }
        const result = await fetch(`${base}/api/retry-queue`, options);
        if (!result.ok) throw new Error('移除已导入条目失败');
      }
      this.pollRetryQueue();
      this.updateStatus(`已从历史页导入 ${imported.length} 个待重发视频`);
    } catch (e) {
      this.updateStatus('导入重发队列失败');
    }
  }
}

document.addEventListener('DOMContentLoaded', () => new PopupController());
