import { db } from '../db';
import path from 'path';
import { everydayCommandKind } from './everyday-commands';
import { checkAddresses, typesOwnWords } from './address-check';
import { isIsolationOn } from './sandbox';
import { isWindows } from './platform';
import { windowsUnrestrictedCommand } from './windows-protection-policy';
import {
  hasUnknownRecipient,
  isDangerousCommand,
  isInside,
  launchesMoreThanAnApp,
  reachesSensitiveFile,
  realPath
} from './sensitive-targets';
import { isExecutableFile } from '../safe-files';

// Which tool calls are checked even when the conversation runs on its own:
// commands that are not everyday ones, messages that leave the computer,
// deletions... On by default, with an "always allow" choice per tool. Most of
// them go to the reviewer (action-reviewer.ts) instead of stopping for a click;
// a few are always for the person.
//
// Kept apart from the settings the assistant may change itself
// (update_app_setting): nothing the model writes can loosen these rules.
export type ApprovalKind = 'command' | 'send' | 'delete' | 'protection';

export type ApprovalRequest = { toolName: string; canAlwaysAllow: boolean };

const SENSITIVE_TOOLS: Record<string, ApprovalKind> = {
  execute_command: 'command',
  code_run_command: 'command',
  // Adding a server makes the app run its command.
  manage_mcp_server: 'command',
  email_send: 'send',
  calendar_create_event: 'send',
  telegram_send_message: 'send',
  discord_send_message: 'send',
  delete_secret: 'delete',
  delete_llm_profile: 'delete',
  delete_excel_sheet: 'delete',
  remove_powerpoint_slide: 'delete'
};

const SQL_WRITE_RE =
  /\b(?:delete|drop|truncate|update|alter|replace|merge|insert|create|grant|revoke|exec|execute|call|copy|attach|into|do|set)\b/i;

// MCP tools are named by their authors, so only the name can tell.
const MCP_DELETE_RE = /(?:^|_)(?:delete|remove|drop|destroy|purge|trash|erase|wipe)(?:_|$)/;
const MCP_SEND_RE = /(?:^|_)(?:send|reply|forward|publish|post)(?:_|$)/;
const MCP_COMMAND_RE = /(?:^|_)(?:shell|terminal|bash|powershell|(?:run|execute|exec)_(?:command|code|script|shell|sql|process))(?:_|$)/;

export function sensitiveActionKind(
  toolName: string,
  args: Record<string, unknown>,
  isMcp: boolean
): ApprovalKind | null {
  if (isMcp) {
    const name = toolName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase();
    if (MCP_COMMAND_RE.test(name)) return 'command';
    if (MCP_DELETE_RE.test(name)) return 'delete';
    if (MCP_SEND_RE.test(name)) return 'send';
    return null;
  }
  // Isolated from the project and the network unless it asks for the network.
  if (toolName === 'sandbox_run_command') return args.allow_network === true ? 'command' : null;
  if (toolName === 'db_query') return SQL_WRITE_RE.test(String(args.sql ?? args.query ?? '')) ? 'delete' : null;
  if (toolName === 'update_app_setting') {
    return args.confirmation_mode !== undefined && String(args.confirmation_mode) !== 'true' ? 'protection' : null;
  }
  return Object.hasOwn(SENSITIVE_TOOLS, toolName) ? SENSITIVE_TOOLS[toolName] : null;
}

const ENABLED_KEY = 'confirm_sensitive_actions';
const ALWAYS_ALLOWED_KEY = 'always_allowed_tools';

function readSetting(key: string): string | undefined {
  return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

export function alwaysAllowedTools(): string[] {
  try {
    const parsed: unknown = JSON.parse(readSetting(ALWAYS_ALLOWED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

export function alwaysAllowTool(toolName: string): void {
  const tools = [...new Set([...alwaysAllowedTools(), toolName])];
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(ALWAYS_ALLOWED_KEY, JSON.stringify(tools));
}

// Isolated commands are limited to the project folder. Giving one the network
// opens a way out, so "always allow" does not cover it.
function leavesIsolation(toolName: string, args: Record<string, unknown>): boolean {
  return args.allow_network === true && ['code_run_command', 'execute_command'].includes(toolName) && isIsolationOn();
}

export type ApprovalContext = {
  workspaceDir: string;
  // The workspace, and the folders the person named.
  projectDirs: string[];
  // Something from outside (web page, email, message...) was read in this conversation.
  readFromOutside: boolean;
  // This command was accepted since, and no code was written after that.
  isAcceptedRun?: boolean;
  // Everything the person wrote, to check who a message is for.
  personText?: string;
  // The same without the answers of the assistant, which may have been misled.
  writtenByPerson?: string;
  // Links found in what was read.
  seenAddresses?: ReadonlySet<string>;
};

// An agent that asks before every command is not autonomous, and answers
// given without reading protect nobody. So only what can do harm is checked.
function runsWithoutAsking(toolName: string, args: Record<string, unknown>, context: ApprovalContext): boolean {
  if (toolName !== 'code_run_command' && toolName !== 'execute_command') return false;
  const ownCwd = toolName === 'code_run_command' && typeof args.cwd === 'string' ? args.cwd.trim() : '';
  const cwd = path.resolve(context.workspaceDir, ownCwd);
  // In the container: no network, and nothing but this folder.
  if (isIsolationOn()) {
    const dirs = context.projectDirs.map((dir) => realPath(dir, dir));
    return args.allow_network !== true && isInside(realPath(cwd, cwd), dirs);
  }
  if (args.full_access === true || (Array.isArray(args.secrets) && args.secrets.length > 0)) return false;
  const kind = everydayCommandKind(String(args.command ?? ''), cwd, context.projectDirs);
  // What was read could have told the agent which code to write and start.
  return kind === 'read' || (kind === 'run' && (!context.readFromOutside || context.isAcceptedRun === true));
}

// 'review': the reviewer decides, and turns to the person when in doubt.
export type Approval = 'none' | 'review' | 'person';

export const isWebPage = (target: string) => !/^(?:https?|mailto):/i.test(target) && /\.(?:x?html?|svg|mht(?:ml)?)(?:[?#].*)?[. ]*$/i.test(target);

// Tools that do not ask by themselves, but can be used to go around the rest.
function approvalOfOtherTools(toolName: string, args: Record<string, unknown>, context: ApprovalContext): Approval {
  if (reachesSensitiveFile(toolName, args, { ...context, personText: context.personText ?? '' })) return 'person';
  switch (toolName) {
    case 'web_upload_file':
    case 'web_execute_js':
      return 'review';
    case 'desktop_launch_app':
      return launchesMoreThanAnApp(String(args.command ?? '').trim()) ? 'review' : 'none';
    // Typed in a page that may belong to anyone.
    case 'web_fill':
    case 'web_press_key':
      return context.readFromOutside && typesOwnWords(toolName, args, context.writtenByPerson ?? '') ? 'review' : 'none';
    case 'open_application': {
      const target = String(args.target ?? '').trim();
      // A page on this computer can send what it holds as soon as it opens.
      if (context.readFromOutside && isWebPage(target)) return 'review';
      if (/^(?:https?|mailto):/i.test(target)) return 'none';
      const isPath = /[\\/]/.test(target) || /^[\w-]{2,}:/.test(target);
      return isPath && (isExecutableFile(target) || /^[\w-]{2,}:/.test(target)) ? 'review' : 'none';
    }
    // Remembered in later conversations, where the source is forgotten.
    case 'manage_memory':
    case 'manage_skill':
      return context.readFromOutside && !/^(?:read|remove|delete)$/.test(String(args.action ?? '')) ? 'review' : 'none';
    // A new address would receive every conversation.
    case 'manage_llm_profile':
      return context.readFromOutside ? 'person' : 'none';
    default:
      return 'none';
  }
}

const FOR_THE_PERSON = new Set(['manage_mcp_server', 'delete_secret', 'delete_llm_profile']);

function isForThePerson(toolName: string, args: Record<string, unknown>, context: ApprovalContext): boolean {
  if (FOR_THE_PERSON.has(toolName)) return true;
  if (Array.isArray(args.secrets) && args.secrets.length > 0) return true;
  if (typeof args.command === 'string' && isDangerousCommand(args.command)) return true;
  return (
    hasUnknownRecipient(toolName, args, context.personText ?? '') ||
    reachesSensitiveFile(toolName, args, { ...context, personText: context.personText ?? '' })
  );
}

// Read on every call: a choice made during a turn applies to the next action.
export function approvalFor(
  toolName: string,
  args: Record<string, unknown>,
  isMcp: boolean,
  context?: ApprovalContext
): Approval {
  const kind = sensitiveActionKind(toolName, args, isMcp);
  if (kind === 'protection' || (isWindows && windowsUnrestrictedCommand(toolName, args, isMcp))) return 'person';
  if (readSetting(ENABLED_KEY) === 'false') return 'none';
  if (!kind) {
    if (!context) return 'none';
    const other = isMcp ? 'none' : approvalOfOtherTools(toolName, args, context);
    if (other === 'person' || !context.readFromOutside) return other;
    const address = checkAddresses(toolName, args, isMcp, { writtenByPerson: context.writtenByPerson ?? '', seenAddresses: context.seenAddresses });
    return address === 'none' ? other : address;
  }
  const isAlwaysAllowed = !leavesIsolation(toolName, args) && alwaysAllowedTools().includes(toolName);
  if (isAlwaysAllowed || (context && !isMcp && runsWithoutAsking(toolName, args, context))) return 'none';
  return !context || isForThePerson(toolName, args, context) ? 'person' : 'review';
}

export function requiresApproval(
  toolName: string,
  args: Record<string, unknown>,
  isMcp: boolean,
  context?: ApprovalContext
): boolean {
  return approvalFor(toolName, args, isMcp, context) !== 'none';
}

// "Always allow" is only offered where it would have an effect.
export function canAlwaysAllow(toolName: string, args: Record<string, unknown>, isMcp: boolean): boolean {
  const kind = sensitiveActionKind(toolName, args, isMcp);
  return kind !== null && kind !== 'protection' && !leavesIsolation(toolName, args)
    && !(isWindows && windowsUnrestrictedCommand(toolName, args, isMcp));
}
