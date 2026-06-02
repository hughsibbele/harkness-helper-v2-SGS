"use client";

import Link from "next/link";
import { useRef, useState, useTransition } from "react";
import { AutoSaveProvider } from "@/components/auto-save/context";
import { useAutoSaveDispatch } from "@/components/auto-save/context";
import { useAutoSaveForm } from "@/components/auto-save/useAutoSaveForm";
import { generateEvaluation } from "@/lib/actions/generate-evaluation";
import { postDiscussionGrades } from "@/lib/actions/post-discussion-grades";
import { saveGroupReview, saveStudentReview } from "@/lib/actions/save-review";

export type StudentRow = {
  participation_id: string;
  canvas_user_id: string;
  display_name: string;
  grade_adjustment: number | null;
  student_comment: string;
};

type Props = {
  discussionId: string;
  transcript: string;
  summary: string;
  evaluation: string;
  overallGrade: number | null;
  pointsPossible: number | null;
  students: StudentRow[];
  audioUrl: string | null;
  driveDocUrl: string | null;
  inSuperGraderScope: boolean;
  hasTranscript: boolean;
};

function parseNumeric(raw: string): number | null | "invalid" {
  const t = raw.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : "invalid";
}

function pct(grade: number, possible: number | null): string {
  if (possible == null || possible <= 0) return "";
  return ` · ${Math.round((grade / possible) * 1000) / 10}%`;
}

export function ReviewSurface(props: Props) {
  return (
    <AutoSaveProvider>
      <div className="space-y-6">
        <AudioBlock url={props.audioUrl} />
        {props.inSuperGraderScope ? (
          <ScopeNotice />
        ) : (
          <GroupGradeBlock {...props} />
        )}
        <ReadOnlyText label="Summary" text={props.summary} mono={false} />
        <ReadOnlyText label="Transcript" text={props.transcript} mono />
        {!props.inSuperGraderScope && props.students.length > 0 && (
          <PerStudentBlock
            students={props.students}
            pointsPossible={props.pointsPossible}
          />
        )}
      </div>
    </AutoSaveProvider>
  );
}

function ScopeNotice() {
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-ink">
      <span className="font-medium">Graded in Super Grader ↗</span> — this
      assignment is tracked in Super Grader, which owns grading and the Canvas
      post. The transcript and summary below are read-only here.
    </div>
  );
}

function AudioBlock({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <div>
      <div className="ehs-eyebrow mb-1.5 text-cool-gray">Recording</div>
      <audio controls src={url} className="w-full" />
    </div>
  );
}

function ReadOnlyText({
  label,
  text,
  mono,
}: {
  label: string;
  text: string;
  mono: boolean;
}) {
  if (!text.trim()) return null;
  return (
    <div>
      <div className="ehs-eyebrow mb-1.5 text-cool-gray">{label}</div>
      <div
        className={`max-h-96 overflow-y-auto whitespace-pre-wrap rounded-sm border border-stone-200 bg-stone-50 px-3 py-2 text-sm leading-relaxed text-ink ${
          mono ? "font-mono text-xs" : ""
        }`}
      >
        {text}
      </div>
    </div>
  );
}

function GroupGradeBlock(props: Props) {
  const dispatch = useAutoSaveDispatch(`group:${props.discussionId}`);
  const [, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const gradeRef = useRef<HTMLInputElement>(null);
  const evalRef = useRef<HTMLTextAreaElement>(null);

  const [gradePreview, setGradePreview] = useState<number | null>(
    props.overallGrade,
  );
  const [gradeError, setGradeError] = useState<string | null>(null);
  const [genStatus, setGenStatus] = useState<string | null>(null);
  const [generating, startGenerate] = useTransition();
  const [posting, startPost] = useTransition();
  const [postResult, setPostResult] = useState<string | null>(null);

  function save(): Promise<void> {
    const gradeRaw = gradeRef.current?.value ?? "";
    const evalVal = evalRef.current?.value ?? "";
    const gradeChanged = gradeRaw !== (gradeRef.current?.defaultValue ?? "");
    const evalChanged = evalVal !== (evalRef.current?.defaultValue ?? "");
    if (!gradeChanged && !evalChanged) return Promise.resolve();

    const patch: { overall_grade?: number | null; evaluation?: string } = {};
    if (gradeChanged) {
      const parsed = parseNumeric(gradeRaw);
      if (parsed === "invalid") {
        setGradeError("Grade must be a number.");
        return Promise.resolve();
      }
      setGradeError(null);
      patch.overall_grade = parsed;
    }
    if (evalChanged) patch.evaluation = evalVal;

    dispatch({ kind: "saving" });
    return new Promise<void>((resolve) => {
      startTransition(async () => {
        const r = await saveGroupReview(props.discussionId, patch);
        if (r.ok) {
          if (gradeRef.current) gradeRef.current.defaultValue = gradeRaw;
          if (evalRef.current) evalRef.current.defaultValue = evalVal;
          dispatch({ kind: "saved", at: Date.now() });
        } else {
          dispatch({ kind: "error", msg: r.message });
        }
        resolve();
      });
    });
  }

  useAutoSaveForm({ formRef, save, freshnessKey: props.discussionId });

  function onGenerate() {
    setGenStatus(null);
    const parsed = parseNumeric(gradeRef.current?.value ?? "");
    if (parsed === "invalid") {
      setGradeError("Grade must be a number.");
      return;
    }
    if (parsed == null) {
      setGenStatus("Enter a grade first — the evaluation supports the grade.");
      return;
    }
    startGenerate(async () => {
      // Flush the grade (and any eval edits) so generateEvaluation reads the
      // current grade from the DB.
      const saveRes = await saveGroupReview(props.discussionId, {
        overall_grade: parsed,
        evaluation: evalRef.current?.value ?? "",
      });
      if (gradeRef.current) gradeRef.current.defaultValue = String(parsed);
      if (!saveRes.ok) {
        setGenStatus(`Couldn't save the grade: ${saveRes.message}`);
        return;
      }
      const r = await generateEvaluation(props.discussionId);
      if (r.ok) {
        if (evalRef.current) {
          evalRef.current.value = r.evaluation;
          evalRef.current.defaultValue = r.evaluation;
        }
        setGenStatus(null);
      } else {
        setGenStatus(r.message);
      }
    });
  }

  function onPost() {
    if (
      !window.confirm(
        "Post this grade + evaluation to Canvas for every participant? This publishes a comment to each student.",
      )
    ) {
      return;
    }
    setPostResult(null);
    startPost(async () => {
      // Flush edits first so the post reads the latest grade + evaluation.
      await save();
      const r = await postDiscussionGrades(props.discussionId);
      if (r.ok) {
        setPostResult(
          `Posted to ${r.posted} student${r.posted === 1 ? "" : "s"}.` +
            (r.failed > 0 ? ` ${r.failed} failed — ${r.errors.join("; ")}` : ""),
        );
      } else {
        setPostResult(r.message);
      }
    });
  }

  return (
    <div className="space-y-4 rounded-md border border-stone-200 bg-white p-5 shadow-sm">
      <form
        ref={formRef}
        onSubmit={(e) => e.preventDefault()}
        className="space-y-4"
      >
        <div>
          <label className="ehs-eyebrow mb-1.5 block text-cool-gray">
            Class grade
          </label>
          <div className="flex items-baseline gap-2">
            <input
              ref={gradeRef}
              type="text"
              inputMode="decimal"
              name="overall_grade"
              defaultValue={props.overallGrade ?? ""}
              placeholder="e.g. 8.5"
              onInput={(e) => {
                const parsed = parseNumeric(e.currentTarget.value);
                setGradePreview(parsed === "invalid" ? null : parsed);
                setGradeError(parsed === "invalid" ? "Grade must be a number." : null);
              }}
              className="w-28 rounded-sm border border-stone-300 bg-white px-3 py-1.5 text-sm focus:border-dark-blue focus:outline-none"
            />
            <span className="text-sm text-cool-gray">
              {props.pointsPossible != null
                ? `out of ${props.pointsPossible}`
                : ""}
              {gradePreview != null ? pct(gradePreview, props.pointsPossible) : ""}
            </span>
          </div>
          {gradeError && (
            <p className="mt-1 text-xs text-red-600">{gradeError}</p>
          )}
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label className="ehs-eyebrow block text-cool-gray">
              Evaluation (posted to Canvas)
            </label>
            <button
              type="button"
              onClick={onGenerate}
              disabled={generating || !props.hasTranscript}
              className="rounded-sm border border-dark-blue px-3 py-1 text-xs font-medium text-dark-blue hover:bg-dark-blue hover:text-white disabled:opacity-40"
            >
              {generating ? "Generating…" : "Generate evaluation"}
            </button>
          </div>
          <textarea
            ref={evalRef}
            name="evaluation"
            defaultValue={props.evaluation}
            rows={12}
            placeholder="Set a grade, then Generate — or write the evaluation yourself. It auto-saves."
            className="w-full resize-y rounded-sm border border-stone-300 bg-white px-3 py-2 text-sm leading-relaxed focus:border-dark-blue focus:outline-none"
          />
          {genStatus && <p className="mt-1 text-xs text-red-600">{genStatus}</p>}
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-3 border-t border-stone-200 pt-4">
        <button
          type="button"
          onClick={onPost}
          disabled={posting}
          className="rounded-sm bg-dark-blue px-4 py-1.5 text-sm font-medium text-white hover:bg-dark-blue/90 disabled:opacity-40"
        >
          {posting ? "Posting…" : "Post to Canvas"}
        </button>
        {props.driveDocUrl && (
          <Link
            href={props.driveDocUrl}
            target="_blank"
            className="text-xs text-cool-gray underline hover:text-ink"
          >
            Open Drive doc ↗
          </Link>
        )}
        {postResult && <span className="text-xs text-ink">{postResult}</span>}
      </div>
      <p className="text-[11px] italic text-cool-gray">
        The class grade + evaluation go to every participant. Per-student
        adjustments and comments below are optional.
      </p>
    </div>
  );
}

function PerStudentBlock({
  students,
  pointsPossible,
}: {
  students: StudentRow[];
  pointsPossible: number | null;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div className="rounded-md border border-stone-200 bg-white p-5 shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between text-left"
      >
        <span className="ehs-eyebrow text-cool-gray">
          Per-student adjustments &amp; comments ({students.length}) — optional
        </span>
        <span className="text-xs text-cool-gray">{open ? "Hide" : "Show"}</span>
      </button>
      <p className="mt-1 text-xs text-cool-gray">
        Adjustments are in <span className="font-medium">points</span> (added to
        the class grade
        {pointsPossible != null ? ` out of ${pointsPossible}` : ""}), not a
        percentage. Leave blank to use the class grade.
      </p>
      {open && (
        <div className="mt-4 space-y-3">
          {students.map((s) => (
            <StudentReviewRow
              key={s.participation_id}
              student={s}
              pointsPossible={pointsPossible}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function StudentReviewRow({
  student,
  pointsPossible,
}: {
  student: StudentRow;
  pointsPossible: number | null;
}) {
  const dispatch = useAutoSaveDispatch(`student:${student.participation_id}`);
  const [, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const adjRef = useRef<HTMLInputElement>(null);
  const commentRef = useRef<HTMLInputElement>(null);

  function save(): Promise<void> {
    const adjRaw = adjRef.current?.value ?? "";
    const comment = commentRef.current?.value ?? "";
    const adjChanged = adjRaw !== (adjRef.current?.defaultValue ?? "");
    const commentChanged = comment !== (commentRef.current?.defaultValue ?? "");
    if (!adjChanged && !commentChanged) return Promise.resolve();

    const patch: { grade_adjustment?: number | null; student_comment?: string } =
      {};
    if (adjChanged) {
      const parsed = parseNumeric(adjRaw);
      if (parsed === "invalid") return Promise.resolve();
      patch.grade_adjustment = parsed;
    }
    if (commentChanged) patch.student_comment = comment;

    dispatch({ kind: "saving" });
    return new Promise<void>((resolve) => {
      startTransition(async () => {
        const r = await saveStudentReview(student.participation_id, patch);
        if (r.ok) {
          if (adjRef.current) adjRef.current.defaultValue = adjRaw;
          if (commentRef.current) commentRef.current.defaultValue = comment;
          dispatch({ kind: "saved", at: Date.now() });
        } else {
          dispatch({ kind: "error", msg: r.message });
        }
        resolve();
      });
    });
  }

  useAutoSaveForm({ formRef, save, freshnessKey: student.participation_id });

  return (
    <form
      ref={formRef}
      onSubmit={(e) => e.preventDefault()}
      className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 sm:grid-cols-[180px_120px_1fr]"
    >
      <span className="text-sm text-ink">{student.display_name}</span>
      <div className="flex items-center gap-1.5">
        <input
          ref={adjRef}
          type="text"
          inputMode="decimal"
          name="grade_adjustment"
          defaultValue={student.grade_adjustment ?? ""}
          placeholder="+0"
          aria-label={`Point adjustment for ${student.display_name}`}
          title={
            pointsPossible != null
              ? `Points added to the class grade (out of ${pointsPossible})`
              : "Points added to the class grade"
          }
          className="w-16 rounded-sm border border-stone-300 bg-white px-2 py-1 text-sm focus:border-dark-blue focus:outline-none"
        />
        <span className="text-xs text-cool-gray">pts</span>
      </div>
      <input
        ref={commentRef}
        type="text"
        name="student_comment"
        defaultValue={student.student_comment}
        placeholder="Optional comment for this student only"
        className="col-span-2 w-full rounded-sm border border-stone-300 bg-white px-2 py-1 text-sm focus:border-dark-blue focus:outline-none sm:col-span-1"
      />
    </form>
  );
}
