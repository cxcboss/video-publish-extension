const platformLabel = p => p === 'douyin' ? '抖音' : '视频号';
const readNumber = id => {
  const field = document.getElementById(id);
  return Math.max(+field.min, Math.min(+field.max, parseInt(field.value, 10) || +field.defaultValue));
};

class PopupController {
  constructor() {
    this.selectedPlatforms = [];
    this.taskQueue = [];
    this.excluded = new Set();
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
    this.loadSettings().then(() => this.checkServerStatus());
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
      const port = VPEPure.normalizeServerPort(d.serverPort, 3000);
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
    document.getElementById('schedule-time').addEventListener('change', () => {
      this.scheduleExpiredNotice = false;
      this.updateScheduleHint();
      this.saveSettings();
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
    for (const [id, key] of [['split-activity-enabled', 'splitActivityEnabled'], ['declare-original', 'declareOriginal'],
      ['auto-retry', 'autoRetry'], ['retry-failure', 'retryFailure']]) {
      document.getElementById(id).addEventListener('change', e => {
        this.updateOptions();
        chrome.storage.local.set({ [key]: e.target.checked }).catch(console.error);
      });
    }
    for (const p of ['douyin', 'weixin']) {
      document.getElementById(p + '-activity').addEventListener('input', e => {
        chrome.storage.local.set({ [p + 'Activity']: e.target.value }).catch(console.error);
      });
    }
    document.getElementById('server-port').addEventListener('change', async () => {
      const portInput = document.getElementById('server-port');
      const port = VPEPure.normalizeServerPort(portInput.value, 3000);
      portInput.value = port;
      this.updateServerHintCmd(port);
      await this.saveSettings();
      await this.checkServerStatus();
    });
    const reloadCopyBtn = document.getElementById('reload-copy-btn');
    if (reloadCopyBtn) {
      reloadCopyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText('chrome://extensions');
          reloadCopyBtn.textContent = '已复制';
          setTimeout(() => { reloadCopyBtn.textContent = '复制地址'; }, 2500);
        } catch (_) {
          this.updateStatus('请手动打开 chrome://extensions 并点刷新');
        }
      });
    }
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

  updateServerHintCmd(port) {
    const cmd = document.getElementById('server-cmd');
    if (!cmd) return;
    cmd.textContent = port === 3000
      ? 'cd local-server && node server.js'
      : `cd local-server && PORT=${port} node server.js`;
  }

  updateReloadBanner(diskVersion) {
    const banner = document.getElementById('reload-banner');
    const textEl = document.getElementById('reload-banner-text');
    if (!banner || !textEl) return;
    const runningVersion = chrome.runtime.getManifest?.()?.version || '';
    if (diskVersion && runningVersion && VPEPure.compareVersions(diskVersion, runningVersion) !== 0) {
      const cmp = VPEPure.compareVersions(diskVersion, runningVersion);
      textEl.textContent = cmp > 0
        ? `磁盘插件已更新至 v${diskVersion}（当前 v${runningVersion}），请到 chrome://extensions 点击刷新生效`
        : `磁盘插件版本为 v${diskVersion}（当前运行 v${runningVersion}），请到 chrome://extensions 刷新同步`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  async checkServerStatus() {
    const dot = document.getElementById('status-dot');
    const text = document.getElementById('status-text');
    const hint = document.getElementById('server-hint');
    const power = document.getElementById('auto-shutdown');
    power.disabled = true;
    power.checked = false;
    try {
      const base = await this.serverBaseUrl();
      const r = await fetch(`${base}/health`);
      if (r.ok) {
        const health = await r.json().catch(() => ({}));
        this.updateReloadBanner(health.diskExtensionVersion);
        this.checkShutdownSupport(base, health).catch(() => {});
        dot.className = 'status-dot on'; text.textContent = '服务已连接'; hint.classList.add('hidden');
        return;
      }
    } catch (_) {}
    this.updateReloadBanner(null);
    dot.className = 'status-dot off'; text.textContent = '服务未启动'; hint.classList.remove('hidden');
  }

  async checkShutdownSupport(base, health) {
    if ((await chrome.runtime.getPlatformInfo()).os !== 'win') return;
    document.getElementById('shutdown-wrap').classList.remove('hidden');
    if (!health?.windowsShutdown) return;
    const available = await chrome.runtime.sendMessage({ action: 'shutdownAvailable' });
    if (!available || base !== await this.serverBaseUrl()) return;
    document.getElementById('auto-shutdown').disabled = false;
    document.getElementById('shutdown-hint').textContent = '仅本次生效。全部成功后在统计页倒计时 60 秒，可取消。';
  }

  // ========== 设置管理 ==========

  async loadSettings() {
    try {
      const r = await chrome.storage.local.get([
        'videoPath', 'scheduledPublish', 'scheduleTime',
        'customTopicsEnabled', 'customTopics', 'customActivityEnabled', 'customActivity',
        'splitActivityEnabled', 'douyinActivity', 'weixinActivity', 'declareOriginal',
        'autoRetry', 'retryFailure', 'maxRetries', 'timeoutSeconds', 'serverPort'
      ]);
      if (r.videoPath) { document.getElementById('video-path').value = r.videoPath; this.videoPath = r.videoPath; this.loadVideos(r.videoPath); }
      document.getElementById('custom-topics-enabled').checked = r.customTopicsEnabled === true;
      document.getElementById('custom-topics-wrap').classList.toggle('hidden', r.customTopicsEnabled !== true);
      if (typeof r.customTopics === 'string') document.getElementById('custom-topics').value = r.customTopics;
      document.getElementById('custom-activity-enabled').checked = r.customActivityEnabled === true;
      document.getElementById('split-activity-enabled').checked = r.splitActivityEnabled === true;
      document.getElementById('declare-original').checked = r.declareOriginal !== false;
      for (const p of ['douyin', 'weixin']) document.getElementById(p + '-activity').value = r[p + 'Activity'] || '';
      if (typeof r.customActivity === 'string') document.getElementById('custom-activity').value = r.customActivity;
      if (r.scheduledPublish) { document.getElementById('scheduled-publish').checked = true; document.getElementById('schedule-time-wrap').classList.remove('hidden'); }
      this.scheduleExpiredNotice = false;
      if (r.scheduleTime) {
        const parsed = VPEPure.parseDateTimeStr(r.scheduleTime);
        if (parsed && parsed.timestamp >= Date.now() + 2 * 60000) {
          document.getElementById('schedule-time').value = r.scheduleTime;
        } else {
          // 恢复的定时时间已过期，自动更新为当前 +10 分钟并写回持久化，避免反复过期提醒
          this.setDefaultScheduleTime();
          this.scheduleExpiredNotice = true;
          chrome.storage.local.set({ scheduleTime: document.getElementById('schedule-time').value }).catch(() => {});
        }
      } else {
        this.setDefaultScheduleTime();
      }
      document.getElementById('auto-retry').checked = r.autoRetry !== false;
      document.getElementById('retry-failure').checked = (r.retryFailure ?? r.autoRetry) !== false;
      if (r.maxRetries) document.getElementById('max-retries').value = r.maxRetries;
      if (r.timeoutSeconds) document.getElementById('timeout-seconds').value = r.timeoutSeconds;
      const port = VPEPure.normalizeServerPort(r.serverPort, 3000);
      document.getElementById('server-port').value = port;
      this.updateServerHintCmd(port);
      this.updateOptions();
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
        retryFailure: document.getElementById('retry-failure').checked,
        maxRetries: readNumber('max-retries'),
        timeoutSeconds: readNumber('timeout-seconds'),
        serverPort: VPEPure.normalizeServerPort(document.getElementById('server-port').value, 3000)
      });
    } catch (e) { console.error(e); }
  }

  updateOptions() {
    const split = document.getElementById('split-activity-enabled').checked;
    const common = document.getElementById('custom-activity-enabled');
    common.disabled = split;
    document.getElementById('custom-activity-wrap').classList.toggle('hidden', split || !common.checked);
    document.getElementById('split-activity-wrap').classList.toggle('hidden', !split);
    const timeout = document.getElementById('auto-retry').checked;
    document.getElementById('timeout-wrap').classList.toggle('hidden', !timeout);
    document.getElementById('retry-options').classList.toggle('hidden', !timeout && !document.getElementById('retry-failure').checked);
    this.updateScheduleHint();
  }

  updateScheduleHint() {
    const on = document.getElementById('scheduled-publish').checked;
    const baseText = this.selectedPlatforms.includes('weixin')
      ? (on ? '各平台首条使用设定时间，后续间隔 40 至 88 分钟。' : '视频号首条立即发布，后续间隔 40 至 88 分钟。')
      : '抖音使用平台原生定时发布。';
    document.getElementById('schedule-hint').textContent = (on && this.scheduleExpiredNotice)
      ? `${baseText}（上次保存时间已过期，已自动刷新为 10 分钟后）`
      : baseText;
  }

  selectPlatform(p) {
    this.setPlatforms(this.selectedPlatforms.includes(p)
      ? this.selectedPlatforms.filter(other => other !== p) : [...this.selectedPlatforms, p]);
    this.updateStatus(this.selectedPlatforms.length ? '已选' + this.selectedPlatforms.map(platformLabel).join('、') : '请选择平台');
  }

  setPlatforms(platforms) {
    this.selectedPlatforms = ['douyin', 'weixin'].filter(p => platforms.includes(p));
    for (const p of ['douyin', 'weixin']) {
      const btn = document.getElementById(p + '-btn');
      const active = this.selectedPlatforms.includes(p);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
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
        this.excluded.clear();
        this.videos = sorted;
        this.selectedVideos = [...sorted]; // 初次加载默认全选
        if (this.isPublishing && this.taskQueue.length) this.restoreSelection(this.taskQueue);
        else this.renderVideoList(sorted);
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

  videoNote(video) {
    const excluded = ['douyin', 'weixin'].filter(platform => this.excluded.has(VPEPure.taskKey({ platform, name: video.name })));
    return excluded.length ? excluded.map(platformLabel).join('、') + '不重发' : '';
  }

  renderVideoList(videos) {
    const c = document.getElementById('video-list');
    const selected = new Set(this.selectedVideos);
    c.innerHTML = videos.map((v, i) => `
      <div class="video-item" data-index="${i}" draggable="true">
        <input type="checkbox" id="v-${i}" ${selected.has(v) ? 'checked' : ''}>
        <span class="idx">${i+1}</span>
        <span class="name" title="${this.escapeHtml(v.name)}">${this.escapeHtml(v.name)}</span>
        <span class="size">${this.videoNote(v) || this.fmtSize(v.size)}</span>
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
          this.selectedVideos = vids.filter(v => this.selectedVideos.includes(v));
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
    if (!this.isPublishing) { c.replaceChildren(); return; }
    n.textContent = this.taskQueue.length;
    if (!this.taskQueue.length) {
      c.innerHTML = '<div style="color:var(--text-3);font-size:10px;text-align:center;padding:6px">无视频</div>';
      return;
    }
    c.innerHTML = this.taskQueue.map((v, i) => {
      const status = this.videoStatuses[i] || 'pending';
      const isSkipped = status === 'skipped';
      const original = v.platform === 'weixin' && VPEPure.shouldDeclareOriginal(v.name, this.queueSettings);
      const shortSchedule = typeof v.scheduledTime === 'string' && v.scheduledTime.length >= 16
        ? v.scheduledTime.slice(5, 16)
        : '';
      const retries = this.videoRetries[i] || 0;
      const showConfirm = this.isPublishing && this.skipConfirmIndex === i;
      return `<div class="queue-item${isSkipped ? ' skipped' : ''}" data-index="${i}">
        <span class="dot ${status}"></span>
        <span class="queue-platform">${platformLabel(v.platform)}</span>
        <span class="queue-name" title="${this.escapeHtml(v.name)}">${i+1}. ${this.escapeHtml(v.name)}</span>
        ${shortSchedule ? `<span class="queue-schedule" title="计划定时发布: ${this.escapeHtml(v.scheduledTime)}">${this.escapeHtml(shortSchedule)}</span>` : ''}
        ${original ? '<span class="queue-original">原创</span>' : ''}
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
    const videoName = this.taskQueue[index]?.name;
    const key = VPEPure.taskKey(this.taskQueue[index]);
    try {
      const data = await chrome.storage.local.get('_vpe_skip_names');
      const arr = data['_vpe_skip_names'] || [];
      if (!arr.includes(key)) arr.push(key);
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
      this.renderQueue();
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

  listenProgress() {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.action === 'progressUpdate') this.handleProgressUpdate(msg);
    });
  }

  handleProgressUpdate(msg) {
    if (!this.isPublishing || this.stopping) return;
    const { step, current, total, videoIndex, status, done,
            platformName, totalVideos, publishStartTime, retryCount, timeoutSeconds } = msg;
    if (!done && videoIndex !== undefined && videoIndex < this.taskQueue.length) {
      const changed = (status && status !== this.videoStatuses[videoIndex]) ||
        (retryCount !== undefined && this.videoRetries[videoIndex] !== retryCount);
      if (status) this.videoStatuses[videoIndex] = status;
      if (retryCount !== undefined) this.videoRetries[videoIndex] = retryCount;
      if (changed) this.renderQueue();
    }

    if (step) {
      document.getElementById('progress-section').classList.remove('hidden');
      const pct = total > 0 ? Math.round((current / total) * 100) : 0;
      document.getElementById('progress-fill').style.width = pct + '%';
      document.getElementById('progress-step').textContent = step;
      document.getElementById('progress-detail').textContent =
        `${Math.min((videoIndex ?? 0) + 1, this.taskQueue.length)} / ${this.taskQueue.length} 个任务`;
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
        this.finishTimer = null;
        this.setPublishButtonState(false);
        this.hideProgress();
        this.hideAnimation();
        this.updateStatus(step || '全部完成');
        this.loadLastQueueRestore();
        this.videoStatuses = [];
        this.skipConfirmIndex = -1;
      }, 1500);
    }
  }

  // ========== 发布流程 ==========

  async startPublish() {
    this.picker?.abort();
    clearTimeout(this.finishTimer);
    this.finishTimer = null;
    if (!this.selectedPlatforms.length) { this.updateStatus('请选择平台'); return; }
    if (!this.selectedVideos.length) { this.updateStatus('请选择视频'); return; }

    const customTopicsEnabled = document.getElementById('custom-topics-enabled').checked;
    const topicsInput = document.getElementById('custom-topics');
    const customTopics = customTopicsEnabled ? topicsInput.value : '';
    if (customTopicsEnabled && !customTopics.trim()) {
      this.updateStatus('请填写自定义话题或关闭开关');
      topicsInput.focus();
      return;
    }
    const splitActivityEnabled = document.getElementById('split-activity-enabled').checked;
    const customActivityEnabled = !splitActivityEnabled && document.getElementById('custom-activity-enabled').checked;
    const activityInput = document.getElementById('custom-activity');
    const customActivity = customActivityEnabled ? activityInput.value.trim() : '';
    if (customActivityEnabled && !customActivity) {
      this.updateStatus('请填写活动名称或关闭开关');
      activityInput.focus();
      return;
    }

    const tasks = VPEPure.publishTasks(this.selectedVideos, this.selectedPlatforms, this.excluded);
    if (!tasks.length) { this.updateStatus('没有待发任务，重新发布请刷新列表'); return; }
    const activities = {};
    if (splitActivityEnabled) {
      for (const p of new Set(tasks.map(v => v.platform))) {
        const input = document.getElementById(p + '-activity');
        if (!input.value.trim()) {
          this.updateStatus('请填写' + platformLabel(p) + '活动名称');
          input.focus();
          return;
        }
        activities[p + 'Activity'] = input.value.trim();
      }
    }
    let scheduleTimeValue = document.getElementById('schedule-time').value;
    const scheduledPublishChecked = document.getElementById('scheduled-publish').checked;
    if (scheduledPublishChecked && scheduleTimeValue) {
      const calibrated = VPEPure.ensureFutureScheduleTime(scheduleTimeValue, 5);
      if (calibrated?.adjusted) {
        scheduleTimeValue = calibrated.scheduledTime.replace(' ', 'T');
        document.getElementById('schedule-time').value = scheduleTimeValue;
      }
    }
    const power = document.getElementById('auto-shutdown');
    const settings = {
      declareOriginal: document.getElementById('declare-original').checked,
      splitActivityEnabled, ...activities,
      autoShutdown: !power.disabled && power.checked,
      customTopicsEnabled, customTopics,
      customActivityEnabled, customActivity,
      scheduledPublish: scheduledPublishChecked,
      scheduleTime: scheduleTimeValue,
      autoRetry: document.getElementById('auto-retry').checked,
      retryFailure: document.getElementById('retry-failure').checked,
      maxRetries: readNumber('max-retries'),
      timeoutSeconds: readNumber('timeout-seconds')
    };

    const scheduledTasks = VPEPure.assignScheduledTimes(tasks, settings);
    this.taskQueue = scheduledTasks;
    this.queueSettings = settings;
    this.videoStatuses = scheduledTasks.map(() => 'pending');
    this.videoRetries = [];
    this.skipConfirmIndex = -1;
    this.setPublishButtonState(true);
    this.renderQueue();
    this.publishStartTime = Date.now();
    this.startPublishTimer(platformLabel(scheduledTasks[0].platform), 0, scheduledTasks.length, 0, settings.timeoutSeconds);
    power.checked = false;
    await this.saveSettings();
    try {
      const r = await chrome.runtime.sendMessage({
        action: 'startPublishFlow', videos: scheduledTasks, settings,
        videoPath: this.videoPath, platform: scheduledTasks[0].platform
      });
      if (!r?.success) throw new Error(r?.error || '启动失败');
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
    this.finishTimer = null;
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
      // 同名视频在两个平台有独立的完成状态。已提交但结果未确认的条目也不自动重发。
      if (result.excludedKeys) {
        for (const key of result.excludedKeys) this.excluded.add(key);
      } else {
        for (const v of this.taskQueue) {
          if (result.completed?.includes(v.name) || (result.submitted && v.name === result.unpublished))
            this.excluded.add(VPEPure.taskKey(v));
        }
      }
      this.selectedVideos = this.selectedVideos.filter(v =>
        this.selectedPlatforms.some(platform => !this.excluded.has(VPEPure.taskKey({ platform, name: v.name }))));
      this.renderVideoList(this.videos);
      this.videoStatuses = [];
      this.videoRetries = [];
      await this.loadLastQueueRestore();
    } catch (_) {
      button.textContent = '停止';
      this.updateStatus('未确认停止，请检查发布页面');
    } finally {
      this.stopping = false;
      button.disabled = false;
    }
  }

  pollPublishState() {
    const poll = async () => {
      try {
        const before = this.isPublishing;
        const s = await chrome.runtime.sendMessage({ action: 'getPublishState' });
        if (this.stopping || before !== this.isPublishing || this.finishTimer) return;
        if (s?.isPublishing && !this.isPublishing) {
          this.queueSettings = s.settings;
          this.taskQueue = s.videos.map(v => ({ ...v, platform: v.platform || s.platform }));
          this.restoreSelection(this.taskQueue);
          const records = new Map(s.publishRecords.map(r => [VPEPure.taskKey({ name: r.videoName, platform: r.platform }), r.status]));
          this.videoStatuses = this.taskQueue.map((v, i) => i < s.currentIndex
            ? (records.get(VPEPure.taskKey(v)) === 'success' ? 'done' : 'error')
            : i === s.currentIndex ? 'publishing' : 'pending');
          this.videoRetries = { ...s.retryCounts };
          this.setPublishButtonState(true);
          this.renderQueue();
          this.publishStartTime = s.publishStartTime || Date.now();
          this.startPublishTimer(platformLabel(s.platform), s.currentIndex, this.taskQueue.length, s.retryCounts[s.currentIndex], s.settings.timeoutSeconds);
        } else if (!s?.isPublishing && this.isPublishing) {
          this.setPublishButtonState(false);
          this.hideProgress();
          this.hideAnimation();
          this.loadLastQueueRestore();
        }
      } catch (_) {}
    };
    poll();
    setInterval(poll, 2000);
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
      if (p && p !== '__DRIVES__') { document.getElementById('video-path').value = p; this.videoPath = p; this.loadVideos(p); }
      mask.remove();
    };
    this.loadDir(mask, cur);
  }

  async loadDir(mask, dir) {
    const list = mask.querySelector('#dir-list');
    const pathEl = mask.querySelector('#dir-path');
    pathEl.textContent = dir === '__DRIVES__' ? '此电脑（选择磁盘）' : (dir || '加载默认目录...');
    mask.dataset.path = dir;
    list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-3)">加载中...</div>';
    try {
      const base = await this.serverBaseUrl();
      const qs = dir ? `?path=${encodeURIComponent(dir)}` : '';
      const r = await fetch(`${base}/api/directories${qs}`);
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      const curPath = typeof d.currentPath === 'string' ? d.currentPath : dir;
      pathEl.textContent = d.isDriveRoot ? '此电脑（选择磁盘）' : curPath;
      mask.dataset.path = d.isDriveRoot ? '' : curPath;
      const okBtn = mask.querySelector('#dir-ok');
      if (okBtn) okBtn.disabled = !!d.isDriveRoot;
      const dirs = d.directories || [];
      let html = '';
      if (!d.isDriveRoot && d.parentPath && d.parentPath !== curPath) {
        const upLabel = d.parentPath === '__DRIVES__' ? '返回磁盘列表' : '返回上级';
        html += `<div class="dir-item up" data-path="${this.escapeHtml(d.parentPath)}"><span class="arrow">▴</span>${upLabel}</div>`;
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
    return q.videos.filter(v => {
      const key = VPEPure.taskKey(v);
      return key !== q.needsReview && !['success', 'unknown', 'submitted'].includes(q.statuses?.[key]);
    });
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

  restoreSelection(tasks, pending = tasks) {
    const order = new Map([...new Set(tasks.map(v => v.name))].map((name, i) => [name, i]));
    const names = new Set(pending.map(v => v.name));
    this.videos.sort((a, b) => (order.get(a.name) ?? Infinity) - (order.get(b.name) ?? Infinity));
    this.selectedVideos = this.videos.filter(v => names.has(v.name));
    if (pending[0]?.platform) {
      this.setPlatforms(pending.map(v => v.platform));
      const keys = new Set(pending.map(VPEPure.taskKey));
      // 恢复部分双平台任务时，不能把另一平台已完成的文件重新组合进队列。
      const platforms = new Set(tasks.map(v => v.platform));
      for (const name of order.keys()) {
        for (const platform of platforms) {
          const key = VPEPure.taskKey({ platform, name });
          if (!keys.has(key)) this.excluded.add(key);
        }
      }
    }
    this.renderVideoList(this.videos);
  }

  async restoreLastQueue() {
    if (!this.lastQueue) return;
    const q = this.lastQueue;
    const pending = this.pendingVideos();
    if (!pending.length) return;
    if (q.videoPath) {
      document.getElementById('video-path').value = q.videoPath;
      this.videoPath = q.videoPath;
      await this.loadVideos(q.videoPath);
    }
    if (q.videoPath !== this.videoPath || !this.videos.length) return;
    this.restoreSelection(q.videos, pending);
    this.lastQueue = null;
    this.renderRestoreButton();
    this.updateStatus(`已恢复 ${this.selectedVideos.length} 个未完成视频`);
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
      // 顺带轻量检测磁盘扩展版本是否已由桌面 APP 更新，实时提醒去 Chrome 刷新
      const hr = await fetch(`${base}/health`);
      if (hr.ok) {
        const health = await hr.json().catch(() => ({}));
        this.updateReloadBanner(health.diskExtensionVersion);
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
      // 新版历史记录按平台重发。旧服务缺少平台信息时仍交给用户选择。
      if (batch.every(item => ['douyin', 'weixin'].includes(item.platform))) {
        this.setPlatforms(batch.map(item => item.platform));
        const requested = new Set(batch.map(item => VPEPure.taskKey({ name: item.videoName, platform: item.platform })));
        for (const task of VPEPure.publishTasks(this.selectedVideos, ['douyin', 'weixin'])) {
          if (!requested.has(VPEPure.taskKey(task))) this.excluded.add(VPEPure.taskKey(task));
        }
        this.renderVideoList(this.videos);
      }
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
