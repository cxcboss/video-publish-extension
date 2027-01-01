import Foundation
import AppKit
import Network

/// 每次服务启动独立的日志与冲突检测会话，避免快速重启时跨代误关新进程句柄
private final class LaunchLogSession: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.cxcboss.video-publisher.launch-log")
    private var handle: FileHandle?
    private var portConflict = false

    init(handle: FileHandle?) {
        self.handle = handle
    }

    func append(_ data: Data) {
        guard !data.isEmpty else { return }
        let hitConflict = String(decoding: data, as: UTF8.self).contains("EADDRINUSE")
        queue.async {
            if hitConflict { self.portConflict = true }
            try? self.handle?.write(contentsOf: data)
        }
    }

    /// 进程退出时同步排空尾字节并关闭局部文件句柄，返回是否检测到端口占用
    func finishAndClose(remainingData: Data) -> Bool {
        return queue.sync {
            if !remainingData.isEmpty {
                if String(decoding: remainingData, as: UTF8.self).contains("EADDRINUSE") {
                    self.portConflict = true
                }
                try? self.handle?.write(contentsOf: remainingData)
            }
            try? self.handle?.close()
            self.handle = nil
            return self.portConflict
        }
    }
}

enum PortUpdateResult {
    case success(Int)
    case failure(String)
}

class ServerManager: ObservableObject {
    @Published var isRunning = false
    @Published var statusText = "检测中..."
    @Published var serverError = ""
    @Published var port: Int
    @Published var hasManagedProcess = false

    private static let portDefaultsKey = "serverPort"
    private var process: Process?
    private var isStopping = false

    private var projectRoot: String {
        URL(fileURLWithPath: Bundle.main.bundlePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .path
    }

    private let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("AI视频发布助手")
    private var bundledNode: URL? {
        guard let url = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("node"),
              FileManager.default.isExecutableFile(atPath: url.path) else { return nil }
        return url
    }
    var hasBundledRuntime: Bool { bundledNode != nil }
    private var sourceRoot: String {
        if hasBundledRuntime, let resources = Bundle.main.resourcePath { return resources }
        return projectRoot
    }
    var serverDir: String { (sourceRoot as NSString).appendingPathComponent("local-server") }
    var extSource: String { (sourceRoot as NSString).appendingPathComponent("chrome-extension") }
    var extensionDest: String { support.appendingPathComponent("chrome-extension").path }
    var dataDirURL: URL { support.appendingPathComponent("local-server") }
    var agentTokenFileURL: URL { dataDirURL.appendingPathComponent("agent_token.json") }
    var logDirURL: URL { support.appendingPathComponent("logs") }
    var logFileURL: URL { logDirURL.appendingPathComponent("server.log") }
    var canEditPort: Bool { !isRunning && !hasManagedProcess }

    func resolveNodePath() -> String? {
        if let bundled = bundledNode { return bundled.path }
        let nodePaths = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        return nodePaths.first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    /// 构造供 AI 工具（Claude/Codex/OpenCode）使用的标准 MCP 连接参数
    func buildMCPSpec() throws -> MCPConnectionSpec {
        guard let nodePath = resolveNodePath() else {
            throw AIConfigError.missingRuntime("未找到 Node.js 运行环境")
        }
        let mcpScript = (serverDir as NSString).appendingPathComponent("mcp-server.js")
        guard FileManager.default.fileExists(atPath: mcpScript) else {
            throw AIConfigError.missingRuntime("未找到桥接脚本 mcp-server.js")
        }
        try FileManager.default.createDirectory(at: dataDirURL, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: logDirURL, withIntermediateDirectories: true)
        try AIConfigManager.ensureAgentTokenFile(at: agentTokenFileURL)
        return MCPConnectionSpec(
            nodePath: nodePath,
            mcpScriptPath: mcpScript,
            env: [
                "PORT": String(port),
                "VPE_AGENT_TOKEN_FILE": agentTokenFileURL.path,
                "VPE_HISTORY_FILE": dataDirURL.appendingPathComponent("publish_history.json").path,
                "VPE_RETRY_FILE": dataDirURL.appendingPathComponent("retry_queue.json").path,
                "VPE_EXTENSION_DIR": extensionDest,
                "VPE_LOG_DIR": logDirURL.path
            ]
        )
    }

    init() {
        let saved = UserDefaults.standard.integer(forKey: Self.portDefaultsKey)
        self.port = (1024...65535).contains(saved) ? saved : 3000
    }

    /// 更新并持久化本地服务端口（仅在服务已停止时允许修改，防止受管子进程与 UI 端口脱节）
    func updatePort(_ newPort: Int) -> PortUpdateResult {
        guard canEditPort else {
            return .failure("请先停止服务后再修改端口")
        }
        guard (1024...65535).contains(newPort) else {
            return .failure("端口范围须为 1024~65535")
        }
        port = newPort
        UserDefaults.standard.set(newPort, forKey: Self.portDefaultsKey)
        checkStatus()
        return .success(newPort)
    }

    // MARK: - 自动释放插件

    func autoExtractExtension() {
        if getInstalledVersion() != nil { return }
        do {
            try installExtension()
        } catch {
            serverError = "自动释放插件失败: \(error.localizedDescription)"
        }
    }

    // MARK: - 端口检测（用 HTTP health 接口）

    func checkStatus() {
        let currentPort = port
        guard let url = URL(string: "http://127.0.0.1:\(currentPort)/health") else { return }
        let task = URLSession.shared.dataTask(with: url) { [weak self] _, response, _ in
            DispatchQueue.main.async {
                guard let self = self, self.port == currentPort else { return }
                if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                    self.isRunning = true
                    self.statusText = "服务运行中 (端口 \(currentPort))"
                    self.serverError = ""
                } else {
                    self.isRunning = false
                    self.statusText = "服务未运行"
                }
            }
        }
        task.resume()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self = self, task.state == .running else { return }
            task.cancel()
            if !self.isRunning {
                self.statusText = "服务未运行"
            }
        }
    }

    // MARK: - 启动服务

    private func openLogHandleForLaunch() -> FileHandle? {
        let fm = FileManager.default
        try? fm.createDirectory(at: logDirURL, withIntermediateDirectories: true)
        UpdateService.rotateLogFile(at: logFileURL)
        if !fm.fileExists(atPath: logFileURL.path) {
            fm.createFile(atPath: logFileURL.path, contents: nil)
        }
        guard let handle = try? FileHandle(forWritingTo: logFileURL) else { return nil }
        _ = try? handle.seekToEnd()
        let stamp = ISO8601DateFormatter().string(from: Date())
        let header = "\n=== 启动本地服务 (\(stamp), PORT=\(port)) ===\n"
        if let data = header.data(using: .utf8) {
            try? handle.write(contentsOf: data)
        }
        return handle
    }

    func startServer() {
        if isRunning || process?.isRunning == true { return }

        let nodePaths = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        var nodeURL: URL?
        for p in nodePaths {
            if FileManager.default.isExecutableFile(atPath: p) {
                nodeURL = URL(fileURLWithPath: p); break
            }
        }
        guard let nodeBin = bundledNode ?? nodeURL else {
            serverError = "未找到 Node.js，请先安装"; return
        }
        let serverJS = (serverDir as NSString).appendingPathComponent("server.js")
        guard FileManager.default.fileExists(atPath: serverJS) else {
            serverError = "server.js 不存在"; return
        }

        let currentPort = port
        let task = Process()
        task.executableURL = nodeBin
        task.arguments = ["server.js"]
        task.currentDirectoryURL = URL(fileURLWithPath: serverDir)

        var env = ProcessInfo.processInfo.environment
        env["PORT"] = String(currentPort)
        env["VPE_EXTENSION_DIR"] = extensionDest
        env["VPE_LOG_DIR"] = logDirURL.path
        env["VPE_AGENT_TOKEN_FILE"] = agentTokenFileURL.path
        do { try FileManager.default.createDirectory(at: dataDirURL, withIntermediateDirectories: true) }
        catch { serverError = error.localizedDescription; return }
        _ = try? AIConfigManager.ensureAgentTokenFile(at: agentTokenFileURL)
        // 无论打包态还是开发态，历史与重发队列均统一存于用户目录，与 MCP 桥接完全一致
        env["VPE_HISTORY_FILE"] = dataDirURL.appendingPathComponent("publish_history.json").path
        env["VPE_RETRY_FILE"] = dataDirURL.appendingPathComponent("retry_queue.json").path
        task.environment = env

        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = pipe
        isStopping = false

        let logSession = LaunchLogSession(handle: openLogHandleForLaunch())
        let readHandle = pipe.fileHandleForReading

        readHandle.readabilityHandler = { reader in
            let chunk = reader.availableData
            if chunk.isEmpty {
                reader.readabilityHandler = nil
                return
            }
            logSession.append(chunk)
        }

        task.terminationHandler = { [weak self] finished in
            readHandle.readabilityHandler = nil
            // 排空管道残留的 stderr/stdout，避免快速 EADDRINUSE 退出时丢失最后一行
            let remaining = (try? readHandle.readToEnd()) ?? Data()
            try? readHandle.close()
            let portConflict = logSession.finishAndClose(remainingData: remaining)

            DispatchQueue.main.async {
                guard let self = self else { return }
                if self.process === finished {
                    let wasStopping = self.isStopping
                    self.process = nil
                    self.hasManagedProcess = false
                    self.isRunning = false
                    self.statusText = "服务未运行"
                    if !wasStopping && finished.terminationStatus != 0 {
                        if portConflict {
                            self.serverError = "端口 \(currentPort) 已被其他程序占用，请更换端口或点击「日志」排查"
                        } else {
                            self.serverError = "服务异常退出 (code=\(finished.terminationStatus))，请点击「日志」查看详情"
                        }
                    }
                }
            }
        }

        do {
            try task.run()
            // 在父进程侧关闭写端，保证子进程退出后读端立刻收到 EOF
            try? pipe.fileHandleForWriting.close()
            process = task
            hasManagedProcess = true
            serverError = ""
        } catch {
            readHandle.readabilityHandler = nil
            try? readHandle.close()
            try? pipe.fileHandleForWriting.close()
            _ = logSession.finishAndClose(remainingData: Data())
            serverError = "启动失败: \(error.localizedDescription)"
            return
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.checkStatus() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.checkStatus() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in self?.checkStatus() }
    }

    func stopServer() {
        guard let process = process, process.isRunning else {
            serverError = "该服务由其他进程启动，请在原处停止"
            return
        }
        isStopping = true
        process.terminate()
        self.process = nil
        self.hasManagedProcess = false
        isRunning = false
        statusText = "服务未运行"
        serverError = ""
    }

    // MARK: - 日志查看

    func openLogFile() {
        let fm = FileManager.default
        if fm.fileExists(atPath: logFileURL.path) {
            NSWorkspace.shared.open(logFileURL)
        } else {
            try? fm.createDirectory(at: logDirURL, withIntermediateDirectories: true)
            NSWorkspace.shared.open(logDirURL)
        }
    }

    // MARK: - 安装依赖

    func installDeps() async throws {
        let npmPath = ["/opt/homebrew/bin/npm", "/usr/local/bin/npm", "/usr/bin/npm"]
            .first { FileManager.default.isExecutableFile(atPath: $0) } ?? "/usr/bin/env"

        let task = Process()
        task.executableURL = URL(fileURLWithPath: npmPath)
        task.arguments = npmPath.hasSuffix("npm") ? ["install"] : ["npm", "install"]
        task.currentDirectoryURL = URL(fileURLWithPath: serverDir)
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = pipe
        try task.run()
        task.waitUntilExit()
        guard task.terminationStatus == 0 else {
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            throw NSError(domain: "install", code: Int(task.terminationStatus),
                          userInfo: [NSLocalizedDescriptionKey: String(data: data, encoding: .utf8) ?? "安装失败"])
        }
    }

    // MARK: - 安装插件

    func installExtension() throws {
        try UpdateService.install(from: URL(fileURLWithPath: extSource), destDir: extensionDest)
    }

    // MARK: - 打开目录

    func openExtDir() {
        let url = URL(fileURLWithPath: extensionDest)
        if FileManager.default.fileExists(atPath: extensionDest) {
            NSWorkspace.shared.open(url)
        } else {
            // 目录不存在时打开 Application Support
            let parent = url.deletingLastPathComponent()
            NSWorkspace.shared.open(parent)
        }
    }

    // MARK: - 版本号

    private func readManifestVersion(in dir: String) -> String? {
        let manifest = (dir as NSString).appendingPathComponent("manifest.json")
        guard let data = FileManager.default.contents(atPath: manifest),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = json["version"] as? String else { return nil }
        return version
    }

    func getInstalledVersion() -> String? {
        return readManifestVersion(in: extensionDest)
    }

    func getBundledVersion() -> String? {
        return readManifestVersion(in: extSource)
    }
}
