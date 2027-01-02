// Builds the Windows installer or the Linux package (.deb), for the system and the
// processor it runs on: node installer/build.js
// Needs Node.js 22 and Rust, and Inno Setup 6 on Windows or libwebkit2gtk-4.1-dev on
// Linux. The Node.js that runs this script is the one that gets bundled, so it always
// matches the native packages.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repo = path.join(__dirname, '..');
const stage = path.join(__dirname, 'stage');
const isWindows = process.platform === 'win32';
// The folder Node.js was installed in, which has another layout on each system.
const nodeDir = path.join(path.dirname(fs.realpathSync(process.execPath)), isWindows ? '.' : '..');
const npmDir = isWindows ? 'node_modules/npm' : 'lib/node_modules/npm';
const nodeFiles = isWindows
  ? ['node.exe', 'LICENSE', 'npm', 'npm.cmd', 'npx', 'npx.cmd', npmDir]
  : ['bin/node', 'LICENSE', 'bin/npm', 'bin/npx', npmDir];
const npm = path.join(nodeDir, npmDir, 'bin', 'npm-cli.js');
const { version } = require('../backend-node/package.json');

const ISCC = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, path.join(process.env.LOCALAPPDATA ?? '', 'Programs')]
  .map((dir) => path.join(dir ?? '', 'Inno Setup 6', 'ISCC.exe'))
  .find((file) => fs.existsSync(file));

// Only useful to debug or to compile against a package, and 40% of its size.
const DEV_FILES = /\.(map|d\.[cm]?ts)$/;

function run(cwd, ...args) {
  execFileSync(process.execPath, args, { cwd: path.join(repo, cwd), stdio: 'inherit' });
}

function copy(from, to) {
  fs.cpSync(path.join(repo, from), path.join(stage, to ?? from), { recursive: true });
}

function build() {
  run('frontend-svelte', npm, 'ci');
  run('frontend-svelte', npm, 'run', 'build');
  run('backend-node', npm, 'run', 'install:light');
  fs.rmSync(path.join(repo, 'backend-node', 'dist'), { recursive: true, force: true });
  run('backend-node', path.join('node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json');
  execFileSync('cargo', ['build', '--release', '--features', 'tauri/custom-protocol'], { cwd: path.join(repo, 'desktop'), stdio: 'inherit' });
}

function fillStage() {
  fs.rmSync(stage, { recursive: true, force: true });
  if (isWindows) copy('desktop/target/release/ruche-agent-desktop.exe', 'Ruche Agent.exe');
  else copy('desktop/target/release/ruche-agent-desktop', 'ruche-agent');
  copy('LICENSE');
  copy('skills');
  copy('frontend-svelte/build');
  copy('frontend-svelte/static/locales');
  copy('backend-node/dist');
  copy('backend-node/agent/subagents/office/templates');
  copy('backend-node/.env.example', 'backend-node/.env');
  for (const file of ['package.json', 'package-lock.json', 'scripts/install-light.js']) copy(`backend-node/${file}`);
  run('installer/stage/backend-node', npm, 'run', 'install:light', '--', '--omit=dev');

  for (const file of nodeFiles) {
    fs.cpSync(path.join(nodeDir, file), path.join(stage, 'node', file), { recursive: true, verbatimSymlinks: true });
  }
  for (const file of fs.readdirSync(path.join(stage, 'backend-node', 'node_modules'), { recursive: true })) {
    if (DEV_FILES.test(file)) fs.rmSync(path.join(stage, 'backend-node', 'node_modules', file), { recursive: true, force: true });
  }
}

function makeWindowsInstaller() {
  execFileSync(ISCC, ['/Qp', `/DAppVersion=${version}`, path.join(__dirname, 'ruche-agent.iss')], { stdio: 'inherit' });
}

function makeLinuxPackage() {
  const arch = execFileSync('dpkg', ['--print-architecture'], { encoding: 'utf8' }).trim();
  const root = path.join(__dirname, 'deb');
  const at = (file) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  };
  fs.rmSync(root, { recursive: true, force: true });
  fs.renameSync(stage, at('opt/ruche-agent'));
  fs.symlinkSync('/opt/ruche-agent/ruche-agent', at('usr/bin/ruche-agent'));
  fs.copyFileSync(path.join(__dirname, 'ruche-agent.desktop'), at('usr/share/applications/ruche-agent.desktop'));
  fs.copyFileSync(path.join(repo, 'desktop', 'ui', 'logo.png'), at('usr/share/icons/hicolor/256x256/apps/ruche-agent.png'));
  const size = execFileSync('du', ['-sk', root], { encoding: 'utf8' }).split('\t')[0];
  const control = fs.readFileSync(path.join(__dirname, 'control'), 'utf8');
  fs.writeFileSync(at('DEBIAN/control'), control.replace('$VERSION', version).replace('$ARCH', arch).replace('$SIZE', size));
  // Whatever the settings of the computer that builds it, everyone can read the files.
  execFileSync('chmod', ['-R', 'u=rwX,go=rX', root]);
  const file = path.join(__dirname, 'output', `RucheAgent-${version}-${arch}.deb`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', root, file], { stdio: 'inherit' });
}

if (isWindows ? !ISCC : process.platform !== 'linux') {
  console.error('This needs Linux, or Windows with Inno Setup 6 (https://jrsoftware.org/isdl.php).');
  process.exit(1);
}
build();
fillStage();
if (isWindows) makeWindowsInstaller();
else makeLinuxPackage();
