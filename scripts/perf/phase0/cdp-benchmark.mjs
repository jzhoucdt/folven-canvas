import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, writeJson } from '../common.mjs';
import { generateCorpusReport, parseCorpusSize } from './corpus-generator.mjs';
import {
  connectChromium, evaluatePage, findChromium, serveHarness, startChromium, stopChromium, waitFor,
} from './browser-support.mjs';

const MIB = 1024 ** 2;
const HEAP_CEILING_BYTES = 350 * MIB;
const RSS_CEILING_BYTES = 128 * MIB;
const PROFILE_PREFIX = 'phase0-cdp-';
const HELP = `Usage: node scripts/perf/phase0/cdp-benchmark.mjs
  --sizes 18.5k,100k       Browser workloads
  --budget-sizes 1m,10m    Node streaming workloads
  --seed 42                Corpus seed
  --chrome <path>          Chromium or Edge executable (also CHROME_PATH)
  --out <file>             Write the report to a JSON file
  --timeout-ms <ms>         Per-workload browser timeout (default 120000)
  --soak                    Allow browser workloads larger than 100k
  --help                    Show this help`;

export function parseCdpArgs(argv) {
  const args = parseArgs(argv);
  if (args.help === true) return { help: true };
  const valid = new Set(['sizes', 'budget-sizes', 'seed', 'chrome', 'out', 'timeout-ms', 'soak']);
  for (const key of Object.keys(args)) {
    if (!valid.has(key)) throw new Error(`Unknown option --${key}`);
  }
  const sizeList = (value) => {
    if (typeof value !== 'string') throw new Error('Expected a comma-separated list of corpus sizes');
    return value.split(',').map((size) => parseCorpusSize(size.trim()));
  };
  const sizes = sizeList(args.sizes ?? '18.5k,100k');
  const budgetSizes = sizeList(args['budget-sizes'] ?? '1m,10m');
  const soak = args.soak === true;
  if (args.soak !== undefined && !soak) throw new Error('Use --soak without a value');
  if (!soak && sizes.some((size) => size > 100_000)) {
    throw new Error('Browser workloads larger than 100k require --soak');
  }
  const seed = Number(args.seed ?? 42);
  const timeoutMs = Number(args['timeout-ms'] ?? 120_000);
  if (args.seed === true || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('Expected --seed to be an unsigned 32-bit integer');
  }
  if (args['timeout-ms'] === true || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('Expected --timeout-ms to be a positive integer');
  }
  for (const key of ['chrome', 'out']) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim())) {
      throw new Error(`--${key} requires a path`);
    }
  }
  return { sizes, budgetSizes, soak, seed, timeoutMs, chrome: args.chrome, out: args.out };
}

function metricsByName(metrics) {
  return new Map(metrics.map(({ name, value }) => [name, value]));
}

async function benchmarkSize(session, origin, size, seed, timeoutMs) {
  const url = `${origin}/?count=${size}&seed=${seed}`;
  await session.send('Performance.disable');
  const navigation = await session.send('Page.navigate', { url });
  if (navigation.errorText) throw new Error(navigation.errorText);
  await session.send('Performance.enable');
  let peakCdpHeapBytes = 0;
  let lastMetrics;
  const page = await waitFor(async () => {
    let state;
    try {
      state = await evaluatePage(session, '({ url: location.href, report: window.phase0Benchmark, error: window.phase0Error })');
    } catch (error) {
      if (!/context.*(destroyed|not found)|Cannot find context/i.test(error.message)) throw error;
      return undefined;
    }
    if (state.url !== url) return undefined;
    if (state.error) throw new Error(`Browser workload ${size}: ${state.error}`);
    const { metrics } = await session.send('Performance.getMetrics');
    lastMetrics = metricsByName(metrics);
    const used = lastMetrics.get('JSHeapUsedSize');
    if (!Number.isFinite(used)) throw new Error('CDP did not return JSHeapUsedSize');
    peakCdpHeapBytes = Math.max(peakCdpHeapBytes, used);
    return state.report;
  }, { timeoutMs, label: `browser workload with ${size} strokes`, intervalMs: 75 });

  const peakUsedHeapBytes = Math.max(page.peakPageHeapBytes, peakCdpHeapBytes);
  const jsHeapTotalBytes = lastMetrics.get('JSHeapTotalSize');
  if (!Number.isFinite(peakUsedHeapBytes) || !Number.isFinite(jsHeapTotalBytes) || page.strokeCount !== size) {
    throw new Error(`Incomplete browser metrics for ${size} strokes`);
  }
  const { peakPageHeapBytes, ...workload } = page;
  return {
    ...workload,
    heap: {
      jsHeapUsedBytes: lastMetrics.get('JSHeapUsedSize'),
      jsHeapTotalBytes,
      peakUsedHeapBytes,
      peakCdpHeapBytes,
      peakPageHeapBytes,
    },
    memoryCeilingPassed: peakUsedHeapBytes <= HEAP_CEILING_BYTES,
  };
}

function streamBudget(count, seed) {
  const start = performance.now();
  const corpus = generateCorpusReport({ count, seed, mode: 'summary' });
  const { strokeCount, pointCount, chunkCount, diskBytes, chunkHeaderBytes } = corpus;
  if (strokeCount !== count || chunkCount < 1 ||
      diskBytes.mode0 !== 111 * strokeCount + 8 * pointCount ||
      diskBytes.mode1 !== 111 * strokeCount + 16 * pointCount ||
      chunkHeaderBytes !== 64 * chunkCount) {
    throw new Error(`Corpus budget validation failed for ${count} strokes`);
  }
  const peakNodeRssBytes = process.resourceUsage().maxRSS * 1024;
  return {
    ...corpus,
    elapsedMs: Number((performance.now() - start).toFixed(3)),
    peakNodeRssBytes,
    rssCeilingPassed: peakNodeRssBytes < RSS_CEILING_BYTES,
  };
}

export async function runCdpBenchmark({ sizes, budgetSizes, soak = false, seed, timeoutMs, chrome }) {
  if (!soak && sizes.some((size) => size > 100_000)) throw new Error('Browser soak requires --soak');
  const executable = findChromium(chrome);
  if (!executable && chrome) throw new Error(`Chromium executable not found: ${chrome}`);
  const budgets = budgetSizes.map((count) => streamBudget(count, seed));
  if (!executable) {
    return { seed, browser: { skipped: true, reason: 'no_chromium_binary' }, budgets };
  }

  const profileDir = mkdtempSync(join(tmpdir(), PROFILE_PREFIX));
  let server;
  let proc;
  let session;
  let benchmarkError;
  try {
    server = await serveHarness({
      '/': 'cdp-bench-harness.html',
      '/corpus-generator.mjs': 'corpus-generator.mjs',
    });
    proc = startChromium({
      executable,
      profileDir,
      extraArgs: ['--window-size=1200,900', '--disable-gpu', '--disable-crashpad-for-testing'],
    });
    session = await connectChromium(proc, profileDir, { timeoutMs });
    const workloads = [];
    for (const size of sizes) workloads.push(await benchmarkSize(session, server.origin, size, seed, timeoutMs));
    return {
      seed,
      browser: { version: session.version, memoryCeilingBytes: HEAP_CEILING_BYTES, workloads },
      budgets,
    };
  } catch (error) {
    benchmarkError = error;
    throw error;
  } finally {
    try {
      session?.close();
      try {
        await stopChromium(proc);
      } finally {
        try {
          await server?.close();
        } finally {
          if (dirname(resolve(profileDir)) !== resolve(tmpdir()) ||
              !resolve(profileDir).startsWith(join(resolve(tmpdir()), PROFILE_PREFIX))) {
            throw new Error('Refusing to remove a directory outside the benchmark profile');
          }
          await rm(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
        }
      }
    } catch (error) {
      if (benchmarkError) {
        throw new AggregateError([benchmarkError, error], `${benchmarkError.message} (cleanup: ${error.message})`);
      }
      throw error;
    }
  }
}

async function main() {
  const options = parseCdpArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  const report = await runCdpBenchmark(options);
  if (options.out) writeJson(options.out, report);
  console.log(JSON.stringify(report, null, 2));
  if (report.budgets.some((budget) => !budget.rssCeilingPassed) ||
      report.browser.workloads?.some((workload) => !workload.memoryCeilingPassed)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
