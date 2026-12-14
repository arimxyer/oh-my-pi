/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test, vi } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { actionKey } from "../../../src/ui/keys/hints";
import { SubagentHudModel, TodoHudModel } from "../../../src/ui/dock";
import {
	SidebarModel,
	type SidebarSource,
	type SidebarStash,
	sidebarAgents,
	sidebarJobs,
} from "../../../src/ui/sidebar/model";
import { AgentRegistry } from "../../../src/registry/agent-registry";
import { type AgentRecordLike, type AgentStatus, MAIN_AGENT_ID } from "../../../src/registry/agent-hub-types";
import { Sidebar } from "../../../src/ui/sidebar/view";
import { followSidebar } from "../../../src/ui/sidebar/controller";
import type { SessionIdentity, StatusFacts } from "../../../src/ui/status/facts";
import type { ProjectPortsResult } from "../../../src/exec/project-ports";
import { sessionAccentHex } from "../../../src/ui/status/accent";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { UnitSnapshot } from "../../../src/daemon/protocol";
import type { JobsPanelSnapshot } from "../../../src/ui/overlays/pickers/jobs-panel";

function facts(cwd = "/project", sessionId = "one", sessionName?: string): SessionIdentity {
	return { cwd, sessionId, ...(sessionName ? { sessionName } : {}) };
}

function source(value = signal(facts())): SidebarSource {
	return {
		session: value,
		facts: () => ({
			...value(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0 },
			usingSubscription: false,
			context: { tokens: 0, window: 0, percent: null },
			autoCompact: false,
			now: Date.now(),
			subagents: 0,
			jobs: 0,
			activeMs: 0,
			hooks: [],
		}),
		statusSettings: () => ({}),
		preset: () => "custom",
		agents: () => [],
		viewedAgent: () => undefined,
		agentFailed: () => false,
		jobs: () => ({ running: [], recent: [] }),
		activity: () => "Working",
		stash: () => ({ sessionId: value().sessionId ?? "one", total: 0, previews: [] }),
		openStash() {},
		openJobs() {},
		openService() {},
		openPorts() {},
		openPort() {},
		openAgents() {},
		focusAgent() {},
		openSession() {},
		openUsage() {},
		toggleSidebar() {},
		focusSidebar() {},
	};
}

describe("session sidebar", () => {
	test("projects viewed path and billing facts and follows session accent and path preferences", () => {
		const model = new SidebarModel();
		const identity = signal(facts("/workspace/one", "one", "A named session"));
		const base = source(identity);
		const status = signal<StatusFacts>({
			...base.facts(),
			usage: { ...base.facts().usage, cost: 3, subagentCost: 1, premiumRequests: 2 },
			subagentTreeCost: 4,
			advisorCost: { cost: 0.5, usingSubscription: false },
			usingSubscription: true,
		});
		status.set({
			...status(),
			context: { tokens: 20_000, window: 200_000, percent: 10 },
			usage: { ...status().usage, input: 1_000, output: 200, cacheRead: 8_000, cacheWrite: 2_000 },
			quota: { fiveHour: { percent: 25, resetMinutes: 90 } },
		});
		const settings = signal({ sessionAccent: true, segmentOptions: { path: { abbreviate: false } } });
		model.source.set({ ...base, facts: status, statusSettings: settings });
		model.collapsed.set(new Set(["jobs", "stash", "ports"]));
		const subagents = new SubagentHudModel();
		const theme = loadThemeSync("dark");
		subagents.collapsed.set(true);
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={subagents}
						rows={() => 40}
						focused={() => false}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns: 36, rows: 40, theme },
		);
		try {
			expect(term.screen().join("\n")).toContain("Cwd: /workspace/one");
			expect(term.screen().join("\n")).toContain("Cost: $2.00 (+4.00) ★ 2");
			expect(term.screen().join("\n")).toContain("0.50");
			expect(term.screen().join("\n")).toContain("10.0%/200K");
			expect(term.screen().join("\n")).toContain("In: 1K");
			expect(term.screen().join("\n")).toContain("Out: 200");
			expect(term.screen().join("\n")).toContain("Cache read: 8K");
			expect(term.screen().join("\n")).toContain("write: 2K");
			expect(term.screen().join("\n")).toContain("5h 25% (1h 30m)");
			const titleColor = sessionAccentHex(theme, status().sessionName)!;
			expect(term.rows().find(row => Bun.stripANSI(row).includes("A named session"))).toContain(
				fgSgr(titleColor, theme.depth),
			);
			settings.set({ ...settings(), sessionAccent: false });
			term.render();
			expect(term.rows().find(row => Bun.stripANSI(row).includes("A named session"))).not.toContain(
				fgSgr(titleColor, theme.depth),
			);
			status.set({
				...status(),
				sessionName: "Other session",
				cwd: "/workspace/two",
				usage: { ...status().usage, cost: 0.25, subagentCost: 0, premiumRequests: 0 },
				subagentTreeCost: 0,
				advisorCost: undefined,
			});
			const switched = source(signal(facts("/workspace/two", "two", "Other session")));
			model.source.set({
				...switched,
				facts: () => ({
					...status(),
					sessionId: "two",
					context: { tokens: 0, window: 0, percent: null },
					quota: undefined,
				}),
			});
			term.render();
			expect(term.screen().join("\n")).toContain("Cwd: /workspace/two");
			expect(term.screen().join("\n")).toContain("Cost: $0.25");
			expect(term.screen().join("\n")).not.toContain("/workspace/one");
			expect(term.screen().join("\n")).not.toContain("(+4.00)");
			expect(term.screen().join("\n")).not.toContain("5h 25%");
			expect(term.screen().join("\n")).not.toContain("10.0%");
			expect(term.screen().join("\n")).toContain("Context: unavailable");
			expect(term.screen().join("\n")).toContain("Usage unavailable");
			term.focus(term.surface.main()[0]!);
			model.selectedSection.set("usage");
			term.press("enter");
			term.render();
			expect(model.collapsed().has("usage")).toBe(true);
			expect(term.screen().join("\n")).not.toContain("Cost:");
			const usageRow = term.screen().findIndex(row => row.includes("Usage"));
			term.mouse({ row: usageRow, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: usageRow, col: 4, button: "left", action: "release", mods: [] });
			expect(model.collapsed().has("usage")).toBe(false);
			expect(term.screen().join("\n")).toContain("$0.25");
		} finally {
			term.dispose();
		}
	});

	test.each([36, 24])("separates provider rows, folds, and Details actions at %i columns", columns => {
		const model = new SidebarModel();
		const base = source();
		const status = signal<StatusFacts>({
			...base.facts(),
			model: { id: "test", name: "Test", provider: "provider-one", thinking: false },
			activeAccount: { label: "person@example.com (workspace-team)", apiKey: false },
			quota: {
				tier: "Team",
				fiveHour: { percent: 25, resetMinutes: 90 },
				sevenDay: { percent: 70, resetHours: 80 },
				resetCredits: { bankedCount: 2, redeemableCount: 1, expiryHours: 48 },
				limitedAccounts: { count: 1, total: 3, resetMinutes: 30 },
				balances: [{ label: "Prepaid", amount: "100 credits left" }],
			},
		});
		let opened = 0;
		model.source.set({ ...base, facts: status, openUsage: () => opened++ });
		model.visible.set(true);
		model.collapsed.set(new Set(["jobs", "stash", "ports", "session"]));
		const subagents = new SubagentHudModel();
		subagents.collapsed.set(true);
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={subagents}
						rows={() => 48}
						focused={() => true}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns, rows: 48, theme: loadThemeSync("dark") },
		);
		const screen = () => term.screen().join("\n");
		try {
			term.focus(term.surface.main()[0]!);
			const before = screen();
			const session = before.indexOf("Session Usage");
			const provider = before.indexOf("Provider Usage");
			expect(provider).toBeGreaterThan(session);
			expect(before.slice(session, provider)).toContain("Context:");
			expect(before.slice(session, provider)).not.toContain("25%");
			for (const text of [
				"Provider: provider-one",
				"25%",
				"1h 30m",
				"70%",
				"3d 8h",
				"1/3",
				"100 credits",
				"Resets:",
			])
				expect(before.replace(/\s+/g, " ")).toContain(text);
			expect(before.replace(/\s+/g, " ")).toContain("person@example.com");
			expect(term.rows().every(row => visibleWidth(row) <= columns)).toBe(true);
			model.selectedSection.set("provider-usage");
			term.press("v");
			expect(opened).toBe(1);
			const helper = term.screen().findIndex(row => row.includes("v details"));
			term.mouse({ row: helper, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: helper, col: 4, button: "left", action: "release", mods: [] });
			expect(opened).toBe(2);
			term.press("enter");
			expect(model.collapsed().has("provider-usage")).toBe(true);
			expect(model.usageDetailsVisible()).toBe(true);
			expect(screen()).toContain("Cost:");
			expect(screen()).not.toContain("25%");
			term.press("shift+tab");
			expect(model.selectedSection()).toBe("usage");
			term.press("enter");
			expect(model.usageDetailsVisible()).toBe(false);
			expect(model.collapsed().has("provider-usage")).toBe(true);
			term.press("tab");
			term.press("enter");
			expect(screen()).toContain("25%");
			expect(screen()).not.toContain("Cost:");
			status.set({
				...status(),
				model: { id: "test", provider: "cursor", thinking: false },
				quota: { monthly: { percent: 1.88, resetHours: 48 } },
			});
			term.render();
			expect(screen()).toContain("mo 1% (2d)");
			expect(screen()).not.toContain("1.88%");
			status.set({
				...status(),
				model: { id: "test", provider: "google-ai-ultra", thinking: false },
				quota: { monthly: { percent: 80.1, resetHours: 48 } },
			});
			term.render();
			expect(screen()).toContain("80.1% used");
			expect(screen()).not.toContain("mo 80%");
			expect(screen()).not.toContain("(2d)");
			status.set({ ...status(), quota: undefined, activeAccount: { apiKey: true } });
			term.render();
			expect(screen()).toContain("API key");
			expect(screen()).toContain("Usage unavailable");
			expect(screen()).not.toContain("person@example.com");
			expect(screen()).not.toContain("25%");
			status.set({ ...status(), activeAccount: undefined });
			term.render();
			expect(screen()).toContain("Account: unavailable");
			expect(screen()).not.toContain("API key");
		} finally {
			term.dispose();
		}
	});

	test("keeps process jobs and their actions separate from agent identity and task jobs", () => {
		const model = new SidebarModel();
		const opened: string[] = [];
		model.source.set({
			...source(),
			jobs: () => ({
				rootId: MAIN_AGENT_ID,
				agents: [{ id: "Worker", parentId: MAIN_AGENT_ID }],
				running: [
					{
						id: "task",
						type: "task",
						status: "running",
						label: "Run Worker",
						agentId: "Worker",
						startTime: Date.now(),
					},
					{
						id: "child",
						type: "bash",
						status: "running",
						label: "Build nested command with a wrapped continuation",
						ownerId: "Worker",
						startTime: Date.now(),
					},
					{ id: "root", type: "bash", status: "running", label: "Root command", startTime: Date.now() },
				],
				recent: [],
			}),
			openJobs: id => opened.push(`job:${id ?? "all"}`),
		});
		model.collapsed.set(new Set(["agents", "stash", "ports", "session"]));
		const subagents = new SubagentHudModel();
		subagents.collapsed.set(true);
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={subagents}
						rows={() => 24}
						focused={() => false}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns: 36, rows: 24, theme: loadThemeSync("dark") },
		);
		try {
			const text = term.screen().join("\n");
			expect(text).toContain("Jobs · 2 running");
			expect(text).not.toContain("Run Worker");
			expect(text).toContain("├─ ⟳ Build nested");
			expect(text).toContain("└─ ⟳ Root command");
			const continuation = term.screen().findIndex(row => row.includes("continuation"));
			expect(continuation).toBeGreaterThan(0);
			expect(term.screen()[continuation]).toContain("│");
			term.mouse({ row: continuation, col: 12, button: "left", action: "press", mods: [] });
			term.mouse({ row: continuation, col: 12, button: "left", action: "release", mods: [] });
			expect(opened).toEqual(["job:child"]);
			model.selectedSection.set("jobs");
			term.focus(term.surface.main()[0]!);
			term.press("v");
			expect(opened).toEqual(["job:child", "job:all"]);
		} finally {
			term.dispose();
		}
	});

	test.each([36, 24])(
		"groups finished Jobs without hiding failures and follows transitions at %i columns",
		columns => {
			const model = new SidebarModel();
			const opened: (string | undefined)[] = [];
			const jobs = signal<JobsPanelSnapshot>({
				running: [],
				recent: [
					{ id: "done", type: "bash", status: "completed", label: "Completed command", startTime: 1 },
					{ id: "cancelled", type: "eval", status: "cancelled", label: "Cancelled command", startTime: 1 },
				],
			});
			const units: UnitSnapshot[] = Array.from({ length: 10 }, (_, index) => ({
				id: `unit-${index}`,
				kind: "proc",
				scope: { kind: "project", dir: "/project" },
				key: `fixture-service-${index}-${"long-name-".repeat(6)}`,
				label: "",
				generation: "one",
				state: "exited",
				pids: [],
				createdAt: 1,
				startedAt: 1,
				exitedAt: 2,
				exitCode: index === 0 ? undefined : 143,
				exitReason: "stopped",
				restartCount: 0,
				outputBytes: 0,
				leases: 0,
				supervised: true,
				policy: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
			}));
			model.source.set({ ...source(), jobs, openJobs: id => opened.push(id) });
			model.services.set(units);
			model.collapsed.set(new Set(["agents", "stash", "ports", "session"]));
			const subagents = new SubagentHudModel();
			subagents.collapsed.set(true);
			const term = createTestTerminal(
				() => ({
					main: (
						<Sidebar
							model={model}
							todo={new TodoHudModel()}
							subagents={subagents}
							rows={() => 40}
							focused={() => true}
							onEscape={() => {}}
						/>
					),
				}),
				{ columns, rows: 40, theme: loadThemeSync("dark") },
			);
			const text = () => term.screen().join("\n");
			try {
				expect(text()).toContain("└─ 12 finished");
				expect(text()).not.toContain("fixture-service");
				expect(text()).not.toContain("Completed command");
				expect(text()).not.toContain("Cancelled command");
				expect(text()).not.toContain("exited");
				expect(text()).toContain("v details");
				const summaryRow = term.screen().findIndex(row => row.includes("12 finished"));
				term.mouse({ row: summaryRow, col: 8, button: "left", action: "press", mods: [] });
				term.mouse({ row: summaryRow, col: 8, button: "left", action: "release", mods: [] });
				expect(opened).toEqual([undefined]);
				model.selectedSection.set("jobs");
				term.focus(term.surface.main()[0]!);
				term.press("v");
				expect(opened).toEqual([undefined, undefined]);

				jobs.set({
					...jobs(),
					running: [{ id: "live", type: "bash", status: "running", label: "Active command", startTime: 1 }],
					recent: [
						{ id: "bad", type: "eval", status: "failed", label: "Failed command", startTime: 1 },
						...jobs().recent,
					],
				});
				model.services.set([
					{ ...units[0]!, key: "Active service", state: "ready", exitedAt: undefined, exitCode: undefined },
					{ ...units[1]!, key: "Failed service", state: "failed", exitCode: 1 },
					{ ...units[2]!, key: "Abnormal service", exitCode: 9 },
					...units.slice(3),
				]);
				term.render();
				expect(text()).toContain("Jobs · 2 running");
				expect(text()).toContain("├─ ⟳ Active command");
				expect(text()).not.toContain("Failed command");
				expect(text()).toContain("Active service");
				expect(text()).not.toContain("Failed service");
				expect(text()).not.toContain("Abnormal service");
				expect(text()).not.toContain("exited(9)");
				expect(text()).toContain("├─ 10 finished");
				expect(text()).toContain("2 failed");
				expect(text()).not.toContain("fixture-service");
				const summaryIndex = term.screen().findIndex(row => row.includes("2 failed"));
				expect(
					term
						.screen()
						.slice(0, summaryIndex)
						.filter(row => row.includes("└─")),
				).toEqual([]);

				// A restarting unit's previous nonzero exit is not a terminal failure or a finished row.
				for (const state of ["starting", "running", "restarting", "stopping"] as const) {
					model.services.set([{ ...units[0]!, key: "Transition", state, exitCode: 1 }]);
					term.render();
					expect(text()).toContain("Transition");
					expect(text()).toContain(state);
					expect(text()).toContain("Jobs · 2 running");
					expect(text()).toContain("├─ 2 finished");
					expect(text()).toContain("1 failed");
				}
				jobs.set({
					running: [],
					recent: [...jobs().running, ...jobs().recent].map(job => ({ ...job, status: "completed" })),
				});
				model.services.set(units);
				term.render();
				expect(text()).toContain("└─ 14 finished");
				expect(text()).not.toContain("Active command");
				expect(text()).not.toContain("Failed command");
				expect(text()).not.toContain("Failed service");
				expect(text()).not.toContain("running");
				jobs.set({ running: [], recent: [] });
				model.services.set([]);
				term.render();
				expect(text()).toContain("Jobs · none");
				expect(text()).not.toContain("finished");
				expect(text()).toContain("v details");
			} finally {
				term.dispose();
			}
		},
	);

	test.each([36, 24])("cycles sections backwards through the same visible sections at %i columns", columns => {
		const model = new SidebarModel();
		const todo = new TodoHudModel();
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={todo}
						subagents={new SubagentHudModel()}
						rows={() => 24}
						focused={() => true}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns, rows: 24, theme: loadThemeSync("dark") },
		);
		try {
			term.focus(term.surface.main()[0]!);
			for (const hasTodo of [false, true]) {
				todo.phases.set(hasTodo ? [{ name: "Plan", tasks: [{ content: "Work", status: "pending" }] }] : []);
				const sections = hasTodo
					? (["todo", "agents", "jobs", "stash", "ports", "session", "usage", "provider-usage"] as const)
					: (["agents", "jobs", "stash", "ports", "session", "usage", "provider-usage"] as const);
				model.selectedSection.set(sections[0]);
				for (let index = 0; index < sections.length; index++) {
					const selected = model.selectedSection();
					term.press("shift+tab");
					expect(model.selectedSection()).toBe(sections[(index + sections.length - 1) % sections.length]!);
					term.press("tab");
					expect(model.selectedSection()).toBe(selected);
					term.press("tab");
				}
				expect(model.selectedSection()).toBe(sections[0]);
			}
		} finally {
			term.dispose();
		}
	});

	test("keeps process history available when recent task runs fill the general job history", () => {
		const task = { id: "task", type: "task", status: "completed" as const, label: "Agent work", startTime: 1 };
		const command = { id: "command", type: "bash", status: "completed" as const, label: "Command", startTime: 0 };
		const commands = Array.from({ length: 12 }, (_, index) => ({
			...command,
			id: `command-${index}`,
			status: index === 11 ? ("failed" as const) : ("completed" as const),
		}));
		const snapshot = sidebarJobs({
			running: [task, command],
			recent: [...Array.from({ length: 12 }, () => task), ...commands],
		});
		expect(snapshot.running).toEqual([command]);
		expect(snapshot.recent).toEqual(commands);
	});

	test.each([36, 24])("bounds stash previews and keeps draft actions accessible at %i columns", columns => {
		const original = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "app.message.stash": ["f7"] }));
		const model = new SidebarModel();
		const current = signal<SidebarStash | undefined>({
			sessionId: "owner",
			total: 4,
			previews: [
				{ id: "newest", text: "newest \x1b[31munsafe\tpreview\n" + "long ".repeat(40) },
				{ id: "second", text: "second draft" },
				{ id: "third", text: "third draft" },
			],
		});
		const opened: [string, string | undefined][] = [];
		model.source.set({ ...source(), stash: current, openStash: (owner, id) => opened.push([owner, id]) });
		model.collapsed.set(new Set(["agents", "jobs", "ports", "session"]));
		model.selectedSection.set("stash");
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={new SubagentHudModel()}
						rows={() => 28}
						focused={() => true}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns, rows: 28, theme: loadThemeSync("dark") },
		);
		try {
			term.focus(term.surface.main()[0]!);
			const text = term.screen().join("\n");
			expect(text).toContain("Stash · 4");
			expect(text).toContain("second draft");
			expect(text).toContain("third draft");
			expect(text).not.toContain("\x1b");
			expect(text).not.toContain("[31m");
			expect(text.match(/long/g)?.length).toBeLessThan(15);
			const row = term.screen().findIndex(line => line.includes("newest"));
			term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row, col: 4, button: "left", action: "release", mods: [] });
			expect(opened).toEqual([["owner", "newest"]]);
			const allRow = term.screen().findIndex(line => line.includes("v view all"));
			const helper = term.screen()[allRow]!;
			expect(helper).toContain(`v view all · ${actionKey("app.message.stash")}`);
			if (columns === 36) expect(helper).toContain("save input");
			expect(term.screen().filter(line => line.includes(actionKey("app.message.stash")))).toHaveLength(1);
			term.mouse({ row: allRow, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: allRow, col: 4, button: "left", action: "release", mods: [] });
			expect(opened.at(-1)).toEqual(["owner", undefined]);
			term.press("v");
			expect(opened.at(-1)).toEqual(["owner", undefined]);
			term.press("enter");
			expect(term.screen().join("\n")).not.toContain("second draft");
			expect(term.screen().join("\n")).toContain("Stash · 4");
			term.press("v");
			expect(opened.at(-1)).toEqual(["owner", undefined]);
			term.press("enter");
			current.set(undefined);
			term.render();
			expect(term.screen().join(" ").replace(/\s+/g, " ")).toContain("Local main session only");
			expect(term.screen().join("\n")).not.toContain("second draft");
			const calls = opened.length;
			term.press("v");
			expect(opened).toHaveLength(calls);
			current.set({ sessionId: "next", total: 0, previews: [] });
			term.render();
			expect(term.screen().join("\n")).toContain("No saved drafts.");
			expect(term.screen().find(line => line.includes("v view all"))).toBe(helper);
			const empty = term.screen().find(line => line.includes("No saved drafts."));
			expect(empty?.trim()).toBe("No saved drafts.");
		} finally {
			term.dispose();
			setKeybindings(original);
		}
	});

	test.each([36, 24])(
		"expands every TODO task with mouse and keyboard without changing header folding at %i columns",
		columns => {
			const model = new SidebarModel();
			model.collapsed.set(new Set(["jobs", "stash", "ports", "session", "usage"]));
			const todo = new TodoHudModel();
			todo.phases.set([
				{
					name: "Plan",
					tasks: Array.from({ length: 7 }, (_, index) => ({
						content: `Task ${index}`,
						status: "pending" as const,
					})),
				},
				{ name: "Ship", tasks: [{ content: "Later task", status: "pending" }] },
			]);
			const subagents = new SubagentHudModel();
			subagents.collapsed.set(true);
			const term = createTestTerminal(
				() => ({
					main: (
						<Sidebar
							model={model}
							todo={todo}
							subagents={subagents}
							rows={() => 36}
							focused={() => true}
							onEscape={() => {}}
						/>
					),
				}),
				{ columns, rows: 36, theme: loadThemeSync("dark") },
			);
			const text = () => term.screen().join("\n");
			try {
				expect(text()).not.toContain("Task 6");
				expect(text()).not.toContain("Later task");
				const helper = term.screen().findIndex(row => row.includes("expand all"));
				term.mouse({ row: helper, col: 4, button: "left", action: "press", mods: [] });
				term.mouse({ row: helper, col: 4, button: "left", action: "release", mods: [] });
				expect(todo.expanded()).toBe(true);
				expect(todo.collapsed()).toBe(false);
				expect(text()).toContain("Task 6");
				expect(text()).toContain("Later task");
				expect(term.screen().filter(row => row.includes("collapse all"))).toHaveLength(1);
				term.focus(term.surface.main()[0]!);
				term.press("enter");
				expect(todo.collapsed()).toBe(true);
				expect(todo.expanded()).toBe(true);
				expect(text()).not.toContain("Task 6");
				term.press("enter");
				expect(text()).toContain("Task 6");
				term.press("x");
				expect(todo.expanded()).toBe(false);
				expect(todo.collapsed()).toBe(false);
				expect(text()).not.toContain("Task 6");
				todo.expanded.set(true);
				term.render();
				expect(text()).toContain("Task 6");
				expect(text()).toContain("Later task");
				model.selectedSection.set("usage");
				term.press("x");
				expect(todo.expanded()).toBe(true);
				expect(term.rows().every(row => visibleWidth(row) <= columns)).toBe(true);
			} finally {
				term.dispose();
			}
		},
	);

	test("reuses the compact todo in one clipped lane without changing its visibility state", () => {
		const model = new SidebarModel();
		model.source.set(source());
		const todo = new TodoHudModel();
		todo.phases.set([{ name: "Plan", tasks: [{ content: "A task", status: "pending" }] }]);
		todo.compact.set(true);
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={todo}
						subagents={new SubagentHudModel()}
						rows={() => 30}
						focused={() => false}
						lane
						onEscape={() => {}}
					/>
				),
			}),
			{
				columns: 36,
				rows: 30,
				theme: loadThemeSync("dark"),
			},
		);
		try {
			const text = term.screen().join("\n");
			expect(text.match(/TODO/g)).toHaveLength(1);
			// A lone stage leaves its count to the heading.
			expect(text.match(/0\/1/g)).toHaveLength(1);
			expect(text).toContain("A task");
			expect(text.match(/Subagents/g)).toHaveLength(1);
			expect(text).toContain("Working");
			expect(term.rows().every(row => visibleWidth(row) <= 36)).toBe(true);
			expect(todo.compact()).toBe(true);
			expect(todo.hidden()).toBe(false);
			// Unfocused, only the toggle line and its gap leave the content viewport.
			expect(model.geometry.rows).toBe(28);
			expect(term.screen().at(-1)).toContain(actionKey("app.sidebar.toggle"));
			expect(term.screen().at(-1)).toContain(actionKey("app.sidebar.focus"));
			todo.phases.set([
				{ name: "Plan", tasks: [{ content: "A task", status: "pending" }] },
				{ name: "Ship", tasks: [{ content: "B task", status: "pending" }] },
			]);
			term.render();
			expect(term.screen().join("\n")).toMatch(/Plan · 0\/1/);
			model.collapsed.set(new Set(["session", "jobs", "ports"]));
			todo.collapsed.set(true);
			term.render();
			expect(model.geometry.maxOffset).toBe(0);
			expect(term.screen().at(-1)).toContain(actionKey("app.sidebar.toggle"));
		} finally {
			term.dispose();
		}
	});

	test("labels Ports from real metadata and opens endpoint actions by click or number, with details on v", () => {
		const model = new SidebarModel();
		const openPorts = vi.fn();
		const openPort = vi.fn();
		model.source.set({ ...source(), openPorts, openPort });
		model.collapsed.set(new Set(["session", "jobs", "stash"]));
		model.selectedSection.set("ports");
		model.ports.set({
			status: "ok",
			observedAt: 935_000,
			limitations: [],
			listeners: [
				{
					pid: 42,
					startedAt: 1,
					command: "server",
					serviceName: "preview-service",
					address: "::1",
					port: 3000,
					family: "ipv6",
					exposure: "loopback",
					attribution: "cwd",
				},
			],
		});
		const subagents = new SubagentHudModel();
		subagents.collapsed.set(true);
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={subagents}
						rows={() => 14}
						focused={() => true}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns: 80, rows: 14, theme: loadThemeSync("dark") },
		);
		try {
			term.focus(term.surface.main()[0]!);
			const screen = term.screen();
			expect(screen.join("\n")).toContain("[::1]:3000");
			expect(screen.join("\n")).toContain("Ports · 1 listener");
			expect(screen.join("\n")).not.toContain("Snapshot");
			expect(screen.join("\n")).toContain("preview-service");
			expect(screen.join("\n")).not.toContain("server");
			expect(screen.join("\n")).not.toContain("PID 42");
			const row = screen.findIndex(line => line.includes("[::1]:3000"));
			term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row, col: 4, button: "left", action: "release", mods: [] });
			expect(openPort).toHaveBeenCalledWith(expect.objectContaining({ port: 3000, address: "::1" }));
			expect(openPorts).not.toHaveBeenCalled();
			const detailsRow = screen.findIndex(line => line.includes("v details"));
			term.mouse({ row: detailsRow, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: detailsRow, col: 4, button: "left", action: "release", mods: [] });
			expect(openPorts).toHaveBeenCalledTimes(1);
			term.press("1");
			expect(openPort).toHaveBeenCalledTimes(2);
			term.press("v");
			expect(openPorts).toHaveBeenCalledTimes(2);
			term.press("enter");
			term.press("v");
			expect(openPorts).toHaveBeenCalledTimes(3);
		} finally {
			term.dispose();
			expect(model.ports.peek()).toMatchObject({ observedAt: 935_000 });
		}
	});

	test("shows the viewed session's full title above the preset once it has one, following renames", () => {
		const model = new SidebarModel();
		const value = signal(facts());
		let opened = 0;
		model.source.set({ ...source(value), openSession: () => opened++ });
		model.collapsed.set(new Set(["jobs", "ports"]));
		const subagents = new SubagentHudModel();
		subagents.collapsed.set(true);
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={subagents}
						rows={() => 24}
						focused={() => false}
						onEscape={() => {}}
					/>
				),
			}),
			{ columns: 36, rows: 24, theme: loadThemeSync("dark") },
		);
		const sessionRows = (): string[] => {
			const screen = term.screen();
			const heading = screen.findIndex(text => text.includes("Session"));
			const preset = screen.findIndex(text => text.includes("Preset: custom"));
			return screen.slice(heading + 1, preset).map(text => text.trim());
		};
		try {
			// No title yet: the preset follows the heading directly.
			expect(sessionRows()).toEqual([]);
			const generated = "Investigate flaky reconnect handling\nacross collab guests and hosts";
			value.set(facts("/project", "one", generated));
			term.render();
			const rows = sessionRows();
			expect(rows.length).toBeGreaterThan(1);
			expect(rows.join(" ")).toBe(generated.replace("\n", " "));
			expect(term.rows().every(text => visibleWidth(text) <= 36)).toBe(true);
			// A wrapped continuation row opens the session details like the preset row.
			const continuation = term.screen().findIndex(text => text.includes(rows.at(-1)!));
			term.mouse({ row: continuation, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: continuation, col: 4, button: "left", action: "release", mods: [] });
			expect(opened).toBe(1);
			value.set(facts("/project", "one", "Renamed by hand"));
			term.render();
			expect(sessionRows()).toEqual(["Renamed by hand"]);
			expect(term.screen().join("\n")).not.toContain("Investigate");
			value.set(facts("/project", "two"));
			term.render();
			expect(sessionRows()).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	test("scrolls independently, keeps content anchored when focus grows the footer, and opens wrapped rows", () => {
		const model = new SidebarModel();
		const opened: string[] = [];
		const command = `${"long-command/".repeat(5)}終端`;
		const rows = signal(20);
		const focused = signal(false);
		let closed = 0;
		model.collapsed.set(new Set(["session", "ports"]));
		model.source.set({
			...source(),
			openJobs: id => {
				if (id) opened.push(id);
			},
			jobs: () => ({
				running: Array.from({ length: 30 }, (_, i) => ({
					id: `job${i}`,
					type: "bash",
					status: "running" as const,
					label: `COMMAND${i} ${command}`,
					startTime: Date.now(),
				})),
				recent: [],
			}),
		});
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={new SubagentHudModel()}
						rows={rows}
						focused={focused}
						onEscape={() => closed++}
					/>
				),
			}),
			{
				columns: 36,
				rows: rows(),
				theme: loadThemeSync("dark"),
			},
		);
		try {
			const before = term.screen().join("\n");
			const unfocusedRows = model.geometry.rows;
			let footer = term.screen().slice(model.geometry.rows);
			expect(footer.at(-1)).toContain("hide");
			expect(footer.join("\n")).not.toContain("close");
			term.mouse({ row: 5, col: 5, button: "wheel-down", action: "press", mods: [] });
			expect(model.offset()).toBeGreaterThan(0);
			expect(term.screen().join("\n")).not.toBe(before);
			expect(term.screen().slice(model.geometry.rows)).toEqual(footer);
			const scrolled = term.screen();
			focused.set(true);
			term.focus(term.surface.main()[0]!);
			expect(model.geometry.rows).toBeLessThan(unfocusedRows);
			expect(term.screen().slice(0, model.geometry.rows)).toEqual(scrolled.slice(0, model.geometry.rows));
			footer = term.screen().slice(model.geometry.rows);
			expect(footer.at(-1)).toContain("hide");
			expect(footer.join("\n")).toContain("close");
			model.offset.set(0);
			term.press("pageDown");
			expect(model.offset()).toBe(model.geometry.rows - 1);
			expect(term.screen().slice(model.geometry.rows)).toEqual(footer);
			model.offset.set(0);
			term.render();
			const row = term.screen().findIndex(text => text.includes("COMMAND0"));
			expect(row).toBeGreaterThanOrEqual(0);
			expect(term.screen()[row + 1]).toContain("long-command");
			expect(term.screen()[row + 1]).not.toContain("COMMAND0");
			expect(term.screen().join("").replace(/[│\s]/g, "")).toContain(command);
			expect(term.rows().every(text => visibleWidth(text) <= 36)).toBe(true);
			term.mouse({ row: row + 1, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: row + 1, col: 4, button: "left", action: "release", mods: [] });
			expect(opened).toEqual(["job0"]);
			rows.set(14);
			term.resize(24, rows());
			term.press("end");
			expect(model.offset()).toBe(model.geometry.maxOffset);
			expect(model.geometry.rows).toBeLessThan(rows());
			expect(term.screen().slice(model.geometry.rows).join("\n")).toContain("close");
			expect(term.screen()[model.geometry.rows]?.trim()).toBe("");
			const closeRow = term.screen().findIndex(text => text.includes("close"));
			term.mouse({ row: closeRow, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: closeRow, col: 4, button: "left", action: "release", mods: [] });
			expect(closed).toBe(1);
			focused.set(false);
			term.render();
			expect(term.screen().join("\n")).not.toContain("close");
			expect(term.screen().at(-1)).toContain("hide");
		} finally {
			term.dispose();
		}
	});

	test("keeps remapped footer and hub actions reachable, including wrapped click regions", () => {
		const original = getKeybindings();
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.sidebar.toggle": "f8",
				"app.sidebar.focus": "f6",
				"app.agents.hub": "f7",
				"tui.select.cancel": "ctrl+g",
				"tui.select.confirm": "f9",
				"tui.select.pageDown": "ctrl+d",
				"tui.select.pageUp": "ctrl+u",
			}),
		);
		const model = new SidebarModel();
		const subagents = new SubagentHudModel();
		let toggled = 0;
		let closed = 0;
		let hub = 0;
		model.source.set({ ...source(), toggleSidebar: () => toggled++, openAgents: () => hub++ });
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={subagents}
						rows={() => 20}
						focused={() => true}
						lane
						onEscape={() => closed++}
					/>
				),
			}),
			{ columns: 14, rows: 20, theme: loadThemeSync("dark") },
		);
		try {
			term.focus(term.surface.main()[0]!);
			const footer = term.screen().slice(model.geometry.rows).join("\n");
			expect(footer).toContain(actionKey("app.sidebar.toggle"));
			expect(footer).toContain(actionKey("app.sidebar.focus"));
			expect(footer).toContain(actionKey("tui.select.cancel"));
			expect(footer).toContain(actionKey("tui.select.confirm"));
			const hubRow = term.screen().findIndex(text => text.includes(`${actionKey("app.agents.hub")} hub`));
			expect(hubRow).toBeGreaterThanOrEqual(0);
			expect(hubRow).toBeLessThan(model.geometry.rows);
			term.mouse({ row: hubRow, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: hubRow, col: 4, button: "left", action: "release", mods: [] });
			expect(hub).toBe(1);
			term.press("f7");
			expect(hub).toBe(2);
			expect(toggled).toBe(0);
			const continuation = term.screen().findIndex(text => text.includes("return"));
			expect(continuation).toBeGreaterThan(model.geometry.rows);
			term.mouse({ row: continuation, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row: continuation, col: 4, button: "left", action: "release", mods: [] });
			expect(closed).toBe(1);
			term.press("ctrl+g");
			expect(closed).toBe(2);
			term.press("f6");
			expect(closed).toBe(3);
			term.press("f8");
			expect(toggled).toBe(1);
			term.press("ctrl+d");
			expect(model.geometry.maxOffset).toBeGreaterThan(0);
			expect(model.offset()).toBe(Math.min(model.geometry.maxOffset, model.geometry.rows - 1));
			term.press("f9");
			expect(subagents.collapsed()).toBe(true);
		} finally {
			term.dispose();
			setKeybindings(original);
		}
	});

	test("lists running, viewed and the three latest finished agents, leaving the rest to the hub", () => {
		const agent = (id: string, status: AgentStatus, terminalAt?: number, lastActivity = 0): AgentRecordLike => ({
			id,
			displayName: id,
			kind: "sub",
			status,
			session: null,
			sessionFile: null,
			createdAt: 0,
			lastActivity,
			...(terminalAt === undefined ? {} : { lifecycle: { terminalAt } }),
		});
		const all = [
			agent("Old", "idle", 10),
			agent("Live", "running", undefined, 999),
			agent("Viewed", "parked", 5),
			// Restored from disk without lifecycle milestones: its last activity dates the finish.
			agent("Restored", "parked", undefined, 40),
			agent("Killed", "aborted", 30),
			agent("Recent", "idle", 50),
			agent("Live2", "running", undefined, 1),
		];
		const ids = (viewed: string | undefined) => {
			const { shown, hidden } = sidebarAgents(all, viewed);
			return { shown: shown.map(entry => entry.id), hidden };
		};
		// A finished viewed agent stays listed without taking one of the recent slots.
		expect(ids("Viewed")).toEqual({ shown: ["Live", "Live2", "Recent", "Restored", "Killed", "Viewed"], hidden: 1 });
		// A running viewed agent is listed once, among the running.
		expect(ids("Live")).toEqual({ shown: ["Live", "Live2", "Recent", "Restored", "Killed"], hidden: 2 });
		expect(ids(undefined)).toEqual(ids("Live"));
		// The projection leaves the shared records and their order alone.
		expect(all.map(entry => entry.id)).toEqual(["Old", "Live", "Viewed", "Restored", "Killed", "Recent", "Live2"]);
		// A listed agent's unlisted ancestors join it, so the tree shows true lineage instead of a guessed parent.
		const lineage = [
			agent("Root", "idle", 1),
			{ ...agent("Mid", "idle", 2), parentId: "Root" },
			{ ...agent("Leaf", "running"), parentId: "Mid" },
			...["A", "B", "C"].map((id, i) => agent(id, "idle", 10 + i)),
		];
		const lineageShown = sidebarAgents(lineage, undefined);
		expect(lineageShown.shown.map(entry => entry.id)).toEqual(["Leaf", "C", "B", "A", "Mid", "Root"]);
		expect(lineageShown.hidden).toBe(0);
	});

	test("draws agents as a tree of state and current work, never a stale assignment, each row opening its agent", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		const registry = new AgentRegistry();
		const spawn = (id: string, parentId = MAIN_AGENT_ID) =>
			registry.register({ id, displayName: "task", kind: "sub", parentId, session: null });
		spawn("Lead");
		registry.setActivity("Lead", "Reading the sidebar view and painter for tree rails");
		spawn("Scan", "Lead");
		registry.setActivity("Scan", "running bash");
		// Finished live: leaving `running` drops its gist.
		spawn("Done");
		registry.setActivity("Done", "Writing the summary");
		registry.setStatus("Done", "idle");
		spawn("Broken");
		registry.setStatus("Broken", "idle");
		// Restored from disk with a huge assignment, which is its task, not its activity.
		const assignment = `Complete assignment thoroughly: Evaluate the sidebar. ${"Keep this requirement. ".repeat(80)}`;
		registry.register({
			id: "Restored",
			displayName: "Restored",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: "/tmp/Restored.jsonl",
			status: "parked",
			history: { task: assignment },
		});
		// Revived from disk: running again, it has no current work until it reports some.
		registry.register({
			id: "Revived",
			displayName: "Revived",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: "/tmp/Revived.jsonl",
			status: "parked",
			history: { task: assignment },
		});
		registry.setStatus("Revived", "running");
		const opened: string[] = [];
		const model = new SidebarModel();
		model.collapsed.set(new Set(["jobs", "ports", "session"]));
		model.source.set({
			...source(),
			agents: () => registry.list(),
			agentFailed: id => id === "Broken",
			focusAgent: id => opened.push(id),
		});
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={new SubagentHudModel()}
						rows={() => 40}
						focused={() => false}
						lane
						onEscape={() => {}}
					/>
				),
			}),
			{ columns: 36, rows: 40, theme: loadThemeSync("dark") },
		);
		try {
			const screen = term.screen();
			const top = screen.findIndex(row => row.includes("Main · Working"));
			const inset = screen[top]!.indexOf("Main");
			// Lineage from the registry's parent links; wrapped work keeps its branch rails.
			expect(screen.slice(top, top + 11).map(row => row.slice(inset).trimEnd())).toEqual([
				"Main · Working",
				"├─ ⟳ Lead · 0ms",
				"│  ├─ Reading the sidebar view",
				"│  │  and painter for tree rails",
				"│  └─ ⟳ Scan · 0ms",
				"│     └─ running bash",
				"├─ ⟳ Revived · 0ms",
				"├─ ● Done · idle",
				"├─ ✘ Broken · failed",
				"└─ ○ Restored",
				`${actionKey("app.agents.hub")} hub`,
			]);
			expect(screen.join("\n")).not.toContain("Keep this requirement");
			expect(term.rows().every(row => visibleWidth(row) <= 36)).toBe(true);
			// Every row of a branch, its work and that work's wrapped rows included, opens its own agent.
			for (let row = top; row < top + 10; row++) {
				term.mouse({ row, col: inset + 6, button: "left", action: "press", mods: [] });
				term.mouse({ row, col: inset + 6, button: "left", action: "release", mods: [] });
			}
			expect(opened).toEqual([
				MAIN_AGENT_ID,
				"Lead",
				"Lead",
				"Lead",
				"Scan",
				"Scan",
				"Revived",
				"Done",
				"Broken",
				"Restored",
			]);
		} finally {
			term.dispose();
			now.mockRestore();
		}
	});

	test("preserves content space when an unbound footer cannot fit a tiny viewport", () => {
		const original = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "app.sidebar.toggle": [], "tui.select.cancel": [] }));
		const model = new SidebarModel();
		model.source.set(source());
		const rows = signal(24);
		const focused = signal(false);
		let closed = 0;
		const term = createTestTerminal(
			() => ({
				main: (
					<Sidebar
						model={model}
						todo={new TodoHudModel()}
						subagents={new SubagentHudModel()}
						rows={rows}
						focused={focused}
						onEscape={() => closed++}
					/>
				),
			}),
			{ columns: 36, rows: rows(), theme: loadThemeSync("dark") },
		);
		try {
			expect(term.screen().slice(model.geometry.rows).join("\n")).toContain("/sidebar off");
			focused.set(true);
			term.focus(term.surface.main()[0]!);
			term.press("escape");
			expect(closed).toBe(0);
			for (const height of [4, 2, 1, 0]) {
				rows.set(height);
				term.resize(2, Math.max(1, height));
				expect(model.geometry.rows).toBeGreaterThanOrEqual(Math.ceil(height / 2));
				expect(model.geometry.rows).toBeLessThanOrEqual(height);
				expect(model.geometry.maxOffset).toBeGreaterThanOrEqual(0);
				expect(term.rows().every(row => visibleWidth(row) <= 2)).toBe(true);
				if (height === 2) {
					term.mouse({ row: 1, col: 1, button: "left", action: "press", mods: [] });
					term.mouse({ row: 1, col: 1, button: "left", action: "release", mods: [] });
					expect(closed).toBe(1);
				}
			}
		} finally {
			term.dispose();
			setKeybindings(original);
		}
	});

	test("does not poll or rescan display updates and discards stale project, session, hidden, or collapsed replies", async () => {
		vi.useFakeTimers();
		const model = new SidebarModel();
		const value = signal(facts());
		model.source.set(source(value));
		const requests: { cwd: string; resolve: (result: ProjectPortsResult) => void }[] = [];
		const loadServices = vi.fn(async () => []);
		const stop = followSidebar(
			model,
			cwd => {
				const { promise, resolve } = Promise.withResolvers<ProjectPortsResult>();
				requests.push({ cwd, resolve });
				return promise;
			},
			async () => () => {},
			loadServices,
		);
		const result: ProjectPortsResult = {
			status: "partial",
			listeners: [],
			observedAt: 1,
			limitations: ["Restricted inspection"],
		};
		try {
			expect(requests).toHaveLength(0);
			model.visible.set(true);
			expect(requests.map(request => request.cwd)).toEqual(["/project"]);
			model.revision.set(model.revision.peek() + 1);
			value.set(facts("/project", "one", "Generated title"));
			expect(requests).toHaveLength(1);
			model.toggle("session");
			value.set(facts("/other"));
			expect(requests.map(request => request.cwd)).toEqual(["/project", "/other"]);
			requests[0]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBeUndefined();
			requests[1]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBe(result);
			const before = model.revision.peek();
			vi.advanceTimersByTime(60_000);
			expect(model.revision.peek()).toBeGreaterThan(before);
			expect(requests).toHaveLength(2);
			model.visible.set(false);
			expect(loadServices).toHaveBeenCalledTimes(2);
			expect(model.ports()).toBe(result);
			expect(model.portsPending()).toBe(false);
			model.visible.set(true);
			expect(requests).toHaveLength(3);
			value.set(facts("/other", "two"));
			expect(model.ports()).toBeUndefined();
			expect(requests).toHaveLength(4);
			model.visible.set(false);
			requests[2]!.resolve(result);
			requests[3]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBeUndefined();
			expect(model.portsPending()).toBe(false);
			model.collapsed.set(new Set(["ports"]));
			model.visible.set(true);
			expect(requests).toHaveLength(4);
			model.toggle("ports");
			expect(requests).toHaveLength(5);
			model.toggle("ports");
			requests[4]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBeUndefined();
			expect(model.portsPending()).toBe(false);
		} finally {
			stop();
			vi.useRealTimers();
		}
	});

	test("refreshes on service changes, coalesces changes during a scan, and recovers after a failed scan", async () => {
		const model = new SidebarModel();
		model.source.set(source());
		const requests: {
			resolve: (result: ProjectPortsResult) => void;
			reject: (error: Error) => void;
		}[] = [];
		const watchers: { changed: () => void; stopped: boolean }[] = [];
		const stop = followSidebar(
			model,
			() => {
				const { promise, resolve, reject } = Promise.withResolvers<ProjectPortsResult>();
				requests.push({ resolve, reject });
				return promise;
			},
			async (_cwd, changed) => {
				const watcher = { changed, stopped: false };
				watchers.push(watcher);
				return () => {
					watcher.stopped = true;
				};
			},
			async () => [],
		);
		const result: ProjectPortsResult = { status: "ok", listeners: [], observedAt: 1, limitations: [] };
		try {
			model.visible.set(true);
			await Promise.resolve();
			watchers[0]!.changed();
			watchers[0]!.changed();
			expect(requests).toHaveLength(1);
			requests[0]!.resolve(result);
			await Promise.resolve();
			expect(requests).toHaveLength(2);
			expect(model.portsPending()).toBe(true);
			requests[1]!.reject(new Error("Cannot inspect processes"));
			await Promise.resolve();
			expect(model.ports()).toEqual({ status: "unavailable", reason: "Cannot inspect processes" });
			expect(model.portsPending()).toBe(false);
			watchers[0]!.changed();
			expect(requests).toHaveLength(3);
			requests[2]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBe(result);
			model.toggle("ports");
			expect(watchers[0]!.stopped).toBe(true);
			watchers[0]!.changed();
			expect(requests).toHaveLength(3);
			model.toggle("ports");
			expect(requests).toHaveLength(4);
			// A late subscription must be removed even when its section has already closed.
			model.visible.set(false);
			await Promise.resolve();
			expect(watchers[1]!.stopped).toBe(true);
			requests[3]!.reject(new Error("Late failure"));
			await Promise.resolve();
			expect(model.ports()).toBe(result);
			expect(model.portsPending()).toBe(false);
		} finally {
			stop();
		}
	});
});
