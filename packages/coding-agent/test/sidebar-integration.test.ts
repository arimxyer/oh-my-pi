import { describe, expect, it } from "bun:test";
import { jsx } from "@oh-my-pi/pi-tui";
import { cfgTuiScreen, cfgTuiSidebar } from "../src/modes/settings";
import { useModeHarness } from "./helpers/ucodingagen28";

const shows = (screen: string[], text: string) => screen.some(row => row.includes(text));

describe("fullscreen sidebar integration", () => {
	const h = useModeHarness("@pi-sidebar-", 32);

	it("moves HUDs on responsive resize without changing preferences, duplicating todo, or stealing a draft", async () => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		cfgTuiSidebar.override(h.mode.settings, false);
		h.term.frame.sidebar.collapsed.set(new Set(["ports"]));
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		h.mode.hud.todo.phases.set([{ name: "Plan", tasks: [{ content: "SIDEBAR TASK", status: "pending" }] }]);
		h.term.type("keep this draft");
		h.mode.toggleSidebar(true);
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 84 && shows(h.term.screen(), "SIDEBAR TASK"));
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(84);
		expect(
			h.term
				.screen()
				.join("\n")
				.match(/SIDEBAR TASK/g),
		).toHaveLength(1);
		expect(h.mode.hud.todo.hidden()).toBe(false);
		const details = h.mode.shell.overlays.show(() => jsx("text", { text: "Read-only job details" }));
		expect(h.term.frame.sidebar.active()).toBe(true);
		details.close();
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		h.mode.focusSidebar();
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		h.term.press("escape");
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		h.term.type(" intact");
		await h.term.waitFor(screen => shows(screen, "keep this draft intact"));

		h.mode.focusSidebar();
		h.term.resize(109, 32);
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 109);
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(cfgTuiSidebar.get(h.mode.settings)).toBe(true);
		expect(h.mode.hud.status.suppressTodo()).toBe(false);
		expect(h.mode.shell.overlays.open()).toBe(false);
		expect(shows(h.term.screen(), "SIDEBAR TASK")).toBe(true);

		h.term.resize(110, 32);
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 74);
		expect(h.mode.hud.status.suppressTodo()).toBe(true);
		h.mode.focusSidebar();
		h.term.press("alt+shift+b");
		await h.term.waitFor(() => !cfgTuiSidebar.get(h.mode.settings));
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(110);

		h.mode.focusSidebar();
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 74);
		expect(cfgTuiSidebar.get(h.mode.settings)).toBe(true);
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		h.term.press("escape");
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		expect(shows(h.term.screen(), "keep this draft intact")).toBe(true);

		// The focus shortcut focuses a visible lane without hiding it, returns on a second press, and
		// opens a hidden sidebar; `/sidebar focus` stays an idempotent focus.
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.focused() !== h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(74);
		h.mode.focusSidebar();
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(74);
		h.mode.toggleSidebar(false);
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 110);
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 74);
		expect(cfgTuiSidebar.get(h.mode.settings)).toBe(true);
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		h.term.type(" again");
		await h.term.waitFor(screen => shows(screen, "keep this draft intact again"));
	});

	it("opens the narrow fallback only on an explicit request and restores dock focus on close", async () => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		h.term.frame.sidebar.collapsed.set(new Set(["ports"]));
		h.term.resize(90, 26);
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		h.term.type("unsubmitted");
		h.mode.toggleSidebar(true);
		await h.term.waitFor(() => h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(90);
		expect(h.mode.hud.status.suppressTodo()).toBe(false);
		h.mode.focusSidebar();
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		const sidebar = h.mode.shell.overlays.top()!;
		expect(h.term.frame.sidebar.active()).toBe(true);
		const details = h.mode.shell.overlays.show(() => jsx("text", { text: "Read-only job details" }));
		expect(h.term.frame.sidebar.active()).toBe(false);
		expect(sidebar.closed).toBe(false);
		details.close();
		expect(h.mode.shell.overlays.top()).toBe(sidebar);
		expect(h.term.frame.sidebar.active()).toBe(true);
		expect(h.mode.shell.focused()).toBe(sidebar.node);
		h.term.press("escape");
		await h.term.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(cfgTuiSidebar.get(h.mode.settings)).toBe(true);
		h.term.type(" preserved");
		await h.term.waitFor(screen => shows(screen, "unsubmitted preserved"));
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		h.term.press("alt+s");
		await h.term.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(cfgTuiSidebar.get(h.mode.settings)).toBe(true);
	});
});
