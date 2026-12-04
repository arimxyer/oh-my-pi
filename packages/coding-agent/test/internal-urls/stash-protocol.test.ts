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
import { MemorySessionStorage, type WriteTextAtomicOptions } from "../../src/session/session-storage";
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
		mutateSavedDrafts: (id, ids, validate) =>
			new DraftStash(manager).removeMany(ids, () => {
				validate();
				if (id !== manager.getSessionId()) throw new Error("Stash unavailable");
			}),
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

	it("rejects invalid actions, edit, and binary filesystem mutation without changing saved drafts", async () => {
		const manager = SessionManager.inMemory();
		const store = new DraftStash(manager);
		const saved = await store.save(savedDraftContent(["leave me untouched"]));
		const session = caller(manager);
		const target = `stash://${saved.id}`;
		const count = manager.getEntries().length;
		expect(new WriteTool(session).approval({ path: target, content: '{"action":"take"}' })).toBe("exec");
		await expect(
			new WriteTool(session).execute("write-stash", { path: target, content: '{"action":"changed"}' }),
		).rejects.toThrow("Use");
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
	it("takes through real SDK WriteTool, keeps reads passive, and removes without returning contents", async () => {
		kit = new LeanSessionKit("@stash-mutate-sdk-");
		const manager = SessionManager.inMemory(kit.dir.path());
		const store = new DraftStash(manager);
		const saved = await store.save(
			savedDraftContent(
				[
					"full synthetic draft\nsecond line ",
					{ type: "secret", id: "", ref: "BATCH123", ephemeral: true },
					{ type: "image", n: 1 },
				],
				[{ type: "image", mimeType: "image/png", data: "Tk8tQllURVM=" }],
			),
		);
		const removed = await store.save(savedDraftContent(["do-not-return-remove-content"]));
		const sdk = await kit.start({
			sessionManager: manager,
			toolNames: ["read", "write"],
			agentRegistry: new AgentRegistry(),
			bindProcessState: false,
		});
		const reader = sdk.getToolByName("read")!;
		const writer = sdk.getToolByName("write")!;
		const childManager = SessionManager.inMemory(kit.dir.path());
		const child = await kit.start({
			sessionManager: childManager,
			toolNames: ["write"],
			taskDepth: 1,
			parentAgentId: "Main",
			parentTaskPrefix: "Worker",
			agentRegistry: new AgentRegistry(),
			bindProcessState: false,
		});
		await expect(
			child.getToolByName("write")!.execute("deny-parent", {
				path: `stash://${saved.id}`,
				content: '{"action":"take"}',
			}),
		).rejects.toThrow("not found");
		expect(toolText(await reader.execute("passive-read", { path: `stash://${saved.id}:raw` }))).toContain(
			"second line",
		);
		expect(store.list()).toHaveLength(2);
		const taken = toolText(
			await writer.execute("explicit-take", { path: `stash://${saved.id}`, content: '{"action":"take"}' }),
		);
		expect(taken).toContain("full synthetic draft\nsecond line");
		expect(taken).toContain('"ref":"BATCH123"');
		expect(taken).toContain('"mimeType":"image/png"');
		expect(taken).not.toContain("Tk8tQllURVM=");
		expect(store.list()).toEqual([removed]);
		await expect(reader.execute("taken-read", { path: `stash://${saved.id}` })).rejects.toThrow("not found");
		const result = toolText(
			await writer.execute("explicit-remove", { path: `stash://${removed.id}`, content: '{"action":"remove"}' }),
		);
		expect(result).not.toContain("do-not-return-remove-content");
		expect(store.list()).toEqual([]);
	});

	it("rejects whole missing or duplicate batches and serializes concurrent takes", async () => {
		const manager = SessionManager.inMemory();
		const store = new DraftStash(manager);
		const a = await store.save(savedDraftContent(["A"]));
		const b = await store.save(savedDraftContent(["B"]));
		const session = caller(manager);
		const writer = new WriteTool(session);
		for (const ids of [
			[a.id, "00000000-0000-0000-0000-000000000000"],
			[a.id, a.id],
		]) {
			await expect(
				writer.execute("invalid-batch", { path: "stash://", content: JSON.stringify({ action: "take", ids }) }),
			).rejects.toThrow();
			expect(store.list()).toEqual([b, a]);
		}
		const results = await Promise.allSettled(
			[1, 2].map(n =>
				writer.execute(`race-${n}`, {
					path: "stash://",
					content: JSON.stringify({ action: "take", ids: [a.id, b.id] }),
				}),
			),
		);
		expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
		expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
		expect(store.list()).toEqual([]);
	});

	it("rechecks caller identity inside the lock and denies advisor and missing mutation access", async () => {
		const manager = SessionManager.inMemory();
		const store = new DraftStash(manager);
		const saved = await store.save(savedDraftContent(["keep private"]));
		const session = caller(manager);
		const target = `stash://${saved.id}`;
		const action = '{"action":"take"}';
		const advisor = { ...session, getSessionId: () => "advisor" };
		await expect(new WriteTool(advisor).execute("advisor", { path: target, content: action })).rejects.toThrow(
			"Stash unavailable",
		);
		const unavailable = { ...session, mutateSavedDrafts: undefined };
		await expect(new WriteTool(unavailable).execute("missing", { path: target, content: action })).rejects.toThrow(
			"Stash unavailable",
		);
		session.mutateSavedDrafts = (_id, ids, validate) => {
			session.getSessionId = () => "changed";
			return store.removeMany(ids, validate);
		};
		await expect(new WriteTool(session).execute("changed", { path: target, content: action })).rejects.toThrow(
			"Stash unavailable",
		);
		expect(store.list()).toEqual([saved]);
	});
	it("rolls back every batch removal if publishing fails", async () => {
		kit = new LeanSessionKit("@stash-mutate-failure-");
		class FailingStorage extends MemorySessionStorage {
			failNext = false;
			override async writeTextAtomic(
				file: string,
				content: string,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (this.failNext) {
					this.failNext = false;
					throw new Error("synthetic publication failure");
				}
				await super.writeTextAtomic(file, content, options);
			}
		}
		const storage = new FailingStorage();
		const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"), storage);
		await manager.ensureOnDisk();
		try {
			const store = new DraftStash(manager);
			const a = await store.save(savedDraftContent(["first durable"]));
			const b = await store.save(savedDraftContent(["second durable"]));
			storage.failNext = true;
			await expect(
				new WriteTool(caller(manager)).execute("failed-take", {
					path: "stash://",
					content: JSON.stringify({ action: "take", ids: [a.id, b.id] }),
				}),
			).rejects.toThrow("synthetic publication failure");
			expect(store.list()).toEqual([b, a]);
			const reopened = await SessionManager.open(manager.getSessionFile()!, undefined, storage, {
				suppressBreadcrumb: true,
			});
			try {
				expect(new DraftStash(reopened).list()).toEqual([b, a]);
			} finally {
				await reopened.close();
			}
		} finally {
			await manager.close();
		}
	});
});
