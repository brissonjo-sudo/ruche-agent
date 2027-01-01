// Light install: everything except the embedded AI packages declared in
// optionalDependencies. `npm install --omit=optional` alone is not enough: it
// also drops the prebuilt binaries these libraries need, because each of them
// declares its own platform packages as optional too. The backend then crashes
// at startup. Asking for those binaries by name keeps them.
const { execFileSync } = require('child_process');
const path = require('path');

const NEEDS_BINARIES = ['sharp', '@napi-rs/canvas'];

const root = path.join(__dirname, '..');
const { packages } = require('../package-lock.json');
// The lock file does not record which C library a Linux binary targets, only
// its name does.
const isMusl = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;

const binaries = new Map();
function collect(name) {
  for (const dep of Object.keys(packages[`node_modules/${name}`]?.optionalDependencies ?? {})) {
    const entry = packages[`node_modules/${dep}`];
    const matches =
      entry?.os?.includes(process.platform) &&
      entry.cpu?.includes(process.arch) &&
      (process.platform !== 'linux' || dep.includes('musl') === isMusl);
    if (!matches || binaries.has(dep)) continue;
    binaries.set(dep, `${dep}@${entry.version}`);
    collect(dep);
  }
}
NEEDS_BINARIES.forEach(collect);

if (!process.env.npm_execpath) {
  console.error('Run this with: npm run install:light');
  process.exit(1);
}
execFileSync(process.execPath, [process.env.npm_execpath, 'install', '--omit=optional', '--no-save', ...process.argv.slice(2), ...binaries.values()], {
  cwd: root,
  stdio: 'inherit'
});
