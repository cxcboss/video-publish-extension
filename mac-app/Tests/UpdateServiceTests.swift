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
}
