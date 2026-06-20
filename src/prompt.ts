import { readFileSync } from "node:fs";

/**
 * System prompt for the triage agent. Authored in prompts/system-prompt.md so it
 * can be edited and reviewed as prose, and resolved relative to this module so it
 * loads regardless of the process working directory.
 */
export const SYSTEM_PROMPT = readFileSync(
  new URL("../prompts/system-prompt.md", import.meta.url),
  "utf8",
).trim();
