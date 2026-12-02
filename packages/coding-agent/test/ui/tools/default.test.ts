import { afterEach, expect, test } from "bun:test";
import { createSurface, untrack } from "@oh-my-pi/pi-tui";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import "../../../src/ui/styles/messages/panel";
import "../../../src/ui/styles/tools/mcp";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { argsSummaryCells, argsSummaryChars, formatArgValue } from "../../../src/ui/tools/args";
import { defaultPresenter } from "../../../src/ui/tools/default";
import { mcpPresenter } from "../../../src/ui/tools/mcp";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const originalBindings = getKeybindings();
afterEach(() => setKeybindings(originalBindings));

test("generic card rows use the preset's branch and advertise the rebound expand key", () => {
	setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "f9" }));
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({
		id: "custom-1",
		name: "custom",
		presenter: defaultPresenter,
		args: { query: "weather" },
	});
	expect(plainToolRows(call, env)).toContain(`  '- query="weather"`);
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "Light rain" }] }, false);
	expect(plainToolRows(call, env)).toContain(" [click title or F9: Expand]");
});

test("a transcript tool title toggles its card through the transcript container", async () => {
	const call = new ToolCall({ id: "custom-2", name: "custom", presenter: defaultPresenter, args: { query: "x" } });
	call.setExecutionStarted();
	const text = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
	call.updateResult({ content: [{ type: "text", text }] }, false);
	call.seal();
	const memory = memoryTerminal({ columns: 80, rows: 60 });
	const driver = createTerminalDriver(memory.options);
	const surface = createSurface(() => ({
		dock: jsx("col", { role: "omp.transcript", children: ToolBlock({ call }) }),
	}));
	const backend = new TermBackend({ surface, driver, theme: () => loadThemeSync("dark", { symbolPreset: "ascii" }) });
	await driver.start();
	try {
		backend.start();
		backend.renderNow();
		expect(untrack(call.state).expanded).toBe(false);
		let head = 0;
		for (let row = 1; row <= 60 && head === 0; row++) {
			memory.feed(`\x1b[<35;3;${row}M`);
			if (backend.environment.hover?.()) head = row;
		}
		expect(head).toBeGreaterThan(0);
		memory.feed(`\x1b[<0;3;${head}M`);
		expect(untrack(call.state).expanded).toBe(true);
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

test("formatArgValue matches full-escape truncation across ASCII, ANSI, Unicode, and boundary widths", () => {
	const samples = [
		"ab\nc\tdef".repeat(20),
		"ab1\uFE0F\u20E3",
		`ab\n\u0301${"c".repeat(100)}`,
		`\x1b[41m${"a".repeat(200)}\x1b[0m`,
		`\x1b]8;;https://example.com/${"x".repeat(200)}\x07link text\x1b]8;;\x07`,
		"\x1b]66;s=2;ab\x07rest",
		"\x1bPtmux;\x1b\x1b[31mhello\nworld\x1b\\\x1b\\after",
		`\x1b[31m${"\n\t你好世界".repeat(60)}\x1b[0m`,
	];
	for (const sample of samples) {
		const escaped = sample.replace(/\n/g, "\\n").replace(/\t/g, "\\t");
		for (const width of [0, 1, 3, 4, 24]) {
			expect(formatArgValue(sample, width)).toBe(`"${truncate(escaped, width)}"`);
		}
	}
});

test("argument summaries skip hidden keys and stop once the next key cannot fit", () => {
	const args = {
		i: "hidden",
		__partialJson: true,
		a: "1234567890",
		get overflow() {
			throw new Error("read past the preview");
		},
	};
	expect(argsSummaryChars(args, 22)).toBe('a="1234567890", …');
	const manyKeys: Record<string, unknown> = {};
	for (let i = 0; i < 60; i++) manyKeys[`k${i}`] = `value_${i}`;
	expect(argsSummaryCells(manyKeys, 40)).toBe('k0="…"');
	expect(argsSummaryCells({ i: "only-hidden" }, 40)).toBe("");
	expect(argsSummaryCells({ a: "hello", b: "world" }, 1)).toBe("…");
	expect(argsSummaryCells({ a: "hello", b: "world" }, 40)).toBe('a="hello", b="world"');
});

test.each(["default", "mcp"] as const)("expanded %s arguments wrap instead of losing the end of a string", kind => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const memory = `${"Keep the tool details readable across narrow terminal rows. ".repeat(8)}MEMORY_END`;
	const call = new ToolCall({
		id: `wrapped-${kind}`,
		name: kind === "mcp" ? "mcp__memory__learn" : "learn",
		presenter: kind === "mcp" ? mcpPresenter("memory/learn") : defaultPresenter,
		args: { memory },
	});
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "Lesson stored." }] }, false);
	call.seal();
	expect(plainToolRows(call, env, 40).join("\n")).not.toContain("MEMORY_END");
	call.setExpanded(true);
	const rows = plainToolRows(call, env, 40);
	expect(rows.join("\n")).toContain('MEMORY_END"');
	expect(rows.every(row => Bun.stringWidth(row) <= 40)).toBe(true);
});
