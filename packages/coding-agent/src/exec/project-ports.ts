import * as fs from "node:fs/promises";
import { scanProjectTcpListeners } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { onDaemonUnit } from "../daemon/client";
import type { UnitSnapshot } from "../daemon/protocol";

/** A project process holding a TCP listening socket, not an exclusive socket owner. */
export interface ProjectListener {
	pid: number;
	/** Process identity in milliseconds since the Unix epoch. */
	startedAt: number;
	command: string;
	address: string;
	port: number;
	family: "ipv4" | "ipv6";
	exposure: "loopback" | "wildcard" | "interface";
	attribution: "cwd" | "descendant";
}

export type ProjectPortsResult =
	| { status: "ok" | "partial"; listeners: ProjectListener[]; observedAt: number; limitations: string[] }
	| { status: "unsupported"; reason: string }
	| { status: "unavailable"; reason: string };

const inFlight = new Map<string, Promise<ProjectPortsResult>>();

/** Refresh only for process lifecycle changes in this project, not output, leases, or policy updates. */
export async function watchProjectServices(projectDir: string, onChange: () => void): Promise<() => void> {
	const root = await fs.realpath(projectDir);
	const seen = new Map<string, string>();
	return onDaemonUnit(({ unit, removed }) => {
		if (unit.kind !== "proc" || unit.scope.kind !== "project" || unit.scope.dir !== root) return;
		const signature = serviceLifecycle(unit, removed);
		if (seen.get(unit.id) === signature) return;
		seen.set(unit.id, signature);
		onChange();
	});
}

function serviceLifecycle(unit: UnitSnapshot, removed: boolean | undefined): string {
	return `${unit.generation}/${unit.state}/${unit.pids.join(",")}/${unit.readyAt ?? ""}/${removed === true}`;
}

/** Share concurrent observations between /ports and the visible sidebar; each later request scans again. */
export async function scanProjectPorts(projectDir: string): Promise<ProjectPortsResult> {
	if (process.platform !== "linux") {
		return { status: "unsupported", reason: "Project TCP listener discovery is supported only on Linux." };
	}
	let root: string;
	try {
		root = await fs.realpath(projectDir);
	} catch (error) {
		return { status: "unavailable", reason: `Cannot resolve project directory: ${errorMessage(error)}` };
	}
	const existing = inFlight.get(root);
	if (existing) return existing;
	const pending = observe(root);
	inFlight.set(root, pending);
	try {
		return await pending;
	} finally {
		inFlight.delete(root);
	}
}

async function observe(root: string): Promise<ProjectPortsResult> {
	try {
		const result = await scanProjectTcpListeners(root);
		return {
			status: result.status as "ok" | "partial",
			listeners: result.listeners as ProjectListener[],
			observedAt: result.observedAt,
			limitations: result.limitations,
		};
	} catch (error) {
		return { status: "unavailable", reason: `Project TCP listeners are unavailable: ${errorMessage(error)}` };
	}
}
