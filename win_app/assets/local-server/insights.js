'use strict';

// 统计仅遍历历史元数据，不访问视频文件。定时预约按提交成功计入。
function summary(history, requestedBatch, now = new Date()) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i - 6);
    return { day: date.toDateString(), label: (date.getMonth() + 1) + '/' + date.getDate(), count: 0 };
  });
  const byDay = new Map(days.map(day => [day.day, day]));
  const today = days[6].day;
  const batch = requestedBatch || history[0]?.batchId;
  const totals = {};
  for (const key of ['all', 'today', 'batch']) {
    totals[key] = { count: 0, success: 0, douyin: 0, weixin: 0, scheduled: 0, files: new Set() };
  }
  const past = new Map();
  let finishTime;
  for (const r of history) {
    const date = new Date(r.publishTime);
    const day = date.toDateString();
    const current = batch && r.batchId === batch;
    if (current && (!finishTime || date > finishTime)) finishTime = date;
    if (r.status === 'success') {
      if (byDay.has(day)) byDay.get(day).count++;
      if (r.batchId && !current && date <= now && now - date < 30 * 86400000) {
        const item = past.get(r.batchId) || { count: 0, time: date };
        item.count++;
        if (date > item.time) item.time = date;
        past.set(r.batchId, item);
      }
    }
    const buckets = [totals.all];
    if (current) buckets.push(totals.batch);
    if (day === today) buckets.push(totals.today);
    for (const item of buckets) {
      item.count++;
      if (r.status !== 'success') continue;
      item.success++;
      if (r.platform === 'douyin' || r.platform === 'weixin') item[r.platform]++;
      if (r.scheduled) item.scheduled++;
      item.files.add(JSON.stringify([r.videoPath, r.videoName]));
    }
  }
  for (const item of Object.values(totals)) item.files = item.files.size;
  const samples = [...past.values()].filter(p => !finishTime || p.time < finishTime).slice(0, 30);
  const hour = (finishTime || now).getHours();
  const sameHour = samples.filter(p => p.time.getHours() === hour).length;
  const counts = samples.map(p => p.count).sort((a, b) => a - b);
  return {
    batch, today, days, totals, hour, sameHour, sampleSize: samples.length,
    usual: counts[Math.floor(counts.length / 2)] || 0, finishTime
  };
}

function historyPage(history, query, offset, limit) {
  const stats = summary(history, query.batch);
  const text = String(query.q || '').slice(0, 160).toLowerCase().trim();
  const list = history.filter(r => {
    if (query.scope === 'batch' && (!stats.batch || r.batchId !== stats.batch)) return false;
    if (query.scope === 'today' && new Date(r.publishTime).toDateString() !== stats.today) return false;
    if (query.platform && r.platform !== query.platform) return false;
    if (query.status === 'other' ? r.status === 'success' : query.status && query.status !== r.status) return false;
    if (text && ![r.videoName, r.videoPath, r.description, r.topics].some(
      field => String(field || '').toLowerCase().includes(text))) return false;
    return true;
  });
  return { history: list.slice(offset, offset + limit), total: list.length, stats };
}

module.exports = { historyPage, summary };
