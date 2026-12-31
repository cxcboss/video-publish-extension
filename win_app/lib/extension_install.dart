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
