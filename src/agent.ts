import Anthropic from "@anthropic-ai/sdk";
import { loadDotEnv } from "./env.js";
import { deterministicTriage } from "./fallback.js";
import { llmTriage } from "./llm.js";
import { withItemContext } from "./tools.js";
import { describe, mapWithConcurrency } from "./util.js";
import type { InboxItem, ItemOutput } from "./types.js";

/**
 * Triage orchestrator.
 *
 * Each inbox item is handled inside `withItemContext(item.id, ...)` so every tool
 * call lands in that item's audit trace. With an API key, the item goes through
 * the Claude tool-use loop (src/llm.ts); without one, or if a single item's loop
 * throws, it falls back to deterministic rule-based triage (src/fallback.ts) so
 * `npm run triage` always produces a valid output.json.
 *
 * Items run through a small concurrency pool; AsyncLocalStorage (used by
 * withItemContext) keeps per-item tool context isolated even when interleaved.
 */

const CONCURRENCY = 4;

export async function runAgent(inbox: InboxItem[]): Promise<ItemOutput[]> {
  loadDotEnv();
  const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

  return mapWithConcurrency(inbox, CONCURRENCY, (item) =>
    withItemContext(item.id, async () => {
      if (client) {
        try {
          return await llmTriage(item, client);
        } catch (error) {
          console.error(
            `[${item.id}] LLM triage failed (${describe(error)}); using deterministic fallback.`,
          );
        }
      }
      return deterministicTriage(item);
    }),
  );
}
