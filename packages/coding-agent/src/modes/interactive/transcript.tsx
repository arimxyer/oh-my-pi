/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The live transcript blocks the interactive mode presents: assistant
 * replies, tool calls (cards, read groups, reply writes) and user `!`/`$`
 * runs, each wired to the view's reactive display flags and to the extension
 * transcript presenters, plus a registry of what each block shows.
 *
 * Settle rules: a reply settles when its view is finalized; a card on its
 * final result (a parked background card keeps taking frames: natively they
 * repaint, a terminal retires it as it was) unless the result gives way to the
 * next call (a `wait` poll whose jobs still run), which the event controller
 * seals; a read group only when sealed; a run once it completes. A live block
 * holds every block after it out of terminal scrollback, so a `todo` snapshot
 * settles too, though a later update may still replace it; a live one that
 * completed tasks stays live while their strike plays.
 */
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	type Accessor,
	batch,
	computed,
	effect,
	type Host,
	type JSXNode,
	nativeRendering,
	onCleanup,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { TspText } from "@oh-my-pi/pi-wire";
import type {
	TranscriptBlock as PresentedTranscriptBlock,
	TranscriptEvent,
	TranscriptPresentation,
	TranscriptPresenter as PresenterFn,
} from "../../extensibility/extensions/render-types";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { buildWireReferenceResolver, type WireReferenceResolver } from "../../atoms";
import { type AgentViewSession, isLocalAgentSession } from "../../session/agent-session-handle";
import type { BashExecutionMessage, PythonExecutionMessage } from "../../session/transcript/messages";
import type { ToolActivityMode } from "../settings";
import { isReplyWrite, replyDisplayMessage } from "../../session/transcript/reply-write";
import { thinkingSections } from "../../session/transcript/thinking-display";
import { messageBlock, readTranscriptPresentation } from "../../session/transcript/transcript-presentation";
import { capturePage } from "../../tools/browser/page-shot";
import { type SpotlightDetails, spotlightDetails } from "../../tools/details/spotlight";
import { TODO_STRIKE_FRAME_MS, TODO_STRIKE_TOTAL_FRAMES } from "../../tools/details/todo";
import { isWaitingPollDetails } from "../../tools/details/wait";
import { presentShellInspector } from "../../ui/apps/shell-visualizer";
import "../../ui/tools";
// The terminal looks of what the presenter mounts (tool presenters register their own).
import "../../ui/styles/messages";
import "../../ui/styles/tools";
import "../../ui/styles/transcript/exec-run";
import "../../ui/styles/transcript/read-group";
import { defaultPresenter } from "../../ui/tools/default";
import { toolEditMode } from "../../ui/tools/edit";
import { legacyPresenter, type LegacyToolRenderer } from "../../ui/tools/legacy";
import { toolPresenter } from "../../ui/tools/registry";
import type { ToolCommandMounted } from "../../ui/tools/tool-command";
import type { UsageRowProps } from "../../ui/overlays/panels/usage-row";
import { activitySummary } from "../../ui/overlays/pickers/agent-hub-model";
import type { BlockOptions, Shell, TranscriptBlock, ViewList } from "../../ui/shell";
import { holdSettle, mountNode } from "../../ui/shell";
import { type ExecRun, ExecRunBlock } from "../../ui/transcript/exec-run";
import { ActivityBranch } from "../../ui/transcript/activity-tree";
import { toolActivityLabel } from "../../ui/transcript/activity-label";
import type { FleetView } from "../../ui/fleet/types";
import { cardExpansion } from "../../ui/transcript/expansion";
import { PresentedBlock, presentedMode } from "../../ui/transcript/figures/presented-block";
import { SpotlightNotice } from "../../ui/transcript/figures/spotlight";
import type { FigureCell } from "../../ui/transcript/figures/svg";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
	thinkingTail,
	type ToolResultMedia,
} from "../../ui/transcript/messages/assistant-message";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { providerDisplayData } from "../../ui/transcript/provider-text";
import { ThinkingRateMeter } from "../../session/transcript/thinking-speed";
import { ReadGroup, ReadGroupBlock, type ReadResult } from "../../ui/transcript/read-group";
import { ToolBlock, ToolCall, type ToolCallResult, type ToolPresentation } from "../../ui/transcript/tool-block";
import { fileChangeCalls } from "../../session/transcript/file-change-calls";
import { TodoReminder, TtsrNotice } from "../../ui/transcript/messages/notices";
import { type MessageFaceEnv, type MessageFaceOptions, messageFace } from "./messages";
import type {
	AssistantView,
	ExecRunPresentation,
	PendingTool,
	PresentAssistantOptions,
	ToolCallSpec,
	TranscriptEntry,
} from "../types";
import { toolCallSummary } from "../view-model/overlays/agent-activity";
import { ToolRuns } from "./tool-runs";

/** The view's display flags, as signals every block reads. */
export interface DisplayFlags {
	readonly toolOutputExpanded: Signal<boolean>;
	/** `display.toolActivity`. */
	readonly toolActivity: Signal<ToolActivityMode>;
	/** `display.followActiveActivity`: open the current live activity list until the next reply. */
	readonly followActiveActivity: Signal<boolean>;
	/** `display.ircPreview`: collapsed message bodies in grouped activity. */
	readonly ircPreview: Signal<boolean>;
	/** Thinking hidden (the effective state: the setting, or thinking off with nothing to reveal). */
	readonly hideThinking: Signal<boolean>;
	readonly proseOnlyThinking: Signal<boolean>;
	readonly expandThinkingBlocks: Signal<boolean>;
	/** `terminal.showImages`. */
	readonly showImages: Signal<boolean>;
	/** `tui.renderSvg`. */
	readonly renderSvg: Signal<boolean>;
	/** `tui.renderEmbeds`. */
	readonly renderEmbeds: Signal<boolean>;
	/** Cell size when the terminal supports inline pictures. */
	readonly figureCell: Signal<FigureCell | undefined>;
	/** Rows a reply's figure may take (a share of the terminal's); undefined: as tall as it draws. */
	readonly figureRows: Signal<number | undefined>;
	/** Tables get charts (the main session's do, a focused subagent's do not). */
	readonly tableCharts: Accessor<boolean>;
	/** Show bash commands through the shell engine's presentation (`display.shellVisualization`). */
	readonly shellVisualization: Signal<boolean>;
	/** `mcp.renderMarkdownResults`. */
	readonly mcpMarkdown: Signal<boolean>;
	/** `read.toolResultPreview`. */
	readonly readPreview: Signal<boolean>;
}

/** What the presenter needs from the interactive mode. */
export interface PresenterHost {
	/**
	 * Where blocks mount (`transcript`), the host whose scrollback a changed presentation replays
	 * (none: no scrollback), and where a block opens a page of its own (a bash card's inspector).
	 */
	readonly shell: Pick<Shell, "transcript" | "host" | "overlays" | "size">;
	readonly viewSession: AgentViewSession;
	/** Current view's local obfuscator, when available. Not needed to mask unknown placeholders. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	readonly display: DisplayFlags;
	/** The `pendingShell` slot's runs. */
	readonly pendingShellRuns: ViewList;
	/** Destinations of the viewed session's resolved prose links. */
	linkTargets(): ReadonlyMap<string, string>;
	/** Open the Spotlight sheet of a shaped tool result (its notice's action); `reduced` is the text the model saw. */
	openSpotlight?(spotlight: SpotlightDetails, reduced: string): void;
	/** A reply's transcript action (`retry`, `copy-answer`, …). */
	onAssistantAction?(act: string, message: AssistantMessage | undefined, copyText?: string): void;
	/** The session's fleet: task rows unfold as threads, prose mentions of its items become chips. */
	readonly fleet?: FleetView;
	/** What message faces read (prompts, custom messages, summaries). */
	readonly messages: MessageFaceEnv;
}

const kEntry = Symbol("omp.transcriptEntry");

/** A block tagged with what it shows. */
interface EntryTagged extends TranscriptBlock {
	[kEntry]?: TranscriptEntry;
}

/** A deferred run and the block that shows it until the turn ends. */
interface PendingRun {
	readonly run: ExecRun;
	readonly message: Signal<BashExecutionMessage | PythonExecutionMessage>;
}

/** A live run not yet represented by a persisted transcript entry. */
interface UnrecordedRun extends PendingRun {
	readonly session: AgentViewSession;
	readonly sessionId: string;
	readonly parentId: string | null;
	deferred: boolean;
	block?: TranscriptBlock;
}

/** See the module docs. */
export class TranscriptPresenter {
	readonly #host: PresenterHost;
	readonly #presenters = signal<readonly PresenterFn[]>([]);
	/** Bumped to ask the presenters again. */
	readonly #presentationRevision = signal(0);
	/** Bumped when the extensions' assistant renderers change. */
	readonly #rendererRevision = signal(0);
	/** Per presented id: bumped when a refresh names it (see {@link refreshPresentation}). */
	readonly #idRevisions = new Map<string, Signal<number>>();
	/** A history replay asked for and not yet drawn (one per frame however many retired blocks changed). */
	#replayOwed = false;
	/** The host whose frames clear {@link #replayOwed}, and how to stop watching them. */
	#frameWatch: { readonly host: Host; readonly unwatch: () => void } | undefined;
	#pendingRuns: PendingRun[] = [];
	readonly #unrecordedRuns = new Map<ExecRun, UnrecordedRun>();
	/** The last prompt drawn with no reply after it yet: the next reply's opening emoji reacts on it. */
	#reactionTarget: Signal<string | undefined> | undefined;
	#wireRefsCache:
		| {
				messages: readonly AgentMessage[];
				messageCount: number;
				mentionCount: number;
				resolver: WireReferenceResolver;
		  }
		| undefined;

	#wireRefs = (): WireReferenceResolver => {
		const session = this.#host.viewSession;
		const messages = session.messages;
		const mentions = isLocalAgentSession(session) ? session.modelMentions : [];
		const cached = this.#wireRefsCache;
		if (
			cached &&
			cached.messages === messages &&
			cached.messageCount === messages.length &&
			cached.mentionCount === mentions.length
		) {
			return cached.resolver;
		}
		const resolver = buildWireReferenceResolver(messages, mentions);
		this.#wireRefsCache = {
			messages,
			messageCount: messages.length,
			mentionCount: mentions.length,
			resolver,
		};
		return resolver;
	};
	/** The newest retained card; cleared with its mount so discarded calls stay collectable. */
	#newestTool: { readonly call: ToolCall; readonly block: Accessor<TranscriptBlock | undefined> } | undefined;
	readonly #toolRuns: ToolRuns;

	constructor(host: PresenterHost) {
		this.#host = host;
		this.#toolRuns = new ToolRuns({
			blocks: () => host.shell.transcript.blocks(),
			entryOf: block => this.transcriptEntry(block),
			grouped: () => !nativeRendering() && host.display.toolActivity() === "grouped",
			expandAll: () => host.display.toolOutputExpanded(),
			followActive: host.display.followActiveActivity,
			redraw: blocks => {
				if (blocks.some(block => untrack(() => host.shell.transcript.retired(block)))) this.#oweReplay();
			},
		});
		host.shell.transcript.stickyHeader = (node, row) => {
			const block = host.shell.transcript.blockOf(node);
			return block ? this.#toolRuns.stickyHead(block, row) : undefined;
		};
	}

	readonly #obfuscator = (): SecretObfuscator | undefined => {
		const host = this.#host;
		if (host.obfuscator) return host.obfuscator();
		const session = host.viewSession;
		return isLocalAgentSession(session) ? session.obfuscator : undefined;
	};

	/** Install the extension transcript presenters; true when the set changed. */
	setPresenters(presenters: readonly PresenterFn[]): boolean {
		const current = this.#presenters.peek();
		if (current.length === presenters.length && current.every((presenter, i) => presenter === presenters[i]))
			return false;
		this.#presenters.set(presenters);
		return true;
	}

	/**
	 * Hand every reply the extensions' current text and thinking renderers (a suspension, a resume or
	 * the `extensionRenderers.assistantText` toggle changed them); live replies redraw.
	 */
	refreshRenderers(): void {
		this.#rendererRevision.set(this.#rendererRevision.peek() + 1);
	}

	/**
	 * Ask the presenters again for the blocks `ids` names, every block without `ids`. A changed block
	 * on screen repaints; one with rows in scrollback replays history (once per frame).
	 */
	refreshPresentation(ids?: Iterable<string>): void {
		if (!ids) {
			this.#presentationRevision.set(this.#presentationRevision.peek() + 1);
			return;
		}
		batch(() => {
			for (const id of ids) {
				const revision = this.#idRevisions.get(id);
				revision?.set(revision.peek() + 1);
			}
		});
	}

	#revisionOf(id: string): number {
		let revision = this.#idRevisions.get(id);
		if (!revision) {
			revision = signal(0);
			this.#idRevisions.set(id, revision);
		}
		return revision();
	}

	/**
	 * Watch `presentation` for the life of the current owner (a block's mount): when its answer changes
	 * while `block` has rows in scrollback, history replays (coalesced to one per frame).
	 */
	#watchPresentation(block: () => TranscriptBlock | undefined, presentation: Accessor<unknown>): void {
		let last: string | undefined;
		effect(() => {
			const key = JSON.stringify(presentation() ?? null);
			if (last !== undefined && key !== last) {
				const shown = untrack(block);
				if (shown && untrack(() => this.#host.shell.transcript.retired(shown))) this.#oweReplay();
			}
			last = key;
		});
	}

	/** Replay history before the next frame, once however many changes ask for it before then. */
	#oweReplay(): void {
		if (this.#replayOwed) return;
		const host = this.#host.shell.host;
		if (!host) return;
		if (this.#frameWatch?.host !== host) {
			this.#frameWatch?.unwatch();
			this.#frameWatch = {
				host,
				unwatch: host.onFrame(() => {
					this.#replayOwed = false;
				}),
			};
		}
		this.#replayOwed = true;
		host.replayHistory();
	}

	/** The presenters' answer for `block` (the first other than `undefined`); `undefined` draws it in full. */
	presentationOf(block: Parameters<PresenterFn>[0]): TranscriptPresentation {
		this.#presentationRevision();
		this.#revisionOf(block.id);
		for (const presenter of this.#presenters()) {
			let answer: TranscriptPresentation | null;
			try {
				answer = readTranscriptPresentation(presenter(block));
			} catch {
				continue;
			}
			if (answer === null) return "full";
			if (answer !== undefined) return answer;
		}
		return undefined;
	}

	/** What `block` shows, undefined for static blocks. */
	transcriptEntry(block: TranscriptBlock): TranscriptEntry | undefined {
		return (block as EntryTagged)[kEntry];
	}

	/** Record what a block the mode mounted itself shows. */
	register(block: TranscriptBlock, entry: TranscriptEntry): void {
		(block as EntryTagged)[kEntry] = entry;
	}

	/** Live event provenance and lifecycle, kept separate from replayed presentation. */
	noteActivity(block?: TranscriptBlock): void {
		this.#toolRuns.noteActivity(block);
	}

	// ─── Assistant replies ──────────────────────────────────────────────────

	presentAssistant(message?: AssistantMessage, options?: PresentAssistantOptions): AssistantView {
		const { display } = this.#host;
		// A reply reacts on the prompt right above it; a later reply has another before it.
		const reactionTarget = this.#reactionTarget;
		this.#reactionTarget = undefined;
		const signals = {
			message: signal<AssistantMessage | undefined>(message),
			transient: signal(false),
			finalized: signal(message !== undefined),
			linkTargets: signal<ReadonlyMap<string, string>>(options?.linkTargets ?? this.#host.linkTargets()),
			toolResultMedia: signal<ReadonlyMap<string, ToolResultMedia>>(new Map()),
			cacheInvalidation: signal<AssistantView["cacheInvalidation"] extends Signal<infer T> ? T : never>(undefined),
			servedModelMismatch:
				signal<AssistantView["servedModelMismatch"] extends Signal<infer T> ? T : never>(undefined),
			turnUsage: signal<AssistantView["turnUsage"] extends Signal<infer T> ? T : never>(undefined),
			rewound: signal(false),
			errorPinned: signal(false),
			errorExpanded: signal(false),
		};
		const thinkingRate = signal(0);
		const self = signal<TranscriptBlock | undefined>(undefined);
		const sessionManager = this.#host.viewSession.sessionManager;
		const model: AssistantMessageModel = {
			message: signals.message,
			obfuscator: this.#obfuscator,
			wireRefs: this.#wireRefs,
			transient: signals.transient,
			finalized: signals.finalized,
			hideThinking: display.hideThinking,
			expandThinking: display.expandThinkingBlocks,
			proseOnlyThinking: display.proseOnlyThinking.peek(),
			foldThinking: () => this.#toolRuns.folded(self()),
			activityEdge: () => this.#toolRuns.edge(self()),
			activityFooter: () => this.#toolRuns.footer(self()),
			showImages: display.showImages,
			renderSvg: display.renderSvg,
			renderEmbeds: display.renderEmbeds,
			figureCell: display.figureCell,
			figureRows: display.figureRows,
			embedHost: { cwd: () => sessionManager.getCwd(), capturePage },
			showToolResultImages: () => display.toolActivity() !== "hidden" && !this.#toolRuns.folded(self()),
			tableCharts: display.tableCharts,
			toolResultMedia: signals.toolResultMedia,
			linkTargets: signals.linkTargets,
			...(options?.tone ? { tone: options.tone } : {}),
			errorExpanded: () => signals.errorExpanded() || display.toolOutputExpanded(),
			errorPinned: signals.errorPinned,
			cacheInvalidation: signals.cacheInvalidation,
			servedModelMismatch: signals.servedModelMismatch,
			turnUsage: signals.turnUsage,
			rewound: signals.rewound,
			thinkingRate,
			...(this.#host.fleet ? { fleet: this.#host.fleet } : {}),
			actions: this.#host.onAssistantAction !== undefined,
			textRenderers: () => {
				this.#rendererRevision();
				return this.#host.viewSession.extensionRunner?.getAssistantTextRenderers() ?? [];
			},
			thinkingRenderers: () => {
				this.#rendererRevision();
				return this.#host.viewSession.extensionRunner?.getAssistantThinkingRenderers() ?? [];
			},
			...(options?.contentOffset !== undefined ? { contentOffset: options.contentOffset } : {}),
			// A reply reacts only on the prompt right above it; a later one keeps its opening emoji.
			...(reactionTarget
				? { onReaction: (emoji: string | undefined) => reactionTarget.set(emoji) }
				: { reacts: false }),
			...(this.#host.onAssistantAction
				? {
						onAction: (act: string, copyText?: string) =>
							this.#host.onAssistantAction?.(act, signals.message.peek(), copyText),
					}
				: {}),
		};
		const factory = () => {
			this.#toolRuns.watch(self);
			// The reply settles once nothing streams into it any more.
			effect(() => {
				if (signals.finalized()) this.#settleSoon(() => view.block);
			});
			// The live thinking speed: sampled from streamed updates while the reply's tail is thinking
			// (a final update's usage jump is no stream sample); back to 0 once the thinking stops.
			const meter = new ThinkingRateMeter();
			let thinking = false;
			effect(() => {
				const current = signals.message();
				const live =
					current !== undefined &&
					signals.transient() &&
					!signals.finalized() &&
					thinkingTail(current) !== undefined;
				untrack(() => {
					if (live) {
						thinking = true;
						thinkingRate.set(meter.sample(current.usage.reasoningTokens ?? current.usage.output));
					} else if (thinking) {
						thinking = false;
						meter.stop();
						thinkingRate.set(0);
					}
				});
			});
			onCleanup(() => this.#toolRuns.remove(untrack(self)));
			if (nativeRendering()) return <AssistantMessageBlock model={model} />;
			return (
				<col role="omp.tool.slot">
					{() => this.#toolRuns.summary(self())}
					<AssistantMessageBlock model={model} />
				</col>
			);
		};
		const block = this.#mount(factory, {
			before: options?.before,
			compact: () => this.#toolRuns.edge(self()) !== undefined,
		});
		self.set(block);
		const view: AssistantView = {
			block,
			model,
			...signals,
			setToolResultMedia: (toolCallId, media) =>
				signals.toolResultMedia.update(current => new Map(current).set(toolCallId, media)),
		};
		this.register(block, { kind: "assistant", view });
		const thinkingLive = computed(() => {
			const message = signals.message();
			return (
				signals.transient() && !signals.finalized() && message !== undefined && thinkingTail(message) !== undefined
			);
		});
		this.#toolRuns.add(block, {
			names: () => [],
			thinking: computed(
				() => thinkingSections(signals.message()?.content ?? [], display.proseOnlyThinking()).length,
			),
			visible: () => !display.hideThinking(),
			endsRun: () => {
				const message = signals.message();
				return (
					message !== undefined &&
					(message.stopReason === "error" ||
						message.stopReason === "aborted" ||
						message.content.some(
							part => (part.type === "text" && part.text.trim() !== "") || part.type === "image",
						))
				);
			},
			running: thinkingLive,
			failed: () => 0,
			latest: () => (thinkingLive() ? "Thinking…" : undefined),
		});
		return view;
	}

	// ─── Other messages ─────────────────────────────────────────────────────

	/**
	 * Mount `message` (a prompt, summary, file mention or custom message); undefined when it draws
	 * nothing. Settled at once unless `live` (an optimistic prompt that may still be withdrawn).
	 */
	presentMessage(
		message: AgentMessage,
		options?: MessageFaceOptions & { readonly live?: boolean; readonly before?: TranscriptBlock },
	): TranscriptBlock | undefined {
		const face = messageFace(message, this.#host.messages, options);
		if (!face) return undefined;
		const { display } = this.#host;
		if (face.reaction) this.#reactionTarget = face.reaction;
		const presented = face.presented;
		const packed = signal(false);
		const self =
			face.completions !== undefined || face.messages !== undefined
				? signal<TranscriptBlock | undefined>(undefined)
				: undefined;
		const preview = () =>
			display.toolActivity() === "grouped"
				? display.ircPreview() && (nativeRendering() || this.#toolRuns.bodyPreview(self?.()))
				: this.#toolRuns.bodyPreview(self?.());
		const contentFactory = presented
			? () => {
					const fold = cardExpansion(display.toolOutputExpanded);
					const presentation = computed(() => this.presentationOf(messageBlock(presented)));
					this.#watchPresentation(() => block, presentation);
					return (
						<PresentedBlockNode
							block={() => messageBlock(presented)}
							presentation={presentation}
							expanded={fold.expanded}
							onToggle={fold.toggle}
							activityVisible={() => display.toolActivity() !== "hidden"}
							packed={packed}
						>
							{face.face({
								expanded: fold.expanded,
								onToggle: expanded => fold.toggle(!expanded),
								preview,
							})}
						</PresentedBlockNode>
					);
				}
			: () => {
					const fold = cardExpansion(display.toolOutputExpanded);
					return face.face({
						expanded: fold.expanded,
						onToggle: expanded => fold.toggle(!expanded),
						preview,
					});
				};
		const factory = self
			? () => {
					this.#toolRuns.watch(self);
					onCleanup(() => this.#toolRuns.remove(untrack(self)));
					if (nativeRendering()) return contentFactory();
					return (
						<col role="omp.tool.slot">
							{() => this.#toolRuns.summary(self())}
							<ActivityBranch edge={() => this.#toolRuns.edge(self())}>
								<col hidden={() => this.#toolRuns.folded(self())}>{contentFactory()}</col>
							</ActivityBranch>
							{() => this.#toolRuns.footer(self())}
						</col>
					);
				}
			: contentFactory;
		const own = face.compact;
		const contentCompact = presented ? (own ? () => packed() || own() : packed) : own;
		const compact = self ? () => display.toolActivity() === "grouped" || contentCompact?.() === true : contentCompact;
		const block = this.#mount(factory, {
			before: options?.before,
			prompt: message.role === "user" && !message.synthetic && !message.parentIrc,
			...(compact ? { compact } : {}),
		});
		if (self) {
			self.set(block);
			this.#toolRuns.add(block, {
				names: () => [],
				running: () => false,
				failed: () => 0,
				latest: () => undefined,
				completions: face.completions,
				messages: face.messages,
				messageLabel: face.messageLabel,
				preview: face.preview,
			});
		}
		this.register(block, { kind: "message", message });
		if (!options?.live) this.#settle(block);
		return block;
	}

	// ─── Session events ─────────────────────────────────────────────────────

	/**
	 * Mount a session event's notice (a TTSR hit, a todo reminder), drawn as the presenters ask;
	 * settled at once. `event` keeps its `type` but may change while the block is on screen (a TTSR
	 * hit merging more rules): its notice and the presenters' answer follow.
	 */
	presentEvent(event: Accessor<TranscriptEvent>): TranscriptBlock {
		const { display } = this.#host;
		const id = `${untrack(event).type}:${++nextEventId}`;
		const presented = computed((): PresentedTranscriptBlock => ({ type: "event", id, event: event() }));
		const packed = signal(false);
		const factory = () => {
			const fold = cardExpansion(display.toolOutputExpanded);
			const presentation = computed(() => this.presentationOf(presented()));
			this.#watchPresentation(() => block, presentation);
			const visible = () => display.toolActivity() !== "hidden";
			return (
				<PresentedBlockNode
					block={presented}
					presentation={presentation}
					expanded={fold.expanded}
					onToggle={fold.toggle}
					activityVisible={visible}
					packed={packed}
				>
					{eventFace(event, fold, visible)}
				</PresentedBlockNode>
			);
		};
		const block = this.#mount(factory, { compact: packed });
		this.#settle(block);
		return block;
	}

	/** Request statistics stay with the activity they measure and never split its group. */
	presentUsage(props: UsageRowProps): TranscriptBlock {
		const self = signal<TranscriptBlock | undefined>(undefined);
		const block = this.#mount(
			() => {
				this.#toolRuns.watch(self);
				onCleanup(() => this.#toolRuns.remove(untrack(self)));
				return () => this.#toolRuns.usageRow(self(), props);
			},
			{ compact: () => this.#host.display.toolActivity() === "grouped" },
		);
		self.set(block);
		this.#toolRuns.add(block, {
			names: () => [],
			running: () => false,
			failed: () => 0,
			latest: () => undefined,
			usage: props,
		});
		this.#settle(block);
		return block;
	}

	// ─── Tool calls ─────────────────────────────────────────────────────────

	presentToolCall(spec: ToolCallSpec, options?: { readonly before?: TranscriptBlock }): PendingTool {
		const builtIn = this.#host.viewSession.hasBuiltInTool(spec.name);
		const pending =
			builtIn && isReplyWrite(spec.name, spec.args) === true
				? this.#presentReplyWrite(spec, options?.before)
				: this.#presentCard(spec, builtIn, options?.before);
		this.register(pending.block, { kind: "tool", tool: pending });
		return pending;
	}
	/** Toggle the newest activity group while grouped, otherwise the newest tool card. */
	toggleNewestTool(): boolean {
		if (untrack(this.#host.display.toolActivity) === "grouped") return this.#toolRuns.toggleNewest() !== undefined;
		const newest = this.#newestTool;
		if (!newest) return false;
		newest.call.toggleShown();
		return true;
	}

	/** Open every group, or fold them all if any is open. */
	toggleToolRuns(): "opened" | "folded" | undefined {
		return this.#toolRuns.toggleAll();
	}

	#presentCard(spec: ToolCallSpec, builtIn: boolean, before: TranscriptBlock | undefined): PendingTool {
		const { display } = this.#host;
		const renderer = builtIn ? undefined : legacyRenderer(spec.tool);
		// A same-named tool that is not the built-in (an extension's) without hooks draws the
		// generic card, never the built-in's presenter.
		const registered = toolPresenter(spec.name);
		const presenter = renderer
			? legacyPresenter(renderer, registered ?? defaultPresenter)
			: !builtIn && registered
				? defaultPresenter
				: undefined;
		const call = new ToolCall({
			id: spec.id,
			name: spec.name,
			...(spec.tool?.label ? { label: spec.tool.label } : {}),
			args: spec.args,
			obfuscator: this.#obfuscator,
			...(presenter ? { presenter } : {}),
			resolveToolCommand: toolCommandResolver(spec.tool),
			shellVisualization: display.shellVisualization.peek(),
			inspectShell: source => presentShellInspector(this.#host.shell, source),
			mcpMarkdown: display.mcpMarkdown.peek(),
			...(spec.timestamp !== undefined ? { timestamp: spec.timestamp } : {}),
		});
		const editMode = toolEditMode(spec.name, spec.tool);
		const fleet = (spec.name === "task" || spec.name === "wait") && builtIn ? this.#host.fleet : undefined;
		const renderContext =
			editMode || fleet ? { ...(editMode ? { editMode } : {}), ...(fleet ? { fleet } : {}) } : undefined;
		if (renderContext) call.setRenderContext(renderContext);
		const presentedId = signal(spec.id);
		const self = signal<TranscriptBlock | undefined>(undefined);
		// An inserted card is not the newest card.
		if (!before) this.#newestTool = { call, block: self };
		// A live `todo` result strikes the tasks it completed through on the spinner clock, which the
		// look plays only while the block is live: the card holds its settle for the strike while it
		// draws its look (not with tool activity hidden or a compact presentation). A replayed one
		// (its result dated by history) does not hold (a rebuild would pin the transcript behind it).
		const striking = spec.name === "todo" ? signal(false) : undefined;
		let strikeEnd: Timer | undefined;
		const factory = () => {
			this.#toolRuns.watch(self);
			if (spec.name === "write") {
				effect(() => {
					const ircPreview = display.toolActivity() !== "grouped" || display.ircPreview();
					untrack(() => call.setRenderContext({ ...renderContext, ircPreview }));
				});
			}
			if (striking) {
				const facts = call.facts;
				holdSettle(() => striking() && facts.activityVisible() && facts.presentation() === "full");
				onCleanup(() => clearTimeout(strikeEnd));
			}
			effect(() => {
				const value = display.toolOutputExpanded();
				untrack(() => call.setExpanded(value));
			});
			effect(() => {
				const value = display.toolActivity() !== "hidden" && !this.#toolRuns.folded(self());
				untrack(() => call.setActivityVisible(value));
			});
			effect(() => {
				const value = display.showImages();
				untrack(() => call.setShowImages(value));
			});
			const answer = computed(() => {
				const result = call.facts.result();
				return this.presentationOf({
					type: "toolCall",
					id: presentedId(),
					toolName: call.name,
					args: call.facts.args(),
					...(result ? { result } : {}),
					isError: result?.isError === true,
					// What omp's own card draws: a viewport-only Bash card shows its job frames as static
					// results, so a presenter sees no partial-to-final flip when its rows reach scrollback.
					isPartial: result === undefined || call.facts.partial(),
				});
			});
			effect(() => {
				const presentation = toolPresentation(answer(), display.toolActivity());
				untrack(() => call.setPresentation(presentation));
			});
			this.#watchPresentation(() => block, answer);
			// The Spotlight notice of a shaped result rides after its card (native only: the terminal draws nothing).
			const notice = (): JSXNode => {
				const result = call.facts.result();
				return result && !call.facts.partial() ? this.#spotlightNotice(call.id, result) : undefined;
			};
			onCleanup(() => {
				if (this.#newestTool?.call === call) this.#newestTool = undefined;
				this.#toolRuns.remove(untrack(self));
			});
			if (nativeRendering()) return [<ToolBlock call={call} />, notice];
			// The transcript paints one root: the run header and card share the same slot.
			const slot = (
				<col role="omp.tool.slot">
					{() => this.#toolRuns.summary(self())}
					<ActivityBranch edge={() => this.#toolRuns.edge(self())}>
						<col role="omp.tool.child" term={() => ({ nested: display.toolActivity() === "grouped" })}>
							<ToolBlock call={call} />
						</col>
					</ActivityBranch>
					{() => this.#toolRuns.footer(self())}
				</col>
			);
			return [slot, notice];
		};
		const block = this.#mount(factory, {
			before,
			compact: () => display.toolActivity() === "grouped" || call.facts.presentation() !== "full",
		});
		self.set(block);
		this.#toolRuns.add(block, {
			names: computed(() => [toolActivityLabel(call.name, call.facts.args())]),
			visible: () => call.facts.presentation() !== "hidden",
			running: () => call.facts.running(),
			failed: () => (call.facts.result()?.isError === true && !call.facts.partial() ? 1 : 0),
			failedJobs: () => call.activity().failedJobs ?? 0,
			latest: () =>
				sanitizeDisplaySingleLine(activitySummary(toolCallSummary(call.name, call.facts.args()))) || undefined,
		});
		const settleIfFinal = (result: ToolCallResult, partial: boolean): void => {
			if (partial) return;
			if (spec.name === "wait" && result.isError !== true && isWaitingPollDetails(result.details)) return;
			this.#settle(block);
		};
		return {
			block,
			call,
			updateArgs: args => call.updateArgs(args),
			updateStreamPreview: preview => call.updateStreamPreview(preview),
			updateResult: (result, partial, _toolCallId, at) => {
				call.updateResult(result, partial, at);
				if (
					striking &&
					at === undefined &&
					!partial &&
					completesTasks(result) &&
					untrack(call.facts.startedAt) !== undefined
				) {
					clearTimeout(strikeEnd);
					striking.set(true);
					strikeEnd = setTimeout(() => striking.set(false), TODO_STRIKE_HOLD_MS);
				}
				settleIfFinal(result, partial);
			},
			setArgsComplete: () => call.setArgsComplete(),
			setExecutionStarted: (_toolCallId, at) => call.setExecutionStarted(at),
			parkAsBackground: () => {},
			seal: () => {
				call.seal();
				this.#settle(block);
			},
			rename: newId => presentedId.set(newId),
		};
	}

	/**
	 * Mount the files a settled `toolName` call changed outside the edit tools (`details.changes`:
	 * `sed -i` in a bash run, the Python an eval cell ran), each as the settled card of the edit or
	 * write call that would have made the change, after what the transcript holds. `at` dates them
	 * (a replayed result's time; default now).
	 */
	presentFileChanges(toolCallId: string, toolName: string, details: unknown, at?: number): void {
		const { viewSession } = this.#host;
		for (const change of fileChangeCalls(toolCallId, toolName, details)) {
			const spec: ToolCallSpec = {
				name: change.name,
				args: change.args,
				// The built-in's card (its label, edit mode) even when an extension tool took the name.
				tool: viewSession.hasBuiltInTool(change.name) ? viewSession.getToolByName(change.name) : undefined,
				id: change.id,
				cwd: viewSession.sessionManager.getCwd(),
				...(at !== undefined ? { timestamp: at } : {}),
			};
			// The built-in presenter: the change carries the built-in's details.
			const pending = this.#presentCard(spec, true, undefined);
			this.register(pending.block, { kind: "tool", tool: pending });
			pending.setExecutionStarted(change.id, at);
			pending.updateResult(change.result, false, change.id, at);
			pending.seal();
		}
	}

	/** A built-in `write` to a reply URL: its content drawn as assistant prose. */
	#presentReplyWrite(spec: ToolCallSpec, before: TranscriptBlock | undefined): PendingTool {
		const view = this.presentAssistant(undefined, before ? { before } : {});
		const show = (args: unknown) => {
			const content = isRecord(args) && typeof args.content === "string" ? args.content : "";
			view.message.set(replyDisplayMessage(content));
		};
		show(spec.args);
		view.transient.set(true);
		return {
			block: view.block,
			reply: view,
			updateArgs: show,
			updateStreamPreview: () => {},
			updateResult: (result, partial) => {
				if (partial) return;
				view.transient.set(false);
				if (result.isError) {
					const text = result.content.map(part => part.text ?? "").join("");
					const current = view.message.peek();
					view.message.set(replyDisplayMessage(textOf(current), text || "Write failed"));
				}
				view.finalized.set(true);
			},
			setArgsComplete: () => view.transient.set(false),
			setExecutionStarted: () => {},
			parkAsBackground: () => {},
			seal: () => {
				view.transient.set(false);
				view.finalized.set(true);
			},
		};
	}

	/** The Spotlight notice of call `toolCallId`'s final result, when shaping cut or held it back. */
	#spotlightNotice(toolCallId: string, result: ToolCallResult): JSXNode {
		const spotlight = spotlightDetails(result.details);
		if (!spotlight || !(spotlight.original || spotlight.holdout || spotlight.gated)) return undefined;
		const reduced = result.content.map(part => part.text ?? "").join("");
		return (
			<SpotlightNotice
				toolCallId={toolCallId}
				spotlight={spotlight}
				hidden={() => this.#host.display.toolActivity() === "hidden"}
				onOpen={() => this.#host.openSpotlight?.(spotlight, reduced)}
			/>
		);
	}

	presentReadGroup(options?: { readonly before?: TranscriptBlock }): PendingTool {
		const { display } = this.#host;
		const group = new ReadGroup({ showContentPreview: display.readPreview.peek(), obfuscator: this.#obfuscator });
		// Final results by read id: their Spotlight notices follow the group.
		const finals = signal<ReadonlyMap<string, ToolCallResult>>(new Map());
		// The last answer per read: one changing while the group has rows in scrollback replays history.
		const answers = new Map<string, string>();
		group.setPresenter(read => {
			const answer = this.presentationOf(read);
			const key = JSON.stringify(answer ?? null);
			const last = answers.get(read.id);
			answers.set(read.id, key);
			if (last !== undefined && last !== key && untrack(() => this.#host.shell.transcript.retired(block)))
				this.#oweReplay();
			return toolPresentation(answer, display.toolActivity());
		});
		const self = signal<TranscriptBlock | undefined>(undefined);
		const factory = () => {
			this.#toolRuns.watch(self);
			effect(() => {
				const value = display.toolOutputExpanded();
				untrack(() => group.setExpanded(value));
			});
			effect(() => {
				const value = display.toolActivity() !== "hidden" && !this.#toolRuns.folded(self());
				untrack(() => group.setActivityVisible(value));
			});
			effect(() => {
				this.#presentationRevision();
				this.#presenters();
				untrack(() => group.refreshPresentation());
			});
			onCleanup(() => this.#toolRuns.remove(untrack(self)));
			const notices = (): JSXNode[] =>
				[...finals().entries()].map(([id, result]) => this.#spotlightNotice(id, result));
			if (nativeRendering()) return [ReadGroupBlock({ group }), notices];
			const slot = (
				<col role="omp.tool.slot">
					{() => this.#toolRuns.summary(self())}
					{ReadGroupBlock({
						group,
						nested: () => display.toolActivity() === "grouped",
						edge: () => this.#toolRuns.edge(self()),
					})}
					{() => this.#toolRuns.footer(self())}
				</col>
			);
			return [slot, notices];
		};
		const block = this.#mount(factory, {
			before: options?.before,
			compact: () => display.toolActivity() === "grouped" || group.compact(),
		});
		self.set(block);
		this.#toolRuns.add(block, {
			names: computed(() =>
				group.entries().map(entry => toolActivityLabel("read", entry.args ?? { path: entry.path })),
			),
			visible: () => group.entries().some(entry => group.presentation(entry) !== "hidden"),
			running: () => group.entries().some(entry => entry.status === "pending"),
			failed: () => group.entries().filter(entry => entry.status === "error").length,
			latest: () => {
				const entries = group.entries();
				const entry = entries.findLast(entry => entry.status === "pending") ?? entries.at(-1);
				return entry
					? sanitizeDisplaySingleLine(
							activitySummary(toolCallSummary("read", entry.args ?? { path: entry.path })),
						) || undefined
					: undefined;
			},
		});
		const pending: PendingTool = {
			block,
			group,
			updateArgs: (args, id, timestamp) => group.updateArgs(isRecord(args) ? args : {}, id, timestamp),
			updateStreamPreview: () => {},
			updateResult: (result, partial, id) => {
				group.updateResult(result as ReadResult, partial, id);
				if (!partial && id !== undefined) {
					finals.set(new Map(finals.peek()).set(id, providerDisplayData(result, this.#obfuscator())));
				}
			},
			// A group shows each read's state through its result.
			setArgsComplete: () => {},
			setExecutionStarted: () => {},
			parkAsBackground: () => {},
			seal: () => {
				group.seal();
				this.#settle(block);
			},
		};
		this.register(block, { kind: "tool", tool: pending });
		return pending;
	}

	// ─── `!` / `$` runs ─────────────────────────────────────────────────────

	presentExecRun(
		run: ExecRun,
		options?: { readonly deferred?: boolean; readonly recorded?: BashExecutionMessage | PythonExecutionMessage },
	): ExecRunPresentation {
		// A replayed run is drawn as recorded from the start (presenters see its id once).
		const message = signal<BashExecutionMessage | PythonExecutionMessage>(
			options?.recorded ?? provisionalMessage(run),
		);
		const pending = { run, message };
		if (!options?.recorded) {
			const session = this.#host.viewSession;
			this.#unrecordedRuns.set(run, {
				...pending,
				session,
				sessionId: session.sessionManager.getSessionId(),
				parentId: session.sessionManager.getLeafId(),
				deferred: options?.deferred === true,
			});
		}
		let block: TranscriptBlock | undefined;
		if (options?.deferred) {
			this.#pendingRuns.push(pending);
			this.#mountPendingRun(pending);
		} else {
			block = this.#mountRun(run, message);
		}
		return {
			block,
			record: recorded => {
				message.set(recorded);
				this.#unrecordedRuns.delete(run);
			},
		};
	}

	/** Move the runs deferred while the agent streamed into the transcript. */
	flushPendingExecRuns(): void {
		const runs = this.#pendingRuns;
		this.#pendingRuns = [];
		this.#host.pendingShellRuns.clear();
		for (const { run, message } of runs) {
			const unrecorded = this.#unrecordedRuns.get(run);
			if (unrecorded) unrecorded.deferred = false;
			this.#mountRun(run, message);
		}
	}

	/** Drop the deferred runs (a session switch). */
	clearPendingExecRuns(): void {
		this.#pendingRuns = [];
		this.#unrecordedRuns.clear();
		this.#host.pendingShellRuns.clear();
	}

	/** Restore provisional runs into a rebuilt transcript, before messages submitted after their start. */
	restorePendingExecRuns(blocks: WeakMap<AgentMessage, TranscriptBlock>): void {
		if (this.#unrecordedRuns.size === 0 && this.#pendingRuns.length === 0) return;
		const session = this.#host.viewSession;
		const manager = session.sessionManager;
		const branch = manager.getBranch();
		for (const [run, pending] of this.#unrecordedRuns) {
			if (pending.session !== session || pending.sessionId !== manager.getSessionId()) {
				this.#unrecordedRuns.delete(run);
				continue;
			}
			const parentIndex = pending.parentId === null ? -1 : branch.findIndex(entry => entry.id === pending.parentId);
			if (pending.parentId !== null && parentIndex === -1) {
				this.#unrecordedRuns.delete(run);
				continue;
			}
			if (pending.deferred) continue;
			if (pending.block && this.#host.shell.transcript.blocks().includes(pending.block)) continue;
			let before: TranscriptBlock | undefined;
			for (let i = parentIndex + 1; i < branch.length; i++) {
				const entry = branch[i]!;
				if (entry.type !== "message") continue;
				before = blocks.get(entry.message);
				if (before) break;
			}
			this.#mountRun(run, pending.message, before);
		}
		// A completed mid-turn run can already be in the replay after its queued
		// message was flushed. Do not mount its deferred preview a second time.
		const pending = this.#pendingRuns.filter(entry => !blocks.has(entry.message.peek()));
		if (pending.length !== this.#pendingRuns.length) {
			this.#pendingRuns = pending;
			this.#host.pendingShellRuns.clear();
			for (const entry of pending) this.#mountPendingRun(entry);
		}
	}

	#mountPendingRun({ run, message }: PendingRun): void {
		this.#host.pendingShellRuns.push(
			mountNode(
				() => <col role="omp.pending-run">{this.#runFace(run, message, () => undefined)}</col>,
				"A shell run",
			),
		);
	}

	#mountRun(
		run: ExecRun,
		message: Signal<BashExecutionMessage | PythonExecutionMessage>,
		before?: TranscriptBlock,
	): TranscriptBlock {
		const packed = signal(false);
		const factory = () => {
			effect(() => {
				if (run.status() !== "running") this.#settleSoon(() => block);
			});
			return this.#runFace(run, message, () => block, packed);
		};
		const block = this.#mount(factory, { compact: packed, before });
		const pending = this.#unrecordedRuns.get(run);
		if (pending) pending.block = block;
		this.register(block, { kind: "exec", run });
		return block;
	}

	/**
	 * A `!`/`$` run's face; `block` is its transcript block once mounted (none while deferred), and
	 * `packed` follows whether presenters draw it compact or hidden.
	 */
	#runFace(
		run: ExecRun,
		message: Signal<BashExecutionMessage | PythonExecutionMessage>,
		block: () => TranscriptBlock | undefined,
		packed?: Signal<boolean>,
	): JSXNode {
		const { display } = this.#host;
		effect(() => {
			if (run.status() !== "running") this.#unrecordedRuns.delete(run);
		});
		effect(() => {
			const value = display.toolOutputExpanded();
			untrack(() => run.setExpanded(value));
		});
		const presented = computed(() => messageBlock(message()));
		const presentation = computed(() => this.presentationOf(presented()));
		this.#watchPresentation(block, presentation);
		return (
			<PresentedBlockNode
				block={presented}
				presentation={presentation}
				expanded={run.expanded}
				onToggle={collapsed => run.toggle(collapsed)}
				activityVisible={() => display.toolActivity() !== "hidden"}
				{...(packed ? { packed } : {})}
			>
				<ExecRunBlock run={run} />
			</PresentedBlockNode>
		);
	}

	/** Mount a transcript block, before `options.before` when given, else at the end. */
	#mount(
		factory: () => JSXNode,
		options: BlockOptions & { readonly before?: TranscriptBlock | undefined },
	): TranscriptBlock {
		const { before, ...rest } = options;
		const transcript = this.#host.shell.transcript;
		return before ? transcript.insertBefore(before, factory, rest) : transcript.append(factory, rest);
	}

	#settle(block: TranscriptBlock): void {
		this.#host.shell.transcript.settle(block);
	}

	/** Settle a block from inside its own factory, where it is not assigned yet. */
	#settleSoon(block: () => TranscriptBlock): void {
		queueMicrotask(() => this.#settle(block()));
	}
}

/** `PresentedBlock` over a block that may change (a run the session records later). */
function PresentedBlockNode(props: {
	readonly block: () => Parameters<typeof PresentedBlock>[0]["block"];
	readonly presentation: () => TranscriptPresentation;
	readonly expanded: () => boolean;
	readonly onToggle: (collapsed: boolean) => void;
	readonly activityVisible: () => boolean;
	/** Set while the block draws compact or hidden: its transcript block then packs against compact neighbours. */
	readonly packed?: Signal<boolean>;
	readonly children: JSXNode;
}): JSXNode {
	const packed = props.packed;
	if (packed)
		effect(() => {
			const value = presentedMode(props.block(), props.presentation(), props.expanded()) !== "full";
			untrack(() => packed.set(value));
		});
	return () => (
		<PresentedBlock
			block={props.block()}
			presentation={props.presentation}
			expanded={props.expanded}
			onToggle={props.onToggle}
			activityVisible={props.activityVisible}
		>
			{props.children}
		</PresentedBlock>
	);
}

/** Event blocks mounted so far: the counter behind their process-unique ids. */
let nextEventId = 0;

/** omp's own notice for `event`, folding with `fold`; a TTSR notice lists the rules `event` has now. */
function eventFace(
	event: Accessor<TranscriptEvent>,
	fold: { readonly expanded: Accessor<boolean>; readonly toggle: (collapsed: boolean) => void },
	visible: Accessor<boolean>,
): JSXNode {
	const first = untrack(event);
	if (first.type === "todo_reminder")
		return (
			<TodoReminder todos={first.todos} attempt={first.attempt} maxAttempts={first.maxAttempts} visible={visible} />
		);
	const rules = () => {
		const current = event();
		return current.type === "ttsr_triggered" ? current.rules : first.rules;
	};
	return (
		<TtsrNotice
			rules={rules}
			expanded={fold.expanded}
			onToggle={expanded => fold.toggle(!expanded)}
			visible={visible}
		/>
	);
}

/**
 * A presenters' answer as a tool card's presentation (a string label or row loses its control
 * sequences); without an answer the call draws as `display.toolActivity` says.
 */
function toolPresentation(answer: TranscriptPresentation, mode: ToolActivityMode): ToolPresentation {
	if (answer === undefined) return mode === "concise" || mode === "grouped" ? "concise" : "full";
	if (answer === "full") return "full";
	if (answer === "hidden" || answer === "compact") return answer;
	const { label, rows } = answer.compact;
	return {
		compact: {
			...(label !== undefined ? { label: plainText(label) } : {}),
			...(rows ? { rows: rows.map(plainText) } : {}),
		},
	};
}

/** `text` without control sequences when a string; spans keep their theme tokens. */
function plainText(text: TspText): TspText {
	return typeof text === "string" ? stripEscapes(text) : text;
}

function textOf(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).map(part => (part.type === "text" ? part.text : "")).join("");
}

/**
 * How long a live `todo` result keeps its card live for its completion strike: at most the strike's
 * frames plus one from the list's first paint, which lands a frame later.
 */
const TODO_STRIKE_HOLD_MS = (TODO_STRIKE_TOTAL_FRAMES + 2) * TODO_STRIKE_FRAME_MS;

/** Whether a final `todo` result completed tasks (its card strikes them through). */
function completesTasks(result: ToolCallResult): boolean {
	const details = result.details;
	return (
		result.isError !== true &&
		isRecord(details) &&
		Array.isArray(details.completedTasks) &&
		details.completedTasks.length > 0
	);
}

/** An extension tool's render hooks, when it has any. */
function legacyRenderer(tool: AgentTool | undefined): LegacyToolRenderer | undefined {
	const hooks = tool as (AgentTool & Partial<LegacyToolRenderer>) | undefined;
	if (!hooks?.renderCall && !hooks?.renderResult) return undefined;
	return {
		...(hooks.renderCall ? { renderCall: hooks.renderCall.bind(hooks) } : {}),
		...(hooks.renderResult ? { renderResult: hooks.renderResult.bind(hooks) } : {}),
		...(hooks.mergeCallAndResult !== undefined ? { mergeCallAndResult: hooks.mergeCallAndResult } : {}),
	};
}

/** Lookup of the tools a bash run's tool commands dispatch to (the tool's session state). */
function toolCommandResolver(
	tool: AgentTool | undefined,
): ((name: string) => ToolCommandMounted | undefined) | undefined {
	const session = (tool as { session?: { toolCommands?: { resolve?: (name: string) => unknown } } } | undefined)
		?.session;
	const resolve = session?.toolCommands?.resolve;
	if (!resolve) return undefined;
	return name => {
		const mounted = resolve(name) as (Partial<LegacyToolRenderer> & { label?: string }) | undefined;
		if (!mounted) return undefined;
		const legacy = mounted.renderCall || mounted.renderResult ? legacyRenderer(mounted as AgentTool) : undefined;
		const presenter = toolPresenter(name);
		return {
			...(mounted.label ? { label: mounted.label } : {}),
			...(presenter ? { presenter } : {}),
			...(legacy ? { legacy } : {}),
		};
	};
}

/** The message a run stands for until the session records it. */
function provisionalMessage(run: ExecRun): BashExecutionMessage | PythonExecutionMessage {
	return run.kind === "bash"
		? {
				role: "bashExecution",
				command: run.source,
				output: "",
				exitCode: undefined,
				cancelled: false,
				truncated: false,
				timestamp: Date.now(),
				excludeFromContext: run.excluded,
			}
		: {
				role: "pythonExecution",
				code: run.source,
				output: "",
				exitCode: undefined,
				cancelled: false,
				truncated: false,
				timestamp: Date.now(),
				excludeFromContext: run.excluded,
			};
}
