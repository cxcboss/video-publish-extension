'use strict';
const byId = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const batch = params.get('batch') || '';
const powerTicket = new URLSearchParams(location.hash.slice(1)).get('shutdown');
if (powerTicket) history.replaceState(null, '', location.pathname + location.search);
let scope = batch ? 'batch' : 'all';
let data, pendingRequest, searchTimer, toastTimer, lastGreeting;
let loaded = 0;
const groups = new Map();
const format = n => n.toLocaleString('zh-CN');
const time = date => new Date(date).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateLabel = date => new Date(date).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
const platformName = p => ({ douyin: '抖音', weixin: '视频号' })[p] || '其他平台';

function element(type, cls, text) {
  const el = document.createElement(type);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function icon(id, cls) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.classList.add(cls);
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}

function button(action, label, shape, cls) {
  const btn = element('button', cls);
  btn.dataset.action = action;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.append(icon(shape));
  return btn;
}

function toast(text) {
  clearTimeout(toastTimer);
  byId('toast').textContent = text;
  byId('toast').hidden = false;
  toastTimer = setTimeout(() => { byId('toast').hidden = true; }, 3600);
}

async function post(url, body = {}) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(result.error || '操作未完成，请检查本地服务');
  return result;
}

// 按条件组装两句独立文案。只记最近的句子，不保存文件名、目录或浏览习惯。
const hours = {
  night: ['夜猫子编导，杀青啦', '月亮还在加班，你可以下班了', '深夜场，圆满散场', '晚安，今晚的导演', '星星看完了最后一场', '夜班搭子，收工啦'],
  morning: ['早安，第一场已经开播', '起得比灵感还早', '早场开工，漂亮收尾', '晨光里多了几帧新故事', '今天的开场，稳了', '太阳刚打卡，作品就出发了'],
  day: ['辛苦啦，顺利收工', '这一波，漂亮', '收工，给自己加个鸡腿', '作品出发，自由时间到', '今天的导演，辛苦了', '任务清空，快乐加载中', '打个响板，收工', '作品上线，你也可以下线啦'],
  evening: ['今天的片尾曲响起来了', '下班铃，替你按了', '收工，晚饭该上桌了', '今日份快乐，已送达', '夜场开播，导演休息', '今晚的最后一镜，过了']
};
const endings = {
  night: ['让作品值夜班，枕头在等你。', '关掉屏幕，给眼睛放个假。', '夜深了，剩下的交给明天。', '今天就拍到这里，梦里见。', '咖啡可以撤了，换杯温水吧。'],
  morning: ['早餐别忘了，创意也得补充能量。', '今天已经有了一个好开头。', '下一项任务，伸个懒腰。', '早起的作品先去探路了。', '咖啡还没凉，队列已经空了。'],
  day: ['起来走两步，下一条灵感可能在窗边。', '键盘申请休息五分钟。', '喝口水，顺便夸夸今天的自己。', '今天也给互联网添了一点新鲜事。', '进度条跑完了，轮到你伸个懒腰。', '精彩留给观众，休息留给自己。'],
  evening: ['留点时间，给自己的生活加个彩蛋。', '屏幕暗一点，今晚轻松一点。', '让作品去赶晚高峰吧。', '晚风和沙发都在等你。', '关掉工作模式，打开生活模式。']
};

function fresh(pool, kind) {
  let recent = [];
  try { recent = JSON.parse(localStorage.getItem(kind) || '[]'); } catch (_) {}
  if (!Array.isArray(recent)) recent = [];
  const choices = pool.filter(line => !recent.includes(line));
  const list = choices.length ? choices : pool.filter(line => line !== recent[0]);
  const choice = list[Math.floor(Math.random() * list.length)] || pool[0];
  try { localStorage.setItem(kind, JSON.stringify([choice, ...recent].slice(0, 14))); } catch (_) {}
  return choice;
}

function greeting(force = false) {
  const { hour, finishTime, sampleSize, sameHour, usual, totals } = data.stats;
  const mood = hour < 5 || hour >= 22 ? 'night' : hour < 10 ? 'morning' : hour >= 17 ? 'evening' : 'day';
  byId('overview').dataset.mood = mood;
  const info = totals[scope];
  const n = info.success;
  const missed = info.count - n;
  const label = { all: '全部记录', today: '今天', batch: '本次' }[scope];
  const key = [scope, n, missed, finishTime].join('/');
  if (!force && lastGreeting === key) return;
  lastGreeting = key;
  byId('eyebrow').textContent = scope === 'batch' ? (missed ? '本次已结束' : '本次发布完成') : label + ' · 发布概览';
  byId('finish').textContent = scope === 'batch' && finishTime ? dateLabel(finishTime) + ' ' + time(finishTime) : '';
  const amount = format(n) + ' 次';
  let titles = [], notes = [];
  if (!info.count) {
    titles = ['虚位以待，等你开拍', '第一条故事，等你来写', '今天的片场很安静'];
    notes = ['发布后可以在这里回看作品。', '准备好视频，下一场随时开机。'];
  } else if (missed) {
    titles = n ? ['辛苦了，已成功 ' + amount, '有 ' + amount + '发布顺利完成', '先给这 ' + amount + '成功鼓个掌']
      : ['这一轮先歇一歇', '收工了，看看哪里卡住了', '没关系，先看看发布明细'];
    notes = ['还有 ' + missed + ' 条未确认成功，点「未成功」可以筛选。', '下方保留了 ' + missed + ' 条未成功记录。', '有 ' + missed + ' 条任务没拿到成功回执，明细里可以查看原因。'];
  } else if (scope !== 'batch') {
    titles = ['每一次发布，都算数', '一路走来，攒下了 ' + amount + '发布', '把作品排在一起，挺壮观', '你的作品小档案', '翻翻看，都是你的足迹'];
    notes = [label + '共发布成功 ' + amount + '，涉及 ' + info.files + ' 个视频文件。', '点一下视频名，就能回到那一帧。', '有 ' + info.files + ' 个源视频留下了足迹。'];
  } else {
    titles = [...hours[mood]];
    if (n === 1) titles.push('一条过，漂亮', '今天的主角，闪亮登场', '一个故事，顺利抵达');
    else if (n >= 20) titles.push('今天的产量，像个工作室', '进度条都跑出汗了', '片场劳模，非你莫属', '大工程，漂亮收尾');
    else if (n >= 10) titles.push('两位数的快乐，签收一下', '这波连发，有点东西', '手速拉满，收工吃饭');
    else titles.push('节奏刚刚好', '小批量，大满足', '发得漂亮，休息一下');
    if (info.douyin && info.weixin) titles.push('双平台，双份快乐', '两边的观众都安排上了', '一趟出发，两站抵达');
    if (info.scheduled) titles.push('给未来的自己留了份礼物', '时间表已经排好啦');
    notes = endings[mood].map(line => '成功发布 ' + amount + '。' + line);
    if (info.files < n) notes.push(info.files + ' 个源视频，完成 ' + amount + '发布。分身术练成了。');
    if (info.scheduled) notes.push('其中 ' + info.scheduled + ' 次已预约，准点登场的事交给平台。');
    if (sampleSize >= 4 && sameHour >= sampleSize / 2) {
      notes.unshift('熟悉的收工时间。最近 ' + sampleSize + ' 批里有 ' + sameHour + ' 批也在这个钟点完成。');
    }
    if (sampleSize >= 4 && n > usual) {
      notes.unshift('平常一批发 ' + usual + ' 次，今天多发了 ' + (n - usual) + ' 次。手感不错！');
    }
    if (sampleSize >= 4 && n === usual) notes.unshift('和平常一样，稳稳完成 ' + amount + '发布。');
    if (sampleSize >= 4 && Math.random() < .45) notes = notes.slice(0, 2);
  }
  byId('headline').textContent = fresh(titles, 'recent-headlines');
  byId('caption').textContent = fresh(notes, 'recent-captions');
  const box = document.querySelector('.greeting');
  box.classList.remove('reveal');
  requestAnimationFrame(() => box.classList.add('reveal'));
}

function renderStats() {
  const { days, totals } = data.stats;
  const info = totals[scope];
  for (const btn of byId('scopes').children) {
    btn.hidden = btn.dataset.scope === 'batch' && !totals.batch.count;
    btn.setAttribute('aria-pressed', String(btn.dataset.scope === scope));
  }
  byId('date').textContent = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
  byId('success').textContent = format(info.success);
  byId('files').textContent = info.files + ' 个视频';
  byId('dy-count').textContent = format(info.douyin);
  byId('wx-count').textContent = format(info.weixin);
  const high = Math.max(1, ...days.map(day => day.count));
  byId('chart').replaceChildren(...days.map(({ label, count }) => {
    const bar = element('span', 'bar' + (count ? '' : ' empty'));
    bar.style.height = (count * 100 / high) + '%';
    bar.title = label + ' 成功 ' + count + ' 次';
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', bar.title);
    return bar;
  }));
  byId('summary-note').textContent = '每个平台单独计次，含已提交的定时发布。仅保存在本机，最多保留 5,000 条。';
  greeting();
}

function addRecord(record) {
  const dir = String(record.videoPath || '未知目录');
  if (!groups.has(dir)) {
    const details = element('details', 'directory-group card');
    details.open = true;
    const summary = element('summary');
    const name = element('span', 'directory');
    name.append(element('bdi', '', dir));
    name.title = dir;
    const count = element('span');
    summary.append(icon('folder'), name, count, icon('chevron'));
    const list = element('div', 'history-list');
    details.append(summary, list);
    byId('historyList').append(details);
    groups.set(dir, { list, count });
  }
  const { list, count } = groups.get(dir);
  const row = element('div', 'history-item');
  row.dataset.id = record.id;
  const canPlay = !record.trashed && !!record.videoPath;
  const preview = button('play', '预览 ' + record.videoName, 'play', 'preview-icon');
  preview.dataset.tint = [...record.videoName].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 5;
  const name = element('button', 'video-name', record.videoName);
  name.title = record.videoName;
  name.dataset.action = 'play';
  preview.disabled = name.disabled = !canPlay;
  const text = element('div', 'video-info');
  const meta = element('div', 'meta');
  const wx = record.platform === 'weixin';
  if (wx || record.platform === 'douyin') meta.append(icon(record.platform, wx ? 'wx' : ''));
  const published = new Date(record.publishTime);
  const date = element('time', '', published.toLocaleDateString('zh-CN') + ' ' + time(published));
  meta.append(platformName(record.platform), date);
  if (record.trashed) meta.append(' · 原文件已移走');
  text.append(name, meta);
  if (Array.isArray(record.topics) && record.topics.length) text.append(element('p', 'note', record.topics.join(' ')));
  if (record.description) text.append(element('p', 'note', record.description));
  if (record.error) text.append(element('p', 'error', record.error));

  const status = record.status === 'success' && record.scheduled ? 'scheduled' : record.status;
  const label = { success: '已发布', scheduled: '已定时', failed: '失败', unknown: '结果未知', unpublished: '未发布' }[status];
  const badge = element('span', 'status ' + (label ? status : 'unknown'), label || '结果未知');
  if (status === 'scheduled' && record.scheduledTime) badge.title = '预约时间 ' + record.scheduledTime;
  const actions = element('div', 'actions');
  if (canPlay && record.status !== 'success') actions.append(button('retry', '加入重发队列', 'refresh', 'retry'));
  if (canPlay && data.canRecycle) actions.append(button('trash', '将原视频移到回收站', 'bin', 'trash'));
  actions.append(button('remove', '仅删除这条记录', 'close', 'remove'));
  row.append(preview, text, badge, actions);
  row.addEventListener('click', async event => {
    const btn = event.target.closest('[data-action]');
    if (!btn) return;
    btn.disabled = true;
    try { await act(record, btn.dataset.action); }
    catch (error) { toast(error.message); }
    finally { btn.disabled = false; }
  });
  list.append(row);
  count.textContent = list.childElementCount + ' 条';
}

// 倒计时期间的预览和确认框留在下半屏，不能让模态层挡住取消按钮。
function openDialog(dialog) {
  if (byId('power-panel').hidden) return dialog.showModal();
  document.querySelector('nav').inert = document.querySelector('main').inert = true;
  dialog.addEventListener('close', () => {
    document.querySelector('nav').inert = document.querySelector('main').inert = false;
  }, { once: true });
  dialog.show();
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') document.querySelector('dialog[open]:not(:modal)')?.close();
});

function confirmAction(title, info, file, action) {
  const modal = byId('confirm');
  byId('confirm-title').textContent = title;
  byId('confirm-info').textContent = info;
  byId('file-path').textContent = file;
  byId('confirm-btn').textContent = action;
  modal.returnValue = 'cancel';
  return new Promise(resolve => {
    modal.addEventListener('close', () => resolve(modal.returnValue === 'ok'), { once: true });
    openDialog(modal);
  });
}

async function act(record, action) {
  const { videoPath, videoName, platform, id } = record;
  const url = '/api/publish-record/' + id;
  if (action === 'play') {
    const video = byId('videoPlayer');
    byId('video-title').textContent = videoName;
    byId('video-error').hidden = true;
    video.src = '/api/video/file?path=' + encodeURIComponent(videoPath.replace(/[\\/]+$/, '') + '/' + videoName);
    openDialog(byId('preview'));
    await video.play().catch(() => {});
  } else if (action === 'retry') {
    await post('/api/retry-queue', { videoName, videoPath, platform });
    toast('已加入' + platformName(platform) + '重发队列，请在插件中导入');
  } else if (action === 'trash') {
    const { file, references, ticket } = await post(url + '/trash/check');
    const message = '将移动本机视频，保留发布记录和平台作品。' +
      (references > 1 ? '有 ' + references + ' 条记录共用这个文件，' : '') + '移走后将无法预览或重发。';
    if (!await confirmAction('移到系统回收站？', message, file, '移到回收站')) return;
    await post(url + '/trash/confirm', { ticket });
    toast('原视频已移到回收站');
    await load();
  } else if (action === 'remove') {
    if (!await confirmAction('仅删除这条记录？', '本地统计会一并更新。原视频和平台作品会保留。', videoName, '删除记录')) return;
    const response = await fetch(url, { method: 'DELETE' });
    if (!response.ok) throw Error('删除记录失败');
    toast('已删除记录');
    await load();
  }
}

async function load(append = false) {
  pendingRequest?.abort();
  const request = pendingRequest = new AbortController();
  const query = new URLSearchParams({ view: 'history', scope, batch, offset: append ? loaded : 0, limit: 60,
    platform: byId('platform').value, status: byId('status').value, q: byId('query').value });
  byId('more-btn').disabled = true;
  try {
    const response = await fetch('/api/publish-history?' + query, { signal: request.signal });
    if (!response.ok) throw Error('加载失败');
    const result = await response.json();
    if (pendingRequest !== request) return;
    data = result;
    if (scope === 'batch' && !data.stats.totals.batch.count) {
      scope = 'all';
      return load();
    }
    if (!append) {
      groups.clear();
      byId('historyList').replaceChildren();
      loaded = 0;
      renderStats();
    }
    for (const record of data.history) addRecord(record);
    loaded += data.history.length;
    byId('result-count').textContent = data.total;
    byId('more-btn').hidden = loaded >= data.total;
    byId('more-btn').textContent = '加载更多（' + loaded + ' / ' + data.total + '）';
    if (!loaded) byId('historyList').append(element('div', 'empty card', data.stats.totals[scope].count ? '没有符合筛选条件的视频' : '暂无发布记录'));
    if (!powerChecked && data.windowsShutdown) initPower();
  } catch (error) {
    if (error.name !== 'AbortError') {
      toast('读取记录失败，请检查本地服务');
      if (!data) byId('headline').textContent = '本地服务暂时不可用';
    }
  } finally {
    if (pendingRequest === request) byId('more-btn').disabled = false;
  }
}

// 只允许本次完工页启动倒计时。刷新或从另一窗口查看时只能读取状态和取消。
let powerChecked = false;
let powerPoll, powerTick;
function sizePowerPanel() {
  const height = byId('power-panel').offsetHeight;
  document.documentElement.style.scrollPaddingTop = height + 'px';
  document.body.style.setProperty('--dialog-height', (innerHeight - height - 16) + 'px');
}

function stopPowerUI() {
  clearInterval(powerTick);
  clearTimeout(powerPoll);
  byId('power-panel').hidden = true;
  document.title = '发布历史记录 · 视频发布助手';
  window.removeEventListener('resize', sizePowerPanel);
  sizePowerPanel();
}

async function initPower() {
  powerChecked = true;
  const panel = byId('power-panel');
  const label = byId('seconds');
  const message = byId('power-message');
  const reminder = message.textContent;
  window.addEventListener('resize', sizePowerPanel);
  const cancel = byId('cancel-power');
  const sync = async (initial = false) => {
    try {
      const current = await post('/api/shutdown/' + (initial && powerTicket ? 'activate' : 'status'), { ticket: powerTicket });
      if (cancel.disabled) return;
      if (current.state === 'idle') return stopPowerUI();
      panel.hidden = false;
      sizePowerPanel();
      clearInterval(powerTick);
      if (current.state !== 'countdown') {
        label.textContent = '0';
        byId('time-left').setAttribute('stroke-dashoffset', '60');
        message.textContent = current.state === 'failed' ? '关机请求失败' : '已向 Windows 发送关机请求';
        document.title = message.textContent;
        byId('power-hint').hidden = true;
        cancel.hidden = true;
        if (current.state === 'requested') powerPoll = setTimeout(sync, 2000);
        return;
      }
      message.textContent = reminder;
      const deadline = performance.now() + current.remaining;
      const show = () => {
        const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
        if (label.textContent === String(seconds) && !initial) return;
        label.textContent = seconds;
        byId('time-left').setAttribute('stroke-dashoffset', String(60 - seconds));
        panel.classList.toggle('urgent', seconds <= 10);
        document.title = seconds + ' 秒后自动关机 · 视频发布助手';
      };
      show();
      powerTick = setInterval(show, 250);
      powerPoll = setTimeout(sync, Math.min(3000, current.remaining + 100));
    } catch (_) {
      clearInterval(powerTick);
      label.textContent = '–';
      message.textContent = '无法读取关机状态，请检查应用';
      if (initial && powerTicket) toast('未能确认关机倒计时');
      if (!panel.hidden && !cancel.disabled) powerPoll = setTimeout(sync, 2000);
    }
  };
  cancel.onclick = async () => {
    cancel.disabled = true;
    try {
      await post('/api/shutdown/cancel');
      stopPowerUI();
      toast('已取消自动关机');
    } catch (_) {
      cancel.disabled = false;
      toast('未能确认取消，请重试');
      await sync();
    }
  };
  if (powerTicket) {
    panel.hidden = false;
    sizePowerPanel();
  }
  await sync(true);
}

byId('videoPlayer').onerror = () => { byId('video-error').hidden = false; };
byId('preview').onclose = () => {
  const video = byId('videoPlayer');
  video.pause();
  video.removeAttribute('src');
  video.load();
};
byId('preview').onclick = event => {
  if (event.target === byId('preview') || event.target.closest('[data-close]')) byId('preview').close();
};
byId('scopes').onclick = event => {
  const next = event.target.dataset.scope;
  if (!next || next === scope) return;
  scope = next;
  load();
};
for (const id of ['platform', 'status']) byId(id).onchange = () => load();
byId('query').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => load(), 180);
};
byId('more-btn').onclick = () => load(true);
byId('shuffle-btn').onclick = () => { if (data) greeting(true); };
byId('refresh-btn').onclick = () => load();
load();
