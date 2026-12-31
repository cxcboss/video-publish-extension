/**
 * VPEPure — 共享纯函数模块
 *
 * 供 content scripts（全局变量）、background service worker（importScripts）、
 * Node.js 测试（require）三端共用。所有函数必须是无 DOM 依赖的纯函数。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VPEPure = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MIME_BY_EXT = {
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.flv': 'video/x-flv',
    '.wmv': 'video/x-ms-wmv'
  };

  // 两个平台共用同一标记。编号放在标记前，保留活动名内的数字、点号和连字符。
  function filenameActivity(fileName) {
    const stem = String(fileName || '').replace(/\.(mp4|mov|webm|mkv|avi|flv|wmv)$/i, '');
    const match = stem.match(/小游戏-(.*)$/);
    return match?.[1].replace(/[\s_-]+$/, '').trim() || null;
  }

  function parseTaskFromName(fileName) {
    const activityName = filenameActivity(fileName);
    if (!activityName) return null;
    const searchTerm = activityName.replace(/推广$/, '').trim();
    if (!searchTerm) return null;
    return { activityName, searchTerm };
  }

  /**
   * 从文件名解析视频号活动与原创标记
   * 返回 { activityName, isOriginal }
   */
  function parseWeixinVideoName(videoName) {
    const name = String(videoName || '');
    return { activityName: filenameActivity(name), isOriginal: name.includes('原创') };
  }

  // 队列提示和执行共用规则。旧任务没有开关时仍按文件名识别。
  function shouldDeclareOriginal(videoName, settings) {
    return settings?.declareOriginal === true || parseWeixinVideoName(videoName).isOriginal;
  }

  // 手动填写的是完整搜索词，不套用文件名中的前缀、扩展名或“推广”后缀规则。
  function customActivityName(settings, platform) {
    const split = settings?.splitActivityEnabled === true;
    if (!split && settings?.customActivityEnabled !== true) return null;
    const name = split ? settings[platform + 'Activity'] : settings.customActivity;
    if (typeof name !== 'string' || !name.trim()) throw new Error('请填写活动名称或关闭开关');
    return name.trim();
  }

  // 旧队列没有平台字段，仍按文件名读取进度。
  function taskKey(video) {
    return video.platform ? JSON.stringify([video.platform, video.name]) : video.name;
  }

  function publishTasks(videos, platforms, excluded = new Set()) {
    return ['douyin', 'weixin'].filter(p => platforms.includes(p)).flatMap(platform => {
      const batch = videos.filter(v => !excluded.has(taskKey({ platform, name: v.name })));
      return batch.map((video, platformIndex) => ({
        ...video, platform, platformIndex, platformTotal: batch.length
      }));
    });
  }

  // 保留换行、空格和 #。仅在抖音星图任务分支使用单独的默认话题。
  function topicText(settings, hasStarTask = false) {
    if (settings?.customTopicsEnabled === true) {
      const text = settings.customTopics;
      if (typeof text !== 'string' || !text.trim()) throw new Error('请填写自定义话题或关闭开关');
      return text;
    }
    return hasStarTask ? '#抖音小游戏' : '#动画 #奇葩游戏 #游戏视频 #小游戏 #休闲游戏';
  }

  /**
   * 计算定时发布时间（格式 YYYY-MM-DD HH:MM）
   * - 有基准时间（用户设定）：第一个视频用基准时间，后续每个视频累加 40~88 分钟随机间隔
   * - 无基准时间：第一个视频在当前时间 +5~15 分钟
   */
  function calculateScheduledTime(videoIndex, firstVideoScheduled = false, originalScheduledTime = null) {
    let baseTime;
    const baseStr = originalScheduledTime || null;
    if (baseStr) {
      baseTime = new Date(baseStr);
    } else {
      baseTime = new Date();
      if (videoIndex === 0 && firstVideoScheduled) {
        baseTime.setMinutes(baseTime.getMinutes() + 5 + Math.floor(Math.random() * 10));
      }
    }
    for (let i = 0; i < videoIndex; i++) {
      baseTime.setMinutes(baseTime.getMinutes() + 40 + Math.floor(Math.random() * 49));
    }
    const p = v => String(v).padStart(2, '0');
    return `${baseTime.getFullYear()}-${p(baseTime.getMonth() + 1)}-${p(baseTime.getDate())} ${p(baseTime.getHours())}:${p(baseTime.getMinutes())}`;
  }

  /**
   * 按视频大小计算上传等待秒数（每 30MB 额外 +5s，上限 max）
   */
  function waitSecondsForFileSize(size, base = 8, max = 180) {
    const mb = (Number(size) || 0) / (1024 * 1024);
    return Math.min(Math.max(base + Math.ceil(mb / 30) * 5, base), max);
  }

  /**
   * 按文件名扩展名返回 MIME 类型
   */
  function mimeForName(name) {
    const ext = (String(name || '').split('.').pop() || 'mp4').toLowerCase();
    return MIME_BY_EXT['.' + ext] || 'video/mp4';
  }

  return {
    MIME_BY_EXT,
    parseTaskFromName,
    parseWeixinVideoName,
    shouldDeclareOriginal,
    customActivityName,
    taskKey,
    publishTasks,
    topicText,
    calculateScheduledTime,
    waitSecondsForFileSize,
    mimeForName
  };
});
