import "server-only";
import type { AnonymizableStudent } from "@harkness-helper/anonymizer";

type SnapshotRosterStudent = {
  canvas_user_id: string;
  name: string;
  email: string | null;
};

/**
 * Normalize a `discussions.roster_snapshot` (or `course_rosters.students`)
 * JSONB value into `AnonymizableStudent[]`, dropping entries without a usable
 * email (those can't produce a deterministic anon token). Mirrors the
 * `normalizeRoster` helper inside the transcription worker; shared here for
 * the M6.45 review/eval/post surfaces that need to scrub + de-anonymize.
 */
export function normalizeRosterSnapshot(raw: unknown): AnonymizableStudent[] {
  if (!Array.isArray(raw)) return [];
  return (raw as SnapshotRosterStudent[])
    .filter(
      (s): s is SnapshotRosterStudent & { email: string } =>
        typeof s?.email === "string" && s.email.trim().length > 0,
    )
    .map((s) => ({
      canvas_user_id: String(s.canvas_user_id),
      name: s.name,
      email: s.email,
    }));
}
