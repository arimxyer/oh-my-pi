/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Transcript faces of the session's non-assistant messages: prompts, summaries,
 * file mentions, and the custom messages extensions and omp itself persist
 * (background job events, IRC traffic, advisor notes, skill prompts, collab
 * prompts, handoffs). Assistant replies and `!`/`$` runs have their own
 * presenters.
 */
import type { GlowingKeyword } from "../../ui/composer/magic-keywords";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type Accessor, type JSXNode, type Signal, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { AdvisorMessageDetails } from "../../advisor";
import { legacyTextToRichText, richTextToPlainCopy } from "../../atoms";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "../../collab/protocol";
import type { MessageRenderer } from "../../extensibility/extensions/render-types";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "../../session/launch-completion";
import {
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	BTW_INJECT_MESSAGE_TYPE,
	type SkillPromptDetails,
	TAN_RESULT_MESSAGE_TYPE,
	type TanResultDetails,
} from "../../session/messages";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "../../session/compaction/labels";
import type { LateDiagnosticsFile } from "../../session/transcript/late-diagnostics-message";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	type AsyncNotifyDetails,
	type CustomMessage,
} from "../../session/transcript/messages";
import { imageContent, textContent } from "../../session/transcript/transcript-entry";
import { extensionTheme, isCompactOutput, renderExtension } from "../../ui/extensions/render-output";
import { CollabPrompt } from "../../ui/transcript/figures/collab";
import { BtwToAgent, shownInAsideCard } from "../../ui/transcript/btw-aside";
import { AdvisorMessage } from "../../ui/transcript/messages/advisor-message";
import {
	AsyncNotify,
	AsyncResult,
	type AsyncResultDetails,
	asyncResultJobs,
	completionState,
	ircMessage,
	type IrcMessageDetails,
	IrcMessageBlock,
	isIrcMessageType,
	LaunchCompletion,
	type LaunchCompletionDetails,
	ParentIrcMessage,
} from "../../ui/transcript/messages/async-cards";
import { FileMentions } from "../../ui/transcript/messages/file-mention";
import { CustomMessageBlock, type FrameRenderer, HookMessageBlock } from "../../ui/transcript/messages/frame";
import { LateDiagnostics } from "../../ui/transcript/messages/late-diagnostics";
import { IdleCompactionMarker } from "../../ui/transcript/messages/markers";
import { ToolActivity } from "../../ui/transcript/messages/panel";
import { messageActivityLabel } from "../../ui/transcript/activity-label";
import { ircTitle, messageIntent } from "../../ui/tools/irc";
import { TangentDispatch, TangentResult } from "../../ui/transcript/messages/notices";
import { SkillMessage } from "../../ui/transcript/messages/skill-message";
import {
	BranchSummaryBlock,
	CompactionSummaryBlock,
	HandoffSummaryBlock,
} from "../../ui/transcript/messages/summaries";
import { type SentPrompt, UserMessage } from "../../ui/transcript/messages/user-message";
import { FleetReceipt, FleetSent } from "../../ui/fleet/thread";
import type { TangentView } from "../../ui/fleet/tangent";
import {
	FLEET_RECEIPT_MESSAGE_TYPE,
	FLEET_SENT_MESSAGE_TYPE,
	type Receipt,
	type FleetSentDetails,
	type FleetView,
} from "../../ui/fleet/types";

export type CustomOrHookMessage = Extract<AgentMessage, { role: "custom" | "hookMessage" }>;

/** What the faces read from the transcript and the session. */
export interface MessageFaceEnv {
	/** The transcript-wide expansion (`ctrl+o`). */
	readonly expanded: Accessor<boolean>;
	/** Tool activity shown (`display.toolActivity` other than `hidden`). */
	readonly activityVisible: Accessor<boolean>;
	/** Most note rows a collapsed advisor card shows (`display.advisorCollapsedLines`; 0: no cap). */
	readonly advisorCollapsedLines: Accessor<number>;
	/** The extension renderer of a custom message type. */
	renderer(customType: string): MessageRenderer | undefined;
	/** An extension renderer threw. */
	onRenderError(customType: string, error: unknown): void;
	/** Files of a prompt's attached images (chips and thumbnails open them). */
	imageLinks(message: AgentMessage, images: readonly ImageContent[]): (string | undefined)[] | undefined;
	/** File of a prompt's attached recording, from its stored source (the session's `local://` copy). */
	audioFile(sourcePath: string): string | undefined;
	/** Whether a prompt's attached images show as pictures (`terminal.showImages`); shown when absent. */
	readonly showImages?: Accessor<boolean>;
	/** SKILL.md of a skill chip. */
	skillPath(name: string): string | undefined;
	/** Whether a host handles transcript actions (the prompt's copy/edit controls). */
	readonly actions: Accessor<boolean>;
	/** The terminal's clock (`hour12`) prompt times follow; the locale default when undefined. */
	readonly hour12: Accessor<boolean | undefined>;
	/** Whether sent message dates and times show; shown when absent. */
	readonly showTimestamps?: Accessor<boolean>;
	/** Mark prompts as shell prompt zones (OSC 133). */
	readonly promptZones: Accessor<boolean>;
	/** The enabled magic keywords a sent prompt glows. */
	readonly magicKeywords: Accessor<readonly GlowingKeyword[]>;
	/** A prompt's transcript action (`copy-message`, `edit-turn`, `rewind-turn`, …). */
	onUserAction(act: string, prompt: SentPrompt): void;
	/** The session's fleet: a prompt's agent chips show their state and open their thread. */
	readonly fleet?: FleetView;
	/** The session's tangents: a tangent's card rings while the composer talks to it, and acts on it. */
	readonly tangents?: TangentView;
	/** The current view's local obfuscator, when available: names the secrets a message holds placeholders of. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
}

/** A message's face and how the transcript mounts it. */
export interface MessageFace {
	/** Presented cards share their fold with the compact row that opens the card. */
	readonly face: (fold?: {
		expanded: Accessor<boolean>;
		onToggle: (expanded: boolean) => void;
		preview?: Accessor<boolean>;
	}) => JSXNode;
	/** The message the extension transcript presenters see: the face is drawn as they ask (in full, a compact row, or hidden). */
	readonly presented?: CustomOrHookMessage;
	/** Packs against compact neighbours (an extension renderer's one-row output). */
	readonly compact?: Accessor<boolean>;
	/** Verify the mount-time inputs not carried by the message itself. */
	readonly matches?: (options?: MessageFaceOptions) => boolean;
	/** Finished background jobs or services counted by the outer activity fold. */
	readonly completions?: number;
	/** Failed completions, separate from failed tool calls. */
	readonly failedJobs?: number;
	/** Coordination messages retained by the outer activity fold. */
	readonly messages?: number;
	/** Direction shared by the message card and the activity count. */
	readonly messageLabel?: string;
	/** An explicit coordination topic, never a body-derived preview. */
	readonly latest?: Accessor<string | undefined>;
	/** A bounded live preview; explicit expansion still reveals the retained message. */
	readonly preview?: Accessor<boolean>;
	/** A prompt bubble's reaction: the next reply's opening emoji lands here. */
	readonly reaction?: Signal<string | undefined>;
}

/** `explicit` options for a prompt (live submissions know the chip links already). */
export interface MessageFaceOptions {
	readonly imageLinks?: readonly (string | undefined)[];
	readonly activityPreview?: Accessor<boolean>;
}

/** The face of `message`, or undefined when it draws nothing (tool results, hidden custom messages). */
export function messageFace(
	message: AgentMessage,
	env: MessageFaceEnv,
	options?: MessageFaceOptions,
): MessageFace | undefined {
	switch (message.role) {
		case "custom":
		case "hookMessage":
			return message.display ? customFace(message, env, options) : undefined;
		case "compactionSummary":
			return {
				face: () => (
					<CompactionSummaryBlock message={message} expanded={env.expanded} obfuscator={env.obfuscator} />
				),
			};
		case "branchSummary":
			return {
				face: () => (
					<BranchSummaryBlock summary={message.summary} expanded={env.expanded} obfuscator={env.obfuscator} />
				),
			};
		case "fileMention":
			return message.files.length > 0
				? { face: () => <FileMentions files={message.files} indent={0} /> }
				: undefined;
		case "user":
			return promptFace(message, env, options);
		default:
			return undefined;
	}
}

function customFace(
	message: CustomOrHookMessage,
	env: MessageFaceEnv,
	options: MessageFaceOptions | undefined,
): MessageFace | undefined {
	const customType = message.customType;
	if (customType === "async-result") {
		const details = (message as CustomMessage<AsyncResultDetails>).details;
		const jobs = asyncResultJobs(details);
		const renderer = env.renderer(customType);
		const output = signal<unknown>(undefined);
		const frameRenderer = renderer ? extensionFace(message, renderer, env, output) : undefined;
		return {
			face: fold => (
				<AsyncResult
					message={message}
					{...(fold ?? { expanded: env.expanded })}
					visible={env.activityVisible}
					{...(frameRenderer ? { renderer: frameRenderer } : {})}
				/>
			),
			matches: () => env.renderer(customType) === renderer,
			presented: message,
			completions: jobs.length,
			failedJobs: jobs.reduce(
				(count, job) => count + (completionState(job.status, job.exitCode) === "error" ? 1 : 0),
				0,
			),
			...(renderer ? { compact: () => isCompactOutput(output()) } : {}),
		};
	}
	if (customType === LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE) {
		const files = (message as CustomMessage<{ files?: LateDiagnosticsFile[] }>).details?.files ?? [];
		if (files.length === 0) return undefined;
		return {
			face: fold => (
				<ToolActivity visible={env.activityVisible} chatPart="note">
					<LateDiagnostics files={files} {...(fold ?? { expanded: env.expanded })} />
				</ToolActivity>
			),
			presented: message,
		};
	}
	if (customType === LAUNCH_COMPLETION_MESSAGE_TYPE) {
		const details = (message as CustomMessage<LaunchCompletionDetails>).details;
		const daemons = details?.daemons ?? [];
		return {
			face: () => <LaunchCompletion details={details} content={message.content} visible={env.activityVisible} />,
			presented: message,
			completions: Math.max(1, daemons.length),
			failedJobs: daemons.reduce(
				(count, daemon) => count + (completionState(daemon.state, daemon.exitCode) === "error" ? 1 : 0),
				0,
			),
		};
	}
	if (customType === ASYNC_NOTIFY_MESSAGE_TYPE) {
		const details = (message as CustomMessage<AsyncNotifyDetails>).details;
		return { face: () => <AsyncNotify details={details} visible={env.activityVisible} />, presented: message };
	}
	if (customType === COLLAB_PROMPT_MESSAGE_TYPE) {
		const prompt = message as CustomMessage<{ from?: string }>;
		return { face: () => <CollabPrompt message={prompt} obfuscator={env.obfuscator} /> };
	}
	if (customType === BTW_INJECT_MESSAGE_TYPE) {
		// Its aside card shows it, through rebuilds during its run too; once a later rebuild dropped the card, it draws here.
		if (shownInAsideCard(message)) return undefined;
		const { content, details } = message as CustomMessage<{ agent?: string }>;
		return { face: () => <BtwToAgent content={content} agent={details?.agent} obfuscator={env.obfuscator} /> };
	}
	if (customType === SKILL_PROMPT_MESSAGE_TYPE) {
		const skill = message as CustomMessage<SkillPromptDetails>;
		const images = imageContent(skill.content);
		const imageLinks = options?.imageLinks ?? env.imageLinks(skill, images);
		return {
			face: fold => (
				<SkillMessage
					content={skill.content}
					details={skill.details}
					imageLinks={imageLinks}
					magicKeywords={env.magicKeywords}
					{...(fold ?? { expanded: env.expanded })}
				/>
			),
			matches: next => Bun.deepEquals(imageLinks, next?.imageLinks ?? env.imageLinks(skill, images)),
			presented: message,
		};
	}
	if (isIrcMessageType(customType)) {
		const card = ircMessage(customType, message.details as IrcMessageDetails | undefined, message.timestamp)!;
		return {
			face: fold => (
				<IrcMessageBlock
					message={message}
					{...(fold ?? { expanded: env.expanded })}
					visible={env.activityVisible}
					obfuscator={env.obfuscator}
				/>
			),
			presented: message,
			messages: 1,
			messageLabel: messageActivityLabel(card.kind),
			latest: () => (messageIntent(card.displayIntent) ? ircTitle(card, currentTheme()) : undefined),
			preview: options?.activityPreview ?? (() => false),
		};
	}
	if (customType === "advisor") {
		const details = (message as CustomMessage<AdvisorMessageDetails>).details;
		return {
			face: fold => (
				<AdvisorMessage
					details={details}
					{...(fold ?? { expanded: env.expanded })}
					collapsedLines={env.advisorCollapsedLines}
					obfuscator={env.obfuscator}
				/>
			),
			presented: message,
		};
	}
	if (customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE) {
		const { details } = message;
		return isIdleCompactionMarkerInfo(details) ? { face: () => <IdleCompactionMarker info={details} /> } : undefined;
	}
	if (customType === BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE) {
		const details = (message as CustomMessage<Record<string, unknown>>).details;
		return { face: () => <TangentDispatch details={details} /> };
	}
	if (customType === TAN_RESULT_MESSAGE_TYPE) {
		const details = (message as CustomMessage<Partial<TanResultDetails>>).details;
		return { face: () => <TangentResult details={details} tangents={env.tangents} obfuscator={env.obfuscator} /> };
	}
	if (customType === "handoff") {
		return {
			face: () => (
				<HandoffSummaryBlock content={message.content} expanded={env.expanded} obfuscator={env.obfuscator} />
			),
		};
	}
	if (customType === FLEET_RECEIPT_MESSAGE_TYPE) {
		const details = (message as CustomMessage<Receipt>).details;
		return details?.kind === "agent" ? { face: () => <FleetReceipt details={details} /> } : undefined;
	}
	if (customType === FLEET_SENT_MESSAGE_TYPE) {
		const details = (message as CustomMessage<FleetSentDetails>).details;
		return details ? { face: () => <FleetSent details={details} />, compact: () => true } : undefined;
	}
	const renderer = env.renderer(customType);
	const output = signal<unknown>(undefined);
	const frameRenderer = renderer ? extensionFace(message, renderer, env, output) : undefined;
	const compact = () => isCompactOutput(output());
	if (message.role === "hookMessage") {
		return {
			face: () => (
				<HookMessageBlock
					message={message}
					obfuscator={env.obfuscator}
					expanded={env.expanded}
					{...(frameRenderer ? { renderer: frameRenderer } : {})}
				/>
			),
			compact,
			matches: () => env.renderer(customType) === renderer,
		};
	}
	return {
		face: () => (
			<CustomMessageBlock
				message={message}
				obfuscator={env.obfuscator}
				expanded={env.expanded}
				{...(frameRenderer ? { renderer: frameRenderer } : {})}
			/>
		),
		compact,
		matches: () => env.renderer(customType) === renderer,
	};
}

/** An extension's message renderer as a frame renderer; `output` keeps its last raw output (compactness). */
function extensionFace(
	message: CustomOrHookMessage,
	renderer: MessageRenderer,
	env: MessageFaceEnv,
	output: Signal<unknown>,
): FrameRenderer {
	return expanded =>
		renderExtension(
			() => {
				const raw = renderer(message as CustomMessage<unknown>, { expanded }, extensionTheme(currentTheme()));
				output.set(raw);
				return raw;
			},
			{ onError: error => env.onRenderError(message.customType, error) },
		);
}

function promptFace(
	message: Extract<AgentMessage, { role: "user" }>,
	env: MessageFaceEnv,
	options: MessageFaceOptions | undefined,
): MessageFace | undefined {
	if (message.parentIrc) {
		const parentIrc = message.parentIrc;
		return {
			face: fold => (
				<ParentIrcMessage
					parentIrc={parentIrc}
					timestamp={message.timestamp}
					{...(fold ?? { expanded: env.expanded })}
					obfuscator={env.obfuscator}
				/>
			),
			messages: 1,
			messageLabel: messageActivityLabel("incoming"),
			latest: () =>
				messageIntent(parentIrc.displayIntent)
					? ircTitle({ kind: "incoming", ...parentIrc }, currentTheme())
					: undefined,
		};
	}
	const images = imageContent(message.content);
	let skillPaths: Map<string, string | undefined> | undefined;
	const richText =
		message.richText ??
		legacyTextToRichText(textContent(message.content), {
			keepMath: true,
			skillPath(name) {
				const path = env.skillPath(name);
				(skillPaths ??= new Map()).set(name, path);
				return path;
			},
		});
	if (richText.length === 0 && images.length === 0) return undefined;
	const imageLinks = options?.imageLinks ?? env.imageLinks(message, images);
	const audioFiles =
		typeof message.content === "string"
			? []
			: message.content.flatMap(block =>
					block.type === "audio" ? [block.sourcePath ? env.audioFile(block.sourcePath) : undefined] : [],
				);
	const reaction = signal<string | undefined>(undefined);
	const synthetic = message.synthetic ?? false;
	const liveSteered = message.liveSteered === true;
	return {
		face: () => (
			<UserMessage
				model={{
					richText,
					images,
					...(imageLinks ? { imageLinks } : {}),
					...(audioFiles.length > 0 ? { audioFiles } : {}),
					showImages: env.showImages,
					synthetic,
					liveSteered,
					timestamp: message.timestamp,
					hour12: env.hour12,
					showTimestamps: env.showTimestamps,
					reaction,
					actions: env.actions,
					promptZones: env.promptZones,
					promptZoneKey: message,
					magicKeywords: env.magicKeywords,
					...(env.fleet ? { fleet: env.fleet } : {}),
					onAction: act =>
						env.onUserAction(act, {
							text: richTextToPlainCopy(richText),
							richText,
							images,
							timestamp: message.timestamp,
						}),
				}}
			/>
		),
		reaction,
		matches(next) {
			// Provider steering can mark the original prompt object after it was mounted.
			if (liveSteered !== (message.liveSteered === true)) return false;
			if (skillPaths) {
				for (const [name, path] of skillPaths) if (env.skillPath(name) !== path) return false;
			}
			return Bun.deepEquals(imageLinks, next?.imageLinks ?? env.imageLinks(message, images));
		},
	};
}
