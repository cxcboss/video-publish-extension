'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MAX_JOBS = 50;
const MAX_ITEMS_PER_JOB = 50;
const MAX_QR_BYTES = 2 * 1024 * 1024;
const EXTENSION_ONLINE_TTL_MS = 20000;
const EXTENSION_ACTIVE_TTL_MS = 4500;
const WAKE_URL_RE = /^http:\/\/(localhost|127\.0\.0\.1):\d{1,5}\/agent-wake$/;
const CHROME_EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

/**
 * 获取各平台默认的用户级可写应用数据目录（用于只读安装目录/DMG 下的安全落盘）
 */
function getDefaultUserDataDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'AIVideoPublisher');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AIVideoPublisher');
  }
  return path.join(os.homedir(), '.config', 'ai-video-publisher');
}

/**
 * 解析默认 Agent 密钥文件路径：
 * 优先使用环境变量 VPE_AGENT_TOKEN_FILE；否则若服务目录不可写（例如只读 DMG 或受保护的安装目录），
 * 自动回退至用户应用数据目录，保证 server.js 与 mcp-server.js 共享同一份可写密钥。
 */
function resolveDefaultTokenFile(serviceDir = __dirname) {
  if (process.env.VPE_AGENT_TOKEN_FILE) return process.env.VPE_AGENT_TOKEN_FILE;
  const localCandidate = path.join(serviceDir, 'agent_token.json');
  try {
    if (fs.existsSync(localCandidate)) return localCandidate;
    fs.accessSync(serviceDir, fs.constants.W_OK);
    return localCandidate;
  } catch (_) {
    return path.join(getDefaultUserDataDir(), 'agent_token.json');
  }
}

/**
 * 读取或原子排他创建本机专属 Agent 安全钥匙（wx + 0600，防止并发覆盖导致脱节或权限暴露）
 */
function loadOrCreateAgentToken(tokenFile) {
  const tryLoadOrCreate = (targetFile) => {
    const readExisting = () => {
      if (!fs.existsSync(targetFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
      if (typeof parsed?.token === 'string' && parsed.token.length >= 32) {
        return parsed.token;
      }
      return null;
    };

    try {
      const existing = readExisting();
      if (existing) return existing;
    } catch (_) {}

    const token = crypto.randomBytes(32).toString('base64url');
    const payload = JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });

    try {
      fs.writeFileSync(targetFile, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return token;
    } catch (err) {
      if (err.code === 'EEXIST') {
        // 并发进程刚刚创建成功，直接重读以保证两方拿到同一把钥匙
        try {
          const raced = readExisting();
          if (raced) return raced;
        } catch (_) {}
        // 文件已存在但内容损坏，采用同目录 0600 临时文件原子替换修复
        const tmp = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, targetFile);
        return token;
      }
      throw err;
    }
  };

  try {
    return tryLoadOrCreate(tokenFile);
  } catch (err) {
    if (['EROFS', 'EACCES', 'EPERM'].includes(err.code)) {
      const fallbacks = [
        path.join(getDefaultUserDataDir(), 'agent_token.json'),
        path.join(os.tmpdir(), 'vpe-agent-token.json')
      ].filter(p => p !== tokenFile);
      for (const fallback of fallbacks) {
        try {
          return tryLoadOrCreate(fallback);
        } catch (_) {}
      }
    }
    throw new Error(`无法创建 Agent 密钥文件 (${tokenFile}): ${err.message}`);
  }
}

/**
 * 恒定时间比对两个字符串令牌
 */
function safeEqualToken(providedStr, expectedStr) {
  if (typeof providedStr !== 'string' || typeof expectedStr !== 'string' || !expectedStr) return false;
  const provided = Buffer.from(providedStr, 'utf8');
  const expected = Buffer.from(expectedStr, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

/**
 * 恒定时间比对 Bearer 令牌，避免时序侧信道泄露
 */
function verifyBearerToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !expectedToken) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return safeEqualToken(match[1].trim(), expectedToken);
}

/**
 * 查找系统默认安装的 Google Chrome 可执行文件（Windows 用，macOS 直接走 open -a "Google Chrome"）
 */
function findWindowsChromeExecutable() {
  const candidates = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].filter(Boolean);
  for (const exe of candidates) {
    try {
      if (fs.existsSync(exe)) return exe;
    } catch (_) {}
  }
  return null;
}

/**
 * 启动或唤醒用户默认 Chrome 并打开极简唤醒页，确保休眠的 MV3 Service Worker 在 1 秒内苏醒接单
 */
function launchDefaultChrome(wakeUrl) {
  if (typeof wakeUrl !== 'string' || !WAKE_URL_RE.test(wakeUrl)) {
    throw new Error('非法的唤醒地址');
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', ['-a', 'Google Chrome', wakeUrl], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return { launched: true, method: 'mac-open' };
  }
  if (process.platform === 'win32') {
    const exe = findWindowsChromeExecutable();
    if (exe) {
      const child = spawn(exe, [wakeUrl], { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', () => {});
      child.unref();
      return { launched: true, method: 'win-chrome-exe' };
    }
    const child = spawn('cmd', ['/c', 'start', '', 'chrome', wakeUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return { launched: true, method: 'win-cmd-start' };
  }
  return { launched: false, method: 'unsupported-platform' };
}

/**
 * 规范化并校验 Agent 提交的批量视频发布任务列表
 */
function buildAgentTasks(rawItems, extensions) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error('items 必须是非空数组，至少提供 1 条待发布视频');
  }
  if (rawItems.length > MAX_ITEMS_PER_JOB) {
    throw new Error(`单次最多提交 ${MAX_ITEMS_PER_JOB} 条视频任务`);
  }

  const expanded = [];
  const platformOrder = ['douyin', 'weixin'];
  const stagedByPlatform = { douyin: [], weixin: [] };

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') {
      throw new Error(`第 ${i + 1} 条任务格式无效`);
    }
    const filePath = typeof item.videoPath === 'string' ? item.videoPath.trim() : '';
    if (!filePath || !path.isAbsolute(filePath)) {
      throw new Error(`第 ${i + 1} 条任务的 videoPath 必须是本地绝对路径`);
    }
    let stats;
    try {
      stats = fs.statSync(filePath);
    } catch (_) {
      throw new Error(`第 ${i + 1} 条视频文件不存在或无法读取: ${filePath}`);
    }
    if (!stats.isFile()) {
      throw new Error(`第 ${i + 1} 条路径不是视频文件: ${filePath}`);
    }
    const ext = path.extname(filePath).toLowerCase();
    if (!extensions.includes(ext)) {
      throw new Error(`第 ${i + 1} 条不支持的视频格式 (${ext || '无扩展名'}): ${path.basename(filePath)}`);
    }

    const rawPlatforms = Array.isArray(item.platforms)
      ? item.platforms
      : (typeof item.platform === 'string' ? [item.platform] : []);
    const platforms = platformOrder.filter(p => rawPlatforms.includes(p));
    if (platforms.length === 0) {
      throw new Error(`第 ${i + 1} 条任务必须至少选择一个有效平台（douyin 或 weixin）`);
    }

    let normalizedSchedule = null;
    if (item.scheduledTime !== undefined && item.scheduledTime !== null && String(item.scheduledTime).trim() !== '') {
      const normalized = String(item.scheduledTime).trim().replace('T', ' ');
      if (!/^\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{1,2}/.test(normalized)) {
        throw new Error(`第 ${i + 1} 条定时时间格式无效，请使用 YYYY-MM-DD HH:MM`);
      }
      normalizedSchedule = normalized;
    }

    for (const platform of platforms) {
      const entry = {
        name: path.basename(filePath),
        filePath,
        videoDir: path.dirname(filePath),
        size: stats.size,
        platform,
        title: typeof item.title === 'string' ? item.title.trim() : '',
        description: typeof item.description === 'string' ? item.description : '',
        topics: item.topics !== undefined ? item.topics : undefined,
        activity: item.activity !== undefined ? item.activity : undefined,
        douyinActivity: item.douyinActivity !== undefined ? item.douyinActivity : undefined,
        weixinActivity: item.weixinActivity !== undefined ? item.weixinActivity : undefined,
        declareOriginal: typeof item.declareOriginal === 'boolean' ? item.declareOriginal : undefined,
        // 显式 null 表示 Agent 要求立即发布，避免混发时被同批其他定时任务污染
        scheduledTime: normalizedSchedule,
        autoPublish: typeof item.autoPublish === 'boolean' ? item.autoPublish : true
      };
      stagedByPlatform[platform].push(entry);
    }
  }

  for (const platform of platformOrder) {
    const group = stagedByPlatform[platform];
    group.forEach((task, platformIndex) => {
      expanded.push({
        ...task,
        taskIndex: expanded.length,
        platformIndex,
        platformTotal: group.length
      });
    });
  }

  return expanded;
}

/**
 * 解析 data URL 或纯 base64 二维码图片并以 0600 权限保存到临时文件，返回标准化结构
 */
function saveLoginQrImage(qrDataUrl, platform, qrDir) {
  if (typeof qrDataUrl !== 'string' || !qrDataUrl.trim()) return null;
  let mimeType = 'image/png';
  let base64 = qrDataUrl.trim();
  const dataMatch = base64.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (dataMatch) {
    mimeType = dataMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataMatch[1].toLowerCase();
    base64 = dataMatch[2].replace(/\s+/g, '');
  } else if (!/^[A-Za-z0-9+/=]+$/.test(base64)) {
    return null;
  }

  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_QR_BYTES) return null;

  const ext = mimeType === 'image/jpeg' ? 'jpg' : (mimeType === 'image/webp' ? 'webp' : 'png');
  const safePlatform = platform === 'douyin' ? 'douyin' : 'weixin';
  let filePath = null;
  const candidateDirs = [qrDir, path.join(getDefaultUserDataDir(), 'logs'), os.tmpdir()].filter(Boolean);
  for (const dir of candidateDirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `login-qr-${safePlatform}.${ext}`);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buffer, { mode: 0o600 });
      fs.renameSync(tmp, target);
      filePath = target;
      break;
    } catch (err) {
      if (dir === candidateDirs[candidateDirs.length - 1]) {
        console.error('保存登录二维码图片失败:', err.message);
      }
    }
  }

  return { base64, mimeType, filePath };
}

function removeQrFileSafely(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

/**
 * 注册 Agent 收件箱、Chrome 自动唤醒与登录二维码回传路由
 */
function registerAgent(app, {
  extensions,
  getPort,
  loadHistory,
  tokenFile = resolveDefaultTokenFile(__dirname),
  qrDir = process.env.VPE_LOG_DIR || path.join(path.dirname(tokenFile), 'logs'),
  extensionSessionToken = process.env.VPE_EXTENSION_SESSION || null,
  chromeLauncher = launchDefaultChrome
}) {
  const agentToken = loadOrCreateAgentToken(tokenFile);

  const extensionState = {
    lastHeartbeatAt: 0,
    version: null,
    isPublishing: false,
    currentJobId: null,
    boundOrigin: null
  };

  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {string[]} */
  const jobOrder = [];
  let pendingCommands = [];

  function isExtensionOnline(ttlMs = EXTENSION_ONLINE_TTL_MS) {
    return extensionState.lastHeartbeatAt > 0 && (Date.now() - extensionState.lastHeartbeatAt) <= ttlMs;
  }

  function clearJobLoginPrompt(job) {
    if (!job?.loginPrompt) return;
    removeQrFileSafely(job.loginPrompt.qrFilePath);
    job.loginPrompt = null;
  }

  function trimOldJobs() {
    while (jobOrder.length > MAX_JOBS) {
      const oldest = jobOrder.shift();
      if (oldest) {
        const oldJob = jobs.get(oldest);
        clearJobLoginPrompt(oldJob);
        jobs.delete(oldest);
      }
    }
  }

  function getActiveJob() {
    for (let i = jobOrder.length - 1; i >= 0; i--) {
      const j = jobs.get(jobOrder[i]);
      if (j && ['pending', 'claimed', 'running', 'waiting_login'].includes(j.status)) return j;
    }
    return null;
  }

  function requireAgentAuth(req, res, next) {
    if (!verifyBearerToken(req.headers.authorization, agentToken)) {
      return res.status(403).json({ error: '拒绝访问：缺少或无效的 Agent 访问密钥' });
    }
    next();
  }

  /**
   * 扩展通道安全校验：
   * 1) 必须为合法 chrome-extension://[a-p]{32} Origin 且 Content-Type: application/json
   * 2) 若桌面端注入了 VPE_EXTENSION_SESSION，强制校验 X-VPE-Extension-Token
   * 3) 自动绑定首个在线的扩展 Origin（离线超时后允许重绑），防止浏览器内其他扩展抢单或注入钓鱼二维码
   */
  function requireExtensionOrigin(req, res, next) {
    const origin = req.headers.origin || '';
    if (!CHROME_EXT_ORIGIN_RE.test(origin) || !req.is('application/json')) {
      return res.status(403).json({ error: '仅限视频发布助手浏览器扩展调用' });
    }
    if (extensionSessionToken) {
      const headerToken = req.headers['x-vpe-extension-token'];
      if (!safeEqualToken(String(headerToken || ''), extensionSessionToken)) {
        return res.status(403).json({ error: '扩展会话令牌校验失败' });
      }
    }
    if (extensionState.boundOrigin && extensionState.boundOrigin !== origin && isExtensionOnline(60000)) {
      return res.status(403).json({ error: '扩展身份不匹配，已拒绝非本插件请求' });
    }
    extensionState.boundOrigin = origin;
    next();
  }

  function sanitizeJobForResponse(job, includeQrBase64 = true) {
    if (!job) return null;
    const loginPrompt = job.loginPrompt
      ? {
          platform: job.loginPrompt.platform,
          mode: job.loginPrompt.mode,
          nickname: job.loginPrompt.nickname || null,
          message: job.loginPrompt.message || '',
          qrFilePath: job.loginPrompt.qrFilePath || null,
          qrMimeType: job.loginPrompt.qrMimeType || null,
          qrImageBase64: includeQrBase64 ? (job.loginPrompt.qrImageBase64 || null) : undefined,
          updatedAt: job.loginPrompt.updatedAt
        }
      : null;

    return {
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      summary: job.summary || '',
      error: job.error || '',
      preferQuickLogin: job.preferQuickLogin,
      currentIndex: job.currentIndex,
      totalTasks: job.tasks.length,
      loginPrompt,
      tasks: job.tasks.map((t, idx) => ({
        index: idx,
        platform: t.platform,
        name: t.name,
        filePath: t.filePath,
        title: t.title || '',
        activity: t.activity ?? t[`${t.platform}Activity`] ?? null,
        declareOriginal: t.declareOriginal,
        scheduledTime: job.taskStatuses[idx]?.scheduledTime ?? t.scheduledTime ?? null,
        autoPublish: t.autoPublish,
        status: job.taskStatuses[idx]?.status || 'pending',
        stage: job.taskStatuses[idx]?.stage || 'idle',
        error: job.taskStatuses[idx]?.error || ''
      }))
    };
  }

  // ── 极简 Chrome 扩展唤醒页（不承载任何敏感信息，仅触发 content/wake.js 叫醒扩展 SW） ──
  app.get('/agent-wake', (req, res) => {
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(`<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>正在唤醒视频发布助手</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#1e1e1e;color:#e5e5e5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}p{font-size:14px;opacity:.85}</style>
</head>
<body><p id="vpe-wake-msg">正在唤醒「视频发布助手」扩展接单，本页面将自动关闭…</p></body>
</html>`);
  });

  // ── Agent/MCP 端接口（强制 Bearer Token 认证） ──

  app.get('/api/agent/status', requireAgentAuth, (req, res) => {
    const active = getActiveJob();
    res.json({
      serverOnline: true,
      port: getPort(),
      extensionOnline: isExtensionOnline(),
      extensionVersion: extensionState.version,
      extensionPublishing: extensionState.isPublishing,
      lastHeartbeatAt: extensionState.lastHeartbeatAt || null,
      activeJob: active ? sanitizeJobForResponse(active, false) : null
    });
  });

  app.post('/api/agent/ensure-chrome', requireAgentAuth, (req, res) => {
    const force = req.body?.force === true;
    if (!force && isExtensionOnline(EXTENSION_ACTIVE_TTL_MS)) {
      return res.json({ online: true, launched: false });
    }
    const wakeUrl = `http://localhost:${getPort()}/agent-wake`;
    const result = chromeLauncher(wakeUrl);
    res.json({
      online: isExtensionOnline(),
      launched: result.launched,
      method: result.method,
      wakeUrl
    });
  });

  app.post('/api/agent/jobs', requireAgentAuth, (req, res) => {
    const existing = getActiveJob();
    if (existing || (extensionState.isPublishing && isExtensionOnline())) {
      return res.status(409).json({
        error: '当前已有发布任务正在执行，请等待完成或先调用停止任务',
        activeJobId: existing?.id || extensionState.currentJobId || null
      });
    }

    let tasks;
    try {
      tasks = buildAgentTasks(req.body?.items, extensions);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const preferQuickLogin = req.body?.preferQuickLogin !== false;
    const autoRetry = req.body?.autoRetry !== false;
    const retryFailure = req.body?.retryFailure !== false;
    const maxRetries = Math.min(5, Math.max(1, parseInt(req.body?.maxRetries, 10) || 1));
    const timeoutSeconds = Math.min(600, Math.max(60, parseInt(req.body?.timeoutSeconds, 10) || 150));

    const job = {
      id: crypto.randomUUID(),
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      preferQuickLogin,
      currentIndex: 0,
      summary: '等待浏览器扩展接单',
      error: '',
      loginPrompt: null,
      tasks,
      settings: {
        autoRetry,
        retryFailure,
        maxRetries,
        timeoutSeconds,
        preferQuickLogin,
        // Agent 任务由每条 task.scheduledTime 独立控制定时与立即发布，绝不全局污染
        scheduledPublish: false,
        scheduleTime: '',
        declareOriginal: false,
        customTopicsEnabled: false,
        customActivityEnabled: false,
        splitActivityEnabled: false,
        autoShutdown: false
      },
      taskStatuses: tasks.map(t => ({
        status: 'pending',
        stage: 'idle',
        error: '',
        scheduledTime: t.scheduledTime
      }))
    };

    jobs.set(job.id, job);
    jobOrder.push(job.id);
    trimOldJobs();

    let chromeLaunch = { launched: false };
    if (req.body?.launchChrome !== false && !isExtensionOnline(EXTENSION_ACTIVE_TTL_MS)) {
      chromeLaunch = chromeLauncher(`http://localhost:${getPort()}/agent-wake`);
    }

    res.status(201).json({
      success: true,
      job: sanitizeJobForResponse(job, true),
      extensionOnline: isExtensionOnline(),
      chromeLaunched: chromeLaunch.launched
    });
  });

  app.get('/api/agent/jobs/:id', requireAgentAuth, (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: '未找到对应的发布任务' });
    res.json({
      job: sanitizeJobForResponse(job, true),
      extensionOnline: isExtensionOnline()
    });
  });

  app.post('/api/agent/jobs/:id/switch-qr', requireAgentAuth, (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: '未找到对应的发布任务' });
    job.preferQuickLogin = false;
    job.updatedAt = new Date().toISOString();
    pendingCommands.push({ type: 'switch_to_qr', jobId: job.id, createdAt: Date.now() });
    res.json({ success: true, message: '已向浏览器发送切换扫码登录指令' });
  });

  app.post('/api/agent/jobs/:id/stop', requireAgentAuth, (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: '未找到对应的发布任务' });
    if (job.status === 'pending' || !isExtensionOnline()) {
      // 扩展离线或尚未接单时立即终止本地任务态，避免任务永久卡死 409
      job.status = 'stopped';
      job.summary = job.status === 'pending' ? '任务在接单前已取消' : '扩展已离线，已在本地强制终止任务';
      clearJobLoginPrompt(job);
      if (extensionState.currentJobId === job.id) {
        extensionState.isPublishing = false;
        extensionState.currentJobId = null;
      }
      pendingCommands.push({ type: 'stop_job', jobId: job.id, createdAt: Date.now() });
      job.updatedAt = new Date().toISOString();
      return res.json({ success: true, job: sanitizeJobForResponse(job, false) });
    }
    pendingCommands.push({ type: 'stop_job', jobId: job.id, createdAt: Date.now() });
    job.summary = '正在停止发布任务...';
    job.updatedAt = new Date().toISOString();
    res.json({ success: true, job: sanitizeJobForResponse(job, false) });
  });

  app.get('/api/agent/history', requireAgentAuth, (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const platform = ['douyin', 'weixin'].includes(req.query.platform) ? req.query.platform : null;
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : null;
    let list = loadHistory();
    if (platform) list = list.filter(r => r.platform === platform);
    if (status) list = list.filter(r => r.status === status);
    res.json({ total: list.length, items: list.slice(0, limit) });
  });

  // ── Chrome 扩展内部通道（强制 chrome-extension:// + JSON + 扩展身份锁定校验） ──

  app.post('/api/agent/extension/heartbeat', requireExtensionOrigin, (req, res) => {
    extensionState.lastHeartbeatAt = Date.now();
    if (typeof req.body?.version === 'string') extensionState.version = req.body.version;
    extensionState.isPublishing = req.body?.isPublishing === true;
    extensionState.currentJobId = typeof req.body?.currentJobId === 'string' ? req.body.currentJobId : null;

    const pendingJob = Array.from(jobs.values()).find(j => j.status === 'pending');
    const commands = pendingCommands.splice(0, pendingCommands.length);
    res.json({
      ok: true,
      hasPendingJob: !!pendingJob,
      pendingJobId: pendingJob?.id || null,
      commands
    });
  });

  app.post('/api/agent/extension/claim', requireExtensionOrigin, (req, res) => {
    extensionState.lastHeartbeatAt = Date.now();
    const pendingJob = Array.from(jobs.values()).find(j => j.status === 'pending');
    if (!pendingJob) return res.json({ job: null });
    pendingJob.status = 'running';
    pendingJob.summary = '浏览器扩展已接单，开始执行';
    pendingJob.updatedAt = new Date().toISOString();
    extensionState.isPublishing = true;
    extensionState.currentJobId = pendingJob.id;
    res.json({
      job: {
        id: pendingJob.id,
        tasks: pendingJob.tasks,
        settings: pendingJob.settings,
        preferQuickLogin: pendingJob.preferQuickLogin
      }
    });
  });

  app.post('/api/agent/extension/update', requireExtensionOrigin, (req, res) => {
    extensionState.lastHeartbeatAt = Date.now();
    const { jobId, status, currentIndex, summary, error, taskUpdate, clearLogin } = req.body || {};
    const job = jobs.get(jobId);
    if (!job) return res.status(404).json({ error: '任务不存在' });

    if (typeof status === 'string' && ['running', 'waiting_login', 'completed', 'stopped', 'failed'].includes(status)) {
      job.status = status;
      if (['completed', 'stopped', 'failed'].includes(status)) {
        clearJobLoginPrompt(job);
        extensionState.isPublishing = false;
        extensionState.currentJobId = null;
      }
    }
    if (Number.isInteger(currentIndex) && currentIndex >= 0) job.currentIndex = currentIndex;
    if (typeof summary === 'string') job.summary = summary;
    if (typeof error === 'string') job.error = error;
    if (clearLogin) clearJobLoginPrompt(job);

    if (taskUpdate && Number.isInteger(taskUpdate.index) && job.taskStatuses[taskUpdate.index]) {
      const target = job.taskStatuses[taskUpdate.index];
      if (typeof taskUpdate.status === 'string') target.status = taskUpdate.status;
      if (typeof taskUpdate.stage === 'string') target.stage = taskUpdate.stage;
      if (typeof taskUpdate.error === 'string') target.error = taskUpdate.error;
      if (typeof taskUpdate.scheduledTime === 'string' || taskUpdate.scheduledTime === null) {
        target.scheduledTime = taskUpdate.scheduledTime;
      }
    }

    job.updatedAt = new Date().toISOString();
    res.json({ ok: true });
  });

  app.post('/api/agent/extension/login-prompt', requireExtensionOrigin, (req, res) => {
    extensionState.lastHeartbeatAt = Date.now();
    const { jobId, platform, mode, nickname, message, qrDataUrl } = req.body || {};
    const job = jobs.get(jobId);
    if (!job) return res.status(404).json({ error: '任务不存在' });

    const savedQr = qrDataUrl ? saveLoginQrImage(qrDataUrl, platform, qrDir) : null;
    job.status = 'waiting_login';
    job.summary = message || (mode === 'quick_login' ? '等待电脑微信确认快捷登录' : '等待手机扫码登录');
    job.loginPrompt = {
      platform: platform === 'douyin' ? 'douyin' : 'weixin',
      mode: mode === 'quick_login' ? 'quick_login' : 'qr_code',
      nickname: typeof nickname === 'string' ? nickname : null,
      message: job.summary,
      qrImageBase64: savedQr?.base64 || null,
      qrMimeType: savedQr?.mimeType || null,
      qrFilePath: savedQr?.filePath || null,
      updatedAt: new Date().toISOString()
    };
    job.updatedAt = new Date().toISOString();
    res.json({ ok: true, hasQr: !!savedQr, qrFilePath: savedQr?.filePath || null });
  });

  return {
    agentToken,
    tokenFile,
    isExtensionOnline
  };
}

module.exports = {
  registerAgent,
  resolveDefaultTokenFile,
  loadOrCreateAgentToken,
  verifyBearerToken,
  buildAgentTasks,
  saveLoginQrImage,
  launchDefaultChrome
};
