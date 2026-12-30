import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import assert from 'node:assert/strict';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const json = (file: string) => JSON.parse(read(file));
const policy = (file: string) => read(file).split('\n')
  .filter(line => /^(minimumReleaseAge|minimumReleaseAgeIgnoreMissingTime|trustPolicy|blockExoticSubdeps|strictDepBuilds): /.test(line));

// electron-builder installs apart from the root, in packaging/, so the root install never fetches its tree.
it('keeps electron-builder in its own install, with the pnpm and supply-chain policy of the root', () => {
  const root = json('package.json'), packaging = json('packaging/package.json');
  assert.ok(!Object.keys({ ...root.dependencies, ...root.devDependencies }).includes('electron-builder'));
  assert.match(packaging.devDependencies['electron-builder'], /^\d+\.\d+\.\d+$/);
  // Without the same packageManager, a laptop's global pnpm would install packaging/ and misread its lockfile.
  assert.equal(packaging.packageManager, root.packageManager);
  // packaging/ is a workspace of its own and inherits none of the root's settings.
  assert.equal(policy('pnpm-workspace.yaml').length, 5);
  assert.deepEqual(policy('packaging/pnpm-workspace.yaml'), policy('pnpm-workspace.yaml'));
});

// The NSIS script the release gives electron-builder, with the scripts it includes from its own folder: each file's
// instructions, without its comments. Any other include must be NSIS's own LogicLib, so that no script is left unread.
const installerScripts = (file: string, found = new Map<string, string>()) => {
  if (found.has(file)) return found;
  const code = read(file).split(/\r?\n/).map(line => line.replace(/(^|\s);.*$/, '')).join('\n');
  found.set(file, code);
  for (const [, included] of code.matchAll(/^\s*!include\s+(.*\S)\s*$/gm)) {
    const own = /^"\$\{__FILEDIR__\}\\([^"]+)"$/.exec(included);
    if (own) installerScripts(path.posix.join(path.posix.dirname(file), own[1]), found);
    else assert.equal(included, 'LogicLib.nsh', `${file} includes a script this test does not read`);
  }
  return found;
};

// The uninstaller of the VEAcom that is replaced ends every program that runs from its folder. An installer there has
// to stop first, in a section of its own: the template skips customCheckAppRunning in an elevated all-users install.
it('stops an installer that lies in the folder of an installed VEAcom', () => {
  const code = [...installerScripts(require('../electron-builder.release.cjs').nsis.include).values()].join('\n');
  const header = /^\s*!macro\s+customHeader\s*$([\s\S]*?)^\s*!macroend\s*$/m.exec(code)?.[1] ?? '';
  const section = /^\s*Section\s.*$([\s\S]*?)^\s*SectionEnd\s*$/m.exec(header)?.[1] ?? '';
  assert.match(section, /StrCpy \$R1 \$INSTDIR/);
  for (const root of ['HKCU', 'HKLM']) assert.match(section, new RegExp(`ReadRegStr \\$R1 ${root} "\\$\\{INSTALL_REGISTRY_KEY\\}" InstallLocation`));
  assert.equal(section.match(/Call veacomInstallerIn/g)?.length, 3);
  assert.equal(section.match(/MessageBox .* \/SD IDOK$/gm)?.length, 2);
  assert.match(section, /SetErrorLevel 2\s+Quit/);
});

// electron-builder's own check for a running app starts PowerShell, or cmd with tasklist, findstr and taskkill, at
// every install and uninstall. It uses the included script's customCheckAppRunning in its place when there is one.
// tools/check-windows-package.ps1 records what the built installer and uninstaller start.
it('has the Windows installer find a running VEAcom itself, without starting a program', () => {
  const scripts = installerScripts(require('../electron-builder.release.cjs').nsis.include);
  assert.equal([...scripts.values()].join('\n').match(/^\s*!macro\s+customCheckAppRunning\s*$/gim)?.length, 1);
  for (const [file, code] of scripts) {
    assert.doesNotMatch(code, /\b(?:nsExec|ExecDos|ExecCmd)::|CreateProcess|ShellExecute|WinExec|StdUtils\.Exec|^\s*(?:Exec|ExecWait|ExecShell|ExecShellWait)\b/im, `${file} starts a program`);
    assert.doesNotMatch(code, /powershell|\bcmd\b|tasklist|taskkill|findstr/i, `${file} names a program the installer must not start`);
    // electron-builder's own macros for a running app are the ones that start those programs.
    assert.doesNotMatch(code, /\b(?:_?CHECK_APP_RUNNING|FIND_PROCESS|KILL_PROCESS)\b/, `${file} uses electron-builder's check for a running app`);
  }
});
