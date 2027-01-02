import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { startApplication, type Application } from "../src/index.ts";
import { BusyStoreError, openStore, PersistenceError } from "../src/store.ts";
import { openTranscriptStore } from "../src/transcript-store.ts";
import { docxBytes } from "./fixtures/transcript-docx.ts";
import { HOME_GROUP_IDS, homeGroup, homeGroupId, homeField, readHome, homeText } from "./home-groups.ts";
import { ClientPage, type ClientEngagement, type ClientSection, type CountPhrase } from "./client-page.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";
import { readRecord } from "./record-page.ts";

/**
 * A project's own heading badge, inside its own row and outside its labelled
 * counts: the word and the tone that word carries.
 */
function projectHeadBadge(html: string, projectId: string): { readonly word: string; readonly tone: string } {
  const page = new Page(html);
  const rows = page
    .withAttr("data-record-id")
    .filter((element) => attrOf(element, "data-record-id") === projectId);
  assert.equal(rows.length, 1, `project ${projectId} is drawn in its own row`);
  const badge = page.within(rows[0], "data-tone").find((element) => !page.inside(element, "data-fact"));
  assert.ok(badge !== undefined, `project ${projectId} badges its own heading`);
  return { word: visibleText(badge), tone: attrOf(badge, "data-tone") };
}

/** The glyph names each priority word earns, listed here independently of the production mapping. */
const GLYPHS: Readonly<Record<string, string>> = Object.freeze({
  High: "high",
  Normal: "flag",
  Low: "low",
});

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "workspace-integration-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly origin?: string;
  readonly form?: Record<string, string>;
  readonly cookie?: string;
}

/** Send a request over loopback HTTP, with an explicit canonical Host header. */
function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = options.origin ?? base;
  }
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method,
        path: options.path ?? "/",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The internal target of a successful form POST's redirect. */
function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303, reply.body);
  const location = String(reply.headers.location ?? "");
  assert.ok(location.startsWith("/"), `redirect location must be internal, got ${location}`);
  return location;
}

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** A rendered form as a browser would submit it. */
interface ParsedForm {
  readonly action: string;
  readonly controls: Map<string, string>;
}

function parseForm(document: string): ParsedForm {
  const controls = new Map<string, string>();
  const form = /<form[^>]*>([\s\S]*?)<\/form>/.exec(document);
  assert.ok(form !== null, "page has a form");
  const action = /<form[^>]*\saction="([^"]*)"/.exec(form[0]);
  assert.ok(action !== null, "the form has an action");
  const inner = form[1];
  for (const match of inner.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
    controls.set(unescapeHtml(match[1]), unescapeHtml(match[2]));
  }
  for (const match of inner.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) {
    controls.set(unescapeHtml(match[1]), unescapeHtml(match[2]));
  }
  for (const match of inner.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const options = [...match[2].matchAll(/<option value="([^"]*)"([^>]*)>([\s\S]*?)<\/option>/g)];
    const selected = options.find((option) => option[2].includes("selected")) ?? options[0];
    controls.set(unescapeHtml(match[1]), selected === undefined ? "" : unescapeHtml(selected[1]));
  }
  return { action: unescapeHtml(action[1]), controls };
}

/**
 * Open a fresh application over the directory, on an ephemeral port. The
 * application opens the store itself and closes it on shutdown, so the same
 * directory can be reopened by a later, independent application instance.
 */
async function open(directory: string): Promise<Application> {
  return startApplication({ dataDirectory: directory, port: 0 });
}

/**
 * The main content region of a rendered page: everything inside the single
 * `<main id="main">` landmark, so a record's scope can be checked without
 * the global shell's client navigation, which deliberately lists every active
 * client on every page.
 */
function mainContentOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark is closed");
  return body.slice(start, end);
}

/**
 * A section of a rendered page, from the heading tag that names it to the
 * section's closing tag. Anchoring on the heading tag keeps a section from
 * being confused with a link to the same title elsewhere on the page.
 */
/**
 * The markup of one section, from its heading up to its own next sibling
 * section or the close of the section that encloses it. Nested groups inside
 * the section are included, so a section that holds its own groups returns
 * their markup too.
 */
function sectionOf(document: string, title: string): string {
  const body = document;
  const heading = `<h2>${escapeHtml(title)}</h2>`;
  const start = body.indexOf(heading);
  // A section the day's data leaves out is empty, not a failure: the home
  // dashboard's date groups follow the server's calendar day.
  if (start < 0) return "";
  const before = body.slice(0, start);
  const depth = (before.match(/<section\b/g) ?? []).length - (before.match(/<\/section>/g) ?? []).length;
  const rest = body.slice(start);
  const tokens = /<section\b|<\/section>/g;
  let level = depth;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(rest)) !== null) {
    if (match[0] === "<section") {
      if (level === depth) return rest.slice(0, match.index);
      level += 1;
    } else if (--level === depth - 1) {
      return rest.slice(0, match.index);
    }
  }
  return rest;
}

/**
 * The part of `body` from the first occurrence of `start` to the next occurrence
 * of `end`, so one group inside a section can be inspected without the groups
 * that follow it. When `end` does not occur the slice runs to the end.
 */
function partOf(body: string, start: string, end: string): string {
  const from = body.indexOf(start);
  assert.ok(from >= 0, `page contains ${start}`);
  const to = body.indexOf(end, from + start.length);
  return body.slice(from, to < 0 ? undefined : to);
}

/**
 * One next-step group of a client overview, found by the key the renderer
 * marks it with rather than by slicing between two heading strings.
 */
function nextStepGroup(body: string, slug: string): string {
  const open = `<section data-work-group="${slug}"`;
  const start = body.indexOf(open);
  assert.ok(start >= 0, `page contains the ${slug} group`);
  const end = body.indexOf("</section>", start + open.length);
  return body.slice(start, end < 0 ? undefined : end + "</section>".length);
}

/** The current-task section of a client overview. */
function currentTasks(body: string): string {
  return sectionOf(body, "Current tasks");
}

/** The words a number-first tally uses for one stored task status. */
const TALLY_WORDS: Readonly<Record<string, readonly [string, string]>> = {
  open: ["open task", "open tasks"],
  in_progress: ["task in progress", "tasks in progress"],
  waiting: ["waiting task", "waiting tasks"],
  done: ["done task", "done tasks"],
};

/**
 * The engagement's own labelled tally, read from the page by that engagement's
 * stored id: each figure and the written status beside it come from the same
 * labelled count item, so the count read is that status's own and never a
 * neighbour's. A project card's counts are a different scope and are read by
 * `projectCountFor`.
 */
function engagementCounts(body: string, engagementId: string): readonly CountPhrase[] {
  const read = new ClientPage(body);
  const engagement = read.engagement(engagementId);
  assert.ok(engagement !== undefined, `the page renders engagement ${engagementId}`);
  return engagement!.tally;
}

/** The count one engagement's own tally shows for one stored task status. */
function countIn(tally: readonly CountPhrase[], label: string): number {
  const [singular, plural] = TALLY_WORDS[label] ?? [label, label];
  const found = tally.filter((phrase) => {
    const wording = phrase.wording.trim();
    return STORE_STATUS[wording] === label || wording === singular || wording === plural;
  });
  assert.equal(found.length, 1, `one ${label} count`);
  return found[0]!.count;
}

/** The stored token behind each written task-status label. */
const STORE_STATUS: Readonly<Record<string, string>> = {
  Open: "open",
  "In progress": "in_progress",
  Waiting: "waiting",
  Done: "done",
};

/** One observed page: where it was read and the response it gave. */
interface ObservedPage {
  readonly path: string;
  readonly status: number;
  readonly body: string;
}

/**
 * The committed state as it is visible over HTTP: the detail page of every
 * known record, and every engagement, project and client page (which carry the
 * histories, the counts and the project links). A hostile write that changed a
 * title, a date, a notes field, a kind, a state, a parent link or a project link
 * changes one of these pages even when the number of records stays the same, so
 * comparing the pages compares record values, not just collection sizes.
 *
 * The home dashboard is deliberately not part of this observation. Its task
 * sections carry date ranges computed from the server's real calendar, so
 * crossing local midnight changes them without any mutation; the dashboard's
 * membership is asserted with a fixed clock in test/dashboard.test.ts instead.
 */
async function observe(
  base: string,
  ids: {
    readonly client: string;
    readonly otherClient: string;
    readonly emptyClient: string;
    readonly engagements: readonly string[];
    readonly projects: readonly string[];
    readonly tasks: readonly string[];
    readonly items: readonly string[];
    readonly meetings: readonly string[];
    readonly otherEngagement: string;
    readonly otherProject: string;
    readonly otherMeeting: string;
    readonly otherTask: string;
    readonly otherItem: string;
  },
): Promise<{
  readonly pages: readonly ObservedPage[];
}> {
  const paths = [
    ...ids.tasks.map((id) => `/tasks/${id}`),
    ...ids.items.map((id) => `/items/${id}`),
    ...ids.meetings.map((id) => `/meetings/${id}`),
    `/tasks/${ids.otherTask}`,
    `/items/${ids.otherItem}`,
    `/meetings/${ids.otherMeeting}`,
    `/clients/${ids.client}`,
    `/clients/${ids.otherClient}`,
    `/clients/${ids.emptyClient}`,
    ...ids.engagements.map((id) => `/engagements/${id}`),
    `/engagements/${ids.otherEngagement}`,
    ...ids.projects.map((id) => `/projects/${id}`),
    `/projects/${ids.otherProject}`,
  ];
  const pages: ObservedPage[] = [];
  for (const path of paths) {
    const reply = await send(base, { path });
    assert.equal(reply.status, 200, `${path} is a readable record or page`);
    pages.push({ path, status: reply.status, body: reply.body });
  }
  return { pages };
}

// ---------------------------------------------------------------------------
// The workflow
// ---------------------------------------------------------------------------

describe("workspace integration: linked overview and restart", () => {
  it("runs a full profile-to-history workflow over loopback HTTP and survives a restart", async () => {
    const dir = tempDir();

    // -- Fresh application and store over the same temporary directory. -----
    let app = await open(dir);
    let base = app.url;
    const ids = {
      client: "",
      engagements: [] as string[],
      projects: [] as string[],
      tasks: [] as string[],
      items: [] as string[],
      meetings: [] as string[],
      probe: "",
      probeTitle: "",
      otherClient: "",
      emptyClient: "",
      otherEngagement: "",
      otherProject: "",
      otherMeeting: "",
      otherTask: "",
      otherItem: "",
    };
    let beforeHostile: string;
    let beforeRestart: string;

    try {
      // -- The full client profile, through the rendered form. ---------------
      const clientForm = parseForm((await send(base, { path: "/clients/new" })).body);
      clientForm.controls.set("name", "Acme <Ltd>");
      clientForm.controls.set("background", "Founded < 1990 & grew");
      clientForm.controls.set("contacts", 'Ada "Lovelace" <ada@example.test>');
      clientForm.controls.set("stakeholders", "Board & 'staff'");
      clientForm.controls.set("requirements", "Must <work> offline");
      clientForm.controls.set("objectives", "Ship <v1> & learn");
      const createdClient = await send(base, { method: "POST", path: clientForm.action, form: Object.fromEntries(clientForm.controls) });
      ids.client = redirectTarget(createdClient).split("/").pop() as string;

      // -- Two engagements under the client, each with a project. ------------
      for (const name of ["Alpha", "Beta"]) {
        const page = await send(base, { path: `/clients/${ids.client}/engagements/new` });
        const form = parseForm(page.body);
        assert.equal(form.controls.get("clientId"), ids.client);
        form.controls.set("name", name);
        form.controls.set("objectives", `${name} objectives`);
        form.controls.set("status", name === "Alpha" ? "active" : "on_hold");
        const reply = await send(base, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
        ids.engagements.push(redirectTarget(reply).split("/").pop() as string);
      }
      for (const [index, name] of ["Alpha project", "Beta project"].entries()) {
        const engagement = ids.engagements[index];
        const page = await send(base, { path: `/engagements/${engagement}/projects/new` });
        const form = parseForm(page.body);
        assert.equal(form.controls.get("engagementId"), engagement);
        form.controls.set("name", name);
        form.controls.set("objectives", `${name} objectives`);
        form.controls.set("status", "active");
        const reply = await send(base, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
        ids.projects.push(redirectTarget(reply).split("/").pop() as string);
      }
      const [alpha, beta] = ids.engagements;
      const [alphaProject, betaProject] = ids.projects;

      // -- Tasks with and without dates, all statuses, engagement and project.
      const postTask = async (
        path: string,
        values: Record<string, string>,
      ): Promise<string> => {
        const form = parseForm((await send(base, { path })).body);
        for (const [key, value] of Object.entries(values)) {
          assert.ok(form.controls.has(key), `task form has control ${key}`);
          form.controls.set(key, value);
        }
        const reply = await send(base, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
        return redirectTarget(reply).split("/").pop() as string;
      };
      // Two tasks stay current (one open, one in progress). They are asserted
      // in the overview before the third is completed; after completion it must
      // leave the current-task list while staying reachable. The fourth task is
      // done from the start.
      ids.tasks.push(await postTask(`/engagements/${alpha}/tasks/new`, {
        title: "Alpha engagement task", status: "open", priority: "high", owner: "Dana", dueDate: "2026-06-30", context: "no project",
      }));
      ids.tasks.push(await postTask(`/projects/${alphaProject}/tasks/new`, {
        title: "Alpha project task", status: "in_progress", priority: "normal", owner: "Lee", dueDate: "", context: "project work",
      }));
      ids.tasks.push(await postTask(`/engagements/${alpha}/tasks/new`, {
        title: "Alpha finishing task", status: "open", priority: "low", owner: "", dueDate: "", context: "completing now",
      }));
      ids.tasks.push(await postTask(`/engagements/${beta}/tasks/new`, {
        title: "Beta done task", status: "done", priority: "low", owner: "", dueDate: "2025-12-31", context: "finished",
      }));

      // -- Every item kind and both states, then state changes. --------------
      const postItem = async (
        path: string,
        values: Record<string, string>,
      ): Promise<string> => {
        const form = parseForm((await send(base, { path })).body);
        for (const [key, value] of Object.entries(values)) {
          assert.ok(form.controls.has(key), `item form has control ${key}`);
          form.controls.set(key, value);
        }
        const reply = await send(base, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
        return redirectTarget(reply).split("/").pop() as string;
      };
      const kinds = ["decision", "question", "blocker", "commitment", "waiting", "follow_up"];
      for (const kind of kinds) {
        ids.items.push(await postItem(`/engagements/${alpha}/items/new`, {
          kind, title: `Alpha ${kind}`, context: `${kind} context`, state: "open",
        }));
      }
      // A closed decision in the alpha project: a decision is not filtered by
      // state, so the overview must still list it (reachable and linked) though
      // it is closed. One item per kind follows in beta.
      ids.items.push(await postItem(`/projects/${alphaProject}/items/new`, {
        kind: "decision", title: "Alpha project decision", context: "decided", state: "closed",
      }));
      for (const kind of kinds) {
        ids.items.push(await postItem(`/engagements/${beta}/items/new`, {
          kind, title: `Beta ${kind}`, context: "", state: "open",
        }));
      }

      // -- Meetings: client-wide, engagement-only, project meetings, ties. ---
      const postMeeting = async (
        path: string,
        values: Record<string, string>,
      ): Promise<string> => {
        const form = parseForm((await send(base, { path })).body);
        for (const [key, value] of Object.entries(values)) {
          assert.ok(form.controls.has(key), `meeting form has control ${key}`);
          form.controls.set(key, value);
        }
        const reply = await send(base, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
        return redirectTarget(reply).split("/").pop() as string;
      };
      const alphaEngagementMeeting = await postMeeting(`/engagements/${alpha}/meetings/new`, {
        title: "Alpha kickoff <draft>", date: "2026-01-15", notes: "Agenda & owners", projectId: "",
      });
      const alphaProjectMeeting = await postMeeting(`/projects/${alphaProject}/meetings/new`, {
        title: "Alpha project sync", date: "2026-03-02", notes: "Project progress", projectId: alphaProject,
      });
      const betaMeeting = await postMeeting(`/engagements/${beta}/meetings/new`, {
        title: "Beta planning", date: "2026-02-01", notes: "Plans <scope>", projectId: "",
      });
      // A tie on the same date: the history keeps a stable order (id descending).
      const alphaTieOld = await postMeeting(`/engagements/${alpha}/meetings/new`, {
        title: "Alpha tie older", date: "2026-02-01", notes: "", projectId: "",
      });
      const alphaTieNew = await postMeeting(`/engagements/${alpha}/meetings/new`, {
        title: "Alpha tie newer", date: "2026-02-01", notes: "", projectId: "",
      });
      ids.meetings.push(alphaEngagementMeeting, alphaProjectMeeting, betaMeeting, alphaTieOld, alphaTieNew);

      // -- State changes: close a blocker; edit a meeting. -------------------
      const closeItem = parseForm((await send(base, { path: `/items/${ids.items[2]}/edit` })).body);
      assert.equal(closeItem.controls.get("kind"), "blocker");
      assert.equal(closeItem.controls.get("state"), "open");
      closeItem.controls.set("state", "closed");
      const closed = await send(base, { method: "POST", path: closeItem.action, form: Object.fromEntries(closeItem.controls) });
      assert.equal(redirectTarget(closed), `/items/${ids.items[2]}`);
      // The closed blocker is excluded from the overview's open blockers; it
      // stays linked from the engagement's own work-item list.
      const closedBlockerPage = await send(base, { path: `/items/${ids.items[2]}` });
      assert.equal(closedBlockerPage.status, 200);
      // The closed state is shown with the shared semantic badge and its
      // human wording, not the raw stored token.
      assert.ok(closedBlockerPage.body.includes('<span class="badge badge-success" data-tone="success">Closed</span>'));

      const editMeeting = parseForm((await send(base, { path: `/meetings/${alphaEngagementMeeting}/edit` })).body);
      assert.equal(editMeeting.controls.get("date"), "2026-01-15");
      editMeeting.controls.set("title", "Alpha kickoff (edited)");
      editMeeting.controls.set("date", "2026-01-20");
      editMeeting.controls.set("notes", "Edited & kept");
      const edited = await send(base, { method: "POST", path: editMeeting.action, form: Object.fromEntries(editMeeting.controls) });
      assert.equal(redirectTarget(edited), `/meetings/${alphaEngagementMeeting}`);

      // -- Another client, for isolation. ------------------------------------
      const otherClientForm = parseForm((await send(base, { path: "/clients/new" })).body);
      otherClientForm.controls.set("name", "Other client");
      const otherClient = await send(base, { method: "POST", path: "/clients/new", form: Object.fromEntries(otherClientForm.controls) });
      ids.otherClient = redirectTarget(otherClient).split("/").pop() as string;
      const otherEngagementForm = parseForm((await send(base, { path: `/clients/${ids.otherClient}/engagements/new` })).body);
      otherEngagementForm.controls.set("name", "Other engagement");
      const otherEngagement = await send(base, { method: "POST", path: "/engagements/new", form: Object.fromEntries(otherEngagementForm.controls) });
      ids.otherEngagement = redirectTarget(otherEngagement).split("/").pop() as string;
      const otherProjectForm = parseForm((await send(base, { path: `/engagements/${ids.otherEngagement}/projects/new` })).body);
      otherProjectForm.controls.set("name", "Other project");
      const otherProject = await send(base, { method: "POST", path: "/projects/new", form: Object.fromEntries(otherProjectForm.controls) });
      ids.otherProject = redirectTarget(otherProject).split("/").pop() as string;
      ids.otherTask = (await postTask(`/engagements/${ids.otherEngagement}/tasks/new`, {
        title: "Other task", status: "open", priority: "high", owner: "", dueDate: "", context: "",
      }));
      ids.otherItem = (await postItem(`/engagements/${ids.otherEngagement}/items/new`, {
        kind: "follow_up", title: "Other follow-up", context: "", state: "open",
      }));
      ids.otherMeeting = await postMeeting(`/projects/${ids.otherProject}/meetings/new`, {
        title: "Other meeting", date: "2026-04-01", notes: "", projectId: ids.otherProject,
      });

      // -- A client with no engagements, for its empty states. ---------------
      const emptyClientForm = parseForm((await send(base, { path: "/clients/new" })).body);
      emptyClientForm.controls.set("name", "Empty client");
      const emptyClient = await send(base, { method: "POST", path: "/clients/new", form: Object.fromEntries(emptyClientForm.controls) });
      ids.emptyClient = redirectTarget(emptyClient).split("/").pop() as string;

      // -- Rejected hostile requests leave the data unchanged. ---------------
      // The complete committed state, captured over HTTP before any hostile
      // request: the home page counts, every record detail page (title, date,
      // notes, kind, state, parents and project link) and the three histories.
      // Collection sizes alone could not detect a changed field or parent link,
      // so the comparison is of record values and full page snapshots. The
      // captured state is used for the restart comparison as well.
      beforeRestart = JSON.stringify(await observe(base, ids));
      beforeHostile = beforeRestart;
      // Each hostile request is the same as a legitimate one except for the
      // field under attack, so the request itself is otherwise valid: a bug
      // that ignored the check would change a title, a notes field, a state or
      // a parent link, which the snapshot comparison detects.
      const hostile: Array<[string, Record<string, string>, number]> = [
        // A tampered cross-engagement project on a meeting create: the same
        // title as an existing record, so only the refused write differs.
        [`/engagements/${alpha}/meetings/new`, { title: "Alpha kickoff (edited)", date: "2026-01-20", notes: "Edited & kept", projectId: betaProject }, 400],
        // A tampered parent on a meeting create: refused, not rewritten.
        [`/engagements/${alpha}/meetings/new`, { engagementId: beta, clientId: ids.otherClient, title: "Alpha kickoff (edited)", date: "2026-01-20", notes: "Edited & kept" }, 400],
        // A tampered parent with an invalid date is refused either way.
        [`/engagements/${alpha}/meetings/new`, { engagementId: beta, title: "Bad date", date: "2023-02-29", notes: "" }, 400],
        // A tampered project on a task create.
        [`/engagements/${alpha}/tasks/new`, { title: "Alpha project task", status: "done", priority: "normal", owner: "Lee", dueDate: "", context: "project work", projectId: betaProject }, 400],
        // A cross-engagement project on a meeting edit: the record must not move.
        [`/meetings/${alphaProjectMeeting}/edit`, { id: alphaProjectMeeting, title: "Crossed project", date: "2026-05-05", notes: "should not save", projectId: betaProject }, 400],
        // A tampered parent on a meeting edit, with valid changed fields: the
        // record must not move and the other fields must not be saved.
        [`/meetings/${alphaProjectMeeting}/edit`, { id: alphaProjectMeeting, engagementId: beta, title: "Crossed engagement", date: "2026-05-05", notes: "should not save", projectId: alphaProject }, 400],
        // A blank title on a meeting create.
        [`/engagements/${alpha}/meetings/new`, { title: " ", date: "2026-05-05", notes: "" }, 400],
        // A hostile request that names another record's id on an edit.
        [`/meetings/${alphaEngagementMeeting}/edit`, { id: alphaProjectMeeting, title: "Crossed id", date: "2026-05-05", notes: "should not save" }, 400],
        // A tampered parent on a project-scoped meeting create.
        [`/projects/${alphaProject}/meetings/new`, { engagementId: beta, title: "Alpha kickoff (edited)", date: "2026-01-20", notes: "Edited & kept", projectId: alphaProject }, 400],
        // A hostile request that tries to move a closed decision back to open.
        [`/items/${ids.items[6]}/edit`, { kind: "decision", title: "Alpha project decision", context: "decided", state: "open", id: ids.items[0] }, 400],
      ];
      for (const [path, form, status] of hostile) {
        const reply = await send(base, { method: "POST", path, form });
        assert.equal(reply.status, status, `${path} ${JSON.stringify(form)}`);
        assert.match(String(reply.headers["content-type"]), /^text\/html/);
        assert.match(reply.body, /role="alert"/);
        assert.equal(
          JSON.stringify(await observe(base, ids)),
          beforeHostile,
          `${path} must not mutate any record or page`,
        );
      }
      // A cross-origin POST is refused before any handler runs.
      const foreign = await send(base, {
        method: "POST",
        path: `/engagements/${alpha}/meetings/new`,
        origin: "http://evil.example",
        form: { title: "Cross origin", date: "2026-01-01", notes: "" },
      });
      assert.equal(foreign.status, 403);
      assert.equal(JSON.stringify(await observe(base, ids)), beforeHostile);
      // A positive control: the same kind of request with only the tampered
      // field corrected is accepted, and the observation changes in its existing
      // paths (the new meeting's count, the history links and the scoped pages),
      // so a snapshot that never changed would fail this test rather than pass
      // silently. There is no delete route for a meeting, so the probe stays
      // stored for the rest of the workflow, including the restart below: the
      // path list before and after the control is identical (ids.probe is never
      // a path in it) and the probe's edited title is part of later snapshots.
      const legit = await send(base, {
        method: "POST",
        path: `/engagements/${alpha}/meetings/new`,
        form: { title: "Snapshot probe", date: "2026-07-01", notes: "" },
      });
      ids.probe = redirectTarget(legit).split("/").pop() as string;
      const probePage = await send(base, { path: `/meetings/${ids.probe}` });
      assert.equal(probePage.status, 200);
      assert.ok(probePage.body.includes("Snapshot probe"));
      const probed = JSON.stringify(await observe(base, ids));
      assert.notEqual(probed, beforeRestart);
      // Edit the probe so an accepted write of a changed title is observed.
      const probeEdit = parseForm((await send(base, { path: `/meetings/${ids.probe}/edit` })).body);
      probeEdit.controls.set("title", "Snapshot probe (edited)");
      ids.probeTitle = "Snapshot probe (edited)";
      const probeEdited = await send(base, { method: "POST", path: probeEdit.action, form: Object.fromEntries(probeEdit.controls) });
      assert.equal(redirectTarget(probeEdited), `/meetings/${ids.probe}`);
      const probedEdited = JSON.stringify(await observe(base, ids));
      assert.notEqual(probedEdited, probed);
      // Every subsequent hostile request is compared against the current state.
      // Accepted writes follow (a completed task), so the restart comparison
      // below uses the state observed just before the restart instead.
      beforeHostile = JSON.stringify(await observe(base, ids));

      // -- The client overview. ----------------------------------------------
      const overview = await send(base, { path: `/clients/${ids.client}` });
      assert.equal(overview.status, 200);

      // The stored name is the page's one main h1, escaped, and never a fact.
      const main = overview.body.slice(overview.body.indexOf('<main id="main">'));
      assert.match(main, new RegExp(`<h1>${escapeHtml("Acme <Ltd>")}</h1>`));
      assert.ok(main.includes("Acme &lt;Ltd&gt;"), "the name is escaped");
      // Profile: every other value submitted above is shown, escaped, in order.
      const profile = sectionOf(overview.body, "Profile");
      assert.ok(!profile.includes("Acme &lt;Ltd&gt;"), "Name is not a profile fact");
      // Every value the profile form supplied is on the stored record.
      for (const value of [
        "Founded < 1990 & grew",
        'Ada "Lovelace" <ada@example.test>',
        "Board & 'staff'",
        "Must <work> offline",
        "Ship <v1> & learn",
      ]) {
        assert.ok(profile.includes(escapeHtml(value)), value);
        assert.ok(!profile.includes(value), `${value} is escaped`);
      }

      // Engagements with their statuses and projects, each linked. The status is
      // the badge beside the link on the engagement's own name line, so the word
      // a person reads and the tone it carries are read from that one badge.
      const engagementSection = sectionOf(overview.body, "Engagements");
      assert.match(engagementSection, new RegExp(`href="/engagements/${alpha}"`));
      assert.match(engagementSection, new RegExp(`href="/engagements/${beta}"`));
      {
        const read = new ClientPage(overview.body);
        for (const [id, name, word, tone] of [
          [alpha, "Alpha", "Active", "success"],
          [beta, "Beta", "On hold", "warning"],
        ] as const) {
          const row = read.engagement(id);
          assert.ok(row !== undefined, `${name} is drawn by its own row`);
          assert.equal(row!.name, name, `${name} is the linked name`);
          assert.equal(row!.href, `/engagements/${id}`, `${name} links its own detail`);
          assert.equal(row!.status, word, `${name}'s name line badges ${word}`);
          assert.deepEqual(row!.statusBadge, { word, tone }, `${name} carries ${word} in the ${tone} tone`);
        }
      }
      // Each engagement row carries its own projects, so a project is listed
      // once inside the engagement that owns it and never in a page-wide list.
      assert.match(engagementSection, new RegExp(`href="/projects/${alphaProject}"`));
      assert.match(engagementSection, new RegExp(`href="/projects/${betaProject}"`));
      assert.ok(
        overview.body.indexOf("<h2>Projects</h2>") < 0,
        "the client page has no page-wide Projects heading; projects nest under their engagement",
      );
      // The status is the badge beside the project's own linked name, inside
      // that project's own card, so a stored name is never read as part of the
      // status and a sibling's badge never sits in this project's row.
      for (const [id, name] of [
        [alphaProject, "Alpha project"],
        [betaProject, "Beta project"],
      ] as const) {
        const owner = new ClientPage(overview.body).engagement(id === alphaProject ? alpha : beta)?.project(id);
        assert.ok(owner !== undefined, `${name} is listed inside its own engagement`);
        assert.equal(owner!.name, name, `${name} is the linked name`);
        assert.equal(owner!.href, `/projects/${id}`, `${name} links its own project`);
        assert.deepEqual(projectHeadBadge(overview.body, id), { word: "Active", tone: "success" },
          `${name}'s own heading beside its link badges Active as success`);
      }
      // Each engagement row's tally is its own, and its Add project is scoped.
      assert.match(engagementSection, new RegExp(`href="/engagements/${alpha}/projects/new"`));
      assert.match(engagementSection, new RegExp(`href="/engagements/${beta}/projects/new"`));

      // Current tasks: exactly the open, in-progress and waiting tasks, with
      // and without dates, and never the completed ones.
      const current = currentTasks(overview.body);
      // Each task card links to its detail page and, separately, to its edit
      // workflow; only the detail links are the current task list here.
      assert.deepEqual(
        [...current.matchAll(/href="\/tasks\/([^"/]+)"/g)].map((match) => match[1]),
        [ids.tasks[0], ids.tasks[1], ids.tasks[2]],
      );
      for (const id of [ids.tasks[0], ids.tasks[1], ids.tasks[2]]) {
        assert.match(current, new RegExp(`href="/tasks/${id}/edit"`));
      }
      assert.ok(!current.includes(`href="/tasks/${ids.tasks[3]}"`)); // done from the start
      assert.ok(!current.includes("Beta done task"));
      // The Current tasks rows state the same facts a person reads: each title
      // links its own detail and edit pages, and each row prints its own status
      // word and tone and its own priority word beside the named glyph.
      {
        const read = new ClientPage(overview.body);
        const section = read.section("current-tasks");
        assert.ok(section !== undefined, "the client page draws its Current tasks panel");
        const expected: Array<[string, string, string, string, string]> = [
          [ids.tasks[0], "Alpha engagement task", "Open", "neutral", "High"],
          [ids.tasks[1], "Alpha project task", "In progress", "info", "Normal"],
          [ids.tasks[2], "Alpha finishing task", "Open", "neutral", "Low"],
        ];
        assert.deepEqual(section!.rows.map((row) => row.id), expected.map((one) => one[0]),
          "the panel lists the three unfinished tasks in stored order");
        for (const [id, title, status, tone, priority] of expected) {
          const row = section!.row(id);
          assert.ok(row !== undefined, `${id} is drawn by the panel`);
          assert.equal(row.title, title, `${id} links its stored title`);
          assert.equal(row.href, `/tasks/${id}`, `${id} links its own detail`);
          assert.equal(row.editHref, `/tasks/${id}/edit`, `${id} offers its own edit`);
          // The badge inside this row's own status fact: the word it contains
          // and the tone it carries, both read from that one badge.
          const badge: { readonly word: string; readonly tone: string } = row.statusBadge;
          assert.equal(badge.word, status, `${id} prints its own status word in its badge`);
          assert.equal(badge.tone, tone, `${id} carries the ${tone} status tone on its badge`);
          assert.equal(row.priority, priority, `${id} prints its own priority word`);
          assert.equal(row.priorityGlyph, GLYPHS[priority], `${id} draws the glyph for ${priority}`);
        }
      }
      assert.ok(current.includes(escapeHtml("Alpha engagement task")));
      assert.ok(current.includes(escapeHtml("Alpha project task")));

      // Open blockers and questions; the closed blocker is gone from them.
      // The blocker card is read through the client page's own section reader,
      // so its one row, its identity and its two destinations are checked
      // without slicing heading strings out of the markup.
      assert.ok(!overview.body.includes(`href="/items/${ids.items[2]}"`), "the closed blocker is absent");
      const betaBlocker = ids.items[9];
      {
        const read = new ClientPage(overview.body);
        const blockers = read.section("open-blockers");
        assert.ok(blockers !== undefined, "the client page draws its Open blockers panel");
        assert.equal(blockers!.title, "Open blockers", "the panel names itself Open blockers");
        assert.deepEqual(blockers!.rows.map((row) => row.id), [betaBlocker], "the sole open blocker is Beta's");
        const row = blockers!.row(betaBlocker);
        assert.ok(row !== undefined, "the blocker row is read by its stored id");
        assert.equal(row!.href, `/items/${betaBlocker}`, "the blocker links its own detail");
        assert.equal(row!.editHref, `/items/${betaBlocker}/edit`, "the blocker offers its own edit");
        assert.equal(row!.kind, "Blocker", "the row names its kind");
        assert.equal(row!.status, "Open", "the row badges its open state");
        const detailOccurrences = read.page
          .links(undefined)
          .filter((one) => one.href === `/items/${betaBlocker}`).length;
        assert.equal(detailOccurrences, 1, "the blocker links its record once on the page");
        assert.ok(
          !read.page.links(undefined).some((one) => one.href === `/items/${ids.items[2]}`),
          "the closed Alpha blocker is absent from the page",
        );
      }
      const questions = new ClientPage(overview.body).section("open-questions");
      assert.ok(questions !== undefined, "the Work items card carries the Open questions band");
      assert.ok(questions!.links.some((one) => one.href === `/items/${ids.items[1]}`), "the open Alpha question is listed");
      assert.ok(!questions!.links.some((one) => one.href === `/items/${ids.items[7]}`), "the Beta question in another client is absent");

      // The Work items card lists this client's open work items only, across
      // every kind and engagement, with the closed records behind the counted
      // Show closed switch. The closed decision is not an open row.
      const decisionsBand = new ClientPage(overview.body).section("decisions");
      assert.ok(decisionsBand !== undefined, "the Work items card carries the Decisions band");
      assert.deepEqual(
        decisionsBand!.links
          .map((one) => one.href)
          .filter((href) => /^\/items\/[^/]+$/.test(href)),
        [`/items/${ids.items[0]}`, `/items/${ids.items[7]}`],
        "only the open decisions are listed before Show closed is enabled",
      );
      // A decision's kind is plain stored vocabulary and its state carries the
      // shared semantic badge, both read from the row's structured fields.
      assert.deepEqual(
        decisionsBand!.row(ids.items[0])?.statusBadge,
        { word: "Open", tone: "neutral" },
        "an open decision badges its own state with the neutral tone",
      );
      assert.equal(decisionsBand!.row(ids.items[0])?.kind, "Decision", "the decision names its kind");
      // The closed decision is reachable and shows its closed state.
      const closedDecisionPage = await send(base, { path: `/items/${ids.items[6]}` });
      assert.equal(closedDecisionPage.status, 200);
      assert.match(closedDecisionPage.body, /<dd><span class="badge badge-success" data-tone="success">Closed<\/span><\/dd>/);

      // The open next-step groups sit directly in the client's Work stack, each
      // with its own heading, list and scope marker, containing only this
      // client's open items of that kind; there is no extra Next steps wrapper.
      // They are read through the client page's own reader, so no slice of
      // markup stands in for a section.
      assert.ok(!overview.body.includes("<h2>Next steps</h2>"), "no extra Next steps layer");
      const clientPage = new ClientPage(overview.body);
      assert.deepEqual(
        clientPage.jumpTargetTitles("#work"),
        ["Current tasks", "Open blockers", "Work items"],
        "the Work destination carries Current tasks, the Open blockers card and the Work items card",
      );
      assert.deepEqual(
        clientPage.jumpTargetTitles("#meetings"),
        ["Meetings", "Decisions"],
        "the Meetings destination carries Meetings and its closing Decisions card",
      );
      // The nested category headings inside the populated Work items card: the
      // open kinds other than the two that have their own cards, in fixed order.
      const workItemsCard = clientPage.section("work-items");
      assert.ok(workItemsCard !== undefined, "the page renders its Work items card");
      assert.deepEqual(
        clientPage.categoriesIn(workItemsCard).map((group) => group.title),
        ["Open questions", "Open follow-ups", "Open commitments", "Open waiting items"],
        "the populated nested categories read inside the Work items card in order",
      );
      const nextStepGroup = (slug: string): ClientSection => {
        const found = clientPage.section(slug);
        assert.ok(found !== undefined, `the page renders the ${slug} group`);
        return found;
      };
      // The Decisions card closes the Meetings stack and lists the open
      // decisions; the closed ones stay behind the counted switch.
      const decisionsGroup = clientPage.section("decisions");
      assert.ok(decisionsGroup !== undefined, "the page renders its Decisions card");
      assert.ok(
        decisionsGroup!.links.some((one) => one.href === `/items/${ids.items[0]}`),
        "the Decisions band lists the open decision",
      );
      assert.ok(
        !decisionsGroup!.links.some((one) => one.href === `/items/${ids.items[6]}`),
        "the closed decision sits behind the switch",
      );
      const followUps = nextStepGroup("open-follow-ups");
      const commitments = nextStepGroup("open-commitments");
      const waitingGroup = nextStepGroup("open-waiting-items");
      const hrefsOf = (group: ClientSection): readonly string[] => group.links.map((one) => one.href);
      assert.ok(hrefsOf(followUps).includes(`/items/${ids.items[5]}`), "follow-ups hold their own item");
      assert.ok(!hrefsOf(followUps).includes(`/items/${ids.items[3]}`), "follow-ups hold only follow-ups");
      assert.ok(hrefsOf(commitments).includes(`/items/${ids.items[3]}`), "commitments hold their own item");
      assert.ok(!hrefsOf(commitments).includes(`/items/${ids.items[4]}`), "commitments hold only commitments");
      assert.ok(hrefsOf(waitingGroup).includes(`/items/${ids.items[4]}`), "waiting items hold their own item");
      // Each next-step item is listed exactly once across the three groups.
      const nextSteps = [...hrefsOf(followUps), ...hrefsOf(commitments), ...hrefsOf(waitingGroup)];
      for (const index of [3, 4, 5]) {
        assert.equal(nextSteps.filter((href) => href === `/items/${ids.items[index]}`).length, 1, `item ${index}`);
      }
      // Closed items never appear in the next steps.
      assert.ok(!nextSteps.includes(`/items/${ids.items[2]}`), "a closed item is not a next step");
      assert.ok(!nextSteps.includes(`/items/${ids.items[6]}`), "a closed decision is not a next step");
      // The overview offers no client-level creation shortcut: creation is
      // scoped under a chosen engagement or project, and the sections have no
      // "New task" or "New item" link.
      assert.ok(!overview.body.includes("New task"));
      assert.ok(!overview.body.includes("New item"));
      assert.ok(!overview.body.includes("/engagements//"));

      // Derived engagement counts. Alpha tasks: two open engagement tasks and
      // the in-progress project task. Beta: its single done task. Engagement
      // project tasks are counted once, in their engagement's scope, and each
      // engagement row carries its own labelled tally beside its own projects.
      const alphaCounts = engagementCounts(overview.body, alpha);
      const betaCounts = engagementCounts(overview.body, beta);
      // Alpha's three tasks split into two engagement-only tasks (both open)
      // and one project task (in progress), each counted once.
      assert.equal(countIn(alphaCounts, "open"), 2);
      assert.equal(countIn(alphaCounts, "in_progress"), 1);
      assert.equal(countIn(alphaCounts, "done"), 0);
      const alphaStored = [ids.tasks[0], ids.tasks[1], ids.tasks[2]];
      assert.equal(alphaStored.length, 3);
      assert.equal(
        countIn(alphaCounts, "open") + countIn(alphaCounts, "in_progress") + countIn(alphaCounts, "done"),
        3,
      );
      assert.equal(countIn(betaCounts, "open"), 0);
      assert.equal(countIn(betaCounts, "in_progress"), 0);
      assert.equal(countIn(betaCounts, "done"), 1);

      // The client-wide meeting history: every meeting of this client once,
      // ordered by date descending with a stable tie order.
      const clientHistory = sectionOf(overview.body, "Meetings");
      for (const meeting of [alphaEngagementMeeting, alphaProjectMeeting, betaMeeting, alphaTieOld, alphaTieNew]) {
        assert.match(clientHistory, new RegExp(`href="/meetings/${meeting}"`));
        const occurrences = clientHistory.split(`href="/meetings/${meeting}"`).length - 1;
        assert.equal(occurrences, 1);
      }
      // A history row states its stored date semantically, links the title to
      // the meeting and words the month-and-day tile from the same day.
      assert.ok(
        clientHistory.includes(
          `href="/meetings/${alphaEngagementMeeting}" class="ui-link">Alpha kickoff (edited)</a>`,
        ),
        "the edited meeting's row links its title",
      );
      assert.ok(
        clientHistory.includes(`<time datetime="2026-01-20">Tue 20 Jan 2026</time>`),
        "the edited meeting's row shows its readable date",
      );
      assert.ok(clientHistory.includes("<small>JAN</small><b>20</b>"), "the row's tile words the stored day");
      // Dates: 2026-03-02 (alpha project), 2026-02-01 (two ties), 2026-01-20
      // (the edited alpha engagement meeting). Ties order by id descending.
      const clientOrder = [alphaProjectMeeting, alphaTieNew, alphaTieOld, alphaEngagementMeeting]
        .map((meeting) => clientHistory.indexOf(`href="/meetings/${meeting}"`));
      for (let index = 1; index < clientOrder.length; index += 1) {
        assert.ok(clientOrder[index - 1] < clientOrder[index], "newest first");
      }

      // The sibling client's records never leak into this overview's main
      // content. The global shell deliberately lists every active client in its
      // navigation, so the whole document carries the sibling client's name;
      // the isolation assertion is scoped to the main landmark.
      // The closed Start timer dialog is a popover carrying the shared
      // placement options for every visible client, engagement and project;
      // it is hidden until opened, so the isolation check reads the visible
      // main content outside that closed dialog.
      const visibleOverviewMain = mainContentOf(overview.body).replace(
        /<section[^>]*data-start-timer-dialog[\s\S]*?<\/section>/g,
        "",
      );
      for (const marker of ["Other client", "Other engagement", "Other project", "Other task", "Other follow-up", "Other meeting"]) {
        assert.ok(!visibleOverviewMain.includes(marker), marker);
      }
      assert.ok(!visibleOverviewMain.includes(`href="/meetings/${ids.otherMeeting}"`));
      assert.ok(!visibleOverviewMain.includes(`href="/items/${ids.otherItem}"`));
      // The global client navigation does carry the sibling client, escaped and
      // linked, exactly as the owner's decision requires.
      assert.ok(overview.body.includes(escapeHtml("Other client")));
      assert.match(
        overview.body,
        new RegExp(`<nav class="primary-nav" aria-label="Primary"><ul>[\\s\\S]*href="/clients/${ids.otherClient}"`),
      );

      // -- The engagement history: direct and project meetings once each. ----
      const alphaPage = await send(base, { path: `/engagements/${alpha}` });
      assert.equal(alphaPage.status, 200);
      const alphaMeetings = readRecord(alphaPage.body).section("Meetings");
      // Each of the engagement's own meetings appears once, and the edited
      // kickoff is drawn with its edited title.
      const alphaIds = alphaMeetings.rows.map((row) => row.id);
      assert.equal(alphaIds.length, 5, "the engagement draws each of its meetings once");
      for (const meeting of [alphaEngagementMeeting, alphaProjectMeeting, alphaTieOld, alphaTieNew, ids.probe]) {
        assert.equal(alphaIds.filter((id) => id === meeting).length, 1, meeting);
      }
      // The sibling engagement's meeting is not in this engagement's history.
      assert.ok(!alphaIds.includes(betaMeeting));
      assert.ok(!alphaIds.includes(ids.otherMeeting));

      // -- The project history: only its meetings. ---------------------------
      const alphaProjectPage = await send(base, { path: `/projects/${alphaProject}` });
      const alphaProjectHistory = sectionOf(alphaProjectPage.body, "Meetings");
      assert.match(alphaProjectHistory, new RegExp(`href="/meetings/${alphaProjectMeeting}"`));
      for (const meeting of [alphaEngagementMeeting, betaMeeting, alphaTieOld, alphaTieNew]) {
        assert.ok(!alphaProjectHistory.includes(`href="/meetings/${meeting}"`), meeting);
      }

      // -- The sibling engagement and project views stay scoped. -------------
      const betaPage = await send(base, { path: `/engagements/${beta}` });
      const betaRows = readRecord(betaPage.body).section("Meetings").rows;
      assert.deepEqual(betaRows.map((row) => row.id), [betaMeeting]);
      assert.equal(betaRows[0].detailHref, `/meetings/${betaMeeting}`);
      for (const meeting of [alphaEngagementMeeting, alphaProjectMeeting, alphaTieOld, alphaTieNew]) {
        assert.ok(!betaRows.some((row) => row.id === meeting), meeting);
      }
      assert.ok(!betaPage.body.includes("Alpha kickoff"));
      const betaProjectPage = await send(base, { path: `/projects/${betaProject}` });
      assert.match(sectionOf(betaProjectPage.body, "Meetings"), /No meetings recorded yet\./);

      // Closed and completed work stays reachable through its record lists:
      // the engagement's own Work lists only active rows until each family's
      // remembered history choice is on, so the closed blocker and the closed
      // decision sit behind Show closed while their open siblings arrive listed.
      const alphaRecord = await send(base, { path: `/engagements/${alpha}` });
      assert.match(alphaRecord.body, new RegExp(`href="/tasks/${ids.tasks[0]}"`));
      assert.match(alphaRecord.body, new RegExp(`href="/tasks/${ids.tasks[2]}"`));
      assert.match(alphaRecord.body, new RegExp(`href="/tasks/${ids.tasks[1]}"`));
      assert.ok(!alphaRecord.body.includes(`href="/items/${ids.items[2]}"`), "the closed blocker stays behind its switch");
      assert.ok(!alphaRecord.body.includes(`href="/items/${ids.items[6]}"`), "the closed decision stays behind its switch");
      const alphaWithHistory = await send(base, {
        path: `/engagements/${alpha}`,
        cookie: "devmesh_show_closed=1",
      });
      assert.match(alphaWithHistory.body, new RegExp(`href="/items/${ids.items[2]}"`));
      assert.match(alphaWithHistory.body, new RegExp(`href="/items/${ids.items[6]}"`));
      // Alpha's finished and engagement-only work appears in the engagement-only
      // group, its project task and project decision in the project's section.
      assert.ok(!alphaRecord.body.includes(`href="/tasks/${ids.tasks[3]}"`), "beta task is not Alpha's");
      const betaRecord = await send(base, { path: `/engagements/${beta}` });
      assert.ok(!betaRecord.body.includes(`href="/tasks/${ids.tasks[3]}"`), "the done task stays behind its switch");
      const betaWithHistory = await send(base, {
        path: `/engagements/${beta}`,
        cookie: "devmesh_show_done=1",
      });
      assert.match(betaWithHistory.body, new RegExp(`href="/tasks/${ids.tasks[3]}"`));
      // Every listed record links somewhere reachable.
      const closedBlocker = await send(base, { path: `/items/${ids.items[2]}` });
      assert.equal(closedBlocker.status, 200);
      assert.match(closedBlocker.body, /<dd><span class="badge badge-success" data-tone="success">Closed<\/span><\/dd>/);
      const closedDecisionAfterBlockers = await send(base, { path: `/items/${ids.items[6]}` });
      assert.equal(closedDecisionAfterBlockers.status, 200);
      assert.match(closedDecisionAfterBlockers.body, /<dd><span class="badge badge-success" data-tone="success">Closed<\/span><\/dd>/);

      // -- A task completed after the overviews were read. -------------------
      // Completing a task is a state change the overview's current-task list
      // must reflect; the completed task stays reachable through its record
      // list and its detail page.
      const completeTask = parseForm((await send(base, { path: `/tasks/${ids.tasks[2]}/edit` })).body);
      assert.equal(completeTask.controls.get("status"), "open");
      completeTask.controls.set("status", "done");
      const completed = await send(base, { method: "POST", path: completeTask.action, form: Object.fromEntries(completeTask.controls) });
      assert.equal(redirectTarget(completed), `/tasks/${ids.tasks[2]}`);
      const overviewAfter = await send(base, { path: `/clients/${ids.client}` });
      assert.equal(overviewAfter.status, 200);
      const currentAfter = currentTasks(overviewAfter.body);
      assert.deepEqual(
        [...currentAfter.matchAll(/href="\/tasks\/([^"/]+)"/g)].map((match) => match[1]),
        [ids.tasks[0], ids.tasks[1]],
      );
      const completedTaskPage = await send(base, { path: `/tasks/${ids.tasks[2]}` });
      assert.equal(completedTaskPage.status, 200);
      // The completed task's page shows its done status with the shared
      // success tone and human wording.
      assert.ok(completedTaskPage.body.includes('<span class="badge badge-success" data-tone="success">Done</span>'));
      // The just-completed task is finished work now, so the engagement's
      // active list drops it until Show done reveals it under its history.
      const alphaAfter = await send(base, { path: `/engagements/${alpha}` });
      assert.ok(!alphaAfter.body.includes(`href="/tasks/${ids.tasks[2]}"`), "the done task stays behind Show done");
      const alphaAfterHistory = await send(base, {
        path: `/engagements/${alpha}`,
        cookie: "devmesh_show_done=1",
      });
      assert.match(alphaAfterHistory.body, new RegExp(`href="/tasks/${ids.tasks[2]}"`));

      // -- The home dashboard, read-only and cross-client. -------------------
      // The dashboard's task sections depend on the server's real calendar
      // day, so their membership is asserted with a fixed clock in
      // test/dashboard.test.ts. Here the read-only page is checked: it has
      // every named section and never offers a form, and its item sections
      // (which do not depend on the day) show the still-open records across
      // clients. Done, closed and undated tasks never appear in the date
      // sections; open follow-ups have their own section; decisions never
      // appear anywhere.
      const home = await send(base, { path: "/" });
      assert.equal(home.status, 200);
      assert.match(String(home.headers["content-type"]), /^text\/html; charset=utf-8/);
      assert.equal(home.headers["cache-control"], "no-store");
      assert.ok(!home.body.includes("<form"));
      assert.ok(!home.body.includes('<input'));
      assert.ok(!home.body.includes('<textarea'));
      // Home draws only the attention groups with a displayed row, then the
      // activity feed and the engagement overview, in the selector's order.
      // The date-dependent groups follow the server's real calendar day, so the
      // drawn set is checked for order against the selector rather than fixed.
      // Home's agenda display order: the date groups and the waiting tasks,
      // then the remaining high-priority tasks, then the item groups.
      const selectorOrder = [
        "Overdue tasks",
        "Tasks due soon",
        "Waiting tasks",
        "High-priority tasks",
        "Open blockers",
        "Open questions",
        "Open commitments",
        "Open waiting items",
        "Open follow-ups",
        "Recent activity",
        "Engagements in progress",
      ];
      const mainStart = home.body.indexOf('<main id="main"');
      // The drawn set and its order come from the page's own hooks: the agenda's
      // group ids in document order, then the companion panels by the heading
      // each of them shows.
      const readOverview = readHome(home.body.slice(mainStart));
      const drawn = [
        ...readOverview.groups.map((group) => group.id),
        ...readOverview.panels
          .map((panel) => Object.keys(HOME_GROUP_IDS).find((name) => name === panel.heading))
          .filter((name): name is string => name !== undefined)
          .map((name) => HOME_GROUP_IDS[name]),
      ];
      assert.ok(drawn.length > 0, "the populated groups are drawn");
      let orderAt = 0;
      for (const id of drawn) {
        const title = Object.keys(HOME_GROUP_IDS).find((name) => HOME_GROUP_IDS[name] === id);
        assert.ok(title !== undefined, `${id} names a selector group`);
        const at = selectorOrder.indexOf(title!, orderAt);
        assert.ok(at >= 0, `${title} keeps the selector's place`);
        orderAt = at;
      }
      // The day-independent groups are always populated in this fixture.
      for (const title of [
        "Open blockers",
        "Open questions",
        "Open commitments",
        "Open waiting items",
        "Open follow-ups",
        "Recent activity",
        "Engagements in progress",
      ]) {
        assert.ok(drawn.includes(homeGroupId(title)), `${title} is drawn`);
      }
      // Empty groups are suppressed rather than drawn with a sentence.
      assert.ok(!home.body.includes("Nothing needs attention here."));
      assert.ok(!home.body.includes("Browse clients"));
      // The undated in-progress task and the completed task never enter the
      // date sections; the dated open task does appear in one of them.
      const taskSections = homeGroup(home.body, "Overdue tasks") + homeGroup(home.body, "Tasks due soon");
      assert.ok(!taskSections.includes(`href="/tasks/${ids.tasks[1]}"`), "an undated task is never due");
      assert.ok(!taskSections.includes(`href="/tasks/${ids.tasks[2]}"`), "a completed task is never due");
      assert.match(taskSections, new RegExp(`href="/tasks/${ids.tasks[0]}"`));
      // The row's ancestry line links its client and engagement.
      assert.match(taskSections, new RegExp(`<a href="/clients/${ids.client}"[^>]*>`));
      assert.match(taskSections, new RegExp(`<a href="/engagements/${alpha}"[^>]*>`));
      const homeBlockers = homeGroup(home.body, "Open blockers");
      // Alpha's closed blocker and the follow-up are excluded; Beta's open
      // blocker is included across clients, with its own ancestry.
      assert.ok(!homeBlockers.includes(`href="/items/${ids.items[2]}"`));
      assert.ok(!homeBlockers.includes(`href="/items/${ids.items[5]}"`));
      assert.match(homeBlockers, new RegExp(`href="/items/${ids.items[9]}"`));
      assert.match(homeBlockers, new RegExp(`<a href="/engagements/${beta}"[^>]*>Beta</a>`));
      const homeQuestions = homeGroup(home.body, "Open questions");
      assert.match(homeQuestions, new RegExp(`href="/items/${ids.items[1]}"`));
      assert.match(homeQuestions, new RegExp(`href="/items/${ids.items[8]}"`));
      const homeCommitments = homeGroup(home.body, "Open commitments");
      assert.match(homeCommitments, new RegExp(`href="/items/${ids.items[3]}"`));
      const homeWaiting = homeGroup(home.body, "Open waiting items");
      assert.match(homeWaiting, new RegExp(`href="/items/${ids.items[4]}"`));
      // Open follow-ups, from both clients, now have their own section.
      const homeFollowUps = homeGroup(home.body, "Open follow-ups");
      assert.match(homeFollowUps, new RegExp(`href="/items/${ids.items[5]}"`));
      // The sibling client's own follow-up is the other-client item.
      assert.match(homeFollowUps, new RegExp(`href="/items/${ids.otherItem}"`));
      // The sibling client's follow-up now appears in that section and nowhere
      // else; no decision is ever shown, whatever section lists it.
      const homeMain = mainContentOf(home.body);
      assert.ok(homeMain.includes(`href="/items/${ids.otherItem}"`));
      for (const decision of [ids.items[0], ids.items[6], ids.items[7]]) {
        assert.ok(!homeMain.includes(`href="/items/${decision}"`), `decision ${decision} is never shown`);
      }
      // A high-priority open task (the sibling client's, which the store
      // created with priority high) is listed in the high-priority section.
      assert.match(
        homeGroup(home.body, "High-priority tasks"),
        new RegExp(`href="/tasks/${ids.otherTask}"`),
      );
      // The unfinished engagements are listed with links to themselves and
      // their clients.
      const homeEngagements = homeGroup(home.body, "Engagements in progress");
      assert.match(homeEngagements, new RegExp(`<a href="/engagements/${alpha}"[^>]*>`));
      assert.match(homeEngagements, new RegExp(`<a href="/clients/${ids.client}"[^>]*>`));
      assert.match(homeEngagements, new RegExp(`<a href="/engagements/${ids.otherEngagement}"[^>]*>`));
      // Serving the pages recorded events, so the recent-activity section links
      // the current records it names and reads one past-tense action per row.
      const homeFeed = readHome(home.body);
      assert.ok(
        homeFeed.activityRows.some((one) => one.links.some((link) => link.href === `/engagements/${alpha}`)),
        "the feed links the engagement it names",
      );
      // The bounded vocabulary of past-tense actions this walk earns: the four
      // original labels plus the saved descriptions of the edits and movements
      // it actually performed.
      const earnedActions: readonly (readonly [string, string])[] = [
        ["Changed state to Closed", `/items/${ids.items[2]}`],
        ["Changed title, date and notes", `/meetings/${ids.meetings[0]}`],
        ["Changed title", `/meetings/${ids.probe}`],
        ["Moved to Done", `/tasks/${ids.tasks[2]}`],
      ];
      const vocabulary = new Set([
        "Created", "Edited", "Archived", "Restored",
        ...earnedActions.map(([action]) => action),
      ]);
      for (const row of [...homeFeed.activityRows, ...homeFeed.earlierActivityRows]) {
        assert.ok(
          vocabulary.has(homeText(row, "action")),
          `${homeText(row, "action")} is inside the walk's bounded vocabulary`,
        );
      }
      // Each earned description sits on the row of the current record that
      // edit names, whichever portion of the feed it has moved to.
      const feedRows = [...homeFeed.activityRows, ...homeFeed.earlierActivityRows];
      for (const [action, href] of earnedActions) {
        assert.ok(
          feedRows.some(
            (row) => homeText(row, "action") === action && homeField(row, "title").href === href,
          ),
          `${action} is earned by the edit that names ${href}`,
        );
      }
      // The page offers each workspace creation destination once, in its one
      // compact action area rather than under any group heading.
      for (const href of ["/new/task", "/new/work-item"]) {
        assert.equal(mainContentOf(home.body).split(`href="${href}"`).length - 1, 1, href);
      }

      // A client with no engagements shows meaningful empty states and offers
      // no creation shortcuts that would guess a parent.
      const emptyOverview = await send(base, { path: `/clients/${ids.emptyClient}` });
      assert.equal(emptyOverview.status, 200);
      // With no visible engagement the Engagements section is one compact line:
      // its one Add engagement beside the required prerequisite, with no second
      // empty sentence and no empty project list drawn.
      assert.doesNotMatch(emptyOverview.body, /No engagements yet\./);
      assert.match(emptyOverview.body, /Add an engagement before adding projects\./);
      assert.ok(!emptyOverview.body.includes("No projects yet\."));
      // The empty work panels each state their own quiet sentence beside their
      // one client-wide chooser, and the empty next-step headings are not drawn.
      assert.match(sectionOf(emptyOverview.body, "Current tasks"), /No current tasks\./);
      assert.match(sectionOf(emptyOverview.body, "Work items"), /No open work items\./);
      for (const heading of ["Open follow-ups", "Open commitments", "Open waiting items"]) {
        assert.ok(!emptyOverview.body.includes(`<h3>${heading}</h3>`), heading);
      }
      assert.match(sectionOf(emptyOverview.body, "Meetings"), /No meetings recorded yet\./);
      assert.ok(!emptyOverview.body.includes("/engagements//"));
      // That client is not part of the first client's overview main content.
      // The closed Start timer dialog's shared placement options name every
      // visible client, so the isolation check reads the visible main content
      // outside that closed dialog.
      assert.ok(
        !mainContentOf(overview.body)
          .replace(/<section[^>]*data-start-timer-dialog[\s\S]*?<\/section>/g, "")
          .includes("Empty client"),
      );

      // The state as it stands before the restart, after the accepted writes.
      // The observed pages are persisted record values, not the dashboard's
      // day-dependent ranges, so this comparison survives local midnight.
      beforeRestart = JSON.stringify(await observe(base, ids));
    } finally {
      await app.close();
    }

    // -- Restart: a fresh application and store over the same directory. ----
    app = await open(dir);
    try {
      // The data survived the restart unchanged: a fresh store opened over the
      // directory reads back the same record counts, record pages and linked
      // views as before the restart.
      assert.equal(JSON.stringify(await observe(app.url, ids)), beforeRestart);

      const clientId = ids.client;
      const overview = await send(app.url, { path: `/clients/${clientId}` });
      assert.equal(overview.status, 200);
      // The edited meeting values survived and appear in the client-wide and
      // the engagement histories.
      assert.ok(
        overview.body.includes(`href="/meetings/${ids.meetings[0]}" class="ui-link">Alpha kickoff (edited)</a>`),
        "the client history keeps the edited meeting's title",
      );
      assert.ok(
        overview.body.includes(`<time datetime="2026-01-20">Tue 20 Jan 2026</time>`),
        "the client history keeps the edited meeting's date",
      );
      // The engagement page keeps the edited meeting in its history, and the
      // completed task in its own task list, the closed blocker and the closed
      // project decision in its work-item lists: closed and completed work
      // stays reachable after the restart.
      const engagementPage = await send(app.url, { path: `/engagements/${ids.engagements[0]}` });
      // The engagement history row carries the meeting's own date and title in
      // one row: the linked title and the readable date are read from the row
      // whose content names that meeting.
      const restoredRecord = readRecord(engagementPage.body);
      const engagementHistory = restoredRecord.section("Meetings");
      const editedRow = engagementHistory.rows.find((row) => row.id === ids.meetings[0]);
      assert.notEqual(editedRow, undefined, "the engagement history draws the edited meeting's own row");
      assert.equal(editedRow!.title, "Alpha kickoff (edited)", "the row links the edited meeting by its title");
      assert.equal(editedRow!.detailHref, `/meetings/${ids.meetings[0]}`);
      assert.equal(editedRow!.editHref, `/meetings/${ids.meetings[0]}/edit`);
      assert.equal(editedRow!.datetime, "2026-01-20", "the row carries its stored edited date");
      assert.match(editedRow!.text, /Tue 20 Jan 2026/, "and words it readably");
      // The history's order survives the restart: newest first, ties by
      // descending id, with the project meeting and the probe in their own
      // places.
      const number = (id: string): number => Number(id.replace(/^.*-(\d+)$/, "$1"));
      const order = engagementHistory.rows.map((row) => [row.datetime, number(row.id)]);
      for (let index = 1; index < order.length; index += 1) {
        const [prevDate, prevId] = order[index - 1];
        const [date, id] = order[index];
        assert.ok(
          prevDate > date || (prevDate === date && prevId > id),
          `row ${index} follows newest-first with ties by descending id`,
        );
      }
      assert.ok(engagementHistory.rows.some((row) => row.id === ids.probe), "the probe meeting is still listed");
      assert.ok(
        engagementHistory.rows.some((row) => row.id === ids.meetings[1]),
        "the project's meeting is still in the engagement history",
      );
      // The completed task and the closed blocker are finished work now: both
      // stay out of the active lists until their own remembered choices reveal
      // them, under their history periods.
      assert.ok(!engagementPage.body.includes(`href="/tasks/${ids.tasks[2]}"`), "the done task stays behind Show done");
      assert.ok(!engagementPage.body.includes(`href="/items/${ids.items[2]}"`), "the closed blocker stays behind its switch");
      const engagementWithHistory = await send(app.url, {
        path: `/engagements/${ids.engagements[0]}`,
        cookie: "devmesh_show_done=1; devmesh_show_closed=1",
      });
      assert.match(engagementWithHistory.body, new RegExp(`href="/tasks/${ids.tasks[2]}"`));
      assert.match(engagementWithHistory.body, new RegExp(`href="/items/${ids.items[2]}"`));
      assert.match(engagementWithHistory.body, new RegExp(`href="/items/${ids.items[6]}"`));
      assert.ok(sectionOf(engagementPage.body, "Meetings").includes(escapeHtml(ids.probeTitle)));
      const probeDetail = await send(app.url, { path: `/meetings/${ids.probe}` });
      assert.equal(probeDetail.status, 200);
      assert.ok(probeDetail.body.includes(escapeHtml(ids.probeTitle)));
      const meetingDetail = await send(app.url, { path: `/meetings/${ids.meetings[0]}` });
      assert.equal(meetingDetail.status, 200);
      assert.ok(meetingDetail.body.includes(escapeHtml("Alpha kickoff (edited)")));
      assert.ok(meetingDetail.body.includes(escapeHtml("Edited & kept")));
      assert.ok(meetingDetail.body.includes("2026-01-20"));

      // The state changes (a closed decision, a closed blocker, a completed
      // task) survived.
      const closedDecisionPage = await send(app.url, { path: `/items/${ids.items[6]}` });
      assert.match(closedDecisionPage.body, /data-tone="success">Closed<\/span>/);
      const closedBlocker = await send(app.url, { path: `/items/${ids.items[2]}` });
      assert.ok(closedBlocker.body.includes('data-tone="success">Closed</span>'));
      const completedTask = await send(app.url, { path: `/tasks/${ids.tasks[2]}` });
      assert.ok(completedTask.body.includes('data-tone="success">Done</span>'));

      // Counts after the restart: Alpha has 1 open, 1 in progress and 1 done
      // task, counted once each in their engagement's scope (the project task
      // is not also counted separately). The engagement-only lists carry the
      // completed task as well.
      const alphaCounts = engagementCounts(overview.body, ids.engagements[0]!);
      assert.equal(countIn(alphaCounts, "open"), 1);
      assert.equal(countIn(alphaCounts, "in_progress"), 1);
      assert.equal(countIn(alphaCounts, "done"), 1);
      assert.equal(
        countIn(alphaCounts, "open") + countIn(alphaCounts, "in_progress") + countIn(alphaCounts, "done"),
        3,
      );
      // Current tasks after the restart exclude the completed task.
      assert.deepEqual(
        [...currentTasks(overview.body).matchAll(/href="\/tasks\/([^"/]+)"/g)].map((match) => match[1]),
        [ids.tasks[0], ids.tasks[1]],
      );
      const clientHistory = sectionOf(overview.body, "Meetings");
      assert.equal(clientHistory.split(`href="/meetings/${ids.meetings[1]}"`).length - 1, 1);
      // The probe meeting created and edited by the positive control survived
      // the restart, with its edited title, in the client-wide history and on
      // its own detail page.
      assert.equal(clientHistory.split(`href="/meetings/${ids.probe}"`).length - 1, 1);
      assert.ok(clientHistory.includes(escapeHtml(ids.probeTitle)));
      // The open next-step groups of the Work section survive too.
      const restartedWork = overview.body.slice(
        overview.body.indexOf('id="work"'),
        overview.body.indexOf('id="meetings"'),
      );
      assert.match(nextStepGroup(restartedWork, "open-follow-ups"), new RegExp(`href="/items/${ids.items[5]}"`));

      // The open decisions stay listed after restart, and the closed decision
      // is reachable once the remembered Show closed choice is enabled.
      const restartedDecisions = new ClientPage(overview.body).section("decisions");
      assert.ok(restartedDecisions !== undefined, "the restarted page keeps its Decisions band");
      assert.deepEqual(
        restartedDecisions!.links
          .map((one) => one.href)
          .filter((href) => /^\/items\/[^/]+$/.test(href)),
        [`/items/${ids.items[0]}`, `/items/${ids.items[7]}`],
      );
      const restartedWithHistory = await send(app.url, {
        path: `/clients/${ids.client}`,
        cookie: "devmesh_show_closed=1",
      });
      assert.ok(
        restartedWithHistory.body.includes(`href="/items/${ids.items[6]}"`),
        "Show closed reveals the closed decision after restart",
      );
      assert.match(
        restartedWithHistory.body,
        /<span data-fact="kind">Decision<\/span> <span data-fact="state"[^>]*><span class="badge badge-success" data-tone="success">Closed<\/span>/,
      );
      // The completed and closed work is still reachable in the record lists.
      const restartedAlpha = await send(app.url, { path: `/engagements/${ids.engagements[0]}` });
      assert.ok(!restartedAlpha.body.includes(`href="/tasks/${ids.tasks[2]}"`), "the done task stays behind Show done");
      assert.ok(!restartedAlpha.body.includes(`href="/items/${ids.items[2]}"`), "the closed blocker stays behind its switch");
      const restartedAlphaHistory = await send(app.url, {
        path: `/engagements/${ids.engagements[0]}`,
        cookie: "devmesh_show_done=1; devmesh_show_closed=1",
      });
      assert.match(restartedAlphaHistory.body, new RegExp(`href="/tasks/${ids.tasks[2]}"`));
      assert.match(restartedAlphaHistory.body, new RegExp(`href="/items/${ids.items[2]}"`));
      assert.match(restartedAlphaHistory.body, new RegExp(`href="/items/${ids.items[6]}"`));

      // The sibling client is still isolated in the main content after restart,
      // while the global navigation still links to it.
      const restartedOverviewMain = mainContentOf(overview.body).replace(
        /<section[^>]*data-start-timer-dialog[\s\S]*?<\/section>/g,
        "",
      );
      for (const marker of ["Other client", "Other meeting"]) {
        assert.ok(!restartedOverviewMain.includes(marker), marker);
      }
      assert.ok(overview.body.includes(escapeHtml("Other client")));
      const otherOverview = await send(app.url, { path: `/clients/${ids.otherClient}` });
      assert.match(otherOverview.body, new RegExp(`href="/meetings/${ids.otherMeeting}"`));
      assert.ok(!otherOverview.body.includes("Alpha kickoff"));
      assert.ok(!otherOverview.body.includes(`href="/items/${ids.items[0]}"`));
    } finally {
      await app.close();
    }
  });
});

describe("workspace ownership close lifecycle", () => {
  it("row 5: close drains an admitted write and the old store cannot release its successor", async () => {
    const dir = tempDir();
    let release: () => void = () => {};
    const paused = {
      convertToHtml: () =>
        new Promise<{ value: string }>((resolve) => {
          release = () => resolve({ value: "<p>Alice: Paused import.</p>" });
        }),
    };
    const old = await openTranscriptStore(dir, { docxParser: paused });
    const client = await old.store.createClient({ name: "Owner" });
    const engagement = await old.store.createEngagement({ clientId: client.id, name: "Eng" });
    let admittedDone = false;
    const admitted = old.importTranscript(
      { kind: "file", bytes: docxBytes(["Paused import."]), filename: "paused.docx" },
      {
        create: {
          clientId: client.id,
          engagementId: engagement.id,
          title: "Paused meeting",
          date: "2026-01-01",
        },
      },
    );
    admitted.then(
      () => {
        admittedDone = true;
      },
      () => {
        admittedDone = true;
      },
    );
    const closing = old.close();
    // The later write is refused immediately, while the admitted write is
    // still paused and close is waiting for it.
    await assert.rejects(
      old.importTranscript({ kind: "paste", text: "Later." }, { meetingId: "meeting-1" }),
      PersistenceError,
    );
    assert.equal(admittedDone, false, "the admitted write has not finished");
    await assert.rejects(openStore(dir), BusyStoreError, "close retains ownership while draining");
    release();
    await Promise.all([admitted, closing]);
    assert.equal(admittedDone, true);

    // The successor sees the admitted write and only that write; closing the
    // old store again returns its first outcome and never touches the successor.
    const successor = await openTranscriptStore(dir);
    try {
      assert.equal(successor.transcripts().length, 1, "the admitted import is committed");
      assert.equal(successor.store.snapshot().clients.length, 1, "the refused later write is absent");
      assert.equal(
        successor.store.snapshot().meetings.some((meeting) => meeting.title === "Paused meeting"),
        true,
      );
      await assert.rejects(openStore(dir), BusyStoreError, "the successor excludes another opener");
      await old.close();
      await assert.rejects(openStore(dir), BusyStoreError, "the old close leaves the successor owning");
      assert.equal(successor.transcripts().length, 1);
      await assert.rejects(old.store.createClient({ name: "Late" }), PersistenceError);
    } finally {
      await successor.close();
    }
    const last = await openStore(dir);
    await last.close();
  });

  it("keeps saves and originals in the acquired canonical folder after an alias redirect", async () => {
    const root = tempDir();
    const first = join(root, "first");
    const other = join(root, "other");
    mkdirSync(first, { recursive: true });
    mkdirSync(other, { recursive: true });
    const alias = join(root, "alias");
    symlinkSync(first, alias);

    const otherStore = await openStore(other);
    try {
      await otherStore.createClient({ name: "Other client" });
    } finally {
      await otherStore.close();
    }
    const otherBytes = readFileSync(join(other, "workspace.json"));

    const ts = await openTranscriptStore(alias);
    let firstSha: string | undefined;
    let secondSha: string | undefined;
    try {
      const client = await ts.store.createClient({ name: "Owner" });
      const engagement = await ts.store.createEngagement({ clientId: client.id, name: "Eng" });
      const firstImport = await ts.importTranscript(
        { kind: "file", bytes: new TextEncoder().encode("Alice: first synthetic original."), filename: "first.txt" },
        { create: { clientId: client.id, engagementId: engagement.id, title: "First meeting", date: "2026-01-01" } },
      );
      firstSha = firstImport.transcript.sources[0].originalSha256;
      assert.ok(firstSha !== undefined);
      assert.equal(existsSync(join(first, "originals", firstSha)), true, "the first original stayed in the first folder");

      // Redirect the alias after the store acquired the first folder.
      rmSync(alias);
      symlinkSync(other, alias);
      const secondImport = await ts.importTranscript(
        { kind: "file", bytes: new TextEncoder().encode("Bob: second synthetic original."), filename: "second.txt" },
        { create: { clientId: client.id, engagementId: engagement.id, title: "Second meeting", date: "2026-01-02" } },
      );
      secondSha = secondImport.transcript.sources[0].originalSha256;
      assert.ok(secondSha !== undefined);
    } finally {
      await ts.close();
    }

    assert.equal(existsSync(join(first, "originals", firstSha!)), true, "the first original remains");
    assert.equal(existsSync(join(first, "originals", secondSha!)), true, "the later original landed in the first folder");
    assert.equal(existsSync(join(other, "originals")), false, "the redirected alias target received no original");
    assert.deepEqual(readFileSync(join(other, "workspace.json")), otherBytes, "the redirected alias target is untouched");

    const reopened = await openStore(first);
    try {
      assert.equal(reopened.snapshot().transcripts?.length, 2, "both imports are in the first folder's document");
    } finally {
      await reopened.close();
    }
  });
});
