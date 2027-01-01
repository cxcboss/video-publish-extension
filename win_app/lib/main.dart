import 'dart:io';
import 'dart:convert';
import 'dart:math' show Random;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'ai_config.dart';
import 'extension_install.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:path/path.dart' as p;
import 'package:system_tray/system_tray.dart';
import 'package:window_manager/window_manager.dart';

void main(List<String> args) async {
  WidgetsFlutterBinding.ensureInitialized();
  await windowManager.ensureInitialized();
  runApp(VideoPublisherApp(silentStart: isSilentLaunch(args)));
}

class VideoPublisherApp extends StatelessWidget {
  final bool silentStart;
  const VideoPublisherApp({super.key, this.silentStart = false});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '视频发布助手',
      debugShowCheckedModeBanner: false,
      theme: ThemeData.dark(useMaterial3: true).copyWith(
        scaffoldBackgroundColor: const Color(0xFF1E1E1E),
        cardTheme: const CardThemeData(color: Color(0xFF2D2D2D), elevation: 0),
      ),
      home: HomePage(silentStart: silentStart),
    );
  }
}

class HomePage extends StatefulWidget {
  final bool silentStart;
  const HomePage({super.key, this.silentStart = false});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> with WindowListener {
  static const _releasesApiUrl = 'https://api.github.com/repos/cxcboss/video-publish-extension/releases/latest';
  static const _releasesPageUrl = 'https://github.com/cxcboss/video-publish-extension/releases';

  bool serverRunning = false;
  bool serverStarting = false;
  String serverStatus = '检测中...';
  String serverError = '';
  bool envInstalled = false;
  bool extInstalled = false;
  String extVersion = '';
  String bundledVersion = '';
  String toast = '';
  bool checkingUpdate = false;
  double downloadProgress = 0;
  Map<String, dynamic>? updateInfo;
  bool autoStart = true;

  int _serverPort = 3000;
  final TextEditingController _portController = TextEditingController(text: '3000');
  Map<AIToolKind, bool> _aiConnected = {};

  String? _cachedETag;
  Map<String, dynamic>? _cachedReleaseJson;

  String _appDir = '';
  String get extDest => p.join(_appDir, 'chrome-extension');
  final _exeDir = p.dirname(Platform.resolvedExecutable);
  String get _assets => p.join(_exeDir, 'data', 'flutter_assets', 'assets');
  String get _bundledNode => p.join(_exeDir, 'node.exe');
  bool get _hasRuntime => File(_bundledNode).existsSync();
  String get _dataDir => p.join(_appDir, 'local-server');
  File get _agentTokenFile => File(p.join(_dataDir, 'agent_token.json'));
  String get _logDir => p.join(_appDir, 'logs');
  File get _logFile => File(p.join(_logDir, 'server.log'));
  File get _configFile => File(p.join(_appDir, 'config.json'));
  String get serverDir => _hasRuntime ? p.join(_assets, 'local-server') : _dataDir;
  Process? _server;
  IOSink? _logSink;
  bool _isStoppingServer = false;
  bool _installing = false;

  SystemTray? _tray;

  @override
  void initState() {
    super.initState();
    windowManager.addListener(this);
    _initApp();
  }

  @override
  void dispose() {
    _portController.dispose();
    windowManager.removeListener(this);
    super.dispose();
  }

  @override
  void onWindowClose() async {
    if (serverRunning) {
      await windowManager.hide();
    } else {
      await _doQuit();
    }
  }

  Future<void> _initApp() async {
    await windowManager.setTitle('视频发布助手');
    final appSupport = await getApplicationSupportDirectory();
    _appDir = p.join(appSupport.path, 'AI视频发布助手');
    await _loadConfig();
    try {
      await _ensureBundled();
    } catch (e) {
      _showToast('初始化失败: $e');
    }
    await _initTray();
    _refreshEnv();
    await _checkStatus();
    _autoCheckUpdate();
    _loadAutoStart();

    // 清理旧版本遗留的一次性 _silent_start 文件，改为持久化的 --silent 命令行参数判断
    final legacySilentFile = File(p.join(_appDir, '_silent_start'));
    if (await legacySilentFile.exists()) {
      try { await legacySilentFile.delete(); } on FileSystemException { /* 忽略残留标记文件清理失败 */ }
    }

    if (widget.silentStart) {
      if (_tray != null) {
        await windowManager.hide();
      }
      if (!serverRunning) _startServer();
    }
  }

  // ========== 本地配置（端口） ==========

  Future<void> _loadConfig() async {
    try {
      if (await _configFile.exists()) {
        final data = jsonDecode(await _configFile.readAsString());
        final saved = parseValidPort('${data['serverPort'] ?? ''}');
        if (saved != null) {
          _serverPort = saved;
          _portController.text = '$saved';
        }
      }
    } catch (_) {}
  }

  Future<void> _saveConfig() async {
    try {
      await Directory(_appDir).create(recursive: true);
      await _configFile.writeAsString(jsonEncode({'serverPort': _serverPort}));
    } catch (_) {}
  }

  bool get _canEditPort => !serverRunning && !serverStarting && _server == null;

  Future<void> _applyPort() async {
    if (!_canEditPort) {
      _portController.text = '$_serverPort';
      _showToast('请先停止服务后再修改端口');
      return;
    }
    final parsed = parseValidPort(_portController.text);
    if (parsed == null) {
      _portController.text = '$_serverPort';
      _showToast('端口范围须为 1024~65535');
      return;
    }
    setState(() { _serverPort = parsed; });
    await _saveConfig();
    var syncedCount = 0;
    try {
      final spec = await _buildMCPSpec();
      for (final tool in AIToolKind.values) {
        if (AIConfigManager.isConfigured(tool)) {
          await AIConfigManager.connect(tool, spec);
          syncedCount++;
        }
      }
      if (mounted) setState(() { _refreshAITools(); });
    } catch (_) {}
    final suffix = syncedCount > 0 ? '（已自动同步 $syncedCount 个 AI 工具，请重启对应 AI 软件）' : '，请同步修改插件侧边栏端口';
    _showToast('端口已保存为 $parsed$suffix');
    await _checkStatus();
  }

  // ========== 系统托盘 ==========
  Future<void> _initTray() async {
    final tray = SystemTray();
    try {
      if (!await tray.initSystemTray(title: '视频发布助手', iconPath: 'windows/runner/resources/app_icon.ico')) return;
    } on Exception {
      return;
    }
    _tray = tray;
    await windowManager.setPreventClose(true);

    final menu = Menu();
    await menu.buildFrom([
      MenuItemLabel(label: '显示窗口', onClicked: (_) async {
        await windowManager.show();
        await windowManager.focus();
      }),
      MenuSeparator(),
      MenuItemLabel(label: '退出', onClicked: (_) async { await _doQuit(); }),
    ]);
    await _tray!.setContextMenu(menu);
    await _tray!.setToolTip('视频发布助手');

    _tray!.registerSystemTrayEventHandler((event) {
      if (event == kSystemTrayEventClick) {
        windowManager.show();
        windowManager.focus();
      }
    });
  }

  Future<void> _doQuit() async {
    if (_server != null) await _stopServer();
    await _closeLogSink();
    await _tray?.destroy();
    exit(0);
  }

  // ========== 开机启动（使用持久化 --silent 启动参数） ==========
  // 注意：Windows reg.exe 强制要求带完整根键前缀 HKCU\
  static const _regKey = r'HKCU\Software\Microsoft\Windows\CurrentVersion\Run';
  static const _regName = 'VideoPublisher';

  void _loadAutoStart() {
    try {
      final result = Process.runSync('reg', ['query', _regKey, '/v', _regName]);
      autoStart = result.exitCode == 0;
      if (autoStart) {
        final output = result.stdout.toString();
        // 平滑迁移旧版未带 --silent 参数的开机自启项
        if (!output.toLowerCase().contains('--silent')) {
          final cmd = buildAutoStartCommand(Platform.resolvedExecutable);
          Process.runSync('reg', ['add', _regKey, '/v', _regName, '/t', 'REG_SZ', '/d', cmd, '/f']);
        }
      }
    } catch (_) {
      autoStart = false;
    }
    if (mounted) setState(() {});
  }

  Future<void> _toggleAutoStart() async {
    final exePath = Platform.resolvedExecutable;
    ProcessResult result;
    if (autoStart) {
      final cmd = buildAutoStartCommand(exePath);
      result = await Process.run('reg', ['add', _regKey, '/v', _regName, '/t', 'REG_SZ', '/d', cmd, '/f']);
    } else {
      result = await Process.run('reg', ['delete', _regKey, '/v', _regName, '/f']);
    }
    if (result.exitCode != 0) {
      _showToast('设置开机自启动失败 (code=${result.exitCode})');
    }
    _loadAutoStart();
  }

  // ========== 文件释放 ==========
  Future<void> _ensureBundled() async {
    await Directory(_dataDir).create(recursive: true);
    final dest = Directory(extDest);
    final previous = Directory('$extDest.previous');
    if (!await dest.exists() && await previous.exists()) await previous.rename(dest.path);
    if (!await File(p.join(extDest, 'manifest.json')).exists()) {
      await installExtension(Directory(p.join(_assets, 'chrome-extension')), dest);
    }
    // 保留直接 flutter build 时通过系统 Node 和 npm 启动的方式。
    if (!_hasRuntime) {
      for (final name in ['server.js', 'agent.js', 'mcp-server.js', 'package.json', 'desktop.js', 'history.html', 'history.css', 'history.js', 'insights.js']) {
        final target = File(p.join(serverDir, name));
        if (!await target.exists()) await File(p.join(_assets, 'local-server', name)).copy(target.path);
      }
    }
  }

  String _readManifestVersion(String dir) {
    final file = File(p.join(dir, 'manifest.json'));
    if (!file.existsSync()) return '';
    try {
      final j = jsonDecode(file.readAsStringSync());
      return (j['version'] as String?) ?? '';
    } catch (_) {
      return '';
    }
  }

  void _refreshEnv() {
    envInstalled = Directory(p.join(serverDir, 'node_modules')).existsSync();
    extInstalled = File(p.join(extDest, 'manifest.json')).existsSync();
    extVersion = extInstalled ? _readManifestVersion(extDest) : '';
    bundledVersion = _readManifestVersion(p.join(_assets, 'chrome-extension'));
    _refreshAITools();
    if (mounted) setState(() {});
  }

  void _refreshAITools() {
    _aiConnected = {
      for (final tool in AIToolKind.values) tool: AIConfigManager.isConfigured(tool),
    };
  }

  Future<MCPConnectionSpec> _buildMCPSpec() async {
    final nodePath = _findNode();
    if (nodePath.isEmpty) throw Exception('未找到 Node.js 运行环境');
    final mcpScript = p.join(serverDir, 'mcp-server.js');
    if (!File(mcpScript).existsSync()) throw Exception('未找到桥接脚本 mcp-server.js');
    await Directory(_dataDir).create(recursive: true);
    await Directory(_logDir).create(recursive: true);
    await AIConfigManager.ensureAgentTokenFile(_agentTokenFile);
    return MCPConnectionSpec(
      nodePath: nodePath,
      mcpScriptPath: mcpScript,
      env: {
        'PORT': '$_serverPort',
        'VPE_AGENT_TOKEN_FILE': _agentTokenFile.path,
        'VPE_HISTORY_FILE': p.join(_dataDir, 'publish_history.json'),
        'VPE_RETRY_FILE': p.join(_dataDir, 'retry_queue.json'),
        'VPE_EXTENSION_DIR': extDest,
        'VPE_LOG_DIR': _logDir,
      },
    );
  }

  Future<void> _connectAITool(AIToolKind tool) async {
    try {
      final spec = await _buildMCPSpec();
      await AIConfigManager.connect(tool, spec);
      if (mounted) setState(() { _refreshAITools(); });
      _showToast('✓ 已接入 ${tool.displayName}，重启该软件后直接对话即可发布视频');
    } catch (e) {
      _showToast('✗ 接入失败: $e');
    }
  }

  Future<void> _disconnectAITool(AIToolKind tool) async {
    try {
      await AIConfigManager.disconnect(tool);
      if (mounted) setState(() { _refreshAITools(); });
      _showToast('已断开 ${tool.displayName}');
    } catch (e) {
      _showToast('✗ 断开失败: $e');
    }
  }

  Future<void> _copyGenericMCP() async {
    try {
      final spec = await _buildMCPSpec();
      await Clipboard.setData(ClipboardData(text: AIConfigManager.genericJsonSnippet(spec)));
      _showToast('已复制通用 MCP 配置，可粘贴到 Cursor 等工具');
    } catch (e) {
      _showToast('✗ 生成配置失败: $e');
    }
  }

  Future<void> _checkStatus() async {
    final port = _serverPort;
    try {
      final r = await http.get(Uri.parse('http://127.0.0.1:$port/health')).timeout(const Duration(seconds: 2));
      if (r.statusCode == 200) {
        if (mounted && _serverPort == port) {
          setState(() { serverRunning = true; serverStatus = '服务运行中 (端口 $port)'; serverError = ''; });
        }
      } else {
        if (mounted && _serverPort == port) {
          setState(() { serverRunning = false; serverStatus = '服务未运行'; });
        }
      }
    } catch (_) {
      if (mounted && _serverPort == port) {
        setState(() { serverRunning = false; serverStatus = '服务未运行'; });
      }
    }
  }

  String _findNode() {
    if (_hasRuntime) return _bundledNode;
    try {
      final result = Process.runSync('where', ['node']);
      if (result.exitCode == 0) {
        final path = result.stdout.toString().trim().split('\n').first.trim();
        if (File(path).existsSync()) return path;
      }
    } catch (_) {}
    final paths = [
      r'C:\Program Files\nodejs\node.exe',
      r'C:\Program Files (x86)\nodejs\node.exe',
    ];
    final appData = Platform.environment['APPDATA'] ?? '';
    final userProfile = Platform.environment['USERPROFILE'] ?? '';
    if (appData.isNotEmpty) paths.add(p.join(appData, 'nvm', 'current', 'node.exe'));
    if (userProfile.isNotEmpty) paths.add(p.join(userProfile, '.nvm', 'current', 'node.exe'));
    for (final path in paths) {
      if (File(path).existsSync()) return path;
    }
    return '';
  }

  String _findNpm(String nodePath) {
    final npmByNode = p.join(p.dirname(nodePath), 'npm.cmd');
    if (File(npmByNode).existsSync()) return npmByNode;
    try {
      final result = Process.runSync('where', ['npm']);
      if (result.exitCode == 0) return result.stdout.toString().trim().split('\n').first.trim();
    } catch (_) {}
    return '';
  }

  // 只在当前 Windows 应用与其释放的插件之间共享，更新或重启后重新写入。
  String? _desktopSession;
  Future<void> _writeSession() async {
    if (!Platform.isWindows || !_hasRuntime) return;
    final random = Random.secure();
    _desktopSession ??= base64Url.encode(List.generate(32, (_) => random.nextInt(256)));
    try {
      await File(p.join(extDest, 'desktop-session.json')).writeAsString(jsonEncode({'token': _desktopSession}));
    } on FileSystemException {
      // 插件目录不可写时仍可正常发布。
    }
  }

  Future<void> _closeLogSink([IOSink? target]) async {
    final sink = target ?? _logSink;
    if (sink == null) return;
    if (identical(_logSink, sink)) _logSink = null;
    try {
      await sink.flush();
      await sink.close();
    } catch (_) {}
  }

  Future<IOSink?> _openLogSink(int port) async {
    await _closeLogSink();
    try {
      await Directory(_logDir).create(recursive: true);
      await rotateLogFile(_logFile);
      final sink = _logFile.openWrite(mode: FileMode.append, encoding: utf8);
      sink.writeln('\n=== 启动本地服务 (${DateTime.now().toIso8601String()}, PORT=$port) ===');
      _logSink = sink;
      return sink;
    } catch (_) {
      return null;
    }
  }

  Future<void> _openLogFile() async {
    if (_appDir.isEmpty) return;
    await Directory(_logDir).create(recursive: true);
    if (await _logFile.exists()) {
      await Process.start('notepad.exe', [_logFile.path], mode: ProcessStartMode.detached);
    } else {
      await Process.start('explorer', [_logDir], mode: ProcessStartMode.detached);
    }
  }

  Future<void> _startServer() async {
    if (serverRunning || serverStarting || _server != null || _appDir.isEmpty) return;
    final nodePath = _findNode();
    if (nodePath.isEmpty) { if (mounted) setState(() { serverError = '未找到 Node.js'; }); return; }
    if (!File(p.join(serverDir, 'server.js')).existsSync()) {
      if (mounted) setState(() { serverError = 'server.js 不存在'; }); return;
    }
    final port = _serverPort;
    if (mounted) setState(() { serverStarting = true; serverError = ''; });
    try {
      _desktopSession = null;
      await _writeSession();
      await Directory(_dataDir).create(recursive: true);
      await AIConfigManager.ensureAgentTokenFile(_agentTokenFile);
      final env = <String, String>{
        'PORT': '$port',
        'VPE_EXTENSION_DIR': extDest,
        'VPE_LOG_DIR': _logDir,
        'VPE_AGENT_TOKEN_FILE': _agentTokenFile.path,
        'VPE_HISTORY_FILE': p.join(_dataDir, 'publish_history.json'),
        'VPE_RETRY_FILE': p.join(_dataDir, 'retry_queue.json'),
        if (_hasRuntime && _desktopSession != null) 'VPE_WINDOWS_SESSION': _desktopSession!,
      };
      final sink = await _openLogSink(port);
      _isStoppingServer = false;
      var portConflict = false;

      final process = await Process.start(nodePath, ['server.js'], workingDirectory: serverDir, environment: env);
      _server = process;

      void recordLog(String chunk) {
        if (chunk.contains('EADDRINUSE')) portConflict = true;
        try { sink?.write(chunk); } catch (_) {}
      }

      const safeUtf8 = Utf8Decoder(allowMalformed: true);
      final stdoutDone = process.stdout.transform(safeUtf8).listen(recordLog, onError: (_) {}).asFuture<void>();
      final stderrDone = process.stderr.transform(safeUtf8).listen(recordLog, onError: (_) {}).asFuture<void>();

      // 先等进程退出与 stdout/stderr 流全部排空，再关闭本次专属 sink 并判定 EADDRINUSE，避免跨代误关与丢尾日志
      Future.wait([process.exitCode, stdoutDone, stderrDone]).then((results) async {
        final code = results[0] as int;
        await _closeLogSink(sink);
        if (_server != process) return;
        _server = null;
        if (mounted) {
          setState(() {
            serverRunning = false;
            serverStatus = '服务未运行';
            if (!_isStoppingServer && code != 0) {
              serverError = portConflict
                  ? '端口 $port 已被其他程序占用，请更换端口或点击「日志」排查'
                  : '服务异常退出 (code=$code)，请点击「日志」查看详情';
            }
          });
        }
      });

      for (var i = 0; i < 15; i++) {
        await Future.delayed(const Duration(seconds: 1));
        if (_server != process) break;
        await _checkStatus();
        if (serverRunning) break;
      }
    } catch (e) {
      if (mounted) setState(() { serverError = '启动失败: $e'; });
    }
    if (mounted) setState(() { serverStarting = false; });
  }

  Future<void> _stopServer() async {
    final process = _server;
    if (process == null) {
      _showToast('该服务由其他进程启动，请在原处停止');
      return;
    }
    _isStoppingServer = true;
    // 只停止本次启动的子进程，避免误杀其他使用相近端口的应用。
    if (process.kill()) {
      await process.exitCode;
      if (mounted) setState(() { serverRunning = false; serverStatus = '服务已停止'; serverError = ''; });
    } else {
      _isStoppingServer = false;
      await _checkStatus();
    }
  }

  Future<void> _installDeps() async {
    final nodePath = _findNode();
    if (nodePath.isEmpty) { _showToast('✗ 未找到 Node.js'); return; }
    final npmPath = _findNpm(nodePath);
    if (npmPath.isEmpty) { _showToast('✗ 未找到 npm'); return; }
    _showToast('正在安装依赖...');
    try {
      final result = await Process.run(npmPath, ['install'], workingDirectory: serverDir);
      if (result.exitCode == 0) { _showToast('✓ 服务依赖安装完成'); _refreshEnv(); }
      else { _showToast('✗ 安装失败 (exit=${result.exitCode})'); }
    } catch (e) { _showToast('✗ 安装失败: $e'); }
  }

  Future<void> _requestInstallExtension() async {
    if (_installing || _appDir.isEmpty) return;
    _refreshEnv();
    if (shouldWarnDowngrade(extVersion, bundledVersion)) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('确认覆盖为内置旧版本？'),
          content: Text('当前已安装插件为 v$extVersion，高于本应用内置版本 v$bundledVersion。\n继续安装将降级覆盖；如需最新版请使用「检测更新」。'),
          actions: [
            TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: Colors.redAccent),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('仍要覆盖'),
            ),
          ],
        ),
      );
      if (confirmed != true) return;
    }
    await _installExtension();
  }

  Future<void> _installExtension() async {
    if (_installing || _appDir.isEmpty) return;
    setState(() { _installing = true; });
    try {
      await installExtension(Directory(p.join(_assets, 'chrome-extension')), Directory(extDest));
      await _writeSession();
      _refreshEnv();
      _showToast('✓ 插件已安装 (v$extVersion)，请在 Chrome 点击刷新');
    } catch (e) { _showToast('✗ 安装失败: $e'); }
    finally { if (mounted) setState(() { _installing = false; }); }
  }

  void _openExtDir() {
    final dir = Directory(extDest).existsSync() ? extDest : _appDir;
    Process.start('explorer', [dir], mode: ProcessStartMode.detached);
  }

  void _openReleasesPage() {
    Process.start('cmd', ['/c', 'start', '', _releasesPageUrl], mode: ProcessStartMode.detached);
  }

  Future<void> _showReloadGuideDialog(String version) async {
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('插件已更新至 v$version'),
        content: const Text(
          '磁盘上的插件文件已更新完成。Chrome 不会自动重载本地扩展，请按以下步骤生效：\n\n'
          '1. 在 Chrome 打开 chrome://extensions\n'
          '2. 找到「视频发布助手」，点击卡片右下角的刷新按钮 ↻',
        ),
        actions: [
          TextButton(
            onPressed: () async {
              await Clipboard.setData(const ClipboardData(text: 'chrome://extensions'));
              if (ctx.mounted) Navigator.of(ctx).pop();
              _showToast('已复制 chrome://extensions，请在 Chrome 打开并点刷新');
            },
            child: const Text('复制 chrome://extensions'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('我知道了'),
          ),
        ],
      ),
    );
  }

  // ========== 更新（ETag 缓存 + 下载进度 + 离线 ZIP 导入） ==========
  Future<void> _autoCheckUpdate({bool manual = false}) async {
    _refreshEnv();
    try {
      final headers = <String, String>{
        'User-Agent': 'VideoPublisher-Win',
        'Accept': 'application/vnd.github+json',
        if (_cachedETag != null) 'If-None-Match': _cachedETag!,
      };
      final r = await http.get(Uri.parse(_releasesApiUrl), headers: headers).timeout(const Duration(seconds: 15));

      Map<String, dynamic> j;
      if (r.statusCode == 304 && _cachedReleaseJson != null) {
        j = _cachedReleaseJson!;
      } else if (r.statusCode == 200) {
        j = jsonDecode(utf8.decode(r.bodyBytes)) as Map<String, dynamic>;
        _cachedETag = r.headers['etag'];
        _cachedReleaseJson = j;
      } else if (r.statusCode == 403 || r.statusCode == 429) {
        final remaining = r.headers['x-ratelimit-remaining'];
        if (remaining == '0' || r.statusCode == 429) {
          throw Exception('GitHub 接口限流，请稍后重试或点击「导入本地 ZIP」');
        }
        throw Exception('GitHub 访问受限 (HTTP ${r.statusCode})');
      } else {
        throw Exception('GitHub HTTP ${r.statusCode}');
      }

      final latest = ((j['tag_name'] as String?) ?? '').replaceFirst(RegExp(r'^v'), '');
      final hasUpdate = compareVersions(latest, extVersion) > 0;
      if (!mounted) return;
      if (hasUpdate) {
        final url = extensionUrl(j['assets'] as List? ?? [], latest);
        if (url == null || Uri.tryParse(url)?.scheme != 'https') throw Exception('新版本缺少对应的插件 ZIP');
        setState(() {
          updateInfo = {'installed': extVersion, 'latest': latest, 'changelog': j['body'] ?? '', 'zipUrl': url};
        });
      } else if (manual) {
        _showToast('已是最新版本 (v$extVersion)');
      }
    } catch (e) {
      if (manual && mounted) _showToast('检测更新失败: $e');
    }
  }

  Future<void> _checkUpdate() async {
    setState(() { checkingUpdate = true; });
    await _autoCheckUpdate(manual: true);
    if (mounted) setState(() { checkingUpdate = false; });
  }

  Future<String> _extractAndInstallZip(String zipPath, {String? expectedVersion}) async {
    final temp = await Directory.systemTemp.createTemp('vpe-extract-');
    try {
      final extracted = p.join(temp.path, 'extracted');
      final result = await Process.run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        r'Expand-Archive -LiteralPath $env:VPE_ZIP -DestinationPath $env:VPE_DEST -ErrorAction Stop'
      ], environment: {'VPE_ZIP': zipPath, 'VPE_DEST': extracted});
      if (result.exitCode != 0) throw Exception('解压失败，请确认压缩包完整');
      final source = _findManifestDir(extracted);
      if (source == null) throw Exception('ZIP 中未找到有效的 manifest.json 插件文件');
      final installed = await installExtension(Directory(source), Directory(extDest), version: expectedVersion);
      await _writeSession();
      _refreshEnv();
      return installed;
    } finally {
      try { await temp.delete(recursive: true); } on FileSystemException { /* 忽略临时目录清理失败 */ }
    }
  }

  Future<void> _doUpdate() async {
    final info = updateInfo;
    if (info == null || _installing) return;
    setState(() { _installing = true; info['updating'] = true; downloadProgress = 0; });
    Directory? temp;
    final client = http.Client();
    try {
      temp = await Directory.systemTemp.createTemp('vpe-update-');
      final zip = p.join(temp.path, 'extension.zip');
      final request = http.Request('GET', Uri.parse(info['zipUrl']));
      request.headers['User-Agent'] = 'VideoPublisher-Win';
      final response = await client.send(request).timeout(const Duration(seconds: 120));
      if (response.statusCode != 200) throw Exception('下载失败 (HTTP ${response.statusCode})');

      final total = response.contentLength ?? 0;
      var received = 0;
      var lastPct = -1;
      final sink = File(zip).openWrite();
      try {
        await for (final chunk in response.stream) {
          sink.add(chunk);
          received += chunk.length;
          if (total > 0) {
            final pct = ((received * 100) / total).floor();
            if (pct != lastPct && mounted) {
              lastPct = pct;
              setState(() { downloadProgress = (received / total).clamp(0.0, 1.0); });
            }
          }
        }
      } finally {
        await sink.flush();
        await sink.close();
      }
      if (mounted) setState(() { downloadProgress = 1.0; });

      final installed = await _extractAndInstallZip(zip, expectedVersion: info['latest']);
      if (mounted) setState(() { updateInfo = null; });
      await _showReloadGuideDialog(installed);
    } catch (e) {
      _showToast('✗ 更新失败: $e');
    } finally {
      client.close();
      if (mounted) setState(() { _installing = false; info['updating'] = false; });
      try { await temp?.delete(recursive: true); } on FileSystemException { /* 忽略临时目录清理失败 */ }
    }
  }

  Future<void> _importLocalZip() async {
    if (_installing || _appDir.isEmpty) return;
    try {
      final pick = await Process.run(
        'powershell.exe',
        [
          '-NoProfile',
          '-WindowStyle',
          'Hidden',
          '-STA',
          '-Command',
          r'''
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '选择插件压缩包 (chrome-extension-vX.Y.Z.zip)'
$dlg.Filter = 'ZIP 压缩包 (*.zip)|*.zip'
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.FileName
}
$owner.Dispose()
'''
        ],
        stdoutEncoding: utf8,
        stderrEncoding: utf8,
      );
      final zipPath = pick.stdout.toString().trim();
      if (zipPath.isEmpty) return;
      if (!File(zipPath).existsSync()) {
        _showToast('✗ 无法读取选中的压缩包路径');
        return;
      }
      setState(() { _installing = true; });
      final installed = await _extractAndInstallZip(zipPath);
      if (mounted) setState(() { updateInfo = null; });
      await _showReloadGuideDialog(installed);
    } catch (e) {
      _showToast('✗ 导入失败: $e');
    } finally {
      if (mounted) setState(() { _installing = false; });
    }
  }

  String? _findManifestDir(String rootPath) {
    if (File(p.join(rootPath, 'manifest.json')).existsSync()) return rootPath;
    try {
      for (final entity in Directory(rootPath).listSync()) {
        if (entity is Directory) {
          if (File(p.join(entity.path, 'manifest.json')).existsSync()) return entity.path;
          final nested = p.join(entity.path, 'chrome-extension');
          if (File(p.join(nested, 'manifest.json')).existsSync()) return nested;
        }
      }
    } catch (_) {}
    return null;
  }

  void _showToast(String msg) {
    if (!mounted) return;
    setState(() { toast = msg; });
    Future.delayed(const Duration(seconds: 3), () { if (mounted && toast == msg) setState(() { toast = ''; }); });
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Stack(
        children: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: ListView(
              children: [
                Row(children: [
                  const Icon(Icons.play_circle_fill, color: Colors.blue, size: 26),
                  const SizedBox(width: 8),
                  const Text('视频发布助手', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600)),
                  const Spacer(),
                  Text('v${extVersion.isEmpty ? "未知" : extVersion}', style: const TextStyle(fontSize: 11, color: Colors.grey)),
                ]),
                const SizedBox(height: 14),

                _card(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    Icon(Icons.circle, size: 10, color: serverRunning ? Colors.green : serverStarting ? Colors.orange : Colors.red),
                    const SizedBox(width: 8),
                    Text(serverStatus, style: const TextStyle(fontSize: 13)),
                    const Spacer(),
                    TextButton(onPressed: _openLogFile, child: const Text('日志', style: TextStyle(fontSize: 12))),
                    TextButton(onPressed: _checkStatus, child: const Text('刷新', style: TextStyle(fontSize: 12))),
                  ]),
                  if (serverError.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4), child: Text(serverError, style: const TextStyle(fontSize: 11, color: Colors.red))),
                  const SizedBox(height: 8),
                  if (serverStarting)
                    const Row(children: [SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)), SizedBox(width: 8), Text('启动中...', style: TextStyle(fontSize: 13, color: Colors.grey))])
                  else
                    SizedBox(width: double.infinity, child: FilledButton.icon(
                      onPressed: serverRunning ? _stopServer : _startServer,
                      icon: Icon(serverRunning ? Icons.stop : Icons.play_arrow, size: 16),
                      label: Text(serverRunning ? '停止服务' : '启动服务'),
                    )),
                ])),

                _card(child: Row(children: [
                  Icon(Icons.check_circle_outline, size: 14, color: envInstalled ? Colors.green : Colors.red),
                  const SizedBox(width: 6),
                  Text(envInstalled ? (_hasRuntime ? '已内置 Node.js 和服务依赖' : '服务依赖已安装') : '服务依赖未安装', style: const TextStyle(fontSize: 13)),
                  const Spacer(),
                  if (!_hasRuntime) OutlinedButton(onPressed: _installDeps, child: Text(envInstalled ? '重新安装' : '安装环境')),
                ])),

                _card(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    Icon(Icons.check_circle_outline, size: 14, color: extInstalled ? Colors.green : Colors.red),
                    const SizedBox(width: 6),
                    Text(extInstalled ? '插件已安装 (v$extVersion)' : '插件未安装', style: const TextStyle(fontSize: 13)),
                    const Spacer(),
                    OutlinedButton(onPressed: _openExtDir, child: const Text('打开目录')),
                  ]),
                  const SizedBox(height: 8),
                  SizedBox(width: double.infinity, child: FilledButton(
                    onPressed: _installing ? null : _requestInstallExtension,
                    child: Text(extInstalled ? '重新安装插件' : '安装插件'),
                  )),
                  const SizedBox(height: 8),
                  Container(width: double.infinity, padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(color: Colors.white10, borderRadius: BorderRadius.circular(6)),
                    child: const Text('Chrome 安装教程:\n1. chrome://extensions\n2. 开发者模式\n3. 加载已解压的扩展程序\n4. 选择插件目录',
                        style: TextStyle(fontSize: 11, color: Colors.grey, height: 1.5))),
                ])),

                _card(child: _buildUpdateSection()),

                _card(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    const Text('AI 助手一键接入', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                    const Spacer(),
                    TextButton(onPressed: _copyGenericMCP, child: const Text('复制通用配置', style: TextStyle(fontSize: 11))),
                  ]),
                  const Text('接入后重启对应 AI 软件即可对话发视频（支持自动开浏览器与扫码登录）。',
                      style: TextStyle(fontSize: 11, color: Colors.grey)),
                  const SizedBox(height: 8),
                  for (final tool in AIToolKind.values)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Row(children: [
                        Icon(Icons.circle, size: 8, color: (_aiConnected[tool] ?? false) ? Colors.green : Colors.grey),
                        const SizedBox(width: 8),
                        Text(tool.displayName, style: const TextStyle(fontSize: 12)),
                        const Spacer(),
                        if (_aiConnected[tool] ?? false) ...[
                          OutlinedButton(onPressed: () => _connectAITool(tool), child: const Text('同步', style: TextStyle(fontSize: 11))),
                          const SizedBox(width: 6),
                          TextButton(onPressed: () => _disconnectAITool(tool), child: const Text('断开', style: TextStyle(fontSize: 11, color: Colors.grey))),
                        ] else
                          FilledButton(onPressed: () => _connectAITool(tool), child: const Text('一键接入', style: TextStyle(fontSize: 11))),
                      ]),
                    ),
                ])),

                _card(child: Row(children: [
                  const Icon(Icons.settings, size: 14, color: Colors.grey),
                  const SizedBox(width: 6),
                  const Text('开机自启动（静默托盘）', style: TextStyle(fontSize: 13)),
                  const Spacer(),
                  Switch(value: autoStart, onChanged: (v) { autoStart = v; _toggleAutoStart(); }),
                ])),

                _card(child: Row(children: [
                  const Icon(Icons.lan_outlined, size: 14, color: Colors.grey),
                  const SizedBox(width: 6),
                  Text(_canEditPort ? '本地服务端口' : '端口（停服后可改）', style: const TextStyle(fontSize: 13)),
                  const Spacer(),
                  SizedBox(
                    width: 76,
                    height: 32,
                    child: TextField(
                      controller: _portController,
                      enabled: _canEditPort,
                      keyboardType: TextInputType.number,
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 12),
                      decoration: const InputDecoration(
                        isDense: true,
                        contentPadding: EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                        border: OutlineInputBorder(),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(onPressed: _canEditPort ? _applyPort : null, child: const Text('应用')),
                ])),
              ],
            ),
          ),
          if (toast.isNotEmpty) Positioned(bottom: 16, left: 16, right: 16,
            child: Material(color: Colors.black87, borderRadius: BorderRadius.circular(8),
              child: Padding(padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8), child: Text(toast, style: const TextStyle(fontSize: 12))))),
        ],
      ),
    );
  }

  Widget _buildUpdateSection() {
    if (updateInfo != null && (updateInfo!['latest'] ?? '').isNotEmpty) {
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('发现新版本: v${updateInfo!['installed']} → v${updateInfo!['latest']}', style: const TextStyle(fontSize: 13, color: Colors.green)),
        const SizedBox(height: 4),
        Container(width: double.infinity, constraints: const BoxConstraints(maxHeight: 80), padding: const EdgeInsets.all(8),
          decoration: BoxDecoration(color: Colors.white10, borderRadius: BorderRadius.circular(4)),
          child: SingleChildScrollView(child: Text(updateInfo!['changelog'] ?? '', style: const TextStyle(fontSize: 11, color: Colors.grey)))),
        const SizedBox(height: 8),
        if (updateInfo!['updating'] == true)
          Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            LinearProgressIndicator(value: downloadProgress > 0 ? downloadProgress : null),
            const SizedBox(height: 4),
            Text('正在下载并校验插件... ${(downloadProgress * 100).round()}%', style: const TextStyle(fontSize: 11, color: Colors.grey)),
          ])
        else Row(children: [
          FilledButton(onPressed: _doUpdate, child: const Text('更新插件')),
          const SizedBox(width: 8),
          OutlinedButton(onPressed: () => setState(() => updateInfo = null), child: const Text('关闭')),
        ]),
      ]);
    }
    return Row(children: [
      if (checkingUpdate) const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
      if (checkingUpdate) const SizedBox(width: 8),
      if (!checkingUpdate) OutlinedButton(onPressed: _checkUpdate, child: const Text('检测更新')),
      const SizedBox(width: 8),
      OutlinedButton(onPressed: _installing ? null : _importLocalZip, child: const Text('导入本地 ZIP')),
      const Spacer(),
      TextButton(onPressed: _openReleasesPage, child: const Text('发布页', style: TextStyle(fontSize: 12))),
    ]);
  }

  Widget _card({required Widget child}) {
    return Card(margin: const EdgeInsets.only(bottom: 12), child: Padding(padding: const EdgeInsets.all(14), child: child));
  }
}
