import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { ExtensionUISelectItem } from "../src/extensibility/extensions/types";
import { InputController } from "../src/modes/controllers/input-controller";
import { StashController } from "../src/modes/controllers/stash-controller";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { DraftStash, savedDraftContent, savedDraftPreview } from "../src/session/draft-stash";
import { SessionManager } from "../src/session/session-manager";
import { isEmptySession } from "../src/session/session-listing";
import { MemorySessionStorage, type WriteTextAtomicOptions } from "../src/session/session-storage";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { createInputContext, pngImage } from "./helpers/tcodingagen16";

const dirs = useTempAgentDir("omp-draft-stash-");

function harness(manager = SessionManager.inMemory()) {
	const picker = vi.fn(
		async (_title: string, _items: ExtensionUISelectItem[]): Promise<string | undefined> => undefined,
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
			" https://example.com/reference",
		] satisfies readonly RichTextPart[];
		const images = [pngImage("cGljdHVyZQ=="), pngImage("dmlkZW8=")];
		const links = ["/tmp/picture.png", "/tmp/movie.mp4"];
		t.editor.setRichText(rich, images, links);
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
			await next.stash.restore(saved.id);
			expect(next.editor.richText()).toEqual(rich);
			expect(next.editor.pendingImages).toEqual(images);
			expect(next.editor.pendingImageLinks).toEqual(links);
			expect(next.saved()[0]?.id).toBe(saved.id);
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
			.mockResolvedValueOnce("Remove")
			.mockResolvedValueOnce(undefined);
		await t.stash.command("");
		expect(t.saved().map(savedDraftPreview)).toEqual(["first draft"]);
		const original = t.ctx.sessionManager;
		t.ctx.sessionManager = SessionManager.inMemory();
		expect(t.saved()).toEqual([]);
		t.ctx.sessionManager = original;
		expect(t.saved().map(savedDraftPreview)).toEqual(["first draft"]);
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
		t.editor.setText("/stash save local only");
		t.editor.submit();
		await dispatched;
		t.editor.setText("/stash save follow-up local only");
		await input.handleFollowUp();
		expect(t.saved().map(savedDraftPreview)).toEqual(["follow-up local only", "local only"]);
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
			expect(t.fn.showStatus.mock.calls.at(-1)?.[0]).toContain("Restore cancelled");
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
});
