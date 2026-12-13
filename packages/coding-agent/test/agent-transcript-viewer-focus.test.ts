/**
 * Agent Hub transcript viewer contracts:
 * - It opens as a fullscreen overlay whose keys reach the viewer: the draft editor holds focus when
 *   the agent takes messages, and a read-only advisor's viewer still answers Esc and the hub key.
 * - It parses a subagent's `edit` calls in the mode the subagent's edit tool read them in (the
 *   parent's settings resolved for each reply's model), so cards name their target files, not `…`.
 * - It settles a backgrounded call's card with the job's last frame, which the session recorded when
 *   the job settled after the call's result, and draws the files it changed where the record lands.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { type AgentKind, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	cfgDisplayIrcPreview,
	cfgDisplaySentMessageTimestamps,
	cfgDisplayUsageItems,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fullscreenMenuView, transcriptFocus } from "../src/modes/controllers/selector-views";
import "../src/ui/tools";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { JOB_RESULT_CUSTOM_TYPE } from "../src/session/transcript/tool-execution";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "../src/session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../src/session/compaction/types";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { mountLayer } from "./helpers/layer-terminal";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const AGENT_ID = "Main/agent";
const tempDir = TempDir.createSync("omp-transcript-viewer-");
const teardown: Array<() => void> = [];
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(async () => {
	for (const dispose of teardown.splice(0)) dispose();
	resetSettingsForTest();
	await tempDir.remove();
});

function viewerModel(kind: AgentKind, rows: number, sessionFile?: string) {
	const registry = new AgentRegistry();
	registry.register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind,
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
	});
	const onClose = vi.fn<() => void>();
	const onHubClose = vi.fn<() => void>();
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: AGENT_ID,
		registry,
		lifecycle: () => ({ ensureLive: () => Promise.reject(new Error("not revived in this test")) }),
		terminalRows: () => rows,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose,
		onHubClose,
		settings,
	});
	teardown.push(() => model.dispose());
	return { model, onClose, onHubClose };
}

function mountOverlay(kind: AgentKind) {
	const viewer = viewerModel(kind, 24);
	const term = createTestTerminal(
		() => ({ layer: fullscreenMenuView("agent-transcript", AgentTranscriptViewer({ model: viewer.model })) }),
		{ columns: 80, rows: 24, theme: currentTheme() },
	);
	teardown.push(() => term.dispose());
	term.focus(transcriptFocus(term.surface.layer()[0]!));
	term.render();
	return { ...viewer, term };
}

it("closes a read-only advisor viewer on Esc and hands the hub key back", () => {
	const { term, model, onClose, onHubClose } = mountOverlay("advisor");
	expect(model.sendable).toBe(false);
	term.press("escape");
	expect(onClose).toHaveBeenCalledTimes(1);
	term.press("ctrl+s");
	expect(onHubClose).toHaveBeenCalledTimes(1);
});

it("types into the draft of an agent that takes messages; Esc clears the draft before closing", () => {
	const { term, model, onClose } = mountOverlay("sub");
	expect(model.sendable).toBe(true);
	term.type("hi");
	expect(model.draft.text).toBe("hi");
	term.press("escape");
	expect(model.draft.text).toBe("");
	expect(onClose).not.toHaveBeenCalled();
});

it("keeps replayed sent message times stored while their visibility changes live", async () => {
	const timestamp = new Date(2024, 11, 6, 17, 31).getTime();
	const label = new Date(timestamp).toLocaleString([], {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
	const sessionFile = tempDir.join("timestamp-session.jsonl");
	const saved = `${JSON.stringify({
		type: "message",
		id: "sent",
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: "stored prompt with hidden time", timestamp },
	})}\n`;
	await Bun.write(sessionFile, saved);
	cfgDisplaySentMessageTimestamps.set(settings, false);
	const { model } = viewerModel("sub", 24, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 80, rows: 24 });
	teardown.push(() => viewer.dispose());
	expect(viewer.text()).toContain("stored prompt with hidden time");
	expect(viewer.text()).not.toContain(label);
	cfgDisplaySentMessageTimestamps.set(settings, true);
	await Promise.resolve();
	expect(viewer.text()).toContain(label);
	cfgDisplaySentMessageTimestamps.set(settings, false);
	await Promise.resolve();
	expect(viewer.text()).not.toContain(label);
	expect(viewer.text()).toContain("stored prompt with hidden time");
	expect(await Bun.file(sessionFile).text()).toBe(saved);
});

it.each([true, false])("shares request and completed-turn metrics in the viewer, billed final: %s", async billed => {
	cfgDisplayUsageItems.set(settings, [
		"turn.cost",
		"turn.tokens",
		"turn.time",
		"request.input",
		"request.output",
		"request.duration",
	]);
	const first = createAssistantMessage("");
	first.content = [{ type: "toolCall", id: "usage-call", name: "bash", arguments: { command: "ls" } }];
	first.stopReason = "toolUse";
	first.timestamp = 2_000;
	first.completedAt = 3_000;
	first.usage = {
		...first.usage,
		input: 1_000,
		output: 10,
		totalTokens: 1_010,
		cost: { ...first.usage.cost, total: 0.15 },
	};
	const final = createAssistantMessage(billed ? "The answer." : "");
	final.timestamp = 4_000;
	final.completedAt = 5_000;
	if (billed) {
		final.duration = 1_000;
		final.usage = {
			...final.usage,
			input: 500,
			output: 5,
			totalTokens: 505,
			cost: { ...final.usage.cost, total: 0.25 },
		};
	} else {
		final.stopReason = "error";
		final.errorMessage = "Provider failed";
	}
	const sessionFile = tempDir.join(`unified-usage-${billed}.jsonl`);
	const messages = [
		{ role: "user", content: "go", timestamp: 1_000 },
		first,
		{
			role: "toolResult",
			toolCallId: "usage-call",
			toolName: "bash",
			content: [{ type: "text", text: "a.txt" }],
			isError: false,
			timestamp: 3_000,
		},
		final,
	];
	await Bun.write(
		sessionFile,
		messages
			.map((message, index) =>
				JSON.stringify({
					type: "message",
					id: `usage-${index}`,
					parentId: null,
					timestamp: new Date().toISOString(),
					message,
				}),
			)
			.join("\n") + "\n",
	);
	const { model } = viewerModel("sub", 40, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 180, rows: 40 });
	teardown.push(() => viewer.dispose());
	const rows = viewer.render(180).map(row => Bun.stripANSI(row));
	const costRows = rows.filter(row => row.includes(billed ? "turn $0.40" : "turn $0.15"));
	expect(costRows).toHaveLength(1);
	if (billed) {
		const symbols = currentTheme().symbols;
		expect(costRows[0]).toContain(`${symbols.symbol("icon.input")} 500`);
		expect(costRows[0]).toContain(`${symbols.symbol("icon.output")} 5`);
		expect(costRows[0]).toContain("took");
		expect(costRows[0]).not.toContain("turn 1.5K tok");
	} else {
		expect(costRows[0]).toContain("turn 1K tok");
		expect(costRows[0]).toContain("turn 4.0s");
		expect(costRows[0]).not.toContain("request");
	}
});

it("names each reply's edit target in the mode its model selects", async () => {
	cfgEditModelVariants.set(settings, { "claude-sonnet": "hashline" });
	const editReply = (id: string, provider: string, model: string, input: string) => ({
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: `${id}-call`, name: "edit", arguments: { input } }],
			api: "anthropic-messages",
			provider,
			model,
			stopReason: "toolUse",
			usage: ZERO_USAGE,
			timestamp: Date.now(),
		},
	});
	const sessionFile = tempDir.join("session.jsonl");
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp: new Date().toISOString() },
		editReply("hl", "anthropic", "claude-sonnet-4-5", "[src/hashline-target.ts#A1B2]\nPUT 3\n+hello\n"),
		editReply("sl", "openai", "gpt-5.5", "@@:open src/sloppy-target.ts\n@@:find\nold\n@@:rep\nnew\n"),
		editReply("hunk", "openai", "gpt-5.5", "*** Edit File: src/archived-hunk.ts\n*** ReplaceN\n-old\n+new\n"),
		// Archived calls can still name their target with the retired file-wide modifier.
		editReply("old", "openai", "gpt-5.5", "*** Edit File: src/legacy.ts all\n*** Find\nold\n*** Replace\nnew\n"),
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 40, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 40 });
	teardown.push(() => viewer.dispose());

	const rows = viewer.render(120).map(row => Bun.stripANSI(row));
	const paths = ["src/hashline-target.ts", "src/sloppy-target.ts", "src/archived-hunk.ts", "src/legacy.ts"];
	for (const path of paths) expect(rows.filter(row => row.includes(path))).toHaveLength(1);
	const toolBlocks = model.blocks().filter(block => block.kind === "tool");
	expect(toolBlocks).toHaveLength(paths.length);
});

it("replays compaction methods, token counts, warnings and legacy handoffs alongside idle and shake markers", async () => {
	const timestamp = new Date().toISOString();
	const base = { timestamp, parentId: null };
	const marker = { method: "shake", trigger: "shake", tokensBefore: 90, tokensAfter: 30 };
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp },
		{
			...base,
			type: "compaction",
			id: "c",
			method: "spotlight",
			summary: "Earlier edits",
			firstKeptEntryId: "u",
			tokensBefore: 500,
			tokensAfter: 75,
			warning: "Limited savings",
		},
		{
			...base,
			type: "message",
			id: "remote",
			message: {
				role: "compactionSummary",
				summary: "Remote resume point",
				method: "remote",
				tokensBefore: 900,
				tokensAfter: 120,
				timestamp: 0,
			},
		},
		{
			...base,
			type: "custom_message",
			id: "idle",
			customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
			content: "Stored label",
			display: true,
			details: { method: "remote", trigger: "model-switch", tokensBefore: 900, tokensAfter: 120 },
		},
		{
			...base,
			type: "message",
			id: "m",
			message: {
				role: "compactionSummary",
				summary: "Scanned files",
				method: "smolscan",
				tokensBefore: 300,
				tokensAfter: 20,
				timestamp: 0,
			},
		},
		{
			...base,
			type: "custom_message",
			id: "h",
			customType: "handoff",
			content: "<handoff-context>Pending edits</handoff-context>",
			display: true,
		},
		{
			...base,
			type: "custom_message",
			id: "i",
			customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
			content: "Stored label",
			display: true,
			details: { ...marker, method: "soft", trigger: "idle-timer" },
		},
		{ ...base, type: "custom", id: "s", customType: SHAKE_DELTA_TYPE, data: { marker } },
	];
	const sessionFile = tempDir.join("compaction.jsonl");
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 80, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 80 });
	teardown.push(() => viewer.dispose());

	const collapsed = viewer.text();
	expect(collapsed).toContain("Spotlit · 500→75");
	expect(collapsed.match(/Server compacted/g)).toHaveLength(1);
	expect(collapsed).toContain("Server compacted · on model switch · 900→120");
	expect(collapsed).toContain("Smolscanned · 300→20");
	expect(collapsed).toContain("Handed off");
	expect(collapsed).toContain("Soft compacted · while idle · 90 → 30 tokens");
	expect(collapsed).toContain("Shaken · 90 → 30 tokens");
	expect(collapsed).not.toContain("Limited savings");
	model.toggleExpanded();
	const expanded = viewer.text();
	expect(expanded).toContain("Spotlit from 500 to 75 tokens");
	expect(expanded).toContain("Limited savings");
	expect(expanded).toContain("Pending edits");
});

it("shows a backgrounded call's output and files from the session's record of its job", async () => {
	const at = new Date().toISOString();
	const message = (id: string, body: object) => ({
		type: "message",
		id,
		parentId: null,
		timestamp: at,
		message: body,
	});
	const sessionFile = tempDir.join("job-changes.jsonl");
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp: at },
		message("call", {
			role: "assistant",
			content: [{ type: "toolCall", id: "bash-call", name: "bash", arguments: { command: "./generate" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: ZERO_USAGE,
			timestamp: Date.now(),
		}),
		message("result", {
			role: "toolResult",
			toolCallId: "bash-call",
			toolName: "bash",
			content: [{ type: "text", text: "Backgrounded as job bash-1." }],
			details: { async: { state: "running", jobId: "bash-1", type: "bash" } },
			isError: false,
			timestamp: Date.now(),
		}),
		{
			type: "custom",
			id: "job-result",
			parentId: null,
			timestamp: at,
			customType: JOB_RESULT_CUSTOM_TYPE,
			data: {
				toolCallId: "bash-call",
				toolName: "bash",
				result: {
					content: [{ type: "text", text: "Generated the notes file." }],
					details: {
						async: { state: "completed", jobId: "bash-1", type: "bash" },
						exitCode: 0,
						changes: [
							{
								tool: "write",
								mode: "execute",
								exitCode: 0,
								args: { path: "/repo/generated-notes.txt", content: "hello\n" },
								inner: { resolvedPath: "/repo/generated-notes.txt" },
							},
						],
					},
				},
			},
		},
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 40, sessionFile);
	const blocks = model.blocks();
	expect(blocks.map(block => `${block.kind}:${block.id}`)).toEqual([
		"assistant:call",
		"tool:bash-call",
		"tool:bash-call:change:0",
	]);
	const bash = blocks[1]!;
	if (bash.kind !== "tool") throw new Error("Expected the bash card");
	expect(bash.call.facts.result()?.content).toEqual([{ type: "text", text: "Generated the notes file." }]);
});

it("replays received, parent and sent intents without showing folded message bodies", async () => {
	const sessionFile = tempDir.join("irc-intent-session.jsonl");
	const body = "BODY_ONLY\n\n  preserved indentation";
	const entries = [
		{
			role: "custom",
			customType: "irc:relay",
			content: body,
			details: { from: "Scout", to: "Reviewer", body, displayIntent: "Relaying findings: private detail" },
			display: true,
			timestamp: 1,
		},
		{
			role: "user",
			content: body,
			parentIrc: { from: "Main", body, displayIntent: "Checking findings: private detail" },
			timestamp: 2,
		},
		{
			...createAssistantMessage(""),
			content: [
				{
					type: "toolCall",
					id: "sent-irc",
					name: "write",
					arguments: { path: "agent://Reviewer", content: body, i: "Sending findings: private detail" },
				},
			],
			stopReason: "toolUse",
			timestamp: 3,
		},
		{
			role: "toolResult",
			toolName: "write",
			toolCallId: "sent-irc",
			content: [],
			details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "delivered" }] } },
			timestamp: 4,
		},
	];
	const saved = entries
		.map((message, index) =>
			JSON.stringify({
				type: "message",
				id: `irc-${index}`,
				parentId: null,
				timestamp: new Date(index).toISOString(),
				message,
			}),
		)
		.join("\n");
	await Bun.write(sessionFile, `${saved}\n`);
	const { model } = viewerModel("sub", 40, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 100, rows: 40 });
	teardown.push(() => viewer.dispose());
	const closed = viewer.text();
	for (const subject of ["Relaying findings", "Checking findings", "Sending findings"])
		expect(closed).toContain(subject);
	expect(closed).not.toContain("BODY_ONLY");
	expect(closed).not.toContain("private detail");
	model.toggleExpanded();
	const opened = viewer.text();
	for (const subject of ["Relaying findings", "Checking findings", "Sending findings"])
		expect(opened.split(subject)).toHaveLength(2);
	expect(opened).toContain("BODY_ONLY");
	expect(await Bun.file(sessionFile).text()).toBe(`${saved}\n`);
});

it("updates a mounted viewer send's preview setting without changing its topic or local fold", async () => {
	const sessionFile = tempDir.join("irc-preview-setting-session.jsonl");
	const assistant = createAssistantMessage("");
	assistant.content = [
		{
			type: "toolCall",
			id: "preview-send",
			name: "write",
			arguments: {
				path: "agent://Reviewer",
				content: "PREVIEW_FIRST\nsecond\nthird\nEXPANDED_LAST",
				i: "Sending findings: private detail",
			},
		},
	];
	assistant.stopReason = "toolUse";
	const messages = [
		assistant,
		{
			role: "toolResult",
			toolName: "write",
			toolCallId: "preview-send",
			content: [],
			details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "delivered" }] } },
			timestamp: 4,
		},
	];
	await Bun.write(
		sessionFile,
		messages
			.map((message, index) =>
				JSON.stringify({
					type: "message",
					id: `preview-${index}`,
					parentId: null,
					timestamp: new Date(index).toISOString(),
					message,
				}),
			)
			.join("\n") + "\n",
	);
	const { model } = viewerModel("sub", 24, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 100, rows: 24 });
	teardown.push(() => viewer.dispose());
	const tool = model.blocks().find(block => block.kind === "tool");
	if (!tool || tool.kind !== "tool") throw new Error("The saved send has no tool card");
	expect(viewer.text()).toContain("Sending findings");
	expect(viewer.text()).not.toContain("PREVIEW_FIRST");
	cfgDisplayIrcPreview.set(settings, true);
	await Promise.resolve();
	expect(viewer.text()).toContain("PREVIEW_FIRST");
	expect(viewer.text()).not.toContain("EXPANDED_LAST");
	cfgDisplayIrcPreview.set(settings, false);
	await Promise.resolve();
	expect(viewer.text()).not.toContain("PREVIEW_FIRST");
	expect(viewer.text()).toContain("Sending findings");
	tool.call.toggle(false);
	expect(viewer.text()).toContain("EXPANDED_LAST");
	for (const preview of [true, false]) {
		cfgDisplayIrcPreview.set(settings, preview);
		await Promise.resolve();
		expect(viewer.text()).toContain("EXPANDED_LAST");
		expect(viewer.text().split("Sending findings")).toHaveLength(2);
	}
	tool.call.toggle(true);
	expect(viewer.text()).not.toContain("PREVIEW_FIRST");
	expect(viewer.text()).toContain("Sending findings");
	expect(viewer.text()).not.toContain("private detail");
});
