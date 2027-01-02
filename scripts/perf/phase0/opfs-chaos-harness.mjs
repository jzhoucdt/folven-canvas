import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, writeJson } from '../common.mjs';
import {
  connectChromium, evaluatePage, findChromium, serveHarness, startChromium, stopChromium, waitFor,
} from './browser-support.mjs';

const PROFILE_PREFIX = 'phase0-opfs-';
const HELP = 'Usage: node scripts/perf/phase0/opfs-chaos-harness.mjs [--require-browser] [--chrome <path>] [--frames <N>] [--timeout-ms <N>] [--out <file>]';
const CHAOS_BROWSER_ARGS = ['--disable-crashpad-for-testing'];
const WINDOWS_CODE_PAGES = { 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 65001: 'utf-8' };

export function parseOpfsChaosArgs(argv) {
  const args = parseArgs(argv);
  const frames = Number(args.frames ?? 8);
  const timeoutMs = Number(args['timeout-ms'] ?? 30_000);
  for (const [flag, number] of [['frames', frames], ['timeout-ms', timeoutMs]]) {
    if (args[flag] === true || !Number.isSafeInteger(number) || number <= 0 || number > 0x7fffffff) {
      throw new Error(`--${flag} requires a positive integer up to 2147483647`);
    }
  }
  for (const flag of ['chrome', 'out']) {
    if (args[flag] === true || args[flag] === '') throw new Error(`--${flag} requires a path`);
  }
  return { frames, timeoutMs, requireBrowser: args['require-browser'] === true, chrome: args.chrome, out: args.out, help: args.help === true };
}

async function runWorker(session, origin, stage, frames, timeoutMs) {
  const query = new URLSearchParams({ stage, frames, timeoutMs });
  const url = `${origin}/?${query}`;
  const navigation = await session.send('Page.navigate', { url });
  if (navigation.errorText) throw new Error(navigation.errorText);
  return waitFor(async () => {
    let page;
    try {
      page = await evaluatePage(session, '({ url: location.href, state: window.opfsChaosState })');
    } catch (error) {
      if (!/context.*(destroyed|not found)|Cannot find context/i.test(error.message)) throw error;
      return undefined;
    }
    if (page.url !== url) return undefined;
    const { state } = page;
    if (state?.error) throw new Error(`OPFS ${stage} worker: ${state.error}`);
    return state?.result;
  }, { timeoutMs, label: `OPFS ${stage} worker`, intervalMs: 25 });
}

function taskkillDecoder() {
  const result = spawnSync('chcp.com', [], { encoding: 'ascii', windowsHide: true, timeout: 2_000 });
  const page = /\b(\d+)\s*$/.exec(result.stdout ?? '')?.[1];
  for (const label of [WINDOWS_CODE_PAGES[page], `cp${page}`, `windows-${page}`, 'utf-8']) {
    if (!label) continue;
    try {
      return new TextDecoder(label, { fatal: true });
    } catch {
      // Some OEM code pages are unavailable in TextDecoder. Keep their original bytes below.
    }
  }
}

function taskkillOutput(decoder, label, bytes) {
  if (!bytes) return { [label]: '' };
  try {
    return { [label]: decoder.decode(bytes).trim() };
  } catch {
    return { [label]: bytes.toString('utf8').trim(), [`${label}Base64`]: bytes.toString('base64') };
  }
}

function hardKill(proc, timeoutMs, decoder) {
  const pid = proc.pid;
  if (process.platform === 'win32') {
    const args = ['/F', '/T', '/PID', String(pid)];
    const result = spawnSync('taskkill', args, { timeout: timeoutMs, windowsHide: true });
    const stdout = taskkillOutput(decoder, 'stdout', result.stdout);
    // /T can report a child error after successfully terminating the browser.
    // The first PID on each success line is the process that was terminated.
    const rootTerminated = result.status === 0 || stdout.stdout.split(/\r?\n/).some(
      (line) => line.match(/\bPID\s+(\d+)\b/i)?.[1] === String(pid),
    );
    const report = {
      command: ['taskkill', ...args].join(' '),
      pid,
      exitCode: result.status,
      rootTerminated,
      ...stdout,
      ...taskkillOutput(decoder, 'stderr', result.stderr),
    };
    if (result.error || !rootTerminated) {
      throw new Error(`Windows hard kill failed: ${JSON.stringify(report)}`, { cause: result.error });
    }
    return report;
  }
  process.kill(pid, 'SIGKILL');
  return { command: `process.kill(${pid}, 'SIGKILL')`, pid, signal: 'SIGKILL' };
}

async function removeProfile(profileDir, tempRoot) {
  const target = resolve(profileDir);
  if (dirname(target) !== tempRoot || !basename(target).startsWith(PROFILE_PREFIX)) {
    throw new Error(`Unexpected temporary profile location: ${target}`);
  }
  await rm(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}

export async function runOpfsChaos({ chrome, frames = 8, timeoutMs = 30_000, requireBrowser = false } = {}) {
  const executable = findChromium(chrome);
  if (!executable) {
    if (requireBrowser || chrome) throw new Error('Chromium was not found. Set CHROME_PATH or pass --chrome <path>.');
    return { skipped: true, reason: 'no_chromium_binary' };
  }

  const decoder = process.platform === 'win32' ? taskkillDecoder() : undefined;
  const tempRoot = resolve(tmpdir());
  const profileDir = await mkdtemp(join(tempRoot, PROFILE_PREFIX));
  let server;
  let proc;
  let session;
  let failure;
  try {
    server = await serveHarness({
      '/': 'opfs-chaos.html',
      '/opfs-chaos-worker.mjs': 'opfs-chaos-worker.mjs',
      '/storage-adapter-chaos.mjs': 'storage-adapter-chaos.mjs',
    });
    proc = startChromium({ executable, profileDir, extraArgs: CHAOS_BROWSER_ARGS });
    session = await connectChromium(proc, profileDir, { timeoutMs });
    const beforeKill = await runWorker(session, server.origin, 'prepare', frames, timeoutMs);
    if (!beforeKill.handleOpen || !beforeKill.inFlight || beforeKill.committedFrames !== frames || beforeKill.trailingBytes <= 0) {
      throw new Error('OPFS worker did not reach the live-handle hard-kill checkpoint');
    }

    const killedBrowser = proc;
    const kill = hardKill(killedBrowser, timeoutMs, decoder);
    const killedAt = performance.now();
    if (process.platform !== 'win32') {
      // SIGKILL queues termination. Windows taskkill already reports the completed kill.
      await waitFor(() => killedBrowser.exitCode !== null || killedBrowser.signalCode !== null, {
        timeoutMs, label: 'hard-killed Chromium exit', intervalMs: 5,
      });
    }
    session.close();
    session = undefined;
    killedBrowser.stderr.destroy();
    killedBrowser.unref();

    const relaunchDelayMs = performance.now() - killedAt;
    proc = startChromium({ executable, profileDir, extraArgs: CHAOS_BROWSER_ARGS });
    session = await connectChromium(proc, profileDir, { timeoutMs });
    const recovery = await runWorker(session, server.origin, 'recover', frames, timeoutMs);
    if (!recovery.handleAcquired || recovery.validBytes !== beforeKill.committedBytes
      || recovery.truncatedBytes !== beforeKill.trailingBytes || !recovery.postRecoveryRoundTrip) {
      throw new Error('OPFS recovery differed from the pre-kill checkpoint');
    }
    return {
      skipped: false,
      passed: true,
      platform: process.platform,
      browser: { version: session.version, recoveryPid: proc.pid, reusedProfile: true, relaunchDelayMs },
      beforeKill,
      hardKill: { ...kill, browserExitCode: killedBrowser.exitCode, browserExitSignal: killedBrowser.signalCode },
      recovery,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    session?.close();
    const cleanupErrors = [];
    for (const cleanup of [() => stopChromium(proc), () => server?.close(), () => removeProfile(profileDir, tempRoot)]) {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length) {
      const errors = failure ? [failure, ...cleanupErrors] : cleanupErrors;
      throw new AggregateError(errors, errors.map(({ message }) => message).join('\n'));
    }
  }
}

async function main() {
  const options = parseOpfsChaosArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  const report = await runOpfsChaos(options);
  if (options.out) writeJson(options.out, report);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
