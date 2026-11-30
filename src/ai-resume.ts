import type { BackendClient } from "./backend.js";
import { applyEdits, editableBlocks, type TextEdit } from "./document-edits.js";

/*
 * The assistant's own resume. Tailoring never changes the user's resumes: it rebuilds this one from the resume the
 * user chose (the source) plus the job's edits, so each application starts from the user's resume, not from the
 * previous job's tailoring. The backend keeps one per user, flagged `aiCopy`, created the first time and reused after
 * (PUT /resumes/ai-copy), so renaming it or naming another resume "Resume" changes nothing.
 */

/** The title the assistant gives its copy (it's found by the aiCopy flag, not by this). */
export const AI_RESUME_TITLE = "Resume";

export type Resume = { id: string; title: string; templateId: string; pageSize: string; data: unknown; document: Record<string, unknown> | null; aiCopy?: boolean };
type ResumeSummary = { id: string; title: string; aiCopy?: boolean };
export type Change = { path: string; before: string; after: string };

/** The assistant's resume, or null before the first tailoring. */
export async function findAiResume(backend: BackendClient): Promise<ResumeSummary | null> {
  const resumes = await backend.request<ResumeSummary[]>("/resumes");
  return resumes.find((resume) => resume.aiCopy === true) ?? null;
}

/** Refuses the assistant's own resume as a source: tailoring always starts from one the user wrote. */
export async function sourceResume(backend: BackendClient, resumeId: string): Promise<Resume> {
  const resume = await backend.request<Resume>(`/resumes/${resumeId}`);
  if (resume.aiCopy) {
    throw new Error(`"${resume.title}" is the assistant's tailored copy. Tailor from one of the user's own resumes (list_my_resumes).`);
  }
  return resume;
}

/**
 * The resume as the document it prints as. A form resume has none saved, so the backend builds it from the form in
 * the resume's template: tailoring then edits text blocks of every resume, and anything not edited stays as it is.
 */
export async function resumeDocument(backend: BackendClient, resume: Resume): Promise<Record<string, unknown>> {
  if (resume.document) return resume.document;
  return backend.request<Record<string, unknown>>("/resumes/document", {
    method: "POST", body: JSON.stringify({ templateId: resume.templateId, pageSize: resume.pageSize, data: resume.data }),
  });
}

/**
 * Writes the source resume plus the job's text `edits` into the assistant's resume (creating it the first time) and
 * returns it with the changes made. Edits only replace text, so every section, entry and bullet is kept.
 */
export async function saveTailoredResume(backend: BackendClient, sourceId: string, edits: TextEdit[] | null | undefined)
  : Promise<{ resume: Resume; created: boolean; changes: Change[] }> {
  const source = await sourceResume(backend, sourceId);
  if (!edits?.length) throw new Error("Pass `edits`: [{ path, text }] with paths from tailor_resume_for_job.");
  const original = await resumeDocument(backend, source);
  const document = applyEdits(original, edits);
  requireBodyTailoring(original, document);
  // The form copy rides along unchanged: a resume with a document prints its document
  const content = { data: source.data, document };
  const before = new Map(editableBlocks(original).map((block) => [block.path, block.content]));
  const changes = editableBlocks(document)
    .filter((block) => before.get(block.path) !== block.content)
    .map((block) => ({ path: block.path, before: before.get(block.path) ?? "", after: block.content }));

  const existing = await findAiResume(backend);
  // Keeps a name the user gave it
  const body = JSON.stringify({ title: existing?.title ?? AI_RESUME_TITLE, templateId: source.templateId, pageSize: source.pageSize, ...content });
  const resume = await backend.request<Resume>("/resumes/ai-copy", { method: "PUT", body });
  return { resume, created: !existing, changes };
}

/** At least this many blocks below the header must change (or all of them, when the resume has fewer). */
const MIN_BODY_EDITS = 3;

/**
 * Refuses a tailoring that only touches the header: assistants tend to reword the headline and stop. The error names
 * the summary, bullet and skill blocks still unchanged so the assistant can send them in its next call.
 */
function requireBodyTailoring(original: unknown, tailored: unknown) {
  const body = editableBlocks(original).filter((block) => block.section !== "header");
  if (body.length === 0) return;
  const after = new Map(editableBlocks(tailored).map((block) => [block.path, block.content]));
  const changed = body.filter((block) => after.get(block.path) !== block.content);
  const needed = Math.min(MIN_BODY_EDITS, body.length);
  if (changed.length >= needed) return;
  const untouched = body.filter((block) => after.get(block.path) === block.content).slice(0, 20);
  throw new Error([
    `Only ${changed.length} of ${body.length} blocks below the header were tailored; change at least ${needed}.`,
    "Tailor the whole resume for this job: reword the summary, the bullets of each relevant entry and the skill lines,",
    "using only facts already in the resume. Call save_tailored_resume again with all your edits (the header ones too).",
    "Blocks not yet tailored:",
    ...untouched.map((block) => `- ${block.path} (${block.section}): ${block.content.replace(/<[^>]*>/g, "").slice(0, 80)}`),
  ].join("\n"));
}
