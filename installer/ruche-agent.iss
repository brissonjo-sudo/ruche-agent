; Compiled by build.js, which prepares the "stage" folder first.

[Setup]
; Never change this identifier: it is how an update finds the installed version.
AppId={{6E0B7A52-3C1D-4F0E-9B7E-5A2C8D41F3A6}
AppName=Ruche Agent
AppVersion={#AppVersion}
AppPublisher=Ruche Agent
AppPublisherURL=https://github.com/anis-sadji/Ruche-agent
; Installed for the current user: no administrator rights, and the app can
; write its caches in its own folder.
PrivilegesRequired=lowest
DefaultDirName={autopf}\Ruche Agent
DisableProgramGroupPage=yes
LicenseFile=..\LICENSE
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
CloseApplications=force
RestartApplications=no
SetupIconFile=ruche-agent.ico
UninstallDisplayIcon={app}\ruche-agent.ico
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
OutputDir=output
OutputBaseFilename=RucheAgent-Setup-{#AppVersion}

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "fr"; MessagesFile: "compiler:Languages\French.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

; An update replaces these folders, so that files removed from the new version
; do not stay behind.
[InstallDelete]
Type: filesandordirs; Name: "{app}\node"
Type: filesandordirs; Name: "{app}\skills"
Type: filesandordirs; Name: "{app}\frontend-svelte"
Type: filesandordirs; Name: "{app}\backend-node\dist"
Type: filesandordirs; Name: "{app}\backend-node\agent"
Type: filesandordirs; Name: "{app}\backend-node\node_modules"

[Files]
Source: "stage\*"; DestDir: "{app}"; Excludes: "\backend-node\.env"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "stage\backend-node\.env"; DestDir: "{app}\backend-node"; Flags: onlyifdoesntexist

[Icons]
Name: "{autoprograms}\Ruche Agent"; Filename: "{app}\node\node.exe"; Parameters: """{app}\launcher.js"""; WorkingDir: "{app}"; IconFilename: "{app}\ruche-agent.ico"
Name: "{autodesktop}\Ruche Agent"; Filename: "{app}\node\node.exe"; Parameters: """{app}\launcher.js"""; WorkingDir: "{app}"; IconFilename: "{app}\ruche-agent.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\node\node.exe"; Parameters: """{app}\launcher.js"""; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,Ruche Agent}"; Flags: postinstall nowait skipifsilent

; A running app would keep its own files from being deleted.
[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -Command ""Get-Process node -ErrorAction SilentlyContinue | Where-Object Path -eq (Join-Path $PWD 'node\node.exe') | Stop-Process -Force; Start-Sleep 1"""; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopApp"

; Caches the app downloads. Conversations and settings are in the user's
; .ruche-agent folder and are kept.
[UninstallDelete]
Type: filesandordirs; Name: "{app}\backend-node\ocr-cache"
Type: filesandordirs; Name: "{app}\backend-node\embedding"
