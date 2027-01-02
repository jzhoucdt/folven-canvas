import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

const browserState = new WeakMap();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export function findChromium(override) {
  const candidates = override ? [override] : [
    process.env.CHROME_PATH,
    ...(process.platform === 'win32' ? [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    ] : [
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ]),
  ];
  return candidates.filter(Boolean).map((path) => resolve(path)).find(existsSync) ?? null;
}

export async function waitFor(predicate, { timeoutMs = 30_000, label = 'condition', intervalMs = 50 } = {}) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await predicate();
    if (value) return value;
    await pause(intervalMs);
  } while (performance.now() < deadline);
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
}

export async function serveHarness(routes) {
  const assets = new Map(Object.entries(routes).map(([route, file]) => [
    route,
    {
      body: readFileSync(new URL(file, import.meta.url)),
      type: file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
    },
  ]));
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0];
    const asset = assets.get(path);
    if (request.method !== 'GET' || !asset) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' }).end(asset.body);
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done, reject) => {
      server.close((error) => error ? reject(error) : done());
      server.closeAllConnections();
    }),
  };
}

export function startChromium({ executable, profileDir, extraArgs = [] }) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--enable-precise-memory-info',
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    ...extraArgs,
    'about:blank',
  ];
  const proc = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const state = { stderr: '', debuggerUrl: null, error: null };
  browserState.set(proc, state);
  proc.stderr.setEncoding('utf8').on('data', (chunk) => {
    state.stderr += chunk;
    state.debuggerUrl ??= state.stderr.match(/DevTools listening on (ws:\/\/[^\s]+)(?:\s|$)/)?.[1];
    state.stderr = state.stderr.slice(-8_192);
  });
  proc.on('error', (error) => { state.error = error; });
  return proc;
}

async function openSession(url) {
  const ws = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    pending.get(id)?.complete(result, error);
  });
  ws.addEventListener('close', () => {
    for (const { fail } of pending.values()) fail(new Error('Chromium CDP connection closed'));
  });
  await new Promise((done, reject) => {
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error('Timed out opening Chromium CDP WebSocket'));
    }, 10_000);
    ws.addEventListener('open', () => {
      clearTimeout(timeout);
      done();
    }, { once: true });
    ws.addEventListener('error', () => {
      clearTimeout(timeout);
      ws.close();
      reject(new Error('Could not open Chromium CDP WebSocket'));
    }, { once: true });
  });
  return {
    send(method, params = {}) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('Chromium CDP connection closed');
      const id = ++nextId;
      return new Promise((done, reject) => {
        const settle = (callback, value) => {
          clearTimeout(timeout);
          pending.delete(id);
          callback(value);
        };
        const fail = (error) => settle(reject, error);
        const timeout = setTimeout(() => fail(new Error(`CDP ${method} timed out`)), 30_000);
        pending.set(id, {
          complete: (result, error) => error
            ? fail(new Error(`CDP ${method}: ${error.message}`))
            : settle(done, result),
          fail,
        });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          fail(error);
        }
      });
    },
    close: () => ws.close(),
  };
}

export async function connectChromium(proc, profileDir, { timeoutMs = 30_000 } = {}) {
  const state = browserState.get(proc);
  await waitFor(() => {
    if (state.error) throw state.error;
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`Chromium exited (${proc.exitCode ?? proc.signalCode}): ${state.stderr.trim()}`);
    }
    // The stderr announcement belongs to this process. The profile file can survive a hard kill.
    return state.debuggerUrl;
  }, { timeoutMs, label: 'Chromium DevTools startup' });
  const { host } = new URL(state.debuggerUrl);
  const debugOrigin = `http://${host}`;
  const targets = await waitFor(async () => {
    try {
      const response = await fetch(`${debugOrigin}/json/list`, { signal: AbortSignal.timeout(1_000) });
      if (!response.ok) return undefined;
      return (await response.json()).find((target) => target.type === 'page' && target.url === 'about:blank');
    } catch {
      return undefined;
    }
  }, { timeoutMs, label: 'Chromium page target' });
  const response = await fetch(`${debugOrigin}/json/version`, { signal: AbortSignal.timeout(2_000) });
  const { Browser: version } = await response.json();
  const session = await openSession(targets.webSocketDebuggerUrl);
  return { ...session, version, profileDir };
}

export async function stopChromium(proc) {
  if (!proc?.pid) return;
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  if (exited()) return;
  const state = browserState.get(proc);
  let browser;
  try {
    if (state.debuggerUrl) {
      browser = await openSession(state.debuggerUrl);
      // Closing the browser can disconnect CDP before it acknowledges Browser.close.
      await browser.send('Browser.close').catch(() => {});
      await waitFor(exited, {
        timeoutMs: 8_000, label: 'Chromium shutdown',
      });
    }
  } catch {
    // Use the owned child process for shutdown if the browser endpoint is unavailable.
  } finally {
    browser?.close();
  }
  if (!exited()) {
    proc.kill('SIGKILL');
    await waitFor(exited, {
      timeoutMs: 15_000, label: 'Chromium process exit',
    });
  }
}

export async function evaluatePage(session, expression) {
  const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
