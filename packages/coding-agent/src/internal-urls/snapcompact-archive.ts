/**
 * Where the SnapCompact archive in a session's model context sits on its live
 * branch. `history://current/archive` reads the span; hints check it exists.
 * Finding the bounds reads no message bodies.
 */
import { getPreservedOpenAiRemoteCompactionData } from "@oh-my-pi/pi-agent-core/compaction";
import { getCompactionV2PreserveData } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isReplacedAttempt } from "../session/messages";
import { getReadableCompactionEntry } from "../session/session-context";
import type { CompactionEntry, SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools";
import { ownedSessionJournal } from "../tools/context-notes";

export interface SnapcompactArchiveSpan {
	/** The caller's live branch as its model reads it, pruning applied; owned by its session manager: never mutate it. */
	branch: readonly SessionEntry[];
	/** First archived index, see {@link archiveStart}. */
	start: number;
	/** End of the archive (exclusive): the compaction's first kept entry. */
	end: number;
	/** The compaction whose archive the model context attaches. */
	compaction: CompactionEntry;
}

/**
 * The first index SnapCompact received for the archive of the compaction at
 * `index`, at or after `floor`. Its preparation carries an earlier archive
 * forward. A compaction without one (handoff, summary, …) left only its summary,
 * so the archive starts at the tail that compaction kept.
 */
function archiveStart(branch: readonly SessionEntry[], index: number, floor: number): number {
	for (let i = index - 1; i >= floor; i--) {
		const entry = branch[i];
		if (entry.type !== "compaction") continue;
		// SnapCompact re-expands past a provider-native OpenAI replay payload.
		const { preserveData, firstKeptEntryId, providerReplayThroughEntryId } = entry;
		if (getCompactionV2PreserveData(preserveData) || getPreservedOpenAiRemoteCompactionData(preserveData)) continue;
		if (snapcompact.getPreservedArchive(preserveData)) continue;
		let kept = branch.findLastIndex((other, at) => at < i && other.id === firstKeptEntryId);
		if (kept < 0 && firstKeptEntryId === "" && providerReplayThroughEntryId) {
			// An empty snapshot tail: turns appended while compacting follow the snapshot.
			const snapshot = branch.findLastIndex((other, at) => at < i && other.id === providerReplayThroughEntryId);
			if (snapshot >= 0) kept = snapshot + 1;
		}
		return Math.max(kept < 0 ? i + 1 : kept, floor);
	}
	return floor;
}

/**
 * The archived stretch of `session`'s live branch when its model context
 * carries a SnapCompact archive: the latest compaction the active model can
 * read (as model context selects it), after the latest reset, holding a frame
 * archive and a first kept entry on that stretch. Undefined otherwise, and when
 * the session is not the live owner of its journal.
 */
export function snapcompactArchiveSpan(session: ToolSession): SnapcompactArchiveSpan | undefined {
	const manager = ownedSessionJournal(session);
	if (typeof manager === "string") return undefined;
	const branch = manager.getModelBranchView?.() ?? manager.getBranch();
	const compaction = getReadableCompactionEntry(branch, session.getActiveModel?.());
	if (!compaction || !snapcompact.getPreservedArchive(compaction.preserveData)) return undefined;
	const floor = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
	const index = branch.lastIndexOf(compaction);
	if (index <= floor) return undefined;
	const start = archiveStart(branch, index, floor);
	// A kept entry outside this stretch belongs to another window or branch.
	for (let end = index - 1; end >= start; end--) {
		if (branch[end].id === compaction.firstKeptEntryId) return { branch, start, end, compaction };
	}
	return undefined;
}

/** Recovery hints must not reveal calls that the archive itself hides. */
export function* snapcompactArchiveItems({
	branch,
	start,
	end,
}: SnapcompactArchiveSpan): Generator<
	{ entryId: string; call: ToolCall } | { entryId: string; result: ToolResultMessage }
> {
	const hiddenCalls = new Set<string>();
	for (let i = start; i < end; i++) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.collapsedAt !== undefined) {
			hiddenCalls.add(entry.message.toolCallId);
		}
	}
	for (let i = start; i < end; i++) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant" && !isReplacedAttempt(message)) {
			for (const block of message.content) {
				if (block.type === "toolCall" && !hiddenCalls.has(block.id)) yield { entryId: entry.id, call: block };
			}
		} else if (message.role === "toolResult" && message.collapsedAt === undefined) {
			yield { entryId: entry.id, result: message };
		}
	}
}
