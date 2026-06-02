"use server";

// M6.45 — generate the grade-aligned evaluative comment for a discussion,
// ON DEMAND from the review surface, AFTER the teacher has set a grade. This
// is the piece v1 had and HH v2 lacked: the transcription worker fills the
// (old, combined) summary prompt with `{grade: "not yet assigned"}`; here we
// run the dedicated `evaluation` prompt with the real grade so the comment
// states and supports it.
//
// Privacy: the transcript + summary fed to Gemini are already anonymized
// (`Student_xxxxxx`). We scrub the response again (defense-in-depth) and then
// de-anonymize it to canonical roster names before storing — so
// `discussions.evaluation` holds the teacher-facing comment text (the analog
// of super-grader's gradings.comment), and a raw model name-hallucination can
// never survive (it's normalized through token space first).

import { GoogleGenAI } from "@google/genai";
import { revalidatePath } from "next/cache";
import {
  buildDeanonMap,
  compileRoster,
  deAnonymize,
  RosterMissingError,
  scrubFreeText,
} from "@harkness-helper/anonymizer";
import { createAdminDbClient } from "@harkness-helper/db/admin";
import { getActiveEvaluationPrompt } from "@harkness-helper/prompts";
import { getCurrentTeacher } from "@/lib/auth/teacher";
import { normalizeRosterSnapshot } from "@/lib/discussions/roster";
import type { GenerateEvaluationResult } from "./generate-evaluation.types";

const GEMINI_MODEL = "gemini-2.5-flash";

// Match v1's getPrompt() / the worker's fillTemplate: replace every `{key}`
// with the value (empty string when null/undefined).
function fillTemplate(
  body: string,
  vars: Record<string, string | null | undefined>,
): string {
  let out = body;
  for (const [key, value] of Object.entries(vars)) {
    out = out.replace(new RegExp(`\\{${key}\\}`, "g"), value ?? "");
  }
  return out;
}

function formatGrade(grade: number, pointsPossible: number | null): string {
  if (pointsPossible != null && pointsPossible > 0) {
    return `${grade} out of ${pointsPossible}`;
  }
  return String(grade);
}

export async function generateEvaluation(
  discussionId: string,
): Promise<GenerateEvaluationResult> {
  const teacher = await getCurrentTeacher();
  const admin = createAdminDbClient();

  const { data: d, error } = await admin
    .from("discussions")
    .select(
      "id, teacher_id, transcript, summary, overall_grade, roster_snapshot, canvas_assignment_id",
    )
    .eq("id", discussionId)
    .maybeSingle();
  if (error) return { ok: false, message: error.message };
  if (!d) return { ok: false, message: "Discussion not found." };
  if (d.teacher_id !== teacher.id) return { ok: false, message: "Not authorized." };
  if (d.overall_grade == null) {
    return {
      ok: false,
      message:
        "Set a grade first — the evaluation is written to support the grade you give.",
    };
  }
  if (!d.transcript || !d.transcript.trim()) {
    return { ok: false, message: "No transcript to evaluate yet." };
  }

  const roster = normalizeRosterSnapshot(d.roster_snapshot);

  // points_possible drives the "X out of Y" phrasing in the comment.
  const { data: asn } = await admin
    .from("canvas_assignment_cache")
    .select("points_possible")
    .eq("teacher_id", teacher.id)
    .eq("canvas_assignment_id", d.canvas_assignment_id)
    .maybeSingle();
  const gradeStr = formatGrade(d.overall_grade, asn?.points_possible ?? null);

  // Same daily-cap RPC the transcription worker uses — eval generation is
  // another Gemini call and should count against the teacher's cap.
  const cap = Number.parseInt(process.env.GEMINI_DEFAULT_DAILY_CAP ?? "15", 10);
  const { data: rl, error: rlErr } = await admin.rpc(
    "check_and_increment_gemini_call",
    { p_teacher_id: teacher.id, p_default_cap: cap },
  );
  if (rlErr) return { ok: false, message: `rate-limit: ${rlErr.message}` };
  const rlRow = Array.isArray(rl) ? rl[0] : rl;
  if (!rlRow?.allowed) {
    return {
      ok: false,
      message: `Daily Gemini cap reached: ${rlRow?.calls_today ?? "?"}/${rlRow?.daily_cap ?? "?"}.`,
    };
  }

  let promptRow;
  try {
    promptRow = await getActiveEvaluationPrompt();
  } catch (err) {
    return {
      ok: false,
      message:
        err instanceof Error ? err.message : "Evaluation prompt missing from registry.",
    };
  }

  const filled = fillTemplate(promptRow.body, {
    grade: gradeStr,
    summary: d.summary ?? "",
    transcript: d.transcript,
  });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, message: "GEMINI_API_KEY is not set." };

  let raw = "";
  try {
    const ai = new GoogleGenAI({ apiKey });
    const result = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: filled }] }],
    });
    raw = result.text ?? "";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await admin
      .from("discussions")
      .update({ evaluation_status: "failed", evaluation_error: message.slice(0, 1000) })
      .eq("id", discussionId)
      .eq("teacher_id", teacher.id);
    return { ok: false, message };
  }

  if (!raw.trim()) {
    await admin
      .from("discussions")
      .update({
        evaluation_status: "failed",
        evaluation_error: "Gemini returned an empty evaluation.",
      })
      .eq("id", discussionId)
      .eq("teacher_id", teacher.id);
    return { ok: false, message: "Gemini returned an empty evaluation." };
  }

  // Defense-in-depth scrub, then reveal to canonical roster names. When the
  // roster is empty (legacy/edge), the input was already anonymized, so the
  // raw token-only text is safe to keep as-is.
  let normalized = raw;
  try {
    normalized = scrubFreeText(raw, compileRoster(roster));
  } catch (err) {
    if (!(err instanceof RosterMissingError)) throw err;
  }
  const revealed = deAnonymize(normalized, buildDeanonMap(roster));

  const { error: upErr } = await admin
    .from("discussions")
    .update({
      evaluation: revealed,
      evaluation_status: "ok",
      evaluation_error: null,
      evaluation_prompt_id: promptRow.id,
    })
    .eq("id", discussionId)
    .eq("teacher_id", teacher.id);
  if (upErr) return { ok: false, message: upErr.message };

  revalidatePath(`/dashboard/discussions/${discussionId}`);
  return { ok: true, evaluation: revealed };
}
