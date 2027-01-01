/**
 * 微信视频号登录辅助脚本（运行于 https://open.weixin.qq.com/connect/qrconnect* iframe 内）
 *
 * 基于真实 Chrome 实测 DOM：
 * - Mac 联动微信快捷登录视图：button.js_quick_login_btn（文本「微信快捷登录」）、.js_quick_login_nickname
 * - 切换扫码登录按钮：button.js_switchToNormal（文本「使用其他头像、昵称或账号」）
 * - 二维码图片：img.web_qrcode_img（src 为同源 https://open.weixin.qq.com/connect/qrcode/<uuid>）
 * - 二维码过期刷新按钮：.web_qrcode_img_mask / button.js_refresh_qrcode
 */
(function () {
  'use strict';

  let activeJobId = null;
  let startedRunKey = null;
  let aborted = false;
  let quickFallbackTimer = null;
  let qrWatchTimer = null;
  let lastReportedSrc = '';
  let lastRefreshClickAt = 0;
  let inQrMode = false;

  function logPrefix() {
    const ver = chrome?.runtime?.getManifest?.()?.version || '';
    return ver ? `[视频号登录助手 v${ver}]` : '[视频号登录助手]';
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function clearTimers() {
    if (quickFallbackTimer) { clearTimeout(quickFallbackTimer); quickFallbackTimer = null; }
    if (qrWatchTimer) { clearInterval(qrWatchTimer); qrWatchTimer = null; }
  }

  function sendPrompt(payload) {
    if (aborted) return;
    try {
      chrome.runtime.sendMessage({
        action: 'agentLoginPrompt',
        jobId: activeJobId,
        platform: 'weixin',
        ...payload
      }, () => { void chrome.runtime.lastError; });
    } catch (_) {}
  }

  /**
   * 在同源 open.weixin.qq.com iframe 内直接拉取二维码图片转 DataURL，避免跨域 canvas 污染
   */
  async function extractQrDataUrl(img) {
    if (!img || !img.src) return null;
    try {
      const resp = await fetch(img.src, { credentials: 'include' });
      if (resp.ok) {
        const blob = await resp.blob();
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        if (dataUrl.startsWith('data:image/')) return dataUrl;
      }
    } catch (_) {}

    // 兜底：使用 canvas 从已加载的 img 绘制导出
    try {
      if (img.complete && img.naturalWidth > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        return canvas.toDataURL('image/png');
      }
    } catch (_) {}
    return null;
  }

  async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline && !aborted) {
      const res = predicate();
      if (res) return res;
      await new Promise(r => setTimeout(r, intervalMs));
    }
    return null;
  }

  async function reportCurrentQr(force = false) {
    if (aborted) return false;
    const img = document.querySelector('img.web_qrcode_img');
    if (!img || !img.src) return false;
    if (!force && img.src === lastReportedSrc) return true;
    const dataUrl = await extractQrDataUrl(img);
    if (!dataUrl || aborted) return false;
    lastReportedSrc = img.src;
    console.log(`${logPrefix()} 已提取微信视频号登录二维码`);
    sendPrompt({
      mode: 'qr_code',
      message: '请使用微信扫描二维码登录视频号，扫码确认后将自动继续发布。',
      qrDataUrl: dataUrl
    });
    return true;
  }

  async function clickRefreshAndWaitNewQr() {
    const now = Date.now();
    if (now - lastRefreshClickAt < 5000) return;
    const btn = document.querySelector('button.js_refresh_qrcode');
    if (!btn || !isVisible(btn)) return;
    const prevSrc = document.querySelector('img.web_qrcode_img')?.src || '';
    lastRefreshClickAt = now;
    console.log(`${logPrefix()} 检测到二维码过期，自动点击刷新按钮`);
    btn.click();
    await waitForCondition(() => {
      const img = document.querySelector('img.web_qrcode_img');
      const mask = document.querySelector('.web_qrcode_img_mask');
      return img && img.src && img.src !== prevSrc && (!mask || !isVisible(mask));
    }, 5000, 200);
    await reportCurrentQr(true);
  }

  async function switchToQrAndWatch() {
    if (aborted) return;
    inQrMode = true;
    if (quickFallbackTimer) { clearTimeout(quickFallbackTimer); quickFallbackTimer = null; }

    // 若当前在快捷登录视图，点击“使用其他头像、昵称或账号”切换到二维码视图
    const switchBtn = document.querySelector('button.js_switchToNormal');
    if (switchBtn && isVisible(switchBtn)) {
      console.log(`${logPrefix()} 点击切换扫码登录:`, switchBtn.textContent?.trim());
      switchBtn.click();
    }

    await waitForCondition(() => {
      const img = document.querySelector('img.web_qrcode_img');
      return img && isVisible(img) && img.src ? img : null;
    }, 6000, 150);
    if (aborted) return;

    // 若二维码刚切出时已经处于过期遮罩，自动点一次刷新并等待新图
    const refreshBtn = document.querySelector('button.js_refresh_qrcode');
    if (refreshBtn && isVisible(refreshBtn)) {
      await clickRefreshAndWaitNewQr();
    } else {
      await reportCurrentQr(true);
    }

    // 持续监控二维码过期或自动换新，及时推送最新图给 AI
    if (qrWatchTimer) clearInterval(qrWatchTimer);
    qrWatchTimer = setInterval(async () => {
      if (aborted) { clearTimers(); return; }
      const mask = document.querySelector('.web_qrcode_img_mask');
      const btn = document.querySelector('button.js_refresh_qrcode');
      if ((mask && isVisible(mask)) || (btn && isVisible(btn))) {
        await clickRefreshAndWaitNewQr();
        return;
      }
      const img = document.querySelector('img.web_qrcode_img');
      if (img && isVisible(img) && img.src && img.src !== lastReportedSrc) {
        await reportCurrentQr(true);
      }
    }, 2500);
  }

  async function handleStartLogin({ preferQuickLogin = true, jobId = null } = {}) {
    const runKey = `${jobId || 'manual'}:${preferQuickLogin ? 'quick' : 'qr'}`;
    // 幂等保护：同一任务已启动过登录流程，绝不重复点击快捷登录或重置 20 秒兜底计时器
    if (startedRunKey === runKey && !aborted) return;
    clearTimers();
    aborted = false;
    activeJobId = jobId;
    startedRunKey = runKey;
    lastReportedSrc = '';
    inQrMode = false;

    // 等待快捷登录按钮或二维码加载完毕（实测本机微信端口探测需 0.2~1.5s）
    await waitForCondition(() => {
      const quickBtn = document.querySelector('button.js_quick_login_btn');
      if (quickBtn && isVisible(quickBtn)) return quickBtn;
      const qrImg = document.querySelector('img.web_qrcode_img');
      if (qrImg && isVisible(qrImg) && qrImg.src) return qrImg;
      return null;
    }, 6000, 200);
    if (aborted) return;

    const quickBtn = document.querySelector('button.js_quick_login_btn');
    if (preferQuickLogin && quickBtn && isVisible(quickBtn)) {
      const nickname = (document.querySelector('.js_quick_login_nickname')?.textContent || '').trim();
      console.log(`${logPrefix()} 检测到 Mac 微信快捷登录(${nickname})，自动点击发起快捷登录`);
      if (!quickBtn.disabled) quickBtn.click();
      sendPrompt({
        mode: 'quick_login',
        nickname,
        message: `已自动点击「微信快捷登录」${nickname ? `（${nickname}）` : ''}，请在电脑微信上点击确认登录；如 20 秒内未确认将自动切换为手机扫码登录。`
      });
      // 20 秒未完成快捷登录确认则自动兜底切扫码并把二维码发给 AI
      quickFallbackTimer = setTimeout(() => {
        if (!inQrMode && !aborted) {
          console.log(`${logPrefix()} 微信快捷登录等待 20 秒未确认，自动切换为扫码登录保底`);
          switchToQrAndWatch().catch(() => {});
        }
      }, 20000);
      return;
    }

    await switchToQrAndWatch();
  }

  chrome.storage?.onChanged?.addListener?.((changes, area) => {
    if (area === 'local' && changes['_vpe_abort']?.newValue) {
      aborted = true;
      clearTimers();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.action === 'startWeixinLogin') {
      handleStartLogin(message)
        .then(() => sendResponse({ ok: true }))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (message?.action === 'switchToWeixinQr') {
      if (message.jobId) activeJobId = message.jobId;
      aborted = false;
      switchToQrAndWatch()
        .then(() => sendResponse({ ok: true }))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (message?.action === 'abortPublish') {
      aborted = true;
      clearTimers();
      sendResponse({ aborted: true });
      return true;
    }
  });

  // 反向就绪握手：iframe 晚于父页 complete 加载完时主动询问 background，彻底杜绝丢消息竞态
  try {
    chrome.runtime.sendMessage({ action: 'weixinLoginFrameReady' }, (resp) => {
      void chrome.runtime.lastError;
      if (resp?.shouldHandle) {
        handleStartLogin({ preferQuickLogin: resp.preferQuickLogin !== false, jobId: resp.jobId || null }).catch(() => {});
      }
    });
  } catch (_) {}

  window.addEventListener('beforeunload', clearTimers);
})();
