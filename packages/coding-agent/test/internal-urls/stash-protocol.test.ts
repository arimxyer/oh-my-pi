import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { EditTool } from "../../src/edit";
import { InternalUrlRouter, sessionResolveContext } from "../../src/internal-urls";
import { getInternalUrlSuggestions } from "../../src/internal-urls/completion";
import { InternalUrlFilesystem } from "../../src/internal-urls/url-filesystem";
import { InputController } from "../../src/modes/controllers/input-controller";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { SecretObfuscator } from "../../src/secrets/obfuscator";
import { DraftStash, savedDraftContent } from "../../src/session/draft-stash";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { GrepTool } from "../../src/tools/grep";
import { ReadTool } from "../../src/tools/read";
import { WriteTool } from "../../src/tools/write";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { createInputContext } from "../helpers/tcodingagen16";
import { readText as toolText } from "../helpers/ucodingagen8";

const theme = currentTheme();
beforeAll(async () => {
	await Settings.init({ inMemory: true });
});
afterAll(() => setCurrentTheme(theme));

let kit: LeanSessionKit | undefined;
afterEach(async () => {
	if (kit) await kit[Symbol.asyncDispose]();
	kit = undefined;
});

function caller(manager: SessionManager): ToolSession {
	return {
		cwd: manager.getCwd(),
		hasUI: false,
		enableLsp: false,
		settings: Settings.isolated({ "edit.mode": "replace", "edit.enforceSeenLines": false }),
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionId: () => manager.getSessionId(),
		getSessionSpawns: () => "*",
		sessionManager: manager,
		getSavedDrafts: id => (id === manager.getSessionId() ? new DraftStash(manager).list() : undefined),
	};
}

const router = () => InternalUrlRouter.instance();
const read = async (session: ToolSession, target: string) =>
	toolText(await new ReadTool(session).execute("stash-read", { path: target }));

describe("stash:// caller-bound unsent drafts", () => {
	it("keeps full multiline text and masked chip metadata separate from bounded index previews", async () => {
		const manager = SessionManager.inMemory();
		const stash = new DraftStash(manager);
		const obfuscator = new SecretObfuscator([], "stash-uri-test");
		obfuscator.registerNamedSecret("deploy", "never-reveal-this-value");
		const body = `first line\n\n${"long draft ".repeat(25)}\nlast line `;
		const draft = await stash.save(
			savedDraftContent(
				[
					body,
					{ type: "secret", id: "deploy" },
					{
						type: "paste",
						n: 1,
						content: ["\nnested line\n", { type: "secret", id: "", ephemeral: true, ref: "ABCD1234" }],
					},
					{ type: "mention", category: "file", label: "source", url: "local://source.ts" },
					{ type: "skill", name: "review", path: "/synthetic/review/SKILL.md" },
					{ type: "model", selector: "fast", name: "Fast" },
					{ type: "image", n: 1, dims: { w: 2, h: 1 }, link: "/synthetic/image.png" },
				],
				[{ type: "image", mimeType: "image/png", data: "QllURVMtTk9ULVRFWFQ=" }],
				["/synthetic/image.png"],
				obfuscator,
			),
		);
		const newest = await stash.save(savedDraftContent(["newest draft"]));
		const session = caller(manager);
		const before = manager.getEntries().length;
		const index = await read(session, "stash://");
		expect(index.indexOf(newest.id)).toBeLessThan(index.indexOf(draft.id));
		expect(index).toContain(new Date(draft.createdAt).toISOString());
		expect(index).not.toContain("last line");
		const selected = await read(session, `stash://${draft.id}:raw`);
		expect(selected).toContain(`${body}@s:deploy\nnested line\nlocal://source.ts/skill:review^fast`);
		expect(selected).toContain('"ref":"ABCD1234"');
		expect(selected).toContain('"mimeType":"image/png"');
		expect(selected).toContain('"dims":{"w":2,"h":1}');
		expect(selected).toContain('"link":"/synthetic/image.png"');
		expect(selected).not.toContain("QllURVMtTk9ULVRFWFQ=");
		expect(selected).not.toContain("never-reveal-this-value");
		expect(manager.getEntries()).toHaveLength(before);
		expect(stash.list()).toEqual([newest, draft]);
		expect(manager.buildSessionContext().messages).toEqual([]);
	});

	it("isolates real nonpersistent SDK main and child sessions, including reused tools after session switches", async () => {
		kit = new LeanSessionKit("@stash-uri-sdk-");
		const owner = SessionManager.inMemory(kit.dir.path());
		const other = SessionManager.inMemory(kit.dir.path());
		const a = await new DraftStash(owner).save(savedDraftContent(["only-owner-A\nsecond line\nthird line"]));
		const b = await new DraftStash(other).save(savedDraftContent(["only-child-B"]));
		const main = await kit.start({
			sessionManager: owner,
			toolNames: ["read"],
			agentRegistry: new AgentRegistry(),
			bindProcessState: false,
		});
		const child = await kit.start({
			sessionManager: other,
			toolNames: ["read"],
			taskDepth: 1,
			parentAgentId: "Main",
			parentTaskPrefix: "Worker",
			agentRegistry: new AgentRegistry(),
			bindProcessState: false,
		});
		const mainRead = main.getToolByName("read")!;
		const childRead = child.getToolByName("read")!;
		expect(owner.getSessionFile()).toBeUndefined();
		expect(toolText(await mainRead.execute("main-index", { path: "stash://" }))).toContain(a.id);
		expect(toolText(await childRead.execute("child-index", { path: "stash://" }))).toContain(b.id);
		await expect(childRead.execute("no-parent", { path: `stash://${a.id}` })).rejects.toThrow(
			"not found in the calling session",
		);
		await expect(mainRead.execute("no-child", { path: `stash://${b.id}` })).rejects.toThrow(
			"not found in the calling session",
		);
		const lines = toolText(await mainRead.execute("range", { path: `stash://${a.id}:raw:6-7` }));
		expect(lines).toBe("second line\nthird line\n");
		await owner.newSession();
		expect(toolText(await mainRead.execute("switched", { path: "stash://" }))).toContain("No saved drafts");
		await expect(mainRead.execute("stale", { path: `stash://${a.id}` })).rejects.toThrow(
			"not found in the calling session",
		);
	});

	it("rejects shared-owner advisor identities without falling back to a parent or caller file", async () => {
		const owner = SessionManager.inMemory();
		await new DraftStash(owner).save(savedDraftContent(["private main draft"]));
		const main = caller(owner);
		const advisor = {
			...main,
			getSessionId: () => `${owner.getSessionId()}-advisor`,
			getSavedDrafts: () => new DraftStash(owner).list(),
		};
		await expect(read(advisor, "stash://")).rejects.toThrow("Stash unavailable");
		expect(await router().complete("stash", "", sessionResolveContext(advisor))).toEqual([]);
		await expect(
			router().resolve("stash://", { sessionId: owner.getSessionId(), sessionFile: "/not-a-session.jsonl" }),
		).rejects.toThrow("Stash unavailable");
	});

	it("reads resumed projection entries and hides removed drafts from reads and completion", async () => {
		kit = new LeanSessionKit("@stash-uri-resume-");
		const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"));
		const store = new DraftStash(manager);
		const kept = await store.save(savedDraftContent(["kept across resume"]));
		const removed = await store.save(savedDraftContent(["removed before resume"]));
		await store.remove(removed.id);
		const file = manager.getSessionFile()!;
		await manager.close();
		const resumed = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
		try {
			const session = caller(resumed);
			expect(await read(session, `stash://${kept.id}`)).toContain("kept across resume");
			await expect(read(session, `stash://${removed.id}`)).rejects.toThrow("not found in the calling session");
			expect(
				(await router().complete("stash", "", sessionResolveContext(session)))?.map(item => item.value),
			).toEqual([kept.id]);
			const result = await new GrepTool(session).execute("search-stash", {
				pattern: "kept across resume",
				path: `stash://${kept.id}`,
			});
			expect(toolText(result)).toContain("kept across resume");
		} finally {
			await resumed.close();
		}
	});

	it("binds prompt completion to the local owner and excludes viewed children and guests", async () => {
		kit = new LeanSessionKit("@stash-uri-completion-");
		const manager = SessionManager.inMemory(kit.dir.path());
		const t = createInputContext({ ctx: { sessionManager: manager }, session: { sessionManager: manager } });
		const saved = await new DraftStash(manager).save(savedDraftContent(["private preview not in completion"]));
		const input = new InputController(t.ctx);
		const provider = input.createAutocompleteProvider([], kit.dir.path());
		const suggest = () => provider.getSuggestions(["stash://"], 0, 8);
		const suggestions = await suggest();
		expect(suggestions?.items.map(item => item.value)).toEqual([`stash://${saved.id}`]);
		expect(JSON.stringify(suggestions)).not.toContain("private preview");
		const originalView = t.fn.viewSession;
		t.fn.viewSession = { ...originalView };
		expect(await suggest()).toBeNull();
		// Tool reads do not consult the host's viewed session.
		expect(await read(caller(manager), `stash://${saved.id}`)).toContain("private preview not in completion");
		t.fn.viewSession = originalView;
		Object.defineProperty(t.ctx, "collabGuest", { value: {}, configurable: true });
		expect(await suggest()).toBeNull();
		Object.defineProperty(t.ctx, "collabGuest", { value: undefined, configurable: true });
		await manager.newSession();
		expect(await suggest()).toBeNull();
		expect(await getInternalUrlSuggestions("stash://")).toBeNull();
	});

	it("distinguishes empty, missing, unavailable, and malformed resources", async () => {
		const session = caller(SessionManager.inMemory());
		expect(await read(session, "stash://")).toContain("No saved drafts in the calling session");
		await expect(read(session, "stash://00000000-0000-0000-0000-000000000000")).rejects.toThrow(
			"Saved draft not found",
		);
		await expect(router().resolve("stash://")).rejects.toThrow("Stash unavailable");
		for (const target of [
			"stash://other-session/draft",
			"stash:///",
			"stash://?session=x",
			"stash://?",
			"stash://#",
			"stash://bad-id",
			"stash://user@host",
			"stash://00000000-0000-0000-0000-000000000000/../",
		]) {
			await expect(router().resolve(target, sessionResolveContext(session))).rejects.toThrow("Invalid stash URL");
		}
	});

	it("refuses write, edit, and binary filesystem mutation without changing saved drafts", async () => {
		const manager = SessionManager.inMemory();
		const store = new DraftStash(manager);
		const saved = await store.save(savedDraftContent(["leave me untouched"]));
		const session = caller(manager);
		const target = `stash://${saved.id}`;
		const count = manager.getEntries().length;
		expect(new WriteTool(session).approval({ path: target, content: "changed" })).toMatchObject({ policy: "deny" });
		await expect(new WriteTool(session).execute("write-stash", { path: target, content: "changed" })).rejects.toThrow(
			"read-only",
		);
		const edited = await new EditTool(session, "replace").execute("edit-stash", {
			path: target,
			old_string: "untouched",
			new_string: "changed",
		});
		expect(edited.isError).toBe(true);
		const fs = new InternalUrlFilesystem({ tier: "exec", context: sessionResolveContext(session) });
		const open = { read: false, write: true, append: false, truncate: true, create: true, createNew: false };
		for (const request of [
			{ op: ShellFsOp.Open, path: target, open },
			{ op: ShellFsOp.RemoveFile, path: target },
			{ op: ShellFsOp.Rename, path: target, target: "stash://other" },
		]) {
			expect((await fs.handle(request)).error?.code).toBe("EROFS");
		}
		expect(manager.getEntries()).toHaveLength(count);
		expect(store.list()).toEqual([saved]);
	});
});
