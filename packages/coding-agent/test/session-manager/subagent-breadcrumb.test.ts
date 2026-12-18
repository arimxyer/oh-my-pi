import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DraftStash, savedDraftContent } from "@oh-my-pi/pi-coding-agent/session/draft-stash";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { getConfigRootDir, getTerminalSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

import { makeAssistantMessage } from "./helpers";

/** Synchronously seed the per-terminal breadcrumb (write is otherwise fire-and-forget). */
function writeBreadcrumb(cwd: string, sessionFile: string): void {
	const terminalId = getTerminalId();
	if (!terminalId) throw new Error("Expected a terminal id for breadcrumb test");
	fs.mkdirSync(getTerminalSessionsDir(), { recursive: true });
	fs.writeFileSync(path.join(getTerminalSessionsDir(), terminalId), `${cwd}\n${sessionFile}\n`);
}

async function writeSession(session: SessionManager, content: string): Promise<void> {
	session.appendMessage({ role: "user", content, timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	await session.close();
}

describe("SessionManager terminal breadcrumbs", () => {
	let testAgentDir: string;
	let cwd: string;
	let mainFile: string;
	let subFile: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalTmuxPane = process.env.TMUX_PANE;

	beforeEach(async () => {
		// Deterministic, non-TTY terminal id so breadcrumb read/write is stable.
		process.env.TMUX_PANE = "%subagent-breadcrumb-test";
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-subagent-crumb-"));
		setAgentDir(testAgentDir);
		cwd = path.join(testAgentDir, "project");
		fs.mkdirSync(cwd, { recursive: true });

		const main = SessionManager.create(cwd);
		mainFile = main.getSessionFile()!;
		await writeSession(main, "main work");
		writeBreadcrumb(cwd, mainFile);
		// Subagent sessions live in `<parent>/<id>.jsonl`, open in the parent's TTY, and rely on suppression.
		const artifactsDir = mainFile.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsDir, { recursive: true });
		subFile = path.join(artifactsDir, "Worker.jsonl");
		const sub = await SessionManager.open(subFile, undefined, undefined, {
			initialCwd: path.dirname(mainFile),
			suppressBreadcrumb: true,
			parentSession: mainFile,
		});
		await writeSession(sub, "subagent work");
	});

	afterEach(async () => {
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(testAgentDir, { recursive: true, force: true });
	});

	it("keeps --continue on the parent, recovering a stale breadcrumb inside a subagent artifacts dir", async () => {
		expect((await readTerminalBreadcrumbEntry())?.sessionFile).toBe(mainFile);
		for (const crumb of [mainFile, subFile]) {
			writeBreadcrumb(cwd, crumb);
			const resumed = await SessionManager.continueRecent(cwd);
			const dump = JSON.stringify(resumed.getEntries());
			await resumed.close();
			expect(resumed.getSessionFile()).toBe(path.resolve(mainFile));
			expect(dump).toContain("main work");
			expect(dump).not.toContain("subagent work");
		}
	});

	it.each([
		["fork", false],
		["branch", false],
		["rewind", false],
		["fork", true],
		["branch", true],
		["rewind", true],
	] as const)("publishes a user %s breadcrumb only after commit, with write failure %s", async (kind, fail) => {
		const storage = new FileSessionStorage();
		const session = await SessionManager.open(mainFile, undefined, storage);
		const store = new DraftStash(session);
		const saved = await store.save(savedDraftContent(["draft kept through the fork"]));
		await session.flush();
		const first = session.getEntriesView().find(entry => entry.type === "message" && entry.message.role === "user")!;
		const terminalId = getTerminalId()!;
		const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId);
		const oldBreadcrumb = await Bun.file(breadcrumbFile).text();
		const sourceText = await Bun.file(mainFile).text();
		expect((await readTerminalBreadcrumbEntry())?.fresh).toBe(false);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const write = storage.writeTextAtomic.bind(storage);
		const publish = spyOn(storage, "writeTextAtomic").mockImplementation(async (file, text, options) => {
			entered.resolve();
			await release.promise;
			if (fail) throw new Error("fork publication failed");
			await write(file, text, options);
		});
		let destination: string | undefined;
		try {
			const operation =
				kind === "fork" ? session.fork() : session.createUserBranchedSession(kind === "rewind" ? null : first.id);
			const completed = operation.then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error }),
			);
			try {
				await entered.promise;
				destination = session.getSessionFile()!;
				expect(destination).not.toBe(mainFile);
				expect(await Bun.file(destination).exists()).toBe(false);
				expect(await Bun.file(breadcrumbFile).text()).toBe(oldBreadcrumb);
			} finally {
				release.resolve();
			}
			const outcome = await completed;
			if (fail) {
				expect(outcome.ok).toBe(false);
				if (!outcome.ok) expect(outcome.error).toMatchObject({ message: "fork publication failed" });
			} else if (!outcome.ok) throw outcome.error;
			if (fail) {
				expect(session.getSessionFile()).toBe(mainFile);
				expect(await Bun.file(breadcrumbFile).text()).toBe(oldBreadcrumb);
				expect(await Bun.file(mainFile).text()).toBe(sourceText);
				expect(await Bun.file(destination!).exists()).toBe(false);
			} else {
				expect(await readTerminalBreadcrumbEntry()).toMatchObject({
					sessionFile: destination,
					exists: true,
					fresh: false,
				});
			}
			expect(new DraftStash(session).list()).toEqual([saved]);
		} finally {
			publish.mockRestore();
			await session.close();
		}
		const resumed = await SessionManager.continueRecent(cwd);
		try {
			expect(resumed.getSessionFile()).toBe(fail ? mainFile : destination);
			expect(new DraftStash(resumed).list()).toEqual([saved]);
			if (!fail && kind === "rewind") expect(resumed.buildSessionContext().messages).toEqual([]);
			else expect(resumed.buildSessionContext().messages[0]).toMatchObject({ role: "user", content: "main work" });
		} finally {
			await resumed.close();
		}
	});

	it.each(["fork", "branch", "rewind"] as const)(
		"preserves breadcrumb suppression after a successful user %s",
		async kind => {
			const session = await SessionManager.open(subFile, undefined, undefined, { suppressBreadcrumb: true });
			const first = session
				.getEntriesView()
				.find(entry => entry.type === "message" && entry.message.role === "user")!;
			const breadcrumbFile = path.join(getTerminalSessionsDir(), getTerminalId()!);
			const oldBreadcrumb = await Bun.file(breadcrumbFile).text();
			try {
				if (kind === "fork") await session.fork();
				else await session.createUserBranchedSession(kind === "rewind" ? null : first.id);
				expect(session.getSessionFile()).not.toBe(subFile);
				expect(await Bun.file(session.getSessionFile()!).exists()).toBe(true);
				expect(await Bun.file(breadcrumbFile).text()).toBe(oldBreadcrumb);
			} finally {
				await session.close();
			}
		},
	);

	it("records the parent only when opening a fresh child, omitting it when there is none", async () => {
		expect(JSON.parse((await Bun.file(subFile).text()).split("\n")[1]).parentSession).toBe(mainFile);
		const resumed = await SessionManager.open(subFile, undefined, undefined, { parentSession: `${mainFile}.x` });
		const orphanFile = path.join(testAgentDir, "orphan.jsonl");
		const orphan = await SessionManager.open(orphanFile, undefined, undefined, { initialCwd: cwd });
		await Promise.all([resumed.close(), orphan.close()]);
		expect(resumed.getHeader()?.parentSession).toBe(mainFile);
		expect(orphan.getHeader()?.parentSession).toBeUndefined();
	});
});
