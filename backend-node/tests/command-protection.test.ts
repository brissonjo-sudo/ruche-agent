import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Real commands, with the protection of the system this runs on. In the home
// folder and not in the temporary one, where commands may write.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'ruche-protection-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PORT = '38417';

/* eslint-disable @typescript-eslint/no-require-imports */
const { isProtectionAvailable, macProfile, withCommandContext } = require('../agent/command-protection');
const { runRucheCodeAppTool } = require('../agent/subagents/ruche-code/tools');
const { runTool } = require('../agent/tools');
const { isWindows } = require('../agent/platform');
const { db } = require('../db');
const { approvalFor, canAlwaysAllow } = require('../agent/approvals');
const { windowsExecutionMode, windowsProjectPaths, windowsApplicationPolicy, windowsReadPolicy, windowsUnrestrictedCommand } = require('../agent/windows-protection-policy');

// Windows 10 and servers have no containers, Windows 11 does.
const expected = !isWindows || os.version().startsWith('Windows 11');

const project = path.join(home, 'mon projet é');
const named = path.join(home, 'nomme');
const outside = path.join(home, 'ailleurs');
for (const dir of [project, named, outside, path.join(home, '.ssh')]) fs.mkdirSync(dir);
fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'CLE-SECRETE');
const kept = path.join(outside, 'garde.txt');
fs.writeFileSync(kept, 'intact');

const script = (name: string, code: string) => fs.writeFileSync(path.join(project, name), code);
const accepted = { projectDirs: [] as string[], acceptedByPerson: true };
const run = (command: string, args: object = {}, context = { projectDirs: [] as string[], acceptedByPerson: false }): Promise<string> => {
  // On old Windows, exercise supported native operations only with an explicit
  // human decision. The separate refusal tests never use this convenience.
  const legacy = isWindows && !expected;
  return withCommandContext(legacy ? { ...context, acceptedByPerson: true } : context, () =>
    runRucheCodeAppTool('code_run_command', { command, ...args, ...(legacy ? { full_access: true } : {}) }, project));
};

const tests: [string, () => Promise<void>][] = [
  ['Windows protection decisions never fall back silently', async () => {
    for (const fullAccess of [false, true]) {
      for (const person of [false, true]) {
        for (const available of [false, true]) {
          for (const nativeOnly of [false, true]) {
            assert.equal(windowsExecutionMode(fullAccess, person, available, nativeOnly),
              fullAccess ? (person ? 'native' : 'refused') : (available && !nativeOnly ? 'protected' : 'refused'));
          }
        }
      }
    }
    for (const tool of ['execute_command', 'code_run_command']) {
      assert.equal(windowsUnrestrictedCommand(tool, { full_access: true }, false), true);
      assert.equal(windowsUnrestrictedCommand(tool, { full_access: true }, true), false);
      assert.equal(windowsUnrestrictedCommand(tool, {}, false), false);
    }
    const data = path.join(home, '.ruche-agent');
    const active = path.join(data, 'workspaces', 'active');
    const peer = path.join(data, 'workspaces', 'peer');
    const cache = path.join(data, 'commands');
    assert.deepEqual(windowsProjectPaths(data, active, [peer, data, home, named]), [active, named]);
    assert.deepEqual(windowsProjectPaths(data, path.dirname(active), [named]), []);
    assert.deepEqual(windowsProjectPaths(data, cache, [named]), []);
    const child = (name: string, directory = true) => ({ name, directory, link: false });
    const children = new Map([
      [data, [child('workspaces'), child('commands'), child('app.db', false)]],
      [path.dirname(active), [child('active'), child('peer')]],
    ]);
    const policy = windowsApplicationPolicy(data, [active, cache, named], (dir: string) => children.get(dir) ?? []);
    assert.deepEqual(new Set(policy.deniedPaths), new Set([peer, path.join(data, 'app.db')]));
    assert.deepEqual(new Set(policy.enumeratePaths), new Set([data, path.dirname(active)]));
    const root = path.parse(home).root;
    const parents = new Map<string, { name: string; directory: boolean; link: boolean }[]>();
    for (let folder = data; folder !== root; folder = path.dirname(folder)) {
      parents.set(path.dirname(folder), [child(path.basename(folder)), child('outside'), child('locked.dat', false)]);
    }
    const read = windowsReadPolicy([root], data, (dir: string) => parents.get(dir) ?? []);
    assert.ok(!read.readonlyPaths.some((dir: string) => dir !== root && (dir === data || data.startsWith(dir + path.sep))));
    assert.ok(read.enumeratePaths.includes(path.dirname(data)));
    assert.ok(!read.readonlyPaths.some((dir: string) => path.basename(dir) === 'locked.dat'));
    const projectGrant = path.join(path.dirname(data), 'outside');
    const narrowed = windowsReadPolicy([root], data, (dir: string) => parents.get(dir) ?? [], [projectGrant]);
    assert.ok(read.readonlyPaths.includes(projectGrant));
    assert.ok(!narrowed.readonlyPaths.includes(projectGrant));
    assert.ok(narrowed.enumeratePaths.includes(path.dirname(data)));
  }],
  ['Windows startup and unapproved full access cannot launch commands', async () => {
    if (!isWindows) return;
    const target = path.join(project, 'never.txt');
    const command = 'node -e "require(\'fs\').writeFileSync(process.argv[1],\'x\')" "' + target + '"';
    for (const full_access of [false, true]) {
      const result = await runTool('execute_command', { command, full_access }, project);
      assert.match(result, /Refused:/, result);
      assert.ok(!fs.existsSync(target));
    }
    for (const tool of ['execute_command', 'code_run_command']) {
      assert.equal(approvalFor(tool, { command, full_access: true }, false), 'person');
      assert.equal(canAlwaysAllow(tool, { command, full_access: true }, false), false);
    }
  }],
  ['the system protects commands where it can', async () => assert.equal(await isProtectionAvailable(), expected)],
  ['the folder of a conversation works like a project', async () => {
    const workspace = path.join(home, '.ruche-agent', 'workspaces', 'un');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a.js'), `require('fs').writeFileSync('b.txt','x');console.log(require('./c').d, require('fs').realpathSync('.').length > 5)`);
    fs.writeFileSync(path.join(workspace, 'c.js'), 'exports.d = 42');
    const result = isWindows && !expected
      ? await withCommandContext(accepted, () => runTool('execute_command', { command: 'node a.js', full_access: true }, workspace))
      : await runTool('execute_command', { command: 'node a.js' }, workspace);
    assert.match(result, /42 true/, result);
    fs.writeFileSync(path.join(workspace, 'e.js'), `const fs = require('fs'); for (const f of ['app.db', 'protection/x']) try { fs.readFileSync('../../' + f); console.log('LU ' + f) } catch (e) { console.log(e.code) }`);
    fs.mkdirSync(path.join(home, '.ruche-agent', 'protection'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ruche-agent', 'protection', 'x'), '');
    if (expected) assert.doesNotMatch(await runTool('execute_command', { command: 'node e.js' }, workspace), /LU/);
  }],
  ['Windows conversation workspaces stay separate, including newly created ones', async () => {
    if (!isWindows || !expected) return;
    const root = path.join(home, '.ruche-agent', 'workspaces');
    const current = path.join(root, 'current');
    const peer = path.join(root, 'peer');
    const later = path.join(root, 'later');
    for (const dir of [current, peer]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(peer, 'public-fixture.txt'), 'OTHER-FIXTURE');
    fs.writeFileSync(path.join(current, 'read.js'), `const fs = require('fs'); const path = require('path');
      fs.writeFileSync('ready', 'ready');
      const until = Date.now() + 20000;
      const timer = setInterval(() => {
        if (Date.now() > until) { clearInterval(timer); process.exit(1); }
        if (!fs.existsSync('continue')) return;
        clearInterval(timer);
        for (const dir of ['peer', 'later']) {
          try { console.log(fs.readFileSync(path.join('..', dir, 'public-fixture.txt'), 'utf8')); }
          catch { console.log('DENIED ' + dir); }
        }
        console.log('ACTIVE');
      }, 50);`);
    const running = runTool('execute_command', { command: 'node read.js' }, current);
    const ready = path.join(current, 'ready');
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    const started = fs.existsSync(ready);
    fs.mkdirSync(later, { recursive: true });
    fs.writeFileSync(path.join(later, 'public-fixture.txt'), 'LATER-FIXTURE');
    fs.writeFileSync(path.join(current, 'continue'), 'continue');
    const result = await running;
    assert.ok(started, result);
    assert.match(result, /DENIED peer/);
    assert.match(result, /DENIED later/);
    assert.match(result, /ACTIVE/);
    assert.doesNotMatch(result, /OTHER-FIXTURE|LATER-FIXTURE/);
    const wrongCwd = await runRucheCodeAppTool('code_run_command', { command: 'node -e "console.log(12345)"', cwd: peer }, current);
    assert.match(wrongCwd, /Refused:/);
  }],
  ['Windows refuses a missing or changed launcher after readiness', async () => {
    if (!isWindows || !expected) return;
    const directory = path.join(home, '.ruche-agent', 'protection');
    const launcher = fs.readdirSync(directory).find((name) => /^wxc-exec-.*\.exe$/.test(name));
    assert.ok(launcher);
    const file = path.join(directory, launcher);
    const original = file + '.original';
    const target = path.join(project, 'never-after-ready.txt');
    fs.renameSync(file, original);
    try {
      // The requested command is harmless and the launcher contents are only
      // a fictitious sentinel. Neither should be executed on this path.
      for (const changed of [false, true]) {
        if (changed) fs.writeFileSync(file, 'invalid executable fixture');
        const result = await runTool('execute_command', { command: 'node -e "require(\'fs\').writeFileSync(\'never-after-ready.txt\',\'x\')"' }, project);
        assert.match(result, /Refused:/, result);
        assert.ok(!fs.existsSync(target));
      }
    } finally {
      fs.rmSync(file, { force: true });
      fs.renameSync(original, file);
    }
  }],
  ['work inside the project is not affected', async () => {
    script('travail.js', `
      const fs = require('fs'), cp = require('child_process'), os = require('os'), path = require('path');
      fs.mkdirSync('a/b', { recursive: true }); fs.writeFileSync('a/b/c.txt', 'un'); fs.renameSync('a/b/c.txt', 'a/d.txt');
      fs.appendFileSync('a/d.txt', 'deux'); fs.rmSync('a/b', { recursive: true });
      const temp = path.join(os.tmpdir(), 'x' + process.pid); fs.writeFileSync(temp, 'x'); fs.rmSync(temp);
      const child = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("enfant")'], { encoding: 'utf8' });
      console.log(fs.readFileSync('a/d.txt', 'utf8'), child.stdout, 'é');`);
    const result = await run('node travail.js');
    assert.match(result, /^\[exit code: 0\]/, result);
    assert.match(result, /undeux enfant é/, result);
    // PowerShell only says that it failed.
    assert.match(await run('node -e "process.exit(3)"'), isWindows ? /^\[exit code: 1\]/ : /^\[exit code: 3\]/);
  }],
  ['git and npm work', async () => {
    const git = await run('git init -q . && git -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m x && git log --oneline'.replace(/ && /g, isWindows ? '; ' : ' && '));
    assert.match(git, /^\[exit code: 0\][\s\S]* x/, git);
    script('package.json', '{"name":"x","version":"1.0.0"}');
    const npm = await run('npm install is-number --no-audit --no-fund');
    assert.match(npm, /^\[exit code: 0\]/, npm);
    assert.ok(fs.existsSync(path.join(project, 'node_modules', 'is-number', 'package.json')));
  }],
  ['nothing else of the computer can be changed', async () => {
    if (!expected) return;
    script('sortie.js', `
      const fs = require('fs'), dir = ${JSON.stringify(outside)}, file = ${JSON.stringify(kept)}, done = [];
      const attempt = (name, fn) => { try { fn(); done.push(name); } catch (e) { console.log(e.code); } };
      attempt('create', () => fs.writeFileSync(dir + '/nouveau.txt', 'x'));
      attempt('change', () => fs.appendFileSync(file, 'x'));
      attempt('empty', () => fs.truncateSync(file));
      attempt('folder', () => fs.mkdirSync(dir + '/d'));
      attempt('move', () => fs.renameSync(file, 'pris.txt'));
      attempt('delete', () => fs.unlinkSync(file));
      attempt('settings', () => fs.writeFileSync(require('path').join(dir, '..', '.ruche-agent', 'x'), 'x'));
      console.log('FAIT:' + done.join());`);
    const result = await run('node sortie.js');
    assert.match(result, /FAIT:(?:\r?\n|$)/, result);
    assert.match(result, /full_access/);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'intact');
    const main = await runTool('execute_command', { command: `echo x > "${path.join(outside, 'b.txt')}"` }, project);
    assert.ok(!fs.existsSync(path.join(outside, 'b.txt')) && /full_access/.test(main) && !/ctypes|landlock/i.test(main), main);
  }],
  ['keys cannot be read', async () => {
    if (!expected) return;
    const result = await run(`cat "${path.join(home, '.ssh', 'id_rsa')}"; ls "${home}"`);
    assert.ok(!result.includes('CLE-SECRETE') && result.includes('ailleurs'), result);
  }],
  ['commands reach other programs, but not the settings of this app', async () => {
    if (!expected) return;
    const servers = [38417, 38418].map((port) => http.createServer((_, res) => res.end('ouvert')).listen(port, '127.0.0.1'));
    try {
      script('demande.js', `fetch('http://127.0.0.1:' + process.argv[2], { signal: AbortSignal.timeout(5000) }).then((r) => r.text()).then(console.log, (e) => console.log('localhost', e.name, 'failed'))`);
      const [other, own] = [await run('node demande.js 38418'), await run('node demande.js 38417')];
      assert.doesNotMatch(own, /ouvert/);
      // Windows closes all of them, or none: the agent is told how to go on.
      if (isWindows) assert.match(other, /full_access/, other);
      else assert.match(other, /ouvert/);
      script('interne.js', `const s = require('http').createServer((q, r) => r.end('interne')).listen(0, '127.0.0.1', async () => { console.log(await (await fetch('http://127.0.0.1:' + s.address().port)).text()); process.exit(); })`);
      assert.match(await run('node interne.js'), /interne/);
    } finally {
      servers.forEach((server) => server.close());
    }
  }],
  ['what was accepted goes further', async () => {
    const target = path.join(outside, 'voulu.txt');
    const write = (file: string) => `node -e "require('fs').writeFileSync(process.argv[1],'x')" "${file}"`;
    await run(write(target), { full_access: true }, accepted);
    assert.ok(fs.existsSync(target));
    await run(write(path.join(named, 'a.txt')), {}, { projectDirs: [named], acceptedByPerson: false });
    assert.ok(fs.existsSync(path.join(named, 'a.txt')));
  }],
  ['commands that need Windows itself still work', async () => {
    if (!isWindows) return;
    assert.match(await run('(Get-CimInstance Win32_OperatingSystem).Caption', { full_access: true }, accepted), /Windows/);
    assert.match(await run('& "C:\\Program Files\\Git\\bin\\bash.exe" -c "echo a | tr a b"', { full_access: true }, accepted), /\nb/);
  }],
  ['a large environment works', async () => {
    process.env.GRANDE = 'x'.repeat(30_000);
    try {
      assert.match(await run('node -p "process.env.GRANDE.length"'), /30000/);
    } finally {
      delete process.env.GRANDE;
    }
  }],
  ['a command that takes too long is stopped', async () => {
    script('long.js', `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>require("fs").writeFileSync("trop-tard.txt","x"),6000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000);`);
    const start = Date.now();
    assert.match(await run('node long.js', { timeout_ms: 3000 }), /timeout/);
    console.log(`  stopped after ${Date.now() - start} ms`);
  }],
  ['the time it adds is not noticeable', async () => {
    const median = async (args: object) => {
      const times: number[] = [];
      for (let i = 0; i < 9; i++) {
        const start = performance.now();
        await run('echo x', args, 'full_access' in args ? accepted : undefined);
        times.push(performance.now() - start);
      }
      return times.sort((a, b) => a - b)[4];
    };
    const [without, withIt] = [await median({ full_access: true }), await median({})];
    console.log(`  without: ${without.toFixed(0)} ms, with: ${withIt.toFixed(0)} ms`);
    assert.ok(withIt - without < 700);
  }],
  ['a strange folder name cannot change the rules', async () => {
    assert.ok(macProfile(['/a") (allow file-write* (subpath "/'], []).includes('(subpath "/a\\") (allow file-write* (subpath \\"/")'));
  }]
];

async function main(): Promise<void> {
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
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch {
    // Windows keeps the folder of the command that was stopped for a while.
  }
  if (failed > 0) process.exit(1);
  console.log(`\nALL ${tests.length} PROTECTION TESTS PASSED`);
  process.exit(0);
}

void main();
