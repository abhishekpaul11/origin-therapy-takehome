import type Anthropic from "@anthropic-ai/sdk";
import type { InboxItem } from "./types.js";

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

/**
 * Anthropic tool definitions handed to the model: the eight real tools from
 * src/tools.ts plus a `submit_triage` finisher that carries the judgment fields.
 * Schemas mirror the real function signatures so the model produces valid args.
 */
export const TOOLS: Anthropic.Tool[] = [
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

export function buildUserPrompt(item: InboxItem): string {
  return `Triage this inbox item:\n\n${JSON.stringify(item, null, 2)}`;
}
