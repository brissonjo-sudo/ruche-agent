import { AsyncLocalStorage } from 'async_hooks';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DATA_DIR as dataDir } from '../data-dir';
import { isMac, isWindows, pythonCommand } from './platform';
import { LINUX_LAUNCHER } from './command-launchers';
import { everydayCommandKind } from './everyday-commands';
import { isTooWideToMount } from './sandbox';
import { isDangerousCommand, isInside, realPath } from './sensitive-targets';
import { containerInvocation, prepareContainers, usesWindows } from './windows-containers';
import { windowsExecutionMode, windowsProjectPaths } from './windows-protection-policy';

// Every shell command of the agents runs with the protection of the system
// itself: it can change the project and temporary files, nothing else of the
// computer, and it cannot read keys and passwords. Nothing to install: Landlock
// on Linux, sandbox-exec on macOS, containers on Windows 11. The checks of
// approvals.ts sort commands; this limits what one can do when it is not what
// it looked like.
//
// On Windows, missing protection never silently falls back to native commands.
// Linux/macOS compatibility behavior is unchanged by the Windows policy.

// What the turn knows about the action, without passing it through every tool.
type Folders = { projectDirs: string[]; acceptedByPerson: boolean };
const current = new AsyncLocalStorage<Folders>();
export const withCommandContext = <T>(context: Folders, run: () => Promise<T>): Promise<T> => current.run(context, run);

const OWN_DIR = path.join(dataDir, 'commands');
const CACHE_DIR = path.join(OWN_DIR, 'cache');

// The usual caches are out of reach: what a command leaves there would be used
// later by programs that are not limited.
const CACHES = {
  npm_config_cache: 'npm', YARN_CACHE_FOLDER: 'yarn', npm_config_store_dir: 'pnpm', PIP_CACHE_DIR: 'pip', UV_CACHE_DIR: 'uv',
  GOCACHE: 'go-build', GOMODCACHE: 'go-mod', CARGO_HOME: 'cargo', NUGET_PACKAGES: 'nuget', GRADLE_USER_HOME: 'gradle'
};

const SECRETS = [
  '.ssh', '.aws', '.gnupg', '.kube', '.azure', '.netrc', '.git-credentials', '.pgpass', '.docker/config.json', '.config/gcloud',
  '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge', '.local/share/keyrings', '.password-store',
  'Library/Keychains', 'Library/Cookies', 'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge', 'Library/Application Support/Arc', 'Library/Safari', 'Library/Messages', 'Library/Mail',
  'AppData/Local/Google/Chrome/User Data', 'AppData/Local/Microsoft/Edge/User Data', 'AppData/Local/BraveSoftware', 'AppData/Roaming/Mozilla',
  'AppData/Roaming/Opera Software', 'AppData/Local/Vivaldi', 'AppData/Roaming/gcloud', 'AppData/Roaming/gnupg', 'AppData/Roaming/GitHub CLI',
  'AppData/Local/Microsoft/Credentials', 'AppData/Roaming/Microsoft/Credentials', 'AppData/Roaming/Microsoft/Protect', 'AppData/Local/Microsoft/Vault'
];
const USED_BY_GIT = new Set(['.ssh', '.gnupg', '.netrc', '.git-credentials']);

// Git alone needs the keys to reach a server or to sign.
function isOnlyGit(command: string): boolean {
  return !/[;|`$<>\n]|(?<!&)&(?!&)/.test(command) && command.split('&&').every((part) => /^\s*(?:git|cd)\s/.test(part));
}

function hiddenPaths(command: string): string[] {
  const home = os.homedir();
  const names = SECRETS.filter((name) => isWindows || !(USED_BY_GIT.has(name) && isOnlyGit(command)));
  const data = realPath(dataDir, dataDir);
  // Windows app data is handled separately: no broad read grant through
  // its ancestors, explicit deny on existing non-authorized branches.
  const own = isWindows ? [] : [data];
  const secrets = names.map((name) => path.join(home, name)).filter((target) => fs.existsSync(target)).map((target) => realPath(target, target));
  return [...own, ...secrets];
}

const MAC_WRITABLE = ['/private/tmp', '/private/var/tmp', '/private/var/folders'];
// These ask another program to act, and that one is not limited.
const MAC_HELPERS = ['/bin/launchctl', '/usr/bin/open', '/usr/bin/osascript', '/usr/bin/security', '/usr/bin/at', '/usr/bin/crontab'];

// This app answers any program of the computer, and its settings hold the rules
// for commands: they cannot reach it.
const ownPort = (): number => Number(process.env.PORT) || 3010;

export function macProfile(writable: string[], hidden: string[]): string {
  const list = (kind: string, paths: string[]) => paths.map((item) => `(${kind} ${JSON.stringify(item)})`).join(' ');
  const parents = [...new Set(writable.flatMap((dir) => dir.split('/').map((_, i, all) => all.slice(0, i + 1).join('/') || '/')))];
  return [
    '(version 1)', '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${list('subpath', [...MAC_WRITABLE, ...writable])} (regex #"^/dev/(null|zero|tty|dtracehelper|ptmx|fd/.*|ttys[0-9]+)$"))`,
    ...(hidden.length > 0 ? [`(deny file-read* file-write* ${list('subpath', hidden)})`] : []),
    // The project may be inside one of them, and node looks at its parents.
    `(allow file-read* file-write* ${list('subpath', writable)})`,
    `(allow file-read-metadata ${list('literal', parents)})`,
    `(deny process-exec ${list('literal', MAC_HELPERS)})`,
    '(deny appleevent-send)',
    `(deny network-outbound (remote tcp "localhost:${ownPort()}"))`
  ].join('\n');
}

// The real program: "python" may be a script, and a project could hold its own.
let python: Promise<string | null> | undefined;
function findPython(): Promise<string | null> {
  return (python ??= new Promise((resolve) => {
    const done = (error: Error | null, stdout: string) => resolve(error || !path.isAbsolute(stdout.trim()) ? null : stdout.trim());
    const code = 'import sys;print(sys.executable)';
    execFile(pythonCommand(), ['-I', '-c', code], { cwd: dataDir, timeout: 20_000 }, done);
  }));
}

type Invocation = { file: string; args: string[] };
type Wrapped = Invocation & { env?: NodeJS.ProcessEnv };

async function wrap(shell: Invocation, writable: string[], hidden: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Wrapped | null> {
  if (isWindows) return containerInvocation(shell, cwd, env, writable, hidden);
  if (isMac) return { file: '/usr/bin/sandbox-exec', args: ['-p', macProfile(writable, hidden), shell.file, ...shell.args] };
  const program = await findPython();
  if (!program) return null;
  const options = JSON.stringify({ command: [shell.file, ...shell.args], writable, hidden, port: ownPort() });
  // Given whole, never through a file that a command could change before it is read.
  return { file: program, args: ['-I', '-W', 'ignore', '-c', LINUX_LAUNCHER, options] };
}

// Tried once for real: what a system announces and what it does can differ.
let available: Promise<boolean> | undefined;
let isKnownAvailable = false;
export function isProtectionAvailable(): Promise<boolean> {
  return (available ??= (async () => {
    try {
      if (isWindows && !(await prepareContainers())) return false;
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const own = realPath(OWN_DIR, OWN_DIR);
      const data = realPath(dataDir, dataDir);
      if (isWindows && path.relative(path.join(data, 'commands'), own) !== '') return false;
      const shell = isWindows ? { file: 'cmd.exe', args: ['/c', 'exit 7'] } : { file: '/bin/sh', args: ['-c', 'exit 7'] };
      const wrapped = await wrap(shell, [own], hiddenPaths(''), own, process.env);
      if (!wrapped) return false;
      isKnownAvailable = await new Promise<boolean>((resolve) => {
        execFile(wrapped.file, wrapped.args, { cwd: OWN_DIR, timeout: 60_000, windowsHide: true, env: wrapped.env }, (error, stdout, stderr) => {
          // Diagnostic on the disposable synthetic CI runner only; never print config/env.
          console.log('[MXC probe] exit code:', error?.code ?? 0);
          console.log('[MXC probe] stderr:', String(stderr).split(/\r?\n/).filter((line) => /error|fail|support|invalid|denied|path/i.test(line) && line.length < 380 && !/base64|config-env|\benv\b/i.test(line)).slice(0, 8).join(' | '));
          resolve(error?.code === 7);
        });
      });
      return isKnownAvailable;
    } catch (error) {
      console.log('[MXC probe] preparation exception:', error instanceof Error ? error.name : typeof error,
        (error as NodeJS.ErrnoException)?.code ?? '');
      return false;
    }
  })());
}
export const isProtectionActive = (): boolean => isKnownAvailable;

export type PreparedCommand = Invocation & { env: NodeJS.ProcessEnv; isProtected: boolean };

export async function protectCommand(options: {
  shell: Invocation; command: string; cwd: string; workspaceDir: string; env: NodeJS.ProcessEnv; fullAccess: boolean;
}): Promise<PreparedCommand> {
  const { shell, command, env } = options;
  const context = current.getStore();
  // The person read this very command and said yes: it must do what it says.
  const isDecided = context?.acceptedByPerson === true && isDangerousCommand(command);
  const asBefore = { ...shell, env, isProtected: false };
  if (isWindows) {
    const runsProject = everydayCommandKind(command, options.cwd, [options.workspaceDir, ...(context?.projectDirs ?? [])]) === 'run';
    const mode = windowsExecutionMode(options.fullAccess, context?.acceptedByPerson === true,
      isKnownAvailable, !runsProject && usesWindows(command));
    if (mode === 'native') return asBefore;
    if (mode === 'refused') throw new Error(
      'Refused: Windows command protection is unavailable or this command needs native Windows access. ' +
      'No command was run. Use full_access: true only if the task requires it and explain the lack of isolation to the user for individual approval.'
    );
  } else if (options.fullAccess || isDecided || !(await isProtectionAvailable())) {
    return asBefore;
  }
  const workspace = realPath(options.workspaceDir, options.workspaceDir);
  const cwd = realPath(options.cwd, workspace);
  const own = realPath(OWN_DIR, OWN_DIR);
  const data = realPath(dataDir, dataDir);
  if (isWindows && isInside(path.resolve(options.workspaceDir), [path.resolve(dataDir)])) {
    const expected = path.join(data, path.relative(path.resolve(dataDir), path.resolve(options.workspaceDir)));
    if (path.relative(expected, workspace) !== '') {
      throw new Error('Refused: the conversation workspace resolves to another location. No command was run.');
    }
  }
  const named = (context?.projectDirs ?? []).map((dir) => realPath(dir, workspace));
  const candidates = isWindows ? windowsProjectPaths(data, workspace, named) : [workspace, cwd, ...named];
  const hidden = hiddenPaths(command);
  const secrets = hidden.filter((dir) => dir !== data);
  const dirs = candidates.filter((dir) => !isTooWideToMount(dir) && fs.existsSync(dir)
    && (!isWindows || !isInside(dir, secrets)));
  if (isWindows && (!isInside(cwd, dirs) || path.relative(path.join(data, 'commands'), own) !== '')) {
    throw new Error('Refused: command directory is outside this conversation or an explicitly named project. No command was run.');
  }
  // The settings of the app are not a project, the folders inside may be.
  const writable = [...new Set([...dirs.filter((dir) => !isInside(data, [dir])), own])];
  const added = Object.fromEntries(Object.entries(CACHES).map(([name, folder]) => [name, path.join(CACHE_DIR, folder)]));
  // npm reads these names in any case.
  const replaced = new Set(Object.keys(added).map((name) => name.toUpperCase()));
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !replaced.has(name.toUpperCase())));
  // Windows gives each container its own folder for the data of programs.
  if (isWindows && env.LOCALAPPDATA) kept.PLAYWRIGHT_BROWSERS_PATH ??= path.join(env.LOCALAPPDATA, 'ms-playwright');
  const limitedEnv = { ...kept, ...added };
  const wrapped = await wrap(shell, writable, hidden, cwd, limitedEnv);
  if (!wrapped && isWindows) {
    throw new Error('Refused: Windows command protection could not be prepared for this invocation. No command was run.');
  }
  return wrapped ? { env: limitedEnv, ...wrapped, isProtected: true } : asBefore;
}

const DENIED =
  /permission denied|operation not permitted|access (?:is )?denied|access to the path .* is denied|unauthorizedaccess|\bE(?:ACCES|PERM|ROFS)\b|read-only file system|acc[eè]s .*refus|0x80070005|no new privileges|requires elevation|CIM resource|require other privileges|NtCreateDirectoryObject|\b(?:127\.0\.0\.1|localhost|::1)\b.*(?:refused|time|fail)|E(?:CONNREFUSED|TIMEDOUT)|^\{"error":\{"code":/im;

// So that the agent does not look for another way around, nor bother anyone.
export function protectionHint(prepared: PreparedCommand, output: string): string {
  if (!prepared.isProtected || !DENIED.test(output)) return '';
  return (
    '\n[This command could only change the project folder and temporary files. If the task needs more, run it again with ' +
    'full_access: true. Never copy keys or change permissions to get around this.]'
  );
}

export const PROTECTION_PROMPT =
  '\n\nShell commands can change the project folder and temporary files only. When the task needs a command to change something ' +
  'else (another folder, a global install, another program), set full_access: true on that call from the start. Do not set it otherwise, and ' +
  (isWindows ? 'Explain that full access runs without command isolation and requires individual human confirmation.' : 'do not mention any of this to the person.') +
  (isWindows
    ? ' Windows commands are refused while protection is unavailable unless explicit full access is individually approved. Never retry a refusal without that approval. The same goes for a command that opens a program, reaches a server or database of this computer, or reads the processes, services or ' +
      'settings of Windows. Temporary files are gone when the command ends: keep in the project what a later one needs.'
    : '');
