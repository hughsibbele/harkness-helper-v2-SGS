// Google Docs helpers — create a native Doc with given title and body text.

import { google, type Auth, type docs_v1 } from "googleapis";
import type { DriveFileRef } from "./drive";

/**
 * Create a native Google Doc with the given title and body text, optionally
 * inside a parent folder. Two-step: Drive creates the empty doc → Docs API
 * inserts the body via batchUpdate.
 */
export async function createDoc(
  auth: Auth.OAuth2Client,
  title: string,
  body: string,
  parentFolderId: string | null,
): Promise<DriveFileRef> {
  const drive = google.drive({ version: "v3", auth });
  const docs = google.docs({ version: "v1", auth });

  const created = await drive.files.create({
    requestBody: {
      name: title,
      mimeType: "application/vnd.google-apps.document",
      parents: parentFolderId ? [parentFolderId] : undefined,
    },
    fields: "id, webViewLink",
  });
  if (!created.data.id || !created.data.webViewLink) {
    throw new Error("Drive doc create returned incomplete data.");
  }
  const docId = created.data.id;

  if (body.trim().length > 0) {
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [
          {
            insertText: {
              location: { index: 1 },
              text: body,
            },
          },
        ],
      },
    });
  }

  return { id: docId, webViewLink: created.data.webViewLink };
}

/**
 * Replace the entire body of an existing Doc with new text. Used at post
 * time (M6.45) to refresh the discussion record with the de-anonymized
 * summary + evaluation + transcript without orphaning a fresh doc on every
 * re-post. Deletes the current content (all but the final, undeletable
 * newline) then inserts the new body.
 */
export async function replaceDocBody(
  auth: Auth.OAuth2Client,
  documentId: string,
  body: string,
): Promise<void> {
  const docs = google.docs({ version: "v1", auth });
  const doc = await docs.documents.get({
    documentId,
    fields: "body(content(endIndex))",
  });
  const content = doc.data.body?.content ?? [];
  const lastEnd = content.length
    ? (content[content.length - 1]?.endIndex ?? 1)
    : 1;

  const requests: docs_v1.Schema$Request[] = [];
  // The final newline at lastEnd-1 cannot be deleted; clear everything before it.
  if (lastEnd > 2) {
    requests.push({
      deleteContentRange: { range: { startIndex: 1, endIndex: lastEnd - 1 } },
    });
  }
  if (body.trim().length > 0) {
    requests.push({ insertText: { location: { index: 1 }, text: body } });
  }
  if (requests.length > 0) {
    await docs.documents.batchUpdate({ documentId, requestBody: { requests } });
  }
}
