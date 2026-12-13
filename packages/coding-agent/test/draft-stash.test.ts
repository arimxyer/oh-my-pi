import { describe, expect, it, vi } from "bun:test";
import type { AgentSession } from "../src/session/agent-session";
import type { InteractiveSelectorDialogOptions } from "../src/modes/types";
import * as path from "node:path";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { ExtensionUISelectItem } from "../src/extensibility/extensions/types";
import { InputController } from "../src/modes/controllers/input-controller";
import { StashController } from "../src/modes/controllers/stash-controller";
import { cfgStashDefaultRestoreMode } from "../src/modes/settings";
import { acceptPromptReceipt, copyPromptReceipt, splitPromptReceipt } from "../src/session/prompt-receipt";
import { stubTool, useSessionHarness, type SessionOptions } from "./helpers/agent-session-9";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { DraftStash, savedDraftContent, savedDraftPreview, type SavedDraftContent } from "../src/session/draft-stash";
import { SessionManager } from "../src/session/session-manager";
import { isEmptySession } from "../src/session/session-listing";
import { MemorySessionStorage, type WriteTextAtomicOptions } from "../src/session/session-storage";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { createInputContext, pngImage } from "./helpers/tcodingagen16";

const audio = {
	type: "audio",
	data: "c291bmQ=",
	mimeType: "audio/pcm",
	format: { type: "pcm_s16le", sampleRate: 16000 },
	durationSeconds: 1.25,
	sourcePath: "/tmp/voice.pcm",
} as const;

const dirs = useTempAgentDir("omp-draft-stash-");

function harness(manager = SessionManager.inMemory()) {
	const picker = vi.fn(
		async (
			_title: string,
			_items: ExtensionUISelectItem[],
			_options?: InteractiveSelectorDialogOptions,
		): Promise<string | undefined> => undefined,
	);
	const t = createInputContext({
		ctx: { sessionManager: manager, showHookSelector: picker },
		session: { obfuscator: undefined as SecretObfuscator | undefined },
	});
	const stash = new StashController(t.ctx);
	t.ctx.stashDraft = () => stash.shortcut();
	t.ctx.handleStashCommand = (args, input) => stash.command(args, input);
	return { ...t, stash, picker, manager, saved: () => new DraftStash(t.ctx.sessionManager).list() };
}

class HeldStorage extends MemorySessionStorage {
	pause?: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
	failNext = false;

	override async writeTextAtomic(file: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		const pause = this.pause;
		this.pause = undefined;
		if (pause) {
			pause.entered.resolve();
			await pause.release.promise;
		}
		if (this.failNext) {
			this.failNext = false;
			throw new Error("stash storage unavailable");
		}
		await super.writeTextAtomic(file, content, options);
	}
}

describe("unsent session draft stash", () => {
	it("reopens rich drafts and attachments without sending, and keeps an empty session resumable", async () => {
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"));
		const t = harness(manager);
		const secret = { type: "secret", id: "deploy" } as const;
		const rich = [
			"review ",
			{ type: "mention", category: "file", label: "source", url: "local://source.ts" },
			{ type: "skill", name: "review", path: "/tmp/review/SKILL.md" },
			{ type: "model", name: "Fast", selector: "fast" },
			{ type: "paste", n: 1, wrapped: true, content: ["block ", secret] },
			{ type: "image", n: 1, link: "/tmp/picture.png", dims: { w: 2, h: 1 } },
			{ type: "video", n: 2, link: "/tmp/movie.mp4", dims: { w: 3, h: 2 } },
			{ type: "audio", n: 1, link: "/tmp/voice.pcm" },
			" https://example.com/reference",
		] satisfies readonly RichTextPart[];
		const images = [pngImage("cGljdHVyZQ=="), pngImage("dmlkZW8=")];
		const links = ["/tmp/picture.png", "/tmp/movie.mp4"];
		t.editor.setRichText(rich, images, links, [audio], ["/tmp/voice.pcm"]);
		await t.stash.shortcut();
		expect(t.editor.richText()).toEqual([]);
		expect(t.addToHistory).not.toHaveBeenCalled();
		expect(manager.buildSessionContext().messages).toEqual([]);
		const file = manager.getSessionFile()!;
		await manager.close();
		const reopened = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
		try {
			const next = harness(reopened);
			const obfuscator = new SecretObfuscator([], "stash-test-key");
			obfuscator.registerNamedSecret("deploy", "private-value");
			next.session.obfuscator = obfuscator;
			const saved = next.saved()[0]!;
			expect(next.stash.sidebar()).toMatchObject({
				sessionId: reopened.getSessionId(),
				total: 1,
				previews: [{ id: saved.id, text: savedDraftPreview(saved) }],
			});
			await next.stash.restore(saved.id);
			expect(next.editor.richText()).toEqual(rich);
			expect(next.editor.pendingImages).toEqual(images);
			expect(next.editor.pendingImageLinks).toEqual(links);
			expect(next.editor.pendingAudios).toEqual([audio]);
			expect(next.editor.pendingAudioLinks).toEqual(["/tmp/voice.pcm"]);
			expect(next.saved()[0]?.id).toBe(saved.id);
			await next.stash.shortcut();
			expect(next.editor.richText()).toEqual([]);
			expect(next.saved()).toEqual([saved]);
			expect(reopened.buildSessionContext().messages).toEqual([]);
			const info = (await SessionManager.list(dirs.cwd, path.join(dirs.dir, "sessions"))).find(
				info => info.id === reopened.getSessionId(),
			);
			expect(info).toBeDefined();
			expect(isEmptySession(info!)).toBe(false);
		} finally {
			await reopened.close();
		}
	});

	it("auto-saves occupied input, keeps the restored copy, deletes selected items, and isolates session switches", async () => {
		const t = harness();
		t.editor.setText("first draft");
		await t.stash.shortcut();
		const first = t.saved()[0]!;
		t.editor.setText("second draft");
		await t.stash.restore(first.id);
		expect(t.editor.text()).toBe("first draft");
		expect(t.saved().map(savedDraftPreview)).toEqual(["second draft", "first draft"]);
		await t.stash.restore(first.id);
		expect(t.saved().map(savedDraftPreview)).toEqual(["second draft", "first draft"]);
		t.picker
			.mockImplementationOnce(async (_title, items) => {
				const first = items[0];
				return typeof first === "string" ? first : first?.label;
			})
			.mockResolvedValueOnce("3. Remove")
			.mockResolvedValueOnce(undefined);
		await t.stash.command("");
		expect(t.saved().map(savedDraftPreview)).toEqual(["first draft"]);
		const original = t.ctx.sessionManager;
		t.ctx.sessionManager = SessionManager.inMemory();
		expect(t.saved()).toEqual([]);
		t.ctx.sessionManager = original;
		expect(t.saved().map(savedDraftPreview)).toEqual(["first draft"]);
	});

	it("keeps occupied rich input and its attachments saved when a rewind replaces the composer", async () => {
		const t = harness();
		const content = savedDraftContent(["occupied ", { type: "image", n: 1 }], [pngImage()], ["/tmp/synthetic.png"]);
		t.editor.setRichText(content.richText, content.images, content.imageLinks);
		const originalRichText = t.editor.richText();
		await t.stash.preserveInput();
		await t.manager.createUserBranchedSession(null);
		t.editor.setText("selected prompt");
		expect(t.saved()).toMatchObject([content]);
		await t.stash.restore(t.saved()[0]!.id);
		expect(t.editor.richText()).toEqual(originalRichText);
		expect(content.images).toEqual(t.editor.pendingImages);
		expect(content.imageLinks).toEqual(t.editor.pendingImageLinks);
		expect(t.saved().map(savedDraftPreview)).toEqual(["selected prompt", savedDraftPreview(content)]);
	});

	it("reuses exact duplicate saves, keep/restash copies, and occupied drafts without changing their identity", async () => {
		for (const mode of ["keep", "once"] as const) {
			const t = harness();
			t.editor.setText("saved");
			await t.stash.shortcut();
			const original = t.saved()[0]!;
			await t.stash.command("save saved");
			await t.stash.restore(original.id, mode);
			await t.stash.shortcut();
			expect(t.editor.text()).toBe("");
			expect(t.saved()).toEqual([original]);
			t.editor.setText("different");
			await t.stash.shortcut();
			const other = t.saved()[0]!;
			await t.stash.restore(original.id, mode);
			await t.stash.restore(other.id, mode);
			expect(t.editor.text()).toBe("different");
			expect(t.saved()).toEqual([other, original]);
		}
	});

	it("compares rich content and every attachment field, with deduplication limited to the current session", async () => {
		const manager = SessionManager.inMemory();
		const store = new DraftStash(manager);
		const rich = [
			{ type: "paste", n: 1, content: "body" },
			{ type: "image", n: 1 },
		] as const;
		const content = savedDraftContent(rich, [pngImage()], ["/tmp/original.png"]);
		const original = await store.save(content);
		expect(await store.save(savedDraftContent(rich, [pngImage()], ["/tmp/original.png"]))).toBe(original);
		const variants = [
			savedDraftContent(["body", { type: "image", n: 1 }], [pngImage()], ["/tmp/original.png"]),
			savedDraftContent([...rich, " changed"], content.images, content.imageLinks),
			savedDraftContent(rich, [pngImage("bmV3")], content.imageLinks),
			savedDraftContent(rich, [{ ...pngImage(), mimeType: "image/jpeg" }], content.imageLinks),
			savedDraftContent(rich, content.images, ["/tmp/changed.png"]),
		];
		for (const variant of variants) {
			const saved = await store.save(variant);
			expect(saved.id).not.toBe(original.id);
			expect(await store.save(variant)).toBe(saved);
		}
		expect(store.list()).toHaveLength(variants.length + 1);
		const separate = new DraftStash(SessionManager.inMemory());
		const independent = await separate.save(content);
		expect(independent.id).not.toBe(original.id);
		expect(separate.list()).toEqual([independent]);
		expect(store.list()).toContain(original);
		await manager.newSession();
		await expect(store.save(content)).rejects.toThrow("The session changed");
		const next = new DraftStash(manager);
		const nextSaved = await next.save(content);
		expect(nextSaved.id).not.toBe(original.id);
		expect(next.list()).toEqual([nextSaved]);
	});

	it("serializes duplicate detection with concurrent publication and failed-save rollback", async () => {
		for (const failFirst of [false, true]) {
			const storage = new HeldStorage();
			const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "concurrent"), storage);
			await manager.ensureOnDisk();
			try {
				const content = savedDraftContent(["concurrent ", { type: "image", n: 1 }], [pngImage()]);
				const pause = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
				storage.pause = pause;
				const first = new DraftStash(manager).save(content).catch(error => {
					expect(error.message).toBe("stash storage unavailable");
					return undefined;
				});
				await pause.entered.promise;
				const second = new DraftStash(manager).save(content);
				storage.failNext = failFirst;
				pause.release.resolve();
				const [firstSaved, secondSaved] = await Promise.all([first, second]);
				if (failFirst) expect(firstSaved).toBeUndefined();
				else expect(firstSaved).toBe(secondSaved);
				expect(new DraftStash(manager).list()).toEqual([secondSaved]);
				expect(
					manager.getEntriesView().filter(entry => entry.type === "custom" && entry.customType === "draft-stash"),
				).toHaveLength(1);
				const reopened = await SessionManager.open(manager.getSessionFile()!, undefined, storage, {
					suppressBreadcrumb: true,
				});
				try {
					const store = new DraftStash(reopened);
					expect(store.list()).toEqual([secondSaved]);
					expect((await store.save(content)).id).toBe(secondSaved.id);
					expect(store.list()).toEqual([secondSaved]);
				} finally {
					await reopened.close();
				}
			} finally {
				await manager.close();
			}
		}
	});

	it.each(["fork", "branch", "earliest"] as const)(
		"carries only active rich drafts into an independent user %s, preserving identity and order",
		async kind => {
			const storage = new MemorySessionStorage();
			const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, kind), storage);
			try {
				const first = manager.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
				const store = new DraftStash(manager);
				await store.save(savedDraftContent(["older draft"]));
				const removed = await store.save(savedDraftContent(["removed private draft"]));
				manager.appendMessage({ role: "user", content: "later prompt", timestamp: 2 });
				await store.save(
					savedDraftContent(
						[
							"rich ",
							{ type: "paste", n: 1, content: "block" },
							{ type: "image", n: 1 },
							{ type: "audio", n: 1 },
						],
						[pngImage()],
						["/tmp/synthetic.png"],
						undefined,
						[audio],
						[undefined],
					),
				);
				await store.remove(removed.id);
				const expected = store.list();
				const sourceFile = manager.getSessionFile()!;
				const sourceId = manager.getSessionId();
				// Same-file tree navigation must not rewind private draft history.
				manager.branch(first);
				expect(store.list()).toEqual(expected);
				if (kind === "fork") await manager.fork();
				else await manager.createUserBranchedSession(kind === "earliest" ? null : first);
				expect(manager.getSessionId()).not.toBe(sourceId);
				const inherited = new DraftStash(manager);
				expect(inherited.list()).toEqual(expected);
				expect(JSON.stringify(manager.getEntriesView())).not.toContain("removed private draft");
				if (kind === "earliest") expect(manager.buildSessionContext().messages).toEqual([]);
				const destinationFile = manager.getSessionFile()!;
				await inherited.remove(expected[0]!.id);
				const source = await SessionManager.open(sourceFile, undefined, storage, { suppressBreadcrumb: true });
				const destination = await SessionManager.open(destinationFile, undefined, storage, {
					suppressBreadcrumb: true,
				});
				try {
					expect(new DraftStash(source).list()).toEqual(expected);
					expect(new DraftStash(destination).list()).toEqual(expected.slice(1));
				} finally {
					await source.close();
					await destination.close();
				}
				await manager.newSession();
				expect(new DraftStash(manager).list()).toEqual([]);
			} finally {
				await manager.close();
			}
		},
	);

	it.each([
		["forkFrom", false],
		["forkFrom", true],
		["persistCopy", false],
	] as const)(
		"copies %s with private-draft inheritance %s and strips excluded payloads from the copied journal",
		async (kind, inheritDrafts) => {
			const storage = new MemorySessionStorage();
			const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "privacy-source"), storage);
			try {
				manager.appendMessage({ role: "user", content: "before stash", timestamp: 1 });
				await new DraftStash(manager).save(savedDraftContent(["synthetic private draft"]));
				manager.appendMessage({ role: "user", content: "after stash", timestamp: 2 });
				const sessionDir = path.join(dirs.dir, `${kind}-${inheritDrafts}`);
				const copied =
					kind === "forkFrom"
						? await SessionManager.forkFrom(manager.getSessionFile()!, dirs.cwd, sessionDir, storage, {
								copyArtifacts: false,
								suppressBreadcrumb: true,
								...(inheritDrafts ? { inheritDrafts: true } : {}),
							})
						: await manager.persistCopy({ sessionDir, suppressBreadcrumb: true }, storage);
				try {
					expect(copied.buildSessionContext().messages).toMatchObject([
						{ role: "user", content: "before stash" },
						{ role: "user", content: "after stash" },
					]);
					if (inheritDrafts) expect(new DraftStash(copied).list()).toEqual(new DraftStash(manager).list());
					else {
						expect(new DraftStash(copied).list()).toEqual([]);
						expect(JSON.stringify(copied.getEntriesView())).not.toContain("synthetic private draft");
						expect(await storage.readText(copied.getSessionFile()!)).not.toContain("synthetic private draft");
					}
				} finally {
					await copied.close();
				}
			} finally {
				await manager.close();
			}
		},
	);

	it.each(["fork", "branch", "earliest"] as const)(
		"rolls a failed user %s back to its source and keeps draft mutations usable",
		async kind => {
			const storage = new HeldStorage();
			const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, `failed-${kind}`), storage);
			try {
				const first = manager.appendMessage({ role: "user", content: "source prompt", timestamp: 1 });
				const store = new DraftStash(manager);
				const saved = await store.save(savedDraftContent(["source draft"]));
				const sourceFile = manager.getSessionFile()!;
				const sourceId = manager.getSessionId();
				const sourceText = await storage.readText(sourceFile);
				storage.failNext = true;
				const transition =
					kind === "fork" ? manager.fork() : manager.createUserBranchedSession(kind === "earliest" ? null : first);
				await expect(transition).rejects.toThrow("stash storage unavailable");
				expect(manager.getSessionId()).toBe(sourceId);
				expect(manager.getSessionFile()).toBe(sourceFile);
				expect(store.list()).toEqual([saved]);
				expect(await storage.readText(sourceFile)).toBe(sourceText);
				await store.remove(saved.id);
				expect(store.list()).toEqual([]);
			} finally {
				await manager.close();
			}
		},
	);

	it("orders an active save before the fork snapshot and rejects a stale source removal after the fork", async () => {
		const storage = new HeldStorage();
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "fork-order"), storage);
		await manager.ensureOnDisk();
		try {
			manager.appendMessage({ role: "user", content: "source prompt", timestamp: 1 });
			const store = new DraftStash(manager);
			const pause = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			storage.pause = pause;
			const saving = store.save(savedDraftContent(["save before fork"]));
			await pause.entered.promise;
			const forking = manager.fork();
			const staleRemoval = saving.then(draft => store.remove(draft.id)).catch(error => error as Error);
			pause.release.resolve();
			const saved = await saving;
			await forking;
			expect(new DraftStash(manager).list()).toEqual([saved]);
			expect(await staleRemoval).toBeInstanceOf(Error);
		} finally {
			await manager.close();
		}
	});

	it("routes Enter and follow-up stash commands locally without hooks, history, messages, or model calls", async () => {
		const t = harness();
		const emitInput = vi.fn();
		t.session.extensionRunner = { hasHandlers: () => true, emitInput };
		const input = new InputController(t.ctx);
		input.setupEditorSubmitHandler();
		let dispatched: Promise<void> | undefined;
		t.ctx.handleStashCommand = (args, value) => {
			dispatched = t.stash.command(args, value);
			return dispatched;
		};
		t.editor.setRichText(["/stash save local only ", { type: "audio", n: 1 }], [], [], [audio], ["/tmp/voice.pcm"]);
		t.editor.submit();
		await dispatched;
		t.editor.setRichText(
			["/stash save follow-up local only ", { type: "audio", n: 1 }],
			[],
			[],
			[audio],
			["/tmp/follow-up.pcm"],
		);
		await input.handleFollowUp();
		expect(t.saved().map(savedDraftPreview)).toEqual(["follow-up local only", "local only"]);
		expect(t.saved().map(draft => draft.audios)).toEqual([[audio], [audio]]);
		expect(t.saved().map(draft => draft.audioLinks)).toEqual([["/tmp/follow-up.pcm"], ["/tmp/voice.pcm"]]);
		expect(t.editor.pendingAudios).toEqual([]);
		expect(t.editor.text()).toBe("");
		expect(emitInput).not.toHaveBeenCalled();
		expect(t.addToHistory).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.session.followUp).not.toHaveBeenCalled();
		expect(t.manager.buildSessionContext().messages).toEqual([]);
	});

	it("keeps newer typing during delayed save and cancels delayed restore without consuming saved copies", async () => {
		const storage = new HeldStorage();
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"), storage);
		await manager.ensureOnDisk();
		const t = harness(manager);
		try {
			t.editor.setText("save me");
			const saveGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			storage.pause = saveGate;
			const save = t.stash.shortcut();
			await saveGate.entered.promise;
			t.editor.setText("typed during save");
			saveGate.release.resolve();
			await save;
			expect(t.editor.text()).toBe("typed during save");
			const first = t.saved()[0]!;
			expect(savedDraftPreview(first)).toBe("save me");
			const restoreGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			storage.pause = restoreGate;
			const restore = t.stash.restore(first.id);
			await restoreGate.entered.promise;
			t.editor.setText("typed during restore");
			restoreGate.release.resolve();
			await restore;
			expect(t.editor.text()).toBe("typed during restore");
			expect(t.saved().map(savedDraftPreview)).toEqual(["typed during save", "save me"]);
			expect(t.fn.showWarning.mock.calls.at(-1)?.[0]).toContain("Restore cancelled");
		} finally {
			await manager.close();
		}
	});

	it("leaves the source input and saved list unchanged when save, occupied restore, or remove cannot persist", async () => {
		const storage = new HeldStorage();
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"), storage);
		await manager.ensureOnDisk();
		const t = harness(manager);
		try {
			t.editor.setText("safe input");
			storage.failNext = true;
			await t.stash.shortcut();
			expect(t.editor.text()).toBe("safe input");
			expect(t.saved()).toEqual([]);
			await t.stash.shortcut();
			const saved = t.saved()[0]!;
			t.editor.setText("do not replace");
			storage.failNext = true;
			await t.stash.restore(saved.id);
			expect(t.editor.text()).toBe("do not replace");
			expect(t.saved()).toEqual([saved]);
			storage.failNext = true;
			await expect(new DraftStash(manager).remove(saved.id)).rejects.toThrow("stash storage unavailable");
			expect(t.saved()).toEqual([saved]);
		} finally {
			await manager.close();
		}
	});

	it("waits for attachment loads and masks secrets without resolving their values; unavailable references cannot restore", async () => {
		const t = harness();
		const obfuscator = new SecretObfuscator([], "stash-test-key");
		obfuscator.registerNamedSecret("session-token", "private-value", { ephemeral: true, n: 1 });
		t.session.obfuscator = obfuscator;
		t.editor.setRichText(["use ", { type: "secret", id: "session-token", ephemeral: true, n: 1 }]);
		const load = t.editor.beginAttachment("video");
		const saving = t.stash.shortcut();
		expect(t.saved()).toEqual([]);
		load.land(pngImage("cHJldmlldw=="), { w: 4, h: 3 }, "/tmp/video.mp4");
		await saving;
		const selected = t.saved()[0]!;
		expect(selected.images).toMatchObject([pngImage("cHJldmlldw==")]);
		expect(selected.imageLinks).toEqual(["/tmp/video.mp4"]);
		expect(JSON.stringify(selected)).not.toContain("private-value");
		expect(savedDraftPreview(savedDraftContent("private-value", [], [], obfuscator))).not.toContain("private-value");
		expect(JSON.stringify(t.stash.sidebar())).not.toContain("private-value");
		expect(JSON.stringify(t.stash.sidebar())).not.toContain("cHJldmlldw==");
		await t.stash.restore(selected.id);
		expect(t.editor.pendingImages).toMatchObject([pngImage("cHJldmlldw==")]);
		expect(t.editor.pendingImageLinks).toEqual(["/tmp/video.mp4"]);
		expect(t.editor.richText()).toContainEqual(
			expect.objectContaining({
				type: "video",
				dims: { w: 4, h: 3 },
				link: "/tmp/video.mp4",
			}),
		);
		t.editor.clearDraft({ recall: false });
		obfuscator.removeNamedSecret("session-token");
		t.editor.setText("keep this");
		await t.stash.restore(selected.id);
		expect(t.editor.text()).toBe("keep this");
		expect(t.saved()).toEqual([selected]);
		expect(t.fn.showWarning.mock.calls.at(-1)?.[0]).toContain("secret that is unavailable");
		const cancelledLoad = t.editor.beginAttachment("image");
		const cancelled = t.stash.shortcut();
		t.editor.clearDraft({ recall: false });
		cancelledLoad.land(pngImage(), undefined, "/tmp/late.png");
		await cancelled;
		expect(t.saved()).toEqual([selected]);
	});

	it("keeps cached previews current across journal additions, atomic rollbacks, replacement tails, and reloads", async () => {
		const storage = new HeldStorage();
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "cache"), storage);
		await manager.ensureOnDisk();
		const t = harness(manager);
		try {
			t.editor.setText("durable");
			await t.stash.shortcut();
			const original = t.stash.sidebar();
			for (let i = 0; i < 20; i++) manager.appendCustomEntry("unrelated", { i });
			await manager.flush();
			expect(t.stash.sidebar()).toBe(original);
			for (const inspectRollback of [true, false]) {
				t.editor.setText("must roll back");
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				storage.pause = { entered, release };
				const saving = t.stash.shortcut();
				await entered.promise;
				expect(t.stash.sidebar().total).toBe(2);
				storage.failNext = true;
				release.resolve();
				await saving;
				if (inspectRollback) expect(t.stash.sidebar().previews.map(draft => draft.text)).toEqual(["durable"]);
			}
			t.editor.setText("replacement tail");
			await t.stash.shortcut();
			expect(t.stash.sidebar().previews.map(draft => draft.text)).toEqual(["replacement tail", "durable"]);
			const file = manager.getSessionFile()!;
			const reopened = await SessionManager.open(file, undefined, storage, {
				suppressBreadcrumb: true,
			});
			await new DraftStash(reopened).remove(t.saved()[0]!.id);
			await reopened.close();
			await manager.setSessionFile(file);
			expect(t.stash.sidebar().previews.map(draft => draft.text)).toEqual(["durable"]);
			await manager.newSession();
			expect(t.stash.sidebar().total).toBe(0);
			await manager.setSessionFile(file);
			expect(t.stash.sidebar().previews.map(draft => draft.text)).toEqual(["durable"]);
		} finally {
			await manager.close();
		}
	});

	it("shares the action menu, masks bounded summaries, and rejects stale or nonlocal sidebar actions", async () => {
		const t = harness();
		for (let i = 0; i < 4; i++) {
			t.editor.setText(`draft ${i}`);
			await t.stash.shortcut();
		}
		const snapshot = t.stash.sidebar();
		expect(snapshot.total).toBe(4);
		expect(snapshot.previews.map(draft => draft.text)).toEqual(["draft 3", "draft 2", "draft 1"]);
		const selected = snapshot.previews[0]!;
		t.editor.setText("occupied");
		t.picker.mockResolvedValueOnce("2. Restore and keep");
		await t.stash.open(snapshot.sessionId, selected.id);
		expect(t.picker.mock.calls[0]?.[1]).toMatchObject([
			{ label: "1. Restore once" },
			{ label: "2. Restore and keep" },
			{ label: "3. Remove" },
			"4. Back",
		]);
		expect(t.editor.text()).toBe("draft 3");
		expect(t.stash.sidebar().total).toBe(5);
		expect(t.stash.sidebar().previews[0]?.text).toBe("occupied");
		expect(t.addToHistory).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
		t.picker.mockResolvedValueOnce("3. Remove");
		await t.stash.open(snapshot.sessionId, selected.id);
		expect(t.stash.sidebar().total).toBe(4);
		t.picker.mockResolvedValueOnce("4. Back");
		await t.stash.open(snapshot.sessionId, snapshot.previews[1]!.id);
		expect(t.editor.text()).toBe("draft 3");
		t.picker.mockImplementationOnce(async () => {
			t.ctx.sessionManager = SessionManager.inMemory();
			return "2. Restore and keep";
		});
		await t.stash.open(snapshot.sessionId, snapshot.previews[1]!.id);
		expect(t.editor.text()).toBe("draft 3");
		t.ctx.sessionManager = t.manager;
		const owner = t.ctx.sessionManager;
		t.ctx.sessionManager = SessionManager.inMemory();
		const calls = t.picker.mock.calls.length;
		await t.stash.open(snapshot.sessionId, selected.id);
		expect(t.picker).toHaveBeenCalledTimes(calls);
		expect(t.stash.sidebar().total).toBe(0);
		t.ctx.sessionManager = owner;
		const originalView = t.fn.viewSession;
		t.fn.viewSession = { ...originalView };
		await t.stash.open(snapshot.sessionId);
		expect(t.picker).toHaveBeenCalledTimes(calls);
		t.fn.viewSession = originalView;
		Object.defineProperty(t.ctx, "collabGuest", { value: {}, configurable: true });
		await t.stash.open(snapshot.sessionId);
		expect(t.picker).toHaveBeenCalledTimes(calls);
	});
	it("selects keep by default and follows the setting without hiding either restore choice", async () => {
		const t = harness();
		t.editor.setText("saved");
		await t.stash.shortcut();
		const id = t.saved()[0]!.id;
		await t.stash.open(t.manager.getSessionId(), id);
		expect(t.picker.mock.calls.at(-1)?.[2]).toMatchObject({ initialIndex: 1 });
		cfgStashDefaultRestoreMode.set(t.ctx.settings, "once");
		await t.stash.open(t.manager.getSessionId(), id);
		expect(t.picker.mock.calls.at(-1)?.[2]).toMatchObject({ initialIndex: 0 });
		expect(t.saved()).toHaveLength(1);
		expect(t.editor.text()).toBe("");
	});

	it("removes only an unchanged restored snapshot after acceptance, not unrelated or newer input", async () => {
		const t = harness();
		t.editor.setText("saved");
		await t.stash.shortcut();
		const id = t.saved()[0]!.id;
		await t.stash.restore(id, "once");
		const submitted = t.editor.richText();
		const unrelated = ["saved"];
		await acceptPromptReceipt(unrelated, t.ctx.session);
		expect(t.stash.sidebar().total).toBe(1);
		const canonical = {};
		copyPromptReceipt(submitted, canonical);
		t.editor.clearDraft();
		t.editor.insertText("next draft");
		expect(t.saved()).toHaveLength(1);
		await acceptPromptReceipt(canonical, t.ctx.session);
		expect(t.stash.sidebar().total).toBe(0);
		await acceptPromptReceipt(canonical, t.ctx.session);
		expect(t.saved()).toEqual([]);
		expect(t.editor.text()).toBe("next draft");
	});

	it("compacts independent audio slots and keeps restore-once copies after audio metadata changes", async () => {
		for (const change of ["none", "data", "mimeType", "format", "durationSeconds", "sourcePath", "link"] as const) {
			const t = harness();
			t.editor.setRichText(
				[
					{
						type: "paste",
						n: 1,
						content: [
							{ type: "image", n: 2 },
							{ type: "audio", n: 3 },
						],
					},
				],
				[pngImage("unused"), pngImage()],
				[undefined, "/tmp/image.png"],
				[audio, audio, audio],
				[undefined, undefined, "/tmp/voice.pcm"],
			);
			await t.stash.shortcut();
			const original = t.saved()[0]!;
			expect(original.images).toEqual([pngImage()]);
			expect(original.audios).toEqual([audio]);
			expect(original.audioLinks).toEqual(["/tmp/voice.pcm"]);
			await t.stash.restore(original.id, "once");
			if (change === "data") t.editor.pendingAudios[0] = { ...audio, data: "bmV3" };
			if (change === "mimeType") t.editor.pendingAudios[0] = { ...audio, mimeType: "audio/wav" };
			if (change === "format")
				t.editor.pendingAudios[0] = { ...audio, format: { ...audio.format, sampleRate: 8000 } };
			if (change === "durationSeconds") t.editor.pendingAudios[0] = { ...audio, durationSeconds: 2 };
			if (change === "sourcePath") t.editor.pendingAudios[0] = { ...audio, sourcePath: "/tmp/new.pcm" };
			if (change === "link") t.editor.pendingAudioLinks[0] = "/tmp/new.pcm";
			// Unreferenced trailing slots must not change the accepted snapshot.
			t.editor.pendingAudios.push(audio);
			t.editor.pendingAudioLinks.push(undefined);
			const captured = savedDraftContent(
				t.editor.richText(),
				t.editor.pendingImages,
				t.editor.pendingImageLinks,
				undefined,
				t.editor.pendingAudios,
				t.editor.pendingAudioLinks,
			);
			await acceptPromptReceipt(captured.richText, t.ctx.session);
			expect(t.saved()).toEqual(change === "none" ? [] : [original]);
		}
	});

	it("keeps an audio queue copy until every compacted item is accepted", async () => {
		const t = harness();
		t.session.isStreaming = true;
		const input = new InputController(t.ctx);
		input.setupEditorSubmitHandler();
		t.editor.setRichText(
			["=> 1. first ", { type: "audio", n: 1 }, "\n2. second ", { type: "audio", n: 2 }],
			[],
			[],
			[audio, { ...audio, data: "bmV3" }],
			["/tmp/first.pcm", "/tmp/second.pcm"],
		);
		await t.stash.shortcut();
		await t.stash.restore(t.saved()[0]!.id, "once");
		t.editor.submit();
		await input.waitForSubmissionDispatches();
		expect(t.session.followUp.mock.calls).toHaveLength(2);
		const first = t.session.followUp.mock.calls[0]?.[2]?.richText;
		const second = t.session.followUp.mock.calls[1]?.[2]?.richText;
		expect(t.session.followUp.mock.calls.map(call => call[2]?.audios)).toEqual([
			[audio],
			[{ ...audio, data: "bmV3" }],
		]);
		await acceptPromptReceipt(first!, t.ctx.session);
		expect(t.saved()).toHaveLength(1);
		await acceptPromptReceipt(second!, t.ctx.session);
		expect(t.saved()).toEqual([]);
	});

	it("retains the original after ordinary edits or whole-text replacement, even if later input matches", async () => {
		for (const replace of [false, true]) {
			const t = harness();
			t.editor.setText("saved");
			await t.stash.shortcut();
			const original = t.saved()[0]!;
			await t.stash.restore(original.id, "once");
			if (replace) t.editor.field.fieldSelection!.anchor = 0;
			t.editor.insertText(replace ? "replacement" : " edited");
			expect(t.editor.text()).toBe(replace ? "replacement" : "saved edited");
			const submitted = t.editor.richText();
			const canonical = {};
			copyPromptReceipt(submitted, canonical);
			t.editor.setText("saved");
			await acceptPromptReceipt(canonical, t.ctx.session);
			expect(t.saved()).toEqual([original]);
		}
	});

	it("retains originals after attachment bytes, MIME type, links, or rich chips change", async () => {
		for (const change of ["none", "bytes", "mime", "link", "chip"] as const) {
			const t = harness();
			t.editor.setRichText(
				[
					{ type: "mention", category: "file", label: "source", url: "local://original.ts" },
					{ type: "image", n: 1 },
				],
				[pngImage()],
				["/tmp/original.png"],
			);
			await t.stash.shortcut();
			const original = t.saved()[0]!;
			await t.stash.restore(original.id, "once");
			if (change === "bytes") t.editor.pendingImages[0] = pngImage("bmV3");
			if (change === "mime") t.editor.pendingImages[0] = { ...pngImage(), mimeType: "image/jpeg" };
			if (change === "link") t.editor.pendingImageLinks[0] = "/tmp/changed.png";
			if (change === "chip") {
				t.editor.field.fieldSelection!.anchor = 0;
				t.editor.insertRichText(
					[
						{ type: "mention", category: "file", label: "source", url: "local://changed.ts" },
						{ type: "image", n: 1 },
					],
					original.images,
					original.imageLinks,
				);
			}
			const canonical = {};
			copyPromptReceipt(t.editor.richText(), canonical);
			t.editor.clearDraft();
			await acceptPromptReceipt(canonical, t.ctx.session);
			expect(t.saved()).toEqual(change === "none" ? [] : [original]);
		}
	});

	it("keeps copies on replacement, restash, session/view change, and nonconsuming restore", async () => {
		for (const action of ["replace", "restash", "session", "view", "keep"] as const) {
			const t = harness();
			t.editor.setText("saved");
			await t.stash.shortcut();
			await t.stash.restore(t.saved()[0]!.id, action === "keep" ? "keep" : "once");
			if (action === "replace") t.editor.setText("unrelated");
			if (action === "restash") await t.stash.shortcut();
			const input = t.editor.richText();
			if (action === "session" || action === "view") {
				t.stash.cancel();
				if (action === "session") t.ctx.sessionManager = SessionManager.inMemory();
				else t.fn.viewSession = { ...t.fn.viewSession };
			}
			await acceptPromptReceipt(input, t.ctx.session);
			t.ctx.sessionManager = t.manager;
			expect(t.saved()).toHaveLength(1);
		}
	});

	it("keeps a split queued copy until every distinct part is accepted", async () => {
		const t = harness();
		t.editor.setText("=>\\n1. first\\n2. second");
		await t.stash.shortcut();
		await t.stash.restore(t.saved()[0]!.id, "once");
		const parts = [{}, {}];
		splitPromptReceipt(t.editor.richText(), parts);
		await acceptPromptReceipt(parts[0]!, t.ctx.session);
		expect(t.saved()).toHaveLength(1);
		await acceptPromptReceipt(parts[0]!, t.ctx.session);
		expect(t.saved()).toHaveLength(1);
		await acceptPromptReceipt(parts[1]!, t.ctx.session);
		expect(t.saved()).toEqual([]);
	});

	it("warns and retains the copy if removal cannot persist, without rejecting the accepted send", async () => {
		const storage = new HeldStorage();
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"), storage);
		await manager.ensureOnDisk();
		const t = harness(manager);
		try {
			t.editor.setText("saved");
			await t.stash.shortcut();
			await t.stash.restore(t.saved()[0]!.id, "once");
			storage.failNext = true;
			await acceptPromptReceipt(t.editor.richText(), t.ctx.session);
			expect(t.saved()).toHaveLength(1);
			expect(t.fn.showWarning).toHaveBeenCalledWith(expect.stringContaining("Message accepted"));
		} finally {
			await manager.close();
		}
	});
	it("combines oldest first with isolated nested media, paste numbers, and masked secrets", async () => {
		const t = harness();
		const store = new DraftStash(t.manager);
		const obfuscator = new SecretObfuscator([], "batch-stash");
		obfuscator.registerNamedSecret("deploy", "private-batch-secret");
		t.session.obfuscator = obfuscator;
		const first = await store.save(
			savedDraftContent(
				[
					"oldest ",
					{
						type: "paste",
						n: 1,
						wrapped: true,
						content: [
							{ type: "secret", id: "deploy" },
							{ type: "image", n: 1 },
							{ type: "audio", n: 1 },
							{ type: "audio", n: 2 },
						],
					},
				],
				[pngImage("b2xk")],
				["/synthetic/old.png"],
				obfuscator,
				[audio, { ...audio, data: "b2xkMg==" }],
				["/tmp/old.pcm", "/tmp/old2.pcm"],
			),
		);
		const second = await store.save(
			savedDraftContent(
				[
					"newest ",
					{
						type: "paste",
						n: 1,
						wrapped: true,
						content: [
							{
								type: "paste",
								n: 2,
								wrapped: true,
								content: [
									{ type: "video", n: 1 },
									{ type: "audio", n: 2 },
								],
							},
						],
					},
				],
				[pngImage("bmV3")],
				["/synthetic/new.mp4"],
				undefined,
				[audio, { ...audio, data: "bmV3" }],
				[undefined, "/tmp/new.pcm"],
			),
		);
		t.editor.setText("occupied");
		await t.stash.restore([second.id, first.id], "once");
		expect(t.editor.richText()).toEqual([
			"oldest ",
			{
				type: "paste",
				n: 1,
				wrapped: true,
				content: [
					{ type: "secret", id: "deploy" },
					{ type: "image", n: 1, link: "/synthetic/old.png" },
					{ type: "audio", n: 1, link: "/tmp/old.pcm" },
					{ type: "audio", n: 2, link: "/tmp/old2.pcm" },
				],
			},
			"\n\nnewest ",
			{
				type: "paste",
				n: 2,
				wrapped: true,
				content: [
					{
						type: "paste",
						n: 3,
						wrapped: true,
						content: [
							{ type: "video", n: 2, link: "/synthetic/new.mp4" },
							{ type: "audio", n: 3, link: "/tmp/new.pcm" },
						],
					},
				],
			},
		]);
		expect(t.editor.pendingImages.map(image => image.data)).toEqual(["b2xk", "bmV3"]);
		expect(t.editor.pendingImageLinks).toEqual(["/synthetic/old.png", "/synthetic/new.mp4"]);
		expect(t.editor.pendingAudios).toEqual([audio, { ...audio, data: "b2xkMg==" }, { ...audio, data: "bmV3" }]);
		expect(t.editor.pendingAudioLinks).toEqual(["/tmp/old.pcm", "/tmp/old2.pcm", "/tmp/new.pcm"]);
		expect(JSON.stringify(t.editor.richText())).not.toContain("private-batch-secret");
		const parts = [{}, {}];
		splitPromptReceipt(t.editor.richText(), parts);
		await acceptPromptReceipt(parts[0]!, t.ctx.session);
		expect(t.saved().map(savedDraftPreview)).toContain("occupied");
		expect(t.saved()).toHaveLength(3);
		await acceptPromptReceipt(parts[1]!, t.ctx.session);
		expect(t.saved().map(savedDraftPreview)).toEqual(["occupied"]);
	});

	it("uses the normal picker to toggle drafts and apply the default keep mode", async () => {
		const t = harness();
		await t.stash.command("save older");
		await t.stash.command("save newer");
		const pick = (index: number) => async (_title: string, items: ExtensionUISelectItem[]) => {
			const item = items[index];
			return typeof item === "string" ? item : item?.label;
		};
		t.picker
			.mockResolvedValueOnce("Combine drafts…")
			.mockImplementationOnce(pick(0))
			.mockImplementationOnce(pick(1))
			.mockResolvedValueOnce("Combine 2 drafts")
			.mockResolvedValueOnce("2. Restore and keep");
		await t.stash.command("");
		expect(t.editor.text()).toBe("older\n\nnewer");
		expect(t.picker.mock.calls.at(-1)?.[2]?.initialIndex).toBe(1);
		await acceptPromptReceipt(t.editor.richText(), t.ctx.session);
		expect(t.saved()).toHaveLength(2);
	});

	it("keeps whole batches after edits, changed ownership, missing copies, and persistence failure", async () => {
		const storage = new HeldStorage();
		const manager = SessionManager.create(dirs.cwd, path.join(dirs.dir, "batch-failure"), storage);
		await manager.ensureOnDisk();
		const t = harness(manager);
		const store = new DraftStash(manager);
		try {
			const first = await store.save(savedDraftContent(["first"]));
			const second = await store.save(savedDraftContent(["second"]));
			const ids = [first.id, second.id];
			for (const action of ["edit", "cancel", "failure"] as const) {
				await t.stash.restore(ids, "once");
				if (action === "edit") t.editor.insertText(" changed");
				const message = t.editor.richText();
				if (action === "cancel") t.stash.cancel();
				if (action === "failure") storage.failNext = true;
				await acceptPromptReceipt(message, t.ctx.session);
				expect(store.list().filter(draft => ids.includes(draft.id))).toHaveLength(2);
			}
			await store.remove(first.id);
			await expect(store.removeMany(ids)).rejects.toThrow("No saved copies were removed");
			expect(store.list().some(draft => draft.id === second.id)).toBe(true);
			t.editor.setText("occupied input");
			const before = [...store.list()];
			await t.stash.restore(ids);
			expect(t.editor.text()).toBe("occupied input");
			expect(store.list()).toEqual(before);
			storage.failNext = true;
			await t.stash.restore([second.id]);
			expect(t.editor.text()).toBe("occupied input");
			expect(store.list()).toEqual(before);
		} finally {
			await manager.close();
		}
	});
});

describe("restore-once live dispatch", () => {
	const sessions = useSessionHarness();

	async function restored(
		options: Pick<SessionOptions, "streamFn" | "tools" | "mock"> = {},
		draft: string | SavedDraftContent = "saved",
	) {
		const created = sessions.create({
			...options,
			settings: { "compaction.enabled": false, "todo.enabled": false, "retry.enabled": false },
		});
		const t = harness(created.session.sessionManager);
		t.ctx.session = created.session;
		// The fixture's default view is its stub; real dispatch uses this exact session identity.
		Object.defineProperty(t.ctx, "viewSession", { value: created.session, configurable: true, writable: true });
		if (typeof draft === "string") t.editor.setText(draft);
		else t.editor.setRichText(draft.richText, draft.images, draft.imageLinks, draft.audios, draft.audioLinks);
		await t.stash.shortcut();
		await t.stash.restore(t.saved()[0]!.id, "once");
		const input = new InputController(t.ctx);
		input.setupEditorSubmitHandler();
		return { ...created, t, input };
	}

	async function settleWrites(session: AgentSession): Promise<void> {
		await session.sessionManager.appendEntriesAtomically(() => {});
	}

	it("keeps active drafts when AgentSession rewinds the earliest user prompt before any parent entry", async () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendMessage({ role: "user", content: "earliest prompt", timestamp: 1 });
		const { session } = sessions.create({ sessionManager: manager });
		const store = new DraftStash(manager);
		const saved = await store.save(savedDraftContent(["active draft after earliest prompt"]));
		const sourceId = manager.getSessionId();
		expect(await session.branch(first)).toMatchObject({ selectedText: "earliest prompt", cancelled: false });
		expect(manager.getSessionId()).not.toBe(sourceId);
		expect(manager.buildSessionContext().messages).toEqual([]);
		expect(new DraftStash(manager).list()).toEqual([saved]);
	});

	it("gates live Enter acceptance on unchanged submitted text, not unrelated identical prompts", async () => {
		for (const change of ["none", "edit", "replace"] as const) {
			const { session, t, input } = await restored();
			await session.prompt("saved");
			await settleWrites(session);
			expect(t.saved()).toHaveLength(1);
			if (change === "replace") t.editor.field.fieldSelection!.anchor = 0;
			if (change !== "none") t.editor.insertText(change === "replace" ? "replacement" : " edited");
			const submittedText = t.editor.text();
			t.editor.submit();
			t.editor.insertText("next draft");
			await input.waitForSubmissionDispatches();
			await settleWrites(session);
			expect(t.saved()).toHaveLength(change === "none" ? 0 : 1);
			expect(t.stash.sidebar().total).toBe(change === "none" ? 0 : 1);
			expect(t.editor.text()).toBe("next draft");
			expect(session.messages.filter(message => message.role === "user")).toMatchObject([
				{ content: [{ type: "text", text: "saved" }] },
				{ content: [{ type: "text", text: submittedText }] },
			]);
		}
	});

	it("gates live attachment submissions on the detached bytes, MIME type, links, and rich chips", async () => {
		const draft = savedDraftContent(
			[
				{ type: "mention", category: "file", label: "source", url: "local://original.ts" },
				{ type: "image", n: 1 },
			],
			[pngImage()],
			["/tmp/original.png"],
		);
		for (const change of ["none", "bytes", "mime", "link", "chip"] as const) {
			const { session, t, input } = await restored({}, draft);
			if (change === "bytes") t.editor.pendingImages[0] = pngImage("bmV3");
			if (change === "mime") t.editor.pendingImages[0] = { ...pngImage(), mimeType: "image/jpeg" };
			if (change === "link") t.editor.pendingImageLinks[0] = "/tmp/changed.png";
			if (change === "chip") {
				t.editor.field.fieldSelection!.anchor = 0;
				t.editor.insertRichText(
					[
						{ type: "mention", category: "file", label: "source", url: "local://changed.ts" },
						{ type: "image", n: 1 },
					],
					draft.images,
					draft.imageLinks,
				);
			}
			t.editor.submit();
			t.editor.insertText("next draft");
			await input.waitForSubmissionDispatches();
			await settleWrites(session);
			expect(session.messages.filter(message => message.role === "user")).toHaveLength(1);
			expect(t.saved()).toHaveLength(change === "none" ? 0 : 1);
			expect(t.editor.text()).toBe("next draft");
		}
	});

	it("does not let a restore-once receipt remove either copy after a user fork changes its owner", async () => {
		const { session, t, input } = await restored();
		const source = session.sessionManager.cloneCurrentSession({ persist: false });
		const expected = t.saved();
		try {
			await session.sessionManager.createUserBranchedSession(null);
			t.editor.submit();
			await input.waitForSubmissionDispatches();
			await settleWrites(session);
			expect(t.saved()).toEqual(expected);
			expect(new DraftStash(source).list()).toEqual(expected);
		} finally {
			await source.close();
		}
	});
	it("keeps the saved copy when preflight rejects before live acceptance", async () => {
		const { session, t, input } = await restored();
		const key = vi.spyOn(sessions.registry, "getApiKey").mockRejectedValueOnce(new Error("preflight denied"));
		try {
			t.editor.submit();
			await input.waitForSubmissionDispatches();
			await settleWrites(session);
			expect(t.saved()).toHaveLength(1);
			expect(session.messages.filter(message => message.role === "user")).toEqual([]);
		} finally {
			key.mockRestore();
		}
	});

	it("removes the copy after acceptance even when the provider then fails", async () => {
		const { session, t, input } = await restored({
			streamFn: () => {
				throw new Error("provider failed after acceptance");
			},
		});
		t.editor.submit();
		await input.waitForSubmissionDispatches();
		await settleWrites(session);
		expect(t.saved()).toEqual([]);
		expect(session.messages.some(message => message.role === "user")).toBe(true);
	});

	it("keeps a follow-up on queue admission and cancellation, including transcript-only queue events", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, agent, t, input } = await restored({
			tools: [
				stubTool("hold", async () => {
					entered.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "released" }] };
				}),
			],
			mock: {
				responses: [
					{ content: [{ type: "toolCall", name: "hold", arguments: {} }], stopReason: "toolUse" },
					{ content: ["done"] },
				],
			},
		});
		const running = session.prompt("active");
		try {
			await entered.promise;
			await input.handleFollowUp();
			expect(agent.peekFollowUpQueue()).toHaveLength(1);
			expect(t.saved()).toHaveLength(1);
			const queued = agent.peekFollowUpQueue()[0]!;
			agent.emitExternalEvent({ type: "message_start", message: queued });
			await settleWrites(session);
			expect(t.saved()).toHaveLength(1);
			const stopping = session.abort();
			release.resolve();
			await stopping;
			await running;
			await settleWrites(session);
			expect(t.saved()).toHaveLength(1);
		} finally {
			release.resolve();
			await running;
		}
	});

	it.each([false, true])("checks split queued draft identity before dispatch (edited=%s)", async edited => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, agent, t, input } = await restored(
			{
				tools: [
					stubTool("hold", async () => {
						entered.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "released" }] };
					}),
				],
				mock: {
					responses: [
						{ content: [{ type: "toolCall", name: "hold", arguments: {} }], stopReason: "toolUse" },
						{ content: ["done"] },
					],
				},
			},
			"=>\n1. first\n2. second",
		);
		const running = session.prompt("active");
		try {
			await entered.promise;
			if (edited) t.editor.insertText(" edited");
			t.editor.submit();
			await input.waitForSubmissionDispatches();
			expect(agent.peekFollowUpQueue()).toHaveLength(2);
			expect(t.saved()).toHaveLength(1);
			t.editor.setText("next draft");
		} finally {
			release.resolve();
		}
		await running;
		await session.waitForIdle();
		await settleWrites(session);
		expect(t.saved()).toHaveLength(edited ? 1 : 0);
		expect(t.editor.text()).toBe("next draft");
		expect(session.messages.filter(message => message.role === "user")).toMatchObject([
			{ content: [{ type: "text", text: "active" }] },
			{ content: [{ type: "text", text: "first" }] },
			{ content: [{ type: "text", text: edited ? "second edited" : "second" }] },
		]);
	});
});
