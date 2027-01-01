import Foundation
import Security

enum AIToolKind: String, CaseIterable, Identifiable {
    case claudeDesktop
    case claudeCode
    case codex
    case openCode

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .claudeDesktop: return "Claude 桌面版"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .openCode: return "OpenCode"
        }
    }

    var configURL: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        switch self {
        case .claudeDesktop:
            return home.appendingPathComponent("Library/Application Support/Claude/claude_desktop_config.json")
        case .claudeCode:
            return home.appendingPathComponent(".claude.json")
        case .codex:
            return home.appendingPathComponent(".codex/config.toml")
        case .openCode:
            return home.appendingPathComponent(".config/opencode/opencode.json")
        }
    }
}

struct MCPConnectionSpec {
    let nodePath: String
    let mcpScriptPath: String
    let env: [String: String]
}

enum AIConfigError: LocalizedError {
    case invalidJsonConfig(String)
    case missingRuntime(String)

    var errorDescription: String? {
        switch self {
        case .invalidJsonConfig(let path):
            return "现有配置文件格式有误（或含注释），为避免破坏原配置已取消写入：\(path)"
        case .missingRuntime(let msg):
            return msg
        }
    }
}

/// 主流 AI 工具（Claude Desktop / Claude Code / Codex / OpenCode）一键接入配置器
enum AIConfigManager {
    static let serverKey = "video-publisher"
    private static let tomlBegin = "# >>> video-publisher-mcp >>>"
    private static let tomlEnd = "# <<< video-publisher-mcp <<<"

    /// 确保本机专属安全钥匙文件存在（先 0600 写入临时文件再原子落盘，无权限暴露窗口）
    @discardableResult
    static func ensureAgentTokenFile(at url: URL) throws -> String {
        let fm = FileManager.default
        if let data = fm.contents(atPath: url.path),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let existing = obj["token"] as? String, existing.count >= 32 {
            return existing
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let token: String
        if status == errSecSuccess {
            token = Data(bytes).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        } else {
            token = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "")
        }
        let payload: [String: Any] = [
            "token": token,
            "createdAt": ISO8601DateFormatter().string(from: Date())
        ]
        let jsonData = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
        try atomicWrite(data: jsonData, to: url, posixPermissions: 0o600)
        return token
    }

    static func isConfigured(_ tool: AIToolKind, configURL: URL? = nil) -> Bool {
        let url = configURL ?? tool.configURL
        guard let data = FileManager.default.contents(atPath: url.path) else { return false }
        switch tool {
        case .claudeDesktop, .claudeCode:
            guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let servers = root["mcpServers"] as? [String: Any] else { return false }
            return servers[serverKey] != nil
        case .openCode:
            guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let mcp = root["mcp"] as? [String: Any] else { return false }
            return mcp[serverKey] != nil
        case .codex:
            let content = String(decoding: data, as: UTF8.self)
            for line in content.components(separatedBy: .newlines) {
                if let header = parseTomlSectionHeader(line), isOurCodexSection(header) {
                    return true
                }
            }
            return false
        }
    }

    static func connect(_ tool: AIToolKind, spec: MCPConnectionSpec, configURL: URL? = nil) throws {
        let url = configURL ?? tool.configURL
        switch tool {
        case .claudeDesktop:
            try updateJsonConfig(at: url, topKey: "mcpServers") {
                [
                    "command": spec.nodePath,
                    "args": [spec.mcpScriptPath],
                    "env": spec.env
                ]
            }
        case .claudeCode:
            try updateJsonConfig(at: url, topKey: "mcpServers") {
                [
                    "type": "stdio",
                    "command": spec.nodePath,
                    "args": [spec.mcpScriptPath],
                    "env": spec.env
                ]
            }
        case .openCode:
            try updateJsonConfig(at: url, topKey: "mcp") {
                [
                    "type": "local",
                    "command": [spec.nodePath, spec.mcpScriptPath],
                    "environment": spec.env,
                    "enabled": true
                ]
            }
        case .codex:
            try updateCodexToml(at: url, spec: spec)
        }
    }

    static func disconnect(_ tool: AIToolKind, configURL: URL? = nil) throws {
        let url = configURL ?? tool.configURL
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        switch tool {
        case .claudeDesktop, .claudeCode:
            try removeJsonEntry(at: url, topKey: "mcpServers")
        case .openCode:
            try removeJsonEntry(at: url, topKey: "mcp")
        case .codex:
            try removeCodexToml(at: url)
        }
    }

    static func genericJsonSnippet(spec: MCPConnectionSpec) -> String {
        let payload: [String: Any] = [
            "mcpServers": [
                serverKey: [
                    "command": spec.nodePath,
                    "args": [spec.mcpScriptPath],
                    "env": spec.env
                ]
            ]
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys]),
              let text = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return text
    }

    // MARK: - JSON 与 TOML 精准读写

    private static func updateJsonConfig(at url: URL, topKey: String, entryBuilder: () -> [String: Any]) throws {
        let fm = FileManager.default
        var root: [String: Any] = [:]
        if fm.fileExists(atPath: url.path) {
            let raw = try Data(contentsOf: url)
            let trimmed = String(decoding: raw, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                guard let parsed = try? JSONSerialization.jsonObject(with: raw) as? [String: Any] else {
                    throw AIConfigError.invalidJsonConfig(url.path)
                }
                root = parsed
            }
        }
        var section = root[topKey] as? [String: Any] ?? [:]
        section[serverKey] = entryBuilder()
        root[topKey] = section
        let out = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
        backupIfExists(url)
        try atomicWrite(data: out, to: url)
    }

    private static func removeJsonEntry(at url: URL, topKey: String) throws {
        let raw = try Data(contentsOf: url)
        let trimmed = String(decoding: raw, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard var root = try? JSONSerialization.jsonObject(with: raw) as? [String: Any] else {
            throw AIConfigError.invalidJsonConfig(url.path)
        }
        if var section = root[topKey] as? [String: Any] {
            section.removeValue(forKey: serverKey)
            root[topKey] = section
            let out = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
            backupIfExists(url)
            try atomicWrite(data: out, to: url)
        }
    }

    /// 严格按 TOML 1.0 基本字符串规范转义反斜杠、双引号及所有控制字符
    private static func escapeToml(_ s: String) -> String {
        var out = ""
        out.reserveCapacity(s.count + 8)
        for scalar in s.unicodeScalars {
            switch scalar.value {
            case 0x5C: out += "\\\\"
            case 0x22: out += "\\\""
            case 0x08: out += "\\b"
            case 0x09: out += "\\t"
            case 0x0A: out += "\\n"
            case 0x0C: out += "\\f"
            case 0x0D: out += "\\r"
            case 0x00..<0x20, 0x7F:
                out += String(format: "\\u%04X", scalar.value)
            default:
                out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    /// 剔除 TOML 行尾注释（保留引号内 #）并提取 [table] / [[array_table]] 表名
    static func parseTomlSectionHeader(_ line: String) -> String? {
        var inDouble = false
        var inSingle = false
        var escaped = false
        var cleaned = ""
        for ch in line {
            if escaped {
                cleaned.append(ch)
                escaped = false
                continue
            }
            if inDouble && ch == "\\" {
                cleaned.append(ch)
                escaped = true
                continue
            }
            if ch == "\"" && !inSingle {
                inDouble.toggle()
            } else if ch == "'" && !inDouble {
                inSingle.toggle()
            } else if ch == "#" && !inDouble && !inSingle {
                break
            }
            cleaned.append(ch)
        }
        let trimmed = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("[[") && trimmed.hasSuffix("]]") && trimmed.count >= 4 {
            return String(trimmed.dropFirst(2).dropLast(2)).trimmingCharacters(in: .whitespaces)
        }
        if trimmed.hasPrefix("[") && trimmed.hasSuffix("]") && trimmed.count >= 2 {
            return String(trimmed.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces)
        }
        return nil
    }

    private static func isOurCodexSection(_ rawHeader: String) -> Bool {
        let compact = rawHeader
            .replacingOccurrences(of: " ", with: "")
            .replacingOccurrences(of: "\"", with: "")
            .replacingOccurrences(of: "'", with: "")
        return compact == "mcp_servers.\(serverKey)" || compact.hasPrefix("mcp_servers.\(serverKey).")
    }

    private static func stripExistingCodexBlock(_ text: String) -> String {
        var result = text
        while let startRange = result.range(of: tomlBegin),
              let endRange = result.range(of: tomlEnd, range: startRange.upperBound..<result.endIndex) {
            result.removeSubrange(startRange.lowerBound..<endRange.upperBound)
        }
        let lines = result.components(separatedBy: .newlines)
        var kept: [String] = []
        var skipping = false
        for line in lines {
            if let header = parseTomlSectionHeader(line) {
                skipping = isOurCodexSection(header)
            }
            if !skipping {
                kept.append(line)
            }
        }
        return kept.joined(separator: "\n").trimmingCharacters(in: .newlines)
    }

    private static func renderCodexBlock(spec: MCPConnectionSpec) -> String {
        var lines: [String] = [
            tomlBegin,
            "[mcp_servers.\(serverKey)]",
            "command = \"\(escapeToml(spec.nodePath))\"",
            "args = [\"\(escapeToml(spec.mcpScriptPath))\"]",
            "",
            "[mcp_servers.\(serverKey).env]"
        ]
        for key in spec.env.keys.sorted() {
            if let value = spec.env[key] {
                lines.append("\(key) = \"\(escapeToml(value))\"")
            }
        }
        lines.append(tomlEnd)
        return lines.joined(separator: "\n")
    }

    private static func updateCodexToml(at url: URL, spec: MCPConnectionSpec) throws {
        let existing = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
        let cleaned = stripExistingCodexBlock(existing)
        let block = renderCodexBlock(spec: spec)
        let finalText = cleaned.isEmpty ? (block + "\n") : (cleaned + "\n\n" + block + "\n")
        backupIfExists(url)
        try atomicWrite(data: Data(finalText.utf8), to: url)
    }

    private static func removeCodexToml(at url: URL) throws {
        let existing = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
        let cleaned = stripExistingCodexBlock(existing)
        let finalText = cleaned.isEmpty ? "" : (cleaned + "\n")
        backupIfExists(url)
        try atomicWrite(data: Data(finalText.utf8), to: url)
    }

    private static func backupIfExists(_ url: URL) {
        let fm = FileManager.default
        guard fm.fileExists(atPath: url.path) else { return }
        // 首次修改保留永久初始备份，后续每次写入同步更新最近备份
        let initial = URL(fileURLWithPath: url.path + ".vpe-initial.bak")
        if !fm.fileExists(atPath: initial.path) {
            try? fm.copyItem(at: url, to: initial)
        }
        let latest = URL(fileURLWithPath: url.path + ".vpe-backup.bak")
        try? fm.removeItem(at: latest)
        try? fm.copyItem(at: url, to: latest)
    }

    private static func atomicWrite(data: Data, to url: URL, posixPermissions: Int? = nil) throws {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let tmp = dir.appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        defer { try? fm.removeItem(at: tmp) }
        if let perms = posixPermissions {
            fm.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: perms])
        } else {
            try data.write(to: tmp, options: .atomic)
        }
        if fm.fileExists(atPath: url.path) {
            _ = try fm.replaceItemAt(url, withItemAt: tmp)
        } else {
            try fm.moveItem(at: tmp, to: url)
        }
    }
}
