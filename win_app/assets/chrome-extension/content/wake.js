/**
 * 极简唤醒脚本：仅在本地服务 /agent-wake 页面运行，立即叫醒休眠中的 MV3 Service Worker 认领 Agent 任务
 */
(function () {
  try {
    chrome.runtime.sendMessage({ action: 'agentWake' }, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
})();
