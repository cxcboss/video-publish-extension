import 'dart:convert';
import 'dart:io';
import 'package:path/path.dart' as p;

String? extensionUrl(List<dynamic> assets, String version) {
  for (final asset in assets) {
    if (asset is Map && asset['name'] == 'chrome-extension-v$version.zip') {
      return asset['browser_download_url'] as String?;
    }
  }
  return null;
}

/// 比较两个语义化版本号（允许前导 v），返回 1 / 0 / -1
int compareVersions(String a, String b) {
  List<int> parse(String raw) {
    final cleaned = raw.trim().replaceFirst(RegExp(r'^[vV]'), '');
    if (cleaned.isEmpty) return const [0, 0, 0];
    return cleaned.split('.').map((part) => int.tryParse(part) ?? 0).toList();
  }

  final pa = parse(a);
  final pb = parse(b);
  final len = [3, pa.length, pb.length].reduce((x, y) => x > y ? x : y);
  for (var i = 0; i < len; i++) {
    final va = i < pa.length ? pa[i] : 0;
    final vb = i < pb.length ? pb[i] : 0;
    if (va != vb) return va > vb ? 1 : -1;
  }
  return 0;
}

/// 判断安装内置插件是否会降级覆盖更高版本的已装插件
bool shouldWarnDowngrade(String installed, String bundled) {
  if (installed.trim().isEmpty || bundled.trim().isEmpty) return false;
  return compareVersions(installed, bundled) > 0;
}

/// 构造带 --silent 参数的 Windows 开机自启注册表命令，避免依赖一次性临时文件
String buildAutoStartCommand(String exePath) => '"$exePath" --silent';

/// 判断本次进程是否通过开机自启的 --silent 参数静默启动
bool isSilentLaunch(List<String> args) {
  return args.any((arg) => arg.trim().toLowerCase() == '--silent');
}

/// 校验本地服务端口号（1024~65535），非法时返回默认值
int? parseValidPort(String raw) {
  final port = int.tryParse(raw.trim());
  if (port == null || port < 1024 || port > 65535) return null;
  return port;
}

/// 日志文件体积达到阈值时轮转为 .1，防止长期运行撑爆磁盘
Future<void> rotateLogFile(File logFile, {int maxBytes = 5 * 1024 * 1024}) async {
  if (!await logFile.exists()) return;
  final size = await logFile.length();
  if (size < maxBytes) return;
  final backup = File('${logFile.path}.1');
  if (await backup.exists()) {
    try {
      await backup.delete();
    } on FileSystemException {
      // 忽略旧备份占用
    }
  }
  try {
    await logFile.rename(backup.path);
  } on FileSystemException {
    // 若无法重命名则保留原文件继续运行
  }
}

// 先在用户目录旁准备完整副本。原目录被占用或复制失败时保留原插件。
Future<String> installExtension(Directory source, Directory dest, {String? version}) async {
  final manifest = jsonDecode(await File(p.join(source.path, 'manifest.json')).readAsString());
  final actual = manifest['version'];
  if (manifest['manifest_version'] != 3 || actual is! String || (version != null && actual != version)) {
    throw const FormatException('插件版本与发布信息不匹配');
  }
  for (final file in ['background/background.js', 'shared/pure.js', 'popup/popup.html',
                      'popup/popup.js', 'content/douyin.js', 'content/weixin.js']) {
    if (!await File(p.join(source.path, file)).exists()) {
      throw FormatException('插件缺少 $file');
    }
  }

  await dest.parent.create(recursive: true);
  final staged = await dest.parent.createTemp('vpe-install-');
  final previous = Directory('${dest.path}.previous');
  try {
    await for (final file in source.list(recursive: true, followLinks: false)) {
      if (file is! File) continue;
      final target = File(p.join(staged.path, p.relative(file.path, from: source.path)));
      await target.parent.create(recursive: true);
      await file.copy(target.path);
    }
    if (await dest.exists()) {
      if (await previous.exists()) await previous.delete(recursive: true);
      await dest.rename(previous.path);
    }
    try {
      await staged.rename(dest.path);
    } catch (_) {
      if (await previous.exists() && !await dest.exists()) await previous.rename(dest.path);
      rethrow;
    }
  } finally {
    if (await staged.exists()) await staged.delete(recursive: true);
  }
  if (await previous.exists()) {
    try { await previous.delete(recursive: true); } on FileSystemException { /* Chrome 仍可能占用旧文件 */ }
  }
  return actual;
}
