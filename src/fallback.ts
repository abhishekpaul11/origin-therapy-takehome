import {
  create_task,
  draft_message,
  escalate,
  find_slots,
  getToolCallsForItem,
  lookup_policy,
  search_patient,
  verify_insurance,
} from "./tools.js";
import { channelFor, dateOnly, dueInDays } from "./util.js";
import type {
  Classification,
  Discipline,
  ExtractedIntake,
  InboxItem,
  ItemOutput,
  Urgency,
} from "./types.js";

/**
 * Deterministic, rule-based triage used when no ANTHROPIC_API_KEY is set or a
 * single item's LLM loop throws. It makes the same kinds of real tool calls as
 * the LLM path, so the output stays valid and reconciles with the trace.
 */
export async function deterministicTriage(item: InboxItem): Promise<ItemOutput> {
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

/** Best-effort regex extraction of intake fields from free-text item bodies. */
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
    match(
      body,
      /\bfor\s+([a-z][^.\n]*?(?:delay|walking|tripping|tolerance|processing|intelligibility)[^.\n]*)/i,
    );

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
