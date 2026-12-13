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
import { toolIntentLabel, type TspSpan } from "@oh-my-pi/pi-wire";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { providerMarkdown } from "../transcript/provider-text";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import { cardExpansion } from "../transcript/expansion";
import { messageActivityLabel } from "../transcript/activity-label";
import { cleanText } from "./agent-common";

export interface IrcMessage {
	readonly kind: "incoming" | "autoreply" | "relay" | "workpool";
	readonly from?: string;
	readonly to?: string;
	readonly body?: string;
	readonly displayIntent?: string;
	readonly replyTo?: string;
	/** When the message was sent (ms since epoch). */
	readonly timestamp?: number;
	readonly pool?: string;
	readonly mode?: string;
}

/** The sender's existing tool intent as one safe, brief display line. */
export function messageIntent(intent: unknown): string | undefined {
	if (typeof intent !== "string") return undefined;
	return sanitizeDisplayLine(toolIntentLabel(intent)) || undefined;
}

/** Shared directional heading for received and explicitly sent messages. */
export function messageTitle(direction: "send" | "receive", peer: string, theme: Theme): string {
	return `${direction} ${theme.symbols.symbol(direction === "receive" ? "nav.back" : "nav.selected")} ${sanitizeDisplayLine(peer) || "?"}`;
}

/** An expanded message's intent stays above its unchanged body. */
export function MessageIntent(props: { readonly intent: string }): JSXNode {
	return <text role="omp.irc.intent" spans={[{ s: "muted", t: props.intent }]} wrap="word" />;
}

/** The same semantic body in native received and outgoing cards. */
export function MessageBody(props: {
	readonly body: string;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	return props.body.trim() ? <md {...providerMarkdown(props.body, props.obfuscator?.())} /> : undefined;
}

/** An IRC heading with the given preset's directional glyph. */
export function ircTitle(card: IrcMessage, theme: Theme, expanded = false): string {
	const from = sanitizeDisplayLine(card.from ?? "") || "?";
	const to = sanitizeDisplayLine(card.to ?? "") || "?";
	const label = messageActivityLabel(card.kind);
	let title: string;
	switch (card.kind) {
		case "incoming":
			title = `${messageTitle("receive", from, theme)}${card.to ? ` ${theme.symbols.symbol("nav.selected")} ${to}` : ""}`;
			break;
		case "autoreply":
			title = messageTitle("send", to, theme);
			break;
		case "workpool":
			title = `${label} ${sanitizeDisplayLine(card.pool ?? "") || "?"} ${theme.symbols.symbol("nav.selected")} ${to}`;
			break;
		case "relay":
			title = `${label} ${from} ${theme.symbols.symbol("nav.selected")} ${to}`;
			break;
	}
	const intent = !expanded && messageIntent(card.displayIntent);
	return intent ? `${title} · ${intent}` : title;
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
	const intent = messageIntent(card.displayIntent);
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
			head={() => [{ s: "toolTitle strong", t: ircTitle(card, currentTheme(), expanded()) }, ...tail]}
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
			{() => (expanded() && intent ? <MessageIntent intent={intent} /> : undefined)}
			{() =>
				expanded() || props.preview?.() !== false ? (
					<MessageBody body={body} obfuscator={props.obfuscator} />
				) : undefined
			}
		</card>
	);
}
