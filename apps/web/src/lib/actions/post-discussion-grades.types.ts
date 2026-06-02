export type PostDiscussionGradesResult =
  | { ok: true; posted: number; failed: number; errors: string[] }
  | { ok: false; message: string };
