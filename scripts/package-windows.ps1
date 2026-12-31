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
$env:VPE_TEST_SERVER_DIR = "$assets\local-server"
& "$installed\node.exe" --test tests/server.test.js
if ($LASTEXITCODE) { throw 'Installed server test failed' }
