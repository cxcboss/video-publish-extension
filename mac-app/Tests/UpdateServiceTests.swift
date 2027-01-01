import XCTest
@testable import AIVideoPublisher

final class UpdateServiceTests: XCTestCase {
    func testSelectsOnlyMatchingZip() {
        let assets = [
            ["name": "video-publisher.dmg", "browser_download_url": "mac"],
            ["name": "chrome-extension-v1.0.0.zip", "browser_download_url": "old"],
            ["name": "video-publisher.exe", "browser_download_url": "win"],
            ["name": "chrome-extension-v2.0.0.zip", "browser_download_url": "plugin"]
        ]
        XCTAssertEqual(UpdateService.extensionURL(assets: assets, version: "2.0.0"), "plugin")
        XCTAssertNil(UpdateService.extensionURL(assets: assets, version: "3.0.0"))
    }

    func testCompareVersionsAndDowngradeProtection() {
        XCTAssertEqual(UpdateService.compareVersions("2.12.0", "2.11.2"), 1)
        XCTAssertEqual(UpdateService.compareVersions("v2.11.2", "2.11.2"), 0)
        XCTAssertEqual(UpdateService.compareVersions("2.9.9", "2.10.0"), -1)
        XCTAssertTrue(UpdateService.shouldWarnDowngrade(installed: "2.12.0", bundled: "2.11.0"))
        XCTAssertFalse(UpdateService.shouldWarnDowngrade(installed: "2.11.0", bundled: "2.11.0"))
        XCTAssertFalse(UpdateService.shouldWarnDowngrade(installed: "2.10.0", bundled: "2.11.0"))
        XCTAssertFalse(UpdateService.shouldWarnDowngrade(installed: "", bundled: "2.11.0"))
    }

    func testRotateLogFile() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let log = root.appendingPathComponent("server.log")
        try Data(repeating: 65, count: 64).write(to: log)
        UpdateService.rotateLogFile(at: log, maxBytes: 128)
        XCTAssertTrue(fm.fileExists(atPath: log.path))
        XCTAssertFalse(fm.fileExists(atPath: log.path + ".1"))

        UpdateService.rotateLogFile(at: log, maxBytes: 32)
        XCTAssertFalse(fm.fileExists(atPath: log.path))
        XCTAssertTrue(fm.fileExists(atPath: log.path + ".1"))
    }

    func testInstallAndInvalidUpdate() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let dest = root.appendingPathComponent("用户/插件")
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("chrome-extension")
        try UpdateService.install(from: source, destDir: dest.path)
        let marker = dest.appendingPathComponent("previous")
        try Data().write(to: marker)
        XCTAssertThrowsError(try UpdateService.install(from: source, destDir: dest.path, version: "0.0.0"))
        XCTAssertTrue(fm.fileExists(atPath: marker.path))
        try UpdateService.install(from: source, destDir: dest.path)
        XCTAssertFalse(fm.fileExists(atPath: marker.path))
        XCTAssertTrue(fm.fileExists(atPath: dest.appendingPathComponent("shared/pure.js").path))
    }

    func testInstallFromLocalZipAndRejectCorruptZip() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("chrome-extension")
        let zip = root.appendingPathComponent("ext.zip")
        let zipTask = Process()
        zipTask.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
        zipTask.arguments = ["-qr", zip.path, "."]
        zipTask.currentDirectoryURL = source
        try zipTask.run()
        zipTask.waitUntilExit()
        XCTAssertEqual(zipTask.terminationStatus, 0)

        let dest = root.appendingPathComponent("installed")
        let version = try UpdateService.installFromLocalZip(zipFile: zip, destDir: dest.path)
        XCTAssertFalse(version.isEmpty)
        XCTAssertTrue(fm.fileExists(atPath: dest.appendingPathComponent("manifest.json").path))

        let badZip = root.appendingPathComponent("bad.zip")
        try Data("not a zip".utf8).write(to: badZip)
        XCTAssertThrowsError(try UpdateService.installFromLocalZip(zipFile: badZip, destDir: dest.path))
        XCTAssertTrue(fm.fileExists(atPath: dest.appendingPathComponent("manifest.json").path))
    }

    func testAIConfigConnectAndDisconnectAllTools() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let tokenURL = root.appendingPathComponent("agent_token.json")
        let token1 = try AIConfigManager.ensureAgentTokenFile(at: tokenURL)
        let token2 = try AIConfigManager.ensureAgentTokenFile(at: tokenURL)
        XCTAssertEqual(token1, token2)
        XCTAssertGreaterThanOrEqual(token1.count, 32)

        let spec = MCPConnectionSpec(
            nodePath: "/usr/local/bin/node",
            mcpScriptPath: "/Applications/AI视频发布助手.app/Contents/Resources/local-server/mcp-server.js",
            env: ["PORT": "3000", "VPE_AGENT_TOKEN_FILE": tokenURL.path]
        )

        // 1. Claude Desktop（保留原有其他 MCP）
        let claudeFile = root.appendingPathComponent("claude_desktop_config.json")
        try Data("{\"mcpServers\":{\"other\":{\"command\":\"echo\"}}}".utf8).write(to: claudeFile)
        XCTAssertFalse(AIConfigManager.isConfigured(.claudeDesktop, configURL: claudeFile))
        try AIConfigManager.connect(.claudeDesktop, spec: spec, configURL: claudeFile)
        XCTAssertTrue(AIConfigManager.isConfigured(.claudeDesktop, configURL: claudeFile))
        let claudeObj = try JSONSerialization.jsonObject(with: Data(contentsOf: claudeFile)) as? [String: Any]
        let claudeServers = claudeObj?["mcpServers"] as? [String: Any]
        XCTAssertNotNil(claudeServers?["other"])
        XCTAssertNotNil(claudeServers?["video-publisher"])
        try AIConfigManager.disconnect(.claudeDesktop, configURL: claudeFile)
        XCTAssertFalse(AIConfigManager.isConfigured(.claudeDesktop, configURL: claudeFile))

        // 2. OpenCode
        let openCodeFile = root.appendingPathComponent("opencode.json")
        try AIConfigManager.connect(.openCode, spec: spec, configURL: openCodeFile)
        XCTAssertTrue(AIConfigManager.isConfigured(.openCode, configURL: openCodeFile))
        try AIConfigManager.disconnect(.openCode, configURL: openCodeFile)
        XCTAssertFalse(AIConfigManager.isConfigured(.openCode, configURL: openCodeFile))

        // 3. Codex TOML（含带行尾注释节头、保留用户后续全部配置、幂等更新 + 干净删除）
        let codexFile = root.appendingPathComponent("config.toml")
        let initialToml = """
        model = "gpt-5"

        [mcp_servers.video-publisher] # 手工旧配置注释
        command = "old"

        [mcp_servers.other] # 保留这项带注释的节
        command = "npx"
        """
        try Data(initialToml.utf8).write(to: codexFile)
        try AIConfigManager.connect(.codex, spec: spec, configURL: codexFile)
        XCTAssertTrue(AIConfigManager.isConfigured(.codex, configURL: codexFile))
        let tomlContent = try String(contentsOf: codexFile, encoding: .utf8)
        XCTAssertTrue(tomlContent.contains("model = \"gpt-5\""))
        XCTAssertTrue(tomlContent.contains("[mcp_servers.other] # 保留这项带注释的节"))
        XCTAssertTrue(tomlContent.contains("command = \"npx\""))
        XCTAssertFalse(tomlContent.contains("command = \"old\""))
        XCTAssertTrue(tomlContent.contains("[mcp_servers.video-publisher]"))
        try AIConfigManager.disconnect(.codex, configURL: codexFile)
        XCTAssertFalse(AIConfigManager.isConfigured(.codex, configURL: codexFile))
        let afterDisconnect = try String(contentsOf: codexFile, encoding: .utf8)
        XCTAssertTrue(afterDisconnect.contains("model = \"gpt-5\""))
        XCTAssertTrue(afterDisconnect.contains("command = \"npx\""))
        XCTAssertFalse(afterDisconnect.contains("video-publisher"))
    }
}
