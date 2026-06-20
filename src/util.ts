import type { Discipline, ExtractedIntake, InboxItem } from "./types.js";

/** Run an async fn over items with a fixed concurrency limit, preserving order. */
export async function mapWithConcurrency<T, R>(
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
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reply channel implied by the inbound channel (voicemail/fax -> follow up by phone). */
export function channelFor(item: InboxItem): "portal" | "email" | "phone" {
  if (item.channel === "email") return "email";
  if (item.channel === "portal_message") return "portal";
  return "phone";
}

export function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

export function dueInDays(iso: string, days: number): string {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function orNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** Coerce a model-supplied extracted_intake into the strict ExtractedIntake shape. */
export function normalizeIntake(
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
