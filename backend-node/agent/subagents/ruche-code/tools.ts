import fs from 'fs/promises';
import * as fsSync from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { shellInvocation } from '../../platform';
import { protectCommand, protectionHint } from '../../command-protection';
import { DEFAULT_SANDBOX_IMAGE, isIsolationOn, runInContainer, runIsolatedCommand } from '../../sandbox';
import { getSecretsEnv } from '../../../secrets/service';
import { buildCommandEnv, withheldSecretsHint } from '../../../secrets/command-env';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const GUI_POPUP_PATTERN = /\b(MessageBox|Show-?Dialog|\[System\.Windows\.Forms\.MessageBox\])\b/i;

async function toolReadFile(args: Record<string, unknown>): Promise<string> {
  const filePath = typeof args.path === 'string' ? args.path.trim() : '';
  if (!filePath) return 'Refused: path is empty.';
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (e) {
    return `Error: cannot read ${filePath} -- ${errText(e)}`;
  }
  const lines = content.split('\n');
  const offset = typeof args.offset === 'number' && args.offset > 0 ? args.offset : 1;
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : lines.length;
  const start = offset - 1;
  const end = Math.min(start + limit, lines.length);
  const numbered = lines
    .slice(start, end)
    .map((l, i) => `${start + i + 1}\t${l}`)
    .join('\n');
  const suffix = end < lines.length ? `\n[... ${lines.length - end} more lines -- pass offset:${end + 1} to continue]` : '';
  return (numbered || '(empty file)') + suffix;
}

async function toolWriteFile(args: Record<string, unknown>): Promise<string> {
  const filePath = typeof args.path === 'string' ? args.path.trim() : '';
  const content = typeof args.content === 'string' ? args.content : '';
  if (!filePath) return 'Refused: path is empty.';
  let existed = true;
  try {
    await fs.access(filePath);
  } catch {
    existed = false;
  }
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf8');
  } catch (e) {
    return `Error: could not write ${filePath} -- ${errText(e)}`;
  }
  return `${existed ? 'Overwrote' : 'Created'} ${filePath} (${content.length} characters).`;
}

async function toolEditFile(args: Record<string, unknown>): Promise<string> {
  const filePath = typeof args.path === 'string' ? args.path.trim() : '';
  const oldString = typeof args.old_string === 'string' ? args.old_string : '';
  const newString = typeof args.new_string === 'string' ? args.new_string : '';
  const replaceAll = args.replace_all === true;
  if (!filePath) return 'Refused: path is empty.';
  if (!oldString) return 'Refused: old_string is empty -- use code_write_file to create/overwrite a whole file instead.';
  if (oldString === newString) return 'Refused: old_string and new_string are identical -- nothing to change.';
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (e) {
    return `Error: cannot read ${filePath} -- ${errText(e)}`;
  }
  const count = content.split(oldString).length - 1;
  if (count === 0) {
    return `Refused: old_string not found in ${filePath} -- read the file first with code_read_file to copy the exact current text (whitespace/indentation must match exactly).`;
  }
  if (count > 1 && !replaceAll) {
    return `Refused: old_string appears ${count} times in ${filePath} -- either include more surrounding context to make it unique, or pass replace_all: true to change every occurrence.`;
  }
  const updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString);
  try {
    await fs.writeFile(filePath, updated, 'utf8');
  } catch (e) {
    return `Error: could not write ${filePath} -- ${errText(e)}`;
  }
  return `Edited ${filePath} (${count} occurrence${count > 1 ? 's' : ''} replaced).`;
}

function shouldExcludePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return /(^|\/)(node_modules|\.git|dist|build|\.next|__pycache__)(\/|$)/.test(normalized);
}

async function toolGlob(args: Record<string, unknown>, workspaceDir: string): Promise<string> {
  const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
  const cwd = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : workspaceDir;
  if (!pattern) return 'Refused: pattern is empty.';
  let matches: string[];
  try {
    matches = Array.from(fsSync.globSync(pattern, { cwd, exclude: (p: string) => shouldExcludePath(p) }));
  } catch (e) {
    return `Error: invalid glob pattern -- ${errText(e)}`;
  }
  if (matches.length === 0) return `No files matched "${pattern}" under ${cwd}.`;
  // Newest-first (matches this app's own Glob tool convention), so a recent
  // file the person is actively working on surfaces first if the list is
  // long enough to get truncated below.
  const withStats = matches.map((m) => {
    const full = path.join(cwd, m);
    let mtime = 0;
    try {
      mtime = fsSync.statSync(full).mtimeMs;
    } catch {
      /* race: deleted between glob and stat -- keep it, just unsorted */
    }
    return { full, mtime };
  });
  withStats.sort((a, b) => b.mtime - a.mtime);
  const MAX = 200;
  const list = withStats.slice(0, MAX).map((w) => w.full);
  const suffix = withStats.length > MAX ? `\n[...${withStats.length - MAX} more matches not shown, narrow the pattern]` : '';
  return list.join('\n') + suffix;
}

async function toolGrep(args: Record<string, unknown>, workspaceDir: string): Promise<string> {
  const rawPattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!rawPattern) return 'Refused: pattern is empty.';
  const cwd = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : workspaceDir;
  const globFilter = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : '**/*';
  const outputMode = typeof args.output_mode === 'string' ? args.output_mode : 'files_with_matches';
  const ignoreCase = args.ignore_case === true;
  let re: RegExp;
  try {
    re = new RegExp(rawPattern, ignoreCase ? 'i' : '');
  } catch (e) {
    return `Error: invalid regex pattern -- ${errText(e)}`;
  }
  let candidates: string[];
  try {
    candidates = Array.from(fsSync.globSync(globFilter, { cwd, exclude: (p: string) => shouldExcludePath(p) }));
  } catch (e) {
    return `Error: invalid glob filter -- ${errText(e)}`;
  }
  const MAX_FILES_SCANNED = 3000;
  const filesWithMatches: string[] = [];
  const contentLines: string[] = [];
  let totalMatches = 0;
  for (const rel of candidates.slice(0, MAX_FILES_SCANNED)) {
    const full = path.join(cwd, rel);
    let text: string;
    try {
      const stat = fsSync.statSync(full);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) continue;
      text = await fs.readFile(full, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    let fileHasMatch = false;
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        fileHasMatch = true;
        totalMatches++;
        if (outputMode === 'content' && contentLines.length < 300) {
          contentLines.push(`${full}:${i + 1}:${lines[i]}`);
        }
      }
      re.lastIndex = 0;
    }
    if (fileHasMatch) filesWithMatches.push(full);
    if (filesWithMatches.length >= 500) break;
  }
  if (outputMode === 'count') {
    return totalMatches === 0 ? `No matches for "${rawPattern}".` : `${totalMatches} match(es) across ${filesWithMatches.length} file(s).`;
  }
  if (outputMode === 'content') {
    return contentLines.length === 0 ? `No matches for "${rawPattern}".` : contentLines.join('\n');
  }
  return filesWithMatches.length === 0 ? `No matches for "${rawPattern}".` : filesWithMatches.join('\n');
}

async function toolRunCommand(args: Record<string, unknown>, workspaceDir: string, abortSignal?: AbortSignal): Promise<string> {
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) return 'Refused: command is empty.';
  if (GUI_POPUP_PATTERN.test(command)) {
    return "Refused: this command would pop up a native GUI dialog on the user's screen -- never do this. Report progress in your normal reply text instead.";
  }
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? path.resolve(workspaceDir, args.cwd.trim()) : workspaceDir;
  const requestedTimeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(requestedTimeout, 1000), MAX_TIMEOUT_MS);
  const { env, withheld } = buildCommandEnv(command, args.secrets, getSecretsEnv());

  if (isIsolationOn()) {
    return runIsolatedCommand({
      command, projectDir: cwd, network: args.allow_network === true, timeoutMs, env, signal: abortSignal,
      secretNames: Object.keys(getSecretsEnv()).filter((name) => !withheld.includes(name))
    });
  }
  const shell = await protectCommand({
    shell: shellInvocation(command), command, cwd, workspaceDir, env, fullAccess: args.full_access === true
  });

  return new Promise<string>((resolve) => {
    execFile(
      shell.file,
      shell.args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
        env: shell.env
      },
      (error, stdout, stderr) => {
        const out = [stdout?.trim(), stderr?.trim()].filter(Boolean).join('\n');
        if (error?.killed) {
          resolve(`[exit code: timeout] Command timed out after ${Math.round(timeoutMs / 1000)}s and was terminated.\n${out}`);
          return;
        }
        const exitCode = typeof error?.code === 'number' ? error.code : error ? 1 : 0;
        const hint = (exitCode === 0 ? '' : withheldSecretsHint(out, withheld)) + protectionHint(shell, out);
        resolve(`[exit code: ${exitCode}]\n${out || '(no output)'}${hint}`);
      }
    );
  });
}

// Real gap this closes: code_run_command runs directly on the user's real
// machine -- a real, already-materialized incident this session involved
// the (separate) main agent's own execute_command force-killing Office
// processes and deleting a real user file. Explicit user decision after
// discussion: a simple recommendation (prefer this tool when a command's
// effect is uncertain/risky/experimental) rather than a hard-coded pattern
// blocklist -- the project's own prior finding is that a blocklist gives
// false confidence more than real safety (see the Database agent's own
// documented stance). The project mount is READ-ONLY (`:ro`) -- the whole
// point is that whatever the command does inside the container, the real
// files on disk cannot be touched, not even by an accident inside the
// sandbox; anything the command needs to persist has to be reported back
// in its own output, not written back to the real project automatically.
async function toolSandboxRunCommand(args: Record<string, unknown>, workspaceDir: string, abortSignal?: AbortSignal): Promise<string> {
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) return 'Refused: command is empty.';
  const cwd = typeof args.project_path === 'string' && args.project_path.trim() ? args.project_path.trim() : workspaceDir;
  const image = typeof args.image === 'string' && args.image.trim() ? args.image.trim() : DEFAULT_SANDBOX_IMAGE;
  const requestedTimeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(requestedTimeout, 1000), MAX_TIMEOUT_MS);

  if (!fsSync.existsSync(cwd)) {
    return `Error: project_path does not exist -- ${cwd}`;
  }

  const result = await runInContainer({
    command, projectDir: cwd, image, network: args.allow_network === true, writable: false, timeoutMs, signal: abortSignal
  });
  if (!result.ran) {
    return (
      `Error: the sandbox could not run this: ${result.problem}. Fall back to code_run_command if the command is safe ` +
      'to run directly, or ask the person to start Docker.'
    );
  }
  if (result.timedOut) {
    return `[exit code: timeout] Sandboxed command timed out after ${Math.round(timeoutMs / 1000)}s and was terminated (the container was still auto-removed).\n${result.out}`;
  }
  return `[exit code: ${result.code}] (ran inside a disposable, read-only-mounted "${image}" container -- the real project files were never at risk)\n${result.out || '(no output)'}`;
}

export async function runRucheCodeAppTool(name: string, args: Record<string, unknown>, workspaceDir: string, abortSignal?: AbortSignal): Promise<string> {
  try {
    switch (name) {
      case 'code_read_file':
        return await toolReadFile(args);
      case 'code_write_file':
        return await toolWriteFile(args);
      case 'code_edit_file':
        return await toolEditFile(args);
      case 'code_glob':
        return await toolGlob(args, workspaceDir);
      case 'code_grep':
        return await toolGrep(args, workspaceDir);
      case 'code_run_command':
        return await toolRunCommand(args, workspaceDir, abortSignal);
      case 'sandbox_run_command':
        return await toolSandboxRunCommand(args, workspaceDir, abortSignal);
      default:
        return `Refused: unknown code tool "${name}".`;
    }
  } catch (e) {
    return `Error: ${errText(e)}`;
  }
}
