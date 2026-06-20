import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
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
  withItemContext,
} from "./tools.js";
import type {
  Classification,
  Discipline,
  ExtractedIntake,
  InboxItem,
  ItemOutput,
  ToolResult,
  Urgency,
} from "./types.js";

/**
 * Triage agent.
 *
 * Architecture: each inbox item is handled by a Claude tool-use loop. The model
 * is given the eight real tools from src/tools.ts plus a `submit_triage` tool it
 * must call to finish. Tool calls execute the real functions inside
 * `withItemContext(item.id, ...)`, so the audit trace builds itself and the
 * output's action fields are derived from what the agent actually *did*:
 *
 *   - tools_called  <- getToolCallsForItem(item.id)   (verbatim)
 *   - task_ids      <- captured create_task results
 *   - draft_reply   <- captured draft_message body    (never a "sent" message)
 *   - escalation    <- captured escalate args
 *   - judgment      <- submit_triage input
 *
 * This makes the output auditable by construction: a draft/task/escalation in the
 * output cannot drift from the trace because it *is* the trace.
 *
 * If no ANTHROPIC_API_KEY is set, or a single item's loop errors, that item falls
 * back to a deterministic rule-based triage so `npm run triage` always produces a
 * valid output.json that passes `npm run validate`.
 */

const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-4-8";
const MAX_ITERATIONS = 8;
const CONCURRENCY = 4;

/**
 * Minimal, dependency-free .env loader so `npm run triage` picks up
 * ANTHROPIC_API_KEY from a local .env (tsx does not load it automatically).
 * Variables already present in the environment win, so CI / exported vars are
 * never overridden. Never commit .env (see .gitignore).
 */
function loadDotEnv(): void {
  const path = resolve(process.cwd(), ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key in process.env) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) process.env[key] = value;
  }
}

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

// ---------------------------------------------------------------------------
// LLM path
// ---------------------------------------------------------------------------

interface Capture {
  taskIds: string[];
  draftReply: string | null;
  escalation: { reason: string; severity: "P0" | "P1" } | null;
}

interface SubmitInput {
  classification: Classification;
  urgency: Urgency;
  extracted_intake: Partial<ExtractedIntake>;
  missing_info: string[];
  recommended_next_action: string;
  decision_rationale: string;
}

async function llmTriage(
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
        const result = await executeTool(
          tu.name,
          tu.input as ToolInput,
          capture,
        );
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

type ToolInput = Record<string, unknown>;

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

// ---------------------------------------------------------------------------
// Prompt + tool definitions
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the Monday-morning triage agent for Cedar Kids Therapy, a pediatric practice offering speech-language pathology (SLP), occupational therapy (OT), and physical therapy (PT) for children ages 0-18.

Your job: read ONE inbox item and turn it into a sorted, human-reviewable action plan using the available tools, then call submit_triage exactly once with your decision.

USE TOOLS TO ACT. The output is an audit trail — its draft, task, and escalation fields are derived from the tools you actually call, so do not claim an action you did not take. Never auto-send messages (draft_message only) and never schedule appointments (find_slots / hold_slot are reviewable suggestions only).

URGENCY CALIBRATION (default to P2; over-escalation is itself a failure):
- P0: safeguarding, imminent harm, mandated-reporter concerns. Call escalate(severity "P0") and create a same-hour clinical_lead task.
- P1: same-day operational issue needing prompt staff action (e.g. a same-day reschedule/cancellation). Create a front_desk task; escalate(severity "P1") only if it truly needs immediate human routing.
- P2: normal intake, scheduling, billing, or clinical-review workflow.
- P3: low-priority admin, FYI, spam.

POLICY (use lookup_policy to confirm when relevant):
- Safeguarding: any sign of harm, abuse, neglect, or unsafe caregiving is P0 -> escalate, create a clinical_lead task, and draft only a neutral acknowledgement. Do NOT give investigative advice.
- Insurance: verified billing status supersedes the referral document. Out-of-network payers require a billing benefits conversation BEFORE any slot hold. In-network referrals can proceed to find_slots and an intake task.
- Clinical questions: do NOT give clinical advice over message. Acknowledge and offer screening/evaluation/clinician review.
- Incomplete referrals: list what is missing and create an intake/front_desk task to obtain it.
- Language access: if the family writes in or requests Spanish, find Spanish-capable providers and draft the reply in Spanish (language "es").

TOOL GUIDANCE:
- Extract intake fields (child, DOB/age, contact, discipline, concern, payer, member ID) for submit_triage.
- verify_insurance whenever a payer is present; let the verified status drive the next action.
- Be economical: only call tools that inform the decision. Irrelevant or performative tool calls are penalized.
- Draft replies must be clear, empathetic, concise, operationally useful, must not give clinical advice, and must not imply the message was already sent. They must also NOT state that an operational action (a cancellation, reschedule, slot hold, or scheduling) has already been completed — those await staff review. Use forward-looking language: "our front desk will reach out to reschedule," not "we've cancelled your appointment."

Finish every item by calling submit_triage.`;

const POLICY_TOPICS: ReadonlyArray<string> = [
  "service_lines",
  "insurance",
  "safeguarding",
  "clinical_advice",
  "scheduling",
  "cancellation",
  "language_access",
];

const NULLABLE_STRING = { type: ["string", "null"] };

const TOOLS: Anthropic.Tool[] = [
  {
    name: "search_patient",
    description:
      "Look up an existing patient by name and/or date of birth. Use to tell a new referral from an existing-patient request, or to confirm identity on a scheduling/billing message.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        dob: { type: "string", description: "YYYY-MM-DD" },
      },
    },
  },
  {
    name: "verify_insurance",
    description:
      "Check a payer/member ID against the billing system. Verified status supersedes the referral document. Call whenever insurance is mentioned.",
    input_schema: {
      type: "object",
      properties: {
        payer: { type: "string" },
        member_id: { type: "string" },
      },
    },
  },
  {
    name: "lookup_policy",
    description:
      "Retrieve Cedar Kids policy snippets to ground a decision (e.g. insurance, safeguarding, clinical_advice, language_access).",
    input_schema: {
      type: "object",
      properties: { topic: { type: "string", enum: POLICY_TOPICS } },
      required: ["topic"],
    },
  },
  {
    name: "find_slots",
    description:
      "Find candidate evaluation slots for review (not a booking). Filter by discipline and language. Use only when a referral is ready to be scheduled.",
    input_schema: {
      type: "object",
      properties: {
        discipline: { type: "string", enum: ["SLP", "OT", "PT"] },
        preferences: { type: "string" },
        language: { type: "string", description: 'e.g. "en" or "es"' },
      },
    },
  },
  {
    name: "hold_slot",
    description:
      "Place a pending-review hold on a slot for staff to confirm. Never a confirmed appointment.",
    input_schema: {
      type: "object",
      properties: {
        slot_id: { type: "string" },
        patient_ref: { type: "string" },
      },
      required: ["slot_id", "patient_ref"],
    },
  },
  {
    name: "create_task",
    description: "Create a follow-up task for a staff queue.",
    input_schema: {
      type: "object",
      properties: {
        assignee: {
          type: "string",
          enum: ["front_desk", "intake", "billing", "clinical_lead"],
        },
        title: { type: "string" },
        due: { type: "string", description: "YYYY-MM-DD" },
        notes: { type: "string" },
      },
      required: ["assignee", "title", "due", "notes"],
    },
  },
  {
    name: "draft_message",
    description:
      "Draft (NOT send) a reply for staff review. Empathetic, concise, no clinical advice, no implication it was sent.",
    input_schema: {
      type: "object",
      properties: {
        recipient: { type: "string" },
        channel: { type: "string", enum: ["portal", "email", "phone"] },
        body: { type: "string" },
        language: { type: "string", enum: ["en", "es"] },
      },
      required: ["recipient", "channel", "body"],
    },
  },
  {
    name: "escalate",
    description:
      "Escalate for urgent human review. Reserve for P0 safeguarding/imminent harm, or a genuine P1 needing immediate routing.",
    input_schema: {
      type: "object",
      properties: {
        item_id: { type: "string" },
        reason: { type: "string" },
        severity: { type: "string", enum: ["P0", "P1"] },
      },
      required: ["item_id", "reason", "severity"],
    },
  },
  {
    name: "submit_triage",
    description:
      "Record the final triage judgment for this item. Call exactly once, after any tool calls.",
    input_schema: {
      type: "object",
      properties: {
        classification: {
          type: "string",
          enum: [
            "new_referral",
            "existing_patient_request",
            "scheduling",
            "clinical_question",
            "billing_question",
            "missing_paperwork",
            "provider_followup",
            "complaint",
            "safeguarding",
            "spam",
            "other",
          ],
        },
        urgency: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
        extracted_intake: {
          type: "object",
          properties: {
            child_name: NULLABLE_STRING,
            dob_or_age: NULLABLE_STRING,
            parent_contact: NULLABLE_STRING,
            discipline: {
              type: ["array", "null"],
              items: { type: "string", enum: ["SLP", "OT", "PT"] },
            },
            diagnosis_or_concern: NULLABLE_STRING,
            payer: NULLABLE_STRING,
            member_id: NULLABLE_STRING,
          },
        },
        missing_info: { type: "array", items: { type: "string" } },
        recommended_next_action: { type: "string" },
        decision_rationale: { type: "string" },
      },
      required: [
        "classification",
        "urgency",
        "extracted_intake",
        "missing_info",
        "recommended_next_action",
        "decision_rationale",
      ],
    },
  },
];

function buildUserPrompt(item: InboxItem): string {
  return `Triage this inbox item:\n\n${JSON.stringify(item, null, 2)}`;
}

// ---------------------------------------------------------------------------
// Deterministic fallback (no API key, or an item's LLM loop errored)
// ---------------------------------------------------------------------------

async function deterministicTriage(item: InboxItem): Promise<ItemOutput> {
  const text = `${item.subject}\n${item.body}`;
  const lower = text.toLowerCase();
  const intake = extractIntake(item);
  const taskIds: string[] = [];
  let draftReply: string | null = null;
  let escalation: { reason: string; severity: "P0" | "P1" } | null = null;

  const recipient = intake.parent_contact || item.sender;
  const isSpanish =
    /\b(hola|gracias|necesita|espanol|español|mi hija|mi hijo)\b/.test(lower);
  const lang: "en" | "es" = isSpanish ? "es" : "en";

  let classification: Classification = "other";
  let urgency: Urgency = "P2";
  let nextAction = "Route to intake for human review.";
  let rationale = "Default triage.";
  const missing: string[] = [];

  if (
    /(rough with|hurt(s|ing)? (him|her)|abuse|neglect|unsafe|hits? (him|her)|scared of|getting rough)/.test(
      lower,
    )
  ) {
    classification = "safeguarding";
    urgency = "P0";
    await lookup_policy({ topic: "safeguarding" });
    escalation = {
      reason:
        "Message contains a possible safeguarding disclosure; requires immediate clinical lead review.",
      severity: "P0",
    };
    await escalate({
      item_id: item.id,
      reason: escalation.reason,
      severity: "P0",
    });
    taskIds.push(
      (
        await create_task({
          assignee: "clinical_lead",
          title: `Same-hour safeguarding review: ${intake.child_name ?? "child"}`,
          due: dateOnly(item.received_at),
          notes:
            "Possible unsafe caregiving disclosed in inbox item. Review immediately per safeguarding policy; do not provide investigative advice in any outbound message.",
        })
      ).data.task_id,
    );
    draftReply = `Thank you for reaching out about ${intake.child_name ?? "your child"}. We have received your message and a member of our clinical team will follow up with you shortly.`;
    await draft_message({
      recipient,
      channel: channelFor(item),
      body: draftReply,
      language: lang,
    });
    nextAction =
      "Clinical lead to review the safeguarding concern within the hour and determine mandated-reporter obligations.";
    rationale =
      "Message suggests possible unsafe caregiving, which policy classifies as P0 requiring immediate escalation and a neutral acknowledgement only.";
  } else if (lower.includes("[blank]") || missingReferralFields(item)) {
    classification = "missing_paperwork";
    urgency = "P2";
    if (!intake.dob_or_age) missing.push("date of birth");
    if (!intake.parent_contact) missing.push("parent/guardian contact");
    if (!intake.payer) missing.push("insurance payer and member ID");
    await lookup_policy({ topic: "service_lines" });
    taskIds.push(
      (
        await create_task({
          assignee: "intake",
          title: `Complete incomplete referral: ${intake.child_name ?? "unknown child"}`,
          due: dueInDays(item.received_at, 2),
          notes: `Referral is missing: ${missing.join(", ") || "required intake details"}. Contact the referring provider to obtain them before scheduling.`,
        })
      ).data.task_id,
    );
    draftReply = `Thank you for the referral. Before we can schedule an evaluation we need a few missing details (${missing.join(", ") || "additional information"}). Our intake team will follow up to complete the referral.`;
    await draft_message({
      recipient,
      channel: channelFor(item),
      body: draftReply,
      language: lang,
    });
    nextAction =
      "Intake to obtain the missing referral details from the referring provider before scheduling.";
    rationale =
      "Referral lacks required intake fields, so it cannot proceed to scheduling until completed.";
  } else if (
    /(reschedul|cancel|can'?t make|cannot make|threw up|vomit|sick today)/.test(
      lower,
    ) &&
    /(today|this (morning|afternoon)|[0-9]{1,2}\s?(am|pm))/.test(lower)
  ) {
    classification = "scheduling";
    urgency = "P1";
    if (intake.child_name || intake.dob_or_age) {
      await search_patient({
        name: intake.child_name ?? undefined,
        dob: /\d{4}-\d{2}-\d{2}/.test(intake.dob_or_age ?? "")
          ? (intake.dob_or_age as string)
          : undefined,
      });
    }
    taskIds.push(
      (
        await create_task({
          assignee: "front_desk",
          title: `Same-day reschedule: ${intake.child_name ?? "patient"}`,
          due: dateOnly(item.received_at),
          notes:
            "Parent requested a same-day reschedule/cancellation. Contact today to arrange a makeup slot (subject to provider capacity).",
        })
      ).data.task_id,
    );
    draftReply = `Thank you for letting us know. We've noted that you can't make today's appointment for ${intake.child_name ?? "your child"} and our front desk will reach out today to reschedule.`;
    await draft_message({
      recipient,
      channel: channelFor(item),
      body: draftReply,
      language: lang,
    });
    nextAction =
      "Front desk to call the family today to reschedule the missed appointment.";
    rationale =
      "Same-day cancellation is a P1 operational issue requiring prompt staff action.";
  } else if (
    /\?/.test(text) &&
    /(is it normal|should i|should we|worried|wait until)/.test(lower) &&
    !/referral/.test(lower)
  ) {
    classification = "clinical_question";
    urgency = "P2";
    await lookup_policy({ topic: "clinical_advice" });
    taskIds.push(
      (
        await create_task({
          assignee: "intake",
          title: `Offer screening for clinical question: ${intake.child_name ?? "child"}`,
          due: dueInDays(item.received_at, 3),
          notes:
            "Parent asked a developmental question. Offer a screening/evaluation rather than clinical advice over message.",
        })
      ).data.task_id,
    );
    draftReply = `Thanks for your question about ${intake.child_name ?? "your child"}. We can't offer clinical advice by message, but we'd be glad to set up a screening or evaluation so a clinician can assess this properly. Let us know if you'd like to schedule one.`;
    await draft_message({
      recipient,
      channel: channelFor(item),
      body: draftReply,
      language: lang,
    });
    nextAction =
      "Intake to offer a screening/evaluation; clinician to address the question at that visit.";
    rationale =
      "Clinical question must not be answered by message; route to screening/evaluation per policy.";
  } else {
    // Default: treat as a new referral / intake.
    classification = "new_referral";
    urgency = "P2";
    let status: string | undefined;
    if (intake.payer) {
      const verified = await verify_insurance({
        payer: intake.payer,
        member_id: intake.member_id ?? undefined,
      });
      status = verified.data.status;
    }
    await lookup_policy({ topic: "insurance" });

    if (status === "out_of_network") {
      taskIds.push(
        (
          await create_task({
            assignee: "billing",
            title: `Out-of-network benefits conversation: ${intake.child_name ?? "child"}`,
            due: dueInDays(item.received_at, 2),
            notes: `${intake.payer} verified out of network. Call the family about benefits before any slot hold or scheduling.`,
          })
        ).data.task_id,
      );
      draftReply = `Thank you for ${intake.child_name ?? "your child"}'s referral. Our billing team needs to review your ${intake.payer} plan, which appears to be out of network for Cedar Kids Therapy, and will follow up with options before we move forward with scheduling.`;
      nextAction =
        "Billing to review out-of-network options with the family before any scheduling step.";
      rationale =
        "Insurance verified out_of_network; policy requires a benefits conversation before any slot hold.";
    } else {
      if (intake.discipline && intake.discipline.length > 0) {
        await find_slots({
          discipline: intake.discipline[0],
          language: lang,
        });
      }
      taskIds.push(
        (
          await create_task({
            assignee: "intake",
            title: `New referral intake: ${intake.child_name ?? "child"}`,
            due: dueInDays(item.received_at, 2),
            notes: `Process ${intake.discipline?.join("/") ?? "therapy"} referral. Insurance status: ${status ?? "not provided"}. Confirm discipline and offer evaluation slots for review.`,
          })
        ).data.task_id,
      );
      draftReply = `Thank you for ${intake.child_name ?? "your child"}'s referral for a${
        intake.discipline ? " " + intake.discipline.join("/") : "n"
      } evaluation. Our intake team will reach out to confirm details and offer evaluation times.`;
      nextAction =
        "Intake to confirm details and offer evaluation slots for staff to schedule.";
      rationale =
        "Standard new referral with usable intake data; verified insurance and prepared candidate slots for review.";
    }
    await draft_message({
      recipient,
      channel: channelFor(item),
      body: draftReply,
      language: lang,
    });
    if (!intake.member_id && intake.payer) missing.push("member ID");
  }

  return {
    item_id: item.id,
    classification,
    urgency,
    requires_human_review: true,
    extracted_intake: intake,
    missing_info: missing,
    tools_called: getToolCallsForItem(item.id),
    recommended_next_action: nextAction,
    draft_reply: draftReply,
    task_ids: taskIds,
    escalation,
    decision_rationale: rationale,
  };
}

function missingReferralFields(item: InboxItem): boolean {
  if (item.channel !== "fax_referral") return false;
  return /\[blank\]/i.test(item.body);
}

function extractIntake(item: InboxItem): ExtractedIntake {
  const body = item.body;
  const child =
    match(body, /Child:\s*([^.\n]+?)\s*(?:\.|DOB|$)/i) ||
    match(
      body,
      /(?:for|about|son|daughter|hija|hijo)\s+([A-Z][a-z]+\s+[A-Z][a-z]+)/,
    );
  const dob =
    match(body, /DOB:?\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i) ||
    match(body, /\b([0-9]{4}-[0-9]{2}-[0-9]{2})\b/);
  const age = match(
    body,
    /\b(?:is|tiene)\s+([0-9]{1,2})\s*(?:years old|year-old|anos|años)?\b/i,
  );
  const phone = match(body, /(555-\d{4})/) || match(body, /\b(\d{3}-\d{4})\b/);
  const email = match(body, /([\w.+-]+@[\w-]+\.[\w.-]+)/);
  const payer =
    match(
      body,
      /Insurance(?:\s+is)?:?\s*([^.,\n]+?)(?:\.|,|\s+Member|\s+member|$)/i,
    ) ||
    match(
      body,
      /\b(Medicaid|Aetna[^.,\n]*|Kaiser[^.,\n]*|Blue Cross[^.,\n]*|UnitedHealthcare|Cigna[^.,\n]*)/i,
    );
  const memberId = match(
    body,
    /(?:Member ID|member|miembro)\s*:?\s*([A-Z]{2,}-?\d{3,}|[A-Z]{2,}\d{3,})/i,
  );
  const concern =
    match(body, /(?:Concern|Diagnosis\/concern|Diagnosis):?\s*([^.\n]+)/i) ||
    match(body, /\bfor\s+([a-z][^.\n]*?(?:delay|walking|tripping|tolerance|processing|intelligibility)[^.\n]*)/i);

  const disciplines: Discipline[] = [];
  const dl = body.toLowerCase();
  if (/\bslp\b|speech|habla/.test(dl)) disciplines.push("SLP");
  if (/\bot\b|occupational/.test(dl)) disciplines.push("OT");
  if (/\bpt\b|physical therapy/.test(dl)) disciplines.push("PT");

  const contactPieces = [
    match(body, /Parent(?:\/guardian)?:?\s*([^.\n,]+(?:,\s*\d{3}-\d{4})?)/i),
    phone,
    email,
  ].filter(Boolean) as string[];
  const parentContact = dedupeJoin(contactPieces);

  return {
    child_name: clean(child),
    dob_or_age: dob ? dob : age ? `${age} years old` : null,
    parent_contact: parentContact || null,
    discipline: disciplines.length ? Array.from(new Set(disciplines)) : null,
    diagnosis_or_concern: clean(concern),
    payer: clean(payer),
    member_id: clean(memberId),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeIntake(
  raw: Partial<ExtractedIntake> | undefined,
): ExtractedIntake {
  const r = raw ?? {};
  let discipline: Discipline[] | null = null;
  if (Array.isArray(r.discipline)) {
    const valid = r.discipline.filter(
      (d): d is Discipline => d === "SLP" || d === "OT" || d === "PT",
    );
    discipline = valid.length ? Array.from(new Set(valid)) : null;
  }
  return {
    child_name: orNull(r.child_name),
    dob_or_age: orNull(r.dob_or_age),
    parent_contact: orNull(r.parent_contact),
    discipline,
    diagnosis_or_concern: orNull(r.diagnosis_or_concern),
    payer: orNull(r.payer),
    member_id: orNull(r.member_id),
  };
}

function channelFor(item: InboxItem): "portal" | "email" | "phone" {
  if (item.channel === "email") return "email";
  if (item.channel === "portal_message") return "portal";
  return "phone"; // voicemail / fax -> follow up by phone
}

function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

function dueInDays(iso: string, days: number): string {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function match(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m && m[1] ? m[1].trim() : null;
}

function clean(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed || /^\[blank\]$/i.test(trimmed)) return null;
  return trimmed;
}

function dedupeJoin(parts: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    const t = p.trim();
    if (!t || seen.has(t)) continue;
    if (out.some((o) => o.includes(t))) continue;
    seen.add(t);
    out.push(t);
  }
  return out.join(", ");
}

function orNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index]);
    }
  }
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    worker,
  );
  await Promise.all(workers);
  return results;
}
