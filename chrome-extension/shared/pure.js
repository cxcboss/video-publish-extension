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
   * 规范化单条任务的话题字段（支持字符串或字符串数组，自动补齐缺失的 # 前缀）
   */
  function normalizeTopicsField(topics) {
    if (Array.isArray(topics)) {
      return topics
        .map(item => String(item ?? '').trim())
        .filter(Boolean)
        .map(tag => (tag.startsWith('#') ? tag : `#${tag}`))
        .join(' ');
    }
    if (typeof topics === 'string') return topics.trim();
    return '';
  }

  /**
   * 解析单条视频的完整本地文件路径（优先使用单条 filePath，实现跨目录混发）
   */
  function resolveVideoFilePath(video, fallbackDir = '') {
    if (typeof video?.filePath === 'string' && video.filePath.trim()) {
      return video.filePath.trim();
    }
    const dir = String(fallbackDir || video?.videoDir || '');
    const name = String(video?.name || '');
    if (!dir) return name;
    const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
    return (dir.endsWith('/') || dir.endsWith('\\')) ? `${dir}${name}` : `${dir}${sep}${name}`;
  }

  /**
   * 解析单条视频标题（抖音作品标题 / 视频号短标题）；未提供时返回空串
   */
  function resolveTaskTitle(video) {
    return typeof video?.title === 'string' ? video.title.trim() : '';
  }

  /**
   * 解析单条视频的正文描述与话题（优先单条 description/topics，未提供时回退批量 topicText）
   */
  function resolveTaskDescription(video, settings, hasStarTask = false) {
    const hasDesc = typeof video?.description === 'string' && video.description.trim().length > 0;
    const topicsStr = normalizeTopicsField(video?.topics);
    const hasTopics = topicsStr.length > 0;
    if (hasDesc || hasTopics) {
      if (hasDesc && hasTopics) return `${video.description.trim()}\n${topicsStr}`;
      return hasDesc ? video.description.trim() : topicsStr;
    }
    return topicText(settings, hasStarTask);
  }

  /**
   * 解析单条视频是否声明原创（单条布尔值优先，其次批量开关与文件名规则）
   */
  function resolveTaskOriginal(video, settings) {
    if (typeof video?.declareOriginal === 'boolean') return video.declareOriginal;
    return shouldDeclareOriginal(video?.name, settings);
  }

  /**
   * 解析单条视频的活动/星图任务名：
   * 1) 单条显式指定 platformActivity 或 activity（空串/null 表示明确不参加活动）
   * 2) 批量 customActivity / splitActivity
   * 3) 文件名自动解析（视频号在文件名含“原创”且非自定义时跳过活动）
   */
  function resolveTaskActivity(video, settings, platform) {
    const platformKey = platform + 'Activity';
    if (video && Object.prototype.hasOwnProperty.call(video, platformKey) && video[platformKey] !== undefined) {
      const val = video[platformKey];
      return typeof val === 'string' && val.trim() ? val.trim() : null;
    }
    if (video && Object.prototype.hasOwnProperty.call(video, 'activity') && video.activity !== undefined) {
      const val = video.activity;
      return typeof val === 'string' && val.trim() ? val.trim() : null;
    }
    const batchCustom = customActivityName(settings, platform);
    if (batchCustom !== null) return batchCustom;
    if (platform === 'douyin') return parseTaskFromName(video?.name)?.searchTerm || null;
    const info = parseWeixinVideoName(video?.name);
    return info.isOriginal ? null : info.activityName;
  }

  /**
   * 解析单条视频是否自动点击发布（false 时上传并填完所有内容后保留页面等待人工确认）
   */
  function resolveTaskAutoPublish(video, settings) {
    if (typeof video?.autoPublish === 'boolean') return video.autoPublish;
    if (typeof settings?.autoPublish === 'boolean') return settings.autoPublish;
    return true;
  }

  /**
   * 格式化 Date 对象为 YYYY-MM-DD HH:MM
   */
  function formatDateTime(date) {
    const p = v => String(v).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
  }

  /**
   * 解析日期时间字符串（支持 "YYYY-MM-DD HH:MM" 或 "YYYY-MM-DDTHH:MM"）
   * 返回 { year, month, day, hour, minute, formatted, timestamp } 或 null
   */
  function parseDateTimeStr(str) {
    const m = String(str || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})[\sT](\d{1,2}):(\d{1,2})/);
    if (!m) return null;
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    const day = parseInt(m[3], 10);
    const hourNum = parseInt(m[4], 10);
    const minNum = parseInt(m[5], 10);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hourNum < 0 || hourNum > 23 || minNum < 0 || minNum > 59) {
      return null;
    }
    const d = new Date(year, month - 1, day, hourNum, minNum, 0, 0);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
      return null;
    }
    const p = v => String(v).padStart(2, '0');
    return {
      year,
      month,
      day,
      hour: p(hourNum),
      minute: p(minNum),
      formatted: formatDateTime(d),
      timestamp: d.getTime()
    };
  }

  /**
   * 解析微信日历头部年月文本（如 "2027年 01月"、"2027年1月"、"2027-01"）
   * 返回 { year, month } 或 null
   */
  function parsePickerYearMonth(text) {
    const s = String(text || '').trim();
    const cn = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
    if (cn) return { year: parseInt(cn[1], 10), month: parseInt(cn[2], 10) };
    const iso = s.match(/(\d{4})-(\d{1,2})/);
    if (iso) return { year: parseInt(iso[1], 10), month: parseInt(iso[2], 10) };
    return null;
  }

  /**
   * 比较目标年月与当前年月相差的月数（>0 向后翻月，<0 向前翻月，0 当月）
   * 避免仅比较月份导致跨年（如 12 月 → 次年 1 月）翻错方向
   */
  function compareYearMonth(curYear, curMonth, targetYear, targetMonth) {
    return (targetYear - curYear) * 12 + (targetMonth - curMonth);
  }

  /**
   * 确保定时发布时间仍在未来且至少领先当前 minLeadMinutes 分钟
   * 防止大视频上传耗时较长导致预设时间过期而被平台日期选择器禁用
   * 返回 { scheduledTime, adjusted, timestamp } 或 null
   */
  function ensureFutureScheduleTime(scheduledTimeStr, minLeadMinutes = 5, nowMs = Date.now()) {
    const parsed = parseDateTimeStr(scheduledTimeStr);
    if (!parsed) return null;
    const minMs = nowMs + Math.max(0, minLeadMinutes) * 60 * 1000;
    if (parsed.timestamp >= minMs) {
      return { scheduledTime: parsed.formatted, adjusted: false, timestamp: parsed.timestamp };
    }
    const safeMs = Math.ceil(minMs / 60000) * 60000;
    const safeDate = new Date(safeMs);
    return {
      scheduledTime: formatDateTime(safeDate),
      adjusted: true,
      timestamp: safeDate.getTime()
    };
  }

  /**
   * 比较两个语义化版本号（允许前导 v），返回 >0 / 0 / <0
   */
  function compareVersions(a, b) {
    const parse = v => String(v || '').trim().replace(/^v/i, '').split('.').map(part => {
      const n = parseInt(part, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(3, pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
  }

  /**
   * 规范化本地服务端口号（1~65535，非法或含非数字字符时回退默认值）
   */
  function normalizeServerPort(port, fallback = 3000) {
    const raw = String(port ?? '').trim();
    if (!/^\d+$/.test(raw)) return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
  }

  /**
   * 为整批发布任务预先按平台顺序分配确定性的定时发布时间（格式 YYYY-MM-DD HH:MM）
   * - 同平台相邻两条严格递增，间隔 40~88 分钟，杜绝独立随机导致的时间倒挂或撞车
   * - 持久化到任务对象后，单条失败重试仍保持同一预定时间不漂移
   */
  function assignScheduledTimes(tasks, settings = {}, nowMs = Date.now(), randomFn = Math.random) {
    const list = Array.isArray(tasks) ? tasks : [];
    const scheduledPublish = settings?.scheduledPublish === true;
    const baseStr = scheduledPublish && settings?.scheduleTime
      ? String(settings.scheduleTime).replace('T', ' ')
      : null;
    const parsedBase = baseStr ? parseDateTimeStr(baseStr) : null;
    const alignedNowMs = Math.floor(nowMs / 60000) * 60000;

    // 统计各平台任务总数，兼容未携带 platformTotal 的调用方
    const totals = {};
    for (const t of list) {
      const p = t.platform || 'default';
      totals[p] = (totals[p] || 0) + 1;
    }

    const indexByPlatform = {};
    const cursorByPlatform = {};

    return list.map((task) => {
      const p = task.platform || 'default';
      const idx = indexByPlatform[p] || 0;
      indexByPlatform[p] = idx + 1;
      const total = task.platformTotal ?? totals[p];
      const nextStepMin = () => 40 + Math.floor(randomFn() * 49);

      let scheduledTime = null;
      // 若单条任务已显式指定定时时间（如 AI Agent 逐条定制），尊重单条设定并推进游标
      if (typeof task.scheduledTime === 'string' && task.scheduledTime.trim()) {
        const parsedTask = parseDateTimeStr(task.scheduledTime);
        if (parsedTask) {
          cursorByPlatform[p] = parsedTask.timestamp;
          scheduledTime = parsedTask.formatted;
          return { ...task, scheduledTime };
        }
      }
      if (scheduledPublish) {
        if (idx === 0) {
          if (parsedBase) {
            cursorByPlatform[p] = parsedBase.timestamp;
          } else {
            const lead = 5 + Math.floor(randomFn() * 10);
            cursorByPlatform[p] = alignedNowMs + lead * 60000;
          }
        } else {
          cursorByPlatform[p] = (cursorByPlatform[p] ?? alignedNowMs) + nextStepMin() * 60000;
        }
        scheduledTime = formatDateTime(new Date(cursorByPlatform[p]));
      } else if (p === 'weixin' && total > 1 && task.scheduledTime !== null) {
        // 视频号未勾选定时发布但有多条视频时：首条立即发布，第 2 条起顺序顺延 40~88 分钟
        if (idx === 0) {
          cursorByPlatform[p] = alignedNowMs;
          scheduledTime = null;
        } else {
          cursorByPlatform[p] = (cursorByPlatform[p] ?? alignedNowMs) + nextStepMin() * 60000;
          scheduledTime = formatDateTime(new Date(cursorByPlatform[p]));
        }
      }

      return { ...task, scheduledTime };
    });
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
      const parsed = parseDateTimeStr(baseStr);
      baseTime = parsed ? new Date(parsed.timestamp) : new Date(String(baseStr).replace(' ', 'T'));
    } else {
      baseTime = new Date();
      if (videoIndex === 0 && firstVideoScheduled) {
        baseTime.setMinutes(baseTime.getMinutes() + 5 + Math.floor(Math.random() * 10));
      }
    }
    for (let i = 0; i < videoIndex; i++) {
      baseTime.setMinutes(baseTime.getMinutes() + 40 + Math.floor(Math.random() * 49));
    }
    return formatDateTime(baseTime);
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
    normalizeTopicsField,
    resolveVideoFilePath,
    resolveTaskTitle,
    resolveTaskDescription,
    resolveTaskOriginal,
    resolveTaskActivity,
    resolveTaskAutoPublish,
    formatDateTime,
    parseDateTimeStr,
    parsePickerYearMonth,
    compareYearMonth,
    compareVersions,
    normalizeServerPort,
    ensureFutureScheduleTime,
    assignScheduledTimes,
    calculateScheduledTime,
    waitSecondsForFileSize,
    mimeForName
  };
});
