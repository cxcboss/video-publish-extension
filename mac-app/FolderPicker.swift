import AppKit

// 单独的短生命周期进程，通过标准输出只返回用户选中的本机目录。
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let panel = NSOpenPanel()
panel.title = "选择视频文件夹"
panel.prompt = "选择文件夹"
panel.canChooseDirectories = true
panel.canChooseFiles = false
panel.canCreateDirectories = false
panel.allowsMultipleSelection = false

if !CommandLine.arguments.contains("--check") {
    app.activate(ignoringOtherApps: true)
    if panel.runModal() == .OK, let url = panel.url, url.isFileURL {
        FileHandle.standardOutput.write(Data(url.path.utf8))
    }
}
