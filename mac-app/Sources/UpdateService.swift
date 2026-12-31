import Foundation

struct UpdateInfo: Sendable {
    var hasUpdate = false
    var installedVersion = ""
    var latestVersion = ""
    var changelog = ""
    var zipUrl = ""
    var releasePageUrl = UpdateService.releasesPageUrl
    var error: String?
}

enum UpdateError: LocalizedError {
    case invalidURL
    case downloadFailed(Int)
    case packageTooLarge
    case unzipFailed
    case invalidPackage(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "无效的下载地址"
        case .downloadFailed(let code):
            return "下载失败 (HTTP \(code))"
        case .packageTooLarge:
            return "插件压缩包体积异常（超过 50MB），已取消安装"
        case .unzipFailed:
            return "ZIP 解压失败，请确认压缩包完整"
        case .invalidPackage(let msg):
            return msg
        }
    }
}

/// 线程安全的 ETag 与发布响应缓存，避免 Swift 6 全局可变静态属性并发告警
private final class ReleaseResponseCache: @unchecked Sendable {
    private let lock = NSLock()
    private var etag: String?
    private var payloadData: Data?

    func getETag() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return etag
    }

    func getPayloadData() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return payloadData
    }

    func store(etag: String?, data: Data) {
        lock.lock()
        defer { lock.unlock() }
        self.etag = etag
        self.payloadData = data
    }
}

/// 基于 URLSessionDownloadDelegate 的块级流式下载器：零内存积压、带真实百分比进度与大小上限保护
private final class ZipDownloadDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let maxBytes: Int64
    private let destFile: URL
    private let onProgress: (@Sendable (Double) -> Void)?
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var lastReportedPercent = -1
    private var finished = false

    init(destFile: URL, maxBytes: Int64 = 50 * 1024 * 1024, onProgress: (@Sendable (Double) -> Void)?) {
        self.destFile = destFile
        self.maxBytes = maxBytes
        self.onProgress = onProgress
    }

    func download(request: URLRequest) async throws {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 180
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            lock.lock()
            self.continuation = cont
            lock.unlock()
            let task = session.downloadTask(with: request)
            task.resume()
        }
    }

    private func complete(_ result: Result<Void, Error>) {
        lock.lock()
        guard !finished, let cont = continuation else {
            lock.unlock()
            return
        }
        finished = true
        continuation = nil
        lock.unlock()
        cont.resume(with: result)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        if totalBytesWritten > maxBytes || (totalBytesExpectedToWrite > 0 && totalBytesExpectedToWrite > maxBytes) {
            downloadTask.cancel()
            complete(.failure(UpdateError.packageTooLarge))
            return
        }
        guard totalBytesExpectedToWrite > 0 else { return }
        let ratio = min(1.0, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite))
        let pct = Int(ratio * 100.0)
        lock.lock()
        let shouldEmit = pct != lastReportedPercent
        if shouldEmit { lastReportedPercent = pct }
        lock.unlock()
        if shouldEmit { onProgress?(ratio) }
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        if let http = downloadTask.response as? HTTPURLResponse, http.statusCode != 200 {
            complete(.failure(UpdateError.downloadFailed(http.statusCode)))
            return
        }
        do {
            let fm = FileManager.default
            if let attrs = try? fm.attributesOfItem(atPath: location.path),
               let size = attrs[.size] as? Int64, size > maxBytes {
                complete(.failure(UpdateError.packageTooLarge))
                return
            }
            try? fm.removeItem(at: destFile)
            try fm.moveItem(at: location, to: destFile)
            onProgress?(1.0)
            complete(.success(()))
        } catch {
            complete(.failure(error))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error = error {
            complete(.failure(error))
        }
    }
}

class UpdateService {
    static let repo = "cxcboss/video-publish-extension"
    static let apiUrl = "https://api.github.com/repos/\(repo)/releases/latest"
    static let releasesPageUrl = "https://github.com/\(repo)/releases"

    private static let responseCache = ReleaseResponseCache()

    /// 比较两个语义化版本号（允许前导 v），返回 1 / 0 / -1
    static func compareVersions(_ a: String, _ b: String) -> Int {
        func parse(_ raw: String) -> [Int] {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            let stripped = trimmed.hasPrefix("v") || trimmed.hasPrefix("V") ? String(trimmed.dropFirst()) : trimmed
            return stripped.split(separator: ".").map { Int($0) ?? 0 }
        }
        let pa = parse(a)
        let pb = parse(b)
        let count = max(3, max(pa.count, pb.count))
        for i in 0..<count {
            let va = i < pa.count ? pa[i] : 0
            let vb = i < pb.count ? pb[i] : 0
            if va != vb { return va > vb ? 1 : -1 }
        }
        return 0
    }

    /// 判断安装内置插件是否会覆盖更高版本的已装插件
    static func shouldWarnDowngrade(installed: String, bundled: String) -> Bool {
        guard !installed.isEmpty, !bundled.isEmpty else { return false }
        return compareVersions(installed, bundled) > 0
    }

    /// 日志文件大小超限时轮转为 .1（每次启动服务前触发），避免无限增长
    static func rotateLogFile(at url: URL, maxBytes: UInt64 = 5 * 1024 * 1024) {
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? UInt64,
              size >= maxBytes else { return }
        let backup = URL(fileURLWithPath: url.path + ".1")
        try? fm.removeItem(at: backup)
        try? fm.moveItem(at: url, to: backup)
    }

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
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            request.setValue("AIVideoPublisher-Mac", forHTTPHeaderField: "User-Agent")
            request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
            if let etag = responseCache.getETag() {
                request.setValue(etag, forHTTPHeaderField: "If-None-Match")
            }

            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                info.error = "无法获取发布信息"
                return info
            }

            let jsonData: Data
            if http.statusCode == 304, let cached = responseCache.getPayloadData() {
                jsonData = cached
            } else if http.statusCode == 200 {
                responseCache.store(etag: http.value(forHTTPHeaderField: "ETag"), data: data)
                jsonData = data
            } else if http.statusCode == 403 || http.statusCode == 429 {
                let remaining = http.value(forHTTPHeaderField: "X-RateLimit-Remaining")
                if remaining == "0" || http.statusCode == 429 {
                    info.error = "GitHub 接口限流，请稍后重试或点击「导入本地 ZIP」离线更新"
                } else {
                    info.error = "GitHub 访问受限 (HTTP \(http.statusCode))，可改用「导入本地 ZIP」"
                }
                return info
            } else {
                info.error = "无法获取发布信息 (HTTP \(http.statusCode))"
                return info
            }

            guard let json = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
                  let tag = json["tag_name"] as? String else {
                info.error = "发布信息格式异常"
                return info
            }
            info.latestVersion = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
            info.changelog = json["body"] as? String ?? ""
            if let htmlUrl = json["html_url"] as? String, !htmlUrl.isEmpty {
                info.releasePageUrl = htmlUrl
            }
            if compareVersions(info.latestVersion, installedVersion) > 0 {
                guard let assets = json["assets"] as? [[String: Any]],
                      let zip = extensionURL(assets: assets, version: info.latestVersion), !zip.isEmpty else {
                    info.error = "新版本缺少对应的插件 ZIP"
                    return info
                }
                info.hasUpdate = true
                info.zipUrl = zip
            }
        } catch {
            info.error = "网络连接失败，可打开 GitHub Release 页面手动下载 ZIP 后导入"
        }
        return info
    }

    static func downloadAndInstall(
        zipUrl: String,
        version: String,
        destDir: String,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws {
        guard let url = URL(string: zipUrl), url.scheme == "https" else { throw UpdateError.invalidURL }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
        request.setValue("AIVideoPublisher-Mac", forHTTPHeaderField: "User-Agent")

        let fm = FileManager.default
        let temp = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: temp) }
        let zip = temp.appendingPathComponent("extension.zip")

        let downloader = ZipDownloadDelegate(destFile: zip, onProgress: onProgress)
        try await downloader.download(request: request)
        try extractAndInstall(zipFile: zip, expectedVersion: version, destDir: destDir)
    }

    /// 从用户选择的本地 ZIP 离线安装插件，返回安装后的版本号
    @discardableResult
    static func installFromLocalZip(zipFile: URL, destDir: String) throws -> String {
        return try extractAndInstall(zipFile: zipFile, expectedVersion: nil, destDir: destDir)
    }

    @discardableResult
    private static func extractAndInstall(zipFile: URL, expectedVersion: String?, destDir: String) throws -> String {
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: temp) }
        let extracted = temp.appendingPathComponent("extracted")
        try fm.createDirectory(at: extracted, withIntermediateDirectories: true)

        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
        task.arguments = ["-q", zipFile.path, "-d", extracted.path]
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        try task.run()
        task.waitUntilExit()
        guard task.terminationStatus == 0 else { throw UpdateError.unzipFailed }

        let children = (try? fm.contentsOfDirectory(at: extracted, includingPropertiesForKeys: nil)) ?? []
        var candidates: [URL] = [extracted]
        for child in children {
            candidates.append(child)
            candidates.append(child.appendingPathComponent("chrome-extension"))
        }
        guard let source = candidates.first(where: { fm.fileExists(atPath: $0.appendingPathComponent("manifest.json").path) }) else {
            throw UpdateError.invalidPackage("ZIP 中未找到有效的 manifest.json 插件文件")
        }
        return try install(from: source, destDir: destDir, version: expectedVersion)
    }

    // 先校验，再在同一磁盘暂存并替换。解压或复制失败不影响正在使用的插件。
    @discardableResult
    static func install(from source: URL, destDir: String, version: String? = nil) throws -> String {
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
        return actual
    }
}
