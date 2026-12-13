/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The assistant's turn: a `col` (role `omp.assistant`) of the reply's blocks
 * in order, keyed by content index so streamed deltas reach a native terminal
 * as appends to the same node.
 *
 * - A `label` heads the turn as a badge in its tone (`/live`'s spoken reply).
 * - Text is `md`; the block being written carries `stream: true` until the
 *   reply settles. Relative links are handed to native terminals resolved
 *   (once the block closes). A settled reply's ```svg fences become rasters
 *   in a terminal; a native terminal keeps them in its Markdown and draws
 *   them itself.
 * - A standalone `<img>` / `<iframe>` line leaves the Markdown as an embed:
 *   in a terminal once the reply settles, in a native terminal as soon as
 *   its tag closes (so a picture streams in at the size it keeps). There,
 *   consecutive pictures share a `col` (role `omp.embeds`) Tern lays out
 *   side by side.
 * - A run of thinking items shares one collapsible `section`: "Thinking…" with a starburst,
 *   a ticking timer and tok/s while it streams, then "Thought for 12s"
 *   (folded unless thinking stays expanded). Hidden thinking shows only the
 *   live head. A terminal draws each item on its own, except neighbours that
 *   hold only bold headlines (OpenAI reasoning summaries): those run together
 *   as one paragraph, `Reading the parser... Checking tests...`, the current one
 *   bold while the thought is live.
 * - Images, then tool-result images, then the turn-ending error (an error
 *   card with the status chip and Retry / Copy error / Switch model, the
 *   abort label, or the recovered-retry note).
 * - While the reply shows no progress, the connection line follows its
 *   provider request (`request-line.tsx`); a settled reply whose request
 *   retried or stalled keeps a request note among its markers.
 * - Markers (served model, cache miss, request), the `↺ rewound` tag and the
 *   turn's usage line close the turn; the usage line's hover adds the
 *   request's first-token time, duration and request id.
 * - A reply that opens with an emoji reacts on the prompt before it: the
 *   emoji leaves the prose (`onReaction`).
 *
 * Terminal look: `omp.assistant` (`src/ui/styles/messages/assistant.ts`).
 */
import type { AssistantMessage, ImageContent, ThinkingContent } from "@oh-my-pi/pi-ai";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import {
	computed,
	effect,
	For,
	Index,
	type JSXNode,
	nativeRendering,
	onCleanup,
	type Reactive,
	read,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { holdPartialTableRow, speculativeStreamingSource } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, formatNumber, logger } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { RichTextTermChip, WireReferenceResolver } from "../../../atoms";
import type { AssistantTextRenderer, AssistantThinkingRenderer } from "../../../extensibility/extensions/render-types";
import {
	DEFAULT_USAGE_ITEMS,
	type TurnUsageSummary,
	type UsageItem,
} from "../../../modes/view-model/overlays/usage-row";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import type { RequestTrace } from "../../../session/request-trace";
import type { CacheInvalidation } from "../../../session/transcript/cache-invalidation-marker";
import { isSilentAbort } from "../../../session/transcript/messages";
import { splitReaction } from "../../../session/transcript/reaction";
import type { ServedModelMismatch } from "../../../session/transcript/served-model-marker";
import { chartFence, hasChartTable, lookupTableChart, splitTableCharts } from "../../../session/transcript/table-chart";
import {
	canonicalizeMessage,
	formatThinkingForDisplay,
	hasDisplayableThinking,
	type ThinkingHeadlines,
	thinkingHeadlines,
	thinkingSections,
} from "../../../session/transcript/thinking-display";
import {
	assistantShowsError,
	resolveAssistantErrorPresentation,
} from "../../../session/transcript/transcript-render-helpers";
import { extensionTheme, renderExtension } from "../../extensions/render-output";
import type { FleetView } from "../../fleet/types";
import { settledRevision } from "../../shell/transcript";
import "../../styles/figures/figure";
import { ActivityBranch, type ActivityEdge } from "../activity-tree";
import { cardExpansion } from "../expansion";
import { EmbedFigure, type EmbedHost, parseEmbed } from "../figures/embed";
import { figureSegments, holdPartialEmbed, mightHaveFigures, SvgFence } from "../figures/figure-markdown";
import type { FigureCell } from "../figures/svg";
import { ChartFigure } from "../figures/table-chart";
import { providerDisplayText, providerTextView } from "../provider-text";
import { ImageNode } from "./image";
import { rewriteLinkDestinations } from "./links";
import { CacheMissMarker, ServedModelMarker } from "./markers";
import { ReadGallery } from "./read-gallery";
import { requestDiagnostics, requestFacts, RequestLine, RequestNote, requestNote } from "./request-line";
import { turnHoldEntries } from "./turn-actions";

/** Wrapped rows an error keeps while collapsed. */
export const ERROR_PREVIEW_ROWS = 8;

/** Media from one grouped read, whether it returned image bytes, a file path, or both. */
export interface ToolResultMedia {
	readonly images: readonly ImageContent[];
	readonly mediaPath?: string;
}

/** What an assistant block shows. Every field may be a signal the host moves. */
export interface AssistantMessageModel {
	/** The reply as last updated (undefined while nothing arrived). */
	readonly message: Reactive<AssistantMessage | undefined>;
	/** The displayed session's secret identities; archived/remote replies can mask anonymously. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** Session-bound lookup for `$$IMG1$$`/`$$VID1$$`/`$$ATT1$$`/`$$MDL1$$` references and hovercards. */
	readonly wireRefs?: () => WireReferenceResolver | undefined;
	/** The last update was a streaming delta (the reply is still being written). */
	readonly transient?: Reactive<boolean>;
	/** The block is settled: nothing streams any more. */
	readonly finalized?: Reactive<boolean>;
	/** Thinking hidden (Ctrl+T): only the live head shows. */
	readonly hideThinking?: Reactive<boolean>;
	/** Keep finished thinking expanded. */
	readonly expandThinking?: Reactive<boolean>;
	/** Elide fenced code in thinking. */
	readonly proseOnlyThinking?: boolean;
	/** An enclosing activity group hides thinking, including the live indicator, without hiding prose. */
	readonly foldThinking?: Reactive<boolean>;
	readonly activityEdge?: Reactive<ActivityEdge | undefined>;
	readonly activityFooter?: () => JSXNode;
	/** Assistant and tool-result images (default true). */
	readonly showImages?: Reactive<boolean>;
	/** Lift accepted SVG code fences out of assistant Markdown. */
	readonly renderSvg?: Reactive<boolean>;
	/** Lift standalone HTML image and page embeds out of assistant Markdown. */
	readonly renderEmbeds?: Reactive<boolean>;
	/** Embed paths and the terminal's iframe capture, supplied by the interactive session. */
	readonly embedHost?: EmbedHost;
	/** Terminal cell when it draws pictures; undefined from the accessor means a text-only terminal. */
	readonly figureCell?: Reactive<FigureCell | undefined>;
	/** Rows a figure may take (a share of the terminal's); undefined: as tall as it draws. */
	readonly figureRows?: Reactive<number | undefined>;
	/** Tool-result images (default true). */
	readonly showToolResultImages?: Reactive<boolean>;
	/** Chart numeric tables when graphics are enabled (default false; a focused subagent's do not). */
	readonly tableCharts?: Reactive<boolean>;
	/** Media grouped reads produced, by tool call id. */
	readonly toolResultMedia?: Reactive<ReadonlyMap<string, ToolResultMedia>>;
	/** Session-resolved destinations of relative prose links. */
	readonly linkTargets?: Reactive<ReadonlyMap<string, string>>;
	/** Render a spoken transcript as accented, italic text, not Markdown. */
	readonly spoken?: boolean;
	/** Show the whole turn-ending error. */
	readonly errorExpanded?: Reactive<boolean>;
	/** The same error is pinned above the composer (the terminal then keeps only the expanded inline copy). */
	readonly errorPinned?: Reactive<boolean>;
	/** Session recovery owns the error: neither the terminal nor Tern draws it. */
	readonly errorHeld?: Reactive<boolean>;
	readonly cacheInvalidation?: Reactive<CacheInvalidation | undefined>;
	readonly servedModelMismatch?: Reactive<ServedModelMismatch | undefined>;
	readonly turnUsage?: Reactive<TurnUsageSummary | undefined>;
	/** Usage facts to draw ({@link turnUsage}'s `turn.*` ones); the turn defaults. The copy action stays either way. */
	readonly usageItems?: Reactive<ReadonlySet<UsageItem>>;
	/** The provider request the reply streams from, while the connection line follows it. */
	readonly request?: Reactive<RequestTrace | undefined>;
	/** Show the connection line's details (the transcript-wide expand). */
	readonly requestExpanded?: Reactive<boolean>;
	/** Wait (ms) before the connection line shows (`display.requestStatusDelaySeconds`); undefined: a minute. */
	readonly requestDelayMs?: Reactive<number>;
	/** A TTSR rule rewound this partial answer. */
	readonly rewound?: Reactive<boolean>;
	/** Whether a host handles transcript actions (controls are only shown when one does). */
	readonly actions?: Reactive<boolean>;
	/** Live thinking speed (tok/s); shown from 0.05 up. */
	readonly thinkingRate?: Reactive<number>;
	/** Clock for live thinking durations (epoch ms; default `Date.now`). */
	readonly now?: () => number;
	/** The emoji the reply opens with (undefined when it opens with none). */
	readonly onReaction?: (emoji: string | undefined) => void;
	/** The reply's opening emoji is a reaction (default true); false keeps it in the prose (a later reply, nothing to react on). */
	readonly reacts?: boolean;
	/** `retry`, `copy-error`, `switch-model`, `copy-answer` and turn hold-menu actions. */
	readonly onAction?: (act: string, copyText?: string) => void;
	/** Extension text renderers: display-only transforms of each text block's Markdown, in order. */
	readonly textRenderers?: Reactive<readonly AssistantTextRenderer[]>;
	/** Extension thinking renderers: drawn under each shown thinking block, in order. */
	readonly thinkingRenderers?: Reactive<readonly AssistantThinkingRenderer[]>;
	/** Index in the full reply of this segment's first block (a segment drawn after a tool call). */
	readonly contentOffset?: number;
	/** The session's fleet: `agent://<id>` / `proc://<id>` references in the prose are live chips (`md` marks). */
	readonly fleet?: FleetView;
}

/** Renderers that threw once: reported once, then their input is drawn. */
const failedTextRenderers = new WeakSet<AssistantTextRenderer>();

/**
 * `text` through the extension text renderers (`message` is a deep copy: renderers are
 * display-only); a renderer that throws or returns nothing leaves its input.
 */
/** Text part `contentIndex` of `message` as the extensions' text renderers draw it (in order). */
export function renderAssistantText(
	renderers: readonly AssistantTextRenderer[],
	message: AssistantMessage,
	contentIndex: number,
	text: string,
	streaming: boolean,
): string {
	let out = text;
	for (const renderer of renderers) {
		try {
			const rendered = renderer({ message, contentIndex, text: out, streaming });
			if (typeof rendered === "string") out = rendered;
		} catch (error) {
			if (failedTextRenderers.has(renderer)) continue;
			failedTextRenderers.add(renderer);
			logger.warn("Assistant text renderer failed; drawing its input", { error: String(error) });
		}
	}
	return out;
}

/** One rendered part of the reply, by slot (its node key). */
type Part =
	| {
			kind: "text";
			source: string;
			native: string;
			stream: boolean;
			deferFigures?: boolean;
			links?: ReadonlyMap<string, string>;
			marks?: readonly TspSpan[];
			termChips?: readonly RichTextTermChip[];
	  }
	| { kind: "spoken"; text: string }
	| { kind: "chart"; source: string | Promise<void> }
	| { kind: "svg"; source: string }
	| { kind: "embed"; html: string }
	/** Consecutive `<img>` embeds a native terminal lays out side by side. */
	| { kind: "embeds"; html: readonly string[] }
	| { kind: "thinkingStatus"; start: number; tokens: number }
	| {
			kind: "thinking";
			index: number;
			text: string;
			marks?: readonly TspSpan[];
			termChips?: readonly RichTextTermChip[];
			live: boolean;
			stream: boolean;
			collapsed: boolean;
			tokens: number;
			/** Measured stream timing, retained by the message across remounts and replay. */
			durationMs?: number;
			elapsedMs: number;
			startedAt?: number;
			hidden: boolean;
			/** A live headline run in a terminal: the painter types or paces its end. */
			headlines?: HeadlineProgress;
			spaceAfter: boolean;
	  }
	| {
			kind: "thinkingExtension";
			/** The thinking block's index in the full reply, and among the reply's thinking blocks. */
			contentIndex: number;
			thinkingIndex: number;
			text: string;
	  }
	| { kind: "image"; image: ImageContent; tool: boolean; path?: string }
	| { kind: "reads"; media: ReadonlyMap<string, ToolResultMedia> }
	| { kind: "error"; error: ErrorPart };

/** The turn-ending error part. */
type ErrorPart =
	| { kind: "abort"; text: string }
	| {
			kind: "failed";
			code?: string;
			text: string;
			preview: string;
			actions: boolean;
			termHidden: boolean;
			/** Rows the message keeps while collapsed. */
			lines?: number;
	  }
	| { kind: "recovered"; attempt: number; body: string; note: string };

type ThinkingPart = Extract<Part, { kind: "thinking" }>;

/** How far a live headline run has come (the `term` facet its painter paces the idle dots by). */
export interface HeadlineProgress {
	/** Titles shown, the one being typed included. */
	readonly titles: number;
	/** The last title is still being typed. */
	readonly open: boolean;
}

function hasVisibleText(content: AssistantMessage["content"][number]): boolean {
	return content.type === "text" && canonicalizeMessage(content.text) !== "";
}

function thinkingText(block: ThinkingContent & { rawThinking?: string }, proseOnly: boolean): string | undefined {
	// The streaming reveal already folded the displayed prefix. Don't strip its fences a second time.
	const raw = block.rawThinking;
	const text = raw === undefined ? formatThinkingForDisplay(block.thinking, proseOnly) : block.thinking;
	return hasDisplayableThinking(raw ?? block.thinking, text) ? text.trim() : undefined;
}

/**
 * The headlines of a block shown as `text`, when it holds nothing else. The whole block decides, not
 * the revealed prefix: a title whose body has already arrived never reads as a bare headline.
 */
function blockHeadlines(
	block: ThinkingContent & { rawThinking?: string },
	text: string,
	proseOnly: boolean,
): ThinkingHeadlines | undefined {
	const raw = block.rawThinking;
	if (raw !== undefined && !thinkingHeadlines(formatThinkingForDisplay(raw, proseOnly))) return undefined;
	return thinkingHeadlines(text);
}

/**
 * Headlines as one paragraph: `A... B... C...` once the thought is over, `A... B... **C` while it is live. The
 * painter closes the live one's bold after its idle dots ({@link HeadlineProgress}).
 */
function headlineText({ titles }: ThinkingHeadlines, live: boolean): string {
	const plain = live ? titles.slice(0, -1) : titles;
	// Without its `**`, a first title like `1. Reading files` would open a list, heading, quote or HTML block.
	const text = plain
		.map(title => `${title}...`)
		.join(" ")
		.replace(/^(\d*)([#<>+\-.)])/, "$1\\$2");
	const current = live ? titles.at(-1) : undefined;
	if (current === undefined) return text;
	return text ? `${text} **${current}` : `**${current}`;
}

/**
 * A terminal section's body: neighbouring thoughts that hold only headlines run together as one paragraph,
 * the rest stay as written. `headlines` is set while a live section ends in a headline run.
 */
function terminalThinking(
	content: AssistantMessage["content"],
	start: number,
	end: number,
	proseOnly: boolean,
	live: boolean,
): { text: string; headlines?: HeadlineProgress } {
	const paragraphs: string[] = [];
	let run: ThinkingHeadlines | undefined;
	for (let at = start; at <= end; at++) {
		const block = content[at]!;
		if (block.type !== "thinking") continue;
		const text = thinkingText(block, proseOnly);
		if (!text) continue;
		const headlines = blockHeadlines(block, text, proseOnly);
		if (headlines) {
			run = run ? { titles: [...run.titles, ...headlines.titles], open: headlines.open } : headlines;
			continue;
		}
		if (run) paragraphs.push(headlineText(run, false));
		run = undefined;
		paragraphs.push(text);
	}
	if (run) paragraphs.push(headlineText(run, live));
	return {
		text: paragraphs.filter(Boolean).join("\n\n"),
		headlines: run && live && run.titles.length > 0 ? { titles: run.titles.length, open: run.open } : undefined,
	};
}

/** Index of the thinking block being produced right now, if the tail of an unsettled reply is thinking. */
export function thinkingTail(message: AssistantMessage): number | undefined {
	let tail: "text" | "thinking" | undefined;
	let index = -1;
	for (let i = 0; i < message.content.length; i++) {
		const content = message.content[i]!;
		if (content.type === "toolCall") return undefined;
		if (hasVisibleText(content)) {
			tail = "text";
			index = i;
		} else if (content.type === "thinking" && canonicalizeMessage(content.thinking)) {
			tail = (content.duration ?? content.thinkingTiming?.durationMs) === undefined ? "thinking" : undefined;
			index = i;
		}
	}
	return tail === "thinking" ? index : undefined;
}

/** `500 upstream overloaded` → chip `500`; a line the next one repeats with more detail is dropped. */
function errorParts(text: string): { code?: string; detail: string } {
	const lines = text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
	const code = /^(\d{3})\s+/.exec(lines[0] ?? "");
	if (code) lines[0] = lines[0]!.slice(code[0].length);
	const detail = lines.filter((line, index) => !lines.slice(index + 1).some(next => next.startsWith(line)));
	return { code: code?.[1], detail: detail.join("\n") || "Unknown error" };
}

const DEFAULT_USAGE_ITEM_SET: ReadonlySet<UsageItem> = new Set(DEFAULT_USAGE_ITEMS);

/** `12.4s · 20K tok this turn` (the selected `turn.*` items) and its exact title; undefined when none shows. */
export function formatTurnUsage(
	summary: TurnUsageSummary,
	items: ReadonlySet<UsageItem> = DEFAULT_USAGE_ITEM_SET,
): { text: string; title: string } | undefined {
	const tokens = summary.input + summary.output;
	const cost =
		items.has("turn.cost") && summary.cost > 0
			? summary.cost < 0.005
				? "<$0.01"
				: `$${summary.cost.toFixed(2)}`
			: undefined;
	const seconds =
		items.has("turn.time") && summary.elapsedMs !== undefined ? formatDuration(summary.elapsedMs) : undefined;
	const counted = items.has("turn.tokens");
	const text = [seconds, counted ? `${formatNumber(tokens)} tok` : undefined, cost].filter(part => part !== undefined);
	if (text.length === 0) return undefined;
	const exact = counted
		? `${tokens.toLocaleString("en-US")} tokens (${summary.input.toLocaleString("en-US")} in · ${summary.output.toLocaleString("en-US")} out)`
		: undefined;
	const title = [seconds, exact, cost].filter(part => part !== undefined).join(" · ");
	return { text: `${text.join(" · ")} this turn`, title: `This turn: ${title}` };
}

/** Unknown historical durations stay omitted. */
function thoughtLabel(part: ThinkingPart | undefined): string {
	if (part?.durationMs === undefined) return "Thought";
	const ms = part.durationMs;
	return `Thought for ${ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : formatDuration(ms)}`;
}

/** An assistant reply. */
export function AssistantMessageBlock(props: { model: AssistantMessageModel }): JSXNode {
	const { model } = props;
	const now = model.now ?? Date.now;
	/** Thinking sections a native terminal folded or opened, by content index. */
	const toggled = signal<ReadonlyMap<number, boolean>>(new Map());
	const toggleThinking = (index: number, collapsed: boolean): void => {
		const next = new Map(toggled());
		next.set(index, collapsed);
		toggled.set(next);
	};
	const flag = (value: Reactive<boolean> | undefined, fallback: boolean): boolean =>
		value === undefined ? fallback : read(value);

	/** The reply as written (narration shown as answer) and as displayed (reaction lifted). */
	const reply = computed(() => {
		const raw = read(model.message);
		if (!raw) return undefined;
		const answer = presentNarrationAsAnswer(raw);
		const transient = flag(model.transient, false);
		let reaction: string | undefined;
		let reacted = false;
		const reacts = model.reacts !== false;
		const content = answer.content.map(block => {
			if (!reacts || reacted || block.type !== "text") return block;
			reacted = true;
			const split = splitReaction(block.text);
			if (split.emoji) {
				reaction = split.emoji;
				return { ...block, text: split.body };
			}
			// While the opening run could still become an emoji, it is withheld.
			return split.pending && transient ? { ...block, text: "" } : block;
		});
		return { raw, answer, displayed: { ...answer, content }, reaction };
	});
	if (model.onReaction) {
		const onReaction = model.onReaction;
		effect(() => {
			const emoji = reply()?.reaction;
			untrack(() => onReaction(emoji));
		});
	}

	/** Bumped when a model's pick of a table's chart lands: the parts are built again with it. */
	const chartPicks = signal(0);
	const waiting = new Set<Promise<void>>();
	let mounted = true;
	onCleanup(() => {
		mounted = false;
	});
	const awaitChart = (pick: Promise<void>): void => {
		if (waiting.has(pick)) return;
		waiting.add(pick);
		void pick.then(() => {
			waiting.delete(pick);
			if (mounted) chartPicks.set(chartPicks.peek() + 1);
		});
	};

	const showFigureImages = computed(
		() =>
			flag(model.showImages, true) &&
			(nativeRendering() || model.figureCell === undefined || read(model.figureCell) !== undefined),
	);
	const parts = computed((): ReadonlyMap<string, Part> => {
		const out = new Map<string, Part>();
		chartPicks();
		const current = reply();
		if (!current) return out;
		const { answer, displayed } = current;
		const obfuscator = model.obfuscator?.();
		const wireRefs = model.wireRefs?.();
		const finalized = flag(model.finalized, false);
		const live = !finalized && flag(model.transient, false);
		const hide = flag(model.hideThinking, false);
		const folded = flag(model.foldThinking, false);
		const expand = flag(model.expandThinking, false);
		const showImages = flag(model.showImages, true);
		const native = nativeRendering();
		// Tern draws a reply's ```svg fences itself, as vectors in its own palette and fonts, streaming or settled.
		const renderSvg = !native && flag(model.renderSvg, false) && showImages;
		const renderEmbeds = flag(model.renderEmbeds, false);
		const charts = flag(model.tableCharts, false) && showFigureImages();
		const tail = finalized ? undefined : thinkingTail(answer);
		const links = read(model.linkTargets);
		const proseOnly = model.proseOnlyThinking ?? true;
		let tailIndex = -1;
		let lastVisible = -1;
		for (let i = displayed.content.length - 1; i >= 0; i--) {
			const content = displayed.content[i]!;
			if (hasVisibleText(content) || (content.type === "thinking" && thinkingText(content, proseOnly))) {
				tailIndex = i;
				if (lastVisible < 0) lastVisible = i;
				break;
			}
			if (lastVisible < 0 && content.type === "image" && content.data && content.mimeType && showImages) {
				lastVisible = i;
			}
		}
		const toggles = toggled();
		const tokens = answer.usage.reasoningTokens ?? answer.usage.output;
		const textRenderers = read(model.textRenderers) ?? [];
		const thinkingRenderers = read(model.thinkingRenderers) ?? [];
		const offset = model.contentOffset ?? 0;
		const sections = new Map(
			thinkingSections(displayed.content, proseOnly, { mergePlaceholders: native }).map(section => [
				section.start,
				section,
			]),
		);
		let view: AssistantMessage | undefined;
		let thinkingIndex = 0;
		for (let i = 0; i < displayed.content.length; i++) {
			const content = displayed.content[i]!;
			const streaming = live && i === tailIndex;
			if (content.type === "text" && !canonicalizeMessage(content.text)) continue;
			if (content.type === "text") {
				const rendered =
					textRenderers.length > 0
						? renderAssistantText(
								textRenderers,
								(view ??= structuredClone(current.raw)),
								offset + i,
								content.text,
								streaming,
							)
						: content.text;
				if (model.spoken) {
					const text = providerDisplayText(rendered.trim(), obfuscator, streaming, wireRefs);
					out.set(`t${i}`, { kind: "spoken", text: replaceTabs(text) });
					continue;
				}
				let count = 0;
				const slot = (): string => (count++ === 0 ? `t${i}` : `t${i}.${count - 1}`);
				const linked = (text: string): string =>
					links?.size
						? rewriteLinkDestinations(text, href => {
								const target = links.get(href);
								return target === undefined || providerDisplayText(target) !== target ? undefined : target;
							})
						: text;
				const markdown = (text: string, stream: boolean, deferFigures = false, maskTokens = false): void => {
					const original = text.trim();
					const source = native && stream ? holdPartialTableRow(text).trim() : original;
					// Chart or figure generation must not derive an asset or URL from a raw secret token.
					const segments =
						!maskTokens && charts && hasChartTable(source) ? splitTableCharts(source, stream) : undefined;
					if (!segments || segments.length === 1) {
						const nativeSource = stream ? source : linked(source);
						const terminalView = providerTextView(original, obfuscator, stream, wireRefs);
						const nativeView =
							nativeSource === original
								? terminalView
								: providerTextView(nativeSource, obfuscator, stream, wireRefs);
						const shown = nativeView?.text ?? nativeSource;
						out.set(slot(), {
							kind: "text",
							source: terminalView?.text ?? original,
							native: stream && !nativeView?.marks.length ? speculativeStreamingSource(shown) : shown,
							stream,
							deferFigures,
							links,
							marks: nativeView?.marks,
							termChips: terminalView?.termChips,
						});
						return;
					}
					// A terminal chart has a different node kind from the prose at its ordinal.
					for (const [at, segment] of segments.entries()) {
						if (segment.kind === "chart") {
							const key = slot();
							const chart = lookupTableChart(segment.table);
							if (chart instanceof Promise) awaitChart(chart);
							if (!native && chart) out.set(`chart:${key}`, { kind: "chart", source: chart });
							else if (typeof chart === "string")
								out.set(key, { kind: "text", source: "", native: chartFence(chart), stream: false });
						} else {
							const tail = stream && at === segments.length - 1;
							const prose = segment.text.trim();
							out.set(slot(), {
								kind: "text",
								source: prose,
								native: native && tail ? speculativeStreamingSource(prose) : linked(prose),
								stream: tail,
								deferFigures: deferFigures && at === 0,
								links,
							});
						}
					}
				};
				if (providerTextView(rendered, obfuscator, streaming, wireRefs)) {
					markdown(rendered, streaming, false, true);
					continue;
				}
				const candidate = mightHaveFigures(rendered, renderSvg, renderEmbeds);
				// A terminal keeps a streaming reply one run: its figures would commit placeholders to scrollback.
				if (!candidate || (live && !native)) {
					markdown(rendered, streaming, candidate);
					continue;
				}
				const text = streaming && renderEmbeds ? holdPartialEmbed(rendered) : rendered;
				const figures = figureSegments(text, { charts: false, showImages, renderSvg, renderEmbeds });
				if (figures.every(figure => figure.kind === "md")) {
					if (text.trim()) markdown(text, streaming);
					continue;
				}
				let pictures: string[] | undefined;
				for (const [at, figure] of figures.entries()) {
					const picture = native && figure.kind === "embed" && parseEmbed(figure.html)?.kind === "img";
					if (!picture) pictures = undefined;
					if (figure.kind === "md") markdown(figure.text, streaming && at === figures.length - 1);
					else if (figure.kind === "svg" && !showFigureImages())
						markdown("SVG figure · `/copy` for source", false);
					else if (picture) {
						if (pictures) pictures.push(figure.html);
						else out.set(`embeds:${slot()}`, { kind: "embeds", html: (pictures = [figure.html]) });
					} else if (figure.kind !== "chart") out.set(`${figure.kind}:${slot()}`, figure);
				}
			} else if (content.type === "thinking") {
				const section = sections.get(i);
				if (!section) {
					thinkingIndex++;
					continue;
				}
				const thinkingLive =
					live &&
					(native || section.durationMs === undefined) &&
					tail !== undefined &&
					tail >= i &&
					tail <= section.end;
				const sectionStreaming = live && tailIndex >= i && tailIndex <= section.end;
				const collapsed = toggles.get(i) ?? (hide || (!thinkingLive && !expand));
				if (!folded && !hide) {
					// Plain terminals run bare headlines together as one paragraph.
					const terminal = native
						? undefined
						: terminalThinking(displayed.content, i, section.end, proseOnly, thinkingLive);
					const sectionText = terminal?.text ?? section.text;
					const shown = providerTextView(sectionText, obfuscator, sectionStreaming, wireRefs);
					out.set(`k${i}`, {
						kind: "thinking",
						index: i,
						text: shown?.text ?? sectionText,
						marks: shown?.marks,
						termChips: shown?.termChips,
						live: thinkingLive,
						stream: sectionStreaming,
						collapsed,
						tokens: thinkingLive ? tokens : 0,
						durationMs: section.durationMs,
						elapsedMs: section.elapsedMs,
						startedAt: section.startedAt,
						hidden: hide,
						headlines: terminal?.headlines,
						spaceAfter: lastVisible > section.end,
					});
					if (!hide && !collapsed && thinkingRenderers.length > 0) {
						for (let at = i; at <= section.end; at++) {
							const block = displayed.content[at]!;
							if (block.type !== "thinking") continue;
							const currentThinkingIndex = thinkingIndex++;
							const raw =
								"rawThinking" in block && typeof block.rawThinking === "string" ? block.rawThinking : undefined;
							const text =
								raw !== undefined ? block.thinking : formatThinkingForDisplay(block.thinking, proseOnly);
							if (!hasDisplayableThinking(raw ?? block.thinking, text)) continue;
							out.set(`x${at}`, {
								kind: "thinkingExtension",
								contentIndex: offset + at,
								thinkingIndex: currentThinkingIndex,
								text: providerDisplayText(block.thinking, obfuscator, sectionStreaming),
							});
						}
					}
				}
				if (hide || folded || collapsed || thinkingRenderers.length === 0) {
					for (let at = i; at <= section.end; at++) {
						if (displayed.content[at]!.type === "thinking") thinkingIndex++;
					}
				}
				i = section.end;
			} else if (content.type === "image" && content.data && content.mimeType && showImages) {
				out.set(`i${i}`, { kind: "image", image: content, tool: false });
			}
		}
		// What the turn's reads showed the agent: a gallery on a native host, the images inline on a terminal.
		const toolMedia = read(model.toolResultMedia);
		if (toolMedia?.size && showImages && flag(model.showToolResultImages, true)) {
			if (nativeRendering()) out.set("reads", { kind: "reads", media: toolMedia });
			else
				for (const [id, { images, mediaPath }] of toolMedia)
					images.forEach((image, n) => {
						if (image.data && image.mimeType)
							out.set(`r${id}:${n}`, { kind: "image", image, tool: true, path: mediaPath });
					});
		}
		const error = errorPart(displayed, model);
		if (error) out.set("error", { kind: "error", error });
		return out;
	});

	// Grouped reads may finish after the assistant's block has settled in the native host.
	const revise = settledRevision();
	effect(() => {
		if (read(model.toolResultMedia)?.size) untrack(revise);
	});

	const answered = (): boolean => reply()?.answer.content.some(hasVisibleText) ?? false;
	const requestFold = cardExpansion(model.requestExpanded ?? false);
	const showsContent = (): boolean =>
		reply()?.answer.content.some(
			block =>
				block.type === "toolCall" ||
				hasVisibleText(block) ||
				(block.type === "thinking" && canonicalizeMessage(block.thinking) !== ""),
		) ?? false;
	// A reply split around tool calls keeps its request's note on its first block.
	const note = computed(() => {
		const message = reply()?.raw;
		if (!message || !flag(model.finalized, false) || (model.contentOffset ?? 0) > 0) return undefined;
		return requestNote(message);
	});
	const rewound = (): boolean => flag(model.rewound, false);
	const actions = (): boolean => flag(model.actions, false);
	const usage = (): TurnUsageSummary | undefined => read(model.turnUsage);
	const slots = computed(() => [...parts().keys()], { equals: sameSlots });
	const lastThoughtSlot = computed(() => {
		let last: string | undefined;
		for (const [slot, part] of parts()) if (part.kind === "thinking") last = slot;
		return last;
	});
	const activityFooter = (): JSXNode => {
		const footer = model.activityFooter?.();
		return footer ? <col role="omp.activity.usage">{footer}</col> : undefined;
	};
	const thinkingDots = (): { tokens: number; rate: number } | undefined => {
		const current = reply();
		if (flag(model.foldThinking, false)) return undefined;
		if (!current || !flag(model.hideThinking, false) || flag(model.finalized, false)) return undefined;
		if (!flag(model.transient, false) || thinkingTail(current.answer) === undefined) return undefined;
		return {
			tokens: current.answer.usage.reasoningTokens ?? current.answer.usage.output,
			rate: read(model.thinkingRate) ?? 0,
		};
	};

	return (
		<col
			role={() => (rewound() ? "omp.assistant.rewound" : "omp.assistant")}
			at={() => reply()?.answer.timestamp}
			// Aborted, a user's interrupt included (it draws no label); a silent abort ends the reply as done.
			interrupted={() => {
				const answer = reply()?.answer;
				return answer?.stopReason === "aborted" && !isSilentAbort(answer) ? true : undefined;
			}}
			actions={() => {
				const at = reply()?.answer.timestamp;
				return usage() && answered() && at !== undefined && !rewound() && actions()
					? {
							hold: turnHoldEntries("assistant", {
								id: "copy-answer",
								label: "Copy reply",
								icon: "copy",
							}),
						}
					: undefined;
			}}
			term={() => ({ thinkingDots: thinkingDots() })}
			onAction={(act, event) => {
				if (act === "fleet.thread") {
					// A mention chip in the prose: open that item.
					if (event.value) model.fleet?.openMention(event.value);
				} else if (act === "copy-error") {
					const part = parts().get("error");
					if (part?.kind === "error" && part.error.kind === "failed") model.onAction?.(act, part.error.text);
				} else if (act === "copy-request") {
					const trace = read(model.request);
					if (trace) model.onAction?.(act, requestDiagnostics(trace));
				} else if (act === "copy-answer") {
					const obfuscator = model.obfuscator?.();
					const wireRefs = model.wireRefs?.();
					const streaming = flag(model.transient, false);
					const blocks = reply()?.answer.content.flatMap(block =>
						block.type === "text" && hasVisibleText(block)
							? [providerDisplayText(block.text.trim(), obfuscator, streaming, wireRefs)]
							: [],
					);
					if (blocks?.length) model.onAction?.(act, blocks.join("\n\n"));
				} else model.onAction?.(act);
			}}
			onToggle={(collapsed, event) => {
				if (event.key === "request") requestFold.toggle(collapsed);
			}}
		>
			{() => (lastThoughtSlot() === undefined ? activityFooter() : undefined)}
			<For each={slots}>
				{slot => (
					<>
						<ReplyPart
							slot={slot}
							part={() => parts().get(slot)}
							activityEdge={() => {
								const edge = read(model.activityEdge);
								return edge === "last" && slot !== lastThoughtSlot() ? "branch" : edge;
							}}
							now={now}
							figureCell={model.figureCell}
							figureRows={model.figureRows}
							embedHost={model.embedHost}
							showFigureImages={showFigureImages}
							rate={() => read(model.thinkingRate) ?? 0}
							onThinkingToggle={toggleThinking}
							thinkingRenderers={() => read(model.thinkingRenderers) ?? []}
							fleet={model.fleet}
						/>
						{() => (slot === lastThoughtSlot() ? activityFooter() : undefined)}
					</>
				)}
			</For>
			<RequestLine
				trace={() => read(model.request)}
				content={showsContent}
				finalized={() => flag(model.finalized, false)}
				expanded={requestFold.expanded}
				actions={actions}
				delayMs={() => read(model.requestDelayMs)}
			/>
			{() => {
				const info = read(model.servedModelMismatch);
				return info && <ServedModelMarker info={info} />;
			}}
			{() => {
				const info = read(model.cacheInvalidation);
				return info && <CacheMissMarker info={info} />;
			}}
			{() => {
				const label = note();
				return label && <RequestNote label={label} />;
			}}
			{() => rewound() && <badge key="rewound" text="↺ rewound" tone="muted" role="omp.assistant.rewound-tag" />}
			{() => {
				const summary = usage();
				if (!summary) return undefined;
				const copy = answered() && actions();
				const line = formatTurnUsage(summary, read(model.usageItems));
				if (!line && !copy) return undefined;
				const message = reply()?.raw;
				const facts = line && message && requestFacts(message);
				return (
					<row
						key="turn-usage"
						role="omp.turn.usage"
						gap="xs"
						align="center"
						title={facts ? `${line.title} · ${facts}` : line?.title}
					>
						{copy && [
							<icon
								key="copy"
								name="copy"
								role="omp.turn.copy"
								title="Copy answer"
								aria="Copy answer"
								actions={{ click: "copy-answer" }}
							/>,
							line && <text key="dot" text="·" />,
						]}
						{line && <text key="text" text={line.text} />}
					</row>
				);
			}}
		</col>
	);
}

function sameSlots(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((slot, i) => slot === b[i]);
}

function errorPart(message: AssistantMessage, model: AssistantMessageModel): ErrorPart | undefined {
	const presentation = resolveAssistantErrorPresentation(message);
	const obfuscator = model.obfuscator?.();
	if (presentation.kind === "compact-recovered") {
		const { detail, outcome, text } = presentation;
		return {
			kind: "recovered",
			attempt: message.retryRecovery?.attempt ?? 1,
			body: providerDisplayText(detail && detail !== outcome ? `${detail}\n${outcome}` : outcome, obfuscator),
			note: providerDisplayText(text, obfuscator),
		};
	}
	if (presentation.kind !== "full" || !assistantShowsError(message)) return undefined;
	if (model.errorHeld !== undefined && read(model.errorHeld)) return undefined;
	const preview = providerDisplayText(presentation.text, obfuscator);
	if (message.stopReason === "aborted") return { kind: "abort", text: preview };
	const { code, detail } = errorParts(preview);
	const expanded = model.errorExpanded === undefined ? false : read(model.errorExpanded);
	const pinned = model.errorPinned === undefined ? false : read(model.errorPinned);
	return {
		kind: "failed",
		code,
		text: detail,
		preview,
		actions: message.stopReason === "error" && (model.actions === undefined ? false : read(model.actions)),
		termHidden: message.stopReason === "error" && pinned && !expanded,
		...(expanded ? {} : { lines: ERROR_PREVIEW_ROWS }),
	};
}

function thinkingTokenTitle(tokens: number | undefined): string | undefined {
	return tokens !== undefined && tokens > 0 ? `${formatNumber(tokens)} tokens` : undefined;
}

/** Native progress row shared by visible and hidden live thinking. */
function LiveThinkingHead(props: {
	key: string;
	role?: string;
	progress: () => { start?: number; tokens: number } | undefined;
	now: () => number;
	rate: () => number;
}): JSXNode {
	return (
		<row key={props.key} role={props.role} gap="sm" title={() => thinkingTokenTitle(props.progress()?.tokens)}>
			<spinner style="starburst" role="omp.thinking.spin" />
			<text spans={[{ t: "Thinking…", s: "muted" }]} />
			<elapsed
				age={() => {
					const start = props.progress()?.start;
					return start === undefined ? 0 : Math.max(0, untrack(props.now) - start);
				}}
				format="short"
			/>
			{() => {
				const rate = Math.round(props.rate() * 10) / 10;
				return rate >= 0.05 && <rate value={rate} unit="tok/s" />;
			}}
		</row>
	);
}

/** One part of the reply, kept by slot. */
function ReplyPart(props: {
	slot: string;
	part: () => Part | undefined;
	activityEdge: () => ActivityEdge | undefined;
	now: () => number;
	figureCell?: Reactive<FigureCell | undefined>;
	figureRows?: Reactive<number | undefined>;
	embedHost?: EmbedHost;
	showFigureImages: () => boolean;
	rate: () => number;
	thinkingRenderers: () => readonly AssistantThinkingRenderer[];
	fleet: FleetView | undefined;
	onThinkingToggle: (index: number, collapsed: boolean) => void;
}): JSXNode {
	const initial = untrack(props.part);
	const kind = initial?.kind;
	const slot = props.slot;
	if (kind === "spoken") {
		return (
			<text
				key={slot}
				role="omp.assistant.spoken"
				wrap="word"
				spans={() => {
					const part = props.part();
					return part?.kind === "spoken" ? [{ t: part.text, s: "accent em" }] : [];
				}}
			/>
		);
	}
	if (kind === "text") {
		const text = (): Extract<Part, { kind: "text" }> | undefined => {
			const part = props.part();
			return part?.kind === "text" ? part : undefined;
		};
		// Settled prose only: a streaming tail may hold half a reference.
		const prose = computed(() => {
			const part = text();
			if (!part) return undefined;
			const fleet = part.stream ? undefined : props.fleet?.mentions(part.native, part.marks);
			return fleet ?? { text: part.native, marks: part.marks };
		});
		return (
			<md
				key={slot}
				text={() => prose()?.text ?? ""}
				marks={() => prose()?.marks}
				stream={() => (text()?.stream ? true : undefined)}
				// Held before it was trimmed: a second hold would take the finished row for a partial one.
				prepared={() => (text()?.stream ? true : undefined)}
				term={() => ({
					source: text()?.source,
					chips: text()?.termChips,
					links: text()?.links,
					deferFigures: text()?.deferFigures,
				})}
			/>
		);
	}
	if (kind === "chart") {
		const source = computed(() => {
			const part = props.part();
			return part?.kind === "chart" ? part.source : undefined;
		});
		return (
			<ChartFigure
				source={source}
				nodeKey={slot}
				inline
				cell={props.figureCell}
				maxRows={props.figureRows}
				theme={currentTheme}
			/>
		);
	}
	if (kind === "svg") {
		const source = computed(() => {
			const part = props.part();
			return part?.kind === "svg" ? part.source : "";
		});
		return (
			<SvgFence
				source={source}
				nodeKey={slot}
				cell={props.figureCell}
				maxRows={props.figureRows}
				theme={currentTheme}
			/>
		);
	}
	if (kind === "embed") {
		const html = computed(() => {
			const part = props.part();
			return part?.kind === "embed" ? part.html : "";
		});
		const embed = computed(() => parseEmbed(html()));
		return (
			<EmbedFigure
				embed={embed}
				nodeKey={slot}
				showImages={props.showFigureImages}
				host={props.embedHost}
				cell={props.figureCell}
				maxRows={props.figureRows}
				theme={currentTheme}
			/>
		);
	}
	if (kind === "embeds") {
		const html = (): readonly string[] => {
			const part = props.part();
			return part?.kind === "embeds" ? part.html : [];
		};
		// By position: a streaming reply only appends pictures, so each keeps its node (and its loaded blob).
		return (
			<col key={slot} role="omp.embeds">
				<Index each={html}>
					{(source, n) => (
						<EmbedFigure
							embed={computed(() => parseEmbed(source()))}
							nodeKey={`${slot}.${n}`}
							showImages={props.showFigureImages}
							host={props.embedHost}
							cell={props.figureCell}
							maxRows={props.figureRows}
							theme={currentTheme}
						/>
					)}
				</Index>
			</col>
		);
	}
	if (kind === "thinkingStatus") {
		return (
			<LiveThinkingHead
				key={slot}
				role="omp.thinking.live"
				progress={() => {
					const part = props.part();
					return part?.kind === "thinkingStatus" ? part : undefined;
				}}
				now={props.now}
				rate={props.rate}
			/>
		);
	}
	if (kind === "thinking") {
		const thinking = (): ThinkingPart | undefined => {
			const part = props.part();
			return part?.kind === "thinking" ? part : undefined;
		};
		const live = (): boolean => thinking()?.live === true;
		return (
			<ActivityBranch edge={props.activityEdge}>
				<section
					key={slot}
					role={() => (live() ? "omp.thinking.live" : "omp.thinking")}
					collapsible
					collapsed={() => thinking()?.collapsed ?? true}
					onToggle={collapsed => {
						const part = thinking();
						if (part) props.onThinkingToggle(part.index, collapsed);
					}}
					took={() => {
						const duration = thinking()?.durationMs;
						return duration === undefined ? undefined : Math.max(0, Math.round(duration));
					}}
					term={() => ({
						hidden: thinking()?.hidden,
						spaceAfter: thinking()?.spaceAfter,
					})}
				>
					{() =>
						live() ? (
							<row key="head" gap="sm" title={title}>
								<spinner style="starburst" role="omp.thinking.spin" />
								<text spans={[{ t: "Thinking…", s: "muted" }]} />
								<elapsed
									age={() => {
										const part = thinking();
										const age =
											part?.startedAt === undefined ? 0 : Math.max(0, untrack(props.now) - part.startedAt);
										return (part?.elapsedMs ?? 0) + age;
									}}
									format="short"
								/>
								{() => {
									const rate = Math.round(props.rate() * 10) / 10;
									return rate >= 0.05 && <rate value={rate} unit="tok/s" />;
								}}
							</row>
						) : (
							<text key="head" spans={() => [{ t: thoughtLabel(thinking()), s: "muted" }]} title={title} />
						)
					}
					<md
						key="body"
						// A thought's links stay as written, as in the terminal: no extension scheme is routed from it.
						links={[]}
						text={() => {
							const part = thinking();
							return part?.stream && !part.marks?.length
								? speculativeStreamingSource(part.text)
								: (part?.text ?? "");
						}}
						marks={() => thinking()?.marks}
						stream={() => (thinking()?.stream ? true : undefined)}
						term={() => ({
							source: thinking()?.text,
							chips: thinking()?.termChips,
							headlines: thinking()?.headlines,
						})}
					/>
				</section>
			</ActivityBranch>
		);
	}
	if (kind === "thinkingExtension") {
		// A renderer's `requestRender` draws it again.
		const revision = signal(0);
		const requestRender = (): void => revision.set(untrack(revision) + 1);
		return (
			<col key={slot} role="omp.thinking.extension">
				{() => {
					revision();
					const part = props.part();
					if (part?.kind !== "thinkingExtension") return undefined;
					const theme = extensionTheme(currentTheme());
					const context = {
						contentIndex: part.contentIndex,
						thinkingIndex: part.thinkingIndex,
						text: part.text,
						requestRender,
					};
					return props.thinkingRenderers().map(renderer => renderExtension(() => renderer(context, theme)));
				}}
			</col>
		);
	}
	if (initial?.kind === "reads") {
		return (
			<ReadGallery
				nodeKey={slot}
				media={() => {
					const part = props.part();
					return part?.kind === "reads" ? part.media : initial.media;
				}}
			/>
		);
	}
	if (initial?.kind === "image") {
		return (
			<ImageNode
				image={initial.image}
				nodeKey={slot}
				alt={initial.image.mimeType}
				path={() => {
					const current = props.part();
					return current?.kind === "image" ? current.path : undefined;
				}}
				term={{ tool: initial.tool, mime: initial.image.mimeType }}
			/>
		);
	}
	if (kind === "error") return <ErrorPartNode part={props.part} />;
	return undefined;
}

/** The turn-ending error, abort label or recovered-retry note. */
function ErrorPartNode(props: { part: () => Part | undefined }): JSXNode {
	const error = (): ErrorPart | undefined => {
		const part = props.part();
		return part?.kind === "error" ? part.error : undefined;
	};
	const kind = computed(() => error()?.kind);
	return () => {
		switch (kind()) {
			case "abort":
				return untrack(() => (
					<text
						propKey="error"
						role="omp.assistant.abort"
						spans={() => {
							const e = error();
							return e?.kind === "abort" ? [{ t: e.text, s: "error" }] : [];
						}}
						wrap="word"
					/>
				));
			case "recovered":
				return untrack(() => {
					const recovered = (): Extract<ErrorPart, { kind: "recovered" }> | undefined => {
						const e = error();
						return e?.kind === "recovered" ? e : undefined;
					};
					return (
						<section
							propKey="error"
							role="omp.assistant.recovered"
							head={() => {
								const attempt = recovered()?.attempt ?? 1;
								return [
									{
										t: `↻ Recovered after ${attempt} ${attempt === 1 ? "retry" : "retries"}`,
										s: "muted",
									},
								];
							}}
							collapsible
							collapsed
							term={() => ({ note: recovered()?.note })}
						>
							<text spans={() => [{ t: recovered()?.body ?? "", s: "mono" }]} wrap="word" />
						</section>
					);
				});
			case "failed":
				return untrack(() => <FailedTurn error={error} />);
			default:
				return undefined;
		}
	};
}

/** A failed request: "Request failed" with its status chip, the message once, and its actions. */
function FailedTurn(props: { error: () => ErrorPart | undefined }): JSXNode {
	const failed = (): Extract<ErrorPart, { kind: "failed" }> | undefined => {
		const e = props.error();
		return e?.kind === "failed" ? e : undefined;
	};
	const button = (act: string, label: string, keys: readonly string[], title: string): JSXNode => (
		<row key={act} gap="xs" role="omp.error.action" actions={{ click: act }} title={title}>
			<text text={label} />
			{keys.length > 0 && <kbd keys={keys} />}
		</row>
	);
	return (
		<card
			propKey="error"
			role="omp.error"
			tone="error"
			term={() => ({
				preview: failed()?.preview,
				hidden: failed()?.termHidden,
			})}
		>
			<row key="head" gap="sm">
				<text spans={[{ t: "Request failed", s: "error strong" }]} />
				{() => {
					const code = failed()?.code;
					return code && <badge text={code} tone="error" role="omp.error.code" />;
				}}
			</row>
			<text
				propKey="message"
				role="omp.error.message"
				spans={(): TspSpan[] => [{ t: failed()?.text ?? "", s: "mono" }]}
				wrap="word"
				lines={() => failed()?.lines}
			/>
			{() =>
				failed()?.actions && (
					<row key="actions" gap="sm" role="omp.error.actions">
						{button("retry", "Retry", ["F5"], "Retry the failed turn")}
						{button("copy-error", "Copy error", [], "Copy the error message")}
						{button("switch-model", "Switch model", ["⌥P"], "Pick another model for this session")}
					</row>
				)
			}
		</card>
	);
}
