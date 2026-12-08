import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Settings } from "../../../src/config/settings";
import { SessionInfo } from "../../../src/ui/overlays/panels/session-info";
import { mountOverlay } from "../../helpers/overlay-terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const previousKeybindings = getKeybindings();

beforeAll(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	setKeybindings(previousKeybindings);
	vi.restoreAllMocks();
});

describe("session info overlay", () => {
	it("scrolls long details and closes on the configured cancel key", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "ctrl+g" }));
		const onClose = vi.fn();
		const report = Array.from({ length: 20 }, (_, index) => `Detail ${index}`).join("\n");
		const term = mountOverlay(() => SessionInfo({ report, theme: loadThemeSync("dark"), rows: () => 8, onClose }), {
			columns: 40,
			rows: 8,
			focusKind: "col",
		});
		try {
			const initial = term.screen().join("\n");
			term.press("down");
			term.render();
			const scrolled = term.screen().join("\n");

			expect(scrolled).not.toBe(initial);
			expect(onClose).not.toHaveBeenCalled();
			term.press("ctrl+g");
			expect(onClose).toHaveBeenCalledTimes(1);
			term.press("escape");
			expect(onClose).toHaveBeenCalledTimes(2);
		} finally {
			term.dispose();
		}
	});

	it("themes report groups, values and the context meter in the terminal", () => {
		const theme = loadThemeSync("dark");
		const kv = (key: string, value: string) => `${theme.fg("dim", `${key}:`)} ${value}`;
		const report = [
			kv("ID", "0193-abcd"),
			kv("File", "/tmp/a\tb\u001b[2J.jsonl"),
			theme.style("strong", "Tokens"),
			kv("Input", "182,440"),
			theme.style("strong", "Cost"),
			kv("Total", "1.20"),
			theme.style("strong", "MCP Servers"),
			kv("github", `${theme.fg("success", "connected")} 12 tools`),
		].join("\n");
		const term = mountOverlay(
			() =>
				SessionInfo({
					report,
					theme,
					context: { tokens: 41_000, contextWindow: 200_000, percent: 20.5 },
					rows: () => 40,
					onClose() {},
				}),
			{ columns: 90, rows: 40, focusKind: "col" },
		);
		try {
			const screen = term.screen().join("\n");
			const styled = term.rows().join("\n");
			expect(screen).toContain("Identity");
			expect(screen).toContain("Context window");
			expect(screen).toContain("41,000 / 200,000  21%");
			expect(screen).toContain("/tmp/a   b.jsonl");
			expect(styled).not.toContain("\u001b[2J");
			expect(styled).toContain(theme.style("accent strong", `${theme.symbols.icon("tokens")} Tokens`));
			expect(styled).toContain(theme.style("num", "182,440"));
			expect(styled).toContain(theme.fg("success", "$"));
			expect(styled).toContain(theme.fg("success", "connected"));
			expect(screen).toContain(theme.symbols.symbol("progress.filled").repeat(8));
		} finally {
			term.dispose();
		}
	});

	it("reaches wrapped report tails and clamps scrolling after a resize", () => {
		const theme = loadThemeSync("dark");
		const report = [
			`${theme.fg("dim", "File:")} /${"long-session-directory/".repeat(16)}session.jsonl`,
			theme.style("strong", "Provider"),
			`${theme.fg("dim", "Model:")} TAIL-END`,
		].join("\n");
		const term = mountOverlay(
			() =>
				SessionInfo({
					report,
					theme,
					context: { tokens: 90, contextWindow: 100, percent: 90 },
					rows: () => 10,
					onClose() {},
				}),
			{ columns: 28, rows: 10, focusKind: "col" },
		);
		try {
			expect(term.screen().join("\n")).not.toContain("TAIL-END");
			term.press("end");
			expect(term.screen().join("\n")).toContain("TAIL-END");
			term.press("down");
			const bottom = term.screen().join("\n");
			term.press("up");
			expect(term.screen().join("\n")).not.toBe(bottom);
			term.press("end");
			term.resize(90, 10);
			const resized = term.screen().join("\n");
			expect(resized).toContain("TAIL-END");
			term.press("up");
			expect(term.screen().join("\n")).not.toBe(resized);
			term.press("home");
			expect(term.screen().join("\n")).toContain("Identity");
		} finally {
			term.dispose();
		}
	});
});
