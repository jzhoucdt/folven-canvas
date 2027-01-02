import { describe, expect, it } from "vitest";
import {
	TAURI_COMMANDS,
	TAURI_EVENTS,
	TAURI_PLUGIN_COMMANDS,
} from "../tauriIpc";

const rustSourceModules = import.meta.glob("/src-tauri/src/**/*.rs", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

const frontendSourceModules = import.meta.glob("/src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

function parseRustRegisteredCommands(libRs: string): string[] {
	const start = libRs.indexOf("tauri::generate_handler![");
	if (start === -1) {
		throw new Error(
			"Could not locate tauri::generate_handler![...] in src-tauri/src/lib.rs",
		);
	}
	let depth = 0;
	let bodyStart = -1;
	let bodyEnd = -1;
	for (let i = start; i < libRs.length; i++) {
		const ch = libRs[i];
		if (ch === "[") {
			depth++;
			if (depth === 1) bodyStart = i + 1;
		} else if (ch === "]") {
			depth--;
			if (depth === 0) {
				bodyEnd = i;
				break;
			}
		}
	}
	if (bodyStart === -1 || bodyEnd === -1) {
		throw new Error(
			"Unterminated tauri::generate_handler![...] in src-tauri/src/lib.rs",
		);
	}
	const commands: string[] = [];
	for (const rawLine of libRs.slice(bodyStart, bodyEnd).split("\n")) {
		const line = rawLine.replace(/\/\/.*$/, "").trim();
		if (!line || line.startsWith("#[") || line.startsWith("#![")) continue;
		const cleaned = line.replace(/,$/, "").trim();
		if (!cleaned) continue;
		const name = cleaned.split("::").pop()?.trim();
		if (name) commands.push(name);
	}
	return commands.sort();
}

function parseAndroidExportPluginCommands(libRs: string): string[] {
	const pluginStart = libRs.indexOf(
		'tauri::plugin::Builder::new("android-export")',
	);
	if (pluginStart === -1) return [];
	return parseRustRegisteredCommands(libRs.slice(pluginStart));
}

function parseRustEmittedEvents(rustFiles: Record<string, string>): string[] {
	const events = new Set<string>();
	// Matches `.emit("event-name", ...)` and `.emit_to(target, "event-name", ...)`
	const emitPattern = /\.emit(?:_to\s*\([^,]+,|\s*\()\s*"([^"]+)"/g;
	for (const content of Object.values(rustFiles)) {
		// Strip #[cfg(test)] mod tests { ... } blocks so test-only literals are ignored
		const prodContent = content.split("#[cfg(test)]")[0] ?? content;
		for (const match of prodContent.matchAll(emitPattern)) {
			if (match[1]) events.add(match[1]);
		}
	}
	return [...events].sort();
}

function isProductionFrontendPath(modulePath: string): boolean {
	return (
		!modulePath.includes("/__tests__/") && !/\.test\.(ts|tsx)$/.test(modulePath)
	);
}

describe("Tauri IPC contract and runtime boundary", () => {
	it("matches every Rust command in generate_handler! with TAURI_COMMANDS", () => {
		const libRsEntry = Object.entries(rustSourceModules).find(([file]) =>
			file.endsWith("/src-tauri/src/lib.rs"),
		);
		expect(libRsEntry).toBeDefined();
		const rustCommands = parseRustRegisteredCommands(libRsEntry![1]);
		const tsCommands = Object.keys(TAURI_COMMANDS).sort();

		expect(rustCommands.length).toBeGreaterThan(0);
		expect(tsCommands).toEqual(rustCommands);
	});

	it("matches every Rust emitted event with TAURI_EVENTS", () => {
		const rustEvents = parseRustEmittedEvents(rustSourceModules);
		const tsEvents = Object.keys(TAURI_EVENTS).sort();

		expect(rustEvents.length).toBeGreaterThan(0);
		expect(tsEvents).toEqual(rustEvents);
	});

	it("matches the Android export plugin command with its typed facade", () => {
		const libRsEntry = Object.entries(rustSourceModules).find(([file]) =>
			file.endsWith("/src-tauri/src/lib.rs"),
		);
		expect(libRsEntry).toBeDefined();
		const rustCommands = parseAndroidExportPluginCommands(libRsEntry![1]);
		expect(
			Object.keys(TAURI_PLUGIN_COMMANDS)
				.map((command) => command.split("|").at(-1))
				.sort(),
		).toEqual(rustCommands);
	});

	it("keeps Tauri core and event imports in the IPC facade", () => {
		const violations: string[] = [];
		const importPattern = /['"]@tauri-apps\/api\/(core|event)['"]/;

		for (const [modulePath, content] of Object.entries(frontendSourceModules)) {
			if (!isProductionFrontendPath(modulePath)) continue;
			if (modulePath === "/src/runtime/tauriIpc.ts") continue;
			if (importPattern.test(content)) {
				violations.push(modulePath.replace(/^\//, ""));
			}
		}

		expect(violations).toEqual([]);
	});

	it("keeps raw __TAURI_INTERNALS__ references in the IPC facade", () => {
		const violations: string[] = [];

		for (const [modulePath, content] of Object.entries(frontendSourceModules)) {
			if (!isProductionFrontendPath(modulePath)) continue;
			if (modulePath === "/src/runtime/tauriIpc.ts") continue;
			if (content.includes("__TAURI_INTERNALS__")) {
				violations.push(modulePath.replace(/^\//, ""));
			}
		}

		expect(violations).toEqual([]);
	});
});
