const express = require('express');
const path = require('path');
const fs = require('fs');
const { execFile } = require('node:child_process');
const desktop = require('./desktop');
const { historyPage } = require('./insights');

const app = express();
const PORT = process.env.PORT === '0' ? 0 : parseInt(process.env.PORT, 10) || 3000;

const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.avi', '.mkv', '.flv', '.wmv', '.webm'];
const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv'
};
const HISTORY_FILE = process.env.VPE_HISTORY_FILE || path.join(__dirname, 'publish_history.json');
const RETRY_FILE = process.env.VPE_RETRY_FILE || path.join(__dirname, 'retry_queue.json');
const MAX_HISTORY = 5000;
const PAGE_SIZE = 200;

// ========== 安全中间件 ==========
// 本服务运行在 localhost，但浏览器内任意网页都可向它发起请求。
// 三层防护：1) Host 必须为回环地址（防 DNS rebinding）；2) Origin 白名单（扩展/平台页/本机页面）；
// 3) 无 Origin 请求（img/video/script 标签等 no-cors 请求）阻断跨站（Sec-Fetch-Site: cross-site）。
// 说明：内容脚本的 fetch 携带页面 Origin（creator.douyin.com / channels.weixin.qq.com），
// 故这两个平台域名在白名单中；该信任边界的残余风险为平台自身存在 XSS，属可接受范围。

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);
const ALLOWED_ORIGIN_HOSTS = new Set(['creator.douyin.com', 'channels.weixin.qq.com']);

function originHostname(origin) {
  try { return new URL(origin).hostname; } catch (_) { return ''; }
}

app.use((req, res, next) => {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress) || !LOOPBACK_HOSTS.has(host.toLowerCase())) {
    return res.status(403).json({ error: '拒绝访问：仅允许本机请求' });
  }

  const origin = req.headers.origin;
  if (origin) {
    if (!origin.startsWith('chrome-extension://')) {
      const hn = originHostname(origin);
      if (!LOOPBACK_HOSTS.has(hn) && !ALLOWED_ORIGIN_HOSTS.has(hn)) {
        return res.status(403).json({ error: '拒绝访问：来源不受信任' });
      }
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Vary', 'Origin');
  } else if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ error: '拒绝访问：跨站请求' });
  }

  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use(express.json());

// ========== 历史记录（内存缓存 + 串行写队列） ==========

let historyCache = null;
let writeChain = Promise.resolve();

function loadHistory() {
  if (historyCache !== null) return historyCache;
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      historyCache = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('加载历史记录失败:', e.message);
  }
  if (!Array.isArray(historyCache)) historyCache = [];
  return historyCache;
}

function saveHistory(history) {
  historyCache = Array.isArray(history) ? history.slice(0, MAX_HISTORY) : [];
  const snapshot = JSON.stringify(historyCache, null, 2);
  writeChain = writeChain
    .then(() => new Promise((resolve, reject) => {
      fs.writeFile(HISTORY_FILE, snapshot, 'utf8', err => (err ? reject(err) : resolve()));
    }))
    .catch(err => console.error('保存历史记录失败:', err.message));
}

// ========== 重发队列（历史页 → 插件恢复入口） ==========

let retryCache = null;
let retryWriteChain = Promise.resolve();

function loadRetryQueue() {
  if (retryCache !== null) return retryCache;
  try {
    if (fs.existsSync(RETRY_FILE)) {
      retryCache = JSON.parse(fs.readFileSync(RETRY_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('加载重发队列失败:', e.message);
  }
  if (!Array.isArray(retryCache)) retryCache = [];
  return retryCache;
}

function saveRetryQueue(items) {
  retryCache = Array.isArray(items) ? items : [];
  const snapshot = JSON.stringify(retryCache, null, 2);
  retryWriteChain = retryWriteChain
    .then(() => new Promise((resolve, reject) => {
      fs.writeFile(RETRY_FILE, snapshot, 'utf8', err => (err ? reject(err) : resolve()));
    }))
    .catch(err => console.error('保存重发队列失败:', err.message));
}

// 统计页只加载本机资源。数据通过 JSON 获取，文件名、路径等均作为纯文本渲染。
for (const file of ['history.html', 'history.css', 'history.js']) {
  app.get(file === 'history.html' ? '/' : '/' + file, (req, res) => {
    res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, file));
  });
}

desktop.registerDesktop(app, { loadHistory, saveHistory, extensions: VIDEO_EXTENSIONS });

// ========== API ==========

app.post('/api/publish-record', (req, res) => {
  const history = loadHistory();
  const maxId = history.reduce((m, h) => Math.max(m, h.id || 0), 0);
  const record = {
    id: maxId + 1,
    batchId: typeof req.body.batchId === 'string' ? req.body.batchId.slice(0, 64) : undefined,
    videoName: req.body.videoName || '未知视频',
    videoPath: req.body.videoPath || '',
    platform: req.body.platform || 'unknown',
    status: req.body.stopped === true ? 'unpublished' : req.body.status || 'success',
    error: req.body.error || '',
    scheduled: req.body.scheduled || false,
    scheduledTime: req.body.scheduledTime || null,
    topics: req.body.topics || [],
    description: req.body.description || '',
    publishTime: req.body.publishTime || new Date().toISOString()
  };

  record.fileSignature = desktop.rememberFile(record, VIDEO_EXTENSIONS);
  history.unshift(record);
  saveHistory(history);

  console.log('新增发布记录:', record.videoName, '-', record.platform);
  res.json({ success: true, record });
});

app.get('/api/publish-history', (req, res) => {
  const history = loadHistory();
  const limit = Math.min(parseInt(req.query.limit, 10) || PAGE_SIZE, 1000);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  res.set('Cache-Control', 'no-store');
  if (req.query.view === 'history') {
    res.json({ ...historyPage(history, req.query, offset, limit), canRecycle: desktop.canRecycle, windowsShutdown: desktop.windowsShutdown });
  } else {
    res.json({ history: history.slice(offset, offset + limit), total: history.length });
  }
});

app.delete('/api/publish-record/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const history = loadHistory();
  const newHistory = history.filter(h => h.id !== id);
  saveHistory(newHistory);
  console.log('删除发布记录:', id);
  res.json({ success: true });
});

app.get('/api/retry-queue', (req, res) => {
  res.json({ items: loadRetryQueue(), supportsPartialDelete: true });
});

app.post('/api/retry-queue', (req, res) => {
  const { videoPath, videoName } = req.body || {};
  const platform = ['douyin', 'weixin'].includes(req.body?.platform) ? req.body.platform : undefined;
  if (!videoPath || !videoName) {
    return res.status(400).json({ error: '缺少 videoPath / videoName' });
  }
  const items = loadRetryQueue();
  if (!items.some(i => i.videoPath === videoPath && i.videoName === videoName && i.platform === platform)) {
    items.push({ videoPath, videoName, platform, addedAt: new Date().toISOString() });
  }
  saveRetryQueue(items);
  res.json({ success: true, count: items.length });
});

app.delete('/api/retry-queue', (req, res) => {
  // 插件一次只加载一个目录。按读取时的条目删除，不影响其他目录或之后加入的记录。
  if (req.body?.items !== undefined) {
    const { items } = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'items 必须是数组' });
    const key = item => JSON.stringify([item.videoPath, item.videoName, item.platform, item.addedAt]);
    const imported = new Set(items.filter(Boolean).map(key));
    const remaining = loadRetryQueue().filter(item => !imported.has(key(item)));
    saveRetryQueue(remaining);
    return res.json({ success: true, count: remaining.length });
  }
  saveRetryQueue([]);
  res.json({ success: true });
});

app.get('/api/videos', (req, res) => {
  const dirPath = req.query.path;

  if (!dirPath) {
    return res.status(400).json({ error: '请提供视频目录路径' });
  }

  if (!fs.existsSync(dirPath)) {
    return res.status(404).json({ error: '目录不存在' });
  }

  try {
    const files = fs.readdirSync(dirPath);
    const videos = files
      .filter(file => {
        const ext = path.extname(file).toLowerCase();
        return VIDEO_EXTENSIONS.includes(ext);
      })
      .map(file => {
        const filePath = path.join(dirPath, file);
        const stats = fs.statSync(filePath);
        return {
          name: file,
          path: filePath,
          size: stats.size,
          modified: stats.mtime
        };
      })
      .sort((a, b) => b.modified - a.modified);

    res.json({ videos });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/video/file', (req, res) => {
  const filePath = req.query.path;

  if (!filePath) {
    return res.status(400).json({ error: '请提供视频文件路径' });
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: '文件不存在' });
  }

  const ext = path.extname(filePath).toLowerCase();
  if (!VIDEO_EXTENSIONS.includes(ext)) {
    return res.status(400).json({ error: '不支持的文件格式' });
  }

  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  let stream;
  if (range) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!match || (match[1] === '' && match[2] === '')) {
      return res.status(416).json({ error: '无效的 Range 请求' });
    }
    let start, end;
    if (match[1] === '') {
      const suffixLen = parseInt(match[2], 10);
      start = fileSize - suffixLen;
      end = fileSize - 1;
    } else {
      start = parseInt(match[1], 10);
      end = match[2] === '' ? fileSize - 1 : parseInt(match[2], 10);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
      return res.status(416).json({ error: '无效的 Range 请求' });
    }
    if (end >= fileSize) end = fileSize - 1;
    const chunksize = (end - start) + 1;
    stream = fs.createReadStream(filePath, { start, end });

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': mime
    });
  } else {
    stream = fs.createReadStream(filePath);
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': mime
    });
  }

  stream.on('error', () => { try { res.destroy(); } catch (_) {} });
  req.on('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.pipe(res);
});

app.get('/api/video/info', (req, res) => {
  const filePath = req.query.path;

  if (!filePath) {
    return res.status(400).json({ error: '请提供视频文件路径' });
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: '文件不存在' });
  }

  try {
    const stats = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();

    res.json({
      name: path.basename(filePath),
      path: filePath,
      size: stats.size,
      extension: ext,
      created: stats.birthtime,
      modified: stats.mtime
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 仅允许扩展通过 POST 唤起安装包自带的选择器。请求不能指定程序、参数或默认目录。
let activePicker = null;
app.post('/api/choose-directory', (req, res) => {
  if (!/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin || '') || !req.is('application/json')) {
    return res.status(403).json({ error: '仅限扩展使用' });
  }
  if (activePicker) return res.status(409).json({ error: '选择器已打开' });
  const picker = desktop.helper;
  if (!['darwin', 'win32'].includes(process.platform) || !fs.existsSync(picker)) {
    return res.status(501).json({ error: '当前服务不支持系统选择器' });
  }
  const child = execFile(picker, [], { windowsHide: true, timeout: 120000, encoding: 'utf8' }, (err, dir) => {
    activePicker = null;
    if (res.destroyed) return;
    if (err || (dir && !path.isAbsolute(dir))) {
      return res.status(503).json({ error: '系统选择器不可用' });
    }
    res.json({ path: dir || null }); // 取消时不切换目录
  });
  activePicker = child;
  res.on('close', () => {
    if (!res.writableEnded && activePicker === child) child.kill();
  });
});

app.get('/api/directories', (req, res) => {
  const basePath = req.query.path || process.env.HOME;

  try {
    const items = fs.readdirSync(basePath, { withFileTypes: true });
    const directories = items
      .filter(item => item.isDirectory() && !item.name.startsWith('.'))
      .map(item => ({
        name: item.name,
        path: path.join(basePath, item.name)
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({ directories, currentPath: basePath, parentPath: path.dirname(basePath) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), windowsShutdown: desktop.windowsShutdown });
});

const server = app.listen(PORT, () => {
  const actualPort = server.address().port;
  console.log(`视频文件服务运行在 http://localhost:${actualPort}`);
  console.log('支持的格式:', VIDEO_EXTENSIONS.join(', '));
  console.log('发布历史记录将保存到:', HISTORY_FILE);
});
