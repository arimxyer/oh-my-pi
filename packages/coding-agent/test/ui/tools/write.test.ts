import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/write";
import { fileChangeCalls } from "../../../src/session/transcript/file-change-calls";
import { BashRunAccess } from "../../../src/tools/bash-access";
import { writePresenter } from "../../../src/ui/tools/write";
import { fileChangeToolCall, ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { toolCall } from "../../helpers/tool-text";
import { plainToolRows } from "./screens";

test.each([
	{ name: "write", path: "shader.comp" },
	{ name: "read", path: "shader.GLSL" },
])("$name colors GLSL source in $path", ({ name, path }) => {
	const source = "void main() { float glow = 1.0; }";
	const call = toolCall({
		name,
		args: { path, ...(name === "write" ? { content: source } : {}) },
		result: { content: name === "read" ? [{ type: "text", text: source }] : [] },
	});
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	try {
		const row = terminal.rows().find(line => Bun.stripANSI(line).includes(source));
		if (!row) throw new Error(`Missing shader source: ${path}`);
		const offset = Bun.stripANSI(row).indexOf(source);
		expect(cellRow(row)[offset]?.fg).toBe(cellRow(theme.fg("syntaxKeyword", "void"))[0]?.fg);
	} finally {
		terminal.dispose();
	}
});

test("IRC writes paint the preset's direction arrow, receipt badge and error separator", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({
		id: "irc-1",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [],
			details: {
				message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "failed", error: "not running" }] },
			},
		},
		false,
	);
	const rows = plainToolRows(call, env);
	expect(rows).toContainEqual(expect.stringContaining("send  Reviewer failed"));
	expect(rows.find(row => row.includes("send"))).toContain("failed");
	expect(rows).toContain("  └─ Reviewer ⟨failed⟩ – not running");
});

test("default-preset broadcasts run the quote rail into the receipt branches", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-all",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Toolchain bug\nKeep proofs admitted" },
	});
	call.setExecutionStarted();
	const receipts = Array.from({ length: 9 }, (_, index) => ({ to: `Fixer${index}`, outcome: "injected" }));
	call.updateResult({ content: [], details: { message: { to: "all", receipts } } }, false);
	const rows = plainToolRows(call, env);
	const row = (text: string): string => rows.find(line => line.includes(text)) ?? "";

	const spine = row("Fixer0").indexOf("├─");
	expect(spine).not.toBe(-1);
	expect(row("Toolchain bug")[spine]).toBe("│");
	expect(row("Keep proofs admitted")[spine]).toBe("│");
	expect(row("1 more recipients").indexOf("└─")).toBe(spine);
});

test("default-preset messages without receipt branches keep the quote border", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-one",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{ content: [], details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "injected" }] } } },
		false,
	);
	expect(plainToolRows(call, env)).toContain("  ▏ Take a look");
});

function writeBody(call: ToolCall, width = 120): string[] {
	const env = staticEnvironment(loadThemeSync("dark"));
	return plainToolRows(call, env, width)
		.filter(row => row.startsWith("│"))
		.map(row => row.slice(1, -1).trim());
}

test("a JSON file created by bash folds after six wrapped rows and expands in full", async () => {
	const content = JSON.stringify({ data: "x".repeat(65_000), tail: "done" });
	const access = new BashRunAccess();
	access.change({ path: "dump.json", after: Buffer.from(content) });
	const [change] = fileChangeCalls("dump", "bash", await access.details());
	expect(change?.name).toBe("write");
	const call = fileChangeToolCall(change!);

	const rows = writeBody(call);
	expect(rows).toHaveLength(7);
	expect(rows[0]).toContain('{"data":');
	expect(rows.at(-1)).toMatch(/….*Expand/);
	expect(rows.join("")).not.toContain("done");

	call.setExpanded(true);
	expect(writeBody(call).join("")).toBe(`1 ${content}`);
});

test("a streaming write keeps the last twelve wrapped rows in order", () => {
	const segments = Array.from("abcdefghijklmn", letter => letter.repeat(32));
	const call = new ToolCall({
		id: "stream",
		name: "write",
		presenter: writePresenter,
		args: { path: "out.txt", content: segments.join("") },
	});

	const rows = writeBody(call, 40);
	expect(rows).toHaveLength(13);
	expect(rows[0]).toContain("…");
	expect(rows.slice(1)).toEqual(segments.slice(-12));

	call.setExpanded(true);
	expect(writeBody(call, 40)).toHaveLength(segments.length);
});

test("a six-row write has no fold marker and counts only fully hidden lines when it grows", () => {
	const content = ["x".repeat(48), "two", "three", "four", "five"].join("\n");
	const preview = (text: string) =>
		writeBody(toolCall({ name: "write", args: { path: "out.txt", content: text }, result: { content: [] } }), 40);
	const rows = preview(content);
	expect(rows).toHaveLength(6);
	expect(rows.at(-1)).toContain("five");
	expect(rows.join("")).not.toContain("…");
	// The click-title hint wraps onto a second row at this width.
	expect(preview(`${content}\nsix\nseven`).slice(6).join(" ")).toMatch(/… 2 more lines .*Expand/);
});

test("mixed broadcast receipts never count queued or revived messages as delivered", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "mixed",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Check this" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [],
			details: {
				message: {
					to: "all",
					receipts: [
						{ to: "Live", outcome: "injected" },
						{ to: "Later", outcome: "queued" },
						{ to: "Revived", outcome: "revived" },
						{ to: "Gone", outcome: "failed" },
					],
				},
			},
		},
		false,
	);
	const text = plainToolRows(call, env).join("\n");
	expect(text).toContain("send");
	expect(text).toContain("delivered");
	expect(text).toContain("queued");
	expect(text).toContain("revived");
	expect(text).not.toContain("3 delivered");
});

test("internal updates retain their label and result when opened through the terminal", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	for (const [path, label] of [
		["stash://synthetic", "stash update"],
		["agent://Worker/model", "agent control"],
	]) {
		const call = new ToolCall({
			id: path!,
			name: "write",
			presenter: writePresenter,
			args: { path, content: "SAFE_CONTROL_VALUE" },
		});
		call.setExpanded(true);
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text: "SAFE_CONTROL_RESULT" }] }, false);
		const text = plainToolRows(call, env).join("\n");
		expect(text).toContain(label!);
		expect(text).toContain("SAFE_CONTROL_VALUE");
		expect(text).toContain("SAFE_CONTROL_RESULT");
		expect(text).not.toContain("send");
	}
});

test("streamed sends keep bounded message previews through receipts and manual folds", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({ id: "stream-message", name: "write", presenter: writePresenter });
	call.setPresentation("concise");
	call.updateArgs({ path: "agent://Review" });
	expect(call.facts.presentation()).toBe("concise");
	call.updateArgs({
		path: "agent://Reviewer",
		content: `FIRST ${"wide ".repeat(100)}\nSECOND\nTHIRD\nLAST`,
		i: "Checking findings",
	});
	expect(call.facts.presentation()).toBe("full");
	const text = () => plainToolRows(call, env).join("\n");
	expect(text()).toContain("send ➤ Reviewer pending");
	expect(text()).toContain("FIRST");
	expect(text()).not.toContain("LAST");
	expect(text()).toContain("Checking findings");
	call.setExecutionStarted();
	call.updateResult(
		{ content: [], details: { message: { receipts: [{ to: "Reviewer", outcome: "queued" }] } } },
		true,
	);
	expect(text()).toContain("pending");
	expect(text()).not.toContain("queued");
	call.updateResult(
		{ content: [], details: { message: { receipts: [{ to: "Reviewer", outcome: "queued" }] } } },
		false,
	);
	expect(text()).toContain("queued");
	expect(text()).not.toContain("delivered");
	call.toggle(false);
	expect(text()).toContain("LAST");
	expect(text()).toContain("Checking findings");
	expect(text().split("Checking findings")).toHaveLength(2);
	call.toggle(true);
	expect(text()).not.toContain("LAST");
	expect(text()).toContain("FIRST");
	call.setExpanded(true);
	expect(text()).toContain("LAST");
	call.setExpanded(false);
	expect(text()).not.toContain("LAST");
});

test("failed sends retain the full body and error evidence when expanded", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "failed-message",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "one\ntwo\nthree\nLAST_BODY" },
	});
	call.setPresentation("concise");
	call.setExecutionStarted();
	call.updateResult(
		{ isError: true, content: [{ type: "text", text: `FAILURE ${"details ".repeat(60)}LAST_ERROR` }] },
		false,
	);
	expect(plainToolRows(call, env).join("\n")).toContain("send ➤ Reviewer failed");
	call.toggle(false);
	const expanded = plainToolRows(call, env).join("\n");
	expect(expanded).toContain("LAST_BODY");
	expect(expanded).toContain("LAST_ERROR");
});

test("sent intents use the same safe brief label as received cards without exposing disabled bodies", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({
		id: "intent-message",
		name: "write",
		presenter: writePresenter,
		args: {
			path: "agent://Reviewer",
			content: "BODY_ONLY\n\n  preserved indentation",
			i: "Review\tfiles\u001b[31m\nsafely: private implementation detail",
		},
	});
	call.setRenderContext({ ircPreview: false });
	const text = () => plainToolRows(call, env).join("\n");
	expect(text()).toContain("files safely");
	expect(text()).not.toContain("BODY_ONLY");
	expect(text()).not.toContain("private implementation detail");
	expect(text()).not.toMatch(/[\t\u001b]/);
	call.toggle(false);
	const opened = text();
	expect(opened.split("files safely")).toHaveLength(2);
	expect(opened.indexOf("files safely")).toBeLessThan(opened.indexOf("BODY_ONLY"));
	expect(opened).toContain("  preserved indentation");
});
