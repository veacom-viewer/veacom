# VEAcom installers and updates

The [first departmental beta](https://github.com/veacom-viewer/veacom-private/releases/tag/v0.1.0-beta.1) is a private prerelease tagged `v0.1.0-beta.1`. New releases use the [VEAcom releases page](https://github.com/veacom-viewer/veacom/releases). Subsequent betas use `0.1.0-beta.2`, `0.1.0-beta.3`, and so on.

The first public release candidate was `0.1.0-beta.2`; the current public beta is `0.1.0-beta.5`. **Updates → Release page** opens the public releases page in the user's browser. The betas cannot update themselves: they are unsigned, and the updater installs only an installer signed like the installed app. An installed beta still reads this repository's public release list once, a few seconds after it starts. When a newer release with an installer for its system is out, it says so in a notice and in **Updates**, whose **Release page** then opens that release. The notice's **Don't show again** hides it for that release; a newer release has a notice again. It downloads nothing, and when the list cannot be read it says nothing. Source builds do not read the list.

## Packaging

The release configuration keeps the app identity `com.veacom.electron` and display name **VEAcom Electron**. Windows uses an interactive per-user installer. The departmental beta and public betas through `0.1.0-beta.5` ship without a publisher signature or macOS notarization. The release notes identify the unsigned builds and include `SHA256SUMS.txt`. The standard release configuration requires signing for subsequent releases.

| Target | Expected asset for the public beta |
| --- | --- |
| Windows x64 | `VEAcom-Electron-0.1.0-beta.5-win-x64-Installer.exe` |
| macOS Apple Silicon | `VEAcom-Electron-0.1.0-beta.5-mac-arm64.dmg` |

Use `pnpm install --frozen-lockfile`, `pnpm run setup:runtime`, `pnpm run build:core`, and `pnpm run build:web`. Run `telemetry/write-endpoint.sh` before packaging. It reads the write-only ingest token from Google Secret Manager. The Windows release workflow uses the GitHub Actions secret `VEACOM_RELEASE_INGEST_TOKEN` on tags and when `keep_installer` is selected. Before making a release installer, packaging checks the usage config in `app.asar` and matches the packaged crash validator to the live intake. Run `node telemetry/crashes/check-schema.cjs` before building. If the validator has changed, follow the [crash storage rollout](../telemetry/TELEMETRY.md#deploying-crash-storage). The Windows job uploads `windows-installer-<commit>` only after the installed viewer delivers its lab reports with usage sharing off.

On Windows, run `scripts/windows-runtime.ps1` for the packaged native runtime. electron-builder installs apart from the root: run `pnpm --dir packaging install --frozen-lockfile`, then, from the repository root, `node packaging/node_modules/electron-builder/cli.js --config electron-builder.release.cjs --win nsis --x64 --publish never` or `node packaging/node_modules/electron-builder/cli.js --config electron-builder.release.cjs --mac dmg --arm64 --publish never`, only with the approved signing setup. Verify the packaged viewer and signatures before attaching installers. Signing or publishing a release requires owner approval.

## Opening studies from Explorer

The Windows installer adds VEAcom to Explorer (`packaging/explorer-entries.nsh`), and the uninstaller removes it again:

- **Open with VEAcom** (**VEAcom ile aç** on a Turkish Windows) in the right-click menu of a folder, a drive, a ZIP or RAR file and a file named `DICOMDIR`. On Windows 11 it is under **Show more options**.
- VEAcom under **Open with** for `.dcm` files. The installer never makes VEAcom the default program for them.

The entries sit under `Software\Classes` of the install's own scope: the current user for the per-user install, so no administrator is needed. Each runs the installed program with `--study` and the path. A file named `DICOMDIR` opens the disc it indexes.

When VEAcom is already running, the new launch hands its path to the running window and ends (`electron/launch-paths.cjs`, `electron/main.cjs`): the window comes forward and opens the study beside what it holds. An installed VEAcom also takes a path given as a bare argument, as Windows passes one for **Open with** and for a file dropped on the program's icon.

`tools/check-windows-package.ps1` checks the entries after the silent install and their removal after the uninstall. `tools/check-open-with.cjs` checks that a later launch opens its study in the running window.

## A VEAcom that runs during an install

Before the Windows installer or uninstaller touches the install folder, it looks for a VEAcom that runs from that folder (`packaging/running-app.nsh`, which electron-builder uses in place of its own check). It asks Windows for the running processes itself and starts no other program. A VEAcom of the same name in another folder, such as another user's own install, does not count. The folder is matched under the name Windows keeps for it, so one reached through a junction or a SUBST drive is found as well.

- In a window it asks first: **OK** ends VEAcom and **Cancel** stops the install. A silent run (`/S`) ends VEAcom without asking.
- Two installs in a window end VEAcom without asking, because electron-builder's installer does not look there itself and the older release's uninstaller, which it runs silently with `--updated`, does: an all-users install that Windows elevates, and an install into another folder than the one VEAcom runs from.
- An update from **Updates** opens the installer in a window without `--updated` and quits VEAcom (`electron/updates.cjs`), so the installer asks as in any other window when VEAcom still runs.
- An installer that lies in the folder of an installed VEAcom, or below it, stops with exit code 2 before it changes anything, and in a window says why. The older release's uninstaller would end it with VEAcom and leave nothing installed.
- A VEAcom it may not end is found by its program file, which Windows refuses to open for writing while it runs: one that another user runs from the same folder, or the user's own when the installer runs under another account (an administrator account entered at Windows's permission prompt). The installer then shows "cannot be closed" and asks to close it by hand and to retry, also with `--updated`. A silent install stops with exit code 2. A silent uninstall stops too and leaves the install in place. It reports 2 only when run in place (`_?=<folder>`, as an update runs it): an uninstaller otherwise hands over to a copy of itself and ends with 0.
- An update first runs the uninstaller of the release that is installed. Releases up to 0.1.0-beta.5 carry electron-builder's own check there, which starts PowerShell, so an update from one of them still does.

`tools/check-windows-package.ps1 -Action Running` and `-Action Update` run these cases on the hosted Windows job. Every run of the installer and the uninstaller is followed to the end of all it starts, and fails when one of those programs is PowerShell, cmd, tasklist, taskkill or findstr.

## If public in-app updates are enabled later

`veacomPublicUpdates` in the packaged `package.json` defaults to `false`. Enable it only when this repository's release assets are available without credentials. The updater accepts only published `v<semver>` tags in this repository. The GitHub prerelease flag must agree with the version, and stable builds do not offer beta updates.

The asset must match the viewer's OS, architecture and exact filename. The expected size, SHA-256 digest and download URL come from that release. Downloads require user action. Before launching an installer, VEAcom rechecks the bytes and the OS signature against the installed Windows publisher or Apple team, preserves internet-origin markers, and asks for confirmation. Source builds cannot install updates. No renderer input can choose a different feed or installer.
