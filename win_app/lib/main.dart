import 'dart:io';
import 'dart:convert';
import 'dart:math' show Random;
import 'package:flutter/material.dart';
import 'extension_install.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:path/path.dart' as p;
import 'package:system_tray/system_tray.dart';
import 'package:window_manager/window_manager.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await windowManager.ensureInitialized();
  runApp(const VideoPublisherApp());
}

class VideoPublisherApp extends StatelessWidget {
  const VideoPublisherApp({super.key});
  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '视频发布助手',
      debugShowCheckedModeBanner: false,
      theme: ThemeData.dark(useMaterial3: true).copyWith(
        scaffoldBackgroundColor: const Color(0xFF1E1E1E),
        cardTheme: const CardThemeData(color: Color(0xFF2D2D2D), elevation: 0),
      ),
      home: const HomePage(),
    );
  }
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});
  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> with WindowListener {
  bool serverRunning = false;
  bool serverStarting = false;
  String serverStatus = '检测中...';
  String serverError = '';
  bool envInstalled = false;
  bool extInstalled = false;
  String extVersion = '';
  String toast = '';
  bool checkingUpdate = false;
  Map<String, dynamic>? updateInfo;
  bool autoStart = true;

  String _appDir = '';
  String get extDest => p.join(_appDir, 'chrome-extension');
  final _exeDir = p.dirname(Platform.resolvedExecutable);
  String get _assets => p.join(_exeDir, 'data', 'flutter_assets', 'assets');
  String get _bundledNode => p.join(_exeDir, 'node.exe');
  bool get _hasRuntime => File(_bundledNode).existsSync();
  String get _dataDir => p.join(_appDir, 'local-server');
  String get serverDir => _hasRuntime ? p.join(_assets, 'local-server') : _dataDir;
  Process? _server;
  bool _installing = false;

  SystemTray? _tray;
  bool _minimizedToTray = false;

  @override
  void initState() {
    super.initState();
    windowManager.addListener(this);
    _initApp();
  }

  @override
  void dispose() {
    windowManager.removeListener(this);
    super.dispose();
  }

  @override
  void onWindowClose() async {
    if (serverRunning) {
      await windowManager.hide();
      _minimizedToTray = true;
    } else {
      await _doQuit();
    }
  }

  Future<void> _initApp() async {
    await windowManager.setTitle('视频发布助手');
    final appSupport = await getApplicationSupportDirectory();
    _appDir = p.join(appSupport.path, 'AI视频发布助手');
    try {
      await _ensureBundled();
    } catch (e) {
      _showToast('初始化失败: $e');
    }
    await _initTray();
    _refreshEnv();
    _checkStatus();
    _autoCheckUpdate();
    _loadAutoStart();

    final silentFile = File(p.join(_appDir, '_silent_start'));
    if (await silentFile.exists()) {
      await silentFile.delete();
      if (_tray != null) {
        await windowManager.hide();
        _minimizedToTray = true;
      }
      if (!serverRunning) _startServer();
    }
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
        _minimizedToTray = false;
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
        _minimizedToTray = false;
      }
    });
  }

  Future<void> _doQuit() async {
    if (_server != null) await _stopServer();
    await _tray?.destroy();
    exit(0);
  }

  // ========== 开机启动 ==========
  static const _regKey = r'Software\Microsoft\Windows\CurrentVersion\Run';
  static const _regName = 'VideoPublisher';

  void _loadAutoStart() {
    try {
      final result = Process.runSync('reg', ['query', _regKey, '/v', _regName]);
      autoStart = result.exitCode == 0;
    } catch (_) { autoStart = true; }
    setState(() {});
  }

  void _toggleAutoStart() async {
    final exePath = Platform.resolvedExecutable;
    final silentFile = p.join(_appDir, '_silent_start');
    if (autoStart) {
      await File(silentFile).writeAsString('silent');
      await Process.run('reg', ['add', _regKey, '/v', _regName, '/t', 'REG_SZ', '/d', '"$exePath"', '/f']);
    } else {
      if (File(silentFile).existsSync()) await File(silentFile).delete();
      await Process.run('reg', ['delete', _regKey, '/v', _regName, '/f']);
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
      for (final name in ['server.js', 'package.json', 'desktop.js', 'history.html', 'history.css', 'history.js', 'insights.js']) {
        final dest = File(p.join(serverDir, name));
        if (!await dest.exists()) await File(p.join(_assets, 'local-server', name)).copy(dest.path);
      }
    }
  }

  void _refreshEnv() {
    envInstalled = Directory(p.join(serverDir, 'node_modules')).existsSync();
    extInstalled = File(p.join(extDest, 'manifest.json')).existsSync();
    extVersion = '';
    if (extInstalled) {
      try {
        final j = jsonDecode(File(p.join(extDest, 'manifest.json')).readAsStringSync());
        extVersion = j['version'] ?? '';
      } catch (_) {}
    }
    if (mounted) setState(() {});
  }

  Future<void> _checkStatus() async {
    try {
      final r = await http.get(Uri.parse('http://127.0.0.1:3000/health')).timeout(const Duration(seconds: 2));
      if (r.statusCode == 200) {
        if (mounted) setState(() { serverRunning = true; serverStatus = '服务运行中 (端口 3000)'; serverError = ''; });
      } else {
        if (mounted) setState(() { serverRunning = false; serverStatus = '服务未运行'; });
      }
    } catch (_) {
      if (mounted) setState(() { serverRunning = false; serverStatus = '服务未运行'; });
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

  Future<void> _startServer() async {
    if (serverRunning || serverStarting || _server != null || _appDir.isEmpty) return;
    final nodePath = _findNode();
    if (nodePath.isEmpty) { if (mounted) setState(() { serverError = '未找到 Node.js'; }); return; }
    if (!File(p.join(serverDir, 'server.js')).existsSync()) {
      if (mounted) setState(() { serverError = 'server.js 不存在'; }); return;
    }
    if (mounted) setState(() { serverStarting = true; serverError = ''; });
    try {
      _desktopSession = null;
      await _writeSession();
      final process = await Process.start(nodePath, ['server.js'], workingDirectory: serverDir,
          environment: _hasRuntime ? {
            'PORT': '3000',
            if (_desktopSession != null) 'VPE_WINDOWS_SESSION': _desktopSession!,
            'VPE_HISTORY_FILE': p.join(_dataDir, 'publish_history.json'),
            'VPE_RETRY_FILE': p.join(_dataDir, 'retry_queue.json'),
          } : null);
      _server = process;
      process.stdout.drain<void>();
      process.stderr.drain<void>();
      process.exitCode.then((code) {
        if (_server != process) return;
        _server = null;
        if (mounted) setState(() {
          serverRunning = false;
          serverStatus = '服务未运行';
          if (code != 0) serverError = '服务异常退出，请检查端口 3000 和运行环境';
        });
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
    // 只停止本次启动的子进程，避免误杀其他使用相近端口的应用。
    if (process.kill()) {
      await process.exitCode;
      if (mounted) setState(() { serverRunning = false; serverStatus = '服务已停止'; serverError = ''; });
    } else {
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

  Future<void> _installExtension() async {
    if (_installing || _appDir.isEmpty) return;
    setState(() { _installing = true; });
    try {
      await installExtension(Directory(p.join(_assets, 'chrome-extension')), Directory(extDest));
      await _writeSession();
      _refreshEnv();
      _showToast('✓ 插件已安装，请在 Chrome 重新加载');
    } catch (e) { _showToast('✗ 安装失败: $e'); }
    finally { if (mounted) setState(() { _installing = false; }); }
  }

  void _openExtDir() {
    final dir = Directory(extDest).existsSync() ? extDest : _appDir;
    Process.run('explorer', [dir]);
  }

  // ========== 更新 ==========
  Future<void> _autoCheckUpdate({bool manual = false}) async {
    _refreshEnv();
    try {
      final r = await http.get(Uri.parse('https://api.github.com/repos/cxcboss/video-publish-extension/releases/latest')).timeout(const Duration(seconds: 10));
      if (r.statusCode != 200) throw Exception('GitHub HTTP ${r.statusCode}');
      final j = jsonDecode(utf8.decode(r.bodyBytes));
      final latest = (j['tag_name'] as String).replaceFirst(RegExp(r'^v'), '');
      final cur = extVersion.split('.').map(int.tryParse).toList();
      final lat = latest.split('.').map(int.tryParse).toList();
      bool hasUpdate = false;
      for (var i = 0; i < 3; i++) {
        final c = i < cur.length ? (cur[i] ?? 0) : 0;
        final l = i < lat.length ? (lat[i] ?? 0) : 0;
        if (l > c) { hasUpdate = true; break; }
        if (l < c) break;
      }
      if (!mounted) return;
      if (hasUpdate) {
        final url = extensionUrl(j['assets'] as List? ?? [], latest);
        if (url == null || Uri.tryParse(url)?.scheme != 'https') throw Exception('新版本缺少对应的插件 ZIP');
        setState(() { updateInfo = {'installed': extVersion, 'latest': latest, 'changelog': j['body'] ?? '', 'zipUrl': url}; });
      } else if (manual) {
        _showToast('已是最新版本');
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

  Future<void> _doUpdate() async {
    final info = updateInfo;
    if (info == null || _installing) return;
    setState(() { _installing = true; info['updating'] = true; });
    Directory? temp;
    try {
      temp = await Directory.systemTemp.createTemp('vpe-update-');
      final zip = p.join(temp.path, 'extension.zip');
      final extracted = p.join(temp.path, 'extracted');
      _showToast('正在下载更新...');
      final r = await http.get(Uri.parse(info['zipUrl'])).timeout(const Duration(seconds: 120));
      if (r.statusCode != 200) throw Exception('下载失败 (HTTP ${r.statusCode})');
      await File(zip).writeAsBytes(r.bodyBytes);
      final result = await Process.run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        r'Expand-Archive -LiteralPath $env:VPE_ZIP -DestinationPath $env:VPE_DEST -ErrorAction Stop'
      ], environment: {'VPE_ZIP': zip, 'VPE_DEST': extracted});
      if (result.exitCode != 0) throw Exception('解压失败');
      final source = _findManifestDir(extracted);
      if (source == null) throw Exception('ZIP 中未找到插件文件');
      await installExtension(Directory(source), Directory(extDest), version: info['latest']);
      await _writeSession();
      _refreshEnv();
      setState(() { updateInfo = null; });
      _showToast('✓ 更新完成 (v$extVersion)，请在 Chrome 重新加载');
    } catch (e) { _showToast('✗ 更新失败: $e'); }
    finally {
      if (mounted) setState(() { _installing = false; info['updating'] = false; });
      try { await temp?.delete(recursive: true); } on FileSystemException { /* 系统临时目录 */ }
    }
  }

  String? _findManifestDir(String rootPath) {
    if (File(p.join(rootPath, 'manifest.json')).existsSync()) return rootPath;
    try {
      for (final entity in Directory(rootPath).listSync()) {
        if (entity is Directory && File(p.join(entity.path, 'manifest.json')).existsSync()) return entity.path;
      }
    } catch (_) {}
    return null;
  }

  void _showToast(String msg) {
    setState(() { toast = msg; });
    Future.delayed(const Duration(seconds: 3), () { if (mounted) setState(() { toast = ''; }); });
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
                    onPressed: _installing ? null : _installExtension,
                    child: Text(extInstalled ? '重新安装插件' : '安装插件'),
                  )),
                  const SizedBox(height: 8),
                  Container(width: double.infinity, padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(color: Colors.white10, borderRadius: BorderRadius.circular(6)),
                    child: const Text('Chrome 安装教程:\n1. chrome://extensions\n2. 开发者模式\n3. 加载已解压的扩展程序\n4. 选择插件目录',
                        style: TextStyle(fontSize: 11, color: Colors.grey, height: 1.5))),
                ])),

                _card(child: _buildUpdateSection()),

                _card(child: Row(children: [
                  const Icon(Icons.settings, size: 14, color: Colors.grey),
                  const SizedBox(width: 6),
                  const Text('开机自启动', style: TextStyle(fontSize: 13)),
                  const Spacer(),
                  Switch(value: autoStart, onChanged: (v) { autoStart = v; _toggleAutoStart(); }),
                ])),

                const SizedBox(height: 8),
                const Center(child: Text('本地服务端口: 3000', style: TextStyle(fontSize: 11, color: Colors.grey))),
              ],
            ),
          ),
          if (toast.isNotEmpty) Positioned(bottom: 16, left: 16, right: 16,
            child: Material(color: Colors.white12, borderRadius: BorderRadius.circular(8),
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
        if (updateInfo!['updating'] == true) const LinearProgressIndicator()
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
    ]);
  }

  Widget _card({required Widget child}) {
    return Card(margin: const EdgeInsets.only(bottom: 12), child: Padding(padding: const EdgeInsets.all(14), child: child));
  }
}
