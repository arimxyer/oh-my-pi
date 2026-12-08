import { type Accessor, computed, signal } from "@oh-my-pi/pi-tui";
import type { ProjectListener, ProjectPortsResult } from "../../exec/project-ports";
import type { UnitSnapshot } from "../../daemon/protocol";
import type { AgentRecordLike } from "../../registry/agent-hub-types";
import type { JobsPanelSnapshot } from "../overlays/pickers/jobs-panel";
import type { SessionIdentity, StatusFacts, StatusLineSettings } from "../status/facts";

export type SidebarSection = "todo" | "agents" | "jobs" | "stash" | "ports" | "session" | "usage" | "provider-usage";
/** Display and Tab order: live work, session identity, session usage, then provider usage. */
export const SIDEBAR_SECTIONS: readonly SidebarSection[] = [
	"todo",
	"agents",
	"jobs",
	"stash",
	"ports",
	"session",
	"usage",
	"provider-usage",
];
export const SIDEBAR_WIDTH = 36;

/** Text-only projection: attachment bytes and secret values never enter the sidebar model. */
export interface SidebarStash {
	readonly sessionId: string;
	readonly total: number;
	readonly previews: readonly { readonly id: string; readonly text: string }[];
}

/** Read-only projections of existing session models, shared by the lane and its sheet. */
export interface SidebarSource {
	/** The viewed session's identity; its title updates on rename and session switch. */
	readonly session: Accessor<SessionIdentity>;
	readonly facts: Accessor<StatusFacts>;
	readonly statusSettings: Accessor<StatusLineSettings>;
	readonly preset: Accessor<string>;
	/** Every agent of the viewed session's tree, the viewed subagent included, in registry order. */
	readonly agents: Accessor<readonly AgentRecordLike[]>;
	/** The subagent whose session is on screen; undefined while viewing the main session. */
	readonly viewedAgent: Accessor<string | undefined>;
	/** Whether agent `id`'s latest run failed, as its observer saw it; the registry keeps only its lifecycle. */
	agentFailed(id: string): boolean;
	readonly jobs: Accessor<JobsPanelSnapshot | undefined>;
	openJobs(id?: string): void;
	openService(unit: UnitSnapshot): void;
	/** Undefined outside the local main session; never project its drafts into another session's view. */
	readonly stash: Accessor<SidebarStash | undefined>;
	openStash(sessionId: string, id?: string): void;
	openPorts(): void;
	/** Choose an explicit action for one observed TCP endpoint; never assume its application protocol. */
	openPort(listener: ProjectListener): void;
	openAgents(): void;
	focusAgent(id: string): void;
	openSession(): void;
	openUsage(): void;
	readonly activity: Accessor<string>;
	toggleSidebar(): void;
	/** Take sidebar keyboard focus, as `/sidebar focus` does. */
	focusSidebar(): void;
}

export class SidebarModel {
	readonly source = signal<SidebarSource | undefined>(undefined);
	readonly requested = signal(false);
	readonly visible = signal(false);
	readonly overlay = signal(false);
	readonly active = computed(() => this.visible() || this.overlay());
	readonly revision = signal(0);
	readonly collapsed = signal<ReadonlySet<SidebarSection>>(new Set());
	/** Only the persistent lane replaces title and path in the status bar, never its temporary sheet. */
	readonly sessionDetailsVisible = computed(
		() => this.visible() && this.source() !== undefined && !this.collapsed().has("session"),
	);
	/** Billing falls back to the status bar independently when Session Usage folds. */
	readonly usageDetailsVisible = computed(
		() => this.visible() && this.source() !== undefined && !this.collapsed().has("usage"),
	);
	readonly ports = signal<ProjectPortsResult | undefined>(undefined);
	readonly portsPending = signal(false);
	readonly services = signal<readonly UnitSnapshot[]>([]);
	readonly servicesError = signal<string | undefined>(undefined);
	readonly offset = signal(0);
	readonly selectedSection = signal<SidebarSection>("todo");
	readonly geometry = { maxOffset: 0, rows: 1 };

	toggle(section: SidebarSection): void {
		const next = new Set(this.collapsed.peek());
		if (next.has(section)) next.delete(section);
		else next.add(section);
		this.collapsed.set(next);
	}

	scroll(amount: number): void {
		const current = Math.min(this.geometry.maxOffset, this.offset.peek());
		this.offset.set(Math.max(0, Math.min(this.geometry.maxOffset, current + amount)));
	}
}

/** Process work belongs in Jobs; task-agent identity and lifecycle belong in Subagents. */
export function sidebarJobs(snapshot: JobsPanelSnapshot): JobsPanelSnapshot {
	return {
		running: snapshot.running.filter(job => job.type !== "task"),
		recent: snapshot.recent.filter(job => job.type !== "task"),
		rootId: snapshot.rootId,
	};
}

/** Finished agents the sidebar lists beside the active and viewed ones; the hub keeps the full history. */
export const SIDEBAR_RECENT_FINISHED = 3;

/**
 * The agents the sidebar lists, a display projection of `agents`: every running one in registry order,
 * then the viewed one (even when finished) and the {@link SIDEBAR_RECENT_FINISHED} most recently finished
 * others, newest first, then any listed agent's unlisted ancestors, so the tree draws true lineage. A
 * run's `terminalAt` dates its finish; a ref without one (restored from disk, or relayed to a collab
 * guest) falls back to `lastActivity`, which leaving `running` stamps.
 */
export function sidebarAgents(
	agents: readonly AgentRecordLike[],
	viewed: string | undefined,
): { readonly shown: readonly AgentRecordLike[]; readonly hidden: number } {
	const finishedAt = (agent: AgentRecordLike): number => agent.lifecycle?.terminalAt ?? agent.lastActivity;
	const finished = agents.filter(agent => agent.status !== "running").sort((a, b) => finishedAt(b) - finishedAt(a));
	const recent = finished.filter(agent => agent.id !== viewed).slice(0, SIDEBAR_RECENT_FINISHED);
	const pinned = finished.filter(agent => agent.id === viewed || recent.includes(agent));
	const shown = [...agents.filter(agent => agent.status === "running"), ...pinned];
	const byId = new Map(agents.map(agent => [agent.id, agent]));
	const listed = new Set(shown.map(agent => agent.id));
	// Appended ancestors are visited too, so a whole unlisted lineage joins.
	for (let i = 0; i < shown.length; i++) {
		const parentId = shown[i]!.parentId;
		const parent = parentId === undefined ? undefined : byId.get(parentId);
		if (parent && !listed.has(parent.id)) {
			listed.add(parent.id);
			shown.push(parent);
		}
	}
	return { shown, hidden: agents.length - shown.length };
}

export function sidebarFits(fullscreen: boolean, native: boolean, columns: number): boolean {
	return fullscreen && !native && columns >= 110 && columns - SIDEBAR_WIDTH >= 72;
}
