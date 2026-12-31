[Setup]
AppId=com.cxcboss.video-publisher
AppName=AI视频发布助手
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}.0
AppPublisher=cxcboss
AppPublisherURL=https://github.com/cxcboss/video-publish-extension
DefaultDirName={localappdata}\Programs\VideoPublisher
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=video-publisher-v{#AppVersion}-windows-x64-setup
UninstallDisplayIcon={app}\win_app.exe
SetupIconFile=windows\runner\resources\app_icon.ico
Compression=lzma2/ultra64
LZMANumFastBytes=273
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "build\windows\x64\runner\Release\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\AI视频发布助手"; Filename: "{app}\win_app.exe"; WorkingDir: "{app}"

[Run]
Filename: "{app}\win_app.exe"; Description: "启动 AI视频发布助手"; Flags: nowait postinstall skipifsilent
