import { type Accessor, computed, signal } from "@oh-my-pi/pi-tui";
import type { ProjectPortsResult } from "../../exec/project-ports";
import type { AgentRecordLike } from "../../registry/agent-hub-types";
import type { JobsPanelSnapshot } from "../overlays/pickers/jobs-panel";
import type { StatusFacts } from "../status/facts";

export type SidebarSection = "todo" | "agents" | "jobs" | "ports" | "session";
/** Display and Tab order: live work first, the static session preset last. */
export const SIDEBAR_SECTIONS: readonly SidebarSection[] = ["todo", "agents", "jobs", "ports", "session"];
export const SIDEBAR_WIDTH = 36;

/** Read-only projections of existing session models, shared by the lane and its sheet. */
export interface SidebarSource {
	readonly session: Accessor<Pick<StatusFacts, "cwd" | "sessionId">>;
	readonly preset: Accessor<string>;
	readonly agents: Accessor<readonly AgentRecordLike[]>;
	readonly jobs: Accessor<JobsPanelSnapshot | undefined>;
	openJobs(id?: string): void;
	openAgents(): void;
	focusAgent(id: string): void;
	openSession(): void;
	readonly activity: Accessor<string>;
	toggleSidebar(): void;
}

export class SidebarModel {
	readonly source = signal<SidebarSource | undefined>(undefined);
	readonly requested = signal(false);
	readonly visible = signal(false);
	readonly overlay = signal(false);
	readonly active = computed(() => this.visible() || this.overlay());
	readonly revision = signal(0);
	readonly collapsed = signal<ReadonlySet<SidebarSection>>(new Set());
	readonly ports = signal<ProjectPortsResult | undefined>(undefined);
	readonly portsPending = signal(false);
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

export function sidebarFits(fullscreen: boolean, native: boolean, columns: number): boolean {
	return fullscreen && !native && columns >= 110 && columns - SIDEBAR_WIDTH >= 72;
}
