import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32', 'Run this on a disposable Windows runner.');
assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run this on a disposable GitHub runner.');

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');
const out = join(root, '.local/windows-always-on');
const electron = join(root, 'desktop/node_modules/electron/dist/electron.exe');
const profile = join(tmpdir(), 'nod-always-on-profile');
const local = join(profile, 'profiles/local');
const startupLog = join(local, 'logs/startup.log');
const cdpPort = 9341;
const receipt = { checks: [] };
await mkdir(out, { recursive: true });

function record(name, ok, details = {}) {
  receipt.checks.push({ name, ok, ...details });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(details)}`);
}

async function shell(file, args, options = {}) {
  try {
    const { stdout, stderr } = await run(file, args, { windowsHide: true, ...options });
    return `${stdout}${stderr}`;
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}${error.message}`;
  }
}

const powercfg = (...args) => shell('powercfg.exe', args);

async function requests() {
  return powercfg('/requests');
}

function section(text, name) {
  const match = new RegExp(`${name}:\\r?\\n([\\s\\S]*?)(?:\\r?\\n\\r?\\n|$)`).exec(text);
  return match ? match[1].trim() : '';
}

async function until(check, ms, step = 1000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await delay(step);
  }
}

async function pages() {
  try {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return list.filter((item) => item.type === 'page');
  } catch {
    return null;
  }
}

async function evaluate(match, expression) {
  const target = (await pages())?.find((item) => item.url.startsWith(match));
  if (!target) throw new Error(`No page starting with ${match}.`);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done) => socket.addEventListener('open', done, { once: true }));
  socket.send(
    JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }),
  );
  const reply = await new Promise((done) =>
    socket.addEventListener('message', (event) => {
      const value = JSON.parse(event.data);
      if (value.id === 1) done(value);
    }),
  );
  socket.close();
  if (reply.result?.exceptionDetails)
    throw new Error(JSON.stringify(reply.result.exceptionDetails).slice(0, 600));
  return reply.result?.result?.value;
}

const appLog = createWriteStream(join(out, 'electron.log'), { flags: 'a' });
const appEnv = {
  ...process.env,
  NOD_DESKTOP_USER_DATA: profile,
  NOD_ANALYTICS_ENABLED: 'false',
  NOD_FEEDBACK_URL: '',
};
function launch(args = []) {
  const child = spawn(electron, [join(root, 'desktop'), `--remote-debugging-port=${cdpPort}`, ...args], {
    env: appEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  child.stdout.pipe(appLog, { end: false });
  child.stderr.pipe(appLog, { end: false });
  return child;
}

async function logLines() {
  return (await readFile(startupLog, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean);
}

async function listeningCount() {
  return (await logLines()).filter((line) => line.includes('Background service step: listening'))
    .length;
}

async function engineOwner(port) {
  const text = await shell('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
  ]);
  return Number(text.trim()) || undefined;
}

async function alive(pid) {
  const text = await shell('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  return text.includes(`"${pid}"`);
}

async function quitApp(app) {
  await shell(electron, [join(root, 'desktop'), '--quit'], { timeout: 60_000, env: appEnv });
  await until(async () => !(await alive(app.pid)), 90_000);
}

const fakeModel = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  if (request.url.endsWith('/models')) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list', data: [{ id: 'synthetic-model', object: 'model' }] }));
  }
  if (request.url.endsWith('/chat/completions')) {
    const input = JSON.parse(body || '{}');
    const message = { role: 'assistant', content: 'Synthetic reply.' };
    const base = { id: 'synthetic', created: 0, model: 'synthetic-model' };
    if (input.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
      return response.end('data: [DONE]\n\n');
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    return response.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  }
  response.writeHead(404);
  response.end();
});
await new Promise((done) => fakeModel.listen(55462, '127.0.0.1', done));

receipt.sleepStates = await powercfg('/a');
console.log(receipt.sleepStates);

const probe = spawn(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$code = @'
using System;
using System.Runtime.InteropServices;
public static class NodPower {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Reason { public uint Version; public uint Flags; public string Text; }
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr PowerCreateRequest(ref Reason reason);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool PowerSetRequest(IntPtr handle, int type);
}
'@
Add-Type -TypeDefinition $code
$reason = New-Object NodPower+Reason
$reason.Version = 0
$reason.Flags = 1
$reason.Text = 'Nod probe: system required'
$handle = [NodPower]::PowerCreateRequest([ref]$reason)
if (-not [NodPower]::PowerSetRequest($handle, 1)) { throw "PowerSetRequest failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
Write-Output 'held'
[Console]::In.ReadLine() | Out-Null`,
  ],
  { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
);
let probeOutput = '';
probe.stdout.on('data', (chunk) => (probeOutput += chunk));
probe.stderr.on('data', (chunk) => (probeOutput += chunk));
const held = await until(() => probeOutput.includes('held') || probe.exitCode !== null, 60_000, 500);
const probeRequests = await requests();
record('PowerShell helper can take a system-required request', Boolean(held) && /Nod probe: system required/.test(section(probeRequests, 'SYSTEM')), {
  system: section(probeRequests, 'SYSTEM').slice(0, 400),
  output: probeOutput.slice(0, 400),
});
probe.stdin.end();
probe.kill();

let app = launch();
try {
  assert.ok(await until(async () => (await pages())?.some((page) => page.url.startsWith('nod-setup')), 180_000), 'The setup window did not open.');
  const prepared = await evaluate(
    'nod-setup',
    `(async () => { await window.nodDesktop.saveSettings({ welcome: { usageData: false, continued: true } }); const s = await window.nodDesktop.prepare(); return { phase: s.phase, message: s.message, error: s.error }; })()`,
  );
  record('Local engine starts', prepared?.phase === 'ready', prepared);
  const enginePage = await until(async () => (await pages())?.find((page) => page.url.startsWith('http://127.0.0.1')), 60_000);
  const origin = new URL(enginePage.url).origin;
  const port = Number(new URL(enginePage.url).port);
  await until(
    () => evaluate(origin, `document.readyState === 'complete' && location.origin === ${JSON.stringify(origin)}`).catch(() => false),
    60_000,
  );
  const api = (path, method = 'GET', body) =>
    evaluate(
      origin,
      `fetch(${JSON.stringify(origin + path)}, { method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ''} }).then(async (r) => ({ status: r.status, body: (await r.text()).slice(0, 300) }))`,
    );
  record('Fake model connects', (await api('/api/models/endpoints', 'POST', { url: 'http://127.0.0.1:55462/v1' })).status === 200);
  const account = await api('/api/account', 'PATCH', { onboardingCompleted: true });
  const login = await evaluate(
    origin,
    `window.nodDesktop.saveSettings({ launchAtLogin: true, onboardingPreferenceStep: 'complete' }).then((v) => v.launchAtLogin, (e) => 'error: ' + e.message)`,
  );
  const finished = await evaluate(origin, `window.nodDesktop.saveSettings({ onboardingCompleted: true }).then(() => 'ok', (e) => 'error: ' + e.message)`);
  record('Onboarding finishes', account.status === 200 && finished === 'ok', { account: account.status, finished });
  const run = await shell('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run']);
  record('Open at login registers a --background launch', login === true && /electron\.exe"?\s+--background/i.test(run), {
    login,
    entry: run.split(/\r?\n/).filter((line) => /electron/i.test(line)).join(' ').slice(0, 300),
  });
  const schedule = await api('/api/schedules', 'POST', {
    title: 'Synthetic briefing',
    prompt: 'Say good morning.',
    kind: 'recurring',
    cron: '0 8 * * *',
    timeZone: 'Europe/Berlin',
  });
  record('Schedule saved', schedule.status === 200);
  const held = (text) =>
    /electron\.exe/i.test(section(text, 'EXECUTION')) || /electron\.exe/i.test(section(text, 'SYSTEM'));
  const idle = await until(async () => {
    const status = await api('/api/desktop/status');
    return status.status === 200 && JSON.parse(status.body).running.length === 0;
  }, 300_000, 3000);
  await delay(75_000);
  const on = await requests();
  const saveAwake = (keepAwake) =>
    evaluate(origin, `window.nodDesktop.savePreferences({ keepAwake: ${keepAwake} }).then((v) => v.keepAwake)`);
  await saveAwake(false);
  await delay(3000);
  const off = await requests();
  await saveAwake(true);
  await delay(3000);
  const back = await requests();
  record('Keep-awake holds a power request while idle with a schedule, and the setting releases it', Boolean(idle) && held(on) && !held(off) && held(back), {
    idle: Boolean(idle),
    on: held(on),
    off: held(off),
    back: held(back),
    execution: section(on, 'EXECUTION').slice(0, 300),
    system: section(on, 'SYSTEM').slice(0, 300),
    battery: await shell('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Battery | Measure-Object).Count']),
  });

  await evaluate(origin, 'window.close(), true').catch(() => {});
  const closed = await until(async () => (await pages())?.length === 0, 20_000, 500);
  const settings = JSON.parse(await readFile(join(local, 'settings.json'), 'utf8'));
  const engineStill = await engineOwner(port);
  record('Closing the window keeps Nod on', Boolean(closed) && (await alive(app.pid)) && Boolean(engineStill), {
    keptOnNotice: settings.keptOnNotice === true,
    engine: Boolean(engineStill),
  });

  const before = await listeningCount();
  if (engineStill) await shell('taskkill.exe', ['/F', '/PID', String(engineStill)]);
  const restarted = await until(async () => (await listeningCount()) > before, 60_000);
  record('A killed engine restarts by itself', Boolean(restarted), {
    tail: (await logLines()).slice(-4).map((line) => line.slice(0, 160)),
  });

  await quitApp(app);
  record('--quit turns Nod off', !(await alive(app.pid)));

  const beforeBackground = await listeningCount();
  app = launch(['--background']);
  const started = await until(async () => (await listeningCount()) > beforeBackground, 180_000);
  await delay(3000);
  const visible = await pages();
  record('A --background launch starts without a window', Boolean(started) && Array.isArray(visible) && visible.length === 0, {
    pages: visible?.length,
  });
} catch (error) {
  record('Run finished without an exception', false, { error: String(error?.stack ?? error).slice(0, 800) });
} finally {
  if (app.exitCode === null) await quitApp(app).catch(() => {});
  fakeModel.close();
  await writeFile(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2));
  await writeFile(join(out, 'startup.log'), (await logLines()).join('\n'));
  appLog.end();
}
const failed = receipt.checks.filter((check) => !check.ok);
console.log(`${receipt.checks.length - failed.length} passed, ${failed.length} failed`);
process.exitCode = failed.length ? 1 : 0;
