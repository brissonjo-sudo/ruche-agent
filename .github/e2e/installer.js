const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const root = path.join(__dirname, '..', '..'), shots = path.join(root, 'shots'); fs.mkdirSync(shots, { recursive: true });
const out = []; let failed = 0;
const note = (t) => { console.log(t); out.push('- ' + t); };
const check = (name, ok, extra = '') => { if (!ok) failed++; note(`${ok ? 'PASS' : 'FAIL'} ${name}${extra !== '' ? ' (' + extra + ')' : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const secs = (t) => ((Date.now() - t) / 1000).toFixed(1) + ' s';
const setup = path.join(root, 'installer', 'output', fs.readdirSync(path.join(root, 'installer', 'output')).find((f) => f.endsWith('.exe')));
const sys = 'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path|npm_|node|runner_|github_|java|python|nvm|choco)/i.test(k))); bare.Path = sys;
const health = async () => { try { return (await fetch('http://127.0.0.1:3010/health', { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
const api = async (m, p, b) => (await fetch('http://127.0.0.1:3010' + p, { method: m, headers: b ? { 'Content-Type': 'application/json' } : {}, body: b && JSON.stringify(b) })).json();
const ps = (c) => spawnSync('powershell.exe', ['-NoProfile', '-Command', c], { encoding: 'utf8' }).stdout.trim();
const size = (d) => { let s = 0, n = 0; for (const f of fs.readdirSync(d, { recursive: true, withFileTypes: true })) if (f.isFile()) { n++; s += fs.statSync(path.join(f.parentPath, f.name)).size; } return `${(s / 1e6).toFixed(0)} Mo, ${n} fichiers`; };
function install(log, ...extra) { const t = Date.now(); const r = spawnSync(setup, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/LOG=${path.join(shots, log)}`, ...extra], { env: bare, timeout: 600000 }); return { code: r.status, time: secs(t) }; }
let log = '';
function launch(app) { log = ''; const c = spawn(path.join(app, 'node', 'node.exe'), [path.join(app, 'launcher.js')], { cwd: app, env: bare, detached: true }); for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (log += d)); c.on('exit', (code) => (c.code = code ?? 'tué')); return c; }
async function ready(max = 90) { const t = Date.now(); while (Date.now() - t < max * 1000) { if (await health()) return secs(t); await sleep(150); } return null; }
const closeBrowser = () => spawnSync('taskkill', ['/F', '/IM', 'msedge.exe'], { stdio: 'ignore' });
async function uninstall(app) { const t = Date.now(); spawnSync(path.join(app, 'unins000.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { env: bare }); for (let i = 0; i < 120 && fs.existsSync(path.join(app, 'unins000.exe')); i++) await sleep(500); await sleep(1500); return secs(t); }

(async () => {
  note(`installateur : ${(fs.statSync(setup).size / 1e6).toFixed(1)} Mo`);
  const app = path.join(process.env.LOCALAPPDATA, 'Programs', 'Ruche Agent'), data = path.join(os.homedir(), '.ruche-agent');
  check('Node absent du chemin de test', spawnSync('where.exe', ['node'], { env: bare }).status !== 0);

  spawnSync('reg', ['add', 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge', '/v', 'HideFirstRunExperience', '/t', 'REG_DWORD', '/d', '1', '/f']);
  // fenêtres de l'installateur, en français
  const w = spawn(setup, ['/LANG=fr'], { env: bare }); await sleep(6000);
  const shot = (n) => ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); $i.Save('${path.join(shots, n)}')`);
  shot('assistant.png'); spawnSync('taskkill', ['/T', '/F', '/PID', String(w.pid)]); spawnSync('taskkill', ['/F', '/IM', 'RucheAgent-Setup-1.0.0.tmp']);

  let r = install('install.log', '/LANG=fr'); check('installation', r.code === 0, r.time); if (r.code) return;
  note('une fois installé : ' + size(app));
  const lnk = ps(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut("$([Environment]::GetFolderPath('Programs'))\\Ruche Agent.lnk"); $s.TargetPath+'|'+$s.Arguments+'|'+$s.IconLocation`); check('raccourci du menu Démarrer', lnk.includes('Ruche Agent\\node\\node.exe|"') && lnk.includes('launcher.js'), lnk);
  check('inscrit dans Applications installées', ps(`(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*) | ? DisplayName -like 'Ruche*' | % DisplayName`).includes('Ruche Agent'));
  // bibliothèques Microsoft requises
  const need = new Set(); for (const f of fs.readdirSync(app, { recursive: true })) if (/\.(node|dll)$/.test(f)) { const b = fs.readFileSync(path.join(app, f)).toString('latin1'); if (/x64|win32|build/.test(f)) for (const m of b.match(/(VCRUNTIME140(_1)?|MSVCP140|VCOMP140)\.dll/gi) || []) need.add(f.split('\\').slice(-3).join('/') + ' -> ' + m); } check('aucun composant Visual C++ à installer', need.size === 0, [...need].join(' ; '));

  let c = launch(app), t = await ready(); check('premier lancement', t, t); if (!t) { console.log(log); return; } await sleep(2500);
  check('aucune erreur au démarrage', !/Error|MODULE_NOT_FOUND/.test(log)); check('adresse affichée', /Ruche Agent is running: http:\/\/localhost:3010/.test(log)); console.log(log); fs.writeFileSync(path.join(shots, 'lancement.txt'), log);
  check('navigateur ouvert', ps('(Get-Process msedge,chrome,firefox -EA 0).Count') > 0, ps('(Get-Process msedge,chrome,firefox -EA 0 | select -Unique Name).Name')); await sleep(2000); shot('navigateur.png'); closeBrowser();
  const html = await (await fetch('http://127.0.0.1:3010/')).text(); check('interface servie', html.includes('/_app/immutable/'));
  const asset = html.match(/\/_app\/immutable\/[^"']+\.js/)[0]; check('fichiers de l\'interface', (await fetch('http://127.0.0.1:3010' + asset)).ok);
  const skills = await api('GET', '/api/skills'); check('skills fournis', skills.filter((s) => s.source === 'bundled').length > 10, skills.length);
  await api('POST', '/api/settings', { language: 'fr' }); const cb = await (await fetch('http://127.0.0.1:3010/api/auth/google/callback?error=access_denied')).text(); check('page OAuth traduite', !/[A-Z]{3,}\$[A-Z_]+/.test(cb));
  for (const f of ['word/corporate.docx', 'pdf/modern.html']) check('modèle ' + f, fs.existsSync(path.join(app, 'backend-node/agent/subagents/office/templates', f)));
  const npx = spawnSync('cmd.exe', ['/c', 'npx', '--version'], { env: { ...bare, Path: path.join(app, 'node') + ';' + sys }, encoding: 'utf8' }); check('npx fourni', npx.status === 0, npx.stdout.trim());
  const nat = spawnSync(path.join(app, 'node', 'node.exe'), ['-e', "require('sharp');require('@napi-rs/canvas');require('better-sqlite3')(':memory:');require('tesseract.js');require('exceljs');require('googleapis');require('eslint');require('eslint-plugin-security');require('pdf-parse');require('officeparser');require('playwright');require('mssql');require('pg');require('mysql2');console.log('ok')"], { cwd: path.join(app, 'backend-node'), env: bare, encoding: 'utf8' }); check('bibliothèques chargées', nat.stdout.includes('ok'), nat.stderr.slice(0, 400));
  const mem = await api('POST', '/api/memory', { kind: 'user', content: 'Souvenir gardé' });

  const second = launch(app); for (let i = 0; i < 40 && second.code === undefined; i++) await sleep(250); check('deuxième clic : rouvre seulement le navigateur', second.code === 0 && !log.includes('Starting'), second.code); await sleep(1500); closeBrowser();

  // mise à jour pendant que l'application tourne
  const env = path.join(app, 'backend-node', '.env'); fs.appendFileSync(env, '\nGOOGLE_CLIENT_ID=test\n'); const old = path.join(app, 'backend-node', 'dist', 'ancien.js'); fs.writeFileSync(old, '');
  r = install('update.log'); check('mise à jour, application ouverte', r.code === 0, r.time + ', code ' + r.code); await sleep(1000); check('application fermée par la mise à jour', c.code !== undefined, c.code); check('ancien fichier retiré', !fs.existsSync(old)); check('.env conservé', fs.readFileSync(env, 'utf8').includes('GOOGLE_CLIENT_ID=test'));
  ps(`Start-Process "$([Environment]::GetFolderPath('Programs'))\\Ruche Agent.lnk"`); t = await ready(); check('lancement par le raccourci après mise à jour', t, t); await sleep(9000); shot('application.png'); spawnSync('taskkill', ['/F', '/IM', 'msedge.exe']); await sleep(1000); shot('fenetre.png'); if (t) check('souvenir conservé', (await api('GET', '/api/memory')).some((m) => m.id === mem.id)); await sleep(2000); closeBrowser();

  // désinstallation pendant que l'application tourne
  t = await uninstall(app); check('désinstallation, application ouverte', !fs.existsSync(app), t + (fs.existsSync(app) ? ' reste : ' + fs.readdirSync(app, { recursive: true }).slice(0, 8).join(' ') : '')); check('application fermée', !(await health())); check('données personnelles conservées', fs.existsSync(data)); check('raccourci retiré', ps(`Test-Path "$([Environment]::GetFolderPath('Programs'))\\Ruche Agent.lnk"`) === 'False');

  // dossier avec accent et apostrophe, puis port occupé
  const odd = path.join(os.homedir(), "Élodie d'Arc & fils", 'Ruche Agent'); r = install('accent.log', `/DIR=${odd}`); check('dossier avec accent, apostrophe et &', r.code === 0, r.time);
  const srv = net.createServer((s) => s.on('error', () => {})).listen(3010, '127.0.0.1'); await sleep(300); c = launch(odd); await sleep(9000); check('port occupé : message clair, fenêtre gardée', /Another program already uses port 3010/.test(log) && c.code === undefined, c.code); fs.writeFileSync(path.join(shots, 'port-occupe.txt'), log); c.stdin.write('\n'); await sleep(1000); check('Entrée ferme la fenêtre', c.code === 1, c.code); srv.close(); await sleep(500);
  c = launch(odd); t = await ready(); check('lancement depuis ce dossier', t, t); if (!t) console.log(log); await sleep(1500); closeBrowser(); t = await uninstall(odd); check('désinstallation de ce dossier', !fs.existsSync(odd) && !(await health()), t);
})().catch((e) => { failed++; note('FAIL exception ' + (e.stack || e)); console.log(log.slice(-3000)); }).finally(() => {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.join('\n') + '\n'); fs.writeFileSync(path.join(shots, 'resultat.txt'), `${failed} échec(s)\n` + out.join('\n')); process.exit(failed ? 1 : 0); });
