/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { SubagentHudModel, TodoHudModel } from "../../../src/ui/dock";
import { SidebarModel, type SidebarSource } from "../../../src/ui/sidebar/model";
import { Sidebar } from "../../../src/ui/sidebar/view";
import { followSidebar } from "../../../src/ui/sidebar/controller";
import type { StatusFacts } from "../../../src/ui/status/facts";
import type { ProjectPortsResult } from "../../../src/exec/project-ports";

function facts(cwd = "/project", sessionId = "one"): StatusFacts {
	return {
		cwd,
		sessionId,
		now: 0,
		subagents: 0,
		jobs: 0,
		activeMs: 0,
		hooks: [],
		usingSubscription: false,
		autoCompact: false,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 1.25 },
		context: { tokens: 80, window: 100, percent: 80 },
		model: { id: "test-model", thinking: false },
	};
}

function source(value = signal(facts())): SidebarSource {
	return {
		facts: value,
		preset: () => "custom",
		agents: () => [],
		jobs: () => ({ running: [], recent: [] }),
		activity: () => "Working",
		openJobs() {},
		openAgents() {},
		focusAgent() {},
		openSession() {},
		toggleSidebar() {},
	};
}

describe("session sidebar", () => {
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
			expect(text).toContain("A task");
			expect(text.match(/Subagents/g)).toHaveLength(1);
			expect(text).toContain("0 active / 0 total");
			expect(text).toContain("Main: Working");
			expect(term.rows().every(row => visibleWidth(row) <= 36)).toBe(true);
			expect(todo.compact()).toBe(true);
			expect(todo.hidden()).toBe(false);
		} finally {
			term.dispose();
		}
	});

	test("distinguishes an IPv6 listener address from its port", () => {
		const model = new SidebarModel();
		model.source.set(source());
		model.collapsed.set(new Set(["session", "jobs"]));
		model.ports.set({
			status: "ok",
			observedAt: 1,
			limitations: [],
			listeners: [
				{
					pid: 42,
					startedAt: 1,
					command: "server",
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
						onEscape={() => {}}
					/>
				),
			}),
			{ columns: 80, rows: 14, theme: loadThemeSync("dark") },
		);
		try {
			expect(term.screen().join("\n")).toContain("[::1]:3000");
		} finally {
			term.dispose();
		}
	});

	test("scrolls independently and opens the existing job detail action after clipping", () => {
		const model = new SidebarModel();
		const opened: string[] = [];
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
					label: `COMMAND${i}`,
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
						rows={() => 12}
						onEscape={() => {}}
					/>
				),
			}),
			{
				columns: 36,
				rows: 12,
				theme: loadThemeSync("dark"),
			},
		);
		try {
			const before = term.screen().join("\n");
			term.mouse({ row: 5, col: 5, button: "wheel-down", action: "press", mods: [] });
			expect(model.offset()).toBeGreaterThan(0);
			expect(term.screen().join("\n")).not.toBe(before);
			const row = term.screen().findIndex(text => /COMMAND\d+/.test(text));
			expect(row).toBeGreaterThanOrEqual(0);
			const id = `job${term.screen()[row]!.match(/COMMAND(\d+)/)![1]}`;
			term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
			term.mouse({ row, col: 4, button: "left", action: "release", mods: [] });
			expect(opened).toEqual([id]);
		} finally {
			term.dispose();
		}
	});

	test("does not rescan token updates and discards replies after project, session, or visibility changes", async () => {
		const model = new SidebarModel();
		const value = signal(facts());
		model.source.set(source(value));
		const requests: { cwd: string; resolve: (result: ProjectPortsResult) => void }[] = [];
		const stop = followSidebar(model, cwd => {
			const { promise, resolve } = Promise.withResolvers<ProjectPortsResult>();
			requests.push({ cwd, resolve });
			return promise;
		});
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
			value.set({ ...value.peek(), context: { ...value.peek().context, tokens: 99 } });
			expect(requests).toHaveLength(1);
			value.set(facts("/other"));
			expect(requests.map(request => request.cwd)).toEqual(["/project", "/other"]);
			requests[0]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBeUndefined();
			requests[1]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBe(result);
			value.set(facts("/other", "two"));
			expect(model.ports()).toBeUndefined();
			expect(requests).toHaveLength(3);
			model.visible.set(false);
			requests[2]!.resolve(result);
			await Promise.resolve();
			expect(model.ports()).toBeUndefined();
			expect(model.portsPending()).toBe(false);
			model.collapsed.set(new Set(["ports"]));
			model.visible.set(true);
			expect(requests).toHaveLength(3);
		} finally {
			stop();
		}
	});
});
