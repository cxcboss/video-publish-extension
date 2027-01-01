const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('node:child_process');
const desktop = require('./desktop');
const agent = require('./agent');
const { historyPage } = require('./insights');

const app = express();
const rawPort = String(process.env.PORT ?? '').trim();
const parsedPort = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
const PORT = rawPort === '0' ? 0 : (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3000);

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
    if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
      const hn = originHostname(origin);
      if (!LOOPBACK_HOSTS.has(hn) && !ALLOWED_ORIGIN_HOSTS.has(hn)) {
        return res.status(403).json({ error: '拒绝访问：来源不受信任' });
      }
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-VPE-Extension-Token');
    res.setHeader('Vary', 'Origin');
  } else if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ error: '拒绝访问：跨站请求' });
  }

  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use(express.json({ limit: '5mb' }));

// ========== 原子落盘与 JSON 容错加载 ==========

/**
 * 原子写入 JSON 文件：先写入同目录临时文件再 rename 替换，防止强杀或断电导致目标文件截断损坏
 */
async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, content, 'utf8');
    // Windows 偶发杀毒/索引器短时占用目标文件，rename 做有限重试
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.promises.rename(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || attempt === 3) throw err;
        await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
    throw lastErr;
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 安全加载 JSON 数组文件；文件损坏时自动保留 .corrupt.<ts>.bak 备份后再回退空数组
 */
function loadJsonArray(filePath, label) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    throw new Error('根结构不是数组');
  } catch (e) {
    console.error(`加载${label}失败:`, e.message);
    try {
      if (fs.existsSync(filePath)) {
        const backup = `${filePath}.corrupt.${Date.now()}.bak`;
        fs.copyFileSync(filePath, backup);
        console.error(`已备份损坏的${label}文件至:`, backup);
      }
    } catch (bakErr) {
      console.error(`备份损坏的${label}失败:`, bakErr.message);
    }
    return [];
  }
}

// ========== 历史记录（内存缓存 + 串行原子写队列） ==========

let historyCache = null;
let writeChain = Promise.resolve();

function loadHistory() {
  if (historyCache !== null) return historyCache;
  historyCache = loadJsonArray(HISTORY_FILE, '历史记录');
  return historyCache;
}

function saveHistory(history) {
  historyCache = Array.isArray(history) ? history.slice(0, MAX_HISTORY) : [];
  const snapshot = JSON.stringify(historyCache, null, 2);
  writeChain = writeChain
    .then(() => atomicWriteFile(HISTORY_FILE, snapshot))
    .catch(err => console.error('保存历史记录失败:', err.message));
}

// ========== 重发队列（历史页 → 插件恢复入口） ==========

let retryCache = null;
let retryWriteChain = Promise.resolve();

function loadRetryQueue() {
  if (retryCache !== null) return retryCache;
  retryCache = loadJsonArray(RETRY_FILE, '重发队列');
  return retryCache;
}

function saveRetryQueue(items) {
  retryCache = Array.isArray(items) ? items : [];
  const snapshot = JSON.stringify(retryCache, null, 2);
  retryWriteChain = retryWriteChain
    .then(() => atomicWriteFile(RETRY_FILE, snapshot))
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
const agentBridge = agent.registerAgent(app, {
  extensions: VIDEO_EXTENSIONS,
  getPort: () => server.address()?.port || PORT,
  loadHistory
});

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
        try {
          const stats = fs.statSync(filePath);
          if (!stats.isFile()) return null;
          return {
            name: file,
            path: filePath,
            size: stats.size,
            modified: stats.mtime
          };
        } catch (err) {
          console.warn('跳过无法读取的视频条目:', filePath, err.message);
          return null;
        }
      })
      .filter(Boolean)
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

function listWindowsDrives() {
  const drives = [];
  // 从 C: 开始扫描（跳过 A:/B: 软驱，避免阻塞或弹出无盘符异常）
  for (let code = 67; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(root)) drives.push({ name: root, path: root });
    } catch (_) {}
  }
  return drives;
}

function readDiskExtensionVersion() {
  const candidates = [];
  if (process.env.VPE_EXTENSION_DIR) candidates.push(process.env.VPE_EXTENSION_DIR);
  candidates.push(path.resolve(__dirname, '..', 'chrome-extension'));
  for (const dir of candidates) {
    try {
      const manifestPath = path.join(dir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (typeof manifest?.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifest.version)) {
        return manifest.version;
      }
    } catch (_) {}
  }
  return null;
}

app.get('/api/directories', (req, res) => {
  const requested = typeof req.query.path === 'string' ? req.query.path.trim() : '';

  if (process.platform === 'win32' && (requested === '__DRIVES__' || requested === '/')) {
    return res.json({
      directories: listWindowsDrives(),
      currentPath: '',
      parentPath: null,
      isDriveRoot: true
    });
  }

  let basePath = requested || os.homedir() || process.env.HOME || '/';
  // Windows 下把 "C:" 规范化为 "C:\\"，防止 path.join('C:', sub) 拼出盘符相对路径
  if (process.platform === 'win32' && /^[A-Za-z]:$/.test(basePath)) {
    basePath += '\\';
  }

  try {
    const items = fs.readdirSync(basePath, { withFileTypes: true });
    const directories = items
      .filter(item => item.isDirectory() && !item.name.startsWith('.'))
      .map(item => ({
        name: item.name,
        path: path.join(basePath, item.name)
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const parent = path.dirname(basePath);
    const parentPath = (process.platform === 'win32' && parent === basePath)
      ? '__DRIVES__'
      : parent;

    res.json({ directories, currentPath: basePath, parentPath, isDriveRoot: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    port: server.address()?.port || PORT,
    windowsShutdown: desktop.windowsShutdown,
    diskExtensionVersion: readDiskExtensionVersion(),
    agentReady: true,
    extensionOnline: agentBridge.isExtensionOnline()
  });
});

const server = app.listen(PORT, () => {
  const actualPort = server.address().port;
  console.log(`视频文件服务运行在 http://localhost:${actualPort}`);
  console.log('支持的格式:', VIDEO_EXTENSIONS.join(', '));
  console.log('发布历史记录将保存到:', HISTORY_FILE);
});

// 优雅退出：等待历史记录和重发队列的原子写队列落盘后再退出
let shuttingDown = false;
function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {});
  Promise.allSettled([writeChain, retryWriteChain]).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
