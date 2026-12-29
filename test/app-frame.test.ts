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
import { readKanban, submittedValues } from "./kanban-page.ts";
import { fileURLToPath } from "node:url";
import { PAGE_HEADERS, escapeHtml, trustedScriptHash, type TrustedScriptName } from "../src/html.ts";
import { createHash } from "node:crypto";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor, renderLayoutDocument } from "../src/layout.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { sourcePageHref } from "../src/transcript-source-pages.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { readShell, type ShellCopy, type ShellLink } from "./shell-page.ts";
import { servedStyles } from "./stylesheet.ts";
import { Page, attrOf } from "./page-reader.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";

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

type Link = ShellLink;

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** One link, read the way a person sees it: label, destination and current marker. */
function pairsOf(links: readonly { label: string; href: string }[]): string[][] {
  return links.map((link) => [link.label, link.href]);
}

/** The eight Workspace destinations of each navigation copy, in document order. */
function primaryNavs(body: string): Link[][] {
  return readShell(body)
    .workspaceLinks()
    .map((links) => links.map((link) => ({ href: link.href, label: link.label, current: link.current })));
}

/** The separate Archived destination of each navigation copy. */
function archivedLinks(body: string): Link[][] {
  return readShell(body)
    .archivedLinks()
    .map((links) => links.map((link) => ({ href: link.href, label: link.label, current: link.current })));
}

/** The Client shortcuts of each navigation copy, in stored order. */
function shortcutNavs(body: string): Link[][] {
  return readShell(body)
    .shortcutLinks()
    .map((links) => links.map((link) => ({ href: link.href, label: link.label, current: link.current })));
}

/** The Client shortcuts landmarks of one document, read through their own copies. */
function shortcutLandmarks(body: string): Link[][] {
  return shortcutNavs(body);
}

/**
 * The disclosures that still hide part of one navigation copy: none inside the
 * copy, and none left closed between the copy and the page. The phone Menu is
 * the copy's own control, so opening it is how the copy is shown at all.
 */
function disclosuresHiding(copy: ShellCopy, page: ReturnType<typeof readShell>["page"]): string[] {
  return [...page.descendants(copy.scope), ...copy.scope.ancestors]
    .filter((element) => element.tag === "details")
    .filter((element) => !element.attrs.some((entry) => entry.name === "open"))
    .map((element) => element.text);
}

const WORKSPACE_PAIRS: readonly (readonly [string, string])[] = [
  ["Home", "/"],
  ["Search", "/search"],
  ["Due", "/due"],
  ["Clients", "/clients"],
  ["Tasks", "/tasks"],
  ["Work items", "/items"],
  ["Meetings", "/meetings"],
  ["Time", "/time"],
];

const PRIMARY_PAIRS: readonly (readonly [string, string])[] = [
  ...WORKSPACE_PAIRS,
  ["Archived", "/archived"],
];

/** Assert the nine exact ordered primary pairs, and which one is current. */
function assertPrimary(body: string, current: string | null, where: string): void {
  const shell = readShell(body);
  for (const nav of primaryNavs(body)) {
    assert.deepEqual(
      pairsOf(nav),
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
    assert.deepEqual(pairsOf(nav), [["Archived", "/archived"]], `${where} carries the separate Archived destination near the foot`);
    assert.deepEqual(
      nav.filter((link) => link.current === "page").map((link) => link.href),
      current === "/archived" ? ["/archived"] : [],
      `${where} marks Archived alone on the archived page`,
    );
  }
  assert.deepEqual(
    shell.currentWorkspaces(),
    current === null || current === "/archived" ? ["", ""] : [current, current],
    `${where} marks the same destination current in the rail and the phone menu`,
  );
}

/** Assert the exact active-client shortcuts, and which one is a location. */
function assertShortcuts(
  body: string,
  clientIds: readonly string[],
  current: string | null,
  where: string,
): void {
  const shell = readShell(body);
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
  assert.deepEqual(
    shell.currentShortcuts(),
    current === null ? ["", ""] : [`/clients/${current}`, `/clients/${current}`],
    `${where} marks the same shortcut current in both copies`,
  );
}


/** True when a link targets this origin: root-relative, with no scheme or authority. */
function isRootRelative(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//") && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href);
}

/**
 * The trusted scripts one fixture is explicitly permitted to emit, named
 * independently of whatever the response itself chose to carry. Every fixture
 * defaults to none, so a page that starts emitting the Time editor or the
 * timer bar where it never did fails here instead of passing because its own
 * policy agrees with its own document.
 */
type ExpectedScripts = readonly TrustedScriptName[];
const NO_SCRIPTS: ExpectedScripts = [];

/** The quoted source expression of one trusted script's exact inline bytes. */
function trustedExpression(name: TrustedScriptName): string {
  return `'${trustedScriptHash(name)}'`;
}

/** The SHA-256 source expression of one emitted inline script body. */
function digestExpression(body: string): string {
  const digest = createHash("sha256").update(Buffer.from(body, "utf8")).digest("base64");
  return `'sha256-${digest}'`;
}

/**
 * The shared assertion for every application HTML response, successful or a
 * correctable 400: the PAGE_HEADERS content-security policy (which permits
 * this origin's own linked stylesheet and inline style blocks), no script
 * beyond the trusted inline ones the fixture explicitly expects, no off-origin
 * asset, and a single main landmark with the skip link. The one linked
 * resource is the shared sheet at its content-addressed path, and the document
 * carries no inline copy of those bytes.
 */
function assertHtmlResponse(reply: Reply, where: string, scripts: ExpectedScripts = NO_SCRIPTS): void {
  assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/, `${where} is HTML`);
  assert.equal(reply.headers["cache-control"], "no-store", `${where} is never cached`);
  const basePolicy = PAGE_HEADERS["Content-Security-Policy"];
  const policy = String(reply.headers["content-security-policy"]);
  // Every script element in the document, opening tag included. Only a bare
  // inline <script> is ever permitted here: an attribute (src, nonce, async,
  // type, ...) is a script this assertion cannot vouch for, and an ordinary
  // fixture expects no script element at all.
  const scriptTags = [...reply.body.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
  const scriptBodies = [...reply.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  const closings = [...reply.body.matchAll(/<\/script\s*>/g)].length;
  for (const tag of scriptTags) {
    assert.equal(tag, "<script>", `${where} emits only bare inline script elements, never ${tag}`);
  }
  assert.equal(scriptTags.length, scriptBodies.length, `${where} pairs every script element with a body it opens`);
  assert.equal(closings, scriptTags.length, `${where} closes exactly the script elements it opens`);
  const expectedBodies = scripts.map(trustedExpression);
  assert.deepEqual(
    scriptBodies.map(digestExpression),
    expectedBodies,
    `${where} emits the trusted scripts expected for this fixture (${scripts.join(", ") || "none"})`,
  );
  const expectedPolicy =
    scripts.length === 0
      ? basePolicy
      : `${basePolicy}; script-src ${scripts.map(trustedExpression).join(" ")}`;
  assert.equal(
    policy,
    expectedPolicy,
    `${where} keeps the base PAGE_HEADERS CSP and authorizes exactly the expected trusted script hashes (${scripts.join(", ") || "none"})`,
  );
  assert.match(
    policy,
    /^default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'(; script-src 'sha256-[A-Za-z0-9+/=]+'( 'sha256-[A-Za-z0-9+/=]+')*)?$/,
    `${where} keeps default-src 'none', forbids broad script permissions and permits this origin's stylesheet`,
  );
  const styles = servedStyles(reply.body);
  assert.equal(styles.href, UI_STYLESHEET_PATH, `${where} links the shared sheet at its content-addressed URL`);
  assert.ok(!reply.body.includes(styles.shared), `${where} carries no inline copy of the shared sheet`);
  for (const link of new Page(reply.body).elements.filter((element) => element.tag === "link")) {
    assert.ok(isRootRelative(attrOf(link, "href")), `${where} links no off-origin asset`);
  }
  assert.ok(!/\son[a-z]+\s*=/.test(reply.body), `${where} carries no inline event handler`);
  const shell = readShell(reply.body);
  shell.main();
  const skip = shell.skipLink();
  assert.equal(skip.label, "Skip to main content", `${where} keeps the skip link`);
  assert.equal(skip.target?.tag, "main", `${where} resolves the skip link's fragment to the main landmark`);
}

/** The one New record disclosure and its five ordinary links, in order. */
function newLinks(body: string): Link[] {
  const disclosure = readShell(body).newRecord();
  assert.equal(disclosure.disclosure.summary, "New record", "the one creation disclosure is named in visible text");
  return disclosure.links.map((link) => ({ href: link.href, label: link.label, current: link.current }));
}

/** The one Location landmark of a document, as its entries in order. */
function locationOf(body: string): { href?: string; label: string; current: boolean }[] {
  return readShell(body)
    .location()
    .map((entry) => ({
      ...(entry.href === undefined ? {} : { href: entry.href }),
      label: entry.label,
      current: entry.current === "page",
    }));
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
  it("offers the eight destinations in both menus and follows every one to HTTP 200", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const home = await send(server.origin, { path: "/" });
      assert.equal(home.status, 200);
      assertHtmlResponse(home, "home");
      assertPrimary(home.body, "/", "home");
      // Both wordmarks name the product in visible text beside the drawn mark.
      const brands = readShell(home.body).productLinks();
      assert.equal(brands.length, 2, "the rail and the phone bar each open on a wordmark");
      for (const wordmark of brands) {
        assert.equal(wordmark.href, "/", "the wordmark is the one destination home");
        assert.match(wordmark.label, /^DevMesh.*Client operations$/, "the two-line brand names the product in visible text");
      }
      assert.deepEqual(
        locationOf(home.body),
        [
          { label: "Workspace", current: false },
          { label: "Home", current: true },
        ],
        "a global page names Workspace and its own section",
      );
      assert.equal(readShell(home.body).newRecord().disclosure.open, false, "New record arrives closed");
      assert.deepEqual(
        newLinks(home.body).map((link) => [link.label, link.href]),
        [
          ["Client", "/clients/new"],
          ["Task", "/new/task"],
          ["Work item", "/new/work-item"],
          ["Meeting", "/new/meeting"],
          ["Time entry", "/new/time-entry"],
        ],
      );
      assert.ok(!readShell(home.body).newRecord().element.outer.includes("<form"), "opening New… submits nothing");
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
                : link.href === "/new/time-entry"
                  ? "/time"
                  : "/meetings";
        assertPrimary(reply.body, expected, link.href);
        // The New… destinations are application documents too: each carries
        // the same CSP, no script or external asset and one main landmark. The
        // dedicated Time entry page is the one creation page that opts into the
        // fixed time-editor script.
        assertHtmlResponse(reply, link.href, link.href === "/new/time-entry" ? ["timeEditor"] : NO_SCRIPTS);
      }
      // Only the Time ledger opts into the fixed editor script; every other
      // primary destination stays script-free. Nothing here runs a timer, so no
      // fixture expects the timer bar.
      const primaryScripts: Readonly<Record<string, ExpectedScripts>> = { "/time": ["timeEditor"] };
      for (const [, href] of PRIMARY_PAIRS) {
        const reply = await send(server.origin, { path: href });
        assert.equal(reply.status, 200, href);
        // Every followed destination carries the shared document guarantees.
        assertHtmlResponse(reply, href, primaryScripts[href] ?? NO_SCRIPTS);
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
        // The workspace board is served at its own URL but belongs to Tasks.
        ["/kanban", "/tasks"],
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
        // The engagement, client and project detail pages opt into the shared
        // editor script for their scoped Start timer dialog's dependent
        // placement controls; every other destination stays script-free.
        if (/^\/(engagements|clients|projects)\/(?!new$)[^/]+$/.test(path)) assertHtmlResponse(reply, path, ["timeEditor"]);
        else assertHtmlResponse(reply, path);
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
      // The client page opts into the shared editor script for its scoped
      // Start timer dialog's dependent placement controls.
      assertHtmlResponse(detail, "the client named Due", ["timeEditor"]);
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
      assert.equal(layoutContextFor(`/tasks/${s.task.id}/move`, snapshot).section, "/tasks");
      assert.equal(layoutContextFor(`/meetings/${s.meeting.id}/transcripts/import`, snapshot).section, "/meetings");    } finally {
      await server.close();
    }
  });

  it("marks Tasks alone on every board and on a refused move", async () => {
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
        // The rail and the phone Menu each mark Tasks alone current, read from
        // that copy's own Primary landmark, and both Location landmarks name
        // the board as Tasks.
        const shell = readShell(reply.body);
        for (const copy of shell.copies()) {
          assert.deepEqual(
            copy.workspace.filter((link) => link.current === "page").map((link) => [link.label, link.href]),
            [["Tasks", "/tasks"]],
            `${path} marks Tasks alone current in the ${copy.name} copy`,
          );
        }
        assertPrimary(reply.body, "/tasks", path);
        assert.deepEqual(shell.locationTitles("masthead").slice(0, 2), ["Workspace", "Tasks"], `${path} reads Workspace then Tasks in the top bar`);
        assert.equal(shell.currentPlace("masthead"), "Tasks", `${path} names Tasks as the current place in the top bar`);
        assert.deepEqual(shell.locationTitles("menu").slice(0, 2), ["Workspace", "Tasks"], `${path} reads Workspace then Tasks in the Menu`);
        assert.equal(shell.currentPlace("menu"), "Tasks", `${path} names Tasks as the current place in the Menu`);
      }
      // A query-bearing board URL still classifies as Tasks, and a deeper shape
      // the router does not serve marks nothing.
      const queried = await send(server.origin, { path: "/kanban?scope=all" });
      assert.equal(queried.status, 200, "/kanban?scope=all");
      assertPrimary(queried.body, "/tasks", "/kanban?scope=all");
      assert.equal(
        layoutContextFor("/kanban/deeper", server.store.snapshot()).section,
        undefined,
        "an unknown deeper board path marks nothing",
      );
      // Submit the board's own rendered move form with an invalid status: the
      // scope and identity fields are the ones the page emitted, so the refusal
      // keeps the stored task's ancestry.
      const board = await send(server.origin, { path: `/clients/${s.clients[1].id}/kanban` });
      assert.equal(board.status, 200);
      assertHtmlResponse(board, "the move form's board");
      const card = readKanban(board.body).lanes.flatMap((lane) => lane.cards)[0];
      assert.ok(card?.move !== undefined, "the board renders a move form");
      const moveForm: Record<string, string> = { ...submittedValues(card!.move!) };
      moveForm["status"] = "not_a_status";
      const refused = await send(server.origin, {
        method: "POST",
        path: card!.move!.action,
        form: moveForm,
      });
      assert.equal(refused.status, 400);
      assertHtmlResponse(refused, "a refused move");
      assertPrimary(refused.body, "/tasks", "a refused move");
      // The breadcrumb is the stored task's own chain, in hierarchy order.
      assert.deepEqual(
        readShell(refused.body).ancestry().map((entry) => entry.href),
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
      assert.deepEqual(
        readShell(refused.body).ancestry().map((entry) => entry.href),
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
      assert.deepEqual(
        readShell(engagementRefused.body).ancestry().map((entry) => entry.href),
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
      assert.deepEqual(
        readShell(projectRefused.body).ancestry().map((entry) => entry.href),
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
      assertHtmlResponse(first, "the first passage page", ["passageBookmark"]);
      assertPrimary(first.body, "/meetings", "the first passage page");
      // The source route's own segments carry encoded ids, so the meeting id has
      // to be decoded from the path for the shortcut to be current at all.
      assertShortcuts(first.body, s.clients.map((c) => c.id), s.clients[1].id, "the first passage page");
      const laterHref = /rel="next" href="([^"]*)"/.exec(first.body)?.[1];
      assert.ok(laterHref !== undefined, "the first page links a later page");
      const later = await send(server.origin, { path: unescapeHtml(laterHref) });
      assert.equal(later.status, 200);
      assertHtmlResponse(later, "a later passage page", ["passageBookmark"]);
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
      for (const links of readShell(detail.body).shortcutLinks()) {
        assert.ok(
          !links.some((link) => link.href === `/clients/${s.archived.id}`),
          "the archived client keeps no shortcut",
        );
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
      const shell = readShell(reply.body);
      shell.main();
      assert.equal(shell.skipLink().target?.tag, "main", "the skip link reaches the one main landmark");
    } finally {
      await server.close();
    }
  });

  it("keeps the phone-first grid, the 901 px switch and the protected primary rules", () => {
    // The phone shell is one shrinking column, the desktop switch is at 901 px,
    // the phone Menu is hidden there and the sidebar is shown.
    assert.match(UI_STYLE, /\.layout\{display:grid/);
    assert.match(UI_STYLE, /@media \(min-width:901px\)/);
    // The laptop width hides the phone Menu whole and shows the desktop-only
    // Location sibling beside it, so the top bar reads its landmark outside the
    // Menu. Only the icon-only summary also steps aside explicitly.
    assert.match(UI_STYLE, /\.masthead \.phone-menu\{display:none\}/);
    assert.match(UI_STYLE, /\.masthead \.phone-menu>summary\{display:none\}/);
    assert.match(UI_STYLE, /\.masthead \.desktop-location\{display:block/);
    assert.match(UI_STYLE, /\.sidebar\{grid-area:sidebar;background:var\(--nav\)/);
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
    // Only a primary destination takes the bold, filled, leading-striped
    // treatment; a shortcut keeps the rail surface and the ordinary link weight,
    // its dot carrying the client's own palette tone.
    const resting = /[.]primary-nav a,[.]archived-nav a\{([^}]*)\}/.exec(UI_STYLE);
    assert.ok(resting !== null, "the grouped destination rule is present");
    assert.match(resting[1], /font-weight:var\(--weight-normal\)/, "inactive destinations take ordinary link weight");
    assert.doesNotMatch(resting[1], /background:/, "an inactive destination rests unfilled");
    assert.ok(!/\.client-shortcuts a\[aria-current=location\]\{[^}]*background:/.test(UI_STYLE), "the current shortcut is not a second filled row");
    const dot = /[.]client-shortcuts a::before\{([^}]*)\}/.exec(UI_STYLE);
    assert.ok(dot !== null, "the shortcut dot rule is present");
    assert.match(dot[1], /background-color:var\(--dot-odd\)/, "the dot takes the client's first palette tone");
    assert.ok(!/\.client-shortcuts[^{]*\{[^}]*#[0-9a-f]{3,6}/i.test(UI_STYLE), "no literal colour in the shortcut rules");
    // Header controls and long shortcut names wrap within shrinking columns.
    assert.match(UI_STYLE, /\.masthead\{[^}]*flex-wrap:wrap/);
    assert.match(UI_STYLE, /\.primary-nav a[,{][^}]*overflow-wrap:anywhere/);
  });

  it("builds the New… hrefs when the menu renders, after the chooser module initializes", () => {
    // `src/layout.ts` and `src/create-start-pages.ts` import each other. A child
    // loads the chooser first and renders one frame, so a New… href evaluated
    // at module initialization would read `createStartHref` before its family
    // table exists and throw; rendered at call time the five links are correct.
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
    assert.equal(readShell(document).newRecord().disclosure.open, false, "exactly one closed New… disclosure");
    assert.deepEqual(
      newLinks(document).map((link) => [link.label, link.href]),
      [
        ["Client", "/clients/new"],
        ["Task", "/new/task"],
        ["Work item", "/new/work-item"],
        ["Meeting", "/new/meeting"],
        ["Time entry", "/new/time-entry"],
      ],
      "the first rendered frame carries the five creation links",
    );
    assertPrimary(document, null, "a context with no section");
  });
});

describe("app frame: the full-width masthead and the visible shortcuts", () => {
  it("serves a viewport-wide masthead with the wordmark home link and a closed New…", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const reply = await send(server.origin, { path: "/tasks" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "/tasks");
      const shell = readShell(reply.body);
      const creation = shell.newRecord();
      assert.equal(creation.disclosure.summary, "New record");
      assert.equal(creation.disclosure.open, false, "New record arrives closed");
      assert.deepEqual(
        creation.links.map((link) => link.href),
        ["/clients/new", "/new/task", "/new/work-item", "/new/meeting", "/new/time-entry"],
        "the five creation links, in order",
      );
      // The rail's own copy names its Workspace list in its own visible title,
      // read inside the rail alone and never from the breadcrumb's `Workspace`.
      const rail = shell.copy("rail");
      assert.equal(rail.workspaceTitle, "Workspace", "the rail titles its own workspace navigation");
      assert.ok(
        rail.scope.outer.includes('<div class="nav-title">Workspace</div>'),
        "the rail's title sits beside the rail's primary landmark",
      );
      // One creation disclosure, at the trailing edge of the top bar beside
      // the Location landmark.
      const desktop = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){"));
      assert.ok(desktop.includes(".masthead .new-menu{margin-left:auto}"), "the creation disclosure sits at the trailing edge on desktop");
      assert.ok(
        !rail.scope.outer.includes('aria-label="Location"'),
        "the rail's copy holds no breadcrumb, so its title is never a breadcrumb entry",
      );
      // The eight ordered primary destinations are unchanged in both copies.
      assertPrimary(reply.body, "/tasks", "/tasks");
      // The skip link points at the one main landmark, whose only h1 is the
      // page's own title; the document carries no second heading anywhere.
      assert.equal(shell.skipLink().label, "Skip to main content");
      assert.equal(shell.skipLink().target?.tag, "main", "the skip target is the main landmark");
      assert.deepEqual(shell.headings(), ["Tasks"], "one Tasks heading inside main");
      const sole = shell.soleHeading();
      assert.equal(sole.heading.text, "Tasks", "the document's one and only h1 is the Tasks heading");
      assert.equal(sole.main.id, "main", "and it sits inside the main landmark");
      // The Location landmark is visible and names Workspace and the section.
      assert.deepEqual(shell.locationTitles(), ["Workspace", "Tasks"]);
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
      const shell = readShell(detail.body);
      const copies = shell.copies();
      assert.equal(copies.length, 2, "one visible copy per presentation");
      for (const copy of copies) {
        // Each copy shows its own visible "Client shortcuts" title beside its
        // links, so the list is one named navigation rather than a bare column.
        assert.equal(copy.shortcutTitle, "Client shortcuts", `the ${copy.name} copy titles its own shortcuts`);
        assert.deepEqual(
          copy.shortcuts.map((link) => [link.label, link.href]),
          s.clients.map((client) => [client.name, `/clients/${encodeURIComponent(client.id)}`]),
          "the active clients in stored order with their encoded detail hrefs",
        );
        assert.deepEqual(
          copy.shortcuts.filter((link) => link.current === "location").map((link) => link.label),
          [s.clients[1].name],
          "only the detail page's own client is the current location",
        );
        // The links are reachable in that copy as it is shown: no disclosure
        // inside it, and nothing closed between it and the rest of the page.
        assert.deepEqual(
          disclosuresHiding(copy, shell.page),
          [],
          `the ${copy.name} copy shows its shortcuts without opening another disclosure`,
        );
      }
      assertShortcuts(detail.body, s.clients.map((client) => client.id), s.clients[1].id, "the client detail page");
      assert.ok(!detail.body.includes(`/clients/${s.archived.id}`), "the archived client is omitted");
      // A 200-character unbroken name is carried whole and wraps in the rail.
      const long = await server.store.createClient({ name: "N".repeat(200) });
      const withLong = await send(server.origin, { path: `/clients/${long.id}` });
      for (const links of readShell(withLong.body).shortcutLinks()) {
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
    assert.match(desktop, /\.sidebar\{grid-area:sidebar;background:var\(--nav\);[^}]*border-right:1px solid var\(--navline\)/, "the rail surface reaches the document bottom");
    assert.match(desktop, /\.sidebar \.rail-inner\{[^}]*position:sticky/, "the rail content sticks to the viewport");
    assert.match(desktop, /\.sidebar \.rail-inner\{[^}]*height:100vh;height:100dvh/, "the inner column is a viewport tall, with the fallback first");
    assert.match(desktop, /\.sidebar \.rail-inner\{[^}]*overflow-y:auto/, "an overfull inner column scrolls to Archived");
    assert.match(desktop, /\.sidebar \.nav-foot\{[^}]*margin-top:auto/, "Archived sits at the foot on short pages");
    assert.match(desktop, /grid-template-rows:auto minmax\(0,1fr\)/, "the masthead keeps a content-sized row");
    // A list long enough to scroll still carries Archived at its foot.
    const document = renderLayoutDocument(
      { clients: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, name: `Client ${i}` })), ancestry: [] },
      "Home",
      "<p>body</p>",
    );
    assert.equal(readShell(document).shortcutLandmarkCount(), 2, "both presentations carry the long list");
    for (const nav of archivedLinks(document)) {
      assert.deepEqual(nav.map((link) => link.href), ["/archived"], "Archived stays at the foot");
    }
  });

  it("keeps the brand and both navigation copies inside the rail's own inner column", () => {
    const document = renderLayoutDocument({ clients: [{ id: "client-1", name: "Acme" }], ancestry: [] }, "Home", "<p>body</p>");
    const rail = readShell(document).scope("rail");
    // The rail is one surface; its brand and the shared navigation fragment sit
    // in an inner column of their own, so the surface can reach the document
    // bottom while that column stays sticky and scrollable within the viewport.
    assert.ok(rail.outer.includes('class="rail-inner"'), "the rail holds its own inner column");
    assert.ok(rail.outer.includes('<a class="brand ui-link" href="/">'), "the inner column opens on the rail brand");
    assert.ok(rail.outer.includes('aria-label="Primary"'), "and carries the one navigation fragment");
    assert.ok(rail.outer.includes('aria-label="Archived"'), "with Archived at its foot");
    // The rail's navigation is the same fragment the phone Menu carries, emitted
    // once for each presentation and never re-derived.
    assert.equal(readShell(document).shortcutLandmarkCount(), 2, "the fragment appears once per presentation");
  });

  it("reads Workspace then its section above a page introduction with no intervening band", async () => {
    const server = await running();
    try {
      await seed(server.store);
      for (const [path, section, href, heading] of [
        ["/clients/new", "Clients", "/clients", "Add client"],
        ["/new/task", "Tasks", "/tasks", "Add task"],
      ] as const) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path + " answers a GET");
        const shell = readShell(reply.body);
        assert.deepEqual(shell.locationLabels(), ["Workspace", section], path + " names Workspace then its section");
        assert.deepEqual(shell.currentWorkspaces(), [href, href], path + " marks its own section current in both copies");
        assert.deepEqual(shell.headings(), [heading], path + " introduces its own page");
        // The introduction is the first thing inside main, directly under the
        // bar, so no breadcrumb band sits between them.
        assert.equal(shell.main().children[0]?.tag, "h1", path + " opens main with its own heading");
        assert.equal(shell.location().length, 2, path + " carries exactly the Workspace and section entries");
        assert.deepEqual(
          newLinks(reply.body).map((link) => link.label),
          ["Client", "Task", "Work item", "Meeting", "Time entry"],
          path + " keeps New record in the same bar",
        );
      }
    } finally {
      await server.close();
    }
  });

  it("gives each shortcut a dot tone fixed by its stored id alone", () => {
    const document = renderLayoutDocument(
      {
        clients: [
          { id: "client-1", name: "First" },
          { id: "client-2", name: "Second" },
          { id: "client-10", name: "Tenth" },
          { id: "client-3", name: "Third" },
          { id: "opaque", name: "Opaque" },
        ],
        ancestry: [],
      },
      "Home",
      "<p>body</p>",
    );
    const shell = readShell(document);
    // Only an id of `client-` plus decimal digits whose final digit is even
    // earns the second tone; every other id, including an opaque one, keeps the
    // first. The tone is a property of the stored id alone.
    assert.deepEqual(
      shell.copy("rail").shortcuts.map((shortcut) => [shortcut.label, shortcut.href]),
      [
        ["First", "/clients/client-1"],
        ["Second", "/clients/client-2"],
        ["Tenth", "/clients/client-10"],
        ["Third", "/clients/client-3"],
        ["Opaque", "/clients/opaque"],
      ],
      "the shortcuts keep stored order with their encoded hrefs",
    );
    const toneOf = (copy: ShellCopy): string[] =>
      shell.page
        .descendants(copy.scope)
        .filter((element) => element.tag === "a" && (element.href ?? "").startsWith("/clients/"))
        .map((anchor) => (anchor.attrs.some((entry) => entry.name === "data-dot-tone") ? "teal" : "lavender"));
    assert.deepEqual(
      toneOf(shell.copy("rail")),
      ["lavender", "teal", "teal", "lavender", "lavender"],
      "odd ids keep the first tone, even ids take the second and an opaque id falls back",
    );
    assert.deepEqual(
      toneOf(shell.copy("phone-menu")),
      ["lavender", "teal", "teal", "lavender", "lavender"],
      "the phone Menu carries the same tones, because both copies are one fragment",
    );
  });

  it("removes the shortcut landmark entirely when no client is active", () => {
    const document = renderLayoutDocument({ clients: [], ancestry: [] }, "Home", "<p>body</p>");
    assert.equal(readShell(document).shortcutLandmarkCount(), 0, "no landmark with no clients");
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
      assert.deepEqual(readShell(reply.body).locationLabels(), ["Workspace", "Tasks", HOSTILE_CLIENT, "Discovery", "Prototype"], "the linked chain stays visible");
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
      assert.equal(readShell(reply.body).skipLink().target?.tag, "main", "the skip target exists");
      assert.deepEqual(readShell(reply.body).headings(), ["Ship it"], "one task heading inside main");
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
      // Eight Workspace destinations, and only Home marked, whatever the
      // client named Due is called.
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

  it("offers one top-bar creation disclosure whose five anchors resolve as GETs", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "/clients");
      assert.equal(readShell(reply.body).newRecord().disclosure.summary, "New record", "one creation disclosure");
      assert.deepEqual(
        newLinks(reply.body).map((link) => [link.label, link.href]),
        [
          ["Client", "/clients/new"],
          ["Task", "/new/task"],
          ["Work item", "/new/work-item"],
          ["Meeting", "/new/meeting"],
          ["Time entry", "/new/time-entry"],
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

  it("keeps the phone Menu and the rail carrying the same eight destinations", async () => {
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

describe("app frame: the shell reader's three acceptance cases", () => {
  it("D1: marks Clients current in both navigation copies of a client's page", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const due = s.clients[0];
      assert.equal(due.name, "Due", "the first seeded client is named exactly Due");
      const reply = await send(server.origin, { path: `/clients/${due.id}` });
      assert.equal(reply.status, 200);
      // The client page opts into the shared editor script for its scoped
      // Start timer dialog's dependent placement controls.
      assertHtmlResponse(reply, "the client's own page", ["timeEditor"]);
      const shell = readShell(reply.body);
      // The rail and the phone Menu each name Clients as their current
      // Workspace destination, read from that copy's own Primary landmark.
      assert.deepEqual(shell.currentWorkspaces(), ["/clients", "/clients"], "Clients is current in the rail and the phone menu");
      for (const copy of shell.copies()) {
        assert.equal(
          copy.workspace.find((link) => link.current === "page")?.label,
          "Clients",
          `the ${copy.name} copy names Clients as its current destination`,
        );
      }
      // Due is the current client shortcut in both copies, at its own href.
      assert.deepEqual(
        shell.currentShortcuts(),
        [`/clients/${due.id}`, `/clients/${due.id}`],
        "Due is the current client shortcut in both copies",
      );
      for (const copy of shell.copies()) {
        assert.equal(
          copy.shortcuts.find((link) => link.current === "location")?.label,
          "Due",
          `the ${copy.name} copy marks Due as its current shortcut`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("D2: marks Due current and reads Workspace then Due from Location", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const reply = await send(server.origin, { path: `/due?client=${s.clients[0].id}` });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "the Due filter in that workspace");
      const shell = readShell(reply.body);
      assert.deepEqual(shell.currentWorkspaces(), ["/due", "/due"], "Due is the current workspace destination in both copies");
      assert.deepEqual(shell.locationLabels(), ["Workspace", "Due"], "the Location breadcrumb reads Workspace then Due");
      assert.equal(shell.currentPlace(), "Due", "Due is the current place");
      assert.deepEqual(shell.ancestry(), [], "a filtered list invents no ancestor links");
    } finally {
      await server.close();
    }
  });

  it("D3: finds the closed New record disclosure and its five destinations in order", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const reply = await send(server.origin, { path: "/tasks" });
      assert.equal(reply.status, 200);
      assertHtmlResponse(reply, "/tasks");
      const creation = readShell(reply.body).newRecord();
      assert.equal(creation.disclosure.summary, "New record", "the disclosure is named in its own summary");
      assert.equal(creation.disclosure.open, false, "the New record disclosure arrives closed");
      assert.deepEqual(
        creation.links.map((link) => link.href),
        ["/clients/new", "/new/task", "/new/work-item", "/new/meeting", "/new/time-entry"],
        "the five creation destinations, in order",
      );
      // Each destination the disclosure names answers a GET on this server.
      for (const link of creation.links) {
        const target = await send(server.origin, { path: link.href });
        assert.equal(target.status, 200, `${link.href} answers a GET`);
      }
    } finally {
      await server.close();
    }
  });
});

describe("app frame: same-named clients in the shared shortcuts", () => {
  const NAME = "Northwind Advisory";
  const expected = [
    [`${NAME} (Client #1)`, "/clients/client-1"],
    [`${NAME} (Client #2)`, "/clients/client-2"],
    [`${NAME} (Client #3)`, "/clients/client-3"],
    [`${NAME} (Client #4)`, "/clients/client-4"],
  ] as const;

  it("numbers each same-named shortcut in both presentations across the shell", async () => {
    const server = await running();
    try {
      for (let n = 1; n <= 4; n += 1) {
        const client = await server.store.createClient({ name: NAME });
        assert.equal(client.id, `client-${n}`);
      }

      const paths: readonly [string, string | null][] = [
        ["/clients", null],
        ["/clients/client-1", "client-1"],
        ["/meetings", null],
        ["/new/task", null],
        ["/archived", null],
        ["/kanban", null],
        ["/new/work-item", null],
        ["/new/meeting", null],
      ];
      for (const [path, currentClient] of paths) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, `${path}: ${reply.body}`);
        const copies = readShell(reply.body).copies();
        assert.equal(copies.length, 2, `${path}: one visible copy per presentation`);
        for (const copy of copies) {
          assert.equal(copy.shortcutTitle, "Client shortcuts", `${path}: ${copy.name} titles its shortcuts`);
          assert.deepEqual(
            copy.shortcuts.map((link) => [link.label, link.href]),
            expected,
            `${path}: the ${copy.name} copy numbers the same-named clients in stored order`,
          );
          assert.deepEqual(
            copy.shortcuts.filter((link) => link.current === "location").map((link) => link.href),
            currentClient === null ? [] : [`/clients/${currentClient}`],
            `${path}: the ${copy.name} copy marks exactly the current client`,
          );
        }
      }
    } finally {
      await server.close();
    }
  });
});
