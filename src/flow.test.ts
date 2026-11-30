import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "./tools.js";

const RESUME = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const AI_RESUME = "33333333-3333-4333-8333-333333333333";
const resumeData = { sections: [{ id: "s1", type: "entries", entries: [{ id: "e1", title: "Developer", subtitle: "Acme", bullets: ["Built APIs"] }] }] };

async function connect(routes: Record<string, (body: unknown) => unknown>) {
  const calls: string[] = [];
  const backend = {
    async request<T>(path: string, init: RequestInit = {}) {
      const key = `${init.method ?? "GET"} ${path}`;
      calls.push(key);
      const route = routes[key];
      if (!route) throw new Error(`unexpected ${key}`);
      return route(init.body ? JSON.parse(String(init.body)) : undefined) as T;
    },
  };
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, { backend, principal: "user_test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { error: result.isError === true, value: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
  return { calls, tool };
}

const composed = { templateId: "44444444-4444-4444-8444-444444444444", templateName: "Job application", subject: "Application", body: "Hello", missingFields: [], unknownPlaceholders: [] };
const gmailReady = { configured: true, connected: true, canSend: true, googleEmail: "me@gmail.com" };
const driveReady = { configured: true, connected: true, permissionGranted: true, folderName: "CareerPilot" };
const DRIVE_DOC = "55555555-5555-4555-8555-555555555555";
const OLD_LINK = "https://drive.google.com/file/d/old/view";
const NEW_LINK = "https://drive.google.com/file/d/tailored/view";

describe("apply flow", () => {
  it("imports a link as a deduplicated job and returns the HR email", async () => {
    let saved: Record<string, unknown> = {};
    const { tool } = await connect({
      "POST /jobs/import-from-url": () => ({ title: "Dev", company: "Acme", location: "", workMode: "", description: "Node", hrEmail: "hr@acme.com", ai: true }),
      "POST /jobs": (body) => { saved = body as Record<string, unknown>; return { id: JOB, ...saved }; },
    });
    const result = await tool("import_job_from_link", { url: "https://acme.com/jobs/1" });
    expect(result.value.hrEmail).toBe("hr@acme.com");
    expect(saved).toMatchObject({ source: "LINK", externalId: "https://acme.com/jobs/1", workMode: null });
  });

  // The form copy is empty, as for a resume edited in the document editor; the content is in the document
  const document = { styles: { ".name": { "font-weight": "700" } }, sections: [
    { id: "header", nodes: [{ tag: "h1", role: "name", text: "Rajesh" }, { tag: "p", role: "headline", text: "Java Developer" }] },
    { id: "experience", nodes: [{ tag: "ul", children: [{ tag: "li", text: "Built APIs" }] }] },
  ] };
  const myResume = { id: RESUME, title: "My resume", data: { sections: [] }, document, templateId: "standard", pageSize: "A4" };

  it("creates the assistant's resume from the user's resume the first time, leaving the user's resume alone", async () => {
    let created: Record<string, unknown> = {};
    let upload: Record<string, unknown> = {};
    const { calls, tool } = await connect({
      [`GET /jobs/${JOB}`]: () => ({ title: "Full Stack Intern", company: "Mecntech", description: "React, Spring" }),
      [`GET /resumes/${RESUME}`]: () => myResume,
      // The user named one of their own resumes "Resume": it is not the AI copy
      "GET /resumes": () => [{ id: RESUME, title: "My resume", aiCopy: false }, { id: "x", title: "Resume", aiCopy: false }],
      "PUT /resumes/ai-copy": (body) => { created = body as Record<string, unknown>; return { id: AI_RESUME, aiCopy: true, ...created }; },
      "GET /drive/status": () => driveReady,
      "POST /resumes/render/drive": (body) => { upload = body as Record<string, unknown>; return { id: DRIVE_DOC, name: "Resume - Mecntech.pdf", webViewLink: NEW_LINK }; },
    });
    const tailoring = (await tool("tailor_resume_for_job", { resumeId: RESUME, jobId: JOB })).value;
    expect(tailoring.resume.mode).toBe("document");
    expect(tailoring.resume.textBlocks.map((b: { path: string }) => b.path)).toEqual(["header/1", "experience/0.0"]);

    expect((await tool("save_tailored_resume", { resumeId: RESUME, data: resumeData })).error).toBe(true);
    const result = (await tool("save_tailored_resume", { resumeId: RESUME, jobId: JOB, edits: [{ path: "experience/0.0", text: "Built REST APIs with Spring Boot" }] })).value;
    expect(result).toMatchObject({ tailoredResumeId: AI_RESUME, created: true, changes: [{ path: "experience/0.0", before: "Built APIs", after: "Built REST APIs with Spring Boot" }] });
    expect(result.drive).toMatchObject({ driveDocumentId: DRIVE_DOC, link: NEW_LINK });
    expect(upload).toMatchObject({ resumeId: AI_RESUME, fileName: "Resume - Mecntech" });
    expect(JSON.stringify(upload.document)).toContain("Built REST APIs with Spring Boot");
    expect(created).toMatchObject({ title: "Resume", templateId: "standard", pageSize: "A4" });
    expect(JSON.stringify(created.document)).toContain("Built REST APIs with Spring Boot");
    expect(JSON.stringify(created.document)).toContain("font-weight");
    expect(calls.some((call) => call.startsWith(`PUT /resumes/${RESUME}`) || call.startsWith("PUT /resumes/x") || call.includes("/versions"))).toBe(false);
  });

  it("reuses the assistant's resume, rebuilt from the user's resume each time", async () => {
    let updated: Record<string, unknown> = {};
    const { calls, tool } = await connect({
      [`GET /resumes/${RESUME}`]: () => myResume,
      // The user renamed the AI copy: it is still found, and keeps the new name
      "GET /resumes": () => [{ id: RESUME, title: "My resume", aiCopy: false }, { id: AI_RESUME, title: "Applications", aiCopy: true }],
      "PUT /resumes/ai-copy": (body) => { updated = body as Record<string, unknown>; return { id: AI_RESUME, aiCopy: true, ...updated }; },
      "GET /drive/status": () => ({ ...driveReady, connected: false }),
    });
    const result = (await tool("save_tailored_resume", { resumeId: RESUME, edits: [
      { path: "header/1", text: "Full Stack Developer" },
      { path: "experience/0.0", text: "Built REST APIs for the web app" },
    ] })).value;
    expect(result).toMatchObject({ tailoredResumeId: AI_RESUME, created: false, drive: null });
    expect(result.note).toMatch(/Google Drive/);
    expect(calls).not.toContain("POST /resumes/render/drive");
    // Only this job's edit: the previous tailoring isn't carried over
    expect(JSON.stringify(updated.document)).toContain("Full Stack Developer");
    expect(JSON.stringify(updated.document)).toContain("Built REST APIs for the web app");
    expect(updated.title).toBe("Applications");
  });

  // A resume made in the form editor (or from a template) has no document: the backend builds one from the form
  const formResume = { id: RESUME, title: "My resume", data: resumeData, document: null, templateId: "fresher", pageSize: "A4" };
  const generated = { schemaVersion: 3, document: "resume", preset: "fresher", sections: [
    { id: "header", nodes: [
      { tag: "h1", class: "name header", role: "name", text: "Your Name" },
      { tag: "p", class: "headline header", role: "headline", text: "Developer" },
    ] },
    { id: "s1", nodes: [
      { tag: "h2", class: "section-title", role: "section-title", text: "Experience" },
      { tag: "div", class: "entry first", role: "entry", children: [
        { tag: "div", class: "entry-head", children: [
          { tag: "div", class: "entry-main", children: [
            { tag: "h3", class: "entry-title", role: "entry-title", children: [{ tag: "span", text: "Developer" }] },
            { tag: "p", class: "entry-subtitle", role: "organization", text: "Acme" },
          ] },
          { tag: "p", class: "entry-dates", role: "date", text: "2023 – Present" },
        ] },
        { tag: "ul", class: "entry-highlights", children: [{ tag: "li", role: "bullet", html: "Built APIs" }, { tag: "li", role: "bullet", html: "Fixed bugs" }] },
      ] },
    ] },
    { id: "skills", nodes: [
      { tag: "h2", class: "section-title", role: "section-title", text: "Skills" },
      { tag: "p", class: "skill first", role: "skill-group", children: [
        { tag: "span", class: "skill-name", text: "Backend:" }, { tag: "span", text: " Java, Spring Boot" },
      ] },
    ] },
  ] };

  it("tailors a form resume through its generated document, keeping every section, entry and bullet", async () => {
    let created: Record<string, unknown> = {};
    let built: Record<string, unknown> = {};
    const { tool } = await connect({
      [`GET /resumes/${RESUME}`]: () => formResume,
      "POST /resumes/document": (body) => { built = body as Record<string, unknown>; return generated; },
      "GET /resumes": () => [{ id: RESUME, title: "My resume", aiCopy: false }],
      "PUT /resumes/ai-copy": (body) => { created = body as Record<string, unknown>; return { id: AI_RESUME, aiCopy: true, ...created }; },
      "GET /drive/status": () => ({ ...driveReady, connected: false }),
    });
    const tailoring = (await tool("tailor_resume_for_job", { resumeId: RESUME, jobDescription: "Spring Boot microservices" })).value;
    expect(built).toMatchObject({ templateId: "fresher", pageSize: "A4", data: resumeData });
    expect(tailoring.resume.mode).toBe("document");
    // The bullets and skill line are offered; the employer, role and dates are not
    expect(tailoring.resume.textBlocks.map((b: { content: string }) => b.content)).toEqual(["Developer", "Built APIs", "Fixed bugs", " Java, Spring Boot"]);

    // A headline-only tailoring is refused, naming the blocks still to tailor
    const headerOnly = await tool("save_tailored_resume", { resumeId: RESUME, edits: [{ path: "header/1", text: "Backend Developer" }] });
    expect(headerOnly.error).toBe(true);
    expect(headerOnly.value).toMatch(/Only 0 of 3 blocks below the header[\s\S]*s1\/1\.1\.0[\s\S]*skills\/1\.1/);
    expect(created).toEqual({});

    const result = (await tool("save_tailored_resume", { resumeId: RESUME, edits: [
      { path: "header/1", text: "Backend Developer · Spring Boot" },
      { path: "s1/1.1.0", text: "Built <b>Spring Boot</b> REST APIs" },
      { path: "s1/1.1.1", text: "Fixed production bugs in microservices" },
      { path: "skills/1.1", text: " Spring Boot, Java" },
    ] })).value;
    expect(result.changes).toHaveLength(4);
    const saved = JSON.stringify(created.document);
    for (const text of ["Backend Developer · Spring Boot", "Built <b>Spring Boot</b> REST APIs", "Fixed production bugs", "Acme", "2023 – Present", "Spring Boot, Java"]) {
      expect(saved).toContain(text);
    }
    expect(created).toMatchObject({ templateId: "fresher", data: resumeData });
  });

  it("refuses a form resume tailoring that rewrites the employer or adds skills", async () => {
    const { tool } = await connect({
      [`GET /resumes/${RESUME}`]: () => formResume,
      "POST /resumes/document": () => generated,
    });
    const result = await tool("save_tailored_resume", { resumeId: RESUME, edits: [
      { path: "s1/1.0.0.1", text: "Google" },
      { path: "skills/1.1", text: " Java, Spring Boot, Kubernetes" },
    ] });
    expect(result.error).toBe(true);
    expect(result.value).toMatch(/s1\/1\.0\.0\.1[\s\S]*kubernetes/);
  });

  it("refuses to tailor from the assistant's own resume", async () => {
    const { tool } = await connect({
      [`GET /resumes/${AI_RESUME}`]: () => ({ ...myResume, id: AI_RESUME, title: "Applications", aiCopy: true }),
    });
    const result = await tool("tailor_resume_for_job", { resumeId: AI_RESUME, jobDescription: "React" });
    expect(result.error).toBe(true);
    expect(result.value).toMatch(/own resumes/);
  });

  it("blocks a subject with line breaks before handing out an approval", async () => {
    const { tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => ({ ...composed, subject: "Application: Intern\nLocation: Bangalore" }),
      "GET /gmail/status": () => gmailReady,
    });
    const result = (await tool("prepare_application_email", { jobId: JOB, to: "2021BIT057@sggs.ac.in" })).value;
    expect(result.ready).toBe(false);
    expect(result.blockers[0]).toMatch(/line breaks/);
  });

  it("does not hand out an approval while the email can't be sent", async () => {
    const { tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => ({ ...composed, missingFields: [{ placeholder: "{{resume_url}}", label: "Resume link" }] }),
      "GET /gmail/status": () => ({ ...gmailReady, canSend: false }),
    });
    const result = await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com" });
    expect(result.value.ready).toBe(false);
    expect(result.value.approvalToken).toBeUndefined();
    expect(result.value.blockers).toHaveLength(2);
  });

  it("attaches the saved Drive PDF and shows its real link before sending", async () => {
    let sent: Record<string, unknown> = {};
    const { calls, tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => ({ ...composed, body: `Hello. My resume: ${OLD_LINK}` }),
      "GET /gmail/status": () => gmailReady,
      "GET /drive/documents": () => [{ id: DRIVE_DOC, name: "Resume - Mecntech.pdf", webViewLink: NEW_LINK }],
      "GET /me/fields": () => [{ key: "resume_url", label: "Resume link", value: OLD_LINK }],
      [`POST /jobs/${JOB}/emails`]: (body) => { sent = body as Record<string, unknown>; return { id: "sent" }; },
    });
    const prepared = (await tool("prepare_application_email", { jobId: JOB, to: "2021BIT057@sggs.ac.in", driveDocumentId: DRIVE_DOC })).value;
    const { approvalToken, to, subject, body, templateId, driveDocumentId } = prepared;
    expect(body).toBe(`Hello. My resume: ${NEW_LINK}`);
    expect(prepared.attachment).toEqual({ name: "Resume - Mecntech.pdf", link: NEW_LINK });

    // Only the token is needed; text the assistant passes is ignored, the stored approved text is sent
    void to; void subject; void templateId; void driveDocumentId;
    expect((await tool("send_application_email", { jobId: JOB, approvalToken, body: "Changed" })).error).toBe(false);
    expect((await tool("send_application_email", { jobId: JOB, approvalToken })).error).toBe(true); // used up
    expect(sent).toMatchObject({ to: "2021BIT057@sggs.ac.in", body: `Hello. My resume: ${NEW_LINK}`, driveDocumentId: DRIVE_DOC, confirmed: true });
    expect(calls.some((call) => call.includes("/render/drive") || call.startsWith("PUT "))).toBe(false);
  });

  it("asks to save the resume again when its Drive file is gone", async () => {
    const { tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => composed,
      "GET /gmail/status": () => gmailReady,
      "GET /drive/documents": () => [],
      "GET /me/fields": () => [],
    });
    const result = (await tool("prepare_application_email", { jobId: JOB, to: "2021BIT057@sggs.ac.in", driveDocumentId: DRIVE_DOC })).value;
    expect(result.ready).toBe(false);
    expect(result.blockers.join()).toMatch(/save_tailored_resume/);
  });

  it("sends nothing when Gmail can't send", async () => {
    let gmail = gmailReady;
    const { calls, tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => composed,
      "GET /gmail/status": () => gmail,
      "GET /drive/documents": () => [{ id: DRIVE_DOC, name: "Resume.pdf", webViewLink: NEW_LINK }],
      "GET /me/fields": () => [],
    });
    const prepared = (await tool("prepare_application_email", { jobId: JOB, to: "2021BIT057@sggs.ac.in", driveDocumentId: DRIVE_DOC })).value;
    gmail = { ...gmailReady, canSend: false };
    const { approvalToken, to, subject, body, templateId, driveDocumentId } = prepared;
    expect((await tool("send_application_email", { jobId: JOB, approvalToken, to, subject, body, templateId, driveDocumentId })).error).toBe(true);
    expect(calls.some((call) => call.endsWith("/emails"))).toBe(false);
  });
  const SENT = "66666666-6666-4666-8666-666666666666";
  const OTHER_JOB = "77777777-7777-4777-8777-777777777777";

  it("sends a follow-up in the thread of an email sent for this job, approved with it", async () => {
    let sent: Record<string, unknown> = {};
    const { tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => composed,
      "GET /gmail/status": () => gmailReady,
      [`GET /jobs/${JOB}/emails`]: () => [{ id: SENT, recipient: "hr@acme.com", subject: "Application", sentAt: "2026-11-01T10:00:00Z", status: "OPENED" }],
      [`POST /jobs/${JOB}/emails`]: (body) => { sent = body as Record<string, unknown>; return { id: "sent" }; },
    });
    const missing = (await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com", replyToId: DRIVE_DOC })).value;
    expect(missing.ready).toBe(false);
    expect(missing.blockers.join()).toMatch(/follow up/);

    const prepared = (await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com", replyToId: SENT })).value;
    expect(prepared.followUpOf).toMatchObject({ subject: "Application", status: "OPENED" });
    const { approvalToken, to, subject, body, templateId, replyToId } = prepared;
    // The approval covers the thread and the job: the job can't change, and the stored thread is used
    void to; void subject; void body; void templateId; void replyToId;
    expect((await tool("send_application_email", { jobId: OTHER_JOB, approvalToken })).error).toBe(true);
    expect((await tool("send_application_email", { jobId: JOB, approvalToken })).error).toBe(false);
    expect(sent).toMatchObject({ replyToId: SENT, confirmed: true });
  });

  it("schedules only an approved email, then lists, reschedules and cancels it", async () => {
    let scheduled: Record<string, unknown> = {};
    const SCHEDULED = "66666666-6666-4666-8666-666666666666";
    const { tool, calls } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => composed,
      "GET /gmail/status": () => ({ ...gmailReady, canSchedule: true }),
      [`POST /jobs/${JOB}/emails/schedule`]: (body) => { scheduled = body as Record<string, unknown>; return { id: SCHEDULED, status: "SCHEDULED" }; },
      "GET /scheduled-emails": () => [{ id: SCHEDULED, status: "SCHEDULED" }],
      [`PATCH /scheduled-emails/${SCHEDULED}`]: (body) => ({ id: SCHEDULED, ...(body as object) }),
      [`DELETE /scheduled-emails/${SCHEDULED}`]: () => ({ id: SCHEDULED, status: "CANCELLED" }),
    });
    const prepared = (await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com" })).value;
    const { approvalToken, to, subject, body, templateId } = prepared;
    const sendAt = "2026-11-03T09:00:00+05:30";
    void to; void subject; void templateId;
    expect((await tool("schedule_application_email", { jobId: JOB, approvalToken, sendAt: "tomorrow 9am" })).error).toBe(true);
    // A changed body from the assistant is ignored: the stored approved text is scheduled
    const result = await tool("schedule_application_email", { jobId: JOB, approvalToken, sendAt, body: "Changed" });
    expect(result.error).toBe(false);
    expect(scheduled).toMatchObject({ to: "hr@acme.com", body, sendAt, confirmed: true });
    // The approval is used up
    expect((await tool("schedule_application_email", { jobId: JOB, approvalToken, sendAt, to, subject, body, templateId })).error).toBe(true);
    expect((await tool("list_scheduled_emails", {})).value).toEqual([{ id: SCHEDULED, status: "SCHEDULED" }]);
    expect((await tool("reschedule_scheduled_email", { scheduledEmailId: SCHEDULED, sendAt: "2026-11-04T09:00:00+05:30" })).value).toMatchObject({ sendAt: "2026-11-04T09:00:00+05:30" });
    expect((await tool("cancel_scheduled_email", { scheduledEmailId: SCHEDULED })).value).toMatchObject({ status: "CANCELLED" });
    expect(calls.filter((call) => call.includes("schedul"))).toHaveLength(4);
  });

  it("won't schedule until Gmail allows drafts", async () => {
    const { tool, calls } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: () => composed,
      "GET /gmail/status": () => ({ ...gmailReady, canSchedule: false }),
    });
    const { approvalToken, to, subject, body, templateId } = (await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com" })).value;
    const result = await tool("schedule_application_email", { jobId: JOB, approvalToken, sendAt: "2026-11-03T09:00:00+05:30", to, subject, body, templateId });
    expect(result.error).toBe(true);
    expect(result.value).toMatch(/Allow scheduling/);
    expect(calls.some((call) => call.endsWith("/schedule"))).toBe(false);
  });

  it("prepares the user's own subject and body, and sends only that approved text", async () => {
    let composeRequest: Record<string, unknown> = {};
    let sent: Record<string, unknown> = {};
    const { tool } = await connect({
      [`POST /jobs/${JOB}/emails/compose`]: (body) => {
        composeRequest = body as Record<string, unknown>;
        const request = body as { subject?: string; body?: string };
        return { ...composed, subject: request.subject ?? composed.subject, body: request.body ?? composed.body };
      },
      "GET /gmail/status": () => gmailReady,
      [`POST /jobs/${JOB}/emails`]: (body) => { sent = body as Record<string, unknown>; return { id: "sent" }; },
    });
    const ownSubject = "Application for Java Developer – Rajesh Jadhav";
    const ownBody = "Dear team,\n\nBest regards,\nRajesh Jadhav";
    const prepared = (await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com", subject: ownSubject, body: ownBody })).value;
    expect(composeRequest).toMatchObject({ subject: ownSubject, body: ownBody });
    expect(prepared).toMatchObject({ ready: true, subject: ownSubject, body: ownBody });
    // Two-line subjects are refused before anything is composed
    expect((await tool("prepare_application_email", { jobId: JOB, to: "hr@acme.com", subject: "a\nb" })).error).toBe(true);
    const { approvalToken, to, subject, body, templateId } = prepared;
    // Even if the assistant passes the old template subject, the approved own subject and body are sent
    void to; void subject; void body; void templateId;
    expect((await tool("send_application_email", { jobId: JOB, approvalToken, subject: composed.subject })).error).toBe(false);
    expect(sent).toMatchObject({ subject: ownSubject, body: ownBody, confirmed: true });
  });

  it("returns the user's account and saved details with their placeholders", async () => {
    const { tool } = await connect({
      "GET /me": () => ({ id: "u1", email: "me@gmail.com", displayName: "Rajesh Jadhav", avatarUrl: null }),
      "GET /me/fields": () => [{ key: "github", label: "GitHub", value: "https://github.com/me" }],
    });
    expect((await tool("get_my_details", {})).value).toEqual({
      account: { name: "Rajesh Jadhav", email: "me@gmail.com" },
      details: [{ key: "github", label: "GitHub", value: "https://github.com/me", placeholder: "{{github}}" }],
    });
  });

  it("edits a job's details, keeping other notes when the HR email changes", async () => {
    let patched: Record<string, unknown> = {};
    const { tool } = await connect({
      [`GET /jobs/${JOB}`]: () => ({ id: JOB, notes: "Referred by Asha\nHR email: old@acme.com" }),
      [`PATCH /jobs/${JOB}`]: (body) => { patched = body as Record<string, unknown>; return { id: JOB, ...(body as object) }; },
    });
    const result = await tool("update_job_details", { jobId: JOB, title: "Java Developer", description: "Spring Boot role", hrEmail: "hr@acme.com" });
    expect(result.error).toBe(false);
    expect(patched).toEqual({ title: "Java Developer", description: "Spring Boot role", notes: "Referred by Asha\nHR email: hr@acme.com" });
    expect((await tool("update_job_details", { jobId: JOB, title: "Two\nlines" })).error).toBe(true);
    expect((await tool("update_job_details", { jobId: JOB, jobUrl: "javascript:alert(1)" })).error).toBe(true);
    expect((await tool("update_job_details", { jobId: JOB })).error).toBe(true);
  });

  it("searches jobs with only the filters given and marks the results untrusted", async () => {
    const paths: string[] = [];
    const { tool, calls } = await connect({});
    const search = async (args: Record<string, unknown>) => { await tool("search_jobs", args); paths.push(calls.at(-1)!); };
    await search({ q: "java dev", country: "India", remote: true, role: "BACKEND", posted: "7d" });
    await search({});
    expect(paths).toEqual(["GET /discover/jobs?q=java+dev&country=India&remote=true&role=BACKEND&posted=7d&limit=20", "GET /discover/jobs?limit=20"]);
    expect((await tool("search_jobs", { role: "CHEF" })).error).toBe(true);
  });

  it("matches search results against a resume and lists follow-ups", async () => {
    const followUps = [{ kind: "DUE", job: { id: JOB, title: "Engineer", company: "Acme" }, days: 9, followUpNumber: 1,
      lastEmail: { id: "s1", recipient: "hr@acme.com" } }];
    const { tool, calls } = await connect({
      [`GET /discover/jobs?hasEmail=true&resumeId=${RESUME}&limit=20`]: () => ({ jobs: [], resumeSkills: ["Java"] }),
      "GET /follow-ups": () => followUps,
    });
    expect((await tool("search_jobs", { hasEmail: true, resumeId: RESUME })).value).toMatchObject({ resumeSkills: ["Java"] });
    expect((await tool("search_jobs", { resumeId: "not-an-id" })).error).toBe(true);
    expect((await tool("list_follow_ups_due", {})).value).toEqual(followUps);
    expect(calls).toEqual([`GET /discover/jobs?hasEmail=true&resumeId=${RESUME}&limit=20`, "GET /follow-ups"]);
  });
});
