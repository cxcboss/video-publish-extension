const test = require('node:test');
const assert = require('node:assert');
const P = require('../chrome-extension/shared/pure.js');

test('parseTaskFromName: 小游戏-任务名.mp4', () => {
  assert.deepStrictEqual(P.parseTaskFromName('小游戏-任务名.mp4'), { activityName: '任务名', searchTerm: '任务名' });
});

test('parseTaskFromName: 去掉"推广"后缀', () => {
  assert.deepStrictEqual(P.parseTaskFromName('小游戏-任务名推广.mp4'), { activityName: '任务名推广', searchTerm: '任务名' });
});

test('parseTaskFromName: 普通文件名返回 null', () => {
  assert.strictEqual(P.parseTaskFromName('123-xxx.mp4'), null);
  assert.strictEqual(P.parseTaskFromName('abc.mp4'), null);
  assert.strictEqual(P.parseTaskFromName('小游戏-.mp4'), null);
});

test('parseWeixinVideoName: 活动名与原创标记', () => {
  assert.deepStrictEqual(P.parseWeixinVideoName('小游戏-任务名.mp4'), { activityName: '任务名', isOriginal: false });
  assert.deepStrictEqual(P.parseWeixinVideoName('小游戏-abc_-.mp4'), { activityName: 'abc', isOriginal: false });
  assert.deepStrictEqual(P.parseWeixinVideoName('原创-随便.mp4'), { activityName: null, isOriginal: true });
  assert.deepStrictEqual(P.parseWeixinVideoName('普通视频.mp4'), { activityName: null, isOriginal: false });
});

test('抖音、视频号统一识别前置序号，保留活动内的数字', () => {
  assert.strictEqual(P.customActivityName({ customActivity: '不应使用' }), null);
  for (const file of ['01-小游戏-开心消消乐.mp4', '002小游戏-开心消消乐.mp4']) {
    assert.strictEqual(P.parseTaskFromName(file).searchTerm, '开心消消乐');
    assert.strictEqual(P.parseWeixinVideoName(file).activityName, '开心消消乐');
  }
  assert.strictEqual(P.parseTaskFromName('小游戏-开心消消乐-01.mp4').searchTerm, '开心消消乐-01');
});

test('自定义活动只修剪首尾空白，不解析推广后缀，不允许空白输入', () => {
  const settings = { customActivityEnabled: true, customActivity: '  暑假 2026-新推广  ' };
  assert.strictEqual(P.customActivityName(settings), '暑假 2026-新推广');
  assert.throws(() => P.customActivityName({ ...settings, customActivity: '   ' }), /请填写活动名称/);
});

test('旧队列和已关闭的自定义话题沿用五个默认话题，星图任务单独处理', () => {
  const normal = '#动画 #奇葩游戏 #游戏视频 #小游戏 #休闲游戏';
  for (const settings of [undefined, {}, { customTopicsEnabled: false, customTopics: '#旧输入' }]) {
    assert.strictEqual(P.topicText(settings), normal);
    assert.strictEqual(P.topicText(settings, true), '#抖音小游戏');
  }
});

test('自定义话题原样替换，保留换行、空格、符号和普通文字', () => {
  for (const customTopics of ['#自定义  #两个话题', '内容不带井号', '今天玩什么？\n#游戏 <测试> 🎮']) {
    const settings = { customTopicsEnabled: true, customTopics };
    assert.strictEqual(P.topicText(settings), customTopics);
    assert.strictEqual(P.topicText(settings, true), customTopics);
  }
});

test('自定义话题为空时不自动改发默认话题', () => {
  for (const customTopics of ['', '  \n ', null, undefined]) {
    assert.throws(() => P.topicText({ customTopicsEnabled: true, customTopics }), /请填写自定义话题/);
  }
});

test('calculateScheduledTime: 有基准时间时首个视频使用基准时间', () => {
  const t = P.calculateScheduledTime(0, true, '2026-08-13 10:30');
  assert.strictEqual(t, '2026-08-13 10:30');
});

test('calculateScheduledTime: 后续视频在基准时间上累加 40~88 分钟', () => {
  const base = new Date('2026-08-13T10:30:00');
  const t1 = P.calculateScheduledTime(1, true, '2026-08-13 10:30');
  const d = new Date(t1.replace(' ', 'T'));
  const diffMin = (d - base) / 60000;
  assert.ok(diffMin >= 40 && diffMin <= 88, `间隔应在 40~88 分钟，实际 ${diffMin}`);
  assert.match(t1, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('calculateScheduledTime: 无基准时间时首个视频在 5~15 分钟后', () => {
  // 扩展生成的时间只有分钟精度，比较时也对齐到当前分钟。
  const now = Math.floor(Date.now() / 60000) * 60000;
  const t = P.calculateScheduledTime(0, true, null);
  const diffMin = (new Date(t.replace(' ', 'T')) - now) / 60000;
  assert.ok(diffMin >= 5 && diffMin <= 15, `应在 5~15 分钟，实际 ${diffMin}`);
});

test('waitSecondsForFileSize: 按大小自适应并受上限约束', () => {
  assert.strictEqual(P.waitSecondsForFileSize(0), 8);
  assert.strictEqual(P.waitSecondsForFileSize(30 * 1024 * 1024), 13);   // 30MB → +5s
  assert.strictEqual(P.waitSecondsForFileSize(100 * 1024 * 1024), 28); // 100MB → +20s
  assert.strictEqual(P.waitSecondsForFileSize(10 * 1024 * 1024 * 1024), 180); // 上限 180s
  assert.strictEqual(P.waitSecondsForFileSize(1 * 1024 * 1024, 12), 17); // 自定义基准
});

test('mimeForName: 按扩展名映射', () => {
  assert.strictEqual(P.mimeForName('a.mp4'), 'video/mp4');
  assert.strictEqual(P.mimeForName('a.MOV'), 'video/quicktime');
  assert.strictEqual(P.mimeForName('a.webm'), 'video/webm');
  assert.strictEqual(P.mimeForName('noext'), 'video/mp4');
});

test('编号、活动尾部分隔符、推广、数字及空活动名', () => {
  assert.strictEqual(P.parseTaskFromName('001. 小游戏-挑战2.0推广_- .MOV').searchTerm, '挑战2.0');
  assert.strictEqual(P.parseWeixinVideoName('001. 小游戏-挑战2.0推广_- .MOV').activityName, '挑战2.0推广');
  for (const name of ['小游戏-.mp4', '小游戏-__-.mov', '001小游戏-  .avi']) {
    assert.strictEqual(P.parseTaskFromName(name), null);
    assert.strictEqual(P.parseWeixinVideoName(name).activityName, null);
  }
});

test('拆分优先于共同活动，自定义词不去掉推广', () => {
  const options = { customActivityEnabled: true, customActivity: '共同', splitActivityEnabled: true,
    douyinActivity: ' 星图推广 ', weixinActivity: '新活动' };
  assert.strictEqual(P.customActivityName(options, 'douyin'), '星图推广');
  assert.strictEqual(P.customActivityName(options, 'weixin'), '新活动');
  assert.throws(() => P.customActivityName({ ...options, weixinActivity: '' }, 'weixin'));
  assert.strictEqual(P.customActivityName({ ...options, splitActivityEnabled: false }, 'weixin'), '共同');
});

test('多选保留视频顺序，两个平台的定时从各自第一条开始，恢复不重发', () => {
  const videos = [{ name: '2.mp4' }, { name: '1.mp4' }];
  const tasks = P.publishTasks(videos, ['weixin', 'douyin']);
  assert.deepEqual(tasks.map(t => [t.platform, t.name, t.platformIndex, t.platformTotal]),
    [['douyin', '2.mp4', 0, 2], ['douyin', '1.mp4', 1, 2], ['weixin', '2.mp4', 0, 2], ['weixin', '1.mp4', 1, 2]]);
  const rest = P.publishTasks(videos, ['weixin', 'douyin'], new Set([P.taskKey(tasks[0])]));
  assert.deepEqual(rest.map(P.taskKey), tasks.slice(1).map(P.taskKey));
  assert.strictEqual(rest[0].platformTotal, 1);
});

test('视频号全部原创开启时不挑文件名，关闭或恢复旧任务时按原文件名判断', () => {
  for (const [name, marked] of [['原创-短片.mp4', true], ['001-小游戏-任务.mp4', false], ['002原创.mp4', true]]) {
    assert.equal(P.shouldDeclareOriginal(name, { declareOriginal: true }), true);
    assert.equal(P.shouldDeclareOriginal(name, { declareOriginal: false }), marked);
    assert.equal(P.shouldDeclareOriginal(name, {}), marked);
  }
});

test('parseDateTimeStr: 解析合法与非法日期时间', () => {
  const parsed = P.parseDateTimeStr('2027-01-05 09:05');
  assert.strictEqual(parsed.year, 2027);
  assert.strictEqual(parsed.month, 1);
  assert.strictEqual(parsed.day, 5);
  assert.strictEqual(parsed.hour, '09');
  assert.strictEqual(parsed.minute, '05');
  assert.strictEqual(parsed.formatted, '2027-01-05 09:05');

  const parsedT = P.parseDateTimeStr('2027-2-1T1:5');
  assert.strictEqual(parsedT.formatted, '2027-02-01 01:05');

  assert.strictEqual(P.parseDateTimeStr('2027-02-30 10:00'), null);
  assert.strictEqual(P.parseDateTimeStr('2027-01-01 25:00'), null);
  assert.strictEqual(P.parseDateTimeStr('invalid'), null);
});

test('parsePickerYearMonth & compareYearMonth: 跨月与跨年计算', () => {
  assert.deepStrictEqual(P.parsePickerYearMonth('2027年 01月'), { year: 2027, month: 1 });
  assert.deepStrictEqual(P.parsePickerYearMonth('2026年12月'), { year: 2026, month: 12 });
  assert.deepStrictEqual(P.parsePickerYearMonth('2027-02'), { year: 2027, month: 2 });
  assert.strictEqual(P.parsePickerYearMonth('无效文本'), null);

  assert.strictEqual(P.compareYearMonth(2027, 1, 2027, 1), 0);
  assert.strictEqual(P.compareYearMonth(2027, 1, 2027, 2), 1);
  assert.strictEqual(P.compareYearMonth(2027, 2, 2027, 1), -1);
  // 跨年（2026-12 → 2027-01 必须为 +1，不能翻反方向）
  assert.strictEqual(P.compareYearMonth(2026, 12, 2027, 1), 1);
  assert.strictEqual(P.compareYearMonth(2027, 1, 2026, 12), -1);
});

test('ensureFutureScheduleTime: 过期/临近时间自动安全顺延', () => {
  const now = new Date(2027, 0, 1, 10, 0, 20).getTime();

  const ok = P.ensureFutureScheduleTime('2027-01-01 10:30', 5, now);
  assert.strictEqual(ok.adjusted, false);
  assert.strictEqual(ok.scheduledTime, '2027-01-01 10:30');

  const expired = P.ensureFutureScheduleTime('2027-01-01 09:50', 5, now);
  assert.strictEqual(expired.adjusted, true);
  assert.strictEqual(expired.scheduledTime, '2027-01-01 10:06');

  const tooClose = P.ensureFutureScheduleTime('2027-01-01 10:03', 5, now);
  assert.strictEqual(tooClose.adjusted, true);
  assert.strictEqual(tooClose.scheduledTime, '2027-01-01 10:06');

  assert.strictEqual(P.ensureFutureScheduleTime('bad-date', 5, now), null);
});

test('compareVersions & normalizeServerPort', () => {
  assert.strictEqual(P.compareVersions('2.12.0', '2.11.2'), 1);
  assert.strictEqual(P.compareVersions('v2.12.0', '2.12.0'), 0);
  assert.strictEqual(P.compareVersions('2.9.9', '2.10.0'), -1);
  assert.strictEqual(P.normalizeServerPort('3000'), 3000);
  assert.strictEqual(P.normalizeServerPort(8080), 8080);
  assert.strictEqual(P.normalizeServerPort('0'), 3000);
  assert.strictEqual(P.normalizeServerPort('70000'), 3000);
  assert.strictEqual(P.normalizeServerPort('3000abc'), 3000);
  assert.strictEqual(P.normalizeServerPort('abc', 4000), 4000);
});

test('assignScheduledTimes: 多视频按平台严格递增不倒挂，每相邻间隔 40~88 分钟', () => {
  const videos = [{ name: '1.mp4' }, { name: '2.mp4' }, { name: '3.mp4' }, { name: '4.mp4' }];
  const tasks = P.publishTasks(videos, ['douyin', 'weixin']);
  // 故意使用先大后小的伪随机序列：旧算法中第 2 条随机 +88、第 3 条随机 +40+40=80 会倒挂！
  const seq = [0.99, 0.0, 0.0, 0.99, 0.0, 0.0];
  let idx = 0;
  const rng = () => seq[idx++ % seq.length];

  const assigned = P.assignScheduledTimes(tasks, {
    scheduledPublish: true,
    scheduleTime: '2027-02-01T10:00'
  }, Date.now(), rng);

  for (const platform of ['douyin', 'weixin']) {
    const group = assigned.filter(t => t.platform === platform);
    assert.strictEqual(group.length, 4);
    assert.strictEqual(group[0].scheduledTime, '2027-02-01 10:00');
    for (let i = 1; i < group.length; i++) {
      const prev = P.parseDateTimeStr(group[i - 1].scheduledTime).timestamp;
      const cur = P.parseDateTimeStr(group[i].scheduledTime).timestamp;
      const diffMin = (cur - prev) / 60000;
      assert.ok(diffMin >= 40 && diffMin <= 88, `${platform} 第${i}条间隔应为 40~88 分钟，实际 ${diffMin}`);
    }
  }

  // 未开启定时发布：抖音全为 null；视频号首条 null，后续严格递增
  const now = new Date(2027, 1, 1, 10, 0, 0).getTime();
  const unscheduled = P.assignScheduledTimes(tasks, { scheduledPublish: false }, now, () => 0.5);
  assert.ok(unscheduled.filter(t => t.platform === 'douyin').every(t => t.scheduledTime === null));
  const wxGroup = unscheduled.filter(t => t.platform === 'weixin');
  assert.strictEqual(wxGroup[0].scheduledTime, null);
  for (let i = 1; i < wxGroup.length; i++) {
    assert.ok(wxGroup[i].scheduledTime);
    if (i > 1) {
      const prev = P.parseDateTimeStr(wxGroup[i - 1].scheduledTime).timestamp;
      const cur = P.parseDateTimeStr(wxGroup[i].scheduledTime).timestamp;
      assert.ok((cur - prev) / 60000 >= 40);
    }
  }
});

test('单条任务独立定制解析：跨目录路径、标题、文案+话题、活动、原创、自动发布与单条定时保留', () => {
  assert.strictEqual(P.resolveVideoFilePath({ name: 'a.mp4', filePath: '/other/dir/a.mp4' }, '/fallback'), '/other/dir/a.mp4');
  assert.strictEqual(P.resolveVideoFilePath({ name: 'a.mp4' }, '/fallback'), '/fallback/a.mp4');
  assert.strictEqual(P.resolveVideoFilePath({ name: 'a.mp4' }, 'D:\\clips'), 'D:\\clips\\a.mp4');

  assert.strictEqual(P.resolveTaskTitle({ title: '  我的爆款标题  ' }), '我的爆款标题');
  assert.strictEqual(P.resolveTaskTitle({}), '');

  assert.strictEqual(
    P.resolveTaskDescription({ description: '今日试玩', topics: ['小游戏', '#休闲'] }, {}),
    '今日试玩\n#小游戏 #休闲'
  );
  assert.strictEqual(P.resolveTaskDescription({ description: '纯文案' }, {}), '纯文案');
  assert.strictEqual(P.resolveTaskDescription({}, { customTopicsEnabled: false }, true), '#抖音小游戏');

  assert.strictEqual(P.resolveTaskActivity({ name: '小游戏-旧.mp4', activity: '便当小家' }, {}, 'weixin'), '便当小家');
  assert.strictEqual(P.resolveTaskActivity({ name: '小游戏-旧.mp4', activity: '' }, {}, 'weixin'), null);
  assert.strictEqual(
    P.resolveTaskActivity({ name: '普通.mp4', douyinActivity: '抖音星图A', weixinActivity: '微信活动B' }, {}, 'douyin'),
    '抖音星图A'
  );
  assert.strictEqual(
    P.resolveTaskActivity({ name: '普通.mp4', douyinActivity: '抖音星图A', weixinActivity: '微信活动B' }, {}, 'weixin'),
    '微信活动B'
  );

  assert.strictEqual(P.resolveTaskOriginal({ name: '普通.mp4', declareOriginal: true }, { declareOriginal: false }), true);
  assert.strictEqual(P.resolveTaskOriginal({ name: '原创-1.mp4', declareOriginal: false }, { declareOriginal: true }), false);

  assert.strictEqual(P.resolveTaskAutoPublish({ autoPublish: false }, { autoPublish: true }), false);
  assert.strictEqual(P.resolveTaskAutoPublish({}, {}), true);

  // assignScheduledTimes 保留单条显式指定的定时时间
  const customAssigned = P.assignScheduledTimes([
    { name: '1.mp4', platform: 'douyin', scheduledTime: '2027-05-01 09:00' },
    { name: '2.mp4', platform: 'douyin', scheduledTime: '2027-05-02 18:30' }
  ], { scheduledPublish: true, scheduleTime: '2027-05-01T08:00' });
  assert.strictEqual(customAssigned[0].scheduledTime, '2027-05-01 09:00');
  assert.strictEqual(customAssigned[1].scheduledTime, '2027-05-02 18:30');
});
