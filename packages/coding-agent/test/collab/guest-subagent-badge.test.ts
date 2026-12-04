import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import type { AgentSnapshot } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	getRunningSubagentBadgeAgentIds,
	getRunningSubagentBadgeRegistry,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/running-subagent-badge";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cleanupCollab, guestContext, onCleanup, welcomingRoom } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});

afterEach(async () => {
	await cleanupCollab();
	mock.restore();
	AgentRegistry.resetGlobalForTests();
});

const agents = (...ids: string[]): AgentSnapshot[] =>
	ids.map((id, index) => ({
		id,
		displayName: `Remote ${index + 1}`,
		kind: "sub",
		parentId: "Main",
		status: "running",
		hasSessionFile: true,
		createdAt: 1000 + index,
		lastActivity: 2000 + index,
	}));

it("mirrors host current-run timing without treating activity or guest registration as a start", async () => {
	const room = await welcomingRoom("timing-room");
	room.agents = agents("remote-one");
	room.agents[0]!.runStartedAt = 1_500;
	const guest = new CollabGuestLink(guestContext());
	onCleanup(() => guest.leave("test cleanup").catch(() => {}));
	await guest.join(room.link);
	expect(guest.agentRegistry.get("remote-one")?.lifecycle?.startedAt).toBe(1_500);
	const next = agents("remote-one");
	next[0]!.lastActivity = 8_000;
	next[0]!.runStartedAt = 1_500;
	room.welcome(next);
	await waitFor(() => guest.agentRegistry.get("remote-one")?.lastActivity === 8_000, "activity was not mirrored");
	expect(guest.agentRegistry.get("remote-one")?.lifecycle?.startedAt).toBe(1_500);
	// Older hosts omit timing: omit elapsed instead of using the mirror's local clock.
	room.welcome(agents("remote-one"));
	await waitFor(
		() => guest.agentRegistry.get("remote-one")?.lifecycle === undefined,
		"missing timing was not cleared",
	);
});

it("uses the guest mirror registry and refreshes on join, resnapshot, and leave", async () => {
	const room = await welcomingRoom("badge-room-1");
	room.agents = agents("remote-one");
	let badged = 0;
	const ctx: InteractiveModeContext = guestContext({
		statusLine: {
			setRunningSubagents: (agentIds: readonly string[]) => {
				badged = agentIds.length;
				return true;
			},
		},
		syncRunningSubagentBadge: () => {
			const registry = getRunningSubagentBadgeRegistry(ctx.collabGuest, AgentRegistry.global());
			ctx.statusLine.setRunningSubagents(getRunningSubagentBadgeAgentIds(registry));
		},
	});
	const guest = new CollabGuestLink(ctx);
	onCleanup(() => guest.leave("test cleanup").catch(() => {}));

	await guest.join(room.link);
	expect(ctx.collabGuest).toBe(guest);
	expect(badged).toBe(1);

	room.welcome(agents("remote-one", "remote-two"));
	await waitFor(() => badged === 2, "the resnapshot never refreshed the badge");

	await guest.leave("test cleanup");
	expect(ctx.collabGuest).toBeUndefined();
	expect(badged).toBe(0);
});
