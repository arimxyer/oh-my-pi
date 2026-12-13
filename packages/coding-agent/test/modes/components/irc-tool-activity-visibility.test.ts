import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ToolCall, UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import {
	attachTerminal,
	contextDisplay,
	createInteractiveModeContext,
	renderTranscript,
} from "../../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { type NativeNode, nativeShell } from "../../helpers/native-shell";
import { assistantMessage } from "../../helpers/ucodingagen12";
import { createAssistantMessage } from "../../helpers/agent-session-setup";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
});
afterEach(() => resetSettingsForTest());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const messages: CustomMessage[] = (
	[
		["incoming", "incoming coordination", { from: "Scout", message: "incoming coordination" }],
		["autoreply", "automatic coordination", { to: "Scout", body: "automatic coordination" }],
		["relay", "relayed coordination", { from: "Scout", to: "Builder", body: "relayed coordination" }],
		[
			"workpool",
			"pooled coordination",
			{ pool: "Review", to: "Builder", mode: "dispatch", body: "pooled coordination" },
		],
	] as const
).map(([kind, content, details], i) => ({
	role: "custom",
	customType: `irc:${kind}`,
	content,
	details,
	display: true,
	timestamp: i + 1,
}));

const bodies = messages.map(message => message.content as string);

function expectCoordination(text: string, visible: boolean): void {
	for (const body of bodies) {
		if (visible) expect(text).toContain(body);
		else expect(text).not.toContain(body);
	}
}

/** A fixture context whose transcript renders messages through the real helpers. */
function context() {
	const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
	return { ctx, helpers, toolActivity: contextDisplay(ctx).toolActivity };
}

/** One step of work streamed live: an assistant message calling `read`, then the call's run. */
async function toolStep(controller: EventController, id: string, timestamp: number): Promise<void> {
	const call: ToolCall = { type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } };
	const message = assistantMessage([call], { stopReason: "toolUse", timestamp });
	await controller.handleEvent({ type: "message_start", message: assistantMessage([], { timestamp }) });
	await controller.handleEvent({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
	});
	await controller.handleEvent({ type: "message_end", message });
	await controller.handleEvent({
		type: "tool_execution_start",
		toolCallId: id,
		toolName: "read",
		args: call.arguments,
	});
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: id,
		toolName: "read",
		result: { content: [{ type: "text", text: "contents" }] },
		isError: false,
	});
}

/**
 * The runs Tern's work fold (Fold work on) draws over `main`, by its `elements/work` rule (Tern 0.9.41): a
 * step is a `tool` node with the blocks after it that add nothing (a note or notice, a hidden node, an empty
 * reply), and two or more consecutive steps go under one `Worked for` head. Any other block ends the run.
 */
function workRuns(main: readonly NativeNode[]): NativeNode[][] {
	const runs: NativeNode[][] = [];
	let run: NativeNode[] = [];
	let steps = 0;
	const close = () => {
		if (steps >= 2) runs.push(run);
		run = [];
		steps = 0;
	};
	for (const node of main) {
		const addsNothing =
			node.p.hidden === true ||
			node.p.chatPart === "note" ||
			node.p.chatPart === "notice" ||
			String(node.p.role).startsWith("omp.notice.") ||
			(node.p.role === "omp.assistant" && node.c.length === 0);
		if (node.k === "tool") steps++;
		else if (steps === 0 || !addsNothing) {
			close();
			continue;
		}
		run.push(node);
	}
	close();
	return runs;
}

describe("IRC tool activity visibility", () => {
	it("hides live cards, including arrivals while hidden, without hiding conversation", async () => {
		const { ctx, toolActivity } = context();
		const controller = new EventController(ctx);
		const render = () => renderTranscript(ctx).join("\n");
		ctx.present(() => jsx("text", { text: "Conversation remains visible" }));
		try {
			await controller.handleEvent({ type: "irc_message", message: messages[0]! });
			expect(render()).toContain(bodies[0]!);
			toolActivity.set("hidden");
			for (const message of messages.slice(1)) await controller.handleEvent({ type: "irc_message", message });
			expectCoordination(render(), false);
			expect(render()).toContain("Conversation remains visible");
			toolActivity.set("detailed");
			expectCoordination(render(), true);
		} finally {
			controller.dispose();
		}
	});

	it("replays stored IRC cards hidden and reveals them on toggle", () => {
		const { ctx, helpers, toolActivity } = context();
		const render = () => renderTranscript(ctx).join("\n");
		toolActivity.set("hidden");
		for (const message of messages) helpers.addMessageToChat(message);
		expectCoordination(render(), false);
		toolActivity.set("detailed");
		ctx.toolOutputExpanded = true;
		expectCoordination(render(), true);
	});

	it("shows a parent steer as an IRC card in the live transcript even when tool activity is hidden", () => {
		const { ctx, helpers, toolActivity } = context();
		const body = "Please check the build";
		const steer: UserMessage = {
			role: "user",
			content: '[Wait interrupted by message]\n<irc from="parent" agent="Main">\nPlease check the build\n</irc>',
			parentIrc: { from: "Main", body, displayIntent: "Checking the build: private implementation detail" },
			attribution: "agent",
			steering: true,
			timestamp: Date.now(),
		};
		toolActivity.set("hidden");
		const [block] = helpers.addMessageToChat(steer);
		if (!block) throw new Error("the steer drew no block");
		const tree = JSON.stringify(describeTree(block.node, corpusEnvironment("dark"), 120));
		expect(tree).toContain('"role":"omp.irc.incoming"');
		expect(tree).toContain("Main");
		expect(tree).toContain("Checking the build");
		expect(tree).not.toContain("private implementation detail");
		expect(tree).toContain(body);
		expect(renderTranscript(ctx).join("\n")).toContain(body);
	});

	it("keeps work on both sides of each IRC shape in one Tern work run, the IRC cards folded inside it", async () => {
		const { ctx } = context();
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);
		try {
			await toolStep(controller, "read-a", 1);
			await controller.handleEvent({ type: "irc_message", message: messages[0]! });
			await toolStep(controller, "read-b", 3);
			const steer: UserMessage = {
				role: "user",
				content: '<irc from="parent" agent="Main">\nkeep going\n</irc>',
				parentIrc: { from: "Main", body: "keep going" },
				attribution: "agent",
				steering: true,
				timestamp: 4,
			};
			await controller.handleEvent({ type: "message_start", message: steer });
			await controller.handleEvent({ type: "message_end", message: steer });
			await toolStep(controller, "read-c", 5);

			const main = ui.surface().main;
			// Wrapped coordination stands as the activity column, a parent steer as the card itself.
			const coordination = main.find(node => node.p.role === "omp.activity");
			const parentSteer = main.find(node => node.p.role === "omp.irc.incoming");
			if (!coordination || !parentSteer) throw new Error("an IRC block is missing from main");
			expect([coordination.p.chatPart, parentSteer.p.chatPart]).toEqual(["note", "note"]);
			// One run from the first tool on: all three tools under one head, both IRC blocks inside it.
			const runs = workRuns(main);
			expect(runs).toEqual([main.slice(main.findIndex(node => node.k === "tool"))]);
			expect(runs[0]!.filter(node => node.k === "tool")).toHaveLength(3);
			expect(runs[0]).toContain(coordination);
			expect(runs[0]).toContain(parentSteer);
			// Opening the run shows the cards: neither is hidden, and each holds its message.
			for (const block of [coordination, parentSteer]) expect(block.p.hidden).toBeUndefined();
			expect(JSON.stringify(ui.tree(coordination.id))).toContain(bodies[0]!);
			expect(JSON.stringify(ui.tree(parentSteer.id))).toContain("keep going");
		} finally {
			controller.dispose();
		}
	});

	it("expires only burst-bounded bodies while retaining every row in the auto-follow group", async () => {
		vi.useFakeTimers();
		const { ctx, toolActivity } = context();
		toolActivity.set("grouped");
		contextDisplay(ctx).followActiveActivity.set(true);
		contextDisplay(ctx).ircPreview.set(true);
		const controller = new EventController(ctx);
		// A live tool holds following records above terminal scrollback.
		const running = ctx.presentToolCall({ id: "running", name: "bash", args: {}, tool: undefined, cwd: "/" });
		ctx.noteActivity(running.block);
		const incoming = Array.from({ length: 8 }, (_, index): CustomMessage => ({
			...messages[index % messages.length]!,
			timestamp: 100,
			content: `RETAINED_BODY_${index}`,
			details: {
				...(messages[index % messages.length]!.details as Record<string, unknown>),
				id: `message-${index}`,
				from: `Scout${index}`,
				to: index % messages.length === 1 || index % messages.length === 3 ? `Scout${index}` : "Reviewer",
				message: `RETAINED_BODY_${index}`,
				body: `RETAINED_BODY_${index}`,
			},
		}));
		const render = () => renderTranscript(ctx).join("\n");
		try {
			for (const message of incoming) {
				await controller.handleEvent({ type: "irc_message", message });
				await controller.handleEvent({ type: "message_start", message: { ...message, timestamp: 101 } });
			}
			expect(render()).toContain("receive ×4");
			expect(render()).toContain("send ×4");
			for (let index = 0; index < 8; index++) expect(render().split(`Scout${index}`).length - 1).toBe(1);
			for (let index = 0; index < 8; index++) {
				expect(render().split(`RETAINED_BODY_${index}`).length - 1).toBe(index < 4 ? 0 : 1);
			}
			vi.advanceTimersByTime(10_000);
			expect(render()).not.toContain("RETAINED_BODY_");
			expect(render()).toContain("receive ×4");
			expect(render()).toContain("send ×4");
			for (let index = 0; index < 8; index++) expect(render().split(`Scout${index}`).length - 1).toBe(1);

			const term = attachTerminal(ctx, { columns: 120, rows: 60, fullscreen: true });
			try {
				const row = term.screen().findIndex(line => line.includes("receive ×4"));
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
				// Following opened the live list; fold it, then explicitly open its full history.
				term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
				const opened = term.screen().join("\n");
				expect(opened.split("receive").length - 1).toBe(5);
				expect(opened.split("send").length - 1).toBe(5);
				for (let index = 0; index < 8; index++) {
					expect(opened.split(`RETAINED_BODY_${index}`).length - 1).toBe(1);
				}
				for (let index = 1; index < 8; index++)
					expect(opened.indexOf(`RETAINED_BODY_${index}`)).toBeGreaterThan(
						opened.indexOf(`RETAINED_BODY_${index - 1}`),
					);
				expect(ctx.toggleNewestToolCard()).toBe(true);
				expect(render()).not.toContain("RETAINED_BODY_");
				expect(ctx.toggleNewestToolCard()).toBe(true);
				expect(render()).toContain("RETAINED_BODY_0");
			} finally {
				term.dispose();
			}

			for (const mode of ["detailed", "concise"] as const) {
				toolActivity.set(mode);
				expect(render()).not.toContain("RETAINED_BODY_");
				ctx.toolOutputExpanded = true;
				for (let index = 0; index < 8; index++) expect(render()).toContain(`RETAINED_BODY_${index}`);
				ctx.toolOutputExpanded = false;
			}
			toolActivity.set("hidden");
			ctx.toolOutputExpanded = true;
			expect(render()).not.toContain("RETAINED_BODY_");
		} finally {
			running.seal();
			controller.dispose();
		}
	});

	const jobNotices: readonly [string, CustomMessage][] = [
		[
			"async-notify",
			{
				role: "custom",
				customType: "async-notify",
				content: "job1 matched ERR",
				display: true,
				timestamp: 2,
				details: {
					reports: [{ id: "job1", type: "job", pattern: "ERR", lines: ["ERR boom"], omitted: 0, running: true }],
				},
			},
		],
		[
			"async-result",
			{
				role: "custom",
				customType: "async-result",
				content: "job1 done",
				display: true,
				timestamp: 2,
				details: {
					jobs: [
						{
							jobId: "job1",
							type: "bash",
							label: "sleep 1",
							status: "completed",
							durationMs: 10,
							resultText: "ok",
						},
					],
				},
			},
		],
	];
	for (const [kind, notice] of jobNotices) {
		it(`keeps work on both sides of a background-job notice (${kind}) in one Tern work run`, async () => {
			const { ctx } = context();
			const controller = new EventController(ctx);
			await using ui = await nativeShell(ctx.shell);
			try {
				await toolStep(controller, "read-a", 1);
				await controller.handleEvent({ type: "message_start", message: notice });
				await controller.handleEvent({ type: "message_end", message: notice });
				await toolStep(controller, "read-b", 3);

				const main = ui.surface().main;
				const block = main.find(node => node.p.role === "omp.activity");
				if (!block) throw new Error(`the ${kind} notice is missing from main`);
				expect(block.p.chatPart).toBe("note");
				const runs = workRuns(main);
				expect(runs).toEqual([main.slice(main.findIndex(node => node.k === "tool"))]);
				expect(runs[0]!.filter(node => node.k === "tool")).toHaveLength(2);
				expect(runs[0]).toContain(block);
			} finally {
				controller.dispose();
			}
		});
	}
	it.each(["automatic", "card-open", "card-folded", "group-folded"] as const)(
		"preserves the %s choice through preview expiry and the assistant reply",
		async choice => {
			vi.useFakeTimers();
			const { ctx, toolActivity } = context();
			toolActivity.set("grouped");
			contextDisplay(ctx).followActiveActivity.set(true);
			contextDisplay(ctx).ircPreview.set(true);
			const controller = new EventController(ctx);
			const running = ctx.presentToolCall({ id: "running", name: "bash", args: {}, tool: undefined, cwd: "/" });
			ctx.noteActivity(running.block);
			const message: CustomMessage = {
				...messages[0]!,
				details: { id: "manual-message", from: "ManualScout", message: "FIRST\nsecond\nthird\nLAST" },
			};
			const term = attachTerminal(ctx, { columns: 120, rows: 40, fullscreen: true });
			const screen = () => {
				term.render();
				return term.screen().join("\n");
			};
			const click = (label: string) => {
				screen();
				const row = term.screen().findIndex(line => line.includes(label));
				expect(row).toBeGreaterThanOrEqual(0);
				term.mouse({ row, col: 5, button: "left", action: "press", mods: [] });
			};
			try {
				await controller.handleEvent({ type: "irc_message", message });
				expect(screen()).toContain("FIRST");
				expect(screen()).not.toContain("LAST");
				if (choice.startsWith("card-")) {
					click("ManualScout");
					expect(screen()).toContain("LAST");
					if (choice === "card-folded") click("ManualScout");
				}
				if (choice === "group-folded") click("1 tool call");
				vi.advanceTimersByTime(10_000);
				expect(screen().includes("ManualScout")).toBe(choice !== "group-folded");
				expect(screen().includes("FIRST")).toBe(choice === "card-open");
				expect(screen().includes("LAST")).toBe(choice === "card-open");

				const reply = createAssistantMessage("Work is complete.");
				ctx.presentAssistant(reply);
				expect(screen()).toContain("Work is complete.");
				expect(screen()).not.toContain("ManualScout");
				expect(ctx.toggleNewestToolCard()).toBe(true);
				expect(screen()).toContain("FIRST");
				expect(screen().includes("LAST")).toBe(choice === "card-open");
				ctx.toolOutputExpanded = true;
				expect(screen()).toContain("LAST");
			} finally {
				term.dispose();
				running.seal();
				controller.dispose();
			}
		},
	);

	it("rebuilds retained messages once and does not replay their previews into new live activity", async () => {
		vi.useFakeTimers();
		const { ctx, helpers, toolActivity } = context();
		toolActivity.set("grouped");
		contextDisplay(ctx).followActiveActivity.set(true);
		contextDisplay(ctx).ircPreview.set(true);
		const controller = new EventController(ctx);
		const message: CustomMessage = {
			...messages[0]!,
			customType: "irc:relay",
			details: { id: "stable-id", from: "Scout", to: "Reviewer", body: "REBUILT_BODY" },
		};
		try {
			await controller.handleEvent({ type: "irc_message", message });
			vi.advanceTimersByTime(10_000);
			controller.resetTranscriptAnchors();
			ctx.shell.transcript.stage();
			helpers.renderSessionContext({ messages: [{ ...message, timestamp: 200 }] } as SessionContext);
			ctx.shell.transcript.commit();
			for (const type of ["irc_message", "message_start"] as const) {
				await controller.handleEvent({ type, message });
			}
			const next: CustomMessage = {
				...message,
				details: { id: "next-id", from: "Builder", to: "Reviewer", body: "NEW_LIVE_BODY" },
			};
			await controller.handleEvent({ type: "irc_message", message: next });
			let text = renderTranscript(ctx).join("\n");
			expect(text).toContain("receive ×2");
			expect(text).toContain("NEW_LIVE_BODY");
			expect(text).not.toContain("REBUILT_BODY");
			expect(text.split("Scout").length - 1).toBe(1);
			expect(text.split("Builder").length - 1).toBe(1);
			ctx.noteActivity();
			expect(ctx.toggleNewestToolCard()).toBe(true);
			text = renderTranscript(ctx).join("\n");
			expect(text).toContain("receive ×2");
			expect(text.split("REBUILT_BODY").length - 1).toBe(1);
			expect(text.split("NEW_LIVE_BODY").length - 1).toBe(1);
			vi.advanceTimersByTime(10_000);
			expect(renderTranscript(ctx).join("\n")).toContain("NEW_LIVE_BODY");
		} finally {
			controller.dispose();
		}
	});

	it("keeps send and receive previews together without losing receipts, control identity or manual folds", async () => {
		const { ctx, toolActivity } = context();
		toolActivity.set("grouped");
		contextDisplay(ctx).followActiveActivity.set(true);
		const controller = new EventController(ctx);
		const outgoing = ctx.presentToolCall({ id: "sent", name: "write", args: {}, tool: undefined, cwd: "/" });
		ctx.noteActivity(outgoing.block);
		const body = "MATCH_FIRST\nsecond\nthird\nMATCH_LAST";
		const screen = () => renderTranscript(ctx).join("\n");
		try {
			outgoing.updateArgs({ path: "agent://Reviewer", content: body, i: "Sharing findings" }, "sent");
			outgoing.setExecutionStarted("sent");
			outgoing.updateResult(
				{
					content: [],
					details: {
						message: {
							to: "all",
							receipts: [
								{ to: "Reviewer", outcome: "delivered" },
								{ to: "Later", outcome: "queued" },
								{ to: "Gone", outcome: "failed", error: "NOT_RUNNING" },
							],
						},
					},
				},
				false,
				"sent",
			);
			await controller.handleEvent({
				type: "irc_message",
				message: {
					...messages[0]!,
					details: { id: "paired-receive", from: "Reviewer", message: body },
				},
			});
			expect(screen()).toContain("send");
			expect(screen()).toContain("receive");
			expect(screen()).not.toContain("MATCH_FIRST");
			contextDisplay(ctx).ircPreview.set(true);
			expect(screen().split("MATCH_FIRST").length - 1).toBe(2);
			expect(screen()).not.toContain("MATCH_LAST");
			for (const status of ["delivered", "queued", "failed", "NOT_RUNNING"]) expect(screen()).toContain(status);
			expect(screen()).toContain("1 tool call");
			expect(screen()).not.toContain("2 tool calls");
			outgoing.call!.toggle(false);
			expect(screen().split("MATCH_LAST").length - 1).toBe(1);
			contextDisplay(ctx).ircPreview.set(false);
			expect(screen().split("MATCH_LAST").length - 1).toBe(1);
			expect(screen().split("MATCH_FIRST").length - 1).toBe(1);
			outgoing.call!.toggle(true);
			expect(screen()).not.toContain("MATCH_LAST");
			expect(screen()).not.toContain("MATCH_FIRST");
			contextDisplay(ctx).ircPreview.set(true);
			expect(screen().split("MATCH_FIRST").length - 1).toBe(2);
			ctx.toolOutputExpanded = true;
			expect(screen().split("MATCH_LAST").length - 1).toBe(2);
			ctx.toolOutputExpanded = false;
			expect(screen()).not.toContain("MATCH_LAST");
			for (const path of ["agent://Reviewer/model", "agent://123/Reviewer/effort"]) {
				const control = ctx.presentToolCall({
					id: path,
					name: "write",
					args: { path, content: "CONTROL_VALUE" },
					tool: undefined,
					cwd: "/",
				});
				ctx.noteActivity(control.block);
				control.setExecutionStarted(path);
				control.updateResult({ content: [{ type: "text", text: "CONTROL_RESULT" }] }, false, path);
				control.seal();
			}
			expect(screen()).toContain("agent control");
			expect(screen()).not.toContain("CONTROL_VALUE");
			expect(screen()).toContain("send");
			await using native = await nativeShell(ctx.shell);
			const nodes = (node: NativeNode): NativeNode[] => [node, ...native.children(node).flatMap(nodes)];
			const sent = native
				.surface()
				.main.flatMap(nodes)
				.find(node => node.k === "tool" && node.p.name === "write")!;
			expect(sent.p).toMatchObject({ name: "write", frame: "card", collapsed: true, preview: { lines: 3 } });
			expect(JSON.stringify(native.tree(sent.id))).toContain("MATCH_LAST");
			native.send({ ev: "toggle", sf: native.sf, id: sent.id, collapsed: false });
			expect(native.get(sent.id).p.collapsed).toBe(false);
			native.send({ ev: "toggle", sf: native.sf, id: sent.id, collapsed: true });
			expect(native.get(sent.id).p).toMatchObject({ collapsed: true, preview: { lines: 3 } });
			contextDisplay(ctx).ircPreview.set(false);
			expect(native.get(sent.id).p).toMatchObject({ collapsed: true, preview: "none" });
			const received = native
				.surface()
				.main.flatMap(nodes)
				.find(node => node.p.role === "omp.irc.incoming")!;
			expect(JSON.stringify(native.tree(received.id))).not.toContain("MATCH_FIRST");
			native.send({ ev: "toggle", sf: native.sf, id: received.id, collapsed: false });
			expect(JSON.stringify(native.tree(received.id))).toContain("MATCH_LAST");
			native.send({ ev: "toggle", sf: native.sf, id: sent.id, collapsed: false });
			expect(native.get(sent.id).p.collapsed).toBe(false);
			expect(screen().split("MATCH_LAST").length - 1).toBe(2);
		} finally {
			outgoing.seal();
			controller.dispose();
		}
	});

	it("rebuilds one outgoing call with its receipts and bounded preview, without a duplicate message record", () => {
		const { ctx, helpers, toolActivity } = context();
		toolActivity.set("grouped");
		const message = createAssistantMessage("");
		message.content = [
			{
				type: "toolCall",
				id: "replayed-send",
				name: "write",
				arguments: {
					path: "agent://Reviewer",
					content: "REPLAY_FIRST\nsecond\nthird\nREPLAY_LAST",
					i: "Reviewing replayed findings: private implementation detail",
				},
			},
		];
		message.stopReason = "toolUse";
		helpers.renderSessionContext({
			messages: [
				message,
				{
					role: "toolResult",
					toolName: "write",
					toolCallId: "replayed-send",
					content: [],
					isError: false,
					details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "queued" }] } },
					timestamp: 200,
				},
			],
		} as SessionContext);
		expect(ctx.toggleNewestToolCard()).toBe(true);
		let text = renderTranscript(ctx).join("\n");
		expect(text).toContain("1 tool call");
		expect(text).toContain("queued");
		expect(text).not.toContain("delivered");
		expect(text).toContain("Reviewing replayed findings");
		expect(text).not.toContain("private implementation detail");
		expect(text).not.toContain("REPLAY_FIRST");
		contextDisplay(ctx).ircPreview.set(true);
		text = renderTranscript(ctx).join("\n");
		expect(text.split("REPLAY_FIRST").length - 1).toBe(1);
		expect(text).not.toContain("REPLAY_LAST");
		ctx.toolOutputExpanded = true;
		text = renderTranscript(ctx).join("\n");
		expect(text.split("REPLAY_LAST").length - 1).toBe(1);
	});

	it.each(["incoming", "autoreply", "relay", "workpool", "parent"] as const)(
		"keeps replayed %s bodies folded through group opening, preference changes and full expansion",
		async kind => {
			const { ctx, helpers, toolActivity } = context();
			toolActivity.set("grouped");
			const body = "REPLAY_FIRST\nsecond\nthird\nREPLAY_LAST";
			const message =
				kind === "parent"
					? {
							role: "user" as const,
							content: body,
							parentIrc: {
								from: "Main",
								body,
								displayIntent: "Reviewing replayed findings: private implementation detail",
							},
							timestamp: 200,
						}
					: {
							...messages.find(message => message.customType === `irc:${kind}`)!,
							details: {
								from: "ReplayScout",
								to: "Reviewer",
								pool: "Review",
								message: body,
								body,
								displayIntent: "Reviewing replayed findings: private implementation detail",
							},
						};
			helpers.renderSessionContext({ messages: [message] } as SessionContext);
			const block = ctx.shell.transcript.blocks()[0]!;
			const screen = () => renderTranscript(ctx).join("\n");
			expect(screen()).not.toContain("REPLAY_FIRST");
			expect(screen()).toContain("Reviewing replayed findings");
			expect(screen()).not.toContain("private implementation detail");
			expect(ctx.toggleNewestToolCard()).toBe(true);
			expect(screen()).not.toContain("REPLAY_FIRST");
			contextDisplay(ctx).ircPreview.set(true);
			expect(screen()).toContain("REPLAY_FIRST");
			expect(screen()).not.toContain("REPLAY_LAST");
			contextDisplay(ctx).ircPreview.set(false);
			expect(screen()).not.toContain("REPLAY_FIRST");
			ctx.toolOutputExpanded = true;
			expect(screen()).toContain("REPLAY_LAST");
			contextDisplay(ctx).ircPreview.set(true);
			contextDisplay(ctx).ircPreview.set(false);
			expect(screen()).toContain("REPLAY_LAST");
			expect(ctx.shell.transcript.blocks()[0]).toBe(block);
			ctx.toolOutputExpanded = false;
			expect(screen()).not.toContain("REPLAY_FIRST");
			await using native = await nativeShell(ctx.shell);
			const nodes = (node: NativeNode): NativeNode[] => [node, ...native.children(node).flatMap(nodes)];
			const card = native
				.surface()
				.main.flatMap(nodes)
				.find(node => node.p.role === `omp.irc.${kind === "parent" ? "incoming" : kind}`)!;
			expect(card.p.collapsed).toBe(true);
			expect(JSON.stringify(card.p)).toContain("Reviewing replayed findings");
			expect(JSON.stringify(native.tree(card.id))).not.toContain("REPLAY_FIRST");
			contextDisplay(ctx).ircPreview.set(true);
			expect(JSON.stringify(native.tree(card.id))).toContain("REPLAY_LAST");
			contextDisplay(ctx).ircPreview.set(false);
			native.send({ ev: "toggle", sf: native.sf, id: card.id, collapsed: false });
			expect(JSON.stringify(native.tree(card.id))).toContain("REPLAY_LAST");
			const expandedTree = JSON.stringify(native.tree(card.id));
			expect(expandedTree.split("Reviewing replayed findings")).toHaveLength(2);
		},
	);
});
