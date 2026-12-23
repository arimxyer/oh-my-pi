import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { jsx } from "@oh-my-pi/pi-tui";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { cfgModelPresets } from "../src/config/model-settings";
import { Settings } from "../src/config/settings";
import { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { cfgComposerShape, cfgTuiScreen, cfgTuiSidebar } from "../src/modes/settings";
import * as projectPorts from "../src/exec/project-ports";
import * as clipboard from "../src/utils/clipboard";
import * as services from "../src/launch/services";
import type { UnitSnapshot } from "../src/daemon/protocol";
import * as activityClient from "../src/stats/activity-client";
import { useModeHarness } from "./helpers/tcodingagen19";

const shows = (screen: string[], text: string) => screen.some(row => row.includes(text));

describe("fullscreen sidebar integration", () => {
	// Refresh callbacks bind during mode construction, before each test supplies its fixture data.
	beforeEach(() => {
		vi.spyOn(projectPorts, "scanProjectPorts").mockResolvedValue({
			status: "ok",
			listeners: [],
			observedAt: 1,
			limitations: [],
		});
		vi.spyOn(projectPorts, "watchProjectServices").mockResolvedValue(() => {});
		vi.spyOn(services, "listProjectServices").mockResolvedValue([]);
	});
	const h = useModeHarness({ terminal: { columns: 120, rows: 32 }, settingsOverrides: { "git.enabled": false } });
	beforeEach(() => {
		const waitFor = h.term.waitFor;
		// Fail with the live viewport before Bun's test deadline tears down the terminal engine.
		h.term.waitFor = (ready, timeoutMs = 1500) => waitFor(ready, timeoutMs);
	});
	afterEach(() => vi.restoreAllMocks());

	it("reads the viewed session's preset and keeps edited, missing, and unset presets custom", async () => {
		cfgModelPresets.setEntry(h.mode.settings, "mainPreset", {
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
		});
		h.session.setModelPreset({ preset: "mainPreset" });
		const childSettings = Settings.isolated({
			modelPresets: { childPreset: { modelRoles: { default: "anthropic/claude-sonnet-4-5" } } },
		});
		const child = new AgentSession({
			agent: new Agent({ initialState: { model: h.session.model, tools: [], messages: [] } }),
			sessionManager: SessionManager.create(h.dir, h.dir),
			settings: childSettings,
			modelRegistry: h.session.modelRegistry,
		});
		child.setModelPreset({ preset: "childPreset" });
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(child);
		const preset = () => h.term.frame.sidebar.source()!.preset();
		try {
			expect(preset()).toBe("mainPreset");
			await h.mode.focusAgentSession("PresetChild");
			expect(h.mode.focusedAgentId).toBe("PresetChild");
			expect(preset()).toBe("childPreset");
			child.setModelPreset({ preset: "childPreset", roles: { smol: null } });
			expect(preset()).toBe("custom");
			child.setModelPreset({ preset: "missingPreset" });
			expect(preset()).toBe("custom");
			child.setModelPreset(undefined);
			expect(preset()).toBe("custom");
			child.setModelPreset({ preset: "childPreset" });
			expect(preset()).toBe("childPreset");
			await h.mode.focusAgentSession("Main");
			expect(preset()).toBe("mainPreset");
		} finally {
			await h.mode.focusAgentSession("Main");
			await child.dispose();
		}
	});

	it("moves HUDs on responsive resize without changing preferences, duplicating todo, or stealing a draft", async () => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		cfgTuiSidebar.override(h.mode.settings, false);
		h.term.frame.sidebar.collapsed.set(new Set(["ports", "provider-usage"]));
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		h.mode.hud.todo.phases.set([{ name: "Plan", tasks: [{ content: "SIDEBAR TASK", status: "pending" }] }]);
		h.term.type("keep this draft");
		h.mode.toggleSidebar(true);
		await h.term.waitFor(() => h.mode.shell.contentSize().columns === 84 && shows(h.term.screen(), "SIDEBAR TASK"));
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(84);
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBe(true);
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBe(true);
		h.term.frame.sidebar.toggle("session");
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBeUndefined();
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBe(true);
		h.term.frame.sidebar.toggle("session");
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBe(true);
		h.term.frame.sidebar.toggle("usage");
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBeUndefined();
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBe(true);
		h.term.frame.sidebar.toggle("usage");
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBe(true);
		h.term.frame.sidebar.toggle("provider-usage");
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBe(true);
		h.term.frame.sidebar.toggle("usage");
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBeUndefined();
		h.term.frame.sidebar.toggle("provider-usage");
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBeUndefined();
		h.term.frame.sidebar.toggle("usage");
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
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBeUndefined();
		expect(h.mode.statusLine.facts().usageDetailsInSidebar).toBeUndefined();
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

	it.each([false, true])("keeps startup visibility %s separate from keyboard and mouse focus", async visible => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		cfgTuiSidebar.override(h.mode.settings, visible);
		h.term.frame.sidebar.collapsed.set(new Set(["ports", "provider-usage"]));
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		h.mode.present(() => jsx("text", { text: "MAIN CLICK TARGET" }));
		await h.term.waitFor(screen => shows(screen, "MAIN CLICK TARGET"));
		expect(h.mode.shell.contentSize().columns).toBe(visible ? 84 : 120);
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		h.term.type("protected draft");
		h.term.press("alt+s");
		await h.term.waitFor(
			() => h.mode.shell.contentSize().columns === 84 && h.mode.shell.focused() !== h.mode.composer.field,
		);
		const sidebar = h.mode.shell.focused();
		const selected = h.term.frame.sidebar.selectedSection();
		const row = h.term.screen().findIndex(line => line.includes("MAIN CLICK TARGET"));
		h.term.mouse({ x: 5, y: row });
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		h.term.type(" kept");
		h.term.press("tab");
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("protected draft kept");
		expect(h.term.frame.sidebar.selectedSection()).toBe(selected);
		const jobs = h.term.screen().findIndex(line => line.slice(84).includes("Jobs"));
		h.term.mouse({ x: 89, y: jobs });
		await h.term.waitFor(() => h.mode.shell.focused() === sidebar);
		expect(h.term.frame.sidebar.selectedSection()).toBe("jobs");
		h.term.press("tab");
		await h.term.waitFor(() => h.term.frame.sidebar.selectedSection() === "stash");
		h.term.press("shift+tab");
		await h.term.waitFor(() => h.term.frame.sidebar.selectedSection() === "jobs");
		h.term.type("not input");
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("protected draft kept");
		// Blank conversation space, like transcript text, returns scope after an explicit focus shortcut.
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		h.term.press("alt+s");
		await h.term.waitFor(() => h.mode.shell.focused() === sidebar);
		h.term.mouse({ x: 5, y: 0 });
		await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
		expect(cfgTuiSidebar.get(h.mode.settings)).toBe(true);
	});

	it("keeps the band title in one place and restores it when Session is not visible", async () => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		cfgComposerShape.set(h.mode.settings, "band");
		cfgTuiSidebar.override(h.mode.settings, false);
		h.term.frame.sidebar.collapsed.set(new Set(["ports", "provider-usage"]));
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.mode.handleRenameCommand("SIDEBAR_TITLE");
		void h.mode.getUserInput();
		h.term.type("keep this title draft");
		h.mode.toggleSidebar(true);
		await h.term.waitFor(screen => shows(screen, "SIDEBAR_TITLE") && h.mode.shell.contentSize().columns === 84);
		expect(shows(h.term.screen().slice(-4), "SIDEBAR_TITLE")).toBe(false);
		h.term.frame.sidebar.toggle("session");
		await h.term.waitFor(screen => shows(screen.slice(-4), "SIDEBAR_TITLE"));
		h.term.frame.sidebar.toggle("session");
		await h.term.waitFor(screen => !shows(screen.slice(-4), "SIDEBAR_TITLE"));
		h.mode.toggleSidebar(false);
		await h.term.waitFor(screen => shows(screen.slice(-4), "SIDEBAR_TITLE"));
		h.term.resize(80, 28);
		await h.term.waitFor(screen => shows(screen.slice(-4), "SIDEBAR_TITLE"));
		h.mode.focusSidebar();
		await h.term.waitFor(() => h.mode.shell.overlays.open());
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBeUndefined();
		expect(shows(h.term.screen(), "SIDEBAR_TITLE")).toBe(true);
		h.term.press("escape");
		await h.term.waitFor(screen => shows(screen.slice(-4), "SIDEBAR_TITLE"));
		expect(h.mode.composer.text()).toBe("keep this title draft");
	});

	it("opens the narrow fallback only on an explicit request and restores dock focus on close", async () => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		h.term.frame.sidebar.collapsed.set(new Set(["ports", "provider-usage"]));
		h.term.resize(90, 26);
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		h.term.type("unsubmitted");
		h.mode.toggleSidebar(true);
		await h.term.waitFor(() => h.mode.shell.overlays.open());
		expect(h.mode.shell.focused()).not.toBe(h.mode.composer.field);
		expect(h.mode.shell.contentSize().columns).toBe(90);
		expect(h.mode.hud.status.suppressTodo()).toBe(false);
		expect(h.mode.statusLine.facts().sessionDetailsInSidebar).toBeUndefined();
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

	it.each([120, 80])(
		"opens the existing usage dashboard from Provider Usage and restores focus at %i columns",
		async columns => {
			const reports = [
				{
					provider: "anthropic",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "5h",
							label: "5h",
							scope: { provider: "anthropic", windowId: "5h" },
							amount: { unit: "percent" as const, usedFraction: 0.25 },
						},
					],
				},
			];
			vi.spyOn(activityClient, "loadDailyActivity").mockResolvedValue(undefined);
			vi.spyOn(h.session, "fetchUsageReports").mockResolvedValue(reports);
			const command = vi.spyOn(h.mode, "handleUsageCommand");
			const dashboard = vi.spyOn(h.mode, "showUsageDashboard");
			cfgTuiScreen.set(h.mode.settings, "fullscreen");
			h.term.frame.sidebar.collapsed.set(new Set(["agents", "jobs", "stash", "ports", "session", "usage"]));
			h.term.resize(columns, 32);
			await h.mode.init({ suppressWelcomeIntro: true });
			void h.mode.getUserInput();
			h.mode.composer.setRichText(["protected input"]);
			h.mode.toggleSidebar(true);
			h.mode.focusSidebar();
			h.term.frame.sidebar.selectedSection.set("provider-usage");
			await h.term.waitFor(screen => shows(screen, "Provider Usage") && shows(screen, "v details"));
			const sidebarFocus = h.mode.shell.focused();
			const sidebarSheet = h.mode.shell.overlays.top();
			h.term.press("v");
			await h.term.waitFor(() => dashboard.mock.calls.length === 1);
			expect(command).toHaveBeenCalledTimes(1);
			expect(dashboard.mock.calls[0]?.[0]).toEqual(reports);
			expect(h.mode.shell.overlays.top()).not.toBe(sidebarSheet);
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			await h.term.settle();
			if (sidebarSheet) expect(h.mode.shell.overlays.top()).toBe(sidebarSheet);
			expect(h.mode.composer.text()).toBe("protected input");
			h.term.frame.sidebar.selectedSection.set("agents");
			await h.term.waitFor(screen => shows(screen, "v details"));
			const screen = h.term.screen();
			const row = screen.findIndex(line => line.includes("v details"));
			h.term.mouse({ x: screen[row]!.indexOf("v details") + 1, y: row });
			await h.term.waitFor(() => dashboard.mock.calls.length === 2);
			expect(command).toHaveBeenCalledTimes(2);
			expect(h.term.frame.sidebar.selectedSection()).toBe("provider-usage");
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			await h.term.settle();
			expect(h.mode.composer.text()).toBe("protected input");
			expect(h.term.frame.sidebar.selectedSection()).toBe("provider-usage");
			h.term.press("v");
			await h.term.waitFor(() => dashboard.mock.calls.length === 3);
			expect(command).toHaveBeenCalledTimes(3);
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			expect(h.mode.composer.text()).toBe("protected input");
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
			h.term.type(" kept");
			expect(h.mode.composer.text()).toBe("protected input kept");
			expect(h.session.sessionManager.buildSessionContext().messages).toEqual([]);
		},
	);

	it.each([120, 80])(
		"updates Stash and returns nested menu focus at %i columns without sending drafts",
		async columns => {
			cfgTuiScreen.set(h.mode.settings, "fullscreen");
			h.term.frame.sidebar.collapsed.set(new Set(["agents", "jobs", "ports", "session", "provider-usage"]));
			h.term.resize(columns, 32);
			await h.mode.init({ suppressWelcomeIntro: true });
			void h.mode.getUserInput();
			for (let i = 0; i < 4; i++) await h.mode.handleStashCommand(`save DRAFT ${i}`);
			h.mode.toggleSidebar(true);
			await h.term.waitFor(screen => shows(screen, "Stash · 4") && shows(screen, "DRAFT 3"));
			expect(shows(h.term.screen(), "DRAFT 0")).toBe(false);
			const source = h.term.frame.sidebar.source.peek()!;
			expect(source.stash()?.previews.map(draft => draft.text)).toEqual(["DRAFT 3", "DRAFT 2", "DRAFT 1"]);
			h.mode.composer.setRichText(["protected input"]);
			h.mode.focusSidebar();
			h.term.frame.sidebar.selectedSection.set("stash");
			const sidebarFocus = h.mode.shell.focused();
			const sidebarSheet = h.mode.shell.overlays.top();
			const assertCompactPicker = (title: string) => {
				const screen = h.term.screen();
				const lane = h.mode.shell.contentSize().columns;
				const top = screen.findIndex(row => row.startsWith("╭") && row.slice(0, lane).includes(title));
				const bottom = screen.findIndex((row, index) => index > top && row.startsWith("╰"));
				expect(top).toBeGreaterThan(0);
				expect(bottom).toBe(32 - h.mode.shell.rowsBelow("report")! - 1);
				for (const row of screen.slice(top, bottom + 1)) {
					expect("╭│├╰").toContain(row[0]!);
					expect("╮│┤╯").toContain(row[lane - 1]!);
				}
				expect(h.mode.composer.text()).toBe("protected input");
			};
			h.term.press("v");
			await h.term.waitFor(screen => h.mode.hookSelector !== undefined && shows(screen, "Saved drafts"));
			assertCompactPicker("Saved drafts");
			expect(h.mode.composer.text()).toBe("protected input");
			if (columns < 110) expect(h.mode.shell.overlays.top()).not.toBe(sidebarSheet);
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.hookSelector === undefined && h.mode.shell.focused() === sidebarFocus);
			await h.term.settle();

			const clickDraft = () => {
				const screen = h.term.screen();
				const y = screen.findIndex(row => row.includes("DRAFT 3"));
				expect(y).toBeGreaterThanOrEqual(0);
				h.term.mouse({ x: screen[y]!.indexOf("DRAFT 3") + 1, y });
			};
			clickDraft();
			await h.term.waitFor(screen => h.mode.hookSelector !== undefined && shows(screen, "Restore"));
			assertCompactPicker("DRAFT 3");
			expect(h.mode.composer.text()).toBe("protected input");
			h.mode.clearTransientSessionUi({ viewOnly: true });
			await h.term.waitFor(() => h.mode.hookSelector === undefined && h.mode.shell.focused() === sidebarFocus);
			await h.term.settle();
			clickDraft();
			await h.term.waitFor(() => h.mode.hookSelector !== undefined);
			h.term.press("enter");
			await h.term.waitFor(screen => h.mode.composer.text() === "DRAFT 3" && shows(screen, "Stash · 5"));
			expect(source.stash()?.previews[0]?.text).toBe("protected input");
			expect(h.mode.shell.focused()).toBe(sidebarFocus);
			clickDraft();
			await h.term.waitFor(() => h.mode.hookSelector !== undefined);
			const lane = h.mode.shell.contentSize().columns;
			const removeLabel = (row: string) => /\bRemove\s*│$/.test(row.slice(0, lane));
			await h.term.waitFor(screen => screen.some(removeLabel));
			const screen = h.term.screen();
			const removeRow = screen.findIndex(removeLabel);
			// Hit positions follow the compact box's actual wrapped rows and bottom offset.
			h.term.mouse({ x: screen[removeRow]!.indexOf("Remove") + 1, y: removeRow });
			await h.term.waitFor(screen => h.mode.hookSelector === undefined && shows(screen, "Stash · 4"));
			expect(source.stash()?.previews.map(draft => draft.text)).toEqual(["protected input", "DRAFT 2", "DRAFT 1"]);
			expect(h.mode.shell.focused()).toBe(sidebarFocus);
			if (sidebarSheet) expect(h.mode.shell.overlays.top()).toBe(sidebarSheet);

			if (columns === 120) {
				// The host projection must not disclose local drafts under another session's identity.
				for (const [key, value] of [
					["viewSession", { sessionManager: h.session.sessionManager }],
					["collabGuest", {}],
				] as const) {
					const previous = Object.getOwnPropertyDescriptor(h.mode, key);
					Object.defineProperty(h.mode, key, { configurable: true, value });
					try {
						expect(source.stash()).toBeUndefined();
					} finally {
						if (previous) Object.defineProperty(h.mode, key, previous);
						else Reflect.deleteProperty(h.mode, key);
					}
				}
			}
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
			expect(h.mode.shell.overlays.open()).toBe(false);
			h.term.type(" kept");
			await h.term.waitFor(() => h.mode.composer.text() === "DRAFT 3 kept");
			await h.mode.stashDraft();
			if (columns < 110) h.mode.focusSidebar();
			await h.term.waitFor(screen => shows(screen, "Stash · 5"));
			expect(h.mode.composer.text()).toBe("");
			expect(h.session.sessionManager.buildSessionContext().messages).toEqual([]);
		},
	);

	it.each([120, 80])(
		"opens fresh Ports details and restores nested focus at %i columns without sending",
		async columns => {
			cfgTuiScreen.set(h.mode.settings, "fullscreen");
			h.term.frame.sidebar.collapsed.set(new Set(["agents", "jobs", "stash", "ports", "session", "provider-usage"]));
			h.term.resize(columns, 32);
			await h.mode.init({ suppressWelcomeIntro: true });
			void h.mode.getUserInput();
			h.mode.composer.setRichText(["protected input"]);
			h.mode.toggleSidebar(true);
			await h.term.waitFor(screen => shows(screen, "Ports"));
			h.mode.focusSidebar();
			h.term.frame.sidebar.selectedSection.set("ports");
			const sidebarFocus = h.mode.shell.focused();
			const sidebarSheet = h.mode.shell.overlays.top();
			const pending = Promise.withResolvers<projectPorts.ProjectPortsResult>();
			const scan = vi.spyOn(projectPorts, "scanProjectPorts").mockReturnValueOnce(pending.promise);
			const partial: projectPorts.ProjectPortsResult = {
				status: "partial",
				observedAt: Date.now() - 125_000,
				limitations: ["Restricted inspection"],
				listeners: [
					{
						address: "::1",
						port: 3000,
						pid: 42,
						startedAt: 1,
						family: "ipv6",
						exposure: "loopback",
						attribution: "cwd",
						command: "bun run dev",
					},
				],
			};
			try {
				h.term.press("v");
				await h.term.waitFor(screen => shows(screen, "Scanning project listeners"));
				const loading = h.mode.shell.overlays.top()!;
				h.mode.clearTransientSessionUi({ viewOnly: true });
				expect(loading.closed).toBe(true);
				pending.resolve(partial);
				await h.term.settle();
				expect(h.term.frame.sidebar.ports.peek()).toBeUndefined();
				expect(h.mode.shell.focused()).toBe(sidebarFocus);
				scan.mockResolvedValue(partial);
				h.term.press("v");
				await h.term.waitFor(screen => shows(screen, "[::1]:3000") && shows(screen, "Snapshot: 2m ago"));
				const screen = h.term.screen();
				const lane = h.mode.shell.contentSize().columns;
				const top = screen.findIndex(
					row => row.startsWith("╭") && row.slice(0, lane).includes("Project TCP ports"),
				);
				const bottom = screen.findIndex((row, index) => index > top && row.startsWith("╰"));
				expect(top).toBeGreaterThan(0);
				expect(bottom).toBe(32 - h.mode.shell.rowsBelow("report")! - 1);
				for (const row of screen.slice(top, bottom + 1)) {
					expect("╭│├╰").toContain(row[0]!);
					expect("╮│┤╯").toContain(row[lane - 1]!);
				}
				expect(screen.join("\n")).toContain("PID 42");
				expect(screen.join("\n")).toContain("bun run dev");
				h.term.press("end");
				await h.term.waitFor(screen => shows(screen, "/ports details") && shows(screen, "Partial scan"));
				expect(h.term.screen().join("\n")).not.toContain("Restricted inspection");
				h.term.press("escape");
				await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
				if (sidebarSheet) expect(h.mode.shell.overlays.top()).toBe(sidebarSheet);
				h.term.press("enter");
				const detailsLabel = "v details";
				await h.term.waitFor(screen => shows(screen, detailsLabel));
				// Match the sidebar helper, not the closing report's "/ports details" footer.
				const summary = h.term.screen();
				const row = summary.findIndex(line => line.includes(detailsLabel));
				const clickedScan = Promise.withResolvers<projectPorts.ProjectPortsResult>();
				scan.mockReturnValueOnce(clickedScan.promise);
				h.term.mouse({ x: summary[row]!.indexOf(detailsLabel) + 1, y: row });
				await h.term.waitFor(screen => shows(screen, "Scanning project listeners"));
				clickedScan.resolve(partial);
				await h.term.waitFor(screen => shows(screen, "Snapshot: 2m ago"));
				h.term.press("end");
				await h.term.waitFor(screen => shows(screen, "/ports details") && shows(screen, "Partial scan"));
				expect(h.term.screen().join("\n")).not.toContain("Restricted inspection");
				expect(h.term.screen().join("\n")).not.toContain("Note:");
				h.term.press("escape");
				await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
				for (const [result, text] of [
					[{ status: "ok", listeners: [], observedAt: Date.now(), limitations: [] }, "No matching listeners"],
					[{ status: "unavailable", reason: "Cannot inspect project" }, "Unavailable: Cannot inspect project"],
					[{ status: "unsupported", reason: "Linux only" }, "Not supported: Linux only"],
				] as const) {
					scan.mockResolvedValue(result as projectPorts.ProjectPortsResult);
					h.term.press("v");
					await h.term.waitFor(screen => shows(screen, text));
					h.term.press("escape");
					await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
				}
				expect(h.mode.composer.text()).toBe("protected input");
				h.term.press("escape");
				await h.term.waitFor(() => h.mode.shell.focused() === h.mode.composer.field);
				h.term.type(" kept");
				expect(h.mode.composer.text()).toBe("protected input kept");
				expect(h.session.sessionManager.buildSessionContext().messages).toEqual([]);
			} finally {
				scan.mockRestore();
			}
		},
	);

	it.each([120, 80])("requires an explicit protocol for clickable Ports at %i columns", async columns => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		cfgTuiSidebar.override(h.mode.settings, false);
		h.term.frame.sidebar.collapsed.set(new Set(["agents", "jobs", "stash", "session", "provider-usage"]));
		h.term.resize(columns, 32);
		const result: projectPorts.ProjectPortsResult = {
			status: "ok",
			observedAt: Date.now(),
			limitations: [],
			listeners: [
				{
					address: "::",
					port: 3000,
					pid: 42,
					startedAt: 1,
					family: "ipv6",
					exposure: "wildcard",
					attribution: "cwd",
					command: "bun run dev",
					serviceName: "preview-service",
				},
				{
					address: "127.0.0.1",
					port: 5432,
					pid: 43,
					startedAt: 1,
					family: "ipv4",
					exposure: "loopback",
					attribution: "cwd",
					command: "database-server",
				},
			],
		};
		const scan = vi.spyOn(projectPorts, "scanProjectPorts").mockResolvedValue(result);
		const open = vi.spyOn(h.mode, "openInBrowser").mockImplementation(() => {});
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			void h.mode.getUserInput();
			h.mode.composer.setText("protected input");
			h.mode.toggleSidebar(true);
			await h.term.waitFor(screen => shows(screen, "preview-service") && shows(screen, "database-server"));
			h.mode.focusSidebar();
			h.term.frame.sidebar.selectedSection.set("ports");
			const sidebarFocus = h.mode.shell.focused();
			const screen = h.term.screen();
			const row = screen.findIndex(line => line.includes("[::]:3000"));
			h.term.mouse({ x: screen[row]!.indexOf("[::]:3000") + 1, y: row });
			await h.term.waitFor(screen => shows(screen, "choose protocol") && shows(screen, "Open as HTTPS"));
			expect(open).not.toHaveBeenCalled();
			expect(copy).not.toHaveBeenCalled();
			const lane = h.mode.shell.contentSize().columns;
			const menu = h.term.screen();
			const top = menu.findIndex(row => row.startsWith("╭") && row.slice(0, lane).includes("choose protocol"));
			const bottom = menu.findIndex((row, index) => index > top && row.startsWith("╰"));
			expect(top).toBeGreaterThan(0);
			expect(bottom).toBe(32 - h.mode.shell.rowsBelow("report")! - 1);
			expect(menu.slice(top, bottom + 1).every(row => "╮│┤╯".includes(row[lane - 1]!))).toBe(true);
			h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(() => open.mock.calls.length === 1 && h.mode.shell.focused() === sidebarFocus);
			expect(open).toHaveBeenLastCalledWith("http://[::1]:3000");
			h.term.press("1");
			await h.term.waitFor(() => h.mode.hookSelector !== undefined);
			h.term.press("down");
			h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(() => open.mock.calls.length === 2 && h.mode.shell.focused() === sidebarFocus);
			expect(open).toHaveBeenLastCalledWith("https://[::1]:3000");
			h.term.press("2");
			await h.term.waitFor(screen => shows(screen, "127.0.0.1:5432") && h.mode.hookSelector !== undefined);
			expect(open).toHaveBeenCalledTimes(2);
			h.term.press("enter");
			await h.term.waitFor(() => copy.mock.calls.length === 1 && h.mode.shell.focused() === sidebarFocus);
			expect(copy).toHaveBeenCalledWith("127.0.0.1:5432");
			h.term.press("1");
			await h.term.waitFor(() => h.mode.hookSelector !== undefined);
			h.mode.clearTransientSessionUi({ viewOnly: true });
			await h.term.waitFor(() => h.mode.hookSelector === undefined && h.mode.shell.focused() === sidebarFocus);
			expect(open).toHaveBeenCalledTimes(2);
			expect(h.mode.composer.text()).toBe("protected input");
			expect(h.session.sessionManager.buildSessionContext().messages).toEqual([]);
		} finally {
			scan.mockRestore();
			open.mockRestore();
			copy.mockRestore();
		}
	});

	it.each([140, 80])("compacts terminal Jobs without losing state or output at %i columns", async columns => {
		cfgTuiScreen.set(h.mode.settings, "fullscreen");
		cfgTuiSidebar.override(h.mode.settings, false);
		h.term.frame.sidebar.collapsed.set(new Set(["agents", "stash", "ports", "session", "provider-usage"]));
		h.term.resize(columns, 32);
		let unit: UnitSnapshot = {
			id: "service-fixture",
			kind: "proc",
			scope: { kind: "project", dir: h.dir },
			key: "fixture-service",
			label: "fixture-service",
			generation: "one",
			state: "ready",
			pids: [42],
			startedAt: Date.now() - 1000,
			createdAt: Date.now() - 1000,
			restartCount: 0,
			outputBytes: 12,
			leases: 1,
			supervised: true,
			command: "fixture-command",
			cwd: h.dir,
			policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		};
		const history: UnitSnapshot[] = [
			...Array.from({ length: 40 }, (_, index) => ({
				...unit,
				id: `stopped-${index}`,
				key: `stopped-${index}`,
				state: "exited" as const,
				exitReason: "stopped",
				exitCode: 143,
				exitedAt: Date.now(),
			})),
			...([143, 1] as const).map(exitCode => ({
				...unit,
				id: `unexpected-${exitCode}`,
				key: `unexpected-${exitCode}`,
				state: "failed" as const,
				exitCode,
				exitedAt: Date.now(),
			})),
			{ ...unit, id: "normal", key: "normal", state: "exited", exitCode: 0, exitedAt: Date.now() },
		];
		let changed: (() => void) | undefined;
		const watch = vi.spyOn(projectPorts, "watchProjectServices").mockImplementation(async (_cwd, listener) => {
			changed = listener;
			return () => {};
		});
		const list = vi.spyOn(services, "listProjectServices").mockImplementation(async () => [unit, ...history]);
		const logs = vi.spyOn(services, "readProjectServiceLogs").mockImplementation(async observed => ({
			unit: observed,
			text: "SERVICE FIXTURE OUTPUT",
			terminalOutput: "",
			cursor: 1,
		}));
		const jobs = vi.spyOn(h.session, "getAsyncJobTree").mockReturnValue({
			running: [
				{ id: "command", type: "bash", status: "running", label: "COMMAND JOB", startTime: Date.now() },
				{ id: "agent", type: "task", status: "running", label: "TASK AGENT DUPLICATE", startTime: Date.now() },
			],
			recent: [
				{ id: "done", type: "eval", status: "completed", label: "FINISHED EVAL", startTime: Date.now() },
				{ id: "cancelled", type: "bash", status: "cancelled", label: "CANCELLED JOB", startTime: Date.now() },
				{ id: "failed", type: "eval", status: "failed", label: "FAILED EVAL", startTime: Date.now() },
			],
			agents: [],
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			void h.mode.getUserInput();
			h.mode.composer.setText("protected input");
			h.mode.toggleSidebar(true);
			await h.term.waitFor(
				screen => shows(screen, "Jobs · 2 running") && shows(screen, "fixture-service") && changed !== undefined,
			);
			expect(h.term.screen().join("\n")).toContain("ready");
			expect(h.term.screen().join("\n")).not.toContain("TASK AGENT DUPLICATE");
			expect(h.term.screen().join("\n")).toContain("43 finished");
			expect(h.term.screen().join("\n")).toContain("3 failed");
			for (const hidden of [
				"stopped-0",
				"unexpected-143",
				"normal",
				"FINISHED EVAL",
				"CANCELLED JOB",
				"FAILED EVAL",
			])
				expect(h.term.screen().join("\n")).not.toContain(hidden);
			h.mode.focusSidebar();
			h.term.frame.sidebar.selectedSection.set("jobs");
			const sidebarFocus = h.mode.shell.focused();
			h.term.press("v");
			await h.term.waitFor(screen => shows(screen, "commands and services") && shows(screen, "fixture-service"));
			expect(h.term.screen().join("\n")).not.toContain("TASK AGENT DUPLICATE");
			h.term.press("down");
			h.term.press("down");
			h.term.press("down");
			h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(screen => shows(screen, "SERVICE FIXTURE OUTPUT") && shows(screen, "fixture-command"));
			expect(logs).toHaveBeenCalledWith(unit);
			h.term.press("escape");
			await h.term.waitFor(
				screen => !shows(screen, "SERVICE FIXTURE OUTPUT") && h.mode.shell.focused() === sidebarFocus,
			);
			const screen = h.term.screen();
			const commandRow = screen.findIndex(line => line.includes("COMMAND JOB"));
			h.term.mouse({ x: screen[commandRow]!.indexOf("COMMAND JOB") + 1, y: commandRow });
			await h.term.waitFor(screen => shows(screen, "Background jobs · 1 running"));
			expect(h.term.screen().join("\n")).not.toContain("TASK AGENT DUPLICATE");
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			unit = { ...unit, state: "stopping" };
			changed!();
			await h.term.waitFor(screen => shows(screen, "Jobs · 2 running") && shows(screen, "stopping"));
			unit = { ...unit, state: "exited", exitedAt: Date.now(), exitCode: 143, exitReason: "stopped" };
			changed!();
			await h.term.waitFor(screen => shows(screen, "Jobs · 1 running") && shows(screen, "44 finished"));
			expect(h.term.screen().join("\n")).not.toContain("fixture-service");
			expect(h.term.screen().join("\n")).toContain("3 failed");
			const finished = h.term.screen();
			const countRow = finished.findIndex(line => line.includes("44 finished"));
			h.term.mouse({ x: finished[countRow]!.indexOf("44 finished") + 1, y: countRow });
			await h.term.waitFor(screen => shows(screen, "commands and services"));
			// The last service lies beyond the former recent-history cap and remains selectable.
			h.term.type("normal");
			await h.term.waitFor(screen => shows(screen, "normal") && !shows(screen, "stopped-0"));
			h.term.press("enter");
			await h.term.waitFor(screen => shows(screen, "normal [service]") && shows(screen, "Exit code: 0"));
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			h.term.press("v");
			await h.term.waitFor(screen => shows(screen, "commands and services"));
			for (let i = 0; i < 4; i++) h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(
				screen =>
					shows(screen, "Exit reason: stopped") &&
					shows(screen, "Exit code: 143") &&
					shows(screen, "SERVICE FIXTURE OUTPUT"),
			);
			expect(logs).toHaveBeenLastCalledWith(unit);
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			unit = { ...unit, state: "failed", exitCode: 1, exitReason: undefined };
			changed!();
			await h.term.waitFor(screen => shows(screen, "43 finished") && shows(screen, "4 failed"));
			const failed = h.term.screen();
			const failureRow = failed.findIndex(line => line.includes("4 failed"));
			h.term.mouse({ x: failed[failureRow]!.indexOf("4 failed") + 1, y: failureRow });
			await h.term.waitFor(screen => shows(screen, "commands and services"));
			for (let i = 0; i < 4; i++) h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(screen => shows(screen, "SERVICE FIXTURE OUTPUT") && shows(screen, "Exit code: 1"));
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.shell.focused() === sidebarFocus);
			expect(h.mode.composer.text()).toBe("protected input");
			expect(h.session.sessionManager.buildSessionContext().messages).toEqual([]);
			jobs.mockReturnValue({ running: [], recent: [], agents: [] });
			history.length = 0;
			unit = { ...unit, state: "exited", exitCode: 0 };
			changed!();
			await h.term.waitFor(screen => shows(screen, "1 finished") && !shows(screen, "failed"));
			list.mockResolvedValue([]);
			changed!();
			await h.term.waitFor(screen => shows(screen, "Jobs · none") && !shows(screen, "finished"));
			expect(h.term.screen().join("\n")).not.toContain("failed");
		} finally {
			h.mode.stop();
			watch.mockRestore();
			list.mockRestore();
			logs.mockRestore();
			jobs.mockRestore();
		}
	});
});
