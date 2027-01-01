#!/usr/bin/env node
'use strict';

/**
 * 视频发布助手 — 标准 MCP (Model Context Protocol) 桥接服务
 *
 * 零外部依赖，兼容 Claude Desktop / Claude Code / Codex / OpenCode 及任意支持 stdio MCP 的 AI 工具。
 * 职责：
 * 1. 自动检测并拉起本地视频服务 (server.js)，无需手动启动
 * 2. 通过本机专属 Bearer Token 与本地服务安全通信
 * 3. 向 AI 暴露发布视频、查询进度、切换扫码、停止任务、查看历史等工具
 * 4. 遇到未登录需要扫码时，直接返回 MCP 原生 image 内容块（高清二维码）与本地图片路径
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadOrCreateAgentToken } = require('./agent');

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function resolvePort() {
  const raw = String(process.env.PORT || '3000').trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 3000;
}

function readVersion() {
  const candidates = [
    process.env.VPE_EXTENSION_DIR && path.join(process.env.VPE_EXTENSION_DIR, 'manifest.json'),
    path.resolve(__dirname, '..', 'chrome-extension', 'manifest.json')
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (j?.version) return String(j.version);
      }
    } catch (_) {}
  }
  return '2.13.0';
}

const SERVER_VERSION = readVersion();
const PORT = resolvePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TOKEN_FILE = process.env.VPE_AGENT_TOKEN_FILE || path.join(__dirname, 'agent_token.json');

function getAgentToken() {
  if (process.env.VPE_AGENT_TOKEN && process.env.VPE_AGENT_TOKEN.trim().length >= 16) {
    return process.env.VPE_AGENT_TOKEN.trim();
  }
  return loadOrCreateAgentToken(TOKEN_FILE);
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function checkHealth() {
  try {
    const r = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  }
}

/**
 * 若本地视频服务未启动，自动在后台启动 server.js 并等待就绪
 */
async function ensureLocalServer() {
  const existing = await checkHealth();
  if (existing?.status === 'ok' && existing?.agentReady === true) return existing;
  if (existing?.status === 'ok' && existing?.agentReady !== true) {
    throw new Error(`端口 ${PORT} 正在运行旧版或非本助手服务，请先重启桌面助手或更换端口`);
  }

  const serverScript = path.join(__dirname, 'server.js');
  if (!fs.existsSync(serverScript)) {
    throw new Error(`未找到本地服务脚本: ${serverScript}`);
  }

  // 先确保密钥文件存在，保证新拉起的 server.js 与本进程共享同一把钥匙
  getAgentToken();

  const child = spawn(process.execPath, [serverScript], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(PORT),
      VPE_AGENT_TOKEN_FILE: TOKEN_FILE
    },
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  let spawnErr = null;
  child.on('error', err => { spawnErr = err; });
  child.unref();

  for (let i = 0; i < 25; i++) {
    if (spawnErr) throw new Error(`启动本地服务失败: ${spawnErr.message}`);
    await sleep(400);
    const health = await checkHealth();
    if (health?.status === 'ok' && health?.agentReady === true) return health;
  }
  throw new Error(`本地服务启动超时（端口 ${PORT}），请检查桌面助手日志或端口占用`);
}

async function apiRequest(apiPath, { method = 'GET', body } = {}) {
  await ensureLocalServer();
  const token = getAgentToken();
  const headers = {
    Authorization: `Bearer ${token}`
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE_URL}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(data.error || `本地服务请求失败 (HTTP ${r.status})`);
  }
  return data;
}

function platformName(p) {
  return p === 'douyin' ? '抖音' : (p === 'weixin' ? '微信视频号' : String(p || '未知'));
}

function formatJobSummaryText(job, extraNote = '') {
  const lines = [];
  lines.push(`任务 ID：${job.id}`);
  lines.push(`总体状态：${job.status}${job.summary ? `（${job.summary}）` : ''}`);
  if (job.error) lines.push(`错误信息：${job.error}`);

  if (job.loginPrompt) {
    const lp = job.loginPrompt;
    lines.push('');
    lines.push(`【需要登录：${platformName(lp.platform)}】`);
    if (lp.mode === 'quick_login') {
      lines.push(`方式：Mac 微信快捷登录${lp.nickname ? `（账号：${lp.nickname}）` : ''}`);
      lines.push(lp.message || '已在浏览器中点击「微信快捷登录」，请在电脑微信上点击确认登录。');
      lines.push('提示：如无法点击电脑微信，可调用 request_login_qrcode 立即切换为手机扫码登录，或等待约 20 秒自动切出二维码。');
    } else {
      lines.push('方式：手机扫码登录');
      lines.push(lp.message || `请使用${platformName(lp.platform)}手机端扫描二维码完成登录，登录成功后将自动继续发布。`);
      if (lp.qrFilePath) {
        lines.push(`二维码本地图片路径：${lp.qrFilePath}`);
      }
    }
  }

  if (Array.isArray(job.tasks) && job.tasks.length > 0) {
    lines.push('');
    lines.push(`任务明细（共 ${job.tasks.length} 条）：`);
    for (const t of job.tasks) {
      const parts = [
        `${t.index + 1}. [${platformName(t.platform)}] ${t.name}`,
        `状态=${t.status}`,
        t.stage && t.stage !== 'idle' ? `阶段=${t.stage}` : '',
        t.title ? `标题="${t.title}"` : '',
        t.activity ? `活动="${t.activity}"` : '',
        t.scheduledTime ? `定时=${t.scheduledTime}` : '',
        t.autoPublish === false ? '模式=仅填表待人工确认' : '',
        t.error ? `错误=${t.error}` : ''
      ].filter(Boolean);
      lines.push('  - ' + parts.join(' | '));
    }
  }

  if (extraNote) {
    lines.push('');
    lines.push(extraNote);
  }
  return lines.join('\n');
}

function buildJobToolResult(job, extraNote = '') {
  const content = [{ type: 'text', text: formatJobSummaryText(job, extraNote) }];
  if (job?.loginPrompt?.mode === 'qr_code' && job.loginPrompt.qrImageBase64) {
    content.push({
      type: 'image',
      data: job.loginPrompt.qrImageBase64,
      mimeType: job.loginPrompt.qrMimeType || 'image/png'
    });
  }
  return { content };
}

// ========== MCP 工具定义 ==========

const TOOLS = [
  {
    name: 'check_publisher_status',
    description: '检查视频发布助手的本地服务、Chrome 浏览器及扩展连接状态，以及当前是否有正在执行的发布任务。可选自动唤醒默认 Chrome 浏览器。',
    inputSchema: {
      type: 'object',
      properties: {
        launchChrome: {
          type: 'boolean',
          description: '当 Chrome 未运行或扩展未在线时，是否自动启动用户默认 Chrome 浏览器唤醒扩展（默认 false）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'publish_videos',
    description: '向视频发布助手提交一条或多条本地视频发布任务。支持跨任意目录混发，每条视频可独立配置目标平台（抖音/视频号）、标题、文案、话题、活动/星图任务、原创声明、定时时间及是否自动点击发表。若 Chrome 未启动会自动拉起；若遇到未登录，视频号优先触发 Mac 微信快捷登录并支持自动切扫码返回二维码，抖音直接返回高清二维码图片。',
    inputSchema: {
      type: 'object',
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          description: '待发布视频列表，每条视频可来自电脑任意目录并拥有独立配置',
          items: {
            type: 'object',
            required: ['videoPath', 'platforms'],
            properties: {
              videoPath: {
                type: 'string',
                description: '本地视频文件的绝对路径（支持 .mp4/.mov/.avi/.mkv/.flv/.wmv/.webm）'
              },
              platforms: {
                type: 'array',
                minItems: 1,
                items: { type: 'string', enum: ['douyin', 'weixin'] },
                description: '要发布的平台列表：douyin（抖音）、weixin（微信视频号），可同时选两个'
              },
              title: {
                type: 'string',
                description: '可选。单条视频标题（抖音填入作品标题框，视频号填入短标题框）'
              },
              description: {
                type: 'string',
                description: '可选。单条视频正文描述文案'
              },
              topics: {
                type: 'array',
                items: { type: 'string' },
                description: '可选。单条视频话题标签列表，如 ["小游戏", "休闲游戏"]（自动补齐 # 号）'
              },
              activity: {
                type: 'string',
                description: '可选。共用活动/星图任务名称；传空字符串 "" 表示明确不参加任何活动'
              },
              douyinActivity: {
                type: 'string',
                description: '可选。单独指定抖音星图任务名称（优先于 activity）'
              },
              weixinActivity: {
                type: 'string',
                description: '可选。单独指定微信视频号活动名称（优先于 activity）'
              },
              declareOriginal: {
                type: 'boolean',
                description: '可选。视频号是否声明原创（true=勾选原创声明，false=不声明）'
              },
              scheduledTime: {
                type: 'string',
                description: '可选。定时发布时间，本地时区格式 "YYYY-MM-DD HH:MM"；留空表示立即发布'
              },
              autoPublish: {
                type: 'boolean',
                description: '可选。是否自动点击发布按钮（默认 true；设为 false 时上传并填完所有信息后保留页面等待人工确认）'
              }
            },
            additionalProperties: false
          }
        },
        launchChrome: {
          type: 'boolean',
          description: 'Chrome 未启动或扩展休眠时是否自动启动默认 Chrome（默认 true）'
        },
        preferQuickLogin: {
          type: 'boolean',
          description: '视频号未登录时是否优先尝试 Mac 微信快捷登录（默认 true；设为 false 直接切扫码登录）'
        },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: 60,
          description: '提交后等待观察的秒数（默认 20 秒）。期间若遇到需要登录确认或出现二维码，会第一时间提前返回'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_publish_status',
    description: '查询指定发布任务的最新状态、每条视频进度及错误信息。如果当前正等待扫码登录，会同时直接返回最新的高清登录二维码图片。',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'publish_videos 返回的任务 ID' },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: 45,
          description: '可选。轮询等待状态变化的秒数（默认 0 立即返回；例如等待登录确认或等待发布完成时可设 15~30）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'request_login_qrcode',
    description: '当视频号正处于「微信快捷登录」等待确认状态时，立即指令浏览器切换为「扫码登录」并等待返回高清二维码图片。',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: '正在等待登录的任务 ID' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'stop_publish',
    description: '立即停止指定发布任务并关闭发布页面，已发布成功的记录仍会保留。',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: '要停止的任务 ID' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_publish_history',
    description: '查询本机最近的视频发布历史记录，支持按平台和结果状态筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', minimum: 1, maximum: 100, description: '返回条数（默认 20）' },
        platform: { type: 'string', enum: ['douyin', 'weixin'], description: '可选。按平台筛选' },
        status: { type: 'string', enum: ['success', 'failed', 'unknown', 'unpublished', 'draft_ready'], description: '可选。按状态筛选' }
      },
      additionalProperties: false
    }
  }
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'check_publisher_status': {
      let status = await apiRequest('/api/agent/status');
      let launched = false;
      if (args.launchChrome === true && !status.extensionOnline) {
        const res = await apiRequest('/api/agent/ensure-chrome', { method: 'POST', body: {} });
        launched = !!res.launched;
        if (launched) {
          for (let i = 0; i < 15; i++) {
            await sleep(1000);
            status = await apiRequest('/api/agent/status');
            if (status.extensionOnline) break;
          }
        }
      }
      const lines = [
        `本地服务：运行中（端口 ${status.port}）`,
        `Chrome 扩展：${status.extensionOnline ? `在线（v${status.extensionVersion || '未知'}）` : '离线（未检测到扩展心跳，请确认已加载扩展并打开 Chrome）'}`,
        launched ? '操作：已自动尝试启动/唤醒默认 Chrome' : '',
        status.activeJob
          ? `当前活跃任务：${status.activeJob.id}（状态=${status.activeJob.status}，${status.activeJob.summary}）`
          : '当前活跃任务：无（空闲，可直接派发发布任务）'
      ].filter(Boolean);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    case 'publish_videos': {
      const waitSec = Math.min(60, Math.max(0, Number(args.waitSeconds ?? 20)));
      const created = await apiRequest('/api/agent/jobs', {
        method: 'POST',
        body: {
          items: args.items,
          launchChrome: args.launchChrome !== false,
          preferQuickLogin: args.preferQuickLogin !== false
        }
      });

      let job = created.job;
      const deadline = Date.now() + waitSec * 1000;
      let sawRunning = false;

      while (Date.now() < deadline) {
        await sleep(1200);
        const latest = await apiRequest(`/api/agent/jobs/${encodeURIComponent(job.id)}`);
        job = latest.job;
        if (['completed', 'failed', 'stopped'].includes(job.status)) break;
        if (job.status === 'waiting_login' && job.loginPrompt) {
          // 快捷登录已触发或二维码已就绪，立刻返回让用户确认/扫码
          if (job.loginPrompt.mode === 'quick_login' || job.loginPrompt.qrImageBase64) break;
        }
        const curTask = job.tasks?.[job.currentIndex];
        if (job.status === 'running' && curTask && ['uploading', 'filling', 'clicked'].includes(curTask.stage)) {
          sawRunning = true;
          break;
        }
      }

      let note = '';
      if (job.status === 'pending') {
        note = created.chromeLaunched
          ? '已自动尝试打开默认 Chrome，但暂未收到扩展认领。请确认默认 Chrome 已安装并启用新版「视频发布助手」扩展，随后可调用 get_publish_status 继续查看。'
          : '任务已入队，等待扩展接单；可稍后调用 get_publish_status 查看进度。';
      } else if (sawRunning || job.status === 'running') {
        note = '发布流程已正常启动并在后台自动推进，可稍后调用 get_publish_status 查询最终结果。';
      }
      return buildJobToolResult(job, note);
    }

    case 'get_publish_status': {
      if (!args.jobId) throw new Error('请提供 jobId');
      const waitSec = Math.min(45, Math.max(0, Number(args.waitSeconds ?? 0)));
      const first = await apiRequest(`/api/agent/jobs/${encodeURIComponent(args.jobId)}`);
      let job = first.job;
      const startUpdatedAt = job.updatedAt;
      const deadline = Date.now() + waitSec * 1000;

      // 仅当任务已经终态，或在等待过程中状态发生了真实更新时才提前返回
      while (waitSec > 0 && Date.now() < deadline) {
        if (['completed', 'failed', 'stopped'].includes(job.status)) break;
        await sleep(1500);
        const latest = await apiRequest(`/api/agent/jobs/${encodeURIComponent(args.jobId)}`);
        job = latest.job;
        if (['completed', 'failed', 'stopped'].includes(job.status)) break;
        if (job.updatedAt !== startUpdatedAt &&
            (job.status === 'waiting_login' || job.status === 'running')) {
          break;
        }
      }
      return buildJobToolResult(job);
    }

    case 'request_login_qrcode': {
      if (!args.jobId) throw new Error('请提供 jobId');
      await apiRequest(`/api/agent/jobs/${encodeURIComponent(args.jobId)}/switch-qr`, { method: 'POST', body: {} });
      let job = null;
      for (let i = 0; i < 15; i++) {
        await sleep(1000);
        const latest = await apiRequest(`/api/agent/jobs/${encodeURIComponent(args.jobId)}`);
        job = latest.job;
        if (['completed', 'failed', 'stopped'].includes(job.status)) break;
        if (job.loginPrompt?.mode === 'qr_code' && job.loginPrompt.qrImageBase64) break;
      }
      const note = job?.loginPrompt?.mode === 'qr_code'
        ? '已切换为扫码登录并获取最新二维码，扫码成功后将自动继续发布。'
        : '已下发切换扫码指令，若二维码尚未刷新可 2 秒后再调用 get_publish_status 获取。';
      return buildJobToolResult(job, note);
    }

    case 'stop_publish': {
      if (!args.jobId) throw new Error('请提供 jobId');
      const res = await apiRequest(`/api/agent/jobs/${encodeURIComponent(args.jobId)}/stop`, { method: 'POST', body: {} });
      return buildJobToolResult(res.job, '已发送停止指令。');
    }

    case 'list_publish_history': {
      const params = new URLSearchParams();
      if (args.limit) params.set('limit', String(args.limit));
      if (args.platform) params.set('platform', String(args.platform));
      if (args.status) params.set('status', String(args.status));
      const data = await apiRequest(`/api/agent/history?${params.toString()}`);
      if (!data.items?.length) {
        return { content: [{ type: 'text', text: '暂无匹配的发布历史记录。' }] };
      }
      const lines = [`共找到 ${data.total} 条记录，展示最新 ${data.items.length} 条：`];
      for (const r of data.items) {
        lines.push(`- [${platformName(r.platform)}] ${r.videoName} | 状态=${r.status}${r.scheduledTime ? ` | 定时=${r.scheduledTime}` : ''} | 时间=${r.publishTime || ''}${r.error ? ` | 错误=${r.error}` : ''}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    default:
      throw new Error(`未知工具: ${name}`);
  }
}

// ========== JSON-RPC 2.0 传输层（同时兼容 NDJSON 与 Content-Length 帧格式） ==========

let responseMode = 'ndjson'; // 自动跟随客户端的首条消息帧格式

function sendMessage(obj) {
  const json = JSON.stringify(obj);
  if (responseMode === 'content-length') {
    const len = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case 'initialize': {
        const clientVersion = params?.protocolVersion;
        const negotiated = SUPPORTED_PROTOCOLS.includes(clientVersion) ? clientVersion : SUPPORTED_PROTOCOLS[0];
        if (!isNotification) {
          sendMessage({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: negotiated,
              capabilities: { tools: {} },
              serverInfo: { name: 'video-publisher', version: SERVER_VERSION }
            }
          });
        }
        return;
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'initialized':
        return;

      case 'ping':
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result: {} });
        return;

      case 'tools/list':
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result });
        } catch (err) {
          if (!isNotification) {
            sendMessage({
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: `执行失败：${err.message}` }]
              }
            });
          }
        }
        return;
      }

      default:
        if (!isNotification) {
          sendMessage({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
          });
        }
    }
  } catch (err) {
    if (!isNotification) {
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message || 'Internal error' }
      });
    }
  }
}

let recvBuf = Buffer.alloc(0);

function drainBuffer() {
  while (recvBuf.length > 0) {
    // 跳过前置空白行
    let start = 0;
    while (start < recvBuf.length && (recvBuf[start] === 0x0d || recvBuf[start] === 0x0a)) start++;
    if (start > 0) recvBuf = recvBuf.subarray(start);
    if (recvBuf.length === 0) return;

    const headAscii = recvBuf.subarray(0, Math.min(64, recvBuf.length)).toString('ascii');
    // 兼容 Content-Length 帧（含 Content-Type 等多 HTTP 风格头部）与 NDJSON 帧
    if (/^(Content-Length|Content-Type):/i.test(headAscii)) {
      const sepIdx = recvBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) return;
      const headerStr = recvBuf.subarray(0, sepIdx).toString('ascii');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        recvBuf = recvBuf.subarray(sepIdx + 4);
        continue;
      }
      const bodyLen = parseInt(m[1], 10);
      const totalLen = sepIdx + 4 + bodyLen;
      if (recvBuf.length < totalLen) return;
      responseMode = 'content-length';
      const payload = recvBuf.subarray(sepIdx + 4, totalLen).toString('utf8');
      recvBuf = recvBuf.subarray(totalLen);
      try {
        handleJsonRpc(JSON.parse(payload));
      } catch (err) {
        console.error('[MCP] JSON 解析失败:', err.message);
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
    } else {
      const nlIdx = recvBuf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = recvBuf.subarray(0, nlIdx).toString('utf8').trim();
      recvBuf = recvBuf.subarray(nlIdx + 1);
      if (!line) continue;
      responseMode = 'ndjson';
      try {
        handleJsonRpc(JSON.parse(line));
      } catch (err) {
        console.error('[MCP] NDJSON 解析失败:', err.message);
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
    }
  }
}

if (require.main === module) {
  process.stdin.on('data', chunk => {
    recvBuf = Buffer.concat([recvBuf, chunk]);
    drainBuffer();
  });
  process.stdin.on('end', () => process.exit(0));
}

module.exports = { TOOLS, handleToolCall, formatJobSummaryText };
