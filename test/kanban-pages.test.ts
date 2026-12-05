/**
 * Board pages and movement: the protected board views and the exact
 * `POST /tasks/:id/move` endpoint, exercised through the registered HTTP
 * routes against a real on-disk store over loopback.
 *
 * The suite follows the scope links all → client → engagement → project → all,
 * submits the rendered movement controls, checks the four columns (with their
 * explicit empty states and text-plus-class labels), escaping, scope-preserving
 * redirects and a restart, and covers the refusals: a correctable invalid
 * status, an invalid scope or a conflicting identity/scope assertion without a
 * write, a stale archived-scope submission, missing records, guard refusals and
 * a generic save-failure 500 with no success redirect. A save failure is
 * injected through the store's own file-system adapter, never by mocking a
 * module or changing the environment.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import {
  BOARD_STYLE,
  boardPath,
  kanbanRoutes,
  matchKanbanPath,
  renderBoard,
  routeForKanbanPattern,
} from "../src/kanban-pages.ts";
import { startServer } from "../src/server.ts";
import { openStore, type FileSystem, type Store } from "../src/store.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kanban-pages-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start a server over a real on-disk store, on an ephemeral port. */
async function running(directory = tempDir()): Promise<Running> {
  const store = await openStore(directory);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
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
  readonly host?: string;
  readonly contentType?: string;
  readonly form?: Record<string, string>;
}

/** Send a request to the running server over loopback HTTP. */
function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  // The canonical Host authority is set explicitly, so the same request is
  // sent on every platform.
  const headers: Record<string, string | number> = {
    host: options.host ?? url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = options.contentType ?? "application/x-www-form-urlencoded";
    headers.origin = options.origin ?? base;
  } else if (options.origin !== undefined) {
    headers.origin = options.origin;
  }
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

/** Install one fixed system clock for a test, restoring it afterwards. */
function withSystemClock(read: () => Date): () => void {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(read().getTime());
      else super(...(args as [number]));
    }

    static override now(): number {
      return read().getTime();
    }
  }
  globalThis.Date = FixedDate as unknown as DateConstructor;
  return () => {
    globalThis.Date = Real;
  };
}

/** A clock pinned at midday on 2026-07-01, so 2026-06-30 is literally yesterday. */
function fixedClock(): () => Date {
  return () => new Date(2026, 6, 1, 12, 0, 0);
}

/** Follow one redirect from the reply, returning the target's path. */
function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303);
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

/** The markup of one board lane, from its counted heading to the lane's end. */
function columnOf(body: string, heading: string): string {
  const at = body.search(new RegExp(`<h2>${escapeHtml(heading)} \\d+</h2>`));
  if (at < 0) return "";
  const start = body.lastIndexOf('<section class="board-column', at);
  const end = body.indexOf("</section>", at);
  return body.slice(start < 0 ? at : start, end < 0 ? undefined : end);
}

/** The closed `Task options` disclosure of one card. */
function optionsOf(card: string): string {
  const at = card.indexOf('<details class="card-options">');
  assert.ok(at >= 0, "the card offers one Task options disclosure");
  const end = card.indexOf("</details>", at);
  return card.slice(at, end < 0 ? undefined : end + "</details>".length);
}

/** One card's face: its title and facts, without the disclosed options. */
function faceOf(card: string): string {
  const at = card.indexOf('<details class="card-options">');
  return at < 0 ? card : card.slice(0, at);
}

/** The task ids linked from inside one board column body. */
function columnTaskIds(column: string): string[] {
  return [...column.matchAll(/href="\/tasks\/([^"/]+)"(?![^>]*\/edit)/g)].map((match) => match[1]);
}

/**
 * A full hierarchy: a client with an engagement and a project, plus another
 * client whose engagement and project stay empty, so sibling isolation is
 * observable.
 */
async function hierarchy(store: Store) {
  const client = await store.createClient({ name: "Acme <client>" });
  const otherClient = await store.createClient({ name: "Other" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const sibling = await store.createEngagement({ clientId: client.id, name: "Sibling" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Project <one>" });
  const secondProject = await store.createProject({ engagementId: engagement.id, name: "Second" });
  return { client, otherClient, engagement, sibling, project, secondProject };
}

// ---------------------------------------------------------------------------
// Path matching and pure helpers
// ---------------------------------------------------------------------------

describe("board paths", () => {
  it("matches the fixed board patterns and refuses everything else", () => {
    assert.deepEqual(matchKanbanPath("/kanban"), { pattern: "/kanban", id: "" });
    assert.deepEqual(matchKanbanPath("/clients/client-1/kanban"), { pattern: "/clients/:id/kanban", id: "client-1" });
    assert.deepEqual(matchKanbanPath("/engagements/e-1/kanban"), { pattern: "/engagements/:id/kanban", id: "e-1" });
    assert.deepEqual(matchKanbanPath("/projects/p-1/kanban"), { pattern: "/projects/:id/kanban", id: "p-1" });
    assert.deepEqual(matchKanbanPath("/tasks/t-1/move"), { pattern: "/tasks/:id/move", id: "t-1" });
    // The query string is not part of the match.
    assert.deepEqual(matchKanbanPath("/kanban?x=1"), { pattern: "/kanban", id: "" });
    for (const path of [
      "/kanban/",
      "/clients/new/kanban",
      "/clients//kanban",
      "/clients/kanban",
      "/tasks/new/move",
      "/tasks/t-1/edit",
      "/tasks/t-1/move/extra",
      "/items/t-1/move",
      "/meetings/t-1/move",
      "/projects/p-1/board",
    ]) {
      assert.equal(matchKanbanPath(path), null, path);
    }
  });

  it("builds the server path of each validated scope", () => {
    assert.equal(boardPath({ kind: "all" }), "/kanban");
    assert.equal(boardPath({ kind: "client", id: "client 1/a" }), "/clients/client%201%2Fa/kanban");
    assert.equal(boardPath({ kind: "engagement", id: "e-1" }), "/engagements/e-1/kanban");
    assert.equal(boardPath({ kind: "project", id: "p-1" }), "/projects/p-1/kanban");
  });

  it("reflows the columns and keeps the action buttons visible at every width", () => {
    // The four-column grid collapses to two and then one column on narrow
    // screens, and every move button stays full width, never hidden.
    assert.match(BOARD_STYLE, /\.board\{[^}]*grid-template-columns:repeat\(4,/);
    assert.match(BOARD_STYLE, /@media \(max-width:1000px\)\{\.board\{grid-template-columns:repeat\(2,/);
    assert.match(BOARD_STYLE, /@media \(max-width:560px\)\{\.board\{grid-template-columns:minmax\(0,1fr\)\}\}/);
    assert.match(BOARD_STYLE, /\.move-form button\{[^}]*width:100%/);
    assert.doesNotMatch(BOARD_STYLE, /display:none/);
  });

  it("renders the four counted lanes and one closed picker for an empty workspace", () => {
    const page = renderBoard(
      { clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] },
      { kind: "all" },
    );
    // Each lane names its own status in words and its count, and nothing else.
    for (const [heading, className] of [
      ["Open 0", "column-open"],
      ["In progress 0", "column-in_progress"],
      ["Waiting 0", "column-waiting"],
      ["Done 0", "column-done"],
    ] as const) {
      assert.ok(page.html.includes(`<h2>${heading}</h2>`), heading);
      assert.ok(page.html.includes(`class="board-column ${className}"`), className);
    }
    // An empty lane is its header alone: no empty sentence, no creation action.
    assert.doesNotMatch(page.html, /empty-state|column-context|No actionable tasks/);
    // The picker is closed and names the board's own scope, with the grouped
    // navigation inside it.
    assert.match(page.html, /<details class="board-scope"><summary>Scope: All work<\/summary>/);
    assert.match(page.html, /aria-label="Board scopes"/);
    assert.match(page.html, /<a href="\/kanban" aria-current="page" class="ui-link">All work<\/a>/);
  });
});

// ---------------------------------------------------------------------------
// HTTP: navigating and moving
// ---------------------------------------------------------------------------

describe("board pages over HTTP", () => {
  it("shows linked cards with their fields and every scope link", async () => {
    // The board reads the local reference day itself, so the card's exact date
    // and its Overdue expectation are pinned to one deterministic clock and the
    // real clock is restored afterwards.
    const restore = withSystemClock(fixedClock());
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const base = { clientId: h.client.id, engagementId: h.engagement.id };
      const open = await server.store.createTask({
        ...base,
        title: "Open <task>",
        priority: "high",
        owner: "Ada",
        dueDate: "2026-06-30",
      });
      const waiting = await server.store.createTask({ ...base, title: "Waiting task", status: "waiting", owner: "" });
      const done = await server.store.createTask({
        ...base,
        projectId: h.project.id,
        title: "Done task",
        status: "done",
      });
      const inProgress = await server.store.createTask({ ...base, title: "Progress", status: "in_progress" });

      const reply = await send(server.origin, { path: "/kanban" });
      assert.equal(reply.status, 200);
      assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
      // The board's responsive stylesheet is inline (the CSP forbids external
      // assets) and reflows the columns without hiding any action.
      assert.ok(reply.body.includes(BOARD_STYLE));
      assert.match(reply.body, /@media \(max-width:560px\)\{\.board\{grid-template-columns:minmax\(0,1fr\)\}\}/);
      assert.ok(!reply.body.includes("<script"));

      // Each task is in exactly one counted lane, linked from its title.
      assert.deepEqual(columnTaskIds(columnOf(reply.body, "Open")), [open.id]);
      assert.deepEqual(columnTaskIds(columnOf(reply.body, "In progress")), [inProgress.id]);
      assert.deepEqual(columnTaskIds(columnOf(reply.body, "Waiting")), [waiting.id]);
      assert.deepEqual(columnTaskIds(columnOf(reply.body, "Done")), [done.id]);
      // The shell supplies one Kanban page heading.
      assert.ok(reply.body.includes("<h1>Kanban</h1>"));

      // The open card's face shows the title, the plain priority, the owner and
      // the readable date with its attention badge, all escaped. Status is the
      // lane heading, so the face repeats none of it.
      const openColumn = columnOf(reply.body, "Open");
      const face = faceOf(openColumn);
      assert.ok(face.includes(escapeHtml("Open <task>")));
      assert.ok(!face.includes("<task>"));
      assert.match(face, /<p class="card-facts"><span class="card-priority">High<\/span><span class="card-owner">Ada<\/span><span class="card-date"><time datetime="2026-06-30">Tue 30 Jun 2026<\/time> <span class="badge badge-danger" data-tone="danger">Overdue<\/span><\/span><\/p>/);
      assert.doesNotMatch(face, /<dl|<dt>|<select|<form|badge-info/, "the closed face carries no table, status badge, select or form");
      // The ancestry and the form sit in the one closed Task options disclosure.
      const options = optionsOf(openColumn);
      assert.match(options, /<details class="card-options"><summary>Task options<\/summary>/);
      assert.match(options, new RegExp(`<dt>Client</dt><dd><a href="/clients/${h.client.id}" class="ui-link">Acme &lt;client&gt;</a></dd>`));
      assert.match(options, new RegExp(`<dt>Engagement</dt><dd><a href="/engagements/${h.engagement.id}" class="ui-link">Delivery</a></dd>`));
      assert.match(options, /<dt>Project<\/dt><dd><em>\(no project\)<\/em><\/dd>/);
      assert.match(options, /<dt>Owner<\/dt><dd>Ada<\/dd>/);
      assert.match(options, /<dt>Due date<\/dt><dd><time datetime="2026-06-30">Tue 30 Jun 2026<\/time> <span class="badge badge-danger" data-tone="danger">Overdue<\/span><\/dd>/);
      assert.doesNotMatch(face, /Draft/);
      // The waiting task's closed face omits the owner entirely and its options
      // identify the owner as unset.
      const waitingFace = faceOf(columnOf(reply.body, "Waiting"));
      assert.doesNotMatch(waitingFace, /card-owner/);
      assert.match(optionsOf(columnOf(reply.body, "Waiting")), /<dt>Owner<\/dt><dd><em>\(none\)<\/em><\/dd>/);
      // The project task names its actual project inside its options.
      assert.match(optionsOf(columnOf(reply.body, "Done")), new RegExp(`href="/projects/${h.project.id}" class="ui-link">Project &lt;one&gt;</a>`));

      // The move forms post to each task's own endpoint with the validated scope
      // and current identity as assertions, and one card discloses one form.
      const moveForm =
        /<form class="move-form" method="post" aria-labelledby="[^"]+" action="\/tasks\/[^"]+\/move">([\s\S]*?)<button/.exec(options);
      assert.ok(moveForm !== null);
      const form = parseForm(options);
      assert.equal(form.action, `/tasks/${open.id}/move`);
      assert.equal(form.controls.get("status"), "open");
      assert.equal(form.controls.get("scopeKind"), "all");
      assert.equal(form.controls.get("scopeId"), "");
      assert.equal(form.controls.get("id"), open.id);
      assert.equal(form.controls.get("clientId"), h.client.id);
      assert.equal(form.controls.get("engagementId"), h.engagement.id);
      assert.equal(form.controls.get("projectId"), "");
      // The button is a native submit control with a text label, and the
      // status select offers every board status with the card's own selected.
      assert.match(options, /<button type="submit">Move<\/button>/);
      assert.match(
        options,
        /<select id="field-status-[^"]+" name="status"><option value="open" selected>Open<\/option>/,
      );
      for (const value of ["in_progress", "waiting", "done"]) {
        assert.match(options, new RegExp(`<option value="${value}">`), value);
      }

      // The scope picker offers all → client → engagement → project inside main.
      assert.match(reply.body, /<details class="board-scope"><summary>Scope: All work<\/summary><nav class="scope-nav" aria-label="Board scopes">/);
      assert.match(reply.body, /<a href="\/clients\/[^"]+\/kanban" class="ui-link">Acme &lt;client&gt;<\/a>/);
      assert.match(reply.body, /<a href="\/engagements\/[^"]+\/kanban" class="ui-link">Delivery<\/a>/);
      assert.match(reply.body, new RegExp(`<a href="/projects/${h.project.id}/kanban" class="ui-link">Project &lt;one&gt; \\(Delivery\\)</a>`));
      assert.match(reply.body, /<a href="\/clients\/[^"]+\/kanban" class="ui-link">Other<\/a>/);
      // The board toolbar holds one picker and one scope-wide Add task.
      assert.match(reply.body, /<div class="board-toolbar"><details class="board-scope">[\s\S]*?<\/details><p><a href="\/new\/task" class="action-secondary ui-link">Add task<\/a><\/p><\/div>\n<div class="board"/);
    } finally {
      await server.close();
      restore();
    }
  });

  it("offers one closed picker whose grouped navigation names every real scope once", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      // Same-named records stay distinct, and one archived sibling must not be
      // offered as a choice.
      const twinA = await server.store.createEngagement({ clientId: h.client.id, name: "Same name" });
      const twinB = await server.store.createEngagement({ clientId: h.otherClient.id, name: "Same name" });
      await server.store.setArchived("engagement", h.sibling.id, true);
      const body = (await send(server.origin, { path: "/kanban" })).body;
      const main = body.slice(body.indexOf('<main id="main">'));
      // Exactly one closed picker in main, and no choice list on initial display.
      assert.equal((main.match(/<details class="board-scope">/g) ?? []).length, 1);
      assert.doesNotMatch(main, /<details class="board-scope" open/);
      assert.match(main, /<summary>Scope: All work<\/summary><nav class="scope-nav" aria-label="Board scopes">/);
      // One named navigation, grouped by kind in order, records in stored order.
      assert.equal((main.match(/aria-label="Board scopes"/g) ?? []).length, 1);
      assert.deepEqual(
        [...main.matchAll(/<h3>([^<]+)<\/h3>/g)].map((match) => unescapeHtml(match[1])),
        ["All work", "Clients", "Engagements", "Projects"],
      );
      const hrefs = [...main.matchAll(/<a href="([^"]+)"[^>]*class="ui-link">/g)].map((match) => unescapeHtml(match[1]));
      assert.deepEqual(hrefs, [
        "/kanban",
        `/clients/${h.client.id}/kanban`,
        `/clients/${h.otherClient.id}/kanban`,
        `/engagements/${h.engagement.id}/kanban`,
        `/engagements/${twinA.id}/kanban`,
        `/engagements/${twinB.id}/kanban`,
        `/projects/${h.project.id}/kanban`,
        `/projects/${h.secondProject.id}/kanban`,
      ]);
      // The archived sibling is not offered; the names are escaped and the
      // project labels carry their engagement.
      assert.ok(!hrefs.includes(`/engagements/${h.sibling.id}/kanban`), "the archived choice is absent");
      assert.match(main, /class="ui-link">Acme &lt;client&gt;<\/a>/);
      assert.match(main, new RegExp(`class="ui-link">Project &lt;one&gt; \\(Delivery\\)<\/a>`));
      // Only the matching offered choice is current.
      assert.equal((main.match(/aria-current="page"/g) ?? []).length, 1);
      assert.match(main, /<a href="\/kanban" aria-current="page" class="ui-link">All work<\/a>/);
      // The toolbar precedes the four counted lanes.
      assert.match(main, /<div class="board-toolbar">[\s\S]*?<\/div>\s*<div class="board" role="group" aria-label="Kanban board">/);
      const grid = main.slice(main.indexOf('<div class="board" role="group"'));
      assert.deepEqual(
        [...grid.matchAll(/<h2>([^<]+)<\/h2>/g)].map((match) => unescapeHtml(match[1])),
        ["Open 0", "In progress 0", "Waiting 0", "Done 0"],
      );
    } finally {
      await server.close();
    }
  });

  it("encodes a raw scope id once in the picker and every Add destination", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Odd <name>" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "E" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "P" });
      // A record whose id needs encoding in a path segment.
      const odd = await server.store.createEngagement({ clientId: client.id, name: "Odd & co" });
      assert.ok(odd.id !== "");
      const body = (await send(server.origin, { path: `/engagements/${encodeURIComponent(odd.id)}/kanban` })).body;
      assert.ok(body.includes("<h1>Kanban</h1>"));
      assert.ok(body.includes("<summary>Scope: Engagement \u00b7 Odd &amp; co</summary>"));
      assert.match(
        body,
        new RegExp(`<p><a href="/engagements/${encodeURIComponent(odd.id)}/tasks/new" class="action-secondary ui-link">Add task</a></p>`),
      );
      void project;
    } finally {
      await server.close();
    }
  });

  it("follows the scope links all → client → engagement → project → all", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const base = { clientId: h.client.id, engagementId: h.engagement.id };
      const engagementOnly = await server.store.createTask({ ...base, title: "Engagement-only task" });
      const projectTask = await server.store.createTask({ ...base, projectId: h.project.id, title: "Project task" });
      const siblingTask = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.sibling.id,
        title: "Sibling task",
      });

      // From the whole board a test follows a rendered scope link, never a
      // guessed path: read the client link's href and request it.
      const all = await send(server.origin, { path: "/kanban" });
      const clientHref = new RegExp(`href="(/clients/${h.client.id}/kanban)"`).exec(all.body)?.[1];
      assert.ok(clientHref !== undefined);
      const clientBoard = await send(server.origin, { path: clientHref });
      assert.equal(clientBoard.status, 200);
      // The shell's one heading is Kanban; the picker names the board's scope.
      assert.ok(clientBoard.body.includes("<h1>Kanban</h1>"));
      assert.ok(clientBoard.body.includes("<summary>Scope: Client \u00b7 Acme &lt;client&gt;</summary>"));
      // The single Add task destination is the client's own creation form.
      assert.match(
        clientBoard.body,
        new RegExp(`<p><a href="/new/task\\?client=${h.client.id}" class="action-secondary ui-link">Add task</a></p>`),
      );
      // A client board includes all its engagements' work.
      assert.deepEqual(
        columnTaskIds(clientBoard.body).sort(),
        [engagementOnly.id, projectTask.id, siblingTask.id].sort(),
      );

      const engagementHref = new RegExp(`href="(/engagements/${h.engagement.id}/kanban)"`).exec(clientBoard.body)?.[1];
      assert.ok(engagementHref !== undefined);
      const engagementBoard = await send(server.origin, { path: engagementHref });
      assert.equal(engagementBoard.status, 200);
      assert.ok(engagementBoard.body.includes("<h1>Kanban</h1>"));
      assert.ok(engagementBoard.body.includes("<summary>Scope: Engagement \u00b7 Delivery</summary>"));
      assert.match(
        engagementBoard.body,
        new RegExp(`<p><a href="/engagements/${h.engagement.id}/tasks/new" class="action-secondary ui-link">Add task</a></p>`),
      );
      // An engagement board includes engagement-only and project work, but no
      // sibling engagement's work.
      assert.deepEqual(
        columnTaskIds(engagementBoard.body).sort(),
        [engagementOnly.id, projectTask.id].sort(),
      );
      assert.ok(!engagementBoard.body.includes("Sibling task"));

      const projectHref = new RegExp(`href="(/projects/${h.project.id}/kanban)"`).exec(engagementBoard.body)?.[1];
      assert.ok(projectHref !== undefined);
      const projectBoard = await send(server.origin, { path: projectHref });
      assert.equal(projectBoard.status, 200);
      assert.ok(projectBoard.body.includes("<h1>Kanban</h1>"));
      assert.ok(projectBoard.body.includes("<summary>Scope: Project \u00b7 Project &lt;one&gt;</summary>"));
      assert.match(
        projectBoard.body,
        new RegExp(`<p><a href="/projects/${h.project.id}/tasks/new" class="action-secondary ui-link">Add task</a></p>`),
      );
      // A project board includes only the project's own tasks.
      assert.deepEqual(columnTaskIds(projectBoard.body), [projectTask.id]);
      assert.ok(!projectBoard.body.includes("Engagement-only task"));

      // Every board's scope navigation links back to the whole board.
      const backHref = new RegExp(`href="(/kanban)"`).exec(projectBoard.body)?.[1];
      assert.equal(backHref, "/kanban");
      const back = await send(server.origin, { path: backHref as string });
      assert.equal(back.status, 200);
      assert.deepEqual(
        columnTaskIds(back.body).sort(),
        [engagementOnly.id, projectTask.id, siblingTask.id].sort(),
      );
    } finally {
      await server.close();
    }
  });

  it("offers a keyboard-native status select on each card and moves through it", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Keyboard",
        status: "open",
      });
      const board = await send(server.origin, { path: "/kanban" });
      const form = parseForm(optionsOf(columnOf(board.body, "Open")));
      // The rendered control is a native select on the card's own status.
      assert.equal(form.controls.get("status"), "open");
      // Submit it unchanged: a movement to the status the card already holds
      // is still offered and redirects without any other edit.
      const sameReply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(sameReply.status, 303);
      assert.equal(redirectTarget(sameReply), "/kanban");
      const stillOpen = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id);
      assert.ok(stillOpen !== undefined);
      assert.equal(stillOpen.status, "open");

      // Choosing a different status through the same rendered select moves it.
      form.controls.set("status", "waiting");
      const movedReply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(movedReply.status, 303);
      assert.equal(redirectTarget(movedReply), "/kanban");
      const moved = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id);
      assert.ok(moved !== undefined);
      assert.equal(moved.status, "waiting");
      const after = await send(server.origin, { path: "/kanban" });
      assert.deepEqual(columnTaskIds(columnOf(after.body, "Waiting")), [task.id]);
      // The waiting card's rendered select shows the new status selected.
      assert.match(columnOf(after.body, "Waiting"), /<option value="waiting" selected>/);
    } finally {
      await server.close();
    }
  });

  it("moves a card through the rendered controls and redirects to the validated scope", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Move me",
        status: "open",
      });
      const board = await send(server.origin, { path: "/kanban" });
      const form = parseForm(optionsOf(columnOf(board.body, "Open")));
      // The rendered form shows the card's own status; the movement submits a
      // different one through the status select a browser would submit.
      assert.equal(form.controls.get("status"), "open");
      form.controls.set("status", "in_progress");
      // A stray field is ignored: it is never an edit.
      const reply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: { ...Object.fromEntries(form.controls), title: "Edited title", owner: "Mallory" },
      });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), "/kanban");
      const stored = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id)!;
      assert.equal(stored.status, "in_progress");
      // The other fields were not edited.
      assert.equal(stored.title, "Move me");
      assert.equal(stored.owner, "");
      // The in-progress column now holds the task.
      const after = await send(server.origin, { path: "/kanban" });
      assert.deepEqual(columnTaskIds(columnOf(after.body, "In progress")), [task.id]);
      assert.deepEqual(columnTaskIds(columnOf(after.body, "Open")), []);
    } finally {
      await server.close();
    }
  });

  it("preserves the narrowed scope in the redirect and the board", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Project task",
      });
      const board = await send(server.origin, { path: `/projects/${h.project.id}/kanban` });
      const form = parseForm(optionsOf(columnOf(board.body, "Open")));
      assert.equal(form.controls.get("scopeKind"), "project");
      assert.equal(form.controls.get("scopeId"), h.project.id);
      assert.equal(form.controls.get("status"), "open");
      form.controls.set("status", "done");
      const reply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), `/projects/${h.project.id}/kanban`);
      const after = await send(server.origin, { path: redirectTarget(reply) });
      assert.deepEqual(columnTaskIds(columnOf(after.body, "Done")), [task.id]);
    } finally {
      await server.close();
    }
  });

  it("refuses a submitted return URL and redirects only to the server-built scope", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "No return URL",
      });
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: {
          status: "done",
          scopeKind: "client",
          scopeId: h.client.id,
          id: task.id,
          returnUrl: "https://evil.example/",
          next: "//evil.example",
        },
      });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), `/clients/${h.client.id}/kanban`);
    } finally {
      await server.close();
    }
  });

  it("keeps the board working across a restart", async () => {
    const dir = tempDir();
    const first = await running(dir);
    let taskId: string;
    try {
      const h = await hierarchy(first.store);
      taskId = (await first.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Survives",
        status: "waiting",
      })).id;
      const board = await send(first.origin, { path: "/kanban" });
      assert.deepEqual(columnTaskIds(columnOf(board.body, "Waiting")), [taskId]);
    } finally {
      await first.close();
    }
    const second = await running(dir);
    try {
      const board = await send(second.origin, { path: "/kanban" });
      assert.equal(board.status, 200);
      assert.deepEqual(columnTaskIds(columnOf(board.body, "Waiting")), [taskId]);
    } finally {
      await second.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe("board movement refusals", () => {
  it("returns a correctable invalid-status FormError retaining status and scope", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Status test",
        status: "open",
      });
      const before = JSON.stringify(server.store.snapshot());
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: {
          status: "paused",
          scopeKind: "engagement",
          scopeId: h.engagement.id,
          id: task.id,
          clientId: h.client.id,
          engagementId: h.engagement.id,
          projectId: "",
        },
      });
      assert.equal(reply.status, 400);
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.match(reply.body, /role="alert"/);
      // The refusal reads as the user's own instruction, not the raw validator
      // sentence: one alert names the corrected status problem in one list entry.
      assert.match(reply.body, /<div role="alert"><ul><li>Choose a valid status<\/li><\/ul><\/div>/);
      assert.doesNotMatch(reply.body, /must be one of open/);
      // The submitted status and the validated scope are kept on the form.
      assert.match(reply.body, /<option value="paused" selected>paused \(not a valid choice\)<\/option>/);
      const form = parseForm(reply.body);
      assert.equal(form.action, `/tasks/${task.id}/move`);
      assert.equal(form.controls.get("status"), "paused");
      assert.equal(form.controls.get("scopeKind"), "engagement");
      assert.equal(form.controls.get("scopeId"), h.engagement.id);
      // The status select is the one marked control.
      assert.equal((reply.body.match(/aria-invalid="true"/g) ?? []).length, 1);
      assert.match(reply.body, /<select[^>]*\sid="field-status"[^>]*\saria-invalid="true"/);
      // Nothing was written.
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // A conflicting assertion alongside an invalid status is refused as a
      // plain 400 with no write, never turned into a correctable form: the
      // identity is checked before any correction is rendered.
      for (const extra of [
        { id: "task-999" },
        { clientId: h.otherClient.id },
        { projectId: h.secondProject.id },
      ] as Record<string, string>[]) {
        const conflict = await send(server.origin, {
          method: "POST",
          path: `/tasks/${task.id}/move`,
          form: { status: "paused", scopeKind: "all", scopeId: "", ...extra },
        });
        assert.equal(conflict.status, 400, JSON.stringify(extra));
        assert.equal(conflict.headers.location, undefined, JSON.stringify(extra));
        assert.doesNotMatch(conflict.body, /role="alert"/, JSON.stringify(extra));
      }
      // A task outside the submitted scope alongside an invalid status is also
      // a plain 400 with no write.
      const outside = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: { status: "paused", scopeKind: "project", scopeId: h.secondProject.id },
      });
      assert.equal(outside.status, 400);
      assert.equal(outside.headers.location, undefined);
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // A corrected resubmission of the kept form saves and redirects to the
      // retained scope.
      form.controls.set("status", "waiting");
      const corrected = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(corrected.status, 303);
      assert.equal(redirectTarget(corrected), `/engagements/${h.engagement.id}/kanban`);
      assert.equal(server.store.snapshot().tasks.find((c) => c.id === task.id)!.status, "waiting");
    } finally {
      await server.close();
    }
  });

  it("corrects an invalid status resubmitted with omitted identity assertions", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Optional assertions",
        status: "open",
      });
      // The rendered card form carries assertions; dropping some or all keeps
      // them optional in the submission, as the interface says they are.
      const rendered = parseForm(optionsOf(columnOf((await send(server.origin, { path: "/kanban" })).body, "Open")));
      const submissions: Record<string, string>[] = [
        { status: "paused", scopeKind: "all", scopeId: "" },
        { status: "paused", scopeKind: "all", scopeId: "", id: task.id },
        {
          status: "paused",
          scopeKind: "engagement",
          scopeId: h.engagement.id,
          clientId: h.client.id,
          engagementId: h.engagement.id,
        },
      ];
      for (const form of submissions) {
        const before = JSON.stringify(server.store.snapshot());
        const reply = await send(server.origin, { method: "POST", path: rendered.action, form });
        assert.equal(reply.status, 400, JSON.stringify(form));
        assert.match(reply.body, /role="alert"/, JSON.stringify(form));
        // The corrected form keeps the invalid status and the validated scope.
        const correction = parseForm(reply.body);
        assert.equal(correction.controls.get("status"), "paused", JSON.stringify(form));
        assert.equal(correction.controls.get("scopeKind"), form["scopeKind"], JSON.stringify(form));
        assert.equal(correction.controls.get("scopeId"), form["scopeId"], JSON.stringify(form));
        // It renders only the assertions that were submitted, never a blank one.
        for (const key of ["id", "clientId", "engagementId", "projectId"] as const) {
          assert.equal(correction.controls.get(key), form[key], `${key} ${JSON.stringify(form)}`);
        }
        assert.deepEqual([...correction.controls.keys()].sort(), Object.keys(form).sort(), JSON.stringify(form));
        assert.equal(JSON.stringify(server.store.snapshot()), before, JSON.stringify(form));

        // Correcting the status and resubmitting that very form now succeeds
        // and redirects to the retained scope: assertions are never invented.
        correction.controls.set("status", "in_progress");
        const corrected = await send(server.origin, {
          method: "POST",
          path: correction.action,
          form: Object.fromEntries(correction.controls),
        });
        assert.equal(corrected.status, 303, JSON.stringify(form));
        assert.equal(
          redirectTarget(corrected),
          form["scopeKind"] === "all" ? "/kanban" : `/engagements/${h.engagement.id}/kanban`,
          JSON.stringify(form),
        );
        assert.equal(
          server.store.snapshot().tasks.find((candidate) => candidate.id === task.id)!.status,
          "in_progress",
        );
        // Put it back so the next submission starts from the same state.
        const back = await send(server.origin, {
          method: "POST",
          path: rendered.action,
          form: { status: "open", scopeKind: "all", scopeId: "", id: task.id },
        });
        assert.equal(back.status, 303);
      }
    } finally {
      await server.close();
    }
  });

  it("refuses an invalid scope with 400 and no write", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "T" });
      const before = JSON.stringify(server.store.snapshot());
      for (const form of [
        { status: "done", scopeKind: "team", scopeId: "" },
        { status: "done", scopeKind: "all", scopeId: h.client.id },
        { status: "done", scopeKind: "client", scopeId: "" },
        { status: "done", scopeKind: "client", scopeId: "client-999" },
        { status: "done", scopeKind: "engagement", scopeId: "engagement-999" },
        { status: "done", scopeKind: "project", scopeId: "project-999" },
        { status: "done", scopeKind: "", scopeId: "" },
      ]) {
        const reply = await send(server.origin, {
          method: "POST",
          path: `/tasks/${task.id}/move`,
          form: { ...form, id: task.id },
        });
        assert.equal(reply.status, 400, JSON.stringify(form));
        // A plain-text refusal, not a success redirect.
        assert.equal(reply.headers.location, undefined, JSON.stringify(form));
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("refuses conflicting identity or scope assertions with 400 and no write", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Assert",
      });
      const before = JSON.stringify(server.store.snapshot());
      const cases: Record<string, string>[] = [
        { id: "task-999" },
        { clientId: h.otherClient.id },
        { engagementId: h.sibling.id },
        { projectId: h.secondProject.id },
        { projectId: "" },
      ];
      for (const extra of cases) {
        const reply = await send(server.origin, {
          method: "POST",
          path: `/tasks/${task.id}/move`,
          form: { status: "done", scopeKind: "all", scopeId: "", ...extra },
        });
        assert.equal(reply.status, 400, JSON.stringify(extra));
        assert.equal(reply.headers.location, undefined, JSON.stringify(extra));
      }
      // The task is outside a sibling project's scope: refused.
      const outside = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: { status: "done", scopeKind: "project", scopeId: h.secondProject.id },
      });
      assert.equal(outside.status, 400);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("refuses a malformed or unknown URL id as 404", async () => {
    const server = await running();
    try {
      await hierarchy(server.store);
      const before = JSON.stringify(server.store.snapshot());
      for (const path of [
        "/clients/client-999/kanban",
        "/engagements/engagement-999/kanban",
        "/projects/project-999/kanban",
        "/clients/%E0%A4%A/kanban",
        "/engagements/%ZZ/kanban",
      ]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 404, path);
      }
      for (const path of ["/tasks/task-999/move", "/tasks/%E0%A4%A/move"]) {
        const reply = await send(server.origin, {
          method: "POST",
          path,
          form: { status: "done", scopeKind: "all", scopeId: "" },
        });
        assert.equal(reply.status, 404, path);
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("keeps guard refusals before any handler runs", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Guarded" });
      const before = JSON.stringify(server.store.snapshot());
      // Wrong methods: board pages are GET-only, movement is POST-only.
      assert.equal((await send(server.origin, { method: "POST", path: "/kanban", form: {} })).status, 405);
      assert.equal((await send(server.origin, { method: "POST", path: `/clients/${h.client.id}/kanban`, form: {} })).status, 405);
      assert.equal((await send(server.origin, { path: `/tasks/${task.id}/move` })).status, 405);
      // A foreign Origin is refused (403) before any handler runs.
      const foreign = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        origin: "https://evil.example",
        form: { status: "done", scopeKind: "all", scopeId: "" },
      });
      assert.equal(foreign.status, 403);
      // A foreign Host is refused.
      assert.equal((await send(server.origin, { path: "/kanban", host: "evil.example" })).status, 403);
      // An unsupported content type is refused.
      const wrongType = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        contentType: "application/json",
        form: { status: "done", scopeKind: "all", scopeId: "" },
      });
      assert.equal(wrongType.status, 415);
      // An oversized body is refused.
      const huge = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: { status: "done", scopeKind: "all", scopeId: "", padding: "x".repeat(20 * 1024) },
      });
      assert.equal(huge.status, 413);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("returns a generic 500 on save failure with no success redirect", async () => {
    const dir = tempDir();
    const setup = await openStore(dir);
    let taskId: string;
    try {
      const h = await hierarchy(setup);
      taskId = (await setup.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Fragile" })).id;
    } finally {
      await setup.close();
    }
    const failingRename: Partial<FileSystem> = {
      renameSync: () => {
        const error = new Error("rename refused") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      },
    };
    const store = await openStore(dir, { fs: failingRename });
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${taskId}/move`,
        form: { status: "done", scopeKind: "all", scopeId: "" },
      });
      assert.equal(reply.status, 500);
      assert.equal(reply.headers.location, undefined, "no success redirect");
      assert.ok(!reply.body.includes("rename refused"), "the 500 is generic");
      // The committed memory still shows the task open: the failed save never
      // published the new status.
      assert.equal(store.snapshot().tasks.find((task) => task.id === taskId)!.status, "open");
    } finally {
      await server.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Archives and stale submissions
// ---------------------------------------------------------------------------

describe("board archives", () => {
  it("keeps an archived scope's board usable with a notice and an empty board", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Hidden",
      });
      await server.store.setArchived("project", h.project.id, true);
      const reply = await send(server.origin, { path: `/projects/${h.project.id}/kanban` });
      assert.equal(reply.status, 200);
      assert.ok(reply.body.includes("This record is archived"), "archive notice shown");
      assert.ok(reply.body.includes("stays editable"));
      // The board is empty: the archived task is hidden with its scope.
      assert.deepEqual(columnTaskIds(reply.body), []);
      // The archived project is left out of the scope navigation, but the
      // project's own board URL stays reachable.
      assert.doesNotMatch(reply.body, new RegExp(`href="/projects/${h.project.id}/kanban"`));
      // Read the current stored task: the board never wrote anything.
      const stored = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id);
      assert.ok(stored !== undefined);
      assert.equal(stored.status, "open");
      assert.equal(stored.archived ?? false, false);
      assert.equal(stored.title, "Hidden");
    } finally {
      await server.close();
    }
  });

  it("moves an archived task from a stale submission while the redirected board hides it", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Archived task",
        status: "open",
      });
      // The stale form was rendered before the archive; its assertions are the
      // record's own identity, so they still match the archived record.
      const staleForm = {
        status: "done",
        scopeKind: "all",
        scopeId: "",
        id: task.id,
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: "",
      };
      await server.store.setArchived("task", task.id, true);
      const reply = await send(server.origin, { method: "POST", path: `/tasks/${task.id}/move`, form: staleForm });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), "/kanban");
      const stored = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id)!;
      assert.equal(stored.status, "done");
      assert.equal(stored.archived, true, "the move keeps the flag");
      // The redirected board still hides the archived task.
      const board = await send(server.origin, { path: "/kanban" });
      assert.deepEqual(columnTaskIds(columnOf(board.body, "Done")), []);
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Navigation links
// ---------------------------------------------------------------------------

describe("board navigation", () => {
  it("adds the global Kanban link to every application page", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      for (const path of ["/", "/clients", `/clients/${h.client.id}`, `/engagements/${h.engagement.id}`]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        assert.match(reply.body, /<li><a href="\/kanban" class="ui-link">Kanban<\/a><\/li>/, `${path} links to Kanban`);
      }
    } finally {
      await server.close();
    }
  });

  it("links the hierarchy pages to their boards", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const client = await send(server.origin, { path: `/clients/${h.client.id}` });
      assert.match(client.body, new RegExp(`href="/clients/${h.client.id}/kanban" class="ui-link">Client board</a>`));
      const engagement = await send(server.origin, { path: `/engagements/${h.engagement.id}` });
      assert.match(engagement.body, new RegExp(`href="/engagements/${h.engagement.id}/kanban" class="ui-link">Engagement board</a>`));
      const project = await send(server.origin, { path: `/projects/${h.project.id}` });
      assert.match(project.body, new RegExp(`href="/projects/${h.project.id}/kanban" class="ui-link">Project board</a>`));
    } finally {
      await server.close();
    }
  });

  it("includes a waiting task in the client's current-task section and in counts", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const waiting = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Waiting work",
        status: "waiting",
      });
      const overview = await send(server.origin, { path: `/clients/${h.client.id}` });
      assert.equal(overview.status, 200);
      const heading = "Current tasks";
      const start = overview.body.indexOf(`<h2>${escapeHtml(heading)}</h2>`);
      assert.ok(start >= 0, "the section heading is present");
      const section = overview.body.slice(start, overview.body.indexOf("</section>", start));
      assert.match(section, new RegExp(`href="/tasks/${waiting.id}"`));
      // The engagement tally includes the waiting task exactly once.
      assert.match(overview.body, /<li>1 waiting task<\/li>/);
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Route table wiring (no store writes)
// ---------------------------------------------------------------------------

describe("board route table", () => {
  it("exposes a GET board and a POST move route and routes them by method", async () => {
    const store = await openStore(tempDir());
    try {
      const table = kanbanRoutes(store);
      for (const pattern of ["/kanban", "/clients/:id/kanban", "/engagements/:id/kanban", "/projects/:id/kanban"] as const) {
        assert.equal(routeForKanbanPattern(table, pattern, "GET")?.method, "GET", pattern);
        assert.equal(routeForKanbanPattern(table, pattern, "POST"), undefined, pattern);
      }
      // The move route is POST-only.
      assert.equal(routeForKanbanPattern(table, "/tasks/:id/move", "GET"), undefined);
      assert.equal(routeForKanbanPattern(table, "/tasks/:id/move", "POST")?.method, "POST");
    } finally {
      await store.close();
    }
  });
});
