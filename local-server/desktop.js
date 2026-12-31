'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

const helper = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'video-folder-picker.exe' : 'video-folder-picker');
const canRecycle = ['win32', 'darwin'].includes(process.platform) && fs.existsSync(helper);
const session = process.platform === 'win32' && /^[\w-]{43}=$/.test(process.env.VPE_WINDOWS_SESSION || '')
  ? process.env.VPE_WINDOWS_SESSION : null;

function fromHistory(req) {
  return req.is('application/json') && req.headers.origin === 'http://' + req.headers.host &&
    req.headers['sec-fetch-site'] === 'same-origin';
}

// 应用管理整整一分钟的倒计时，取消时只清除自己的任务。避免排入系统的强制关机队列。
function createPowerTimer(powerOff, timers = globalThis, now = Date.now) {
  let batch = null;
  let pending = null;
  let timer = null;
  let deadline = 0;
  let state = 'idle';
  function cancel() {
    if (timer !== null) timers.clearTimeout(timer);
    timer = pending = batch = null;
    deadline = 0;
    state = 'idle';
  }
  return {
    begin(id) {
      cancel();
      batch = id;
    },
    prepare(id, records, count) {
      if (!id || id !== batch || !records.length || records.length !== count ||
          records.some(r => r.status !== 'success')) return null;
      batch = null;
      pending = { ticket: randomUUID(), expires: now() + 30000 };
      return pending.ticket;
    },
    // 页面未能打开、重复加载或服务重启时，凭据不会再次启动关机。
    activate(ticket) {
      if (!pending || ticket !== pending.ticket || now() >= pending.expires) return false;
      pending = null;
      deadline = now() + 60000;
      state = 'countdown';
      timer = timers.setTimeout(async () => {
        timer = null;
        state = 'requested';
        try { await powerOff(); } catch { if (state === 'requested') state = 'failed'; }
      }, 60000);
      return true;
    },
    status: () => ({ state, remaining: Math.max(0, deadline - now()) }),
    cancel
  };
}

function videoFile(record, extensions) {
  if (!record || typeof record.videoPath !== 'string' || !path.isAbsolute(record.videoPath) ||
      typeof record.videoName !== 'string' || /[\\/\0]/.test(record.videoName) ||
      !extensions.includes(path.extname(record.videoName).toLowerCase())) return null;
  const file = path.join(record.videoPath, record.videoName);
  if (process.platform === 'win32' && (!/^[A-Za-z]:\\/.test(file) || file.slice(2).includes(':'))) return null;
  return file;
}

// 在入库和确认时都核对文件身份，不能仅凭同名路径移走已替换的视频。
function signature(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('仅支持普通视频文件');
  const real = fs.realpathSync.native(file);
  if (path.relative(real, file) !== '') throw Error('不支持链接目录');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join(':');
}

function rememberFile(record, extensions) {
  const file = videoFile(record, extensions);
  try { return file ? signature(file) : null; } catch { return null; }
}

function registerDesktop(app, { loadHistory, saveHistory, extensions,
  recycle = canRecycle && (file => run(helper, ['--trash', file], { windowsHide: true, timeout: 120000 })),
  token = session, power = createPowerTimer(() => run(path.join(process.env.SystemRoot, 'System32', 'shutdown.exe'),
    ['/s', '/t', '0'], { windowsHide: true })) }) {

  let activeBatch;
  app.post('/api/desktop/session', (req, res) => {
    if (!token || !/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin || '') ||
        !req.is('application/json') || req.body?.token !== token) return res.sendStatus(403);
    res.set('Cache-Control', 'no-store');
    const { action, batchId, count } = req.body;
    if (action === 'check') return res.json({ ready: true });
    if (typeof batchId !== 'string' || !batchId || batchId.length > 64) return res.sendStatus(400);
    if (action === 'stop' && activeBatch === batchId) {
      power.cancel();
      activeBatch = null;
      return res.json({ stopped: true });
    }
    if (action === 'begin') {
      activeBatch = batchId;
      power.begin(batchId);
      return res.json({ ready: true });
    }
    if (action !== 'prepare') return res.sendStatus(400);
    const ticket = power.prepare(batchId, loadHistory().filter(r => r.batchId === batchId), count);
    if (!ticket) return res.sendStatus(409);
    res.json({ ticket });
  });

  app.post('/api/shutdown/:action', (req, res) => {
    if (!token || !fromHistory(req)) return res.sendStatus(403);
    const { action } = req.params;
    if (action === 'activate') {
      if (!power.activate(req.body?.ticket)) return res.sendStatus(409);
    } else if (action === 'cancel') {
      if (power.status().state !== 'countdown') return res.sendStatus(409);
      power.cancel();
    } else if (action !== 'status') return res.sendStatus(404);
    res.json(power.status());
  });

  // 只接受当前统计页针对某条真实历史记录的两步操作，不接受客户端传来的文件路径。
  const requests = new Map();
  const busy = new Set();
  app.post('/api/publish-record/:id/trash/:action', async (req, res) => {
    if (!fromHistory(req)) return res.sendStatus(403);
    if (!recycle) return res.status(501).json({ error: '请使用新版桌面应用的本地服务' });
    const record = loadHistory().find(r => r.id === Number(req.params.id));
    const file = videoFile(record, extensions);
    if (!file || record.trashed) return res.status(404).json({ error: '没有可移走的原文件' });
    if (busy.has(file)) return res.sendStatus(409);
    try {
      const current = signature(file);
      // 缺少文件标识的旧记录只允许移动在发布前就存在且此后没有修改过的视频。
      const unchanged = record.fileSignature === undefined
        ? fs.statSync(file).mtimeMs <= Date.parse(record.publishTime) : current === record.fileSignature;
      if (!unchanged) return res.status(409).json({ error: '原文件已改变，已取消操作' });
      const related = loadHistory().filter(r => videoFile(r, extensions) === file && !r.trashed);
      if (req.params.action === 'check') {
        for (const [key, value] of requests) if (value.expires <= Date.now()) requests.delete(key);
        const ticket = randomUUID();
        requests.set(ticket, { id: record.id, file, current, expires: Date.now() + 60000 });
        return res.json({ ticket, file, references: related.length });
      }
      const ticket = requests.get(req.body?.ticket);
      requests.delete(req.body?.ticket);
      if (req.params.action !== 'confirm' || !ticket || ticket.expires <= Date.now() ||
          ticket.id !== record.id || ticket.file !== file || ticket.current !== current) {
        return res.status(409).json({ error: '文件已变化或确认已过期，请重试' });
      }
      busy.add(file);
      try {
        await recycle(file);
        for (const row of related) row.trashed = true;
        saveHistory(loadHistory());
        res.json({ success: true });
      } finally { busy.delete(file); }
    } catch (error) {
      res.status(409).json({ error: error.code === 'ENOENT' ? '原文件已移动或不存在' : '无法移到系统回收站，请检查文件和磁盘权限' });
    }
  });
}

module.exports = { registerDesktop, rememberFile, createPowerTimer, helper, canRecycle, windowsShutdown: !!session };
