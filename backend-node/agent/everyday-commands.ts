import fs from 'fs';
import os from 'os';
import path from 'path';
import { gitStartsNothingHidden } from './git-safety';
import { isWindows } from './platform';
import { isTooWideToMount } from './sandbox';
import { isInside, namesSecretFile, realPath } from './sensitive-targets';

// Which commands an agent working on its own may run without asking: reading,
// building and testing inside the project, local git work. This is a list of
// what is known, never of what is forbidden: anything else asks.
//
// It sorts commands, it does not contain them: a project's own test script can
// do anything. That is what "isolate commands in Docker" is for.
//
// 'read' only looks at things or adds to the project; 'run' starts the
// project's own code, which the agent may have written itself.
export type Everyday = 'read' | 'run';

const PERSONAL_FOLDERS = new Set([
  'desktop', 'bureau', 'documents', 'downloads', 'téléchargements', 'pictures', 'images', 'music', 'musique',
  'videos', 'vidéos', 'movies', 'library', 'appdata', 'onedrive'
]);

function isProjectFolder(dir: string): boolean {
  if (isTooWideToMount(dir)) return false;
  const inHome = path.relative(os.homedir(), dir);
  const isOutsideHome = inHome.startsWith('..') || path.isAbsolute(inHome);
  return isOutsideHome || !(inHome.startsWith('.') || PERSONAL_FOLDERS.has(inHome.toLowerCase()));
}

// The folders the person wrote in their own messages. The agent cannot add to
// this list. Folder names may hold spaces, so the longest existing one wins.
export function foldersNamedIn(texts: string[]): string[] {
  const found = new Set<string>();
  const start = isWindows ? /(?<![\p{L}\p{N}])[a-z]:[\\/]/giu : /(?<![\p{L}\p{N}:/.~-])\/(?=[\p{L}\p{N}])/gu;
  for (const text of texts) {
    for (const match of text.matchAll(start)) {
      const line = text.slice(match.index, match.index + 400).split(/[\r\n"<>|?*`]/, 1)[0];
      for (let end = line.length; end > 1; end--) {
        if (end < line.length && !/[\s'),.;:!\]»]/.test(line[end])) continue;
        const dir = line.slice(0, end).trim();
        if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
        if (isProjectFolder(path.resolve(dir))) found.add(path.resolve(dir));
        break;
      }
    }
  }
  return [...found];
}

// Splits "a && b | c" into words. Null as soon as the shell could understand
// something else than what is read here.
function splitCommand(command: string): string[][] | null {
  // Variables, sub-commands, redirections, escapes, blocks, line breaks, and
  // characters PowerShell takes for quotes or dashes.
  if (!/^[\x20-\x7e\p{L}\p{M}\p{N}]*$/u.test(command) || /[$`(){}<>^%#]|--%/.test(command)) return null;
  if (!isWindows && command.includes('\\')) return null;
  const parts: string[][] = [[]];
  let word: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '"' || c === "'") {
      const end = command.indexOf(c, i + 1);
      if (end < 0) return null;
      word = (word ?? '') + command.slice(i + 1, end);
      i = end;
    } else if (c === ' ' || c === ';' || c === '|' || c === '&') {
      if (word !== null) parts[parts.length - 1].push(word);
      word = null;
      if (c === ' ') continue;
      const doubled = command[i + 1] === c;
      // A single & leaves a process behind, or calls a program in PowerShell.
      if ((c === '&' && !doubled) || (c === ';' && doubled)) return null;
      if (doubled) i++;
      parts.push([]);
    } else {
      word = (word ?? '') + c;
    }
  }
  if (word !== null) parts[parts.length - 1].push(word);
  return parts.every((part) => part.length > 0) ? parts : null;
}

// Every place the word can lead to must be in the project, links included:
// with or without what "cd" does before it, for Windows and for bash.
function leadsInside(item: string, cwds: string[], dirs: string[]): boolean {
  const realDirs = dirs.map((dir) => realPath(dir, dir));
  return cwds.every((cwd) => {
    if (!isInside(path.resolve(cwd, item), dirs)) return false;
    if (!/[*?[]/.test(item)) return [false, true].every((viaShell) => isInside(realPath(item, cwd, viaShell), realDirs));
    // "*.ts" can also match a link. Only in the last part, where it can be checked.
    const folder = path.dirname(path.resolve(cwd, item));
    if (/[*?[]/.test(path.dirname(item))) return false;
    try {
      return fs.readdirSync(folder, { withFileTypes: true }).every((entry) => !entry.isSymbolicLink() || isInside(realPath(entry.name, folder), realDirs));
    } catch {
      return !fs.existsSync(folder);
    }
  });
}

// Options can hide a path ("--out=C:\x", "-C/etc"), so every word is checked.
function staysInside(word: string, cwds: string[], dirs: string[]): boolean {
  if (word.startsWith('~')) return false;
  const option = /^-[^=:]*(?:[=:](.*))?$/.exec(word);
  if (option) {
    if (/[\\/]/.test(word.slice(0, word.length - (option[1]?.length ?? 0)))) return false;
    return option[1] === undefined || staysInside(option[1], cwds, dirs);
  }
  return word.split(',').every((item) => leadsInside(item, cwds, dirs));
}

const has = (words: string[], re: RegExp): boolean => words.some((word) => re.test(word));

const READERS = new Set([
  'ls', 'dir', 'pwd', 'cd', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'findstr', 'which', 'where.exe', 'echo', 'mkdir',
  'gci', 'gc', 'get-childitem', 'get-content', 'get-location', 'set-location', 'test-path', 'select-string', 'select-object',
  'measure-object', 'write-output'
]);
const PROJECT_TOOLS = new Set(['tsc', 'eslint', 'prettier', 'vitest', 'jest', 'svelte-check', 'pytest', 'ruff', 'mypy', 'black']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);
// A file of the project (.yarnrc, .pnpmfile.cjs, rust-toolchain.toml) can make
// these start a program, even for "yarn list" or "cargo --version".
const STARTS_PROJECT_CODE = new Set(['yarn', 'pnpm', 'cargo']);
const PACKAGE_OPTIONS = /^(?:-s|--(?:silent|no-audit|no-fund|legacy-peer-deps|prefer-offline|ignore-scripts|if-present|frozen-lockfile|workspaces|workspace=[\w@/-]+))$/;
// Scripts whose name says they reach further than the project.
const FAR_SCRIPT = /deploy|publish|release|push|upload|migrat|seed|reset|drop|clean|prod|eject/i;

function gitKind(words: string[]): Everyday | null {
  const [action, ...rest] = words;
  if (has(rest, /^--(?:ext-diff|output|upload-pack|exec|open)/)) return null;
  // Ignored files can hold a nested repository.
  if (action === 'add' && has(rest, /^(?:--forc?e?|-[a-zA-Z]*f)/)) return null;
  switch (action) {
    case 'status': case 'log': case 'diff': case 'show': case 'blame': case 'ls-files': case 'rev-parse': case 'describe':
    case 'add': case 'init':
      return 'read';
    case 'commit':
      return has(rest, /^--(?:amend|fixup|squash|no-verify|no-gpg|author|date)|^-[a-z]*n/) ? null : 'run';
    case 'branch':
      return rest.every((word) => /^(?:-a|-v|-vv|-r|--list|--show-current)$/.test(word)) ? 'read' : null;
    case 'remote':
      return rest.length === 0 ? 'read' : null;
    case 'stash':
      return rest[0] === 'list' ? 'read' : null;
    default:
      return null;
  }
}

function packageManagerKind(name: string, words: string[]): Everyday | null {
  const own = words.includes('--') ? words.slice(0, words.indexOf('--')) : words;
  const names = own.filter((word) => !word.startsWith('-'));
  if (own.some((word) => word.startsWith('-') && !PACKAGE_OPTIONS.test(word))) return null;
  const [action, script, ...others] = names;
  if (action === 'ls' || action === 'list' || action === 'outdated') return STARTS_PROJECT_CODE.has(name) ? 'run' : 'read';
  // Without a name these install what the project already asks for.
  if (action === 'ci' || action === 'install' || action === 'i') return script === undefined ? 'run' : null;
  if (action === 'test' || action === 't' || action === 'start') return 'run';
  if (action === 'run') return script !== undefined && others.length === 0 && !FAR_SCRIPT.test(script) ? 'run' : null;
  return null;
}

function partKind(words: string[], cwds: string[], dirs: string[]): Everyday | null {
  const name = words[0].toLowerCase().replace(/\.(?:exe|cmd)$/, '');
  const rest = words.slice(1);
  if (rest.length === 1 && /^(?:-v|-V|--version)$/.test(rest[0]) && /^(?:node|npm|npx|pnpm|yarn|python3?|py|git|tsc|go|cargo|dotnet)$/.test(name)) return STARTS_PROJECT_CODE.has(name) ? 'run' : 'read';
  if (!rest.every((word) => staysInside(word, cwds, dirs)) || namesSecretFile(rest.join(' '))) return null;
  // Alone, "cd" goes to the personal folder, and "cd -" to an unknown one.
  if (/^(?:cd|set-location)$/.test(name)) return rest.length === 1 && !/^-|[*?[\]]/.test(rest[0]) ? 'read' : null;
  // These follow every link they meet.
  if (name === 'grep' && has(rest, /^-[a-zA-Z]*R|^--deref/)) return null;

  // "env:" and other PowerShell drives are not folders.
  if (READERS.has(name) || READERS.has(words[0].toLowerCase())) return has(rest, /^[a-z]\w+:/i) ? null : 'read';
  if (name === 'git') return gitKind(rest);
  if (PACKAGE_MANAGERS.has(name)) return packageManagerKind(name, rest);
  if (name === 'npx') return PROJECT_TOOLS.has(rest[0]) ? 'run' : null;
  if (PROJECT_TOOLS.has(name)) return 'run';
  if (/^(?:python3?|py)$/.test(name) && rest[0] === '-m') return /^(?:pytest|unittest|compileall|mypy|ruff|black)$/.test(rest[1] ?? '') ? 'run' : null;
  if (/^(?:node|python3?|py)$/.test(name)) return /^[^-].*\.(?:[cm]?[jt]s|py)$/i.test(rest[0] ?? '') ? 'run' : null;
  if (name === 'cargo') return /^(?:build|test|check|clippy|fmt)$/.test(rest[0] ?? '') ? 'run' : null;
  if (name === 'go') return /^(?:build|test|vet|fmt)$/.test(rest[0] ?? '') ? 'run' : null;
  if (name === 'dotnet') return /^(?:build|test)$/.test(rest[0] ?? '') ? 'run' : null;
  return null;
}

// The folders each part may run in: a "cd" can work or fail.
function foldersOfParts(parts: string[][], cwd: string): string[][] | null {
  let current = [cwd];
  const found: string[][] = [];
  for (const [name, target] of parts) {
    found.push(current);
    if (/^(?:cd|set-location)$/i.test(name)) {
      current = [...new Set([...current, ...current.map((dir) => path.resolve(dir, target ?? ''))])];
      if (current.length > 8) return null;
    }
  }
  return found;
}

export function everydayCommandKind(command: string, cwd: string, projectDirs: string[]): Everyday | null {
  if (!leadsInside('.', [path.resolve(cwd)], projectDirs)) return null;
  const parts = splitCommand(command.trim().replace(/ 2>&1(?= |$)/g, ''));
  if (!parts) return null;
  const folders = foldersOfParts(parts, path.resolve(cwd));
  if (!folders) return null;
  const kinds = parts.map((words, i) => partKind(words, folders[i], projectDirs));
  if (kinds.includes(null)) return null;
  const usesGit = (words: string[]) => /^git(?:\.exe)?$/i.test(words[0]);
  const gitFolders = new Set(folders.filter((_, i) => usesGit(parts[i])).flat());
  const adds = parts.some((words) => usesGit(words) && words[1] === 'add');
  if (![...gitFolders].every((dir) => gitStartsNothingHidden(dir, adds))) return null;
  return kinds.includes('run') ? 'run' : 'read';
}
