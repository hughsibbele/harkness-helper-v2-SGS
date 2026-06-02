// Prompt registry helpers. Purposes used by code today:
//   - 'transcription' — verbatim transcript from audio (Phase C pass 1)
//   - 'summary'       — neutral narrative summary from a transcript (Phase C pass 2)
//   - 'evaluation'    — grade-aligned evaluative comment, generated on the
//                       M6.45 review surface AFTER the teacher sets a grade
//
// "Active" = scope='system' AND purpose=... AND is_default=true. The partial
// unique index in 20260513120001_admins_and_prompts.sql guarantees at most
// one such row per (scope, purpose).

import { createAdminDbClient } from "@harkness-helper/db/admin";
import type { Tables } from "@harkness-helper/db";

export type Prompt = Tables<"prompts">;
export type TranscriptionPrompt = Prompt;
export type SummaryPrompt = Prompt;
export type EvaluationPrompt = Prompt;

async function getActiveSystemPrompt(
  purpose: "transcription" | "summary" | "evaluation",
): Promise<Prompt> {
  const admin = createAdminDbClient();
  const { data, error } = await admin
    .from("prompts")
    .select("*")
    .eq("scope", "system")
    .eq("purpose", purpose)
    .eq("is_default", true)
    .single();
  if (error || !data) {
    throw new Error(
      `prompts: no active ${purpose} prompt found (${error?.message ?? "no row"}).`,
    );
  }
  return data;
}

export function getActiveTranscriptionPrompt(): Promise<TranscriptionPrompt> {
  return getActiveSystemPrompt("transcription");
}

export function getActiveSummaryPrompt(): Promise<SummaryPrompt> {
  return getActiveSystemPrompt("summary");
}

export function getActiveEvaluationPrompt(): Promise<EvaluationPrompt> {
  return getActiveSystemPrompt("evaluation");
}
