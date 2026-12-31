import Foundation

struct UpdateInfo {
    var hasUpdate = false
    var installedVersion = ""
    var latestVersion = ""
    var changelog = ""
    var zipUrl = ""
    var error: String?
}

class UpdateService {
    static let repo = "cxcboss/video-publish-extension"
    static let apiUrl = "https://api.github.com/repos/\(repo)/releases/latest"

    static func extensionURL(assets: [[String: Any]], version: String) -> String? {
        let name = "chrome-extension-v\(version).zip"
        return assets.first { $0["name"] as? String == name }?["browser_download_url"] as? String
    }

    static func checkForUpdate(installedVersion: String) async -> UpdateInfo {
        var info = UpdateInfo(installedVersion: installedVersion)
        guard let url = URL(string: apiUrl) else {
            info.error = "URL 无效"
            return info
        }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let tag = json["tag_name"] as? String else {
                info.error = "无法获取发布信息"
                return info
            }
            info.latestVersion = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
            info.changelog = json["body"] as? String ?? ""
            let cur = installedVersion.split(separator: ".").map { Int($0) ?? 0 }
            let lat = info.latestVersion.split(separator: ".").map { Int($0) ?? 0 }
            for i in 0..<3 {
                let c = i < cur.count ? cur[i] : 0
                let l = i < lat.count ? lat[i] : 0
                if l > c {
                    guard let assets = json["assets"] as? [[String: Any]],
                          let zip = extensionURL(assets: assets, version: info.latestVersion), !zip.isEmpty else {
                        info.error = "新版本缺少对应的插件 ZIP"
                        return info
                    }
                    info.hasUpdate = true
                    info.zipUrl = zip
                    break
                }
                if l < c { break }
            }
        } catch {
            info.error = "网络连接失败"
        }
        return info
    }

    static func downloadAndInstall(zipUrl: String, version: String, destDir: String) async throws {
        guard let url = URL(string: zipUrl), url.scheme == "https" else { throw URLError(.badURL) }
        let (data, response) = try await URLSession.shared.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }

        let fm = FileManager.default
        let temp = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: temp) }
        let zip = temp.appendingPathComponent("extension.zip")
        let extracted = temp.appendingPathComponent("extracted")
        try data.write(to: zip)
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
        task.arguments = ["-q", zip.path, "-d", extracted.path]
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        try task.run()
        task.waitUntilExit()
        guard task.terminationStatus == 0 else { throw CocoaError(.fileReadCorruptFile) }
        let candidates = [extracted] + (try fm.contentsOfDirectory(at: extracted, includingPropertiesForKeys: nil))
        guard let source = candidates.first(where: { fm.fileExists(atPath: $0.appendingPathComponent("manifest.json").path) })
        else { throw CocoaError(.fileReadCorruptFile) }
        try install(from: source, destDir: destDir, version: version)
    }

    // 先校验，再在同一磁盘暂存并替换。解压或复制失败不影响正在使用的插件。
    static func install(from source: URL, destDir: String, version: String? = nil) throws {
        let fm = FileManager.default
        let data = try Data(contentsOf: source.appendingPathComponent("manifest.json"))
        guard let manifest = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              manifest["manifest_version"] as? Int == 3,
              let actual = manifest["version"] as? String,
              version == nil || actual == version,
              ["background/background.js", "shared/pure.js", "popup/popup.html",
               "popup/popup.js", "content/douyin.js", "content/weixin.js"].allSatisfy({
                fm.isReadableFile(atPath: source.appendingPathComponent($0).path)
              }) else { throw CocoaError(.fileReadCorruptFile) }

        let destination = URL(fileURLWithPath: destDir)
        let parent = destination.deletingLastPathComponent()
        try fm.createDirectory(at: parent, withIntermediateDirectories: true)
        let staged = parent.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: staged) }
        try fm.copyItem(at: source, to: staged)
        if fm.fileExists(atPath: destDir) {
            _ = try fm.replaceItemAt(destination, withItemAt: staged)
        } else {
            try fm.moveItem(at: staged, to: destination)
        }
    }
}
