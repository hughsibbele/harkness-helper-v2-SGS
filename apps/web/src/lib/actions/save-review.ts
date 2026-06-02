"use server";

// M6.45 — auto-save targets for the review surface. These persist the
// teacher's draft (group grade + evaluation, and per-student adjustment +
// comment) WITHOUT posting to Canvas, so a Cmd+W mid-edit doesn't lose work
// (mirrors super-grader's saveHarknessGroupDraft). Posting is a separate,
// imperative action (post-discussion-grades.ts).
//
// The `evaluation` text is the teacher-facing, de-anonymized comment body
// (see the migration comment on discussions.evaluation) — stored as edited.

import { createAdminDbClient } from "@harkness-helper/db/admin";
import { getCurrentTeacher } from "@/lib/auth/teacher";
import type { SaveReviewResult } from "./save-review.types";

export async function saveGroupReview(
  discussionId: string,
  patch: { overall_grade?: number | null; evaluation?: string },
): Promise<SaveReviewResult> {
  const teacher = await getCurrentTeacher();
  const admin = createAdminDbClient();

  const update: { overall_grade?: number | null; evaluation?: string } = {};
  if ("overall_grade" in patch) update.overall_grade = patch.overall_grade ?? null;
  if ("evaluation" in patch) update.evaluation = patch.evaluation ?? "";
  if (Object.keys(update).length === 0) return { ok: true };

  // Ownership-fenced update: the .eq("teacher_id") doubles as the authz check
  // at the DB layer.
  const { data, error } = await admin
    .from("discussions")
    .update(update)
    .eq("id", discussionId)
    .eq("teacher_id", teacher.id)
    .select("id");
  if (error) return { ok: false, message: error.message };
  if (!data || data.length === 0) {
    return { ok: false, message: "Discussion not found or not authorized." };
  }
  return { ok: true };
}

export async function saveStudentReview(
  participationId: string,
  patch: { grade_adjustment?: number | null; student_comment?: string },
): Promise<SaveReviewResult> {
  const teacher = await getCurrentTeacher();
  const admin = createAdminDbClient();

  // participations carry no teacher_id — verify ownership via the parent
  // discussion before writing.
  const { data: part, error: partErr } = await admin
    .from("participations")
    .select("id, discussions!inner ( teacher_id )")
    .eq("id", participationId)
    .maybeSingle();
  if (partErr) return { ok: false, message: partErr.message };
  if (!part) return { ok: false, message: "Participant not found." };
  const parent = Array.isArray(part.discussions)
    ? part.discussions[0]
    : part.discussions;
  if (!parent || parent.teacher_id !== teacher.id) {
    return { ok: false, message: "Not authorized." };
  }

  const update: { grade_adjustment?: number | null; student_comment?: string } = {};
  if ("grade_adjustment" in patch) {
    update.grade_adjustment = patch.grade_adjustment ?? null;
  }
  if ("student_comment" in patch) {
    update.student_comment = patch.student_comment ?? "";
  }
  if (Object.keys(update).length === 0) return { ok: true };

  const { error } = await admin
    .from("participations")
    .update(update)
    .eq("id", participationId);
  if (error) return { ok: false, message: error.message };
  return { ok: true };
}
