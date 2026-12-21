import { afterEach, describe, expect, it, vi } from "bun:test";
import * as projectPorts from "../../src/exec/project-ports";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";
import { formatProjectPortsReport } from "../../src/slash-commands/helpers/ports";

const noPorts: projectPorts.ProjectPortsResult = {
	status: "ok",
	listeners: [],
	observedAt: 1,
	limitations: [],
};

afterEach(() => vi.restoreAllMocks());

describe("/sidebar", () => {
	it("toggles, explicitly hides, and focuses without running a model turn", async () => {
		let requested = false;
		let focused = false;
		const h = tuiSlash({
			toggleSidebar: (enabled?: boolean) => {
				requested = enabled ?? !requested;
			},
			focusSidebar: () => {
				focused = true;
			},
		});
		expect(await h.run("/sidebar")).toBe(true);
		expect(requested).toBe(true);
		await h.run("/sidebar off");
		expect(requested).toBe(false);
		await h.run("/sidebar on");
		expect(requested).toBe(true);
		await h.run("/sidebar focus");
		expect(focused).toBe(true);
	});

	it("keeps the draft and sidebar state when arguments are invalid", async () => {
		const toggleSidebar = vi.fn();
		const h = tuiSlash({ toggleSidebar, focusSidebar: vi.fn() });
		await h.run("/sidebar on extra");
		expect(toggleSidebar).not.toHaveBeenCalled();
		expect(h.composer.setText).not.toHaveBeenCalled();
		expect(h.showWarning.mock.calls[0]?.[0]).toContain("/sidebar");
	});
});

describe("/ports", () => {
	it("keeps text reports concise and includes full sanitized scan notes only on request", async () => {
		const result: projectPorts.ProjectPortsResult = {
			status: "partial",
			observedAt: 1,
			limitations: ["A process did not permit inspection.\x1b[31m"],
			listeners: [
				{
					pid: 123,
					startedAt: 1,
					command: "bun\nrun\tdev",
					address: "::1",
					port: 3000,
					family: "ipv6",
					exposure: "loopback",
					attribution: "cwd",
				},
			],
		};
		vi.spyOn(projectPorts, "scanProjectPorts").mockResolvedValue(result);
		const h = acpSlash({}, { cwd: "/tmp/project" });
		expect(await h.run("/ports")).toEqual({ consumed: true });
		expect(h.printed()).toContain("[::1]:3000");
		expect(h.printed()).toContain("Snapshot: 1970-01-01T00:00:00.001Z");
		expect(h.printed()).toContain("PID 123");
		expect(h.printed()).toContain("bun run dev");
		expect(h.printed()).toContain("Partial scan");
		expect(h.printed()).toContain("/ports details");
		expect(h.printed()).not.toContain("did not permit inspection");
		const popup = formatProjectPortsReport("/tmp/project", result, { relativeTo: 1 });
		expect(popup).toContain("[::1]:3000");
		expect(popup).toContain("PID 123");
		expect(popup).toContain("Partial scan");
		expect(popup).toContain("/ports details");
		expect(popup).not.toContain(result.limitations[0]!);
		h.output.mockClear();
		await h.run("/ports details");
		expect(h.printed()).toContain("Note: A process did not permit inspection.");
		expect(h.printed()).not.toContain("\x1b");
		expect(h.printed()).toContain("Snapshot: 1970-01-01T00:00:00.001Z");
		expect(h.printed()).toContain("[::1]:3000");
		expect(h.printed()).toContain("PID 123");
		expect(h.printed()).toContain("bun run dev");
		expect(h.printed()).toContain("Partial scan");
	});

	it("does not describe an unavailable scan as an empty project", async () => {
		vi.spyOn(projectPorts, "scanProjectPorts").mockResolvedValue({
			status: "unavailable",
			reason: "Process table is inaccessible.",
		});
		const h = acpSlash({}, { cwd: "/tmp/project" });
		await h.run("/ports");
		expect(h.printed()).toContain("Unavailable");
		expect(h.printed()).not.toContain("No matching listeners");
	});

	it("requests a fresh scan on each /ports and separates empty results from unsupported discovery", async () => {
		const scan = vi.spyOn(projectPorts, "scanProjectPorts").mockResolvedValue(noPorts);
		const h = acpSlash({}, { cwd: "/tmp/project" });
		await h.run("/ports");
		expect(h.printed()).toContain("No matching listeners");
		h.output.mockClear();
		scan.mockResolvedValue({ status: "unsupported", reason: "This platform has no listener scanner." });
		await h.run("/ports");
		expect(h.printed()).toContain("Not supported");
		expect(h.printed()).not.toContain("No matching listeners");
		expect(scan).toHaveBeenCalledTimes(2);
		expect(scan).toHaveBeenNthCalledWith(1, "/tmp/project");
		expect(scan).toHaveBeenNthCalledWith(2, "/tmp/project");
	});

	it.each(["unknown", "details extra"])("rejects %s before scanning in text and popup runtimes", async args => {
		const scan = vi.spyOn(projectPorts, "scanProjectPorts");
		const report = vi.fn();
		const text = acpSlash({}, { cwd: "/tmp/project", report });
		expect(await text.run(`/ports ${args}`)).toEqual({ consumed: true });
		expect(text.printed()).toBe("Usage: /ports [details]");
		const sessionManager = { getCwd: () => "/tmp/project" };
		const popup = tuiSlash({ session: { sessionManager }, sessionManager, showCommandReport: report });
		expect(await popup.run(`/ports ${args}`)).toBe(true);
		expect(popup.showStatus).toHaveBeenCalledWith("Usage: /ports [details]");
		expect(report).not.toHaveBeenCalled();
		expect(scan).not.toHaveBeenCalled();
	});

	it("groups snapshot age without losing the exact report timestamp", () => {
		for (const [elapsed, label] of [
			[0, "just now"],
			[59_000, "just now"],
			[60_000, "1m ago"],
			[3_600_000, "1h ago"],
			[86_400_000, "1d ago"],
		] as const) {
			expect(formatProjectPortsReport("/project", noPorts, { relativeTo: noPorts.observedAt + elapsed })).toContain(
				`Snapshot: ${label}`,
			);
		}
		expect(formatProjectPortsReport("/project", noPorts)).toContain("Snapshot: 1970-01-01T00:00:00.001Z");
	});
});
