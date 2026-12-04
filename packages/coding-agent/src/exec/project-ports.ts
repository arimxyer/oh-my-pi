import * as fs from "node:fs/promises";
import { scanProjectTcpListeners } from "@oh-my-pi/pi-natives";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { onDaemonUnit, probeDaemon } from "../daemon/client";
import type { UnitSnapshot } from "../daemon/protocol";
import { listProjectServices } from "../launch/services";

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
	/** The managed service's actual name, when its current process owns this listener. */
	serviceName?: string;
}

export type ProjectPortsResult =
	| { status: "ok" | "partial"; listeners: ProjectListener[]; observedAt: number; limitations: string[] }
	| { status: "unsupported"; reason: string }
	| { status: "unavailable"; reason: string };

/** The observed bind address, with IPv6 brackets required around its host. */
export function projectListenerAddress(listener: ProjectListener, address = listener.address): string {
	return `${listener.family === "ipv6" ? `[${address}]` : address}:${listener.port}`;
}

/** The user chooses the protocol; a TCP socket alone never identifies an HTTP server. */
export function projectListenerBrowserUrl(listener: ProjectListener, protocol: "http" | "https"): string {
	const address =
		listener.exposure === "wildcard" ? (listener.family === "ipv6" ? "::1" : "127.0.0.1") : listener.address;
	return `${protocol}://${projectListenerAddress(listener, address)}`;
}

const inFlight = new Map<string, Promise<ProjectPortsResult>>();

/** Refresh only for process lifecycle changes in this project, not output, leases, or policy updates. */
export async function watchProjectServices(projectDir: string, onChange: () => void): Promise<() => void> {
	const root = await fs.realpath(projectDir);
	const seen = new Map<string, string>();
	const changed = ({ unit, removed }: { unit: UnitSnapshot; removed?: boolean }): void => {
		if (unit.kind !== "proc" || unit.scope.kind !== "project" || unit.scope.dir !== root) return;
		const signature = serviceLifecycle(unit, removed);
		if (seen.get(unit.id) === signature) return;
		seen.set(unit.id, signature);
		onChange();
	};
	const unwatch = onDaemonUnit(changed);
	// A service may have been started by another session before this process opened a shared client.
	const client = await probeDaemon();
	const unwatchProbe = client?.onUnit(changed);
	return () => {
		unwatch();
		unwatchProbe?.();
		client?.close();
	};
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
		const listeners = result.listeners as ProjectListener[];
		if (listeners.length) await attachServiceNames(root, listeners);
		return {
			status: result.status as "ok" | "partial",
			listeners,
			observedAt: result.observedAt,
			limitations: result.limitations,
		};
	} catch (error) {
		return { status: "unavailable", reason: `Project TCP listeners are unavailable: ${errorMessage(error)}` };
	}
}

/** Optional board metadata must never turn successful socket discovery into a failed scan. */
async function attachServiceNames(root: string, listeners: ProjectListener[]): Promise<void> {
	try {
		const units = await listProjectServices(root);
		const names = new Map<number, string>();
		for (const unit of units) {
			for (const pid of unit.pids) names.set(pid, unit.key);
		}
		for (const listener of listeners) {
			const name = names.get(listener.pid);
			if (name) listener.serviceName = name;
		}
	} catch (error) {
		logger.debug("Cannot read project listener service names", { error: errorMessage(error) });
	}
}
