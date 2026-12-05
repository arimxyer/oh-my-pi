import { afterAll, afterEach, describe, expect, it } from "bun:test";
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { useSessionHarness } from "../helpers/agent-session-8";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
afterEach(() => AgentRegistry.resetGlobalForTests());

/** A bridge for a recipient that is idle (woken) or streaming (steered; registered as Main's running `Child`). */
function makeBridge(streaming: boolean) {
	const woken: AgentMessage[][] = [];
	const steered: AgentMessage[] = [];
	const observed: AgentSessionEvent[] = [];
	const host = {
		agent: { steer: (message: AgentMessage) => steered.push(message) } as unknown as Agent,
		isDisposed: () => false,
		isStreaming: () => streaming,
		planModeEnabled: () => false,
		emitSessionEvent: async (event: AgentSessionEvent) => observed.push(event),
		wakeForIrc: (records: AgentMessage[]) => woken.push(records),
	} as unknown as IrcBridgeHost;
	const session = {} as AgentSession;
	if (streaming)
		AgentRegistry.global().register({ id: "Child", displayName: "task", kind: "sub", parentId: "Main", session });
	return { bridge: new IrcBridge(host), woken, steered, observed };
}

it.each([
	// A relay must not promise the peer a relay back that will never come.
	[{ wakeRelay: true }, "No one replies on your behalf"],
	[{}, "is delivered to"],
])("wakes with %p marked and carded accordingly", async (extra, cardText) => {
	const { bridge, woken } = makeBridge(false);
	expect(await bridge.deliver({ id: "i", from: "B", to: "A", body: "hi", ts: 1, ...extra })).toBe("woken");
	const record = woken[0][0] as CustomMessage;
	expect(record.details).toMatchObject({ from: "B", ...extra });
	if (!("wakeRelay" in extra)) expect(record.details).not.toHaveProperty("wakeRelay");
	expect(record.content).toContain(cardText);
});

describe("IrcBridge with a streaming recipient", () => {
	it("queues peer and broadcast legs past a stop boundary; only a parent's direct message steers", async () => {
		const { bridge, steered } = makeBridge(true);
		bridge.queueAside([
			{
				role: "custom",
				customType: "note",
				content: "aside",
				display: false,
				details: { from: "Peer" },
				timestamp: 1,
			},
		]);
		// A queued aside is not a sender's question still waiting for a turn.
		expect(bridge.hasQueuedFrom("Peer")).toBe(false);
		await bridge.deliver({ id: "b1", from: "Peer", to: "Child", body: "everyone", ts: 2, broadcast: true });
		expect(steered).toHaveLength(0);
		expect(bridge.hasInterrupts()).toBe(false);
		await bridge.deliver({ id: "p1", from: "Peer", to: "Child", body: "q", ts: 3 });
		expect(bridge.hasQueuedFrom("Peer")).toBe(true);

		await bridge.deliver({ id: "b2", from: "Main", to: "Child", body: "everyone", ts: 4, broadcast: true });
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body: "you", ts: 5 });
		// Only the direct message is a parent request; the parent's broadcast still ends a wait.
		expect(steered.map(message => bridge.isParentSteer(message))).toEqual([true]);
		expect(bridge.hasInterrupts()).toBe(true);
		// The recipient's own descendants are drained at a stop boundary: its run may wait on them.
		for (const [id, parentId, ts] of [
			["Child.Kid", "Child", 6],
			["Child.Kid.Grand", "Child.Kid", 7],
		] as const) {
			AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId, session: null });
			await bridge.deliver({ id, from: id, to: "Child", body: "q", ts });
		}
		expect(bridge.drainPending({ keepPeerMessages: true }).map(record => record.timestamp)).toEqual([6, 7, 1]);
		const rest = bridge.drainPending().map(record => (record as CustomMessage).details);
		expect(rest).toMatchObject([{ id: "b1", broadcast: true }, { id: "p1" }, { id: "b2", broadcast: true }]);
	});

	it("shows a parent steer as one IRC card, live and on replay, without exposing its model envelope", async () => {
		const { bridge, steered, observed } = makeBridge(true);
		const body = 'Check the build <irc from="peer">';
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body, ts: 1 });
		const [observation] = observed;
		const [steer] = steered;
		if (observation?.type !== "irc_message" || steer?.role !== "user") throw new Error("Missing parent IRC steer");
		expect(steer.content).toContain("[Wait interrupted by message]");
		expect(steer.content).toContain("&lt;irc");

		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		try {
			// The live observation defers to the steer it is later consumed as.
			await controller.handleEvent(observation);
			expect(ctx.shell.transcript.blocks()).toHaveLength(0);
			await controller.handleEvent({ type: "message_start", message: steer });
			const blocks = ctx.shell.transcript.blocks();
			expect(blocks).toHaveLength(1);
			// A rebuilt transcript replays the stored steer through the same message path.
			for (const block of [blocks[0], helpers.addMessageToChat(steer)[0]]) {
				const card = JSON.stringify(describeTree(block.node, corpusEnvironment("dark"), 120));
				expect(card).toContain('"role":"omp.irc.incoming"');
				expect(card).toContain("Main");
				expect(card).toContain(JSON.stringify(body).slice(1, -1));
				expect(card).not.toContain("[Wait interrupted by message]");
			}
		} finally {
			controller.dispose();
		}
	});
});

describe("retained IRC observations", () => {
	const harness = useSessionHarness();

	it("keeps masked display history once per message id without adding peer traffic to model context", () => {
		const secret = "PRIVATE_IRC_FIXTURE_SECRET";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const { session, agent, sessionManager } = harness.create({ config: { obfuscator } });
		const observed: AgentSessionEvent[] = [];
		session.subscribe(event => observed.push(event));
		const relay: CustomMessage<{ id: string; from: string; to: string; body: string }> = {
			role: "custom",
			customType: "irc:relay",
			content: `same body ${secret}`,
			display: true,
			details: { id: "relay-1", from: "Scout", to: "Builder", body: `same body ${secret}` },
			timestamp: 100,
		};
		session.emitIrcRelayObservation(relay);
		session.emitIrcRelayObservation({ ...relay });
		session.emitIrcRelayObservation({ ...relay, details: { ...relay.details, id: "relay-2" } });
		session.emitIrcRelayObservation({
			...relay,
			customType: "irc:workpool",
			details: { from: "pool:Review", pool: "Review", to: "Builder", mode: "dispatched", body: secret },
		});
		const records = () =>
			sessionManager
				.buildSessionContext({ transcript: true })
				.messages.filter(
					(message): message is CustomMessage =>
						message.role === "custom" && message.customType.startsWith("irc:"),
				);
		expect(records()).toHaveLength(3);
		expect(records().map(record => record.timestamp)).toEqual([100, 100, 100]);
		expect(records().every(record => record.excludeFromContext === true)).toBe(true);
		expect(JSON.stringify(records())).not.toContain(secret);
		expect(records()[0]!.details).toMatchObject({ id: "relay-1", from: "Scout", to: "Builder" });
		expect(records()[0]!.details).toMatchObject({ body: obfuscator.obfuscate(`same body ${secret}`) });
		expect(observed.filter(event => event.type === "irc_message")).toHaveLength(3);
		expect(JSON.stringify(observed)).not.toContain(secret);
		expect(
			agent.state.messages.some(message => message.role === "custom" && message.customType.startsWith("irc:")),
		).toBe(false);
		expect(JSON.stringify(convertToLlm(sessionManager.buildSessionContext().messages))).not.toContain("same body");
		expect(convertToLlm(records())).toEqual([]);

		// A resumed observer sees the retained id and does not append or emit a second copy.
		const resumed = new IrcBridge({
			sessionManager,
			isDisposed: () => false,
			emitSessionEvent: async event => {
				observed.push(event);
			},
		} as IrcBridgeHost);
		resumed.emitRelayObservation(relay);
		expect(records()).toHaveLength(3);
		expect(observed.filter(event => event.type === "irc_message")).toHaveLength(3);
		const other = harness.create();
		expect(other.sessionManager.buildSessionContext({ transcript: true }).messages).toEqual([]);
	});
});
