/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import {
	createRoot,
	createSurface,
	type JSXNode,
	nativeRendering,
	setNativeRenderingForTest,
	signal,
} from "@oh-my-pi/pi-tui";
import type { FramePlan, MouseEvent, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { getBlob, registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import "../../../src/ui/styles/messages";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/exec-run";
import { Transcript } from "../../../src/ui/shell/transcript";
import { readPresenter } from "../../../src/ui/tools/read";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import { EmbedFigure, figureWorkSettled } from "../../../src/ui/transcript/figures";
import { ChartFigure } from "../../../src/ui/transcript/figures/table-chart";
import { activateImageSelect, imageSelectItem, setImageBlobWriter } from "../../../src/ui/transcript/image-links";
import { AssistantMessageBlock } from "../../../src/ui/transcript/messages/assistant-message";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import * as opener from "../../../src/utils/open";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import { KITTY } from "./messages/harness";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>';
const cleanups: Array<() => void> = [];
let open: Mock<typeof opener.openPath>;
let writes: Array<{ bytes: Buffer; path: string }>;

beforeEach(() => {
	const native = nativeRendering();
	setNativeRenderingForTest(false);
	cleanups.push(() => setNativeRenderingForTest(native));
	open = spyOn(opener, "openPath").mockImplementation(() => {});
	cleanups.push(() => open.mockRestore());
	writes = [];
	cleanups.push(
		setImageBlobWriter((bytes, options) => {
			const path = `/image-store/${options.hash}.${options.extension}`;
			writes.push({ bytes, path });
			return { displayPath: path };
		}),
	);
});
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function image(width = 16, height = 32) {
	return {
		type: "image" as const,
		mimeType: "image/png",
		data: await new Bun.Image(Buffer.from(PNG, "base64")).resize(width, height).png().toBase64(),
	};
}

/** Use the real transcript fallback, image store, painter, and backend mouse dispatch. */
function terminal(build: () => JSXNode, options: { rows?: number; images?: boolean } = {}) {
	return createRoot(dispose => {
		cleanups.push(dispose);
		const transcript = new Transcript();
		transcript.onSelect = item => {
			activateImageSelect(item);
		};
		const block = transcript.append(build);
		const surface = createSurface(() => ({ main: transcript.nodes }));
		const caps = { ...KITTY, hyperlinks: true, images: options.images === false ? null : ("iterm" as const) };
		const images = new TerminalImages({ capabilities: () => caps });
		let frame: FramePlan = { viewport: [], cursor: null };
		const noop = () => {};
		const driver: TerminalDriver = {
			columns: 80,
			rows: options.rows ?? 40,
			capabilities: caps,
			async start() {},
			async stop() {},
			present(next) {
				frame = next;
				return next.history?.id;
			},
			writeRaw: noop,
			onInput: () => noop,
			onResize: () => noop,
			onCapabilities: () => noop,
			onReplay: () => noop,
			resetDisplay: noop,
			setTitle: noop,
		};
		const backend = new TermBackend({
			surface,
			driver,
			theme: currentTheme,
			frameInterval: 0,
			screen: () => "fullscreen",
			scrollbar: () => false,
			...(options.images === false ? {} : { images: driverImages(images, () => caps) }),
		});
		backend.start();
		cleanups.push(() => {
			backend.stop();
			surface.dispose();
			transcript.clear();
		});
		return {
			paint: () => paintNode(backend.environment, block.node, 80),
			rows: () => frame.fullscreen ?? frame.viewport,
			render: () => backend.renderNow(),
			mouse(row: number, col: number, button: MouseEvent["button"] = "left") {
				backend.dispatch({ type: "mouse", mouse: { row, col, button, action: "press", mods: [] } });
				backend.renderNow();
			},
		};
	});
}

function expectOpened(blob: string, index = writes.length - 1): void {
	expect(writes[index]!.bytes).toEqual(Buffer.from(getBlob(blob)!.bytes));
	expect(open.mock.calls.at(-1)).toEqual([writes[index]!.path]);
}

test("assistant pictures open distinct original bytes, only inside their image cells and only on left click", async () => {
	const first = await image();
	const second = await image(24, 16);
	const message = {
		...createAssistantMessage("Pictures:"),
		content: [{ type: "text" as const, text: "Pictures:" }, first, second],
	};
	const term = terminal(() => <AssistantMessageBlock model={{ message: signal(message), finalized: true }} />);
	const hits = term.paint().hits!;
	expect(hits).toHaveLength(2);
	expect(hits[0]).toMatchObject({ col: 1, width: 2, height: 2 });
	expect(hits[1]).toMatchObject({ col: 1, width: 3, height: 1 });
	expect(hits[1]!.row).toBeGreaterThan(hits[0]!.row + hits[0]!.height);
	expect(writes).toEqual([]);
	const [a, b] = hits;
	term.mouse(a!.row, 0);
	term.mouse(a!.row, a!.col + a!.width);
	term.mouse(a!.row - 1, a!.col);
	term.mouse(a!.row, a!.col, "right");
	expect(open).not.toHaveBeenCalled();
	term.mouse(a!.row + a!.height - 1, a!.col + a!.width - 1);
	expect(writes[0]!.bytes).toEqual(Buffer.from(first.data, "base64"));
	expect(open.mock.calls).toEqual([[writes[0]!.path]]);
	term.mouse(b!.row, b!.col);
	expect(writes[1]!.bytes).toEqual(Buffer.from(second.data, "base64"));
	expect(open.mock.calls.at(-1)).toEqual([writes[1]!.path]);
	term.mouse(a!.row, a!.col);
	expect(writes).toHaveLength(2);
	expect(open.mock.calls.at(-1)).toEqual([writes[0]!.path]);
});

test.each(["read", "eval"])(
	"%s result pictures survive card offsets and keep their original opener target",
	async name => {
		const picture = await image();
		let call!: ToolCall;
		const term = terminal(() => {
			call = new ToolCall({
				id: name,
				name,
				args: name === "read" ? { path: "/project/source.png" } : {},
				...(name === "read" ? { presenter: readPresenter } : {}),
			});
			call.updateResult({ content: [{ type: "text", text: "Picture detail" }, picture] }, false);
			call.setExpanded(true);
			return <ToolBlock call={call} />;
		});
		const hit = term.paint().hits!.find(hit => hit.item?.startsWith("omp:transcript-image:"))!;
		expect(hit.row).toBeGreaterThan(0);
		expect(writes).toEqual([]);
		term.mouse(hit.row, hit.col);
		expect(writes[0]!.bytes).toEqual(Buffer.from(picture.data, "base64"));
		expect(open.mock.calls).toEqual([[writes[0]!.path]]);
		call.setShowImages(false);
		term.render();
		open.mockClear();
		term.mouse(hit.row, hit.col);
		expect(open).not.toHaveBeenCalled();
	},
);

test("exec-run image clicks include output rows and select the matching image", async () => {
	const pictures = [await image(), await image(24, 16)];
	const run = new ExecRun({ kind: "bash", source: "render" });
	run.appendOutput("output before the pictures\n");
	run.setComplete(0, false, { images: pictures });
	const term = terminal(() => <ExecRunBlock run={run} />);
	const hits = term.paint().hits!.filter(hit => hit.item?.startsWith("omp:transcript-image:"));
	expect(hits).toHaveLength(2);
	expect(hits[0]!.row).toBeGreaterThan(2);
	for (const [index, hit] of hits.entries()) {
		term.mouse(hit.row, hit.col);
		expect(writes[index]!.bytes).toEqual(Buffer.from(pictures[index]!.data, "base64"));
		expect(open.mock.calls.at(-1)).toEqual([writes[index]!.path]);
		expect(run.expanded()).toBe(false);
	}
});

test.each(["svg", "chart"])("generated %s figures open their raster bytes through the transcript", async kind => {
	const term = terminal(() =>
		kind === "svg" ? (
			<AssistantMessageBlock
				model={{
					message: signal(createAssistantMessage(`Before\n\n\`\`\`svg\n${SVG}\n\`\`\`\n\nAfter`)),
					finalized: true,
					renderSvg: true,
					figureCell: { w: 8, h: 16 },
				}}
			/>
		) : (
			<col>
				<text text="Before" />
				<ChartFigure source={SVG} cell={{ w: 8, h: 16 }} />
			</col>
		),
	);
	await figureWorkSettled();
	term.render();
	const hit = term.paint().hits!.find(hit => hit.item?.startsWith("omp:transcript-image:"))!;
	expect(hit.row).toBeGreaterThan(0);
	if (kind === "chart") expect(hit.row).toBe(2);
	const blob = hit.item!.slice("omp:transcript-image:".length);
	expect(writes).toEqual([]);
	term.mouse(hit.row, hit.col);
	expectOpened(blob);
	expect(getBlob(blob)!.mime).toBe("image/png");
	expect(await new Bun.Image(writes[0]!.bytes).metadata()).toMatchObject({ width: 32, height: 32 });
});

test.each(["local", "remote", "data"])("%s image embeds open loaded image bytes, not their address", async kind => {
	const picture = await image();
	const bytes = Buffer.from(picture.data, "base64");
	let src: string;
	if (kind === "local") {
		const dir = TempDir.createSync("omp-image-click-");
		cleanups.push(() => dir.removeSync());
		src = `${dir.path()}/image.png`;
		await Bun.write(src, bytes);
	} else if (kind === "remote") {
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response(bytes, { headers: { "content-type": "image/png" } }),
		});
		cleanups.push(() => {
			server.stop(true);
		});
		src = `${server.url}image.png`;
	} else src = `data:image/png;base64,${picture.data}`;
	const term = terminal(() => (
		<AssistantMessageBlock
			model={{
				message: signal(createAssistantMessage(`<img src="${src}" alt="picture">`)),
				finalized: true,
				renderEmbeds: true,
			}}
		/>
	));
	await figureWorkSettled();
	term.render();
	const hit = term.paint().hits!.find(hit => hit.item?.startsWith("omp:transcript-image:"))!;
	expect(writes).toEqual([]);
	term.mouse(hit.row, hit.col);
	expect(writes[0]!.bytes).toEqual(bytes);
	expect(open.mock.calls).toEqual([[writes[0]!.path]]);
});

test("iframe stills keep their page link and never open as image files", async () => {
	const bytes = Buffer.from((await image()).data, "base64");
	const term = terminal(() => (
		<EmbedFigure
			embed={{ kind: "iframe", src: "https://example.com/demo", label: "demo" }}
			showImages={true}
			host={{ cwd: () => "/", capturePage: async () => bytes }}
		/>
	));
	await figureWorkSettled();
	term.render();
	expect(term.rows().join("\n")).toContain("https://example.com/demo");
	expect(term.paint().hits ?? []).toEqual([]);
	term.mouse(0, 0);
	expect(open).not.toHaveBeenCalled();
	expect(writes).toEqual([]);
});

test("capped images use their actual fitted box and clipped images have no off-screen click target", async () => {
	const picture = await image(160, 320);
	const blob = registerBlob(Buffer.from(picture.data, "base64"), picture.mimeType);
	const term = terminal(
		() => (
			<col role="omp.assistant">
				<image key="i0" blob={blob} w={160} h={320} max={{ w: "4ch", h: "3lines" }} />
			</col>
		),
		{ rows: 2 },
	);
	const hit = term.paint().hits![0]!;
	expect(hit).toMatchObject({ col: 1, width: 3, height: 3 });
	// The anchored picture is cut by the viewport; the backend must not route its stale full-box hit.
	term.mouse(0, 1);
	term.mouse(1, 1);
	expect(open).not.toHaveBeenCalled();
});

test("text fallbacks keep their file links and have no picture mouse target", async () => {
	const picture = await image();
	const term = terminal(
		() => (
			<AssistantMessageBlock
				model={{ message: signal({ ...createAssistantMessage(""), content: [picture] }), finalized: true }}
			/>
		),
		{ images: false },
	);
	expect(term.rows().join("\n")).toContain("file:///image-store/");
	expect(term.paint().hits ?? []).toEqual([]);
	open.mockClear();
	term.mouse(0, 1);
	expect(open).not.toHaveBeenCalled();
});

test("internal selections reject unknown and non-image blobs without taking extension links", () => {
	expect(activateImageSelect("custom:extension-link")).toBe(false);
	expect(activateImageSelect(imageSelectItem("unknown"))).toBe(true);
	const text = registerBlob(Buffer.from("not an image"), "text/plain");
	expect(activateImageSelect(imageSelectItem(text))).toBe(true);
	expect(writes).toEqual([]);
	expect(open).not.toHaveBeenCalled();
});
