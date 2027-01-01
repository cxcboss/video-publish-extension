'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER_DIR = process.env.VPE_TEST_SERVER_DIR || path.join(__dirname, '..', 'local-server');
const EXT_ORIGIN = 'chrome-extension://' + 'a'.repeat(32);
// 1x1 像素合法 PNG，用于端到端验证登录二维码落盘与 MCP 原生 image 内容块返回
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function startLocalServer(envExtra) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: SERVER_DIR,
      env: { ...process.env, PORT: '0', ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('测试服务启动超时'));
    }, 10000);
    child.stdout.on('data', chunk => {
      const m = chunk.toString().match(/运行在 http:\/\/localhost:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, port: parseInt(m[1], 10) });
      }
    });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`测试服务提前退出: ${code}`));
    });
  });
}

test('Agent API 鉴权、跨目录任务展开、快捷登录转扫码二维码落盘全链路验证', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-agent-api-'));
  const dirA = path.join(root, '目录A');
  const dirB = path.join(root, '目录B');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  const videoA = path.join(dirA, 'a.mp4');
  const videoB = path.join(dirB, 'b.mov');
  fs.writeFileSync(videoA, Buffer.alloc(64, 1));
  fs.writeFileSync(videoB, Buffer.alloc(64, 2));

  const tokenFile = path.join(root, 'agent_token.json');
  const logDir = path.join(root, 'logs');
  const { child, port } = await startLocalServer({
    VPE_HISTORY_FILE: path.join(root, 'history.json'),
    VPE_RETRY_FILE: path.join(root, 'retry.json'),
    VPE_AGENT_TOKEN_FILE: tokenFile,
    VPE_LOG_DIR: logDir
  });
  t.after(() => {
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token;
  assert.ok(token.length >= 32, '应自动生成高强度安全钥匙');

  // 1. 无钥匙 / 错误钥匙均应 403，非扩展来源调用扩展接口均应 403
  assert.equal((await fetch(`${base}/api/agent/status`)).status, 403);
  assert.equal((await fetch(`${base}/api/agent/status`, { headers: { Authorization: 'Bearer wrong' } })).status, 403);
  assert.equal((await fetch(`${base}/api/agent/extension/heartbeat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.com' }, body: '{}'
  })).status, 403);

  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const extHeaders = { Origin: EXT_ORIGIN, 'Content-Type': 'application/json' };

  // 2. 扩展心跳上报上线
  const hb1 = await (await fetch(`${base}/api/agent/extension/heartbeat`, {
    method: 'POST', headers: extHeaders, body: JSON.stringify({ version: '2.13.0', isPublishing: false })
  })).json();
  assert.equal(hb1.ok, true);
  assert.equal(hb1.hasPendingJob, false);

  const status1 = await (await fetch(`${base}/api/agent/status`, { headers: authHeaders })).json();
  assert.equal(status1.extensionOnline, true);
  assert.equal(status1.extensionVersion, '2.13.0');

  // 3. 校验非法视频路径/格式被拒绝
  const badResp = await fetch(`${base}/api/agent/jobs`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ items: [{ videoPath: 'relative.mp4', platforms: ['douyin'] }] })
  });
  assert.equal(badResp.status, 400);

  // 4. 提交跨目录、单条完全独立定制任务（不拉起真实 Chrome）
  const createResp = await fetch(`${base}/api/agent/jobs`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({
      launchChrome: false,
      preferQuickLogin: true,
      items: [
        {
          videoPath: videoA,
          platforms: ['douyin', 'weixin'],
          title: '标题A',
          description: '文案A',
          topics: ['游戏', '#小游戏'],
          douyinActivity: '抖音星图A',
          weixinActivity: '便当小家',
          declareOriginal: true,
          scheduledTime: '2027-06-01 09:30',
          autoPublish: false
        },
        {
          videoPath: videoB,
          platforms: ['weixin'],
          title: '标题B',
          activity: '',
          declareOriginal: false,
          autoPublish: true
        }
      ]
    })
  });
  assert.equal(createResp.status, 201);
  const { job } = await createResp.json();
  assert.equal(job.totalTasks, 3);
  assert.deepEqual(job.tasks.map(x => [x.platform, x.name, x.title, x.autoPublish]), [
    ['douyin', 'a.mp4', '标题A', false],
    ['weixin', 'a.mp4', '标题A', false],
    ['weixin', 'b.mov', '标题B', true]
  ]);

  // 5. 扩展认领任务 → 先报微信快捷登录 → Agent 请求切扫码 → 扩展收到指令并回报二维码 → 落盘并可读取
  const claimed = await (await fetch(`${base}/api/agent/extension/claim`, {
    method: 'POST', headers: extHeaders, body: '{}'
  })).json();
  assert.equal(claimed.job.id, job.id);
  assert.equal(claimed.job.tasks.length, 3);

  await fetch(`${base}/api/agent/extension/login-prompt`, {
    method: 'POST', headers: extHeaders,
    body: JSON.stringify({ jobId: job.id, platform: 'weixin', mode: 'quick_login', nickname: '测试号', message: '请在微信确认' })
  });
  const afterQuick = await (await fetch(`${base}/api/agent/jobs/${job.id}`, { headers: authHeaders })).json();
  assert.equal(afterQuick.job.status, 'waiting_login');
  assert.equal(afterQuick.job.loginPrompt.mode, 'quick_login');
  assert.equal(afterQuick.job.loginPrompt.nickname, '测试号');

  await fetch(`${base}/api/agent/jobs/${job.id}/switch-qr`, { method: 'POST', headers: authHeaders, body: '{}' });
  const hb2 = await (await fetch(`${base}/api/agent/extension/heartbeat`, {
    method: 'POST', headers: extHeaders, body: JSON.stringify({ version: '2.13.0', isPublishing: true, currentJobId: job.id })
  })).json();
  assert.equal(hb2.commands.some(c => c.type === 'switch_to_qr' && c.jobId === job.id), true);

  const qrResp = await (await fetch(`${base}/api/agent/extension/login-prompt`, {
    method: 'POST', headers: extHeaders,
    body: JSON.stringify({
      jobId: job.id,
      platform: 'weixin',
      mode: 'qr_code',
      message: '请扫码',
      qrDataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}`
    })
  })).json();
  assert.equal(qrResp.hasQr, true);
  assert.ok(qrResp.qrFilePath && fs.existsSync(qrResp.qrFilePath));

  const afterQr = await (await fetch(`${base}/api/agent/jobs/${job.id}`, { headers: authHeaders })).json();
  assert.equal(afterQr.job.loginPrompt.mode, 'qr_code');
  assert.equal(afterQr.job.loginPrompt.qrImageBase64, SAMPLE_PNG_BASE64);

  // 6. 扩展更新任务完成，登录提示自动清空且敏感临时二维码文件自动删除
  await fetch(`${base}/api/agent/extension/update`, {
    method: 'POST', headers: extHeaders,
    body: JSON.stringify({ jobId: job.id, status: 'completed', summary: '全部完成', clearLogin: true })
  });
  const doneJob = await (await fetch(`${base}/api/agent/jobs/${job.id}`, { headers: authHeaders })).json();
  assert.equal(doneJob.job.status, 'completed');
  assert.equal(doneJob.job.loginPrompt, null);
  assert.equal(fs.existsSync(qrResp.qrFilePath), false, '任务结束后应自动删除临时登录二维码文件');

  // 7. 扩展绑定身份隔离：同一分钟内其他扩展 Origin 不可抢单或投毒二维码
  const otherExtHeaders = { Origin: 'chrome-extension://' + 'b'.repeat(32), 'Content-Type': 'application/json' };
  const spoofResp = await fetch(`${base}/api/agent/extension/heartbeat`, {
    method: 'POST', headers: otherExtHeaders, body: '{}'
  });
  assert.equal(spoofResp.status, 403, '已绑定扩展在线期间应拒绝其他扩展 Origin');

  // 8. 混发定时与立即发布时，全局 settings.scheduledPublish 保持 false，未定时任务显式为 null
  const mixedResp = await fetch(`${base}/api/agent/jobs`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({
      launchChrome: false,
      items: [
        { videoPath: videoA, platforms: ['weixin'], scheduledTime: '2027-07-01 10:00' },
        { videoPath: videoB, platforms: ['weixin'] }
      ]
    })
  });
  assert.equal(mixedResp.status, 201);
  const mixedJob = (await mixedResp.json()).job;
  assert.equal(mixedJob.tasks[0].scheduledTime, '2027-07-01 10:00');
  assert.equal(mixedJob.tasks[1].scheduledTime, null);
  const mixedClaimed = await (await fetch(`${base}/api/agent/extension/claim`, {
    method: 'POST', headers: extHeaders, body: '{}'
  })).json();
  assert.equal(mixedClaimed.job.settings.scheduledPublish, false);
  await fetch(`${base}/api/agent/extension/update`, {
    method: 'POST', headers: extHeaders,
    body: JSON.stringify({ jobId: mixedJob.id, status: 'completed' })
  });
});

test('MCP Content-Length 多头帧格式与非法 JSON 返回 -32700 Parse error', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-mcp-cl-'));
  const tokenFile = path.join(root, 'agent_token.json');
  const mcp = spawn(process.execPath, ['mcp-server.js'], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: '3000', VPE_AGENT_TOKEN_FILE: tokenFile },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => {
    mcp.kill();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const frames = [];
  let rawBuf = Buffer.alloc(0);
  const waiters = [];
  mcp.stdout.on('data', chunk => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    while (true) {
      const sep = rawBuf.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const head = rawBuf.subarray(0, sep).toString('ascii');
      const m = head.match(/Content-Length:\s*(\d+)/i);
      if (!m) break;
      const len = parseInt(m[1], 10);
      if (rawBuf.length < sep + 4 + len) break;
      const obj = JSON.parse(rawBuf.subarray(sep + 4, sep + 4 + len).toString('utf8'));
      rawBuf = rawBuf.subarray(sep + 4 + len);
      const w = waiters.shift();
      if (w) w(obj);
      else frames.push(obj);
    }
  });
  const nextFrame = () => frames.length ? Promise.resolve(frames.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Content-Length 帧响应超时')), 5000);
    waiters.push(obj => { clearTimeout(timer); resolve(obj); });
  });

  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const framed = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
  // 故意拆分字节发送，验证分包拼接
  mcp.stdin.write(framed.slice(0, 20));
  mcp.stdin.write(framed.slice(20));
  const res1 = await nextFrame();
  assert.equal(res1.id, 1);
  assert.deepEqual(res1.result, {});

  const badBody = '{bad json';
  mcp.stdin.write(`Content-Length: ${Buffer.byteLength(badBody, 'utf8')}\r\n\r\n${badBody}`);
  const res2 = await nextFrame();
  assert.equal(res2.error.code, -32700);
});

test('MCP stdio 桥接服务：兼容 NDJSON 与 Content-Length，支持工具调用与返回原生二维码图片块', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-mcp-'));
  const video = path.join(root, 'clip.mp4');
  fs.writeFileSync(video, Buffer.alloc(32, 9));
  const tokenFile = path.join(root, 'agent_token.json');
  const logDir = path.join(root, 'logs');

  const { child: srv, port } = await startLocalServer({
    VPE_HISTORY_FILE: path.join(root, 'history.json'),
    VPE_RETRY_FILE: path.join(root, 'retry.json'),
    VPE_AGENT_TOKEN_FILE: tokenFile,
    VPE_LOG_DIR: logDir
  });

  const mcp = spawn(process.execPath, ['mcp-server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      VPE_AGENT_TOKEN_FILE: tokenFile,
      VPE_LOG_DIR: logDir
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  t.after(() => {
    mcp.kill();
    srv.kill();
    fs.rmSync(root, { recursive: true, force: true });
  });

  let pending = new Map();
  let buf = '';
  mcp.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let seq = 1;
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => reject(new Error(`MCP 超时: ${method}`)), 8000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  // 1. 握手与工具发现
  const initRes = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(initRes.result.protocolVersion, '2025-03-26');
  assert.equal(initRes.result.serverInfo.name, 'video-publisher');

  const listRes = await rpc('tools/list');
  const names = listRes.result.tools.map(x => x.name);
  assert.deepEqual(names, [
    'check_publisher_status',
    'publish_videos',
    'get_publish_status',
    'request_login_qrcode',
    'stop_publish',
    'list_publish_history'
  ]);

  // 2. 通过 MCP 提交任务（waitSeconds=0 立即返回），然后模拟扩展上报二维码，再通过 MCP get_publish_status 取回原生 image 块
  const pubRes = await rpc('tools/call', {
    name: 'publish_videos',
    arguments: {
      launchChrome: false,
      waitSeconds: 0,
      items: [{ videoPath: video, platforms: ['douyin'], title: 'MCP 标题' }]
    }
  });
  assert.equal(pubRes.result.isError, undefined);
  const textOut = pubRes.result.content[0].text;
  const jobId = textOut.match(/任务 ID：([a-f0-9-]+)/)?.[1];
  assert.ok(jobId, '应返回任务 ID');

  const extHeaders = { Origin: EXT_ORIGIN, 'Content-Type': 'application/json' };
  await fetch(`http://127.0.0.1:${port}/api/agent/extension/claim`, { method: 'POST', headers: extHeaders, body: '{}' });
  await fetch(`http://127.0.0.1:${port}/api/agent/extension/login-prompt`, {
    method: 'POST', headers: extHeaders,
    body: JSON.stringify({
      jobId, platform: 'douyin', mode: 'qr_code',
      message: '请用抖音扫码', qrDataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}`
    })
  });

  const qrToolRes = await rpc('tools/call', {
    name: 'get_publish_status',
    arguments: { jobId }
  });
  assert.equal(qrToolRes.result.content.length, 2, '等待扫码时应返回 text + image 两个内容块');
  assert.equal(qrToolRes.result.content[0].type, 'text');
  assert.equal(qrToolRes.result.content[1].type, 'image');
  assert.equal(qrToolRes.result.content[1].mimeType, 'image/png');
  assert.equal(qrToolRes.result.content[1].data, SAMPLE_PNG_BASE64);

  const stopRes = await rpc('tools/call', { name: 'stop_publish', arguments: { jobId } });
  assert.match(stopRes.result.content[0].text, /已发送停止指令/);
});

test('只读安装目录/DMG 下 resolveDefaultTokenFile 与二维码保存自动回退可写目录', t => {
  const { resolveDefaultTokenFile, saveLoginQrImage } = require(path.join(SERVER_DIR, 'agent.js'));
  const prevEnv = process.env.VPE_AGENT_TOKEN_FILE;
  delete process.env.VPE_AGENT_TOKEN_FILE;
  const roDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-ro-'));
  let savedQrPath = null;
  t.after(() => {
    if (prevEnv !== undefined) process.env.VPE_AGENT_TOKEN_FILE = prevEnv;
    if (savedQrPath && fs.existsSync(savedQrPath)) fs.rmSync(savedQrPath, { force: true });
    try { fs.chmodSync(roDir, 0o755); } catch (_) {}
    fs.rmSync(roDir, { recursive: true, force: true });
  });

  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.chmodSync(roDir, 0o555);
    const resolved = resolveDefaultTokenFile(roDir);
    assert.notEqual(path.dirname(resolved), roDir, '只读目录不应返回目录内路径');
    assert.equal(path.basename(resolved), 'agent_token.json');

    const qr = saveLoginQrImage(`data:image/png;base64,${SAMPLE_PNG_BASE64}`, 'weixin', roDir);
    assert.ok(qr && qr.filePath, '二维码在只读目录应自动回退至可写目录落盘');
    assert.notEqual(path.dirname(qr.filePath), roDir);
    savedQrPath = qr.filePath;
    assert.ok(fs.existsSync(qr.filePath));
  }
});
