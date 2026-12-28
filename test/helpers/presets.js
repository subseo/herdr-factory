// Presets and user settings for tests: the DeepSeek file from the spec and writers for a temp home.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FLASH = "openrouter/~deepseek/deepseek-flash-latest";

/** The presets.json of the spec's Terms: one pi preset "DeepSeek" with a model for every role. */
export const DEEPSEEK = {
  presets: {
    DeepSeek: {
      harness: "pi",
      models: {
        lead: "openrouter/deepseek/deepseek-v4", developer: FLASH, architect: "openrouter/qwen/qwen3-coder",
        "spec-writer": FLASH, "code-reviewer": FLASH, "security-reviewer": FLASH, "ui-reviewer": FLASH,
        "ux-reviewer": FLASH, approver: FLASH,
      },
    },
  },
};

/** A codex preset "GPT": lead gpt-lead, developer gpt-dev, every other role gpt-<role>; effort for two roles. */
export const GPT = {
  presets: {
    GPT: {
      harness: "codex",
      models: {
        lead: "gpt-lead", developer: "gpt-dev", architect: "gpt-architect", "spec-writer": "gpt-spec-writer",
        "code-reviewer": "gpt-code-reviewer", "security-reviewer": "gpt-security-reviewer", "ui-reviewer": "gpt-ui-reviewer",
        "ux-reviewer": "gpt-ux-reviewer", approver: "gpt-approver",
      },
      effort: { lead: "high", "security-reviewer": "xhigh" },
    },
  },
};

/** @param {string} path @param {unknown} value JSON, or raw text when it is a string */
function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}

/** Writes <home>/.config/factory/presets.json. @param {string} home @param {unknown} value */
export const writePresets = (home, value) => write(join(home, ".config/factory/presets.json"), value);

/** Writes <home>/.config/factory/settings.json. @param {string} home @param {unknown} value */
export const writeSettingsFile = (home, value) => write(join(home, ".config/factory/settings.json"), value);

/** A claude preset "Claude + Codex" with a codex block: Claude plans and builds, Codex tests and reviews. */
export const MIXED = {
  presets: {
    "Claude + Codex": {
      harness: "claude",
      models: { manager: "opus", lead: "sonnet", developer: "opus", "spec-writer": "opus", architect: "opus" },
      effort: { manager: "medium", lead: "medium", developer: "medium", "spec-writer": "high", architect: "high" },
      codex: {
        models: Object.fromEntries(["test-writer", "code-reviewer", "security-reviewer", "ui-reviewer", "ux-reviewer",
          "architecture-reviewer", "approver"].map((r) => [r, "gpt-6.3-astra"])),
        effort: { "test-writer": "medium", "code-reviewer": "high", "security-reviewer": "high", "ui-reviewer": "medium",
          "ux-reviewer": "medium", "architecture-reviewer": "high", approver: "medium" },
      },
    },
  },
};
