/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * IRC message cards: live agent-to-agent traffic in the transcript —
 * incoming DMs (`IRC ⟵ Anna`), auto-replies sent on this session's behalf
 * (`IRC ➤ Ben auto`), relayed traffic between other agents and workpool
 * fan-outs — with the message's age and its Markdown body.
 *
 * Terminal look: `omp.irc.*` cards (`src/ui/styles/tools/irc.ts`); the
 * transcript's expand state reaches it as `term.expanded`.
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { providerMarkdown } from "../transcript/provider-text";
import { cardExpansion } from "../transcript/expansion";
import { messageActivityLabel } from "../transcript/activity-label";
import { cleanText } from "./agent-common";

export interface IrcMessage {
	readonly kind: "incoming" | "autoreply" | "relay" | "workpool";
	readonly from?: string;
	readonly to?: string;
	readonly body?: string;
	readonly replyTo?: string;
	/** When the message was sent (ms since epoch). */
	readonly timestamp?: number;
	readonly pool?: string;
	readonly mode?: string;
}

/** Shared directional heading for received and explicitly sent messages. */
export function messageTitle(direction: "send" | "receive", peer: string, theme: Theme): string {
	return `${direction} ${theme.symbols.symbol(direction === "receive" ? "nav.back" : "nav.selected")} ${cleanText(peer.trim() || "?")}`;
}

/** The same semantic body in native received and outgoing cards. */
export function MessageBody(props: {
	readonly body: string;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	return props.body.trim() ? <md {...providerMarkdown(props.body, props.obfuscator?.())} /> : undefined;
}

/** An IRC heading with the given preset's directional glyph. */
export function ircTitle(card: IrcMessage, theme: Theme): string {
	const from = cleanText(card.from?.trim() || "?");
	const to = cleanText(card.to?.trim() || "?");
	const label = messageActivityLabel(card.kind);
	switch (card.kind) {
		case "incoming":
			return `${messageTitle("receive", from, theme)}${card.to ? ` ${theme.symbols.symbol("nav.selected")} ${to}` : ""}`;
		case "autoreply":
			return messageTitle("send", to, theme);
		case "workpool":
			return `${label} ${cleanText(card.pool?.trim() || "?")} ${theme.symbols.symbol("nav.selected")} ${to}`;
		case "relay":
			return `${label} ${from} ${theme.symbols.symbol("nav.selected")} ${to}`;
	}
}

/** One IRC message as a card. Its title toggles its local fold; global expansion resets it. */
export function IrcMessageCard(props: {
	readonly message: IrcMessage;
	readonly expanded?: () => boolean;
	readonly onToggle?: (expanded: boolean) => void;
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** Automatic body visibility, independent of the user's card fold. */
	readonly preview?: () => boolean;
}): JSXNode {
	const card = props.message;
	const body = card.body ?? "";
	const tail: TspSpan[] = [];
	if (card.kind === "autoreply") tail.push({ s: "muted", t: " auto" });
	if (card.kind === "workpool" && card.mode) tail.push({ s: "muted", t: ` ${cleanText(card.mode)}` });
	if (card.replyTo) tail.push({ s: "muted", t: " reply" });
	const collapsible = body.trim().length > 0;
	const { expanded, toggle } = cardExpansion(props.expanded ?? false, props.onToggle);
	return (
		<card
			role={`omp.irc.${card.kind}`}
			chatPart="note"
			tone="info"
			head={() => [{ s: "toolTitle strong", t: ircTitle(card, currentTheme()) }, ...tail]}
			collapsible={collapsible}
			collapsed={() => (collapsible ? !expanded() : undefined)}
			preview={{ lines: 3 }}
			term={() => ({ message: card, expanded: expanded() })}
			onToggle={toggle}
		>
			{card.timestamp ? (
				<row gap="xs">
					<elapsed age={Date.now() - card.timestamp} format="short" />
					<text spans={[{ s: "dim", t: "ago" }]} />
				</row>
			) : undefined}
			{() =>
				expanded() || props.preview?.() !== false ? (
					<MessageBody body={body} obfuscator={props.obfuscator} />
				) : undefined
			}
		</card>
	);
}
