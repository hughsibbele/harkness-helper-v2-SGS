import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { buildDeanonMap, deAnonymize } from "@harkness-helper/anonymizer";
import { createAdminDbClient } from "@harkness-helper/db/admin";
import { getCurrentTeacher } from "@/lib/auth/teacher";
import { normalizeRosterSnapshot } from "@/lib/discussions/roster";
import { isAssignmentInSuperGraderScope } from "@/lib/super-grader/scope";
import { ReviewSurface, type StudentRow } from "./ReviewSurface";

const SIGNED_URL_TTL_SECONDS = 60 * 60;

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export default async function DiscussionReviewPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const teacher = await getCurrentTeacher();
  const admin = createAdminDbClient();

  const { data: d, error } = await admin
    .from("discussions")
    .select(
      "id, teacher_id, canvas_assignment_id, canvas_course_id, canvas_section_id, recorded_at, audio_url, transcript, summary, evaluation, evaluation_status, overall_grade, roster_snapshot, state, drive_doc_url",
    )
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!d) notFound();
  if (d.teacher_id !== teacher.id) redirect("/dashboard");

  const roster = normalizeRosterSnapshot(d.roster_snapshot);
  const deanon = buildDeanonMap(roster);

  const [{ data: asn }, { data: course }, { data: rosterRow }, partsRes, scope, signed] =
    await Promise.all([
      admin
        .from("canvas_assignment_cache")
        .select("name, points_possible")
        .eq("teacher_id", teacher.id)
        .eq("canvas_assignment_id", d.canvas_assignment_id)
        .maybeSingle(),
      admin
        .from("canvas_course_cache")
        .select("name, course_code, short_name")
        .eq("teacher_id", teacher.id)
        .eq("canvas_course_id", d.canvas_course_id)
        .maybeSingle(),
      admin
        .from("course_rosters")
        .select("sections")
        .eq("teacher_id", teacher.id)
        .eq("canvas_course_id", d.canvas_course_id)
        .maybeSingle(),
      admin
        .from("participations")
        .select(
          "id, grade_adjustment, student_comment, students!inner ( canvas_user_id, display_name )",
        )
        .eq("discussion_id", id),
      isAssignmentInSuperGraderScope(d.canvas_assignment_id),
      admin.storage
        .from("discussion-audio")
        .createSignedUrl(d.audio_url, SIGNED_URL_TTL_SECONDS),
    ]);

  const sections: Array<{ id: string; name: string }> = Array.isArray(
    rosterRow?.sections,
  )
    ? (rosterRow.sections as Array<{ id: string; name: string }>)
    : [];
  const sectionName = d.canvas_section_id
    ? (sections.find((s) => s.id === d.canvas_section_id)?.name ?? null)
    : null;

  const students: StudentRow[] = (partsRes.data ?? [])
    .map((p) => {
      const s = Array.isArray(p.students) ? p.students[0] : p.students;
      if (!s) return null;
      return {
        participation_id: p.id,
        canvas_user_id: s.canvas_user_id,
        display_name: s.display_name,
        grade_adjustment: p.grade_adjustment,
        student_comment: p.student_comment ?? "",
      };
    })
    .filter((s): s is StudentRow => s !== null)
    .sort((a, b) => a.display_name.localeCompare(b.display_name));

  const courseLabel = course?.short_name ?? course?.course_code ?? course?.name ?? d.canvas_course_id;
  const headerParts = [asn?.name ?? d.canvas_assignment_id];
  if (sectionName) headerParts.push(sectionName);
  headerParts.push(formatDate(d.recorded_at));

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <Link
          href="/dashboard"
          className="text-xs text-cool-gray hover:text-ink"
        >
          ← All discussions
        </Link>
        <h1 className="mt-2 text-xl font-medium text-ink">
          {headerParts.join(" · ")}
        </h1>
        <p className="text-xs text-cool-gray">{courseLabel}</p>
      </div>

      <ReviewSurface
        discussionId={d.id}
        transcript={deAnonymize(d.transcript ?? "", deanon)}
        summary={deAnonymize(d.summary ?? "", deanon)}
        evaluation={deAnonymize(d.evaluation ?? "", deanon)}
        overallGrade={d.overall_grade}
        pointsPossible={asn?.points_possible ?? null}
        students={students}
        audioUrl={signed.data?.signedUrl ?? null}
        driveDocUrl={d.drive_doc_url}
        inSuperGraderScope={scope.in_scope}
        hasTranscript={!!d.transcript && d.transcript.trim().length > 0}
      />
    </div>
  );
}
