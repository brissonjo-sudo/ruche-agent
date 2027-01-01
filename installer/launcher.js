// Entry point of the installed app: starts the compiled backend with the
// bundled Node.js, then opens the interface in the browser.
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const backend = path.join(__dirname, 'backend-node');
process.title = 'Ruche Agent';
process.chdir(backend); // .env is read from the current folder
require(path.join(backend, 'node_modules', 'dotenv')).config();
// Agents and MCP servers run `node` and `npx`, which may not be installed here.
process.env.PATH = path.dirname(process.execPath) + path.delimiter + process.env.PATH;

const port = Number(process.env.PORT) || 3010;
const address = `http://localhost:${port}`;

function isRunning() {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2000 }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve(body === '{"status":"ok"}'));
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

function openBrowser() {
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', address], { detached: true, stdio: 'ignore' }).unref();
}

// Without this the window closes before anyone can read the error.
function keepWindowOpen(error) {
  console.error(error);
  if (error.code === 'EADDRINUSE') console.error(`\nAnother program already uses port ${port}.`);
  console.error('\nRuche Agent could not start. Press Enter to close this window.');
  process.stdin.once('data', () => process.exit(1));
}

async function main() {
  if (await isRunning()) {
    openBrowser();
    return;
  }
  console.log('Starting Ruche Agent...');
  process.on('uncaughtException', keepWindowOpen);
  require(path.join(backend, 'dist', 'server.js'));
  while (!(await isRunning())) await new Promise((resolve) => setTimeout(resolve, 200));
  process.off('uncaughtException', keepWindowOpen);
  openBrowser();
  console.log(`\nRuche Agent is running: ${address}\nClose this window to stop it.\n`);
}
main();
