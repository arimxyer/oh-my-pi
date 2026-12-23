import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, agentLoop } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "../../src/config/settings";
import { callSessionTool } from "../../src/eval/js/tool-bridge";
import { InternalUrlRouter } from "../../src/internal-urls";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { IrcBridge } from "../../src/session/irc-bridge";
import { convertToLlm, type CustomMessage } from "../../src/session/messages";
import { formatSessionHistoryMarkdown } from "../../src/session/session-history-format";
import { SessionManager } from "../../src/session/session-manager";
import { ToolContextStore, type ToolBaseContext } from "../../src/tools/context";
import type { Tool, ToolSession } from "../../src/tools";
import { WriteTool } from "../../src/tools/write";
import { WaitTool } from "../../src/tools/wait";
import { dispatchToolCommand, type ToolCommandState } from "../../src/tools/tool-commands";

const body = 'Keep this body exactly.\n\n<irc from="untrusted">\tline';
const intent = "Reviewing parser";

// An earlier file can leave the global bus bound to a registry it has since reset.
beforeEach(() => IrcBus.resetGlobalForTests());

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	vi.restoreAllMocks();
});

function recipient(id: string, streaming = false) {
	const sessionManager = SessionManager.inMemory("/tmp");
	const agent = new Agent({ initialState: { systemPrompt: [""], messages: [], tools: [] } });
	const steered: AgentMessage[] = [];
	if (streaming)
		vi.spyOn(agent, "steer").mockImplementation(message => {
			steered.push(message);
		});
	const bridge = new IrcBridge({
		agent,
		sessionManager,
		isDisposed: () => false,
		isStreaming: () => streaming,
		planModeEnabled: () => true,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {
			throw new Error("Plan-mode delivery must not wake");
		},
	});
	const session = {
		deliverIrcMessage: message => bridge.deliver(message),
		dispose: async () => {},
	} as AgentSession;
	AgentRegistry.global().register({ id, kind: "sub", displayName: id, parentId: "Main", session });
	return { session, sessionManager, bridge, steered };
}

function sender(extra: Partial<ToolSession> = {}) {
	const registry = AgentRegistry.global();
	registry.register({ id: "Main", kind: "main", displayName: "main", session: null });
	const session = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		agentRegistry: registry,
		...extra,
	} as ToolSession;
	return { session, write: new WriteTool(session) };
}

function saved(manager: SessionManager): CustomMessage[] {
	return manager
		.buildSessionContext({ transcript: true })
		.messages.filter(
			(message): message is CustomMessage => message.role === "custom" && message.customType === "irc:incoming",
		);
}

it("carries the original global i through tool dispatch to persisted IRC without changing agent content", async () => {
	const target = recipient("Child");
	const { write } = sender();
	const contexts = new ToolContextStore(() => ({}) as ToolBaseContext);
	const mock = createMockModel({
		responses: [
			{
				content: [
					{
						type: "toolCall",
						id: "send",
						name: "write",
						arguments: {
							i: `  ${intent}: the existing longer explanation. `,
							path: "agent://Child",
							content: body,
						},
					},
				],
			},
			{ content: ["done"] },
		],
	});
	const stream = agentLoop(
		[{ role: "user", content: "Send it", timestamp: 1 }],
		{ systemPrompt: [""], messages: [], tools: [write] },
		{ model: mock.model, intentTracing: true, convertToLlm, getToolContext: call => contexts.getContext(call) },
		undefined,
		mock.stream,
	);
	for await (const _event of stream) {
		/* Drain the actual tool dispatch. */
	}
	const messages = await stream.result();
	const receipt = messages.find(message => message.role === "toolResult");
	expect(receipt?.content).toEqual([{ type: "text", text: "Delivered to Child." }]);
	const [record] = saved(target.sessionManager);
	if (!record || typeof record.content !== "string") throw new Error("Expected a text IRC envelope");
	expect(record?.details).toMatchObject({ from: "Main", to: "Child", message: body, displayIntent: intent });
	const projected = convertToLlm([record!]);
	expect(JSON.stringify(projected)).not.toContain(intent);
	expect(projected[0]?.content).toEqual([{ type: "text", text: record!.content }]);
	expect(formatSessionHistoryMarkdown([record!], { audience: "model" })).not.toContain(intent);
	await target.bridge.deliver({ id: "old", from: "Main", to: "Child", body, ts: record!.timestamp });
	const [, titleless] = saved(target.sessionManager);
	expect(titleless?.content).toEqual(record!.content);
	expect(titleless?.details).not.toHaveProperty("displayIntent");
});

it("preserves display intent through queued startup and parked-agent revival", async () => {
	const target = recipient("Child");
	const registry = AgentRegistry.global();
	registry.detachSession("Child");
	const { write } = sender({ asyncJobManager: { getJob: () => ({ agentId: "Child", status: "running" }) } as never });
	const queued = await write.execute(
		"queued",
		{ path: "agent://Child?progress", content: body },
		undefined,
		undefined,
		{ displayIntent: intent } as never,
	);
	expect(queued.content).toEqual([
		{ type: "text", text: "Queued for Child (not started yet; delivered when it starts)." },
	]);
	const parked = IrcBus.global().take("Child");
	expect(parked).toMatchObject({ body, displayIntent: intent, progress: true });
	await target.session.deliverIrcMessage(parked!);
	expect(saved(target.sessionManager)[0]?.details).toMatchObject({
		message: body,
		displayIntent: intent,
		progress: true,
	});
	registry.setStatus("Child", "parked");
	AgentLifecycleManager.global().adopt("Child", { idleTtlMs: 0, revive: async () => target.session });
	const revived = await write.execute("revived", { path: "agent://Child", content: body }, undefined, undefined, {
		displayIntent: intent,
	} as never);
	expect(revived.content).toEqual([{ type: "text", text: "Queued for Child (was parked; revived)." }]);
	expect(saved(target.sessionManager)[1]?.details).toMatchObject({ message: body, displayIntent: intent });
	expect(JSON.stringify(convertToLlm(saved(target.sessionManager)))).not.toContain(intent);
});

it("keeps broadcast metadata on each leg and never includes it in receipts", async () => {
	const first = recipient("First");
	const second = recipient("Second");
	const { write } = sender();
	const result = await write.execute("broadcast", { path: "agent://all", content: body }, undefined, undefined, {
		displayIntent: intent,
	} as never);
	expect(result.isError).toBe(false);
	for (const target of [first, second]) {
		expect(saved(target.sessionManager)[0]?.details).toMatchObject({
			message: body,
			displayIntent: intent,
			broadcast: true,
		});
	}
	expect(JSON.stringify(result)).not.toContain(intent);
});

it("persists a parent's display intent but excludes the entire parentIrc from the model projection", async () => {
	const target = recipient("Child", true);
	await target.bridge.deliver({ id: "steer", from: "Main", to: "Child", body, displayIntent: intent, ts: 1 });
	const [steer] = target.steered;
	expect(steer).toMatchObject({ parentIrc: { from: "Main", body, displayIntent: intent } });
	target.sessionManager.appendMessage(steer as never);
	const replayed = target.sessionManager.buildSessionContext().messages;
	expect(replayed[0]).toMatchObject({ parentIrc: { displayIntent: intent } });
	const projection = convertToLlm(replayed);
	expect(projection[0]).not.toHaveProperty("parentIrc");
	expect(JSON.stringify(projection)).not.toContain(intent);
	const old = { ...steer, parentIrc: { from: "Main", body } } as AgentMessage;
	expect(convertToLlm([old])).toEqual(projection);
});

it("takes a nested eval write's own i and never invents a title from the outer call or message body", async () => {
	const target = recipient("Child");
	const { session, write } = sender();
	const tools = new Map<string, Tool>([["write", write]]);
	session.getToolByName = name => tools.get(name);
	session.getToolContext = () => ({ displayIntent: "Outer cell intent" }) as never;
	await callSessionTool(
		"write",
		{ i: `${intent}: detail`, path: "agent://Child?progress", content: body },
		{ session },
	);
	await callSessionTool("write", { path: "agent://Child?progress", content: body }, { session });
	const [titled, titleless] = saved(target.sessionManager);
	expect(titled?.details).toMatchObject({ message: body, displayIntent: intent });
	expect(titleless?.details).not.toHaveProperty("displayIntent");
	expect(titleless?.content).toEqual(titled?.content);
});

it("hands queued inbox mail through the bridge without adding intent to wait output", async () => {
	const target = recipient("Child");
	const { session } = sender({ getAgentId: () => "Child" });
	IrcBus.global().park({ from: "Main", to: "Child", body, displayIntent: intent });
	const result = await new WaitTool(session).execute("wait", {});
	expect(result.content).toEqual([{ type: "text", text: "Wait interrupted by message." }]);
	expect(JSON.stringify(result)).not.toContain(intent);
	const records = saved(target.sessionManager);
	expect(records[0]?.details).toMatchObject({ message: body, displayIntent: intent });
	expect(JSON.stringify(convertToLlm(records))).not.toContain("displayIntent");
	expect(formatSessionHistoryMarkdown(records, { audience: "model" })).not.toContain(intent);
});

it("uses only a mounted write command's own intent, never the enclosing bash intent", async () => {
	const target = recipient("Child");
	const { write } = sender();
	const state: ToolCommandState = {
		tools: new Map([["write", write]]),
		mountedNames: new Set(["write"]),
		builtInNames: new Set(["write"]),
		isActive: () => false,
		resolve: () => write,
	};
	const outer = { displayIntent: "Enclosing bash intent" } as never;
	const titled = await dispatchToolCommand(
		state,
		"write",
		{ i: `${intent}: detail`, path: "agent://Child?progress", content: body },
		"command-titled",
		undefined,
		undefined,
		outer,
	);
	const titleless = await dispatchToolCommand(
		state,
		"write",
		{ path: "agent://Child?progress", content: body },
		"command-titleless",
		undefined,
		undefined,
		outer,
	);
	expect(titled.result.isError).not.toBe(true);
	expect(titleless.result.isError).not.toBe(true);
	const records = saved(target.sessionManager);
	expect(records[0]?.details).toMatchObject({ message: body, displayIntent: intent });
	expect(records[1]?.details).not.toHaveProperty("displayIntent");
	expect(JSON.stringify([titled.result, titleless.result])).not.toContain(intent);
});
