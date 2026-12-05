import { afterEach, expect, test } from "bun:test";
import { createRoot, createSurface, isUiNode } from "@oh-my-pi/pi-tui";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import "../../../src/ui/styles/messages/panel";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools/irc";
import { IrcMessageCard } from "../../../src/ui/tools/irc";
import { IrcMessageBlock } from "../../../src/ui/transcript/messages/async-cards";

const originalTheme = currentTheme();
afterEach(() => setCurrentTheme(originalTheme));

test("IRC message cards use the active preset's directional glyphs in native and terminal headings", () => {
	const theme = loadThemeSync("dark", { symbolPreset: "nerd" });
	setCurrentTheme(theme);
	const env = staticEnvironment(theme);
	createRoot(dispose => {
		try {
			const node = IrcMessageCard({ message: { kind: "relay", from: "Anna", to: "Ben" } });
			if (!isUiNode(node)) throw new Error("Expected an IRC message card");
			expect(describeTree(node, env)).toMatchObject({
				k: "card",
				p: { role: "omp.irc.relay", head: [{ s: "toolTitle strong", t: "receive Anna  Ben" }] },
			});
			const ascii = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
			expect(paintNode(ascii, node, 100).rows.map(row => Bun.stripANSI(row))).toEqual([
				expect.stringContaining("receive Anna -> Ben"),
			]);
		} finally {
			dispose();
		}
	});
});

test("a transcript IRC title toggles that card through its activity wrapper", async () => {
	const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
	setCurrentTheme(theme);
	const memory = memoryTerminal({ columns: 60, rows: 12 });
	const driver = createTerminalDriver(memory.options);
	const body = ["one", "two", "three", "four", "five"].join("\n");
	const surface = createSurface(() => ({
		dock: IrcMessageBlock({
			message: { customType: "irc:incoming", details: { from: "Anna", message: body }, timestamp: Date.now() },
			expanded: false,
			visible: true,
		}),
	}));
	const backend = new TermBackend({ surface, driver, theme: () => theme });
	const shown = (): string[] =>
		paintNode(backend.environment, surface.dock()[0]!, 60).rows.map(row => Bun.stripANSI(row));
	await driver.start();
	try {
		backend.start();
		backend.renderNow();
		expect(shown().some(row => row.includes("five"))).toBe(false);
		let head = 0;
		for (let row = 1; row <= 12 && head === 0; row++) {
			memory.feed(`\x1b[<35;3;${row}M`);
			if (backend.environment.hover?.()) head = row;
		}
		expect(head).toBeGreaterThan(0);
		memory.feed(`\x1b[<0;3;${head}M`);
		backend.renderNow();
		expect(shown().some(row => row.includes("five"))).toBe(true);
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

test("explicit expansion restores an expired preview with the full body and its paragraph indentation", () => {
	const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
	const env = staticEnvironment(theme);
	setCurrentTheme(theme);
	createRoot(dispose => {
		try {
			const expanded = signal(false);
			const preview = signal(true);
			const node = IrcMessageCard({
				message: { kind: "relay", from: "Anna", to: "Ben", body: "FIRST\n\n  indented\nthird\nfourth\nLAST" },
				expanded,
				preview,
			});
			if (!isUiNode(node)) throw new Error("Expected an IRC message card");
			const rows = () => paintNode(env, node, 80).rows.map(row => Bun.stripANSI(row));
			expect(rows().join("\n")).toContain("FIRST");
			expect(rows().join("\n")).not.toContain("LAST");
			preview.set(false);
			expect(rows().join("\n")).not.toContain("FIRST");
			expanded.set(true);
			const opened = rows();
			expect(opened.join("\n")).toContain("LAST");
			expect(opened.some(row => row.endsWith("  indented"))).toBe(true);
			expect(opened).toContain(`  ${theme.symbols.symbol("md.quoteBorder")} `);
		} finally {
			dispose();
		}
	});
});
