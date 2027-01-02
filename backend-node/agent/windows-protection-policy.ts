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

// MXC v1.3.0 documents that explicit readwrite children of a denied parent
// remain accessible. Deny the whole app root, not a snapshot of its children:
// even a conversation created after launch stays outside the grant.
// Parent traversal uses metadata-only enumeration, never a broad content grant.
// https://github.com/microsoft/mxc/blob/v1.3.0/docs/schema.md#overlapping-paths-for-windows-basecontainer
export function windowsApplicationPolicy(data: string, writable: string[]): {
  deniedPaths: string[]; enumeratePaths: string[];
} {
  const enumerate = new Set<string>();
  for (const dir of writable) {
    if (path.relative(dir, data) === '' || !within(dir, data)) continue;
    for (let parent = path.dirname(dir); within(parent, data); parent = path.dirname(parent)) {
      enumerate.add(parent);
      if (path.relative(parent, data) === '') break;
    }
  }
  return { deniedPaths: [data], enumeratePaths: [...enumerate] };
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
