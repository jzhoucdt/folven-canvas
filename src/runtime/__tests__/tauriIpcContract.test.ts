import { describe, expect, it } from 'vitest';
import { TAURI_COMMANDS, TAURI_EVENTS } from '../tauriIpc';

const rustSourceModules = import.meta.glob('/src-tauri/src/**/*.rs', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const frontendSourceModules = import.meta.glob('/src/**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function parseRustRegisteredCommands(libRs: string): string[] {
  const marker = 'tauri::generate_handler![';
  const commands: string[] = [];
  let searchFrom = 0;

  while (true) {
    const start = libRs.indexOf(marker, searchFrom);
    if (start === -1) break;

    let depth = 0;
    let bodyStart = -1;
    let bodyEnd = -1;
    for (let i = start; i < libRs.length; i++) {
      const ch = libRs[i];
      if (ch === '[') {
        depth++;
        if (depth === 1) bodyStart = i + 1;
      } else if (ch === ']') {
        depth--;
        if (depth === 0) {
          bodyEnd = i;
          break;
        }
      }
    }
    if (bodyStart === -1 || bodyEnd === -1) {
      throw new Error('Unterminated tauri::generate_handler![...] in src-tauri/src/lib.rs');
    }

    const body = libRs.slice(bodyStart, bodyEnd);
    let pluginPrefix = '';
    if (/#!\[plugin\([^)]+\)\]/.test(body)) {
      const preceding = libRs.slice(Math.max(0, start - 200), start);
      const pluginMatch = [...preceding.matchAll(/Builder::new\("([^"]+)"\)/g)].pop();
      if (!pluginMatch?.[1]) {
        throw new Error('Could not determine plugin name for #![plugin(...)] handler in src-tauri/src/lib.rs');
      }
      pluginPrefix = `plugin:${pluginMatch[1]}|`;
    }

    for (const rawLine of body.split('\n')) {
      const line = rawLine.replace(/\/\/.*$/, '').trim();
      if (!line || line.startsWith('#[') || line.startsWith('#![')) continue;
      const cleaned = line.replace(/,$/, '').trim();
      if (!cleaned) continue;
      const name = cleaned.split('::').pop()?.trim();
      if (name) commands.push(`${pluginPrefix}${name}`);
    }

    searchFrom = bodyEnd + 1;
  }

  if (commands.length === 0) {
    throw new Error('Could not locate tauri::generate_handler![...] in src-tauri/src/lib.rs');
  }
  return commands.sort();
}

function parseRustEmittedEvents(rustFiles: Record<string, string>): string[] {
  const events = new Set<string>();
  // Matches `.emit("event-name", ...)` and `.emit_to(target, "event-name", ...)`
  const emitPattern = /\.emit(?:_to\s*\([^,]+,|\s*\()\s*"([^"]+)"/g;
  for (const content of Object.values(rustFiles)) {
    // Strip #[cfg(test)] mod tests { ... } blocks so test-only literals are ignored
    const prodContent = content.split('#[cfg(test)]')[0] ?? content;
    for (const match of prodContent.matchAll(emitPattern)) {
      if (match[1]) events.add(match[1]);
    }
  }
  return [...events].sort();
}

function isProductionFrontendPath(modulePath: string): boolean {
  return !modulePath.includes('/__tests__/') && !/\.test\.(ts|tsx)$/.test(modulePath);
}

describe('Tauri IPC contract and runtime boundary', () => {
  it('matches every Rust command in generate_handler! with TAURI_COMMANDS', () => {
    const libRsEntry = Object.entries(rustSourceModules).find(([file]) => file.endsWith('/src-tauri/src/lib.rs'));
    expect(libRsEntry).toBeDefined();
    const rustCommands = parseRustRegisteredCommands(libRsEntry![1]);
    const tsCommands = Object.keys(TAURI_COMMANDS).sort();

    expect(rustCommands.length).toBeGreaterThan(0);
    expect(tsCommands).toEqual(rustCommands);
  });

  it('matches every Rust emitted event with TAURI_EVENTS', () => {
    const rustEvents = parseRustEmittedEvents(rustSourceModules);
    const tsEvents = Object.keys(TAURI_EVENTS).sort();

    expect(rustEvents.length).toBeGreaterThan(0);
    expect(tsEvents).toEqual(rustEvents);
  });

  it('has zero direct @tauri-apps/api/core or @tauri-apps/api/event imports outside src/runtime/', () => {
    const violations: string[] = [];
    const importPattern = /['"]@tauri-apps\/api\/(core|event)['"]/;

    for (const [modulePath, content] of Object.entries(frontendSourceModules)) {
      if (!isProductionFrontendPath(modulePath)) continue;
      if (modulePath.startsWith('/src/runtime/')) continue;
      if (importPattern.test(content)) {
        violations.push(modulePath.replace(/^\//, ''));
      }
    }

    expect(violations).toEqual([]);
  });

  it('has zero raw __TAURI_INTERNALS__ references in production frontend files', () => {
    const violations: string[] = [];

    for (const [modulePath, content] of Object.entries(frontendSourceModules)) {
      if (!isProductionFrontendPath(modulePath)) continue;
      if (content.includes('__TAURI_INTERNALS__')) {
        violations.push(modulePath.replace(/^\//, ''));
      }
    }

    expect(violations).toEqual([]);
  });
});
