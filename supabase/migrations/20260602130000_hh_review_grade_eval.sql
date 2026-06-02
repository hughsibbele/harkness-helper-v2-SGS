-- M6.45 — HH Review & Post surface.
--
-- HH gains its own teacher-facing review/grade/evaluate/post flow (it no
-- longer depends on super-grader for grading). This migration adds the
-- storage for that flow and splits the seeded prompts so the evaluative
-- comment is generated AFTER the teacher sets a grade, aligned with it.
--
-- Privacy: `evaluation` (like `transcript` / `summary`) is stored
-- ANONYMIZED. De-anonymization happens only on the way out — review render,
-- Drive doc, Canvas comment (integration-contract §6). The new grade/comment
-- columns are teacher-authored, de-anonymized text that gets posted to Canvas.

-- 1) Group grade + evaluation on the discussion ---------------------------
alter table discussions
  add column overall_grade numeric,
  add column evaluation text,
  add column evaluation_status text
    check (evaluation_status in ('ok', 'failed')),
  add column evaluation_error text,
  add column evaluation_prompt_id uuid references prompts(id) on delete restrict,
  add column canvas_grade_post_status text
    check (canvas_grade_post_status in ('ok', 'failed', 'skipped')),
  add column canvas_grade_posted_at timestamptz,
  add column canvas_grade_post_error text;

comment on column discussions.overall_grade is
  'M6.45 — teacher-entered class grade (points), applied to every participant '
  'unless overridden per-student. Drives the grade-aligned evaluation.';
comment on column discussions.evaluation is
  'M6.45 — grade-aligned evaluative comment: the `evaluation` prompt run with '
  'the real grade, then scrub→reveal-normalized to canonical roster names and '
  'teacher-edited. This is the teacher-facing, DE-ANONYMIZED comment that posts '
  'to Canvas (the direct analog of super-grader''s gradings.comment). It is '
  'NEVER sent to Gemini and never enters the SG envelope (which ships the '
  'anonymized `summary`); the Gemini response is scrubbed in-flight before '
  'reveal, so only canonical roster names — never a raw model hallucination — '
  'can land here.';
comment on column discussions.evaluation_status is
  'M6.45 — outcome of the on-demand evaluation generation. ok | failed | NULL '
  '(not generated yet).';
comment on column discussions.evaluation_prompt_id is
  'M6.45 — which prompts row produced the evaluation (audit).';
comment on column discussions.canvas_grade_post_status is
  'M6.45 — aggregate outcome of the per-participant grade+comment fan-out. '
  'ok = all posted; failed = at least one failed; skipped = suppressed (in '
  'super-grader scope, or no participants). posted_at is the idempotency '
  'sentinel for the discussion-level post.';

-- 2) Per-student overrides (manual, optional) -----------------------------
alter table participations
  add column grade_adjustment numeric,
  add column student_comment text,
  add column canvas_grade_post_status text
    check (canvas_grade_post_status in ('ok', 'failed', 'skipped')),
  add column canvas_grade_posted_at timestamptz,
  add column canvas_grade_post_error text;

comment on column participations.grade_adjustment is
  'M6.45 — optional per-student delta applied to discussions.overall_grade '
  'for this participant. NULL = use the class grade as-is.';
comment on column participations.student_comment is
  'M6.45 — optional short per-student comment, appended to this student''s '
  'Canvas comment only. Teacher-authored, de-anonymized. Never written to the '
  'group Drive doc.';
comment on column participations.canvas_grade_post_status is
  'M6.45 — per-participant outcome of the grade+comment post. Enables a '
  'failed-only retry without parsing an aggregate.';

-- 3) Prompts: add the `evaluation` purpose --------------------------------
alter table prompts drop constraint prompts_purpose_check;
alter table prompts add constraint prompts_purpose_check
  check (purpose in (
    'transcription',
    'summary',
    'evaluation',
    'speaker_identification',
    'individual_feedback'
  ));

-- 3a) Seed the grade-aligned `evaluation` prompt (NEW — insert is safe on
--     installed DBs since no row exists yet). This is the Critique-Sandwich
--     half of v1's GROUP_FEEDBACK, now generated AFTER the teacher grades so
--     `{grade}` carries a real value (the old single-prompt flow filled it
--     with "not yet assigned"). Editable at /admin/prompts.
insert into prompts (label, scope, teacher_id, is_default, purpose, body)
values (
  'Group evaluation (grade-aligned)',
  'system',
  null,
  true,
  'evaluation',
  $prompt$You are a high school teacher writing the evaluative comment for a Harkness discussion, addressed to the whole class. You are given the grade you assigned, a neutral summary of the discussion, and the full transcript. Write in the teacher's voice ("you" plural, "I" for the teacher). The tone must be direct, informal, supportive, and clear. Follow this mandatory "Critique Sandwich" structure:

1. **The Grade**: State the grade clearly and colloquially in the first sentence. (e.g., "This was a strong discussion, earning a solid 8.5 out of 10.", "This was a decent but not great start... 7/10.")
2. **The Good**: Highlight 2-3 specific positive achievements. When crediting specific students, refer to them by their anonymized token (the transcript uses tokens like `Student_xxxxxx`, six lowercase hex characters). NEVER use a real name.
3. **The Gap**: Identify the primary weakness or area for growth.
4. **The Next Step**: Conclude with a single, clear, actionable goal for the next discussion.

**Tone alignment with grade:**
- High grade (9-10): Frame positives as "excellent" or "deep"; the gap is a "final step" to the next level.
- Medium grade (7-8.5): Balanced ("solid," "decent start") with a more significant gap to work on.
- Lower grade (below 7): Honest but encouraging; clear gap with concrete next steps.

**Important:**
- Your evaluation MUST be consistent with the grade given. The grade is the teacher's decision — justify it, don't second-guess it.
- If the teacher gave oral feedback during the discussion (often near the end — look for "my evaluation," "my feedback," or the teacher summarizing), align your evaluation with their points.
- **Anonymization is mandatory.** The transcript replaces every spoken student name with a `Student_xxxxxx` token. Reuse those tokens when crediting contributions ("Student_abc123 introduced the synthesizing question"). If a real name appears in the transcript anyway, do NOT propagate it — substitute "one student" / "another student" / "a third student".

Grade: {grade}

Summary:
{summary}

Transcript:
{transcript}

Write the evaluative comment now:$prompt$
);

-- 3b) Rewrite the `summary` prompt to a NEUTRAL summary only. The evaluative
--     paragraph (with its gradeless "{grade}" → "not yet assigned" first line)
--     moves to the `evaluation` prompt above, which runs after grading. Both
--     updates the seed and the sticky production row (seeds don't re-apply to
--     installed DBs). NOTE: this clobbers any /admin/prompts customization of
--     the summary body — re-tune there after applying if needed.
update prompts
set body = $prompt$You are a high school teacher analyzing a Harkness discussion. Produce a NEUTRAL, objective, third-person summary of the discussion — its main topics, the arc of the conversation, and how ideas built on each other. Identify 2-3 "defining moments" — key turning points, breakthrough ideas, or significant challenges that shaped the conversation. Keep it to a few tight paragraphs; match the depth of the discussion without padding.

Do NOT assign a grade, render an evaluative judgment, or prescribe next steps — the graded evaluation is written separately, after the teacher sets a grade.

**Anonymization is mandatory.** The transcript replaces every spoken student name with a `Student_xxxxxx` token (six lowercase hex characters). When you refer to a contribution, reuse those tokens ("Student_abc123 raised the counterexample") — NEVER use a real name. If a real name appears in the transcript anyway (a Pass-1 slip), do NOT propagate it; substitute "one student" / "another student".

Transcript:
{transcript}

Write the neutral summary now:$prompt$,
    label = 'Discussion summary (neutral)',
    updated_at = now()
where scope = 'system' and purpose = 'summary' and is_default = true;
