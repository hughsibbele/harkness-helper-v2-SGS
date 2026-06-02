"use server";

// M6.45 — publish the class grade + evaluation to Canvas for every
// participant. Replaces M7.5's auto-draft comment: this is a deliberate
// teacher action from the review surface, posting a PUBLISHED (non-draft)
// grade + comment.
//
// Authoritative-app guard: gated on the SG-scope signal. When the assignment
// is in super-grader scope, SG owns the post and HH suppresses it
// (integration-contract §13). HH is authoritative by default (fail-open).
//
// Per participant: posted grade = class grade + per-student adjustment;
// comment = evaluation + (optional per-student comment) + a single link to
// the de-anonymized Drive record (summary + evaluation + transcript). The
// Drive doc is refreshed first so the link reflects the latest evaluation.
//
// State-fenced per participation (mirrors super-grader's post-harkness): the
// claim on `canvas_grade_posted_at` prevents a partial-failure retry from
// double-posting the (append-only) comment to already-posted students.

import { revalidatePath } from "next/cache";
import { CanvasError, postSubmissionGrade } from "@harkness-helper/canvas";
import { createAdminDbClient } from "@harkness-helper/db/admin";
import { getCurrentTeacher } from "@/lib/auth/teacher";
import {
  CanvasNotConnectedError,
  loadTeacherCanvasConfig,
} from "@/lib/canvas/teacher-config";
import { refreshDiscussionDocBody } from "@/lib/google/save-discussion";
import { isAssignmentInSuperGraderScope } from "@/lib/super-grader/scope";
import type { PostDiscussionGradesResult } from "./post-discussion-grades.types";

function composeComment(
  evaluation: string | null,
  studentComment: string | null,
  docUrl: string | null,
): string | null {
  const parts: string[] = [];
  if (evaluation && evaluation.trim()) parts.push(evaluation.trim());
  if (studentComment && studentComment.trim()) parts.push(studentComment.trim());
  if (docUrl) parts.push(`Full discussion record: ${docUrl}`);
  const text = parts.join("\n\n");
  return text.length > 0 ? text : null;
}

export async function postDiscussionGrades(
  discussionId: string,
): Promise<PostDiscussionGradesResult> {
  const teacher = await getCurrentTeacher();
  const admin = createAdminDbClient();

  const { data: d, error } = await admin
    .from("discussions")
    .select(
      "id, teacher_id, overall_grade, evaluation, transcript, summary, roster_snapshot, recorded_at, canvas_assignment_id, canvas_course_id, canvas_section_id, audio_url, drive_doc_id, drive_doc_url",
    )
    .eq("id", discussionId)
    .maybeSingle();
  if (error) return { ok: false, message: error.message };
  if (!d) return { ok: false, message: "Discussion not found." };
  if (d.teacher_id !== teacher.id) return { ok: false, message: "Not authorized." };
  if (d.overall_grade == null) {
    return { ok: false, message: "Set a grade before posting." };
  }

  // Authoritative-app guard (integration-contract §13).
  const scope = await isAssignmentInSuperGraderScope(d.canvas_assignment_id);
  if (scope.in_scope) {
    return {
      ok: false,
      message:
        "This assignment is graded in Super Grader — posting from Harkness Helper is disabled for it.",
    };
  }

  let config;
  try {
    config = await loadTeacherCanvasConfig(teacher.id);
  } catch (err) {
    if (err instanceof CanvasNotConnectedError) {
      return { ok: false, message: "Connect Canvas in setup before posting." };
    }
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  // Refresh the de-anonymized Drive record so the link carries the latest
  // evaluation. Best-effort: if it fails we still post (comment carries the
  // existing link, if any).
  let docUrl = d.drive_doc_url;
  try {
    const refreshed = await refreshDiscussionDocBody({
      id: d.id,
      teacher_id: d.teacher_id,
      audio_url: d.audio_url,
      transcript: d.transcript,
      summary: d.summary,
      evaluation: d.evaluation,
      roster_snapshot: d.roster_snapshot,
      recorded_at: d.recorded_at,
      canvas_assignment_id: d.canvas_assignment_id,
      canvas_course_id: d.canvas_course_id,
      canvas_section_id: d.canvas_section_id,
      drive_doc_id: d.drive_doc_id,
    });
    docUrl = refreshed.webViewLink;
    if (refreshed.id !== d.drive_doc_id) {
      await admin
        .from("discussions")
        .update({ drive_doc_id: refreshed.id, drive_doc_url: refreshed.webViewLink })
        .eq("id", discussionId);
    }
  } catch {
    // keep existing docUrl
  }

  const { data: parts, error: partsErr } = await admin
    .from("participations")
    .select(
      "id, grade_adjustment, student_comment, students!inner ( canvas_user_id, display_name )",
    )
    .eq("discussion_id", discussionId);
  if (partsErr) return { ok: false, message: partsErr.message };

  type Row = {
    id: string;
    grade_adjustment: number | null;
    student_comment: string | null;
    students: { canvas_user_id: string; display_name: string }
      | { canvas_user_id: string; display_name: string }[]
      | null;
  };

  let posted = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const raw of (parts ?? []) as unknown as Row[]) {
    const s = Array.isArray(raw.students) ? raw.students[0] : raw.students;
    if (!s?.canvas_user_id) {
      failed++;
      errors.push("a participant is missing a Canvas id");
      continue;
    }

    // State-fence the post so a retry after a partial failure doesn't
    // re-append the comment to already-posted students.
    const claimAt = new Date().toISOString();
    const { data: claimed, error: claimErr } = await admin
      .from("participations")
      .update({ canvas_grade_posted_at: claimAt })
      .eq("id", raw.id)
      .is("canvas_grade_posted_at", null)
      .select("id");
    if (claimErr) {
      failed++;
      errors.push(`${s.display_name}: ${claimErr.message}`);
      continue;
    }
    if (!claimed || claimed.length === 0) {
      // Already posted in an earlier run — skip (idempotent).
      posted++;
      continue;
    }

    const postedGrade = d.overall_grade + (raw.grade_adjustment ?? 0);
    const comment = composeComment(d.evaluation, raw.student_comment, docUrl);

    try {
      await postSubmissionGrade(config, {
        canvasCourseId: d.canvas_course_id,
        canvasAssignmentId: d.canvas_assignment_id,
        canvasUserId: s.canvas_user_id,
        postedGrade,
        comment,
      });
      await admin
        .from("participations")
        .update({ canvas_grade_post_status: "ok", canvas_grade_post_error: null })
        .eq("id", raw.id);
      posted++;
    } catch (err) {
      // Clear the claim so a retry isn't blocked for this student.
      await admin
        .from("participations")
        .update({
          canvas_grade_posted_at: null,
          canvas_grade_post_status: "failed",
          canvas_grade_post_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        })
        .eq("id", raw.id)
        .eq("canvas_grade_posted_at", claimAt);
      failed++;
      errors.push(
        `${s.display_name}: ${err instanceof CanvasError ? err.message : err instanceof Error ? err.message : "unknown"}`,
      );
    }
  }

  await admin
    .from("discussions")
    .update({
      canvas_grade_post_status: failed > 0 ? "failed" : "ok",
      canvas_grade_posted_at: new Date().toISOString(),
      canvas_grade_post_error: errors.length > 0 ? errors.slice(0, 5).join("; ").slice(0, 1000) : null,
    })
    .eq("id", discussionId);

  revalidatePath(`/dashboard/discussions/${discussionId}`);
  return { ok: true, posted, failed, errors };
}
