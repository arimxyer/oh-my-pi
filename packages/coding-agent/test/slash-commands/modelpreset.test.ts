import { beforeAll, describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { saveModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { printRows } from "../../src/ui/print-rows";
import { initTheme } from "../../src/ui/theme/service";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-5";
const model = getBundledModel("anthropic", "claude-opus-4-5");
if (!model) throw new Error("Expected bundled Opus model");

function savedSettings(): Settings {
	const settings = Settings.isolated();
	settings.setModelRole("default", SONNET);
	settings.setModelRole("slow", OPUS);
	settings.setModelRole("review", "@slow:high");
	saveModelPreset(settings, "work");
	return settings;
}

const session = () => ({ isStreaming: false, model, configuredThinkingLevel: () => Effort.Low });

describe("/modelpreset status", () => {
	beforeAll(() => initTheme());

	it("reports matching roles separately from session-only model and thinking changes without changing settings", async () => {
		const settings = savedSettings();
		const revision = settings.revision;
		const h = acpSlash(session(), { settings });

		expect(await h.run("/modelpreset status")).toEqual({ consumed: true });

		const text = h.printed();
		expect(text).toContain("Current preset: work");
		expect(text).toContain(`default: ${SONNET}`);
		expect(text).toContain("review: @slow:high");
		expect(text).toContain(`Current model: ${OPUS}`);
		expect(text).toContain("Default thinking: high");
		expect(text).toContain("Current thinking: low");
		expect(text).toContain("tiny: not assigned (uses fallback)");
		expect(settings.revision).toBe(revision);
	});

	it.each(["role", "thinking"])(
		"reports custom after the %s configuration no longer matches a saved preset",
		async change => {
			const settings = savedSettings();
			if (change === "role") settings.setModelRole("slow", SONNET);
			else cfgDefaultThinkingLevel.set(settings, Effort.Medium);
			const h = acpSlash(session(), { settings });

			await h.run("/modelpreset status");

			expect(h.printed()).toContain("Current preset: custom");
			expect(h.printed()).not.toContain("Current preset: work");
		},
	);

	it("shows unassigned roles when no preset or live model exists", async () => {
		const h = acpSlash(
			{ isStreaming: false, model: undefined, configuredThinkingLevel: () => undefined },
			{ settings: Settings.isolated() },
		);

		await h.run("/modelpreset status");

		expect(h.printed()).toContain("Current preset: custom");
		expect(h.printed()).toContain("Current model: none");
		expect(h.printed()).toContain("default: not assigned (uses fallback)");
	});

	it("renders the combined preset and role report in the TUI", async () => {
		let rendered = "";
		const h = tuiSlash({
			settings: savedSettings(),
			session: session(),
			showCommandReport: (options: { title: string; body: () => JSXNode }) => {
				rendered = printRows(options.body, 100).map(Bun.stripANSI).join("\n");
			},
		});

		await h.run("/modelpreset status");

		expect(rendered).toContain("Current preset: work");
		expect(rendered).toContain(`slow: ${OPUS}`);
		expect(rendered).toContain("review: @slow:high");
	});

	it("refuses a name after status instead of treating it as a mutation", async () => {
		const settings = savedSettings();
		const revision = settings.revision;
		const h = acpSlash(session(), { settings });

		expect(await h.run("/modelpreset status work")).toEqual({ consumed: true, failed: true });
		expect(h.printed()).toContain("Usage:");
		expect(settings.revision).toBe(revision);
	});
});

describe("/modelpreset list", () => {
	it("marks the current configuration match and removes the marker after a role edit", async () => {
		const settings = savedSettings();
		settings.setModelRole("slow", SONNET);
		saveModelPreset(settings, "fast");
		settings.setModelRole("slow", OPUS);
		const h = acpSlash(session(), { settings });

		await h.run("/modelpreset list");

		expect(h.printed()).toContain("work (current)");
		expect(h.printed()).not.toContain("fast (current)");
		h.output.mockClear();
		settings.setModelRole("review", SONNET);
		await h.run("/modelpreset list");
		expect(h.printed()).toContain("Current preset: custom");
		expect(h.printed()).not.toContain("(current)");
	});

	it("explains how to save a preset when none exist", async () => {
		const h = acpSlash(session(), { settings: Settings.isolated() });

		await h.run("/modelpreset list");

		expect(h.printed()).toContain("Current preset: custom");
		expect(h.printed()).toContain("/modelpreset save <name>");
	});
});
