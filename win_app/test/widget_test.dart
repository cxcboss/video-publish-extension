import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:video_publisher_app/ai_config.dart';
import 'package:video_publisher_app/extension_install.dart';

void main() {
  test('只取当前版本的插件 ZIP，忽略桌面安装包和历史版本', () {
    final assets = [
      {'name': 'video-publisher.exe', 'browser_download_url': 'win'},
      {'name': 'chrome-extension-v1.0.0.zip', 'browser_download_url': 'old'},
      {'name': 'video-publisher.dmg', 'browser_download_url': 'mac'},
      {'name': 'chrome-extension-v2.0.0.zip', 'browser_download_url': 'plugin'},
    ];
    expect(extensionUrl(assets, '2.0.0'), 'plugin');
    expect(extensionUrl(assets, '3.0.0'), isNull);
  });

  test('版本比对、防降级判定、静默启动参数与端口校验', () {
    expect(compareVersions('2.12.0', '2.11.2'), 1);
    expect(compareVersions('v2.12.0', '2.12.0'), 0);
    expect(compareVersions('2.9.0', '2.10.0'), -1);

    expect(shouldWarnDowngrade('2.12.0', '2.11.0'), isTrue);
    expect(shouldWarnDowngrade('2.11.0', '2.11.0'), isFalse);
    expect(shouldWarnDowngrade('2.10.0', '2.11.0'), isFalse);
    expect(shouldWarnDowngrade('', '2.11.0'), isFalse);

    expect(buildAutoStartCommand(r'C:\App\win_app.exe'), r'"C:\App\win_app.exe" --silent');
    expect(isSilentLaunch(const ['--silent']), isTrue);
    expect(isSilentLaunch(const ['--SILENT']), isTrue);
    expect(isSilentLaunch(const []), isFalse);

    expect(parseValidPort('3000'), 3000);
    expect(parseValidPort('65535'), 65535);
    expect(parseValidPort('80'), isNull);
    expect(parseValidPort('70000'), isNull);
    expect(parseValidPort('abc'), isNull);
  });

  test('日志文件达到大小上限时轮转为 .1', () async {
    final root = await Directory.systemTemp.createTemp('vpe-log-');
    addTearDown(() => root.delete(recursive: true));
    final log = File(p.join(root.path, 'server.log'));
    await log.writeAsBytes(List<int>.filled(64, 65));

    await rotateLogFile(log, maxBytes: 128);
    expect(log.existsSync(), isTrue);
    expect(File('${log.path}.1').existsSync(), isFalse);

    await rotateLogFile(log, maxBytes: 32);
    expect(log.existsSync(), isFalse);
    expect(File('${log.path}.1').existsSync(), isTrue);
  });

  test('正常安装、错误版本保留原插件、重新安装覆盖旧文件', () async {
    final root = await Directory.systemTemp.createTemp('vpe-test-');
    addTearDown(() => root.delete(recursive: true));
    final dest = Directory(p.join(root.path, '用户 文件夹', '插件'));
    final source = Directory(p.absolute('assets', 'chrome-extension'));
    final version = await installExtension(source, dest);
    final marker = await File(p.join(dest.path, 'previous')).create();
    await expectLater(installExtension(source, dest, version: '0.0.0'), throwsFormatException);
    expect(marker.existsSync(), isTrue);
    await installExtension(source, dest, version: version);
    expect(marker.existsSync(), isFalse);
    expect(File(p.join(dest.path, 'shared', 'pure.js')).existsSync(), isTrue);
  });

  test('AI 助手一键接入支持 Claude/OpenCode/Codex 保留原配置并干净断开', () async {
    final root = await Directory.systemTemp.createTemp('vpe-ai-');
    addTearDown(() => root.delete(recursive: true));

    final tokenFile = File(p.join(root.path, 'agent_token.json'));
    final t1 = await AIConfigManager.ensureAgentTokenFile(tokenFile);
    final t2 = await AIConfigManager.ensureAgentTokenFile(tokenFile);
    expect(t1, t2);
    expect(t1.length, greaterThanOrEqualTo(32));

    final spec = MCPConnectionSpec(
      nodePath: r'C:\Program Files\VideoPublisher\node.exe',
      mcpScriptPath: r'C:\Program Files\VideoPublisher\local-server\mcp-server.js',
      env: {'PORT': '3000', 'VPE_AGENT_TOKEN_FILE': tokenFile.path},
    );

    final claudeFile = File(p.join(root.path, 'claude_desktop_config.json'));
    await claudeFile.writeAsString('{"mcpServers":{"other":{"command":"echo"}}}');
    expect(AIConfigManager.isConfigured(AIToolKind.claudeDesktop, configFile: claudeFile), isFalse);
    await AIConfigManager.connect(AIToolKind.claudeDesktop, spec, configFile: claudeFile);
    expect(AIConfigManager.isConfigured(AIToolKind.claudeDesktop, configFile: claudeFile), isTrue);
    expect(await claudeFile.readAsString(), contains('"other"'));
    await AIConfigManager.disconnect(AIToolKind.claudeDesktop, configFile: claudeFile);
    expect(AIConfigManager.isConfigured(AIToolKind.claudeDesktop, configFile: claudeFile), isFalse);

    final openCodeFile = File(p.join(root.path, 'opencode.json'));
    await AIConfigManager.connect(AIToolKind.openCode, spec, configFile: openCodeFile);
    expect(AIConfigManager.isConfigured(AIToolKind.openCode, configFile: openCodeFile), isTrue);
    await AIConfigManager.disconnect(AIToolKind.openCode, configFile: openCodeFile);
    expect(AIConfigManager.isConfigured(AIToolKind.openCode, configFile: openCodeFile), isFalse);

    final codexFile = File(p.join(root.path, 'config.toml'));
    await codexFile.writeAsString(
      'model = "gpt-5"\n\n'
      '[mcp_servers.video-publisher] # 旧配置\n'
      'command = "old"\n\n'
      '[mcp_servers.other] # 保留带注释的其他节\n'
      'command = "npx"\n',
    );
    await AIConfigManager.connect(AIToolKind.codex, spec, configFile: codexFile);
    expect(AIConfigManager.isConfigured(AIToolKind.codex, configFile: codexFile), isTrue);
    final tomlText = await codexFile.readAsString();
    expect(tomlText, contains('model = "gpt-5"'));
    expect(tomlText, contains('[mcp_servers.other] # 保留带注释的其他节'));
    expect(tomlText, contains('command = "npx"'));
    expect(tomlText, isNot(contains('command = "old"')));
    expect(tomlText, contains(r'C:\\Program Files\\VideoPublisher\\node.exe'));
    await AIConfigManager.disconnect(AIToolKind.codex, configFile: codexFile);
    expect(AIConfigManager.isConfigured(AIToolKind.codex, configFile: codexFile), isFalse);
    final afterCodex = await codexFile.readAsString();
    expect(afterCodex, contains('model = "gpt-5"'));
    expect(afterCodex, contains('command = "npx"'));
  });
}
