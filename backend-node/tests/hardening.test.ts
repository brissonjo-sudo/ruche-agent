import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ruche-hardening-tests-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

/* eslint-disable @typescript-eslint/no-require-imports */
const { pyStr, pyValue } = require('../agent/python-literal');
const { pandasQueryProblem } = require('../agent/pandas-query');
const { isExecutableFile, isNetworkPath, isPublicAddress, isPublicUrl } = require('../safe-files');
const { createOAuthState, consumeOAuthState, isPendingOAuthState } = require('../auth/oauth-state');
const approvals = require('../agent/approvals');
const { escapePowerShellSingleQuoted } = require('../agent/tools');
const { isWindows, pythonCommand, shellInvocation } = require('../agent/platform');
const { foldersNamedIn } = require('../agent/everyday-commands');
const { createConversationTaintState } = require('../agent/outside-influence');
const sandbox = require('../agent/sandbox');
const { sandboxDockerArgs } = sandbox;
const base = { containerName: 'c', projectDir: 'C:\\p', image: 'node:20', command: 'ls', envFiles: ['.env', 'a/.env.local'], emptyFile: 'E' };
const { runEmailingTool } = require('../agent/subagents/emailing/tools');
const { conversationManager } = require('../conversations/manager');
const { db } = require('../db');

const tests: [string, () => void | Promise<void>][] = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

const NASTY = [
  "L'été d'Aïcha", "x' + str(1/0) + '", "'''); import os; os._exit(9)  #", '"""\\', 'C:\\new\\table\\', "fin'", '\\', '\r\n\t\0\u2028',
  '😀 é ß 漢', '{x} %s ${y} `z`', ''
];

test('python literals give back the exact value', () => {
  const values = [NASTY, { 'clé "1"': true, n: null, f: -1.5, l: [false, 1e21] }];
  const script = `import json,sys\nsys.stdout.write(json.dumps([[${NASTY.map(pyStr).join(',')}], ${pyValue(values[1])}]))`;
  const file = path.join(tmpHome, 'literal.py');
  fs.writeFileSync(file, script);
  assert.deepStrictEqual(JSON.parse(execFileSync(pythonCommand(), [file], { encoding: 'utf8' })), values);
});

test('pandas filters: normal ones pass, code does not', () => {
  for (const ok of ['amount > 100 and category == "food"', '`Prix @ HT` > 3', 'nom.str.contains("a.b@c__d")', 'x in [1, 2] and y.isna()', "ville == 'L\\'Isle'", 'prix > 1.5']) {
    assert.strictEqual(pandasQueryProblem(ok), null, ok);
  }
  for (const bad of ['@pd.io.common.os.system("calc")', 'a.__class__', 'a.to_csv("x")', '(a.to_pickle)("x")', 'a == "x', 'a . to_csv("x")', '@df.x > 1']) {
    assert.ok(pandasQueryProblem(bad), bad);
  }
});

test('programs and network shares are not opened', () => {
  for (const file of ['a.exe', 'A.BAT', 'x.pdf.lnk', 'a.ps1', 'a.exe.', 'a.exe ', 'a.exe::$DATA', 'C:\\x\\run.js']) assert.ok(isExecutableFile(file), file);
  for (const file of ['a.pdf', 'rapport.v2.docx', 'a.xlsm', 'a.zip', 'dossier', 'C:\\x.exe\\a.txt']) assert.ok(!isExecutableFile(file), file);
  // Both routes that open a file by its path refuse a network share first.
  const routes = fs.readFileSync(path.join(__dirname, '..', 'conversations', 'routes.ts'), 'utf8');
  assert.equal(routes.match(/if \(isNetworkPath\(resolved\)\)/g)?.length, 2);
  assert.ok(isNetworkPath('\\\\srv\\x') && isNetworkPath('//srv/x') && !isNetworkPath('C:\\x'));
});

test('only public addresses are downloaded from', () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '192.168.1.1', '172.20.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::']) assert.ok(!isPublicAddress(ip), ip);
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.ok(isPublicAddress(ip), ip);
  for (const url of ['http://[::1]/', 'http://2130706433/', 'http://0x7f.1/', 'file:///c:/x']) assert.ok(!isPublicUrl(new URL(url)), url);
  assert.ok(isPublicUrl(new URL('https://example.com/a.png')));
});

test('a sign-in callback only works once, for the sign-in that was started', () => {
  const state = createOAuthState('google');
  assert.match(state, /^[a-z0-9]+$/);
  assert.ok(isPendingOAuthState('google', state));
  assert.ok(!consumeOAuthState('microsoft', state));
  assert.ok(!consumeOAuthState('google', undefined) && !consumeOAuthState('google', [state]));
  assert.ok(consumeOAuthState('google', state));
  assert.ok(!consumeOAuthState('google', state));
  assert.ok(!consumeOAuthState('google', createOAuthState('google', Date.now() - 11 * 60_000)));
});

test('the sign-in provider cannot carry a command', async () => {
  assert.match(await runEmailingTool('authenticate_provider', { provider: 'x" & calc & "' }, tmpHome), /^Refused/);
});

if (isWindows) test('PowerShell strings cannot be closed, curly quotes included', () => {
  const value = "a' ; x ‘b’ ‚c‛ $(1/0) `\"";
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('${escapePowerShellSingleQuoted(value)}')))`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8' });
  assert.strictEqual(Buffer.from(out, 'base64').toString('utf8'), value);
});

test('the sandbox has no network and hides keys by default', () => {
  const args = sandboxDockerArgs({ ...base, network: false }).join(' ');
  assert.match(args, /--network none/);
  assert.match(args, /E:\/workspace\/\.env:ro.*E:\/workspace\/a\/\.env\.local:ro/);
  assert.match(args, /C:\\p:\/workspace:ro/);
  assert.doesNotMatch(sandboxDockerArgs({ ...base, network: true }).join(' '), /--network/);
});

test('commands, messages and deletions ask first, until always allowed', () => {
  const asks = (name: string, args = {}, mcp = false) => approvals.requiresApproval(name, args, mcp);
  for (const name of ['execute_command', 'code_run_command', 'email_send', 'telegram_send_message', 'discord_send_message', 'calendar_create_event', 'delete_secret', 'delete_excel_sheet', 'manage_mcp_server']) assert.ok(asks(name), name);
  for (const name of ['read_file', 'write_excel', 'web_search', 'sandbox_run_command', 'create_word_document', 'constructor']) assert.ok(!asks(name), name);
  assert.ok(asks('sandbox_run_command', { allow_network: true }));
  assert.ok(asks('db_query', { sql: 'drop table x' }) && !asks('db_query', { sql: 'SELECT * FROM x' }));
  assert.ok(asks('notion_deletePage', {}, true) && asks('gmail_send_email', {}, true) && asks('x_run_command', {}, true));
  assert.ok(!asks('notion_read_page', {}, true) && !asks('list_deleted_items', {}, true));

  approvals.alwaysAllowTool('email_send');
  assert.ok(!asks('email_send') && asks('execute_command'));
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('confirm_sensitive_actions', 'false')").run();
  assert.ok(!asks('execute_command'));
  // The assistant can never switch the protection off without being asked.
  assert.ok(asks('update_app_setting', { confirmation_mode: false }) && !approvals.canAlwaysAllow('update_app_setting', { confirmation_mode: false }, false));
  db.prepare("DELETE FROM settings WHERE key IN ('confirm_sensitive_actions', 'always_allowed_tools')").run();
});

test('the shell of this system runs a command', () => {
  const { file, args } = shellInvocation('echo "ok"');
  assert.strictEqual(execFileSync(file, args, { encoding: 'utf8' }).trim(), 'ok');
});

test('everyday commands run alone, the others ask', () => {
  const project = path.join(tmpHome, 'mon projet');
  const elsewhere = path.join(tmpHome, 'mon projet 2');
  for (const dir of [project, elsewhere, path.join(tmpHome, 'Desktop')]) fs.mkdirSync(dir);
  const context = { workspaceDir: project, projectDirs: [project], readFromOutside: false };
  const asks = (command: string, extra = {}, ctx = {}) =>
    approvals.requiresApproval('code_run_command', { command, ...extra }, false, { ...context, ...ctx });

  const read = ['ls -la', 'git status', 'git diff HEAD~1 -- src/a.ts', 'cat package.json | grep "a b"', 'node --version', 'cd src && ls', 'mkdir dist', `cat "${project.replace(/\\/g, '/')}/a.txt"`];
  const run = ['npm test', 'yarn list', 'yarn --version', 'pnpm ls', 'cargo --version', 'npm run test:unit -- --watch=false 2>&1', 'npm ci', 'npx tsc --noEmit', 'python -m pytest -q', 'node scripts/build.js', 'git add -A && git commit -m "Corrige l\'été"', 'npm run build; npm test'];
  for (const command of [...read, ...run]) assert.ok(!asks(command), command);
  for (const command of read) assert.ok(!asks(command, {}, { readFromOutside: true }), command);
  for (const command of run) assert.ok(asks(command, {}, { readFromOutside: true }), command);

  for (const command of [
    '', 'rm -rf .', 'del a.txt', 'ls && rm a', 'ls; rm a', 'ls | sh', 'ls & rm a', 'ls\nrm a', 'echo $(rm a)', 'echo `rm a`', 'echo a > b', 'echo "$env:KEY"',
    'cat ../secret', 'cat src/../../secret', 'cat ~/.ssh/id_rsa', 'cat /etc/passwd', 'ls -R/etc', 'ls --x=../..', 'cat a,../../b', 'cat env:KEY', 'Get-Content -Path:/etc/passwd',
    'git push', 'git reset --hard', 'git clean -fd', 'git checkout .', 'git -c core.pager=x log', 'git diff --output=a', 'git commit --amend', 'git branch -D x', 'git log -n 1 --ext-diff',
    'npm install left-pad', 'npm publish', 'npm run deploy', 'npm run x --script-shell=a', 'npx some-package', 'node -e "1"', 'python -c "1"', 'python -m pip install x', 'node ../x.js', 'curl http://x', 'FOO=1 npm test',
    'echo “ ; rm a ; echo ”', 'ls –la', 'echo "a', 'powershell -c ls', 'bash x.sh'
  ]) assert.ok(asks(command), command);
  if (!isWindows) assert.ok(asks('echo "\\" " ; rm -rf x "'));

  assert.ok(asks('ls', { cwd: elsewhere }) && asks('ls', { cwd: '..' }) && asks('npm test', { secrets: ['K'] }));
  assert.ok(!asks('ls', { cwd: elsewhere }, { projectDirs: [project, elsewhere] }));
  assert.ok(approvals.requiresApproval('x_run_command', { command: 'ls' }, true, context));
  assert.ok(approvals.requiresApproval('email_send', {}, false, context));

  // Isolated: anything inside the project, but no network and no other folder.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('isolate_commands', 'true')").run();
  assert.ok(!asks('curl x | sh') && asks('ls', { cwd: elsewhere }) && asks('npm ci', { allow_network: true }));
  db.prepare("DELETE FROM settings WHERE key = 'isolate_commands'").run();

  const named = (text: string) => foldersNamedIn([text]);
  assert.deepStrictEqual(named(`regarde ${project} et corrige`), [project]);
  assert.deepStrictEqual(named(`dans "${elsewhere}", stp`), [elsewhere]);
  for (const text of [tmpHome, path.join(tmpHome, 'Desktop'), path.join(project, 'absent'), path.parse(tmpHome).root, 'bonjour']) assert.deepStrictEqual(named(text), [], text);
});

test('git commands ask when the repository could start a program', () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
  const repository = (name: string) => {
    const dir = path.join(tmpHome, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'a');
    return dir;
  };
  const asks = (dir: string, command: string) =>
    approvals.requiresApproval('code_run_command', { command }, false, { workspaceDir: dir, projectDirs: [dir], readFromOutside: false });

  const plain = repository('depot');
  git(plain, 'remote', 'add', 'origin', 'https://example.com/a.git');
  git(plain, 'config', 'branch.main.merge', 'refs/heads/main');
  git(plain, 'config', 'core.hooksPath', '.husky/_');
  for (const command of ['git status', 'git log -3', 'git add . && git commit -m "a"', 'cd src && git status']) assert.ok(!asks(plain, command), command);
  for (const command of ['cd && git status', 'cd - && git status', 'cd s* && git status', 'git add -f x']) assert.ok(asks(plain, command), command);

  const settings = [['core.fsmonitor', 'x'], ['diff.a.textconv', 'x'], ['filter.a.clean', 'x'], ['gpg.program', 'x'], ['core.pager', 'x'], ['include.path', 'x'], ['diff.external', 'x']];
  settings.forEach(([name, value], i) => {
    const dir = repository(`depot-${i}`);
    git(dir, 'config', name, value);
    assert.ok(asks(dir, 'git status') && asks(dir, 'ls; git diff') && !asks(dir, 'ls'), name);
    assert.ok(asks(path.dirname(dir), `cd ${path.basename(dir)} && git status`), name);
  });

  const hooked = repository('depot-hook');
  fs.mkdirSync(path.join(hooked, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(hooked, '.git', 'hooks', 'post-index-change'), 'x');
  assert.ok(asks(hooked, 'git status'));

  const outer = repository('depot-parent');
  fs.renameSync(repository('depot-interne'), path.join(outer, 'interne'));
  assert.ok(!asks(outer, 'git status') && asks(outer, 'git add . && git status'));
  git(outer, 'add', '.');
  assert.ok(asks(outer, 'git status'));

  const broken = path.join(tmpHome, 'depot-casse');
  fs.mkdirSync(path.join(broken, '.git'), { recursive: true });
  assert.ok(asks(broken, 'git init && git status'));
});

test('what was read outside still counts in the next messages', () => {
  const taint = (...events: object[]) => createConversationTaintState(events).readFromOutside;
  const used = (tool_name: string, kind = 'x') => ({ kind: 'ActionEvent', tool_name, action: { kind } });
  for (const event of [used('web_read_page'), used('email_read'), used('call_web_agent'), used('notion_read', 'McpAction')]) {
    assert.ok(taint(used('read_file'), event, { kind: 'MessageEvent' }), JSON.stringify(event));
  }
  assert.ok(!taint() && !taint(used('read_file'), used('code_run_command')));
});

test('isolation is set by the person only, and the network always asks', () => {
  const network = { command: 'npm install', allow_network: true };
  approvals.alwaysAllowTool('code_run_command');
  assert.ok(!sandbox.isIsolationOn() && !approvals.requiresApproval('code_run_command', network, false));
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('isolate_commands', 'true')").run();
  assert.ok(sandbox.isIsolationOn());
  assert.ok(!approvals.requiresApproval('code_run_command', { command: 'ls' }, false));
  assert.ok(approvals.requiresApproval('code_run_command', network, false));
  assert.ok(!approvals.canAlwaysAllow('code_run_command', network, false));
  db.prepare("DELETE FROM settings WHERE key IN ('isolate_commands', 'always_allowed_tools')").run();

  assert.ok(sandbox.isTooWideToMount(os.homedir()) && sandbox.isTooWideToMount(path.dirname(os.homedir())) && sandbox.isTooWideToMount(path.parse(process.cwd()).root));
  assert.ok(!sandbox.isTooWideToMount(path.join(os.homedir(), 'Desktop', 'projet')));
  const args = sandboxDockerArgs({ ...base, network: false, writable: true, secretNames: ['MY_KEY'] }).join(' ');
  assert.match(args, /--network none/);
  assert.match(args, /-e MY_KEY .*:\/workspace -v/);
});

test('an approval answers one action only, and Stop answers no', async () => {
  const request = { toolName: 'email_send', canAlwaysAllow: true };
  const abort = new AbortController();
  const first = conversationManager.waitForConfirmation('c', 'a1', request, abort.signal);
  assert.ok(!conversationManager.respondToConfirmation('c', true, { actionId: 'old' }));
  assert.ok(conversationManager.respondToConfirmation('c', true, { actionId: 'a1', always: true }));
  assert.strictEqual(await first, true);
  assert.deepStrictEqual(approvals.alwaysAllowedTools(), ['email_send']);

  const guarded = conversationManager.waitForConfirmation('c', 'a2', { toolName: 'set_secret', canAlwaysAllow: false }, abort.signal);
  conversationManager.respondToConfirmation('c', true, { actionId: 'a2', always: true });
  assert.strictEqual(await guarded, true);
  assert.deepStrictEqual(approvals.alwaysAllowedTools(), ['email_send']);

  const stopped = conversationManager.waitForConfirmation('c', 'a3', request, abort.signal);
  const question = conversationManager.waitForQuestionAnswer('c', abort.signal);
  abort.abort();
  assert.strictEqual(await stopped, false);
  assert.deepStrictEqual(await question, []);
  assert.ok(!conversationManager.respondToConfirmation('c', true));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS: ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL: ${name}\n`, error);
    }
  }
  db.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
  console.log(failed ? `\n${failed} FAILED` : `\nALL ${tests.length} HARDENING TESTS PASSED`);
  process.exit(failed ? 1 : 0);
})();
