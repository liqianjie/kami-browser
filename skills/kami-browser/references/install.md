# Install or open KamiBrowser

Read this file only when `kami-browser` is not found, when `kami-browser skill` reports an unknown command, or when the user asks to install KamiBrowser. For day-to-day browser work, run `kami-browser skill` and follow its output.

The kami-browser Skill drives KamiBrowser through the `kami-browser` command that ships inside the KamiBrowser app.

KamiBrowser website: https://kamibrowser.com/

## Current availability

KamiBrowser is a developer preview. No signed and notarized installer has been published yet. KamiBrowser ships the `kami-browser` agent command with its own Node.js runtime. On first launch it links the command to `~/.local/bin/kami-browser` and installs this entry Skill into `~/.agents/skills/kami-browser` when they are missing; files you installed yourself are left alone. The release manifest at https://kamibrowser.com/releases/latest.json states what is available; the install script reads it.

If the manifest reports no release and the user has no KamiBrowser build, stop and tell the user. Do not install or switch to another browser, and do not try to build Chromium on the user's behalf.

## Install on macOS

The install script lives at `scripts/install.sh` in this Skill and is also served at https://kamibrowser.com/install.sh. It supports macOS only. It:

- opens an installed `KamiBrowser.app` from `/Applications` or `~/Applications`;
- otherwise reads the release manifest and, when a release exists for this CPU, downloads it over https, checks its sha256, verifies the code signature and Gatekeeper assessment, and installs it to `/Applications` (falling back to `~/Applications`);
- stops with an error when no release is published;
- warns when the installed build does not contain the `kami-browser` command.

Ask the user before running it, then run (use the script's actual path under this Skill's directory):

```bash
sh skills/kami-browser/scripts/install.sh
```

or, from any directory:

```bash
curl -fsSL https://kamibrowser.com/install.sh | sh
```

## Install on Windows (x64)

The release manifest lists a Windows build under `platforms.win32-x64` with its own `version`, `url` and `sha256`. Windows SmartScreen may warn when the installer runs; tell the user before they install it. There is no install script for Windows. Ask the user before downloading or running anything, then, in PowerShell:

```powershell
$release = (Invoke-RestMethod https://kamibrowser.com/releases/latest.json).platforms.'win32-x64'
$setup = Join-Path $env:TEMP (Split-Path $release.url -Leaf)
Invoke-WebRequest $release.url -OutFile $setup
if ((Get-FileHash $setup -Algorithm SHA256).Hash.ToLower() -ne $release.sha256) { throw 'sha256 mismatch: do not run this installer' }
Start-Process $setup -Wait
```

If `platforms.win32-x64` is missing, there is no Windows release; tell the user and stop. The installer installs per user to `%LOCALAPPDATA%\KamiBrowser` and needs no administrator rights. Builds that show their version at the end of the browser menu's `更多` submenu update themselves: when a newer release is downloaded and verified, the toolbar shows `重新启动即可更新`, and clicking it closes KamiBrowser, installs the update and reopens it. Older builds update by running the new installer with KamiBrowser closed: the installer cannot replace files of a running browser.

On every start KamiBrowser writes the `kami-browser` command to `%USERPROFILE%\.local\bin`: `kami-browser.cmd` for PowerShell and cmd, and an extensionless `kami-browser` for Git Bash. It never edits `PATH`, and that directory is usually not on the Windows `PATH`. Git Bash setups often include it; otherwise add it for the session (`$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"` in PowerShell, `export PATH="$HOME/.local/bin:$PATH"` in Git Bash) or call the command by its full path. The command needs Node.js 22 or newer on `PATH`, or `KAMI_BROWSER_NODE` set to a `node.exe`. As on macOS, it installs this entry Skill into `%USERPROFILE%\.agents\skills\kami-browser` when it is missing.

The command reaches the browser through a local named pipe (`\\.\pipe\kami-agent-...`) that only the current Windows user can open. Its address and a credential are in `%LOCALAPPDATA%\KamiBrowser\User Data\Default\KamiAgentEndpoint.json`, written while KamiBrowser runs. Never print or share that file. If `kami-browser nodejs` says KamiBrowser is not running, start KamiBrowser and retry. If the file is missing while KamiBrowser runs, the installed build predates Windows agent support; update KamiBrowser.

## Other platforms

There is no Linux or macOS Intel build yet. Tell the user and stop.

## After installing: confirm `kami-browser` is available

Once the app is open and the user has finished any first-run steps, confirm the command:

```bash
command -v kami-browser
```

If it is not found, check `~/.local/bin` and retry (on Windows see the PATH notes in the Windows section):

```bash
export PATH="$HOME/.local/bin:$PATH"
command -v kami-browser
```

If the command is still missing and the install script warned that the build has no `kami-browser` command, this build cannot be driven through the Skill yet. Tell the user; do not fall back to another browser.

Once the command exists, verify the runtime:

```bash
kami-browser nodejs <<'EOF'
console.log('kami-browser ready')
EOF
```

Printing `kami-browser ready` means the environment is ready. Then print the usage guide:

```bash
kami-browser skill
```

## After that, return to the original task

Run `kami-browser skill` and follow its output.

## Troubleshooting

- **Not macOS**: the script supports macOS only. On Windows, follow the Windows section.
- **Windows: `kami-browser` not found**: add `%USERPROFILE%\.local\bin` to `PATH` or call `kami-browser.cmd` by its full path; start KamiBrowser once so it writes the command.
- **Manifest or download failed**: the script retries 3 times; if it still fails, it is usually a network issue. Have the user check their network and retry.
- **sha256, signature or Gatekeeper check failed**: do not bypass it. Report the exact error to the user; the download is not trustworthy as is.
- **Upgrading**: when the guide or `kami-browser` says an update is available, run `kami-browser upgrade` only with the user's approval, then run `kami-browser skill` again.
