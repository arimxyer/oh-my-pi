import * as fs from "node:fs/promises";
import { scanProjectTcpListeners } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";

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
let cached: { root: string; until: number; result: ProjectPortsResult } | undefined;
const CACHE_MS = 1000;

/** Share short-lived observations between /ports and the visible sidebar; never poll internally. */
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
	if (cached?.root === root && cached.until > Date.now()) return cached.result;
	const existing = inFlight.get(root);
	if (existing) return existing;
	const pending = observe(root);
	inFlight.set(root, pending);
	try {
		const result = await pending;
		cached = { root, until: Date.now() + CACHE_MS, result };
		return result;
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
