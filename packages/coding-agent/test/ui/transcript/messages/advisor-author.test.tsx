/** @jsxImportSource @oh-my-pi/pi-tui */
/** Advisor attribution belongs in the display, not the agent-facing advisory text. */
import { describe, expect, test } from "bun:test";
import { createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { formatAdvisorBatchContent } from "../../../../src/advisor/advise-tool";
import type { AdvisorNote } from "../../../../src/session/transcript/messages";
import { AdvisorMessage } from "../../../../src/ui/transcript/messages/advisor-message";
import "../../../../src/ui/styles/messages";

const env = staticEnvironment(loadThemeSync("dark"));

function rows(notes: AdvisorNote[]): string[] {
	return createRoot(dispose => {
		try {
			const node = <AdvisorMessage details={{ notes }} expanded={signal(true)} />;
			if (!isUiNode(node)) throw new Error("expected one node");
			return paintNode(env, node, 120).rows.map(row => stripEscapes(row).trimEnd());
		} finally {
			dispose();
		}
	});
}

describe("advisor note author", () => {
	test("puts a single author's model in the head, and each author on its note when they differ", () => {
		const [head, note] = rows([{ note: "Check the cache.", severity: "concern", model: "gpt-6.1-sol" }]);
		expect(head).toContain("Advisor gpt-6.1-sol · 1 note");
		expect(note).not.toContain("gpt-6.1-sol");

		const mixed = rows([
			{ note: "Check the cache.", advisor: "security", model: "gpt-6.1-sol" },
			{ note: "Tighten the spacing.", advisor: "design", model: "claude-opus-5-5" },
		]);
		expect(mixed[0]).not.toContain("gpt-6.1-sol");
		expect(mixed.find(row => row.includes("Check the cache."))).toContain("[security · gpt-6.1-sol]");
		expect(mixed.find(row => row.includes("Tighten the spacing."))).toContain("[design · claude-opus-5-5]");
	});

	test("keeps saved notes without model metadata readable", () => {
		expect(rows([{ note: "Old default note." }])[0]).toContain("Advisor 1 note");
		const named = rows([{ note: "Old named note.", advisor: "security" }]);
		expect(named[0]).toContain("Advisor security · 1 note");
		expect(named[1]).not.toContain("[security]");
		const mixed = rows([
			{ note: "Old named note.", advisor: "security" },
			{ note: "New named note.", advisor: "security", model: "gpt-6.1-sol" },
		]);
		expect(mixed.find(row => row.includes("Old named note."))).toContain("[security]");
		expect(mixed.find(row => row.includes("New named note."))).toContain("[security · gpt-6.1-sol]");
	});

	test("keeps display metadata out of the agent-facing advisory", () => {
		const note: AdvisorNote = { note: "Check the cache.", advisor: "security", severity: "concern", turn: 2 };
		const content = formatAdvisorBatchContent([{ ...note, model: "gpt-6.1-sol", turnsAgo: 3 }], { currentTurn: 5 });
		expect(content).toBe(formatAdvisorBatchContent([note], { currentTurn: 5 }));
		expect(content).toContain('advisor="security"');
		expect(content).toContain('turns_ago="3"');
		expect(content).not.toContain("gpt-6.1-sol");
	});
});
