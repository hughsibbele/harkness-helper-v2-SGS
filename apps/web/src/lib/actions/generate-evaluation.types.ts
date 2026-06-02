export type GenerateEvaluationResult =
  | { ok: true; evaluation: string }
  | { ok: false; message: string };
