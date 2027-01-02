import path from 'path';

// Canonical paths are supplied by the caller. Never treat a parent of the
// application data folder as a project, or a peer workspace as the active one.
export function within(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function windowsProjectPaths(data: string, workspace: string, named: string[]): string[] {
  const workspaces = path.join(data, 'workspaces');
  if (within(workspace, data) && (path.relative(workspace, workspaces) === '' || !within(workspace, workspaces))) return [];
  return [...new Set([workspace, ...named].filter((dir) =>
    !within(data, dir) && (!within(dir, data) || within(dir, workspace))
  ))];
}

// Keep application ancestors traversable via metadata-only grants. Explicit
// denies for existing, non-authorized branches (including sibling workspaces)
// take precedence over implicit Windows group grants. Never give these
// ancestors a broad read-only content grant.
export type Child = { name: string; directory: boolean; link: boolean };
export type ListChildren = (directory: string) => Child[];

export function windowsApplicationPolicy(data: string, writable: string[], list: ListChildren): {
  deniedPaths: string[]; enumeratePaths: string[];
} {
  const deniedPaths: string[] = [];
  const enumeratePaths: string[] = [];
  function visit(folder: string): void {
    enumeratePaths.push(folder);
    for (const child of list(folder)) {
      const item = path.join(folder, child.name);
      if (child.link) {
        deniedPaths.push(item);
      } else if (writable.some((dir) => within(item, dir))) {
        continue;
      } else if (child.directory && writable.some((dir) => within(dir, item))) {
        visit(item);
      } else {
        deniedPaths.push(item);
      }
    }
  }
  visit(data);
  return { deniedPaths, enumeratePaths };
}

// A broad read-only grant on C:\Users would otherwise transitively include
// app data. Split grants along the canonical path to that root, preserving
// outside content and only granting metadata for its ancestors.
export function windowsReadPolicy(drives: string[], data: string, list: ListChildren, writable: string[] = []): {
  readonlyPaths: string[]; enumeratePaths: string[];
} {
  const readonlyPaths: string[] = [];
  const enumeratePaths: string[] = [];
  function visit(folder: string): void {
    if (path.relative(folder, data) === '') return;
    if (!within(data, folder)) {
      readonlyPaths.push(folder);
      return;
    }
    enumeratePaths.push(folder);
    for (const child of list(folder)) {
      // No automatic read grant through a junction/alias on the protected path.
      if (child.link) continue;
      const item = path.join(folder, child.name);
      // An ancestor may contain locked system files (for example NTUSER.DAT).
      // Do not request individual content grants there; a named project can
      // still be explicitly authorized. Keep the ancestor metadata-only.
      if (child.directory) visit(item);
    }
  }
  for (const drive of drives) {
    // MXC volume-root grants do not cascade to children.
    readonlyPaths.push(drive);
    if (within(data, drive)) {
      for (const child of list(drive)) if (!child.link && child.directory) visit(path.join(drive, child.name));
    } else {
      try {
        for (const child of list(drive)) if (!child.link && child.directory) readonlyPaths.push(path.join(drive, child.name));
      } catch {
        // An unrelated unavailable drive receives no child grants.
      }
    }
  }
  // Never label an explicitly authorized writable project (or its children)
  // read-only as well. This prevents a contradictory grant at the same path.
  return { readonlyPaths: readonlyPaths.filter((dir) => !writable.some((project) => within(dir, project))), enumeratePaths };
}

export function windowsUnrestrictedCommand(toolName: string, args: Record<string, unknown>, isMcp: boolean): boolean {
  return !isMcp && (toolName === 'execute_command' || toolName === 'code_run_command') && args.full_access === true;
}

// The only native, unisolated Windows path is an explicit per-command human
// decision; a model reviewer or "always allow" is insufficient.
export function windowsExecutionMode(fullAccess: boolean, acceptedByPerson: boolean, available: boolean, nativeOnly: boolean):
  'native' | 'protected' | 'refused' {
  if (fullAccess) return acceptedByPerson ? 'native' : 'refused';
  return available && !nativeOnly ? 'protected' : 'refused';
}
