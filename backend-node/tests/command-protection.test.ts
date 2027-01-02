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
const run = (command: string, args: object = {}, context = { projectDirs: [] as string[], acceptedByPerson: false }): Promise<string> =>
  withCommandContext(context, () => runRucheCodeAppTool('code_run_command', { command, ...args }, project));

const tests: [string, () => Promise<void>][] = [
  ['the system protects commands where it can', async () => assert.equal(await isProtectionAvailable(), expected)],
  ['the folder of a conversation works like a project', async () => {
    const workspace = path.join(home, '.ruche-agent', 'workspaces', 'un');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a.js'), `require('fs').writeFileSync('b.txt','x');console.log(require('./c').d, require('fs').realpathSync('.').length > 5)`);
    fs.writeFileSync(path.join(workspace, 'c.js'), 'exports.d = 42');
    const result = await runTool('execute_command', { command: 'node a.js' }, workspace);
    assert.match(result, /42 true/, result);
    fs.writeFileSync(path.join(workspace, 'e.js'), `const fs = require('fs'); for (const f of ['app.db', 'protection/x']) try { fs.readFileSync('../../' + f); console.log('LU ' + f) } catch (e) { console.log(e.code) }`);
    fs.mkdirSync(path.join(home, '.ruche-agent', 'protection'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ruche-agent', 'protection', 'x'), '');
    if (expected) assert.doesNotMatch(await runTool('execute_command', { command: 'node e.js' }, workspace), /LU/);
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
    await run(write(target), { full_access: true });
    assert.ok(fs.existsSync(target));
    await run(write(path.join(named, 'a.txt')), {}, { projectDirs: [named], acceptedByPerson: false });
    assert.ok(fs.existsSync(path.join(named, 'a.txt')));
  }],
  ['commands that need Windows itself still work', async () => {
    if (!isWindows) return;
    assert.match(await run('(Get-CimInstance Win32_OperatingSystem).Caption'), /Windows/);
    assert.match(await run('& "C:\\Program Files\\Git\\bin\\bash.exe" -c "echo a | tr a b"'), /\nb/);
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
        await run('echo x', args);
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
