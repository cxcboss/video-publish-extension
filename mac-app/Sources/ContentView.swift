import SwiftUI
import AppKit
import UniformTypeIdentifiers

struct ContentView: View {
    @StateObject private var server = ServerManager()
    @State private var envInstalled = false
    @State private var extInstalled = false
    @State private var extVersion = ""
    @State private var bundledVersion = ""
    @State private var depsInstalling = false
    @State private var extInstalling = false
    @State private var serverStarting = false
    @State private var depsLog = ""
    @State private var extLog = ""
    @State private var updateInfo: UpdateInfo?
    @State private var updating = false
    @State private var downloadProgress: Double = 0
    @State private var toast: String?
    @State private var checkingUpdate = false
    @State private var portInput = "3000"
    @State private var showDowngradeConfirm = false
    @State private var updatedReloadVersion: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // 标题
            HStack {
                Image(systemName: "play.circle.fill").foregroundColor(.blue).font(.title3)
                Text("视频发布助手").font(.headline)
                Spacer()
                Text("v\(extVersion.isEmpty ? "未知" : extVersion)")
                    .font(.caption).foregroundStyle(.secondary)
            }

            // 服务状态
            Card {
                HStack {
                    Circle()
                        .fill(server.isRunning ? .green : serverStarting ? .yellow : .red)
                        .frame(width: 8, height: 8)
                        .animation(.easeInOut(duration: 0.3), value: server.isRunning)
                    Text(server.statusText).font(.caption)
                    Spacer()
                    Button("日志") { server.openLogFile() }.buttonStyle(.borderless)
                    Button("刷新") { server.checkStatus() }.buttonStyle(.borderless)
                }
                if !server.serverError.isEmpty {
                    Text(server.serverError).font(.caption2).foregroundStyle(.red)
                }
                HStack(spacing: 8) {
                    if serverStarting {
                        ProgressView().controlSize(.small)
                        Text("启动中...").font(.caption).foregroundStyle(.secondary)
                    } else {
                        Button(server.isRunning ? "停止服务" : "启动服务") {
                            if server.isRunning {
                                server.stopServer()
                            } else {
                                serverStarting = true
                                server.startServer()
                                // 轮询直到检测到服务运行或超时
                                Task {
                                    for _ in 0..<15 {
                                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                                        server.checkStatus()
                                        if server.isRunning || !server.serverError.isEmpty {
                                            serverStarting = false
                                            return
                                        }
                                    }
                                    serverStarting = false
                                }
                            }
                        }
                        .buttonStyle(.bordered)
                    }
                }
            }

            // 环境配置
            Card {
                HStack {
                    Text(envInstalled ? (server.hasBundledRuntime ? "✓ 已内置 Node.js 和服务依赖" : "✓ 服务依赖已安装") : "✗ 服务依赖未安装")
                        .font(.caption)
                        .foregroundStyle(envInstalled ? .green : .red)
                    Spacer()
                    if !server.hasBundledRuntime {
                        Button(depsInstalling ? "安装中..." : (envInstalled ? "重新安装" : "安装环境")) {
                            Task { await installDepsAction() }
                        }
                        .disabled(depsInstalling)
                        .buttonStyle(.bordered)
                    }
                }
                if !depsLog.isEmpty {
                    Text(depsLog).font(.caption2).foregroundStyle(depsLog.hasPrefix("✓") ? .green : .red)
                        .transition(.opacity)
                }
            }

            // 浏览器插件
            Card {
                HStack {
                    Text(extInstalled ? "✓ 插件已安装 (v\(extVersion))" : "✗ 插件未安装")
                        .font(.caption)
                        .foregroundStyle(extInstalled ? .green : .red)
                    Spacer()
                    Button(extInstalling ? "安装中..." : (extInstalled ? "重新安装" : "安装插件")) {
                        if UpdateService.shouldWarnDowngrade(installed: extVersion, bundled: bundledVersion) {
                            showDowngradeConfirm = true
                        } else {
                            Task { await installExtAction() }
                        }
                    }
                    .disabled(extInstalling || updating)
                    .buttonStyle(.borderedProminent)
                    Button("打开目录") { server.openExtDir() }.buttonStyle(.bordered)
                }
                if !extLog.isEmpty {
                    Text(extLog).font(.caption2).foregroundStyle(extLog.hasPrefix("✓") ? .green : .red)
                        .transition(.opacity)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text("Chrome 安装教程").font(.caption).bold()
                    Text("1. chrome://extensions → 2. 开发者模式 → 3. 加载已解压的扩展程序 → 4. 选择目录").font(.caption2).foregroundStyle(.secondary)
                }.padding(6).background(.ultraThinMaterial).cornerRadius(6)
            }

            // 插件更新
            Card {
                if let info = updateInfo, info.hasUpdate {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("发现新版本: v\(info.installedVersion) → v\(info.latestVersion)")
                            .font(.caption).foregroundStyle(.green)
                        ScrollView {
                            Text(info.changelog).font(.caption2).foregroundStyle(.secondary)
                        }.frame(height: 80).background(.ultraThinMaterial).cornerRadius(4)
                        if updating {
                            VStack(alignment: .leading, spacing: 4) {
                                ProgressView(value: downloadProgress, total: 1.0).progressViewStyle(.linear)
                                Text("正在下载并校验插件... \(Int(downloadProgress * 100))%")
                                    .font(.caption2).foregroundStyle(.secondary)
                            }
                        } else {
                            HStack {
                                Button("更新插件") { Task { await doUpdateAction() } }
                                    .buttonStyle(.borderedProminent)
                                Button("关闭") { updateInfo = nil }
                                    .buttonStyle(.bordered)
                            }
                        }
                    }
                } else {
                    HStack(spacing: 8) {
                        if checkingUpdate {
                            ProgressView().controlSize(.small)
                            Text("检测中...").font(.caption).foregroundStyle(.secondary)
                        } else {
                            Button("检测更新") {
                                Task { await checkUpdateAction() }
                            }
                            .buttonStyle(.bordered)
                        }
                        Button("导入本地 ZIP") {
                            importLocalZipAction()
                        }
                        .disabled(updating || extInstalling)
                        .buttonStyle(.bordered)
                        Spacer()
                        Button("发布页") {
                            if let url = URL(string: UpdateService.releasesPageUrl) {
                                NSWorkspace.shared.open(url)
                            }
                        }
                        .buttonStyle(.borderless)
                        .font(.caption)
                    }
                }
            }

            Spacer()

            // 本地服务端口配置（仅停服后可修改，防止与运行中进程端口脱节）
            HStack(spacing: 6) {
                Text("本地服务端口:").font(.caption2).foregroundStyle(.secondary)
                TextField("3000", text: $portInput)
                    .textFieldStyle(.roundedBorder)
                    .font(.caption2)
                    .frame(width: 64)
                    .disabled(!server.canEditPort)
                Button("应用") { applyPortAction() }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(!server.canEditPort)
                Spacer()
                Text(server.canEditPort ? "日志: server.log" : "停服后可改端口")
                    .font(.caption2).foregroundStyle(.tertiary)
            }
        }
        .padding(16)
        .frame(minWidth: 400, idealWidth: 430, minHeight: 520, idealHeight: 620)
        .overlay(alignment: .bottom) {
            if let msg = toast {
                Text(msg).font(.caption2).padding(.horizontal, 12).padding(.vertical, 6)
                    .background(.ultraThinMaterial).cornerRadius(8)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .onAppear {
                        Task { try? await Task.sleep(nanoseconds: 3_000_000_000); withAnimation { toast = nil } }
                    }
            }
        }
        .animation(.easeInOut(duration: 0.3), value: toast)
        .alert("确认覆盖为内置旧版本？", isPresented: $showDowngradeConfirm) {
            Button("取消", role: .cancel) {}
            Button("仍要覆盖", role: .destructive) {
                Task { await installExtAction() }
            }
        } message: {
            Text("当前已安装插件为 v\(extVersion)，高于本应用内置版本 v\(bundledVersion)。继续安装会降级覆盖；如需最新版请点击「检测更新」。")
        }
        .alert("插件已更新至 v\(updatedReloadVersion ?? "")", isPresented: Binding(
            get: { updatedReloadVersion != nil },
            set: { if !$0 { updatedReloadVersion = nil } }
        )) {
            Button("复制 chrome://extensions") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString("chrome://extensions", forType: .string)
                showToast("已复制 chrome://extensions，请在 Chrome 地址栏打开并点刷新")
                updatedReloadVersion = nil
            }
            Button("我知道了", role: .cancel) {
                updatedReloadVersion = nil
            }
        } message: {
            Text("磁盘上的插件文件已更新完成。Chrome 不会自动重载本地扩展，请前往 chrome://extensions，找到「视频发布助手」并点击右下角刷新按钮 ↻ 使其生效。")
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
            if server.isRunning { server.stopServer() }
        }
        .onAppear {
            portInput = String(server.port)
            server.autoExtractExtension()
            refreshEnv()
            server.checkStatus()
            Task { await autoCheckUpdate() }
        }
    }

    func showToast(_ msg: String) {
        toast = msg
    }

    func refreshEnv() {
        envInstalled = FileManager.default.fileExists(atPath: server.serverDir + "/node_modules")
        extInstalled = FileManager.default.fileExists(atPath: server.extensionDest + "/manifest.json")
        extVersion = server.getInstalledVersion() ?? ""
        bundledVersion = server.getBundledVersion() ?? ""
    }

    func applyPortAction() {
        guard let parsed = Int(portInput.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            showToast("端口范围须为 1024~65535")
            portInput = String(server.port)
            return
        }
        switch server.updatePort(parsed) {
        case .success(let saved):
            portInput = String(saved)
            showToast("端口已保存为 \(saved)，请同步修改插件侧边栏端口")
        case .failure(let msg):
            portInput = String(server.port)
            showToast(msg)
        }
    }

    func installDepsAction() async {
        depsInstalling = true; depsLog = "正在安装..."
        do { try await server.installDeps(); depsLog = "✓ 安装完成"; refreshEnv() }
        catch { depsLog = "✗ 失败: \(error.localizedDescription)" }
        depsInstalling = false
    }

    func installExtAction() async {
        extInstalling = true; extLog = "正在复制..."
        do {
            try server.installExtension()
            refreshEnv()
            extLog = "✓ 安装完成 (v\(extVersion))，请在 Chrome 点击刷新"
        }
        catch { extLog = "✗ 失败: \(error.localizedDescription)" }
        extInstalling = false
    }

    func autoCheckUpdate() async {
        refreshEnv()
        let info = await UpdateService.checkForUpdate(installedVersion: extVersion)
        if info.hasUpdate { updateInfo = info }
    }

    func checkUpdateAction() async {
        checkingUpdate = true
        refreshEnv()
        let info = await UpdateService.checkForUpdate(installedVersion: extVersion)
        if let error = info.error {
            showToast(error)
        } else if info.hasUpdate {
            updateInfo = info
        } else {
            showToast("已是最新版本 (v\(extVersion))")
        }
        checkingUpdate = false
    }

    func doUpdateAction() async {
        guard let info = updateInfo, !info.zipUrl.isEmpty else { return }
        updating = true
        downloadProgress = 0
        do {
            try await UpdateService.downloadAndInstall(
                zipUrl: info.zipUrl,
                version: info.latestVersion,
                destDir: server.extensionDest,
                onProgress: { progress in
                    Task { @MainActor in
                        downloadProgress = progress
                    }
                }
            )
            refreshEnv()
            updateInfo = nil
            updatedReloadVersion = extVersion
        } catch {
            showToast("更新失败：\(error.localizedDescription)")
        }
        updating = false
    }

    func importLocalZipAction() {
        let panel = NSOpenPanel()
        panel.title = "选择插件压缩包 (chrome-extension-vX.Y.Z.zip)"
        panel.allowedContentTypes = [.zip]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK, let zipURL = panel.url else { return }
        let dest = server.extensionDest
        extInstalling = true
        Task {
            do {
                let installed = try await Task.detached(priority: .userInitiated) {
                    try UpdateService.installFromLocalZip(zipFile: zipURL, destDir: dest)
                }.value
                refreshEnv()
                updateInfo = nil
                updatedReloadVersion = installed
            } catch {
                showToast("导入失败：\(error.localizedDescription)")
            }
            extInstalling = false
        }
    }
}

struct Card<Content: View>: View {
    @ViewBuilder let content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            content
        }
        .padding(12)
        .background(.ultraThinMaterial)
        .cornerRadius(10)
    }
}
