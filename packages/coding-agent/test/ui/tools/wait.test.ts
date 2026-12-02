import { describe, expect, it } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type { CoordinationDetails, JobSnapshot } from "../../../src/tools/details/wait";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/tools/wait";
import { waitPresenter } from "../../../src/ui/tools/wait";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/wait", name: "wait", presenter: waitPresenter });

const failed: JobSnapshot = {
	id: "failed",
	type: "bash",
	status: "failed",
	label: "compile",
	durationMs: 10,
	errorText: "compiler failed",
};
const running: JobSnapshot = { id: "running", type: "bash", status: "running", label: "check", durationMs: 20 };

const waitCases: { name: string; details: CoordinationDetails; text: string; isError?: boolean }[] = [
	{ name: "interrupted", details: { op: "wait", interrupted: true }, text: "interrupted by message" },
	{ name: "mixed running and failed", details: { op: "wait", jobs: [running, failed] }, text: "1 failed" },
	{ name: "settled failed", details: { op: "wait", jobs: [failed] }, text: "1 failed" },
	{ name: "empty", details: { op: "wait", jobs: [] }, text: "No jobs to process" },
	{ name: "API error", details: { op: "wait", jobs: [] }, text: "wait unavailable", isError: true },
];

describe("wait result activity", () => {
	it.each(waitCases)("keeps repeated title clicks reversible for $name waits", ({ details, text, isError }) => {
		const call = new ToolCall({ id: "wait", name: "wait", presenter: waitPresenter });
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text: isError ? text : "" }], details, isError }, false);
		call.setPresentation("concise");
		const term = createTestTerminal(() => ({ main: [ToolBlock({ call })] }), { columns: 140, rows: 60 });
		try {
			for (let cycle = 0; cycle < 3; cycle++) {
				expect(term.screen().join("\n")).toContain(text);
				expect(call.state().expanded).toBe(false);
				for (const expanded of [true, false]) {
					const row = term.screen().findIndex(line => line.trim() !== "");
					term.mouse({ row, col: 8, button: "left", action: "press", mods: [] });
					expect(call.state().expanded).toBe(expanded);
					expect(term.screen().join("\n")).toContain(text);
				}
			}
			if (details.jobs?.some(job => job.status === "failed")) {
				expect(call.status()).toBe("done");
				expect(call.activity().failedJobs).toBe(1);
				expect(term.screen().join("\n")).toContain("Failed");
			} else if (!isError) {
				expect(term.screen().join("\n")).not.toContain("Failed");
			}
			if (details.interrupted) {
				expect(term.screen().join("\n")).toContain("Interrupted");
				expect(term.screen().join("\n")).not.toContain("Cancelled");
			}
		} finally {
			term.dispose();
		}
	});

	it("keeps cancelled jobs and interruption separate from failed work", () => {
		const call = new ToolCall({ id: "cancelled", name: "wait", presenter: waitPresenter });
		call.updateResult(
			{
				content: [],
				details: {
					op: "wait",
					jobs: [{ ...running, status: "cancelled" }],
					interrupted: true,
				} satisfies CoordinationDetails,
			},
			false,
		);
		call.setPresentation("concise");
		const term = createTestTerminal(() => ({ main: [ToolBlock({ call })] }), { columns: 140, rows: 30 });
		try {
			expect(term.screen().join("\n")).toContain("1 cancelled");
			expect(term.screen().join("\n")).toContain("interrupted by message");
			expect(term.screen().join("\n")).not.toContain("Failed");
			expect(call.activity().failedJobs).toBe(0);
		} finally {
			term.dispose();
		}
	});
});
