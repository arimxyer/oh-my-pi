import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as daemon from "../src/daemon/client";
import type { DaemonUnitEvent, UnitSnapshot } from "../src/daemon/protocol";
import { scanProjectPorts, watchProjectServices } from "@oh-my-pi/pi-coding-agent/exec/project-ports";

afterEach(() => vi.restoreAllMocks());

it("refreshes only for this project's managed service lifecycle, not output or lease changes", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ports-watch-"));
	let event: ((event: DaemonUnitEvent) => void) | undefined;
	const unwatch = vi.fn();
	vi.spyOn(daemon, "onDaemonUnit").mockImplementation(sink => {
		event = sink;
		return unwatch;
	});
	const changed = vi.fn();
	const unit: UnitSnapshot = {
		id: "service",
		key: "server",
		label: "server",
		kind: "proc",
		scope: { kind: "project", dir: root },
		generation: "one",
		state: "starting",
		pids: [123],
		createdAt: 1,
		startedAt: 1,
		restartCount: 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
	};
	const stop = await watchProjectServices(root, changed);
	try {
		event!({ ev: "unit", unit: { ...unit, kind: "lsp" } });
		event!({ ev: "unit", unit: { ...unit, scope: { kind: "project", dir: `${root}-other` } } });
		expect(changed).not.toHaveBeenCalled();
		event!({ ev: "unit", unit });
		expect(changed).toHaveBeenCalledTimes(1);
		event!({ ev: "unit", unit: { ...unit, leases: 2, outputBytes: 100, label: "new label" } });
		expect(changed).toHaveBeenCalledTimes(1);
		event!({ ev: "unit", unit: { ...unit, state: "ready", readyAt: 2 } });
		event!({ ev: "unit", unit: { ...unit, generation: "two", state: "running", pids: [456] } });
		event!({ ev: "unit", unit: { ...unit, state: "exited", pids: [] } });
		event!({ ev: "unit", unit, removed: true });
		expect(changed).toHaveBeenCalledTimes(5);
	} finally {
		stop();
		expect(unwatch).toHaveBeenCalledTimes(1);
		await fs.rm(root, { recursive: true, force: true });
	}
});

it("reports an unavailable project instead of an empty successful scan", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ports-missing-"));
	try {
		const result = await scanProjectPorts(path.join(root, "missing"));
		expect(result.status).toBe(process.platform === "linux" ? "unavailable" : "unsupported");
		expect("reason" in result && result.reason.length > 0).toBe(true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

it.skipIf(process.platform !== "linux")(
	"finds untagged IPv4/IPv6 listeners with canonical scope and shared observations",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ports-"));
		const project = path.join(root, "app");
		const nested = path.join(project, "server");
		const sibling = path.join(root, "application");
		const alias = path.join(root, "alias");
		await fs.mkdir(nested, { recursive: true });
		await fs.mkdir(sibling);
		await fs.symlink(project, alias);
		const children: Bun.Subprocess<"ignore", "pipe", "pipe">[] = [];
		const addresses = ["127.0.0.1", "0.0.0.0", "::1", "::", "127.0.0.1"];
		try {
			for (const [index, address] of addresses.entries()) {
				const source = `
				const server = require("node:net").createServer();
				server.listen({host: ${JSON.stringify(address)}, port: 0, ipv6Only: true}, () => console.log(server.address().port));
			`;
				children.push(
					Bun.spawn([process.execPath, "-e", source], {
						cwd: index === 4 ? sibling : nested,
						env: {},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					}),
				);
			}
			const ports = await Promise.all(
				children.map(async child => {
					const reader = child.stdout.getReader();
					let text = "";
					try {
						while (!text.includes("\n")) {
							const chunk = await reader.read();
							if (chunk.done)
								throw new Error(`Listener exited before readiness: ${await new Response(child.stderr).text()}`);
							text += new TextDecoder().decode(chunk.value);
						}
						const port = Number(text.trim());
						if (!Number.isInteger(port) || port < 1 || port > 65535)
							throw new Error("Listener reported an invalid port");
						return port;
					} finally {
						reader.releaseLock();
					}
				}),
			);
			const [result, concurrent] = await Promise.all([scanProjectPorts(project), scanProjectPorts(alias)]);
			if (result.status === "unavailable" || result.status === "unsupported") throw new Error(result.reason);
			expect(concurrent).toBe(result);
			for (let index = 0; index < 4; index++) {
				const rows = result.listeners.filter(
					item => item.pid === children[index]!.pid && item.port === ports[index],
				);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					address: addresses[index],
					family: index < 2 ? "ipv4" : "ipv6",
					exposure: index % 2 === 0 ? "loopback" : "wildcard",
					attribution: "cwd",
				});
				expect(rows[0]!.startedAt).toBeGreaterThan(0);
			}
			expect(result.listeners.some(item => item.pid === children[4]!.pid || item.pid === process.pid)).toBe(false);
			expect(result.limitations.some(item => item.includes("namespace"))).toBe(true);
			children[0]!.kill();
			await children[0]!.exited;
			const refreshed = await scanProjectPorts(project);
			if (refreshed.status === "unavailable" || refreshed.status === "unsupported")
				throw new Error(refreshed.reason);
			expect(refreshed.listeners.some(item => item.pid === children[0]!.pid)).toBe(false);
		} finally {
			for (const child of children) child.kill();
			await Promise.all(children.map(child => child.exited));
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	10000,
);
