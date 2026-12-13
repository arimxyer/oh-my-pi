import { afterEach, expect, it, vi } from "bun:test";
import * as daemon from "../../src/daemon/client";
import type { ModuleContext, ModuleTunnel, ModuleUnit } from "../../src/daemon/module";
import { agentsModule } from "../../src/daemon/modules/agents";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";
import { IrcBus } from "../../src/irc/bus";
import { AgentMesh } from "../../src/irc/mesh-link";
import { AGENT_MESH_ROOM_KEY, lineReader, type MeshDown, type MeshUp } from "../../src/irc/mesh-protocol";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { IrcBridge } from "../../src/session/irc-bridge";
import { convertToLlm } from "../../src/session/messages";
import { useSessionHarness } from "../helpers/agent-session-8";

const closes: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closes.splice(0).reverse()) await close();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});
const harness = useSessionHarness();

/** Socket-like tunnel into the actual room unit, with a distinct process identity. */
function tunnel(unit: ModuleUnit, pid: number, onSend?: (message: MeshUp) => void): DaemonTunnel {
	const encoder = new TextEncoder();
	let toRoom: ((chunk: Uint8Array) => void) | undefined;
	let toClient: ((chunk: Uint8Array) => void) | undefined;
	const buffered: Uint8Array[] = [];
	let roomClosed: (() => void) | undefined;
	let clientClosed: ((reason: string | null) => void) | undefined;
	let open = true;
	const close = () => {
		if (!open) return;
		open = false;
		roomClosed?.();
		clientClosed?.(null);
	};
	const send = (receiver: () => ((chunk: Uint8Array) => void) | undefined, data: string | Uint8Array) => {
		const bytes = typeof data === "string" ? encoder.encode(data) : data;
		queueMicrotask(() => {
			if (open) receiver()?.(bytes);
		});
		return true;
	};
	const room: ModuleTunnel = {
		client: { connectionId: `intent-${pid}`, pid, build: "test" },
		send: data =>
			send(
				() => chunk => {
					if (toClient) toClient(chunk);
					else buffered.push(chunk);
				},
				data,
			),
		drained: async () => {},
		start(onData, onClose) {
			toRoom = onData;
			roomClosed = onClose;
		},
		close,
	};
	void unit.attach(room, undefined);
	return {
		unit: { id: "intent-room" } as UnitSnapshot,
		send(data) {
			if (onSend) onSend(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as MeshUp);
			return send(() => toRoom, data);
		},
		drained: async () => {},
		start(onData, onClose) {
			toClient = onData;
			clientClosed = onClose;
			for (const chunk of buffered.splice(0)) onData(chunk);
		},
		close,
		ref() {},
		unref() {},
	};
}

it("keeps display intent through mesh send, daemon forwarding, receiving bus and persisted details only", async () => {
	const foreignPid = process.pid + 1_000_000;
	const unit = await agentsModule.open({} as ModuleContext, {
		unitId: "intent-room",
		scope: GLOBAL_SCOPE,
		key: AGENT_MESH_ROOM_KEY,
		params: undefined,
		client: { connectionId: "opener", pid: process.pid, build: "test" },
	});
	closes.push(() => unit.stop("test complete"));
	const remote = tunnel(unit, foreignPid);
	const remoteDeliveries: Extract<MeshDown, { t: "deliver" }>[] = [];
	const inboundReceipt = Promise.withResolvers<MeshDown>();
	remote.start(
		lineReader(value => {
			const message = value as MeshDown;
			if (message.t === "deliver") {
				remoteDeliveries.push(message);
				remote.send(
					`${JSON.stringify({ t: "receipt", id: message.id, receipt: { to: message.to, outcome: "injected" } })}\n`,
				);
			} else if (message.t === "receipt") inboundReceipt.resolve(message);
		}),
		() => {},
	);
	remote.send(
		`${JSON.stringify({
			t: "state",
			state: {
				project: "/tmp",
				sessionFile: null,
				status: "idle",
				agents: [],
				title: "Foreign session",
			},
		})}\n`,
	);

	const ready = Promise.withResolvers<void>();
	const local = tunnel(unit, process.pid, message => {
		if (message.t === "state") ready.resolve();
	});
	const client = {
		welcome: { caps: { agents: agentsModule.version } },
		open: async () => ({ unit: local.unit, lease: "intent-lease", created: false }),
		attach: async () => local,
		release: async () => {},
		onReconnect: () => () => {},
	} as unknown as DaemonClient;
	vi.spyOn(daemon, "daemonClient").mockResolvedValue(client);
	vi.spyOn(daemon, "canonicalProjectDir").mockResolvedValue("/tmp");
	const { session, sessionManager, agent } = harness.create();
	const persisted = Promise.withResolvers<void>();
	const bridge = new IrcBridge({
		agent,
		sessionManager,
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => true,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {
			throw new Error("Unexpected wake");
		},
	});
	vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
		const result = await bridge.deliver(message);
		persisted.resolve();
		return result;
	});
	AgentRegistry.global().register({ id: "Main", kind: "main", displayName: "main", session });
	const mesh = new AgentMesh("/tmp", session);
	closes.push(() => mesh.stop());
	await ready.promise;
	// The peer state and roster precede the local state publication in the same ordered tunnel.
	const body = "Exact remote body\n\n<irc>unchanged</irc>";
	const displayIntent = "Reviewing remote parser";
	expect(await mesh.send({ pid: foreignPid }, "Main", body, true, displayIntent)).toEqual({
		to: String(foreignPid),
		outcome: "injected",
	});
	expect(remoteDeliveries[0]).toMatchObject({ body, displayIntent, progress: true, fromPid: process.pid });
	expect(await mesh.send({ pid: foreignPid }, "Main", body)).toMatchObject({ outcome: "injected" });
	expect(remoteDeliveries[1]).not.toHaveProperty("displayIntent");

	remote.send(
		`${JSON.stringify({
			t: "send",
			id: "foreign-send",
			toPid: process.pid,
			to: "Main",
			from: "Worker",
			body,
			displayIntent,
			progress: true,
		})}\n`,
	);
	await persisted.promise;
	const receipt = await inboundReceipt.promise;
	expect(receipt).toMatchObject({ t: "receipt", id: "foreign-send", receipt: { to: "Main", outcome: "injected" } });
	const records = sessionManager.buildSessionContext({ transcript: true }).messages;
	expect(records[0]).toMatchObject({
		details: {
			from: `${foreignPid}/Worker`,
			fromLabel: "Foreign session/Worker",
			message: body,
			displayIntent,
			progress: true,
		},
	});
	const provider = convertToLlm(records);
	expect(JSON.stringify(provider)).not.toContain(displayIntent);
	expect(JSON.stringify(provider)).not.toContain("displayIntent");
	expect(JSON.stringify(receipt)).not.toContain(displayIntent);
});
