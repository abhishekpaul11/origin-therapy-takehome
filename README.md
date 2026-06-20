# Origin AI Engineering Take-Home: Referral Inbox Triage Agent

Origin builds software for pediatric therapy practices. This is a triage-agent prototype for a fictional practice, **Cedar Kids Therapy**, that turns a messy Monday inbox (pediatrician fax referrals, parent voicemails, portal messages, emails) into a sorted, human-reviewable action plan.

The agent is implemented in `src/agent.ts`. It reads the `InboxItem[]`, uses the provided tools to investigate and act, and returns one auditable `ItemOutput` per item. `src/index.ts` wraps the items with `buildBatchOutput()` and writes `output.json`. The original assignment brief is preserved in `docs/ASSIGNMENT.md`.

---

## 1. How to run

```bash
npm install

# Provide the API key (used only with synthetic data; never committed)
cp .env.example .env   # then paste your ANTHROPIC_API_KEY into .env
# ...or: export ANTHROPIC_API_KEY=sk-ant-...

npm run triage   -- --input data/inbox.json --output output.json --trace .trace/tool-calls.jsonl
npm run validate -- --input data/inbox.json --output output.json --trace .trace/tool-calls.jsonl
```

Both commands also work with **no flags** and default to those paths. Input/output/trace paths are never hardcoded, they flow through the starter `src/index.ts` CLI.

`src/agent.ts` includes a small, dependency-free `.env` loader so `npm run triage` picks up `ANTHROPIC_API_KEY` from a local `.env` (tsx does not load `.env` on its own). Variables already exported in the environment always win, so CI / exported keys are never overridden.

If no `ANTHROPIC_API_KEY` is present, the agent runs a **deterministic fallback** (see Architecture) so the pipeline still produces a valid `output.json` that passes the validator.

---

## 2. Stack and runtime

- **Language / runtime:** TypeScript on Node LTS, run with `tsx` (per the starter). npm for deps.
- **LLM:** Anthropic SDK (`@anthropic-ai/sdk`), default model `claude-opus-4-8`. Override with `ANTHROPIC_MODEL` (e.g. `claude-haiku-4-5` for a faster/cheaper run, model choice is not part of the rubric). Adaptive thinking on, `effort: "medium"`.
- **Runtime:** ~50-60s end-to-end for the visible 8 items, processed at a concurrency of 4. Each item runs its own tool-use loop, so wall-clock is dominated by the slowest items, not the sum.
- **Dependencies:** only what the starter already declared (`@anthropic-ai/sdk`, `ajv`, `ajv-formats`, `tsx`, `ulid`). No new runtime dependencies were added.

---

## 3. Architecture

**Audit-first agentic loop.** For each inbox item, the agent runs a Claude tool-use loop:

1. The item is handed to Claude with a system prompt encoding the practice context, the P0-P3 urgency calibration, and the Cedar Kids policies (insurance, safeguarding, clinical advice, incomplete referrals, language access).
2. Claude is given the eight real tools from `src/tools.ts` plus a `submit_triage` tool it must call to finish. The model decides which tools to call.
3. Each tool call executes the **real** `tools.ts` function inside `withItemContext(item.id, ...)`, so the audit trace is produced by the actual work, never reconstructed or hand-written.
4. The final `ItemOutput` is **derived from what the agent did**, not from what it claims:
   - `tools_called` - `getToolCallsForItem(item.id)`, passed through verbatim
   - `task_ids` - the `create_task` results that actually ran
   - `draft_reply` - the body of the `draft_message` it drafted (or `null`)
   - `escalation` - the args of the `escalate` call it made (or `null`)
   - classification / urgency / extracted intake / missing info / rationale - `submit_triage`
   - `requires_human_review` - always `true`, both because this prototype auto-actions nothing (it can only draft, suggest, and queue, never send or schedule) and because the validator (`src/validate.ts`, `validateHumanReview`) requires every item to be `true`. A case-by-case flag would only make sense in a later version trusted to auto-execute some low-risk actions, which would also change the validator contract.

The payoff: the output's action fields **cannot drift from the trace**, because they *are* the trace. A draft in the output is exactly a draft that was created; an escalation is exactly an escalation that fired.

**Why an agentic loop (vs. a fixed pipeline):** the inbox is heterogeneous and the right tool sequence differs per item (verify insurance -> branch on in/out-of-network; safeguarding -> escalate + neutral ack only; same-day cancel -> patient lookup + front-desk task). Letting the model orchestrate, against a policy-grounded prompt and the real tools, uses tools as part of the decision process across items rather than performatively.

**Robustness: deterministic fallback.** If `ANTHROPIC_API_KEY` is missing, or a single item's loop throws, that item is triaged by a rule-based path (regex intake extraction + a policy decision tree) that makes the same kinds of real tool calls. This guarantees coverage and a valid, validation-passing `output.json` regardless of environment. Because `tools_called` is always read from the trace via `getToolCallsForItem`, the output reconciles with the trace on either path.

**Concurrency & isolation.** Items run through a small concurrency pool (4). `withItemContext` uses `AsyncLocalStorage`, which isolates per-item tool context correctly even under concurrency.

**Key constraints honored:** never auto-send (`draft_message` only); never schedule (`find_slots`/`hold_slot` are reviewable suggestions only); tools are used unchanged; summary counts come from `buildBatchOutput`; every item-level tool call is wrapped in `withItemContext`.

How the visible items exercise this: in-network referral -> verify + find/hold slots + intake task (items 1, 4); out-of-network -> billing benefits task, no hold (item 3, Kaiser); safeguarding -> P0 escalate + clinical-lead task + neutral ack (item 2); clinical question -> no clinical advice, offer screening (item 5); incomplete referral -> list missing info + intake task (item 6); Spanish Medicaid referral -> Spanish-capable provider + Spanish draft (item 7); same-day sick cancellation -> P1 front-desk task (item 8).

---

## 4. Failure modes and production eval

**Failure modes I'd watch:**

- **Over-escalation.** The single biggest safety/quality risk. The prompt explicitly defaults to P2 and reserves P0/P1; the visible batch produces exactly one P0 and one P1. In production I'd track the P0/P1 rate and alert on drift.
- **Missed safeguarding (false negatives).** The most costly error. Worth a dedicated, recall-oriented classifier as a second pass, plus a human-in-the-loop guarantee for anything near the safeguarding boundary (everything is already `requires_human_review`).
- **Extraction errors** (wrong DOB, payer, member ID) that propagate into insurance verification and scheduling. Verified billing status already supersedes the document; I'd add field-level confidence and surface low-confidence fields in `missing_info`.
- **Hallucinated actions.** Largely designed out: drafts/tasks/escalations are derived from real tool calls, so the model can't fabricate them. The residual risk is *narrative* text (e.g. a draft implying a message was sent or an action already happened); the system prompt explicitly forbids this and uses forward-looking language ("our front desk will reach out to reschedule"), and a deterministic draft-language linter would make it a hard guarantee.
- **Non-determinism / cost / latency** across runs and on a capped key; mitigated by concurrency, `effort: "medium"`, and a deterministic fallback.

**Production eval I'd build:**

- A **labeled golden set** of inbox items (including the hidden-variant kinds) with expected classification, urgency, escalation, and the *minimal* tool set. Score classification/urgency accuracy, escalation precision/recall (weighted toward safeguarding recall), and tool-appropriateness (penalize missing *and* gratuitous calls).
- **LLM-as-judge** for the qualitative fields (draft empathy/clarity, no clinical advice, no implied send) with a rubric, sampled and spot-checked against human review.
- **Trace assertions** beyond the validator: e.g. out-of-network items must not hold a slot; P0 items must escalate; Spanish items must draft in `es`.
- **Regression gating** in CI on the golden set, plus production monitoring of urgency distribution, tool-call counts, fallback rate, and latency/cost per item.

---

## 5. What I chose not to build, and why

- **Hardened intake extraction in the fallback.** The fallback's regex extraction is good enough to keep the pipeline valid and sensible, but it is not as robust as the LLM path. Since the LLM path is primary (key provided), I scoped the fallback to "competent safety net," not "second full implementation."
- **A separate safeguarding classifier.** High-value for production, but the prompt-driven P0 handling is sufficient for the prototype, and adding a model pass per item would increase latency/cost without changing the rubric outcome here.
- **Retry/backoff and partial-failure replay.** The SDK already retries 429/5xx; per-item errors fall back deterministically. I didn't add bespoke retry orchestration or trace-replay.
- **Caching / cost optimization.** With 8 items and a short prompt, prompt caching wasn't worth the complexity. Noted as a scale lever.
- **A golden eval harness.** Described above but not implemented within the time box.
- **Spam / `complaint` / `provider_followup` specialization.** Handled generically; the visible batch doesn't exercise them, and I preferred to invest in the cases the inbox actually shows.

---

## 6. What I would do with another 4 hours

1. **Build the golden eval set + scorer** (classification/urgency accuracy, escalation precision/recall, tool-appropriateness) and wire it into CI. This is the highest-leverage next step.
2. **Add a recall-oriented safeguarding pass** and trace-level safety assertions (P0 => escalate; OON => no hold; Spanish => `es` draft).
3. **Field-level extraction confidence** feeding `missing_info`, plus a draft-language linter (no implied send, no clinical advice).
4. **Strengthen the deterministic fallback** toward parity so a no-LLM run is genuinely good, not just valid.
5. **Cost/latency hardening:** prompt caching for the shared system prompt, per-item timeouts, and an `effort` sweep to pick the cheapest setting that holds quality.
