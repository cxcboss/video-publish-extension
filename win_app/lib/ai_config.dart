import 'dart:convert';
import 'dart:io';
import 'dart:math' show Random;
import 'package:path/path.dart' as p;

enum AIToolKind {
  claudeDesktop,
  claudeCode,
  codex,
  openCode,
}

extension AIToolKindInfo on AIToolKind {
  String get displayName {
    switch (this) {
      case AIToolKind.claudeDesktop:
        return 'Claude 桌面版';
      case AIToolKind.claudeCode:
        return 'Claude Code';
      case AIToolKind.codex:
        return 'Codex';
      case AIToolKind.openCode:
        return 'OpenCode';
    }
  }

  File resolveConfigFile() {
    final userProfile = (Platform.environment['USERPROFILE'] ?? '').trim();
    final homeEnv = (Platform.environment['HOME'] ?? '').trim();
    final home = userProfile.isNotEmpty ? userProfile : homeEnv;
    if (home.isEmpty) {
      throw const FileSystemException('无法定位用户主目录，请检查系统环境变量 USERPROFILE/HOME');
    }
    final appDataEnv = (Platform.environment['APPDATA'] ?? '').trim();
    final appData = appDataEnv.isNotEmpty ? appDataEnv : p.join(home, 'AppData', 'Roaming');

    switch (this) {
      case AIToolKind.claudeDesktop:
        // 兼容 Microsoft Store (MSIX) 版 Claude Desktop 配置路径，若已存在则优先使用
        final localAppData = (Platform.environment['LOCALAPPDATA'] ?? '').trim();
        if (localAppData.isNotEmpty) {
          final packagesDir = Directory(p.join(localAppData, 'Packages'));
          if (packagesDir.existsSync()) {
            try {
              for (final entity in packagesDir.listSync()) {
                if (entity is Directory && p.basename(entity.path).startsWith('Claude_')) {
                  final msixConfig = File(p.join(entity.path, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
                  if (msixConfig.parent.existsSync()) return msixConfig;
                }
              }
            } catch (_) {}
          }
        }
        return File(p.join(appData, 'Claude', 'claude_desktop_config.json'));
      case AIToolKind.claudeCode:
        return File(p.join(home, '.claude.json'));
      case AIToolKind.codex:
        return File(p.join(home, '.codex', 'config.toml'));
      case AIToolKind.openCode:
        return File(p.join(home, '.config', 'opencode', 'opencode.json'));
    }
  }
}

class MCPConnectionSpec {
  final String nodePath;
  final String mcpScriptPath;
  final Map<String, String> env;

  const MCPConnectionSpec({
    required this.nodePath,
    required this.mcpScriptPath,
    required this.env,
  });
}

/// 主流 AI 工具（Claude Desktop / Claude Code / Codex / OpenCode）一键接入配置器
class AIConfigManager {
  static const serverKey = 'video-publisher';
  static const _tomlBegin = '# >>> video-publisher-mcp >>>';
  static const _tomlEnd = '# <<< video-publisher-mcp <<<';

  /// 确保本机专属安全钥匙文件存在
  static Future<String> ensureAgentTokenFile(File tokenFile) async {
    try {
      if (await tokenFile.exists()) {
        final obj = jsonDecode(await tokenFile.readAsString());
        if (obj is Map && obj['token'] is String && (obj['token'] as String).length >= 32) {
          return obj['token'] as String;
        }
      }
    } catch (_) {}

    final random = Random.secure();
    final bytes = List<int>.generate(32, (_) => random.nextInt(256));
    final token = base64UrlEncode(bytes).replaceAll('=', '');
    await tokenFile.parent.create(recursive: true);
    final payload = const JsonEncoder.withIndent('  ').convert({
      'token': token,
      'createdAt': DateTime.now().toUtc().toIso8601String(),
    });
    await _atomicWrite(tokenFile, payload);
    return token;
  }

  static bool isConfigured(AIToolKind tool, {File? configFile}) {
    try {
      final file = configFile ?? tool.resolveConfigFile();
      if (!file.existsSync()) return false;
      final raw = file.readAsStringSync();
      switch (tool) {
        case AIToolKind.claudeDesktop:
        case AIToolKind.claudeCode:
          final root = jsonDecode(raw);
          return root is Map && root['mcpServers'] is Map && (root['mcpServers'] as Map).containsKey(serverKey);
        case AIToolKind.openCode:
          final root = jsonDecode(raw);
          return root is Map && root['mcp'] is Map && (root['mcp'] as Map).containsKey(serverKey);
        case AIToolKind.codex:
          for (final line in const LineSplitter().convert(raw)) {
            final header = parseTomlSectionHeader(line);
            if (header != null && _isOurCodexSection(header)) return true;
          }
          return false;
      }
    } catch (_) {
      return false;
    }
  }

  static Future<void> connect(AIToolKind tool, MCPConnectionSpec spec, {File? configFile}) async {
    final file = configFile ?? tool.resolveConfigFile();
    switch (tool) {
      case AIToolKind.claudeDesktop:
        await _updateJsonConfig(file, 'mcpServers', {
          'command': spec.nodePath,
          'args': [spec.mcpScriptPath],
          'env': spec.env,
        });
        break;
      case AIToolKind.claudeCode:
        await _updateJsonConfig(file, 'mcpServers', {
          'type': 'stdio',
          'command': spec.nodePath,
          'args': [spec.mcpScriptPath],
          'env': spec.env,
        });
        break;
      case AIToolKind.openCode:
        await _updateJsonConfig(file, 'mcp', {
          'type': 'local',
          'command': [spec.nodePath, spec.mcpScriptPath],
          'environment': spec.env,
          'enabled': true,
        });
        break;
      case AIToolKind.codex:
        await _updateCodexToml(file, spec);
        break;
    }
  }

  static Future<void> disconnect(AIToolKind tool, {File? configFile}) async {
    final file = configFile ?? tool.resolveConfigFile();
    if (!await file.exists()) return;
    switch (tool) {
      case AIToolKind.claudeDesktop:
      case AIToolKind.claudeCode:
        await _removeJsonEntry(file, 'mcpServers');
        break;
      case AIToolKind.openCode:
        await _removeJsonEntry(file, 'mcp');
        break;
      case AIToolKind.codex:
        await _removeCodexToml(file);
        break;
    }
  }

  static String genericJsonSnippet(MCPConnectionSpec spec) {
    return const JsonEncoder.withIndent('  ').convert({
      'mcpServers': {
        serverKey: {
          'command': spec.nodePath,
          'args': [spec.mcpScriptPath],
          'env': spec.env,
        }
      }
    });
  }

  static Future<void> _updateJsonConfig(File file, String topKey, Map<String, dynamic> entry) async {
    Map<String, dynamic> root = {};
    if (await file.exists()) {
      final raw = (await file.readAsString()).trim();
      if (raw.isNotEmpty) {
        final decoded = jsonDecode(raw);
        if (decoded is! Map<String, dynamic>) {
          throw FormatException('现有配置文件格式有误（或含注释），已取消写入：${file.path}');
        }
        root = Map<String, dynamic>.from(decoded);
      }
    }
    final section = root[topKey] is Map
        ? Map<String, dynamic>.from(root[topKey] as Map)
        : <String, dynamic>{};
    section[serverKey] = entry;
    root[topKey] = section;
    await _backupIfExists(file);
    await _atomicWrite(file, '${const JsonEncoder.withIndent('  ').convert(root)}\n');
  }

  static Future<void> _removeJsonEntry(File file, String topKey) async {
    final raw = (await file.readAsString()).trim();
    if (raw.isEmpty) return;
    final decoded = jsonDecode(raw);
    if (decoded is! Map<String, dynamic>) {
      throw FormatException('现有配置文件格式有误，已取消修改：${file.path}');
    }
    final root = Map<String, dynamic>.from(decoded);
    if (root[topKey] is Map) {
      final section = Map<String, dynamic>.from(root[topKey] as Map);
      section.remove(serverKey);
      root[topKey] = section;
      await _backupIfExists(file);
      await _atomicWrite(file, '${const JsonEncoder.withIndent('  ').convert(root)}\n');
    }
  }

  /// 严格按 TOML 1.0 基本字符串规范转义反斜杠、双引号与控制字符
  static String _escapeToml(String s) {
    final buf = StringBuffer();
    for (final rune in s.runes) {
      switch (rune) {
        case 0x5C:
          buf.write(r'\\');
          break;
        case 0x22:
          buf.write(r'\"');
          break;
        case 0x08:
          buf.write(r'\b');
          break;
        case 0x09:
          buf.write(r'\t');
          break;
        case 0x0A:
          buf.write(r'\n');
          break;
        case 0x0C:
          buf.write(r'\f');
          break;
        case 0x0D:
          buf.write(r'\r');
          break;
        default:
          if (rune < 0x20 || rune == 0x7F) {
            buf.write('\\u${rune.toRadixString(16).padLeft(4, '0').toUpperCase()}');
          } else {
            buf.writeCharCode(rune);
          }
      }
    }
    return buf.toString();
  }

  /// 剔除引号外行尾 # 注释后提取 TOML 表头名称（支持 [table] 与 [[array_table]]）
  static String? parseTomlSectionHeader(String line) {
    var inDouble = false;
    var inSingle = false;
    var escaped = false;
    final buf = StringBuffer();
    for (var i = 0; i < line.length; i++) {
      final ch = line[i];
      if (escaped) {
        buf.write(ch);
        escaped = false;
        continue;
      }
      if (inDouble && ch == r'\') {
        buf.write(ch);
        escaped = true;
        continue;
      }
      if (ch == '"' && !inSingle) {
        inDouble = !inDouble;
      } else if (ch == "'" && !inDouble) {
        inSingle = !inSingle;
      } else if (ch == '#' && !inDouble && !inSingle) {
        break;
      }
      buf.write(ch);
    }
    final trimmed = buf.toString().trim();
    if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length >= 4) {
      return trimmed.substring(2, trimmed.length - 2).trim();
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2) {
      return trimmed.substring(1, trimmed.length - 1).trim();
    }
    return null;
  }

  static bool _isOurCodexSection(String rawHeader) {
    final compact = rawHeader.replaceAll(' ', '').replaceAll('"', '').replaceAll("'", '');
    return compact == 'mcp_servers.$serverKey' || compact.startsWith('mcp_servers.$serverKey.');
  }

  static String _stripExistingCodexBlock(String text) {
    var result = text;
    while (true) {
      final start = result.indexOf(_tomlBegin);
      if (start == -1) break;
      final end = result.indexOf(_tomlEnd, start + _tomlBegin.length);
      if (end == -1) break;
      result = result.substring(0, start) + result.substring(end + _tomlEnd.length);
    }

    final lines = const LineSplitter().convert(result);
    final kept = <String>[];
    var skipping = false;
    for (final line in lines) {
      final header = parseTomlSectionHeader(line);
      if (header != null) {
        skipping = _isOurCodexSection(header);
      }
      if (!skipping) kept.add(line);
    }
    return kept.join('\n').trim();
  }

  static String _renderCodexBlock(MCPConnectionSpec spec) {
    final keys = spec.env.keys.toList()..sort();
    final lines = <String>[
      _tomlBegin,
      '[mcp_servers.$serverKey]',
      'command = "${_escapeToml(spec.nodePath)}"',
      'args = ["${_escapeToml(spec.mcpScriptPath)}"]',
      '',
      '[mcp_servers.$serverKey.env]',
      for (final k in keys) '$k = "${_escapeToml(spec.env[k]!)}"',
      _tomlEnd,
    ];
    return lines.join('\n');
  }

  static Future<void> _updateCodexToml(File file, MCPConnectionSpec spec) async {
    final existing = await file.exists() ? await file.readAsString() : '';
    final cleaned = _stripExistingCodexBlock(existing);
    final block = _renderCodexBlock(spec);
    final finalText = cleaned.isEmpty ? '$block\n' : '$cleaned\n\n$block\n';
    await _backupIfExists(file);
    await _atomicWrite(file, finalText);
  }

  static Future<void> _removeCodexToml(File file) async {
    final existing = await file.exists() ? await file.readAsString() : '';
    final cleaned = _stripExistingCodexBlock(existing);
    await _backupIfExists(file);
    await _atomicWrite(file, cleaned.isEmpty ? '' : '$cleaned\n');
  }

  static Future<void> _backupIfExists(File file) async {
    if (!await file.exists()) return;
    try {
      final initial = File('${file.path}.vpe-initial.bak');
      if (!await initial.exists()) {
        await file.copy(initial.path);
      }
      await file.copy('${file.path}.vpe-backup.bak');
    } catch (_) {}
  }

  /// 同目录临时文件 + Windows 锁退避重试原子替换，绝不直接截断用户原全局配置
  static Future<void> _atomicWrite(File file, String content) async {
    await file.parent.create(recursive: true);
    final tmp = File('${file.path}.${DateTime.now().microsecondsSinceEpoch}.tmp');
    try {
      await tmp.writeAsString(content, encoding: utf8);
      for (var attempt = 0; attempt < 4; attempt++) {
        try {
          await tmp.rename(file.path);
          return;
        } on FileSystemException {
          if (attempt == 3) rethrow;
          await Future.delayed(Duration(milliseconds: 40 * (attempt + 1)));
        }
      }
    } finally {
      if (await tmp.exists()) {
        try { await tmp.delete(); } on FileSystemException { /* 忽略临时文件清理异常 */ }
      }
    }
  }
}
