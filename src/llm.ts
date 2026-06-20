import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompt.js";
import { TOOLS, buildUserPrompt } from "./tool-defs.js";
import {
  create_task,
  draft_message,
  escalate,
  find_slots,
  getToolCallsForItem,
  hold_slot,
  lookup_policy,
  search_patient,
  verify_insurance,
} from "./tools.js";
import { describe, nonEmpty, normalizeIntake } from "./util.js";
import type {
  Classification,
  ExtractedIntake,
  InboxItem,
  ItemOutput,
  ToolResult,
  Urgency,
} from "./types.js";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-4-8";
const MAX_ITERATIONS = 8;

/** Action fields captured from the tool calls the agent actually made. */
interface Capture {
  taskIds: string[];
  draftReply: string | null;
  escalation: { reason: string; severity: "P0" | "P1" } | null;
}

/** The judgment fields the model returns via the submit_triage tool. */
interface SubmitInput {
  classification: Classification;
  urgency: Urgency;
  extracted_intake: Partial<ExtractedIntake>;
  missing_info: string[];
  recommended_next_action: string;
  decision_rationale: string;
}

type ToolInput = Record<string, unknown>;

/**
 * Triage one item via a Claude tool-use loop. The model orchestrates the real
 * tools; the output's action fields are derived from what it actually did
 * (the trace), and its judgment fields come from submit_triage.
 */
export async function llmTriage(
  item: InboxItem,
  client: Anthropic,
): Promise<ItemOutput> {
  const capture: Capture = { taskIds: [], draftReply: null, escalation: null };
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: buildUserPrompt(item) },
  ];

  let submit: SubmitInput | null = null;

  for (let i = 0; i < MAX_ITERATIONS && !submit; i += 1) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });

    messages.push({ role: "assistant", content: response.content });

    const toolUses = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );

    if (toolUses.length === 0) {
      break; // model stopped without acting; force a submit below.
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const tu of toolUses) {
      if (tu.name === "submit_triage") {
        submit = tu.input as SubmitInput;
        results.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: "Triage recorded.",
        });
        continue;
      }
      try {
        const result = await executeTool(tu.name, tu.input as ToolInput, capture);
        results.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: `${result.result_summary}\n${JSON.stringify(result.data)}`,
        });
      } catch (error) {
        results.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: `Tool error: ${describe(error)}`,
          is_error: true,
        });
      }
    }
    messages.push({ role: "user", content: results });
  }

  if (!submit) {
    submit = await forceSubmit(client, messages);
  }

  return assembleOutput(item, submit, capture);
}

/** Final structured answer when the loop ends without a submit_triage call. */
async function forceSubmit(
  client: Anthropic,
  messages: Anthropic.MessageParam[],
): Promise<SubmitInput> {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4000,
    thinking: { type: "disabled" },
    system: SYSTEM_PROMPT,
    tools: TOOLS,
    tool_choice: { type: "tool", name: "submit_triage" },
    messages: [
      ...messages,
      {
        role: "user",
        content:
          "Now call submit_triage with your final triage decision for this item.",
      },
    ],
  });

  const submit = response.content.find(
    (block): block is Anthropic.ToolUseBlock =>
      block.type === "tool_use" && block.name === "submit_triage",
  );
  if (!submit) {
    throw new Error("model did not produce a submit_triage call");
  }
  return submit.input as SubmitInput;
}

/** Execute a real tool and capture the action fields we surface in the output. */
async function executeTool(
  name: string,
  input: ToolInput,
  capture: Capture,
): Promise<ToolResult<unknown>> {
  switch (name) {
    case "search_patient":
      return search_patient(input);
    case "verify_insurance":
      return verify_insurance(input);
    case "lookup_policy":
      return lookup_policy(input as never);
    case "find_slots":
      return find_slots(input);
    case "hold_slot":
      return hold_slot(input as never);
    case "create_task": {
      const result = await create_task(input as never);
      capture.taskIds.push(result.data.task_id);
      return result;
    }
    case "draft_message": {
      const result = await draft_message(input as never);
      if (typeof input.body === "string") {
        capture.draftReply = input.body;
      }
      return result;
    }
    case "escalate": {
      const result = await escalate(input as never);
      capture.escalation = {
        reason: String(input.reason ?? "Escalation requested by triage agent."),
        severity: input.severity === "P0" ? "P0" : "P1",
      };
      return result;
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function assembleOutput(
  item: InboxItem,
  submit: SubmitInput,
  capture: Capture,
): ItemOutput {
  return {
    item_id: item.id,
    classification: submit.classification ?? "other",
    urgency: submit.urgency ?? "P2",
    // Nothing is auto-actioned in this prototype; every item is reviewable.
    requires_human_review: true,
    extracted_intake: normalizeIntake(submit.extracted_intake),
    missing_info: Array.isArray(submit.missing_info) ? submit.missing_info : [],
    tools_called: getToolCallsForItem(item.id),
    recommended_next_action:
      nonEmpty(submit.recommended_next_action) ??
      "Route to intake for human review.",
    draft_reply: capture.draftReply,
    task_ids: capture.taskIds,
    escalation: capture.escalation,
    decision_rationale:
      nonEmpty(submit.decision_rationale) ??
      "Triaged by the referral inbox agent; see classification and tool calls.",
  };
}
