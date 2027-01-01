// Builds the Windows installer: node installer/build.js
// Needs Windows, Node.js 22, Rust and Inno Setup 6. The Node.js that runs this script
// is the one that gets bundled, so it always matches the native packages.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repo = path.join(__dirname, '..');
const stage = path.join(__dirname, 'stage');
const nodeDir = path.dirname(process.execPath);
const npm = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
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
  copy('desktop/target/release/ruche-agent-desktop.exe', 'Ruche Agent.exe');
  copy('LICENSE');
  copy('skills');
  copy('frontend-svelte/build');
  copy('frontend-svelte/static/locales');
  copy('backend-node/dist');
  copy('backend-node/agent/subagents/office/templates');
  copy('backend-node/.env.example', 'backend-node/.env');
  for (const file of ['package.json', 'package-lock.json', 'scripts/install-light.js']) copy(`backend-node/${file}`);
  run('installer/stage/backend-node', npm, 'run', 'install:light', '--', '--omit=dev');

  for (const file of ['node.exe', 'LICENSE', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'node_modules/npm']) {
    fs.cpSync(path.join(nodeDir, file), path.join(stage, 'node', file), { recursive: true });
  }
  for (const file of fs.readdirSync(path.join(stage, 'backend-node', 'node_modules'), { recursive: true })) {
    if (DEV_FILES.test(file)) fs.rmSync(path.join(stage, 'backend-node', 'node_modules', file), { recursive: true, force: true });
  }
}

if (process.platform !== 'win32' || !ISCC) {
  console.error('This needs Windows and Inno Setup 6 (https://jrsoftware.org/isdl.php).');
  process.exit(1);
}
build();
fillStage();
execFileSync(ISCC, ['/Qp', `/DAppVersion=${version}`, path.join(__dirname, 'ruche-agent.iss')], { stdio: 'inherit' });
