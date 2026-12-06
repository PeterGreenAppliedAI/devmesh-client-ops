/**
 * The application frame: the product header with its one New… disclosure, the
 * two primary navigation presentations, the separate active-client shortcuts
 * and the path-derived current destination.
 *
 * Every test runs against the registered loopback server over a temporary
 * on-disk store, parses the rendered landmarks and follows the hrefs the page
 * itself emitted, so a missing or dead destination fails here rather than in a
 * browser.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PAGE_HEADERS, escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor, renderLayoutDocument } from "../src/layout.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { sourcePageHref } from "../src/transcript-source-pages.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { UI_STYLE } from "../src/ui-style.ts";

const roots: string[] = [];
const HERE = dirname(fileURLToPath(import.meta.url));
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "app-frame-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function running(): Promise<Running> {
  const store = await openStore(tempDir());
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
  readonly form?: Record<string, string>;
}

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
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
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

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** One link: its escaped-then-unescaped href, its label and its current attribute. */
interface Link {
  readonly href: string;
  readonly label: string;
  readonly current: string;
}

const LINK = /<a href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g;
/** Every decorative SVG a link or summary may carry before its visible text. */
const DECORATION = /<svg[\s\S]*?<\/svg>/g;

/** The visible text of one control: its markup with every decorative SVG removed. */
function textOf(inner: string): string {
  return inner.replace(DECORATION, "").replace(/<[^>]*>/g, "").trim();
}

function linksOf(navBody: string): Link[] {
  return [...navBody.matchAll(LINK)].map((match) => ({
    href: unescapeHtml(match[1]),
    current: /aria-current="([^"]*)"/.exec(match[2])?.[1] ?? "",
    label: unescapeHtml(textOf(match[3])),
  }));
}

/** Every Primary landmark of one document, as its links in order. */
function primaryNavs(body: string): Link[][] {
  // The rail and the phone Menu each carry the same eight Workspace links; the
  // separate Archived destination is read by `archivedLinks`.
  const navs = [...body.matchAll(/<nav class="primary-nav" aria-label="Primary">([\s\S]*?)<\/nav>/g)];
  assert.equal(navs.length, 2, "both presentations carry the primary navigation");
  return navs.map((nav) => linksOf(nav[1]));
}

/** Every separate Archived destination of one document, in presentation order. */
function archivedLinks(body: string): Link[][] {
  const navs = [...body.matchAll(/<nav class="archived-nav" aria-label="Archived">([\s\S]*?)<\/nav>/g)];
  assert.equal(navs.length, 2, "both presentations carry the separate Archived destination");
  return navs.map((nav) => linksOf(nav[1]));
}

/** Every Client shortcuts landmark of one document, as its links in order. */
function shortcutNavs(body: string): Link[][] {
  const navs = [...body.matchAll(/<nav class="client-shortcuts" aria-label="Client shortcuts">([\s\S]*?)<\/nav>/g)];
  assert.equal(navs.length, 2, "both presentations carry the client shortcuts");
  return navs.map((nav) => linksOf(nav[1]));
}

const WORKSPACE_PAIRS: readonly (readonly [string, string])[] = [
  ["Home", "/"],
  ["Search", "/search"],
  ["Due", "/due"],
  ["Clients", "/clients"],
  ["Tasks", "/tasks"],
  ["Work items", "/items"],
  ["Meetings", "/meetings"],
  ["Kanban", "/kanban"],
];

const PRIMARY_PAIRS: readonly (readonly [string, string])[] = [
  ...WORKSPACE_PAIRS,
  ["Archived", "/archived"],
];

/** Assert the nine exact ordered primary pairs, and which one is current. */
function assertPrimary(body: string, current: string | null, where: string): void {
  for (const nav of primaryNavs(body)) {
    assert.deepEqual(
      nav.map((link) => [link.label, link.href]),
      WORKSPACE_PAIRS.map((pair) => [...pair]),
      `${where} carries the eight Workspace destinations in order`,
    );
    assert.deepEqual(
      nav.filter((link) => link.current === "page").map((link) => link.href),
      current === null || current === "/archived" ? [] : [current],
      `${where} marks exactly its own primary destination`,
    );
  }
  for (const nav of archivedLinks(body)) {
    assert.deepEqual(
      nav.map((link) => [link.label, link.href]),
      [["Archived", "/archived"]],
      `${where} carries the separate Archived destination near the foot`,
    );
    assert.deepEqual(
      nav.filter((link) => link.current === "page").map((link) => link.href),
      current === "/archived" ? ["/archived"] : [],
      `${where} marks Archived alone on the archived page`,
    );
  }
}

/** Assert the exact active-client shortcuts, and which one is a location. */
function assertShortcuts(
  body: string,
  clientIds: readonly string[],
  current: string | null,
  where: string,
): void {
  for (const nav of shortcutNavs(body)) {
    assert.deepEqual(
      nav.map((link) => link.href),
      clientIds.map((id) => `/clients/${id}`),
      `${where} lists the active clients in stored order`,
    );
    assert.deepEqual(
      nav.filter((link) => link.current === "location").map((link) => link.href),
      current === null ? [] : [`/clients/${current}`],
      `${where} marks exactly the current client shortcut`,
    );
  }
}

/**
 * The shared assertion for every application HTML response, successful or a
 * correctable 400: the existing PAGE_HEADERS content-security policy, no script
 * and no external asset, and a single main landmark with the skip link.
 */
function assertHtmlResponse(reply: Reply, where: string): void {
  assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/, `${where} is HTML`);
  assert.equal(reply.headers["cache-control"], "no-store", `${where} is never cached`);
  assert.equal(
    reply.headers["content-security-policy"],
    PAGE_HEADERS["Content-Security-Policy"],
    `${where} carries the existing PAGE_HEADERS CSP`,
  );
  assert.ok(!reply.body.includes("<script"), `${where} loads no script`);
  assert.ok(!/<link[\s>]/.test(reply.body), `${where} loads no external asset`);
  assert.ok(!/\son[a-z]+\s*=/.test(reply.body), `${where} carries no inline event handler`);
  assert.equal(reply.body.split('<main id="main">').length - 1, 1, `${where} has one main landmark`);
  assert.match(reply.body, /<a href="#main" class="skip-link ui-link">Skip to main content<\/a>/, `${where} keeps the skip link`);
}

/** The one New… disclosure: its four ordinary links, in order. */
function newLinks(body: string): Link[] {
  const disclosures = [...body.matchAll(/<details class="new-menu"><summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g)];
  assert.equal(disclosures.length, 1, "the top bar carries exactly one New record disclosure");
  assert.equal(textOf(disclosures[0][1]), "New record", "the one creation disclosure is named in visible text");
  return linksOf(disclosures[0][2]);
}

/** The one Location landmark of a document, as its entries in order. */
function locationOf(body: string): { href?: string; label: string; current: boolean }[] {
  const header = /<header class="location">([\s\S]*?)<\/header>/.exec(body);
  assert.ok(header !== null, "the top bar carries one Location landmark");
  return [...header[1].matchAll(/<li(?: class="([^"]*)")?>([\s\S]*?)<\/li>/g)].map((match) => {
    const anchor = /<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(match[2]);
    if (anchor !== null) {
      return { href: unescapeHtml(anchor[1]), label: unescapeHtml(textOf(anchor[2])), current: false };
    }
    const span = /<span([^>]*)>([\s\S]*?)<\/span>/.exec(match[2]);
    assert.ok(span !== null, "a Location entry is a link or a named place");
    return { label: unescapeHtml(textOf(span[2])), current: span[1].includes('aria-current="page"') };
  });
}

interface Seeds {
  readonly clients: { id: string; name: string }[];
  readonly engagement: { id: string };
  readonly project: { id: string };
  readonly task: { id: string };
  readonly item: { id: string };
  readonly meeting: { id: string };
  readonly archived: { id: string; name: string };
}

/** The second active client's stored name: hostile characters, escaped on render. */
const HOSTILE_CLIENT = 'Acme & "Co" <Ltd>';

async function seed(store: Store): Promise<Seeds> {
  // A real client whose name is exactly the Due destination, so a Due filter and
  // a client named Due can never be confused for one another.
  const due = await store.createClient({ name: "Due" });
  const acme = await store.createClient({ name: HOSTILE_CLIENT });
  const long = await store.createClient({ name: "L".repeat(120) });
  const archived = await store.createClient({ name: "Gone" });
  await store.setArchived("client", archived.id, true);
  const engagement = await store.createEngagement({ clientId: acme.id, name: "Discovery" });
  const project = await store.createProject({
    engagementId: engagement.id,
    name: "Prototype",
    status: "planned",
  });
  const task = await store.createTask({
    clientId: acme.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Kickoff",
    dueDate: "2026-01-15",
  });
  const item = await store.createItem({
    clientId: acme.id,
    engagementId: engagement.id,
    title: "Blocker",
    kind: "blocker",
    state: "open",
  });
  const meeting = await store.createMeeting({
    clientId: acme.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Weekly",
    date: "2026-01-15",
  });
  return { clients: [due, acme, long], engagement, project, task, item, meeting, archived };
}

/** A second, unrelated hierarchy, used to prove a submitted parent is ignored. */
async function secondHierarchy(store: Store): Promise<{ clientId: string; engagementId: string }> {
  const client = await store.createClient({ name: "Elsewhere" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Other engagement" });
  return { clientId: client.id, engagementId: engagement.id };
}

describe("app frame: the header, the two menus and the shortcuts", () => {
  it("offers the nine destinations in both menus and follows every one to HTTP 200", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const home = await send(server.origin, { path: "/" });
      assert.equal(home.status, 200);
      assertHtmlResponse(home, "home");
      assertPrimary(home.body, "/", "home");
      assert.match(home.body, /<header class="masthead app-header">/);
      // The two-line brand names the product in visible text beside the mark.
      const railBrand = /<aside class="sidebar">([\s\S]*?)<\/aside>/.exec(home.body)?.[1] ?? "";
      assert.match(railBrand, /^<a class="brand ui-link" href="\/"><svg class="mark"[^>]*aria-hidden="true" focusable="false">[\s\S]*?<\/svg><span>DevMesh<small>Client operations<\/small><\/span><\/a>/, "the rail opens on the two-line brand");
      assert.match(home.body, /<header class="masthead app-header"><a class="brand mobile-brand ui-link" href="\/"><svg class="mark"[^>]*aria-hidden="true" focusable="false">[\s\S]*?<\/svg><span>DevMesh<small>Client operations<\/small><\/span><\/a>/, "the phone bar opens on the compact brand");
      assert.ok(home.body.includes("DevMesh"));
      assert.deepEqual(
        locationOf(home.body),
        [
          { label: "Workspace", current: false },
          { label: "Home", current: true },
        ],
        "a global page names Workspace and its own section",
      );
      assert.equal((home.body.match(/<details class="new-menu">/g) ?? []).length, 1);
      assert.deepEqual(
        newLinks(home.body).map((link) => [link.label, link.href]),
        [
          ["Client", "/clients/new"],
          ["Task", "/new/task"],
          ["Work item", "/new/work-item"],
          ["Meeting", "/new/meeting"],
        ],
      );
      const disclosure = /<details class="new-menu">([\s\S]*?)<\/details>/.exec(home.body);
      assert.ok(disclosure !== null);
      assert.ok(!disclosure[1].includes("<form"), "opening New… submits nothing");
      const before = JSON.stringify(server.store.snapshot());
      for (const link of newLinks(home.body)) {
        const reply = await send(server.origin, { path: link.href });
        assert.equal(reply.status, 200, link.href);
        const expected =
          link.href === "/clients/new"
            ? "/clients"
            : link.href === "/new/task"
              ? "/tasks"
              : link.href === "/new/work-item"
                ? "/items"
                : "/meetings";
        assertPrimary(reply.body, expected, link.href);
        // The New… destinations are application documents too: each carries
        // the same CSP, no script or external asset and one main landmark.
        assertHtmlResponse(reply, link.href);
      }
      for (const [, href] of PRIMARY_PAIRS) {
        const reply = await send(server.origin, { path: href });
        assert.equal(reply.status, 200, href);
        // Every followed destination carries the shared document guarantees.
        assertHtmlResponse(reply, href);
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before, "following the creation links writes nothing");
      assertShortcuts(home.body, s.clients.map((c) => c.id), null, "home");
      assert.ok(!home.body.includes(`/clients/${s.archived.id}`), "the archived client has no shortcut");
    } finally {
      await server.close();
    }
  });

  it("derives the current destination from the path, never from a title", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const cases: Array<[string, string | null]> = [
        ["/", "/"],
        ["/search", "/search"],
        ["/due?owner=Sam", "/due"],
        ["/clients", "/clients"],
        ["/tasks", "/tasks"],
        ["/items", "/items"],
        ["/meetings", "/meetings"],
        ["/kanban", "/kanban"],
        ["/archived", "/archived"],
        [`/clients/${s.clients[1].id}`, "/clients"],
        [`/clients/${s.clients[1].id}/edit`, "/clients"],
        ["/clients/new", "/clients"],
        // The two hierarchy child-create forms the router serves as GETs.
        [`/clients/${s.clients[1].id}/engagements/new`, "/clients"],
        [`/engagements/${s.engagement.id}/projects/new`, "/clients"],
        [`/engagements/${s.engagement.id}`, "/clients"],
        [`/engagements/${s.engagement.id}/edit`, "/clients"],
        [`/projects/${s.project.id}`, "/clients"],
        [`/projects/${s.project.id}/edit`, "/clients"],
        [`/tasks/${s.task.id}`, "/tasks"],
        [`/tasks/${s.task.id}/edit`, "/tasks"],
        [`/items/${s.item.id}`, "/items"],
        [`/items/${s.item.id}/edit`, "/items"],
        [`/meetings/${s.meeting.id}`, "/meetings"],
        [`/meetings/${s.meeting.id}/edit`, "/meetings"],
        [`/engagements/${s.engagement.id}/tasks/new`, "/tasks"],
        [`/engagements/${s.engagement.id}/items/new`, "/items"],
        [`/projects/${s.project.id}/tasks/new`, "/tasks"],
        [`/projects/${s.project.id}/meetings/new`, "/meetings"],
        [`/engagements/${s.engagement.id}/transcripts/import`, "/meetings"],
        [`/projects/${s.project.id}/transcripts/import`, "/meetings"],
        [`/meetings/${s.meeting.id}/transcripts/import`, "/meetings"],
        ["/health", null],
      ];
      for (const [path, current] of cases) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        assertHtmlResponse(reply, path);
        assertPrimary(reply.body, current, path);
      }
      // A manually supplied context with no section marks nothing, whatever the
      // title reads.
      const manual = renderLayoutDocument({ clients: [], ancestry: [] }, "Due", "<p>body</p>");
      assert.deepEqual(
        primaryNavs(manual).flatMap((nav) => nav.filter((link) => link.current)),
        [],
        "a title alone never marks a destination current",
      );
    } finally {
      await server.close();
    }
  });

  it("marks Clients for a client named Due and never for a Due filter", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const due = s.clients[0];
      assert.equal(due.name, "Due", "the seeded client is named exactly Due");
      const filtered = await send(server.origin, { path: "/due?owner=Sam" });
      assert.equal(filtered.status, 200);
      assertHtmlResponse(filtered, "/due?owner=Sam");
      assertPrimary(filtered.body, "/due", "/due?owner=Sam");
      assertShortcuts(filtered.body, s.clients.map((c) => c.id), null, "/due?owner=Sam");
      assert.ok(!filtered.body.includes('aria-current="location"'), "a Due filter marks no client shortcut");

      const detail = await send(server.origin, { path: `/clients/${due.id}` });
      assert.equal(detail.status, 200);
      assertHtmlResponse(detail, "the client named Due");
      assertPrimary(detail.body, "/clients", "the client named Due");
      assertShortcuts(detail.body, s.clients.map((c) => c.id), due.id, "the client named Due");
      // The exact active-client href/name pairs are in stored order, and the
      // second active client's hostile name is escaped in each presentation.
      for (const nav of shortcutNavs(detail.body)) {
        assert.deepEqual(
          nav.map((link) => [link.label, link.href]),
          s.clients.map((client) => [client.name === HOSTILE_CLIENT ? HOSTILE_CLIENT : client.name, `/clients/${client.id}`]),
          "the shortcuts carry the stored names and encoded hrefs in order",
        );
      }
      assert.ok(detail.body.includes(escapeHtml(HOSTILE_CLIENT)), "the hostile client name is escaped");
      assert.ok(!detail.body.includes(HOSTILE_CLIENT), "the hostile client name never appears raw");
      assert.ok(detail.body.includes(">Due</a>"), "the client named Due renders as an ordinary label");
    } finally {
      await server.close();
    }
  });

  it("leaves no section for a shape the router does not serve", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      // Every path here has a served prefix, but no handler serves the shape, so
      // the router refuses it and no destination may be marked current. The
      // direct render is the one place a section could leak without a response.
      const snapshot = server.store.snapshot();
      for (const path of [
        `/tasks/${s.task.id}/not-a-route`,
        `/meetings/${s.meeting.id}/unknown`,
        `/meetings/${s.meeting.id}/transcripts/not-a-route/extra`,
        `/meetings/${s.meeting.id}/transcripts/${s.meeting.id}/sources/not-a-source/unknown`,
        `/meetings/${s.meeting.id}/transcripts/${s.meeting.id}/sources/not-a-source/passages/page/0`,
        // The import and child-create shapes the router serves only under an
        // engagement, a project or a meeting, never under a client or at the
        // collection root, so these mark nothing.
        `/clients/${s.clients[1].id}/transcripts/import`,
        `/clients/${s.clients[1].id}/items/new`,
        `/clients/${s.clients[1].id}/meetings/new`,
        "/items/new",
        "/tasks/new",
        "/meetings/new",
        "/health",
        "/not-a-section",
      ]) {
        assert.equal(layoutContextFor(path, snapshot).section, undefined, path);
        const manual = renderLayoutDocument({ clients: [], ancestry: [] }, "Due", "<p>x</p>");
        assert.deepEqual(
          primaryNavs(manual).flatMap((nav) => nav.filter((link) => link.current)),
          [],
          "no context marks a destination",
        );
      }
      // The shapes the router does serve still resolve, including the transcript
      // source views that carry their ids in the reader's segment codec.
      assert.equal(layoutContextFor(`/tasks/${s.task.id}/move`, snapshot).section, "/kanban");
      assert.equal(layoutContextFor(`/meetings/${s.meeting.id}/transcripts/import`, snapshot).section, "/meetings");    } finally {
      await server.close();
    }
  });

  it("marks Kanban alone on every board and on a refused move", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      for (const path of [
        "/kanban",
        `/clients/${s.clients[1].id}/kanban`,
        `/engagements/${s.engagement.id}/kanban`,
        `/projects/${s.project.id}/kanban`,
      ]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        // A board page is an application document too: the shared response check
        // runs here, so a 200 without the CSP fails rather than passes.
        assertHtmlResponse(reply, path);
        assertPrimary(reply.body, "/kanban", path);
      }
      // Submit the board's own rendered move form with an invalid status: the
      // scope and identity fields are the ones the page emitted, so the refusal
      // keeps the stored task's ancestry.
      const board = await send(server.origin, { path: `/clients/${s.clients[1].id}/kanban` });
      assert.equal(board.status, 200);
      assertHtmlResponse(board, "the move form's board");
      const rendered =
        /<form class="move-form" method="post" aria-labelledby="[^"]+" action="([^"]*)">([\s\S]*?)<\/form>/.exec(board.body);
      assert.ok(rendered !== null, "the board renders a move form");
      const moveForm: Record<string, string> = {};
      for (const [, name, value] of rendered[2].matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) {
        moveForm[unescapeHtml(name)] = unescapeHtml(value);
      }
      moveForm.status = "not_a_status";
      const refused = await send(server.origin, {
        method: "POST",
        path: unescapeHtml(rendered[1]),
        form: moveForm,
      });
      assert.equal(refused.status, 400);
      assertHtmlResponse(refused, "a refused move");
      assertPrimary(refused.body, "/kanban", "a refused move");
      // The breadcrumb is the stored task's own chain, in hierarchy order.
      const location = /<header class="location">([\s\S]*?)<\/header>/.exec(refused.body)?.[1] ?? "";
      assert.deepEqual(
        [...location.matchAll(/<li><a href="([^"]*)"[^>]*>/g)].map((match) => unescapeHtml(match[1])),
        [
          `/clients/${s.clients[1].id}`,
          `/engagements/${s.engagement.id}`,
          `/projects/${s.project.id}`,
        ],
        "the refused move keeps the stored client, engagement and project links in order",
      );
      assert.ok(refused.body.includes("not_a_status"), "the correction retains the submitted status");
      assert.equal(server.store.snapshot().tasks.find((task) => task.id === s.task.id)?.status, "open", "no move was saved");
    } finally {
      await server.close();
    }
  });

  it("keeps one authoritative breadcrumb and refuses to build it from submitted values", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const second = await secondHierarchy(server.store);
      const form = await send(server.origin, { path: `/engagements/${s.engagement.id}/items/new` });
      assert.equal(form.status, 200);
      const action = /<form[^>]*action="([^"]*)"/.exec(form.body)?.[1];
      assert.ok(action !== undefined, "the form names its action");
      const refused = await send(server.origin, {
        method: "POST",
        path: unescapeHtml(action),
        form: {
          title: "Visible <title>",
          kind: "blocker",
          state: "open",
          clientId: second.clientId,
          engagementId: second.engagementId,
        },
      });
      assert.equal(refused.status, 400);
      assertHtmlResponse(refused, "a refused scoped item");
      assertPrimary(refused.body, "/items", "a refused scoped item");
      const activeIds = server.store
        .snapshot()
        .clients.filter((client) => client.id !== s.archived.id)
        .map((client) => client.id);
      assertShortcuts(refused.body, activeIds, s.clients[1].id, "a refused scoped item");
      const location = /<header class="location">([\s\S]*?)<\/header>/.exec(refused.body)?.[1] ?? "";
      const crumbs = [...location.matchAll(/<li><a href="([^"]*)"[^>]*>([^<]*)<\/a><\/li>/g)].map((m) => m[1]);
      assert.deepEqual(
        crumbs,
        [`/clients/${s.clients[1].id}`, `/engagements/${s.engagement.id}`],
        "the breadcrumb is the URL record's own chain",
      );
      assert.ok(refused.body.includes(escapeHtml("Visible <title>")), "the submitted values stay visible");
      assert.ok(refused.body.includes(`action="${action}"`), "the action is unchanged");
      assert.equal(server.store.snapshot().items.length, 1, "no item was saved");

      const engagementRefused = await send(server.origin, {
        method: "POST",
        path: "/engagements/new",
        form: { clientId: s.clients[1].id, name: "  ", objectives: "", status: "active" },
      });
      assert.equal(engagementRefused.status, 400);
      assertHtmlResponse(engagementRefused, "a refused engagement create");
      assertPrimary(engagementRefused.body, "/clients", "a refused engagement create");
      assert.ok(engagementRefused.body.includes(s.clients[1].id), "the validated parent stays");
      // The collection-create refusal keeps Clients current beside its validated
      // parent breadcrumb, never a breadcrumb built from the submitted value.
      const refusedLocation = /<header class="location">([\s\S]*?)<\/header>/.exec(engagementRefused.body)?.[1] ?? "";
      assert.deepEqual(
        [...refusedLocation.matchAll(/<li><a href="([^"]*)"[^>]*>/g)].map((match) => unescapeHtml(match[1])),
        [`/clients/${s.clients[1].id}`],
        "the refused engagement create keeps its validated parent breadcrumb",
      );
      const projectRefused = await send(server.origin, {
        method: "POST",
        path: "/projects/new",
        form: { engagementId: s.engagement.id, name: "  ", status: "planned" },
      });
      assert.equal(projectRefused.status, 400);
      assertHtmlResponse(projectRefused, "a refused project create");
      assertPrimary(projectRefused.body, "/clients", "a refused project create");
      const projectLocation = /<header class="location">([\s\S]*?)<\/header>/.exec(projectRefused.body)?.[1] ?? "";
      assert.deepEqual(
        [...projectLocation.matchAll(/<li><a href="([^"]*)"[^>]*>/g)].map((match) => unescapeHtml(match[1])),
        [`/clients/${s.clients[1].id}`, `/engagements/${s.engagement.id}`],
        "the refused project create keeps its validated parent breadcrumbs in order",
      );
    } finally {
      await server.close();
    }
  });

  it("serves meeting transcript imports and every passage page as Meetings", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const service = transcriptService(server.store);
      const imported = await service.importTranscript(
        {
          kind: "paste",
          text: Array.from({ length: 60 }, (_, i) => `Passage ${i} of the transcript with rather a lot of words in it so the pager splits the pages.`).join("\n\n"),
        },
        { meetingId: s.meeting.id },
      );
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const base = sourcePageHref(s.meeting.id, imported.transcript.id, sourceId, 1);
      for (const path of [
        `/engagements/${s.engagement.id}/transcripts/import`,
        `/projects/${s.project.id}/transcripts/import`,
        `/meetings/${s.meeting.id}/transcripts/import`,
      ]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        assertPrimary(reply.body, "/meetings", path);
      }
      const first = await send(server.origin, { path: base });
      assert.equal(first.status, 200);
      assertHtmlResponse(first, "the first passage page");
      assertPrimary(first.body, "/meetings", "the first passage page");
      // The source route's own segments carry encoded ids, so the meeting id has
      // to be decoded from the path for the shortcut to be current at all.
      assertShortcuts(first.body, s.clients.map((c) => c.id), s.clients[1].id, "the first passage page");
      const laterHref = /rel="next" href="([^"]*)"/.exec(first.body)?.[1];
      assert.ok(laterHref !== undefined, "the first page links a later page");
      const later = await send(server.origin, { path: unescapeHtml(laterHref) });
      assert.equal(later.status, 200);
      assertHtmlResponse(later, "a later passage page");
      assertPrimary(later.body, "/meetings", "a later passage page");
      assertShortcuts(later.body, s.clients.map((c) => c.id), s.clients[1].id, "a later passage page");
    } finally {
      await server.close();
    }
  });

  it("leaves an archived client without a shortcut even on its own detail page", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const detail = await send(server.origin, { path: `/clients/${s.archived.id}` });
      assert.equal(detail.status, 200, "the archived client's detail page is still usable");
      assertHtmlResponse(detail, "an archived client's detail page");
      assertPrimary(detail.body, "/clients", "an archived client's detail page");
      // The archived client is absent from both presentations and is never the
      // current shortcut; the active clients keep their stored order.
      assertShortcuts(detail.body, s.clients.map((client) => client.id), null, "an archived client's detail page");
      for (const nav of detail.body.matchAll(/<nav class="client-shortcuts"[\s\S]*?<\/nav>/g)) {
        assert.ok(!nav[0].includes(`href="/clients/${s.archived.id}"`), "the archived client keeps no shortcut");
      }
      assert.ok(detail.body.includes(escapeHtml("Gone")), "the page itself still names the client");
    } finally {
      await server.close();
    }
  });

  it("keeps the shared headers and escapes hostile titles and names", async () => {
    const server = await running();
    try {
      const hostile = await server.store.createClient({ name: '<script>"x"</script>' });
      const reply = await send(server.origin, { path: "/" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "a hostile workspace");
      assert.ok(reply.body.includes(escapeHtml(hostile.name)));
      assert.ok(!reply.body.includes(hostile.name), "the hostile name is escaped wherever it appears");
      assert.equal(reply.body.split('<main id="main">').length - 1, 1);
      assert.match(reply.body, /<a href="#main" class="skip-link ui-link">Skip to main content<\/a>/);
    } finally {
      await server.close();
    }
  });

  it("keeps the phone-first grid, the 901 px switch and the protected primary rules", () => {
    // The phone shell is one shrinking column, the desktop switch is at 901 px,
    // the phone Menu is hidden there and the sidebar is shown.
    assert.match(UI_STYLE, /\.layout\{display:grid/);
    assert.match(UI_STYLE, /@media \(min-width:901px\)/);
    assert.match(UI_STYLE, /\.masthead \.phone-menu\{display:none\}/);
    assert.match(UI_STYLE, /\.sidebar\{display:flex/);
    // The protected primary-navigation rules still carry their touch target and
    // their accent-and-bold current treatment, and `.primary-nav a` is last in
    // the grouped block-anchor selector.
    const grouped = /\.new-menu a,([^{]*)\{display:block;padding/.exec(UI_STYLE);
    assert.ok(grouped !== null, "the grouped block-anchor rule is present");
    assert.match(grouped[1], /\.primary-nav a$/, "`.primary-nav a` is last in the grouped selector");
    const primary = UI_STYLE.slice(UI_STYLE.indexOf(".primary-nav a{") + 1);
    assert.match(primary.slice(0, primary.indexOf("}")), /min-height:44px/);
    assert.match(primary.slice(0, primary.indexOf("}")), /min-width:44px/);
    // The current row is the reference's quieter lighter-navy fill with its left
    // accent, not a bright accent fill.
    assert.match(UI_STYLE, /\.primary-nav a\[aria-current=page\]\{background:var\(--nav-current\);font-weight:var\(--weight-bold\)/);
    assert.match(UI_STYLE, /--nav-current:#34476b/, "the light theme's current row is the reference's lighter navy");
    assert.match(UI_STYLE, /\.sidebar \.primary-nav a\[aria-current=page\],\.sidebar \.archived-nav a\[aria-current=page\]\{background:var\(--nav-current\);border-left:3px solid var\(--focus-rail\)/);
    // The current shortcut carries a visible non-colour cue, and both themes
    // resolve every frame colour through the shared tokens.
    assert.match(
      UI_STYLE,
      /\.client-shortcuts a\[aria-current=location\]\{font-weight:var\(--weight-bold\);background:var\(--nav-current\);border-left:3px solid var\(--accent\)/,
    );
    assert.ok(!/\.client-shortcuts[^{]*\{[^}]*#[0-9a-f]{3,6}/i.test(UI_STYLE), "no literal colour in the shortcut rule");
    // Header controls and long shortcut names wrap within shrinking columns.
    assert.match(UI_STYLE, /\.masthead\{[^}]*flex-wrap:wrap/);
    assert.match(UI_STYLE, /\.primary-nav a[,{][^}]*overflow-wrap:anywhere/);
  });

  it("builds the New… hrefs when the menu renders, after the chooser module initializes", () => {
    // `src/layout.ts` and `src/create-start-pages.ts` import each other. A child
    // loads the chooser first and renders one frame, so a New… href evaluated
    // at module initialization would read `createStartHref` before its family
    // table exists and throw; rendered at call time the four links are correct.
    const script = [
      'import { createStartHref } from "./src/create-start-pages.ts";',
      'import { renderLayoutDocument } from "./src/layout.ts";',
      'process.stdout.write(`EXPECTED:${createStartHref("task")},${createStartHref("work-item")},${createStartHref("meeting")}\\n`);',
      'process.stdout.write(renderLayoutDocument({ clients: [], ancestry: [] }, "Frame", "<p>body</p>"));',
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { encoding: "utf8", cwd: dirname(HERE) },
    );
    assert.equal(child.status, 0, child.stderr);
    const [expectedLine, ...rest] = child.stdout.split("\n");
    const document = rest.join("\n");
    const expected = expectedLine.replace("EXPECTED:", "").split(",");
    assert.deepEqual(expected, ["/new/task", "/new/work-item", "/new/meeting"], "the chooser still builds its own hrefs");
    assert.equal((document.match(/<details class="new-menu">/g) ?? []).length, 1, "exactly one New… disclosure");
    assert.deepEqual(
      newLinks(document).map((link) => [link.label, link.href]),
      [
        ["Client", "/clients/new"],
        ["Task", "/new/task"],
        ["Work item", "/new/work-item"],
        ["Meeting", "/new/meeting"],
      ],
      "the first rendered frame carries the four creation links",
    );
    assertPrimary(document, null, "a context with no section");
  });
});

/**
 * Every Client shortcuts landmark of one document, as its links in order. The
 * shortcuts are visible on arrival: one named navigation landmark with its own
 * `Client shortcuts` heading, never a disclosure that has to be opened first.
 */
function shortcutLandmarks(body: string): Link[][] {
  const landmark = /<nav class="client-shortcuts" aria-label="Client shortcuts">(<div class="nav-title">Client shortcuts<\/div>)([\s\S]*?)<\/nav>/g;
  return [...body.matchAll(landmark)].map((match) => {
    assert.ok(match[1] !== undefined, "every landmark names its own heading");
    return linksOf(match[2]);
  });
}

describe("app frame: the full-width masthead and the visible shortcuts", () => {
  it("serves a viewport-wide masthead with the wordmark home link and a closed New…", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const reply = await send(server.origin, { path: "/tasks" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "/tasks");
      assert.match(reply.body, /<div class="nav-title">Workspace<\/div>/);
      assert.equal((reply.body.match(/<details class="new-menu">/g) ?? []).length, 1);
      assert.equal(textOf(/<details class="new-menu"><summary>([\s\S]*?)<\/summary>/.exec(reply.body)![1]), "New record");
      assert.ok(!reply.body.includes('<details class="new-menu" open'), "New record arrives closed");
      // One creation disclosure, at the trailing edge of the top bar beside
      // the Location landmark.
      const desktop = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){"));
      assert.ok(desktop.includes(".masthead .new-menu{margin-left:auto}"), "the creation disclosure sits at the trailing edge on desktop");
      // The nine ordered primary destinations are unchanged in both copies.
      assertPrimary(reply.body, "/tasks", "/tasks");
      // The skip link reaches the one main landmark with the one Tasks h1.
      assert.match(reply.body, /<a href="#main" class="skip-link ui-link">Skip to main content<\/a>/);
      const main = /<main id="main">([\s\S]*?)<\/main>/.exec(reply.body);
      assert.ok(main !== null);
      assert.equal(main[1].split("<h1>").length - 1, 1, "one page heading inside main");
      assert.match(main[1], /<h1>Tasks<\/h1>/);
      // The Location landmark is visible and names Workspace and the section.
      assert.match(reply.body, /<nav class="breadcrumb" aria-label="Location">/);
      assert.deepEqual(
        locationOf(reply.body),
        [
          { label: "Workspace", current: false },
          { label: "Tasks", current: true },
        ],
        "the top bar names the current section",
      );
    } finally {
      await server.close();
    }
  });

  it("shows the client shortcuts in both presentations and marks only the current one", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const detail = await send(server.origin, { path: `/clients/${s.clients[1].id}` });
      assert.equal(detail.status, 200);
      assert.equal((detail.body.match(/<details class="client-shortcuts-menu">/g) ?? []).length, 0, "no closed shortcut disclosure");
      const landmarks = shortcutLandmarks(detail.body);
      assert.equal(landmarks.length, 2, "one visible landmark per presentation");
      for (const links of landmarks) {
        assert.deepEqual(
          links.map((link) => [link.label, link.href]),
          s.clients.map((client) => [client.name, `/clients/${encodeURIComponent(client.id)}`]),
          "the active clients in stored order with their encoded detail hrefs",
        );
        assert.deepEqual(
          links.filter((link) => link.current === "location").map((link) => link.label),
          [s.clients[1].name],
          "only the detail page's own client is the current location",
        );
      }
      assertShortcuts(detail.body, s.clients.map((client) => client.id), s.clients[1].id, "the client detail page");
      assert.ok(!detail.body.includes(`/clients/${s.archived.id}`), "the archived client is omitted");
      // A 200-character unbroken name is carried whole and wraps in the rail.
      const long = await server.store.createClient({ name: "N".repeat(200) });
      const withLong = await send(server.origin, { path: `/clients/${long.id}` });
      for (const links of shortcutLandmarks(withLong.body)) {
        assert.ok(links.some((link) => link.label === "N".repeat(200)), "the whole long name is inside the landmark");
      }
      assert.match(UI_STYLE, /overflow-wrap:anywhere/);
      assert.match(UI_STYLE, /\.client-shortcuts a\{[^}]*overflow-wrap:anywhere/, "a shortcut wraps inside its track");
    } finally {
      await server.close();
    }
  });

  it("scrolls a long rail to Archived and keeps a short page's rail at the window bottom", () => {
    // The rail is a viewport-height sticky column, so a short page still draws
    // it to the bottom of the window and an overfull one scrolls to Archived.
    const desktop = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){"));
    assert.match(desktop, /\.sidebar\{[^}]*position:sticky/, "the rail sticks to the viewport");
    assert.match(desktop, /\.sidebar\{[^}]*max-height:100vh/, "the rail is at least a viewport tall");
    assert.match(desktop, /\.sidebar\{[^}]*overflow-y:auto/, "an overfull rail scrolls to Archived");
    assert.match(desktop, /\.sidebar \.nav-foot\{[^}]*margin-top:auto/, "Archived sits at the foot on short pages");
    assert.match(desktop, /grid-template-rows:auto minmax\(0,1fr\)/, "the masthead keeps a content-sized row");
    // A list long enough to scroll still carries Archived at its foot.
    const document = renderLayoutDocument(
      { clients: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, name: `Client ${i}` })), ancestry: [] },
      "Home",
      "<p>body</p>",
    );
    assert.equal(shortcutLandmarks(document).length, 2, "both presentations carry the long list");
    for (const nav of archivedLinks(document)) {
      assert.deepEqual(nav.map((link) => link.href), ["/archived"], "Archived stays at the foot");
    }
  });

  it("removes the shortcut landmark entirely when no client is active", () => {
    const document = renderLayoutDocument({ clients: [], ancestry: [] }, "Home", "<p>body</p>");
    assert.ok(!document.includes('class="client-shortcuts"'), "no landmark with no clients");
    assert.ok(!document.includes('aria-label="Client shortcuts"'), "and no empty shortcut landmark");
    assert.ok(!document.includes("Client shortcuts"), "and no empty heading");
    assertPrimary(document, null, "a context with no clients and no section");
  });

  it("keeps one visible location breadcrumb and literal stored names on a project task", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const reply = await send(server.origin, { path: `/tasks/${s.task.id}` });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "a project task");
      assert.equal((reply.body.match(/<nav class="breadcrumb/g) ?? []).length, 1, "one Location breadcrumb");
      assert.deepEqual(
        locationOf(reply.body),
        [
          { label: "Workspace", current: false },
          { label: "Tasks", current: true },
          { label: HOSTILE_CLIENT, href: `/clients/${s.clients[1].id}`, current: false },
          { label: "Discovery", href: `/engagements/${s.engagement.id}`, current: false },
          { label: "Prototype", href: `/projects/${s.project.id}`, current: false },
        ],
        "Workspace, the section then the stored client, engagement and project in order",
      );
      assert.ok(reply.body.includes(escapeHtml(HOSTILE_CLIENT)), "a stored name with < and & reads back literally");
      assert.ok(!reply.body.includes(HOSTILE_CLIENT), "and never raw");
      assert.match(reply.body, /<nav class="breadcrumb" aria-label="Location">/, "the linked chain stays visible");
    } finally {
      await server.close();
    }
  });
});

describe("app frame: the four acceptance cases", () => {
  it("shows a task's hierarchy in Location, Tasks current and its client the current shortcut", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Retainer" });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Rollout",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Ship it",
      });
      const reply = await send(server.origin, { path: `/tasks/${task.id}` });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "the task page");
      // The skip link reaches the one main landmark holding the one task h1.
      const main = /<main id="main">([\s\S]*?)<\/main>/.exec(reply.body);
      assert.ok(main !== null, "the skip target exists");
      assert.equal(main[1].split("<h1>").length - 1, 1, "one task heading inside main");
      assert.match(main[1], /<h1>Ship it<\/h1>/);
      // Location links the stored client, engagement and project in order.
      const location = locationOf(reply.body);
      assert.deepEqual(
        location.filter((entry) => entry.href !== undefined).map((entry) => entry.href),
        [`/clients/${client.id}`, `/engagements/${engagement.id}`, `/projects/${project.id}`],
        "the ancestry links are in hierarchy order",
      );
      assert.deepEqual(
        location.filter((entry) => entry.current).map((entry) => entry.label),
        ["Tasks"],
        "Tasks is the current primary section",
      );
      assert.deepEqual(
        shortcutNavs(reply.body)[0].filter((link) => link.current === "location").map((link) => link.label),
        ["Northwind"],
        "the task's client is the current shortcut",
      );
    } finally {
      await server.close();
    }
  });

  it("lists Due then A & B as shortcuts on home, with Home alone current", async () => {
    const server = await running();
    try {
      const due = await server.store.createClient({ name: "Due" });
      const amp = await server.store.createClient({ name: "A & B" });
      const gone = await server.store.createClient({ name: "Gone" });
      await server.store.setArchived("client", gone.id, true);
      const reply = await send(server.origin, { path: "/" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "/");
      // Nine primary destinations, and only Home marked, whatever the client
      // named Due is called.
      for (const nav of primaryNavs(reply.body)) {
        assert.equal(nav.length, 8, "eight Workspace destinations");
        assert.deepEqual(nav.filter((link) => link.current).map((link) => link.href), ["/"]);
      }
      for (const nav of archivedLinks(reply.body)) {
        assert.deepEqual(nav.map((link) => link.href), ["/archived"], "Archived near the foot");
        assert.deepEqual(nav.filter((link) => link.current), [], "Archived is not current here");
      }
      // The shortcuts are visible on arrival and carry exactly the two active
      // clients in stored order, archived omitted, and no script.
      const landmarks = shortcutLandmarks(reply.body);
      assert.equal(landmarks.length, 2, "one landmark per presentation");
      for (const links of landmarks) {
        assert.deepEqual(
          links.map((link) => [link.label, link.href]),
          [
            ["Due", `/clients/${encodeURIComponent(due.id)}`],
            ["A & B", `/clients/${encodeURIComponent(amp.id)}`],
          ],
          "the two active clients in stored order with their own hrefs",
        );
      }
      assert.ok(!reply.body.includes(`/clients/${gone.id}`), "the archived client keeps no shortcut");
      assert.ok(!reply.body.includes("<script"), "the shortcuts need no script");
    } finally {
      await server.close();
    }
  });

  it("offers one top-bar creation disclosure whose four anchors resolve as GETs", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "/clients");
      assert.equal((reply.body.match(/<details class="new-menu">/g) ?? []).length, 1, "one creation disclosure");
      assert.deepEqual(
        newLinks(reply.body).map((link) => [link.label, link.href]),
        [
          ["Client", "/clients/new"],
          ["Task", "/new/task"],
          ["Work item", "/new/work-item"],
          ["Meeting", "/new/meeting"],
        ],
      );
      for (const link of newLinks(reply.body)) {
        const target = await send(server.origin, { path: link.href });
        assert.equal(target.status, 200, `${link.href} answers a GET`);
      }
    } finally {
      await server.close();
    }
  });

  it("keeps the phone Menu and the rail carrying the same nine destinations", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const reply = await send(server.origin, { path: `/clients/${s.clients[1].id}` });
      assert.equal(reply.status, 200);
      // The rail and the phone Menu are the same fragment: identical primary
      // pairs, identical shortcut pairs and the same Archived destination.
      const pairs = primaryNavs(reply.body).map((nav) => nav.map((link) => [link.label, link.href]));
      assert.deepEqual(pairs[0], pairs[1], "both presentations carry the same Workspace links");
      assert.deepEqual(
        archivedLinks(reply.body).map((nav) => nav.map((link) => [link.label, link.href])),
        [
          [["Archived", "/archived"]],
          [["Archived", "/archived"]],
        ],
        "Archived is in both presentations, including the phone Menu",
      );
      const shortcuts = shortcutNavs(reply.body).map((nav) => nav.map((link) => [link.label, link.href]));
      assert.deepEqual(shortcuts[0], shortcuts[1], "both presentations carry the same shortcuts");
      // A 200-character unbroken ancestor name is carried whole and never
      // clipped: the stylesheet wraps it and the bar takes its own row.
      const long = await server.store.createClient({ name: "N".repeat(200) });
      const engagement = await server.store.createEngagement({ clientId: long.id, name: "Long" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "P" });
      const edit = await send(server.origin, { path: `/projects/${project.id}/edit` });
      assert.equal(edit.status, 200);
      const location = locationOf(edit.body);
      assert.ok(
        location.some((entry) => entry.label === "N".repeat(200)),
        "the whole 200-character ancestor name is in Location",
      );
      assert.match(UI_STYLE, /\.breadcrumb li\{[^}]*overflow-wrap:anywhere/);
      assert.match(UI_STYLE, /\.location\{[^}]*flex:1 1 20rem/, "Location takes a full row when the bar wraps");
      assert.match(UI_STYLE, /\.masthead\{[^}]*flex-wrap:wrap/);
    } finally {
      await server.close();
    }
  });
});

describe("app frame: the icon vocabulary", () => {
  it("hides every decorative glyph from assistive technology and the tab order", async () => {
    const { icon, devMeshMark } = await import("../src/ui-icons.ts");
    // Every glyph is decoration: aria-hidden and focusable=false, and it names
    // nothing — the visible text beside it is the control's name.
    for (const name of ["home", "search", "calendar", "clients", "tasks", "items", "meeting", "board", "archive", "plus", "down", "menu", "right", "grid"] as const) {
      const svg = icon(name);
      assert.match(svg, /^<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">/, name);
      assert.ok(!/aria-label|role="img"|<title>/.test(svg), `${name} carries no accessible name of its own`);
      assert.ok(svg.endsWith("</svg>"), name);
    }
    const mark = devMeshMark();
    assert.match(mark, /aria-hidden="true" focusable="false"/, "the mark is decorative");
    assert.ok(!/aria-label|<title>/.test(mark), "the mark names nothing");
    // Trusted geometry only: no stored value can reach the icon markup.
    const reply = await (async () => {
      const server = await running();
      try {
        await server.store.createClient({ name: '<svg onload="x">' });
        return await send(server.origin, { path: "/" });
      } finally {
        await server.close();
      }
    })();
    assert.ok(!reply.body.includes('<svg onload="x">'), "a stored name never becomes markup");
    assert.ok(reply.body.includes(escapeHtml('<svg onload="x">')), "it reads back as escaped text");
  });
});
