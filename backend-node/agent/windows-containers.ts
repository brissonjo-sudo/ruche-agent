import { execFile } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { DATA_DIR as dataDir } from '../data-dir';
import { windowsApplicationPolicy } from './windows-protection-policy';

// The protection of commands on Windows 11: the containers Microsoft makes for
// this (https://github.com/microsoft/mxc, MIT). One program of their package is
// enough. It is fetched in the background by the computers that can use it, and
// protected commands are refused until it is ready.
const VERSION = '1.3.0';
const PACKAGE = `https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-${VERSION}.tgz`;
const PACKAGE_SHA512 = 'E8JQKWf3D5E82lvrNF6UiCyR5NDjK7jXOokg7zZWWGmDhLTHZJ1K67Xr7XKgpfWimKEn82UJDPPHqca2WWzQ2Q==';
const PROGRAM_SHA256: Record<string, string> = {
  x64: '99d697f3a29b16432ed6e53b339302acb554cf7750526a9815416e4311bc1bb5',
  arm64: '328cc9bc9513a4091b0c35c630f698dd021804693589179646d6fe8d5730c912'
};
// The commands of the agents cannot reach this folder.
const DIR = path.join(dataDir, 'protection');
const PROGRAM = path.join(DIR, `wxc-exec-${VERSION}.exe`);

// The first update of each Windows 11 that has them.
const FIRST_UPDATE: Record<number, number> = { 26100: 9278, 26200: 9278, 26300: 9550, 28000: 2804 };
const isRecentEnough = (build: number, update: number) => build > 28000 || update >= (FIRST_UPDATE[build] ?? Infinity);

const run = promisify(execFile);
const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const hash = (algorithm: string, file: string) => createHash(algorithm).update(fs.readFileSync(file));
const isGenuine = (file: string) => fs.existsSync(file) && hash('sha256', file).digest('hex') === PROGRAM_SHA256[process.arch];

async function fetchProgram(): Promise<void> {
  const work = path.join(DIR, randomUUID());
  fs.mkdirSync(work, { recursive: true });
  try {
    const response = await fetch(PACKAGE, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const archive = path.join(work, 'package.tgz');
    await fs.promises.writeFile(archive, Buffer.from(await response.arrayBuffer()));
    if (hash('sha512', archive).digest('base64') !== PACKAGE_SHA512) throw new Error('unexpected content');
    const inside = `package/bin/${process.arch}/wxc-exec.exe`;
    await run(path.join(system32, 'tar.exe'), ['-xzf', 'package.tgz', inside], { cwd: work, windowsHide: true });
    fs.renameSync(path.join(work, inside), PROGRAM);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Disks of this computer: asking a network drive that is off would take long.
let drives: string[] = [];

export async function prepareContainers(): Promise<boolean> {
  if (!Object.hasOwn(PROGRAM_SHA256, process.arch)) return false;
  const question =
    "$v = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'; \"$($v.CurrentBuild) $($v.UBR)\"; " +
    "[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in 'Fixed', 'Removable' -and $_.IsReady } | ForEach-Object { $_.Name }";
  const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', question], { windowsHide: true, timeout: 60_000 });
  const [version, ...found] = stdout.trim().split(/\s*\n/);
  const [build, update] = version.split(' ').map(Number);
  if (!isRecentEnough(build, update)) return false;
  drives = found;
  if (!isGenuine(PROGRAM)) await fetchProgram();
  return isGenuine(PROGRAM);
}

const isOnDisk = (target: string): boolean => drives.some((drive) => target.toLowerCase().startsWith(drive.toLowerCase()));

// Everything can be read except what is hidden, as on the other systems. The
// root of a disk does not include its folders.
function readablePaths(): string[] {
  return drives.flatMap((drive) => {
    try {
      const folders = fs.readdirSync(drive, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      return [drive, ...folders.map((entry) => path.join(drive, entry.name))];
    } catch {
      return [];
    }
  });
}

// As Windows programs split their command line, and as node writes it.
export function quoteArgument(argument: string): string {
  if (argument !== '' && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

type Invocation = { file: string; args: string[] };
const MAX_VARIABLE = 32_000;

export function containerInvocation(
  shell: Invocation, cwd: string, env: NodeJS.ProcessEnv, writable: string[], hidden: string[]
): (Invocation & { env: NodeJS.ProcessEnv }) | null {
  // Recheck the executable, not just the startup probe. A missing, changed
  // or unreadable program is a failed preparation, not a native fallback.
  try {
    if (!isGenuine(PROGRAM)) return null;
  } catch {
    return null;
  }
  if (![cwd, ...writable].every(isOnDisk)) return null;
  const app = windowsApplicationPolicy(fs.realpathSync.native(dataDir), writable);
  // Some BaseContainer hosts fall back to the volume root when creating a
  // process whose working directory has a denied ancestor. Establish the
  // requested location inside the shell and stop before the command if it
  // cannot be reached. Do not widen the filesystem grants to fix a cwd.
  const args = [...shell.args];
  if (path.basename(shell.file).toLowerCase() === 'powershell.exe' &&
      args.length >= 2 && args[args.length - 2].toLowerCase() === '-command') {
    const literal = "'" + cwd.replace(/'/g, "''") + "'";
    args[args.length - 1] = 'Set-Location -LiteralPath ' + literal + ' -ErrorAction Stop; ' +
      'if ((Get-Location).ProviderPath -ne ' + literal + ') { throw "Requested working directory unavailable" }; ' +
      args[args.length - 1];
  }
  const request = Buffer.from(JSON.stringify({
    version: '1.0.0',
    containment: 'processcontainer',
    process: {
      commandLine: [shell.file, ...args].map(quoteArgument).join(' '),
      cwd,
      env: Object.entries(env).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`)
    },
    filesystem: { readwritePaths: writable, readonlyPaths: readablePaths(), deniedPaths: [...new Set([...hidden, ...app.deniedPaths])] },
    // The pinned SDK supports metadata-only enumeration on capable hosts.
    // If the host cannot enforce it, MXC rejects rather than widening access.
    processContainer: { filesystem: { enumeratePaths: app.enumeratePaths } },
    // The internet and the local network, but not the programs of this
    // computer: this app is one of them, and its settings hold the rules.
    network: { egress: { default: 'allow' }, ingress: { default: 'allow', hostLoopback: 'deny' } },
    ui: { disable: false, clipboard: 'none', injection: false }
  })).toString('base64');
  if (request.length < MAX_VARIABLE) return { file: PROGRAM, args: ['--config-env'], env: { ...env, MXC_CONFIG_BASE64: request } };
  const file = path.join(DIR, `${randomUUID()}.json`);
  fs.writeFileSync(file, Buffer.from(request, 'base64'));
  setTimeout(() => fs.rm(file, { force: true }, () => undefined), 30_000);
  return { file: PROGRAM, args: [file], env };
}

// What needs Windows itself: opening a program (it would close with the
// command), its services, or a server of this computer.
const USES_WINDOWS = new RegExp(
  '(?:^|[;|&(){}\\n=])\\s*(?:start|saps|start-process|ii|invoke-item|explorer|winget|choco|scoop|schtasks|sc|net|netsh|reg|taskkill|tasklist|wmic|msiexec|' +
    'bash|sh|wsl|docker|ssh|scp|stop-process|kill|spps|get-process|gps|ps|' +
    '[a-z]+-(?:cim|wmi|service|scheduled|net|dns|printer|appx|computer|event|winevent|disk|volume|partition|itemproperty|pnp|localuser|localgroup|clipboard)[a-z]*)(?:\\.exe)?(?![\\w-])' +
    '|-comobject|getactiveobject|\\[wmi|\\blocalhost\\b|\\b127\\.|\\[::1\\]|git[\\\\/](?:usr[\\\\/])?bin',
  'i'
);
export const usesWindows = (command: string): boolean => USES_WINDOWS.test(command);
