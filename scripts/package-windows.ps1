$ErrorActionPreference = 'Stop'
$release = 'win_app\build\windows\x64\runner\Release'
$version = (Get-Content -Raw -Encoding utf8 chrome-extension\manifest.json | ConvertFrom-Json).version

# 随应用分发 VC++ 运行库，避免要求用户先安装 Visual Studio。
$vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$crt = Get-Item "$vs\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT" |
    Sort-Object { [version]$_.Parent.Parent.Name } -Descending | Select-Object -First 1
if (!$crt) { throw 'Visual C++ runtime not found' }
Copy-Item "$($crt.FullName)\*.dll" $release

$compiler = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
if (!(Test-Path $compiler)) {
    choco install innosetup --yes --no-progress
    if ($LASTEXITCODE) { throw 'Cannot install Inno Setup' }
}
& $compiler "/DAppVersion=$version" win_app\installer.iss
if ($LASTEXITCODE) { throw 'Inno Setup failed' }

# 静默安装到临时目录，验证 Flutter 资源及内置 Node 可以脱离源码工作。
$installer = "dist\video-publisher-v$version-windows-x64-setup.exe"
$installed = "$env:RUNNER_TEMP\Video Publisher"
$result = Start-Process $installer -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',"/DIR=`"$installed`"" -PassThru -Wait
if ($result.ExitCode) { throw "Installer failed: $($result.ExitCode)" }
$assets = "$installed\data\flutter_assets\assets"
foreach ($file in 'win_app.exe','flutter_windows.dll','msvcp140.dll','data\app.so','node.exe','data\flutter_assets\assets\chrome-extension\manifest.json') {
    if (!(Test-Path "$installed\$file")) { throw "Missing file: $file" }
}
$icon = 'windows\runner\resources\app_icon.ico'
$tray = "$installed\data\flutter_assets\$icon"
if ((Get-FileHash $tray).Hash -ne (Get-FileHash "win_app\$icon").Hash) { throw 'Tray icon mismatch' }
Add-Type -AssemblyName System.Drawing
foreach ($size in 16,20,24,32,40,48,64,96,128) {
    $image = [System.Drawing.Icon]::new($tray, $size, $size)
    if ($image.Width -ne $size -or $image.Height -ne $size) { throw "Missing icon size: $size" }
    $image.Dispose()
}
# ICO 对 256 使用宽、高字节均为 0 的 PNG 项。直接解码，避免 Icon 构造器选择 128 的位图。
$bytes = [System.IO.File]::ReadAllBytes($tray)
$count = [BitConverter]::ToUInt16($bytes, 4)
$large = $false
for ($i = 0; $i -lt $count; $i++) {
    $pos = 6 + $i * 16
    if ($bytes[$pos] -ne 0 -or $bytes[$pos + 1] -ne 0) { continue }
    $offset = [BitConverter]::ToInt32($bytes, $pos + 12)
    $length = [BitConverter]::ToInt32($bytes, $pos + 8)
    $stream = [System.IO.MemoryStream]::new()
    $stream.Write($bytes, $offset, $length)
    $stream.Position = 0
    $image = [System.Drawing.Image]::FromStream($stream, $false, $true)
    $large = $image.Width -eq 256 -and $image.Height -eq 256
    $image.Dispose()
    $stream.Dispose()
}
if (!$large) { throw 'Invalid high resolution icon' }
Write-Host 'Verified 10 Windows icon sizes from 16 to 256 px'
& "$installed\video-folder-picker.exe" --check
if ($LASTEXITCODE) { throw 'Cannot initialize Windows folder dialog' }
$env:VPE_TEST_SERVER_DIR = "$assets\local-server"
foreach ($file in 'agent.js','mcp-server.js') {
    if (!(Test-Path "$assets\local-server\$file")) { throw "Missing local-server file: $file" }
}
& "$installed\node.exe" scripts/check-assets.mjs --installed "$assets\chrome-extension"
if ($LASTEXITCODE) { throw 'Installed extension mismatch' }
& "$installed\node.exe" --test tests/server.test.js tests/agent.test.js
if ($LASTEXITCODE) { throw 'Installed server/agent test failed' }
