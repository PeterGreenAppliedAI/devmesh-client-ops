import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml, PAGE_HEADERS, renderPage, renderFormError, FormError } from "../src/html.ts";
import { cascadeStyle, servedStyles } from "./stylesheet.ts";
import { Page } from "./page-reader.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import {
  layoutContextFor,
  layoutContextForFormError,
  renderLayoutDocument,
  type LayoutContext,
} from "../src/layout.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { readShell, type ShellLink } from "./shell-page.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "layout-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start a server over a real on-disk store, on an ephemeral port. */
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

/** Send a request over loopback HTTP with the explicit canonical Host header. */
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
  readonly controls: Record<string, string>;
}

function parseForm(document: string): ParsedForm {
  const controls: Record<string, string> = {};
  const form = /<form[^>]*>([\s\S]*?)<\/form>/.exec(document);
  assert.ok(form !== null, "page has a form");
  const action = /<form[^>]*\saction="([^"]*)"/.exec(form[0]);
  assert.ok(action !== null, "the form has an action");
  const inner = form[1];
  for (const match of inner.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
    controls[unescapeHtml(match[1])] = unescapeHtml(match[2]);
  }
  for (const match of inner.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) {
    controls[unescapeHtml(match[1])] = unescapeHtml(match[2]);
  }
  for (const match of inner.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const options = [...match[2].matchAll(/<option value="([^"]*)"([^>]*)>([\s\S]*?)<\/option>/g)];
    const selected = options.find((option) => option[2].includes("selected")) ?? options[0];
    controls[unescapeHtml(match[1])] = selected === undefined ? "" : unescapeHtml(selected[1]);
  }
  return { action: unescapeHtml(action[1]), controls };
}

/** The single main landmark's content, read through the shell reader. */
function mainContentOf(body: string): string {
  return readShell(body).main().outer;
}

/** The stylesheets the document applies, in cascade order. */
function styleOf(body: string): string {
  return cascadeStyle(body);
}

/** A client, engagement, project, task, item and meeting for the HTTP checks. */
interface Records {
  readonly client: { id: string; name: string };
  readonly other: { id: string; name: string };
  readonly engagement: { id: string; name: string };
  readonly project: { id: string; name: string };
  readonly task: { id: string; title: string };
  readonly item: { id: string; title: string };
  readonly meeting: { id: string; title: string };
}

async function seed(store: Store): Promise<Records> {
  // Hostile characters in stored names must appear only escaped.
  const client = await store.createClient({ name: 'Acme <Ltd> & "partners"' });
  const other = await store.createClient({ name: "Other <client>" });
  const engagement = await store.createEngagement({
    clientId: client.id,
    name: "Discovery <phase>",
  });
  const project = await store.createProject({
    engagementId: engagement.id,
    name: "Prototype & pilot",
  });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Draft <spec>",
    status: "open",
  });
  const item = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    title: 'Blocked "today"',
    kind: "blocker",
    state: "open",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Kickoff <call>",
    date: "2026-01-15",
  });
  return { client, other, engagement, project, task, item, meeting };
}

/** The linked ancestor entries of the Location landmark, in order. */
function ancestryOf(body: string): { href: string; label: string }[] {
  return readShell(body).ancestry();
}

/** Every named place of the Location landmark (the root and the current one). */
function locationTexts(body: string): string[] {
  return readShell(body)
    .location()
    .filter((entry) => entry.href === undefined)
    .map((entry) => entry.label);
}

/** One link as the reader returns it, with its current marker as a boolean. */
function asLink(link: ShellLink): { href: string; label: string; current: boolean } {
  return { href: link.href, label: link.label, current: link.current === "page" };
}

/** The navigation links of the rail's copy: Workspace first, then Archived. */
function navLinks(body: string): { href: string; label: string; current: boolean }[] {
  const rail = readShell(body).copy("rail");
  return [...rail.workspace, ...rail.archived].map(asLink);
}

/** The client-shortcut links of the rail's copy, in stored order. */
function shortcutLinks(body: string): { href: string; label: string; current: boolean }[] {
  return readShell(body)
    .copy("rail")
    .shortcuts.map((link) => ({ ...asLink(link), current: link.current === "location" }));
}

/** The one New record disclosure's creation links, in order. */
function newMenuLinks(body: string): { href: string; label: string }[] {
  return readShell(body)
    .newRecord()
    .links.map((link) => ({ href: link.href, label: link.label }));
}

/** The nine fixed primary destinations, in order, as name/href pairs. */
const PRIMARY_PAIRS = [
  ["Home", "/"],
  ["Search", "/search"],
  ["Due", "/due"],
  ["Clients", "/clients"],
  ["Tasks", "/tasks"],
  ["Work items", "/items"],
  ["Meetings", "/meetings"],
  ["Time", "/time"],
  ["Archived", "/archived"],
] as const;

/** The header's five New… destinations, in order, New client first. */
const NEW_PAIRS = [
  ["Client", "/clients/new"],
  ["Task", "/new/task"],
  ["Work item", "/new/work-item"],
  ["Meeting", "/new/meeting"],
  ["Time entry", "/new/time-entry"],
] as const;

// ---------------------------------------------------------------------------
// Pure layout context
// ---------------------------------------------------------------------------

describe("layout context", () => {
  it("builds ancestry from known records and keeps global pages ancestor-free", async () => {
    const store = await openStore(tempDir());
    try {
      const records = await seed(store);
      const snapshot = store.snapshot();

      const clientContext = layoutContextFor(`/clients/${records.client.id}`, snapshot);
      assert.deepEqual(clientContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
      ]);
      assert.equal(clientContext.activeClientId, records.client.id);

      const projectContext = layoutContextFor(`/projects/${records.project.id}`, snapshot);
      assert.deepEqual(projectContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
        `/engagements/${records.engagement.id}`,
        `/projects/${records.project.id}`,
      ]);

      // A work record shows the full known ancestor chain, not itself.
      const taskContext = layoutContextFor(`/tasks/${records.task.id}`, snapshot);
      assert.deepEqual(taskContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
        `/engagements/${records.engagement.id}`,
        `/projects/${records.project.id}`,
      ]);
      // An engagement-only item has no project in its chain.
      const itemContext = layoutContextFor(`/items/${records.item.id}`, snapshot);
      assert.deepEqual(itemContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
        `/engagements/${records.engagement.id}`,
      ]);
      const meetingContext = layoutContextFor(`/meetings/${records.meeting.id}`, snapshot);
      assert.deepEqual(meetingContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
        `/engagements/${records.engagement.id}`,
        `/projects/${records.project.id}`,
      ]);

      // Global pages carry no invented ancestors.
      for (const path of ["/", "/health", "/clients", "/clients/new", "/engagements/new", "/projects/new"]) {
        const context = layoutContextFor(path, snapshot);
        assert.deepEqual(context.ancestry, [], path);
        assert.equal(context.activeClientId, undefined, path);
      }
      // Every active client is in the navigation; the other client too.
      assert.deepEqual(
        clientContext.clients.map((entry) => entry.id).sort(),
        [records.client.id, records.other.id].sort(),
      );
    } finally {
      await store.close();
    }
  });

  it("excludes effectively archived clients from navigation", async () => {
    const store = await openStore(tempDir());
    try {
      const records = await seed(store);
      await store.setArchived("client", records.other.id, true);
      const context = layoutContextFor("/clients", store.snapshot());
      assert.deepEqual(
        context.clients.map((entry) => entry.id),
        [records.client.id],
      );
    } finally {
      await store.close();
    }
  });

  it("uses a collection-create refusal's validated parent for its ancestry", async () => {
    const store = await openStore(tempDir());
    try {
      const records = await seed(store);
      const snapshot = store.snapshot();
      const clientFailure = new FormError(
        "name must be nonblank",
        {},
        [],
        [{ name: "clientId", label: "Client", hidden: true, value: records.client.id }],
        "/engagements/new",
      );
      const clientContext = layoutContextForFormError(clientFailure.fields, "/engagements/new", snapshot);
      assert.deepEqual(clientContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
      ]);
      assert.equal(clientContext.activeClientId, records.client.id);

      const projectFailure = new FormError(
        "name must be nonblank",
        {},
        [],
        [{ name: "engagementId", label: "Engagement", hidden: true, value: records.engagement.id }],
        "/projects/new",
      );
      const projectContext = layoutContextForFormError(projectFailure.fields, "/projects/new", snapshot);
      assert.deepEqual(projectContext.ancestry.map((link) => link.href), [
        `/clients/${records.client.id}`,
        `/engagements/${records.engagement.id}`,
      ]);

      // A create form with no parent control invents nothing.
      const noParent = layoutContextForFormError([], "/clients/new", snapshot);
      assert.deepEqual(noParent.ancestry, []);
    } finally {
      await store.close();
    }
  });

  it("keeps renderPage usable without context and escapes every rendered value", () => {
    const bare = renderPage("Plain", "<p>body</p>");
    assert.match(bare.html, /<title>Plain<\/title>/);
    assert.match(bare.html, /<h1>Plain<\/h1>/);
    assert.match(bare.html, /<p>body<\/p>/);
    assert.equal(bare.layout, undefined);
    // Without explicit headers a page carries the standard page headers.
    assert.deepEqual(bare.headers, PAGE_HEADERS);

    const context: LayoutContext = {
      clients: [{ id: "c1", name: "<evil> & \"x\"" }],
      activeClientId: "c1",
      ancestry: [{ id: "c1", name: "<evil> & \"x\"", href: "/clients/c1" }],
    };
    const document = renderPage("Title <x>", "<p>body</p>", context);
    assert.equal(document.layout, context);
    assert.equal(readShell(document.html).main().id, "main", "the document has its one main landmark");
    assert.ok(!document.html.includes("<evil>"));
    assert.ok(document.html.includes(escapeHtml('<evil> & "x"')));
    assert.ok(document.html.includes(escapeHtml("Title <x>")));

    const failure = new FormError("bad", { name: "x" }, [], [], "/");
    const failurePage = renderFormError(failure, "Check the form", context);
    assert.equal(readShell(failurePage.html).main().id, "main", "the correction page keeps its main landmark");
    assert.equal(readShell(failurePage.html).skipLink().label, "Skip to main content", "and its skip link");
    assert.equal(failurePage.layout, context);
  });

  it("keeps the standard page headers on a page it wraps", () => {
    const context: LayoutContext = {
      clients: [],
      ancestry: [],
    };
    const wrapped = renderPage("Title", "<p>body</p>", context);
    assert.deepEqual(wrapped.headers, PAGE_HEADERS);
    assert.equal(wrapped.layout, context);
  });

  it("renders the shell directly with one main landmark and keyboard-operable controls", () => {
    const html = renderLayoutDocument(
      { clients: [{ id: "c1", name: "Acme" }], activeClientId: "c1", ancestry: [] },
      "Home",
      "<p>body</p>",
    );
    const shell = readShell(html);
    assert.equal(shell.main().id, "main", "one main landmark");
    assert.equal(shell.skipLink().label, "Skip to main content");
    assert.equal(shell.skipLink().target?.tag, "main", "the skip link reaches main");
    // Both navigation copies are the same Primary landmark and the phone Menu
    // is a native, closed disclosure whose accessible name is Menu while it
    // prints no text of its own: the icon-only control is named by aria-label.
    assert.equal(shell.menu().disclosure.name, "Menu");
    assert.equal(shell.menu().disclosure.summary, "", "the closed Menu is icon-only");
    assert.equal(shell.menu().disclosure.open, false);
    assert.deepEqual(shell.workspaceLinks()[0], shell.workspaceLinks()[1]);
    assert.deepEqual(shell.currentShortcuts(), ["/clients/c1", "/clients/c1"], "the one active client is the current shortcut in both copies");
  });
});

// ---------------------------------------------------------------------------
// HTTP layout
// ---------------------------------------------------------------------------

describe("layout: every application page is wrapped in the shared shell", () => {
  it("wraps home and health as global pages with navigation and no ancestors", async () => {
    const server = await running();
    try {
      const records = await seed(server.store);
      for (const path of ["/", "/health"]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
        mainContentOf(reply.body);
        assert.deepEqual(ancestryOf(reply.body), [], `${path} has no invented ancestors`);
        // The Location landmark is present, naming the Workspace root and the
        // page's own section as text, with no invented link.
        assert.deepEqual(
          locationTexts(reply.body),
          ["Workspace", path === "/" ? "Home" : "Health"],
          `${path} names the Workspace root and its own place`,
        );
        const links = navLinks(reply.body);
        assert.deepEqual(
          links.map((link) => [link.label, link.href]),
          PRIMARY_PAIRS.map((pair) => [...pair]),
          `${path} carries the nine fixed destinations in order`,
        );
        // The one global destination marks its own section current.
        assert.deepEqual(
          links.filter((link) => link.current).map((link) => link.href),
          path === "/" ? ["/"] : [],
          `${path} marks only its own primary destination`,
        );
        if (path === "/") {
          // The served Home breadcrumb names Workspace then the current Home
          // place, with the grid icon before Workspace and one decorative right
          // chevron between them, read from the rendered document.
          assert.deepEqual(
            readShell(reply.body).breadcrumb(),
            [
              { label: "Workspace", href: undefined, current: "", glyph: "grid", separator: "" },
              { label: "", href: undefined, current: "", glyph: "right", separator: "right" },
              { label: "Home", href: undefined, current: "page", glyph: "", separator: "" },
            ],
            "the served Home breadcrumb is the grid icon, Workspace, the right chevron and the current Home, in order",
          );
        }
        const shortcuts = shortcutLinks(reply.body);
        assert.deepEqual(
          shortcuts.map((link) => link.href),
          [`/clients/${records.client.id}`, `/clients/${records.other.id}`],
          `${path} lists the active clients in stored order`,
        );
        assert.ok(!shortcuts.some((link) => link.current), `${path} has no current client shortcut`);
        // New client is still reachable from the header, first of the New… links.
        assert.deepEqual(
          newMenuLinks(reply.body).map((link) => [link.label, link.href]),
          NEW_PAIRS.map((pair) => [...pair]),
          `${path} offers New client first among the New… links`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("preserves the page's own headers when wrapping it in the shell", async () => {
    const store = await openStore(tempDir());
    const pageHeaders: Readonly<Record<string, string>> = Object.freeze({
      ...PAGE_HEADERS,
      "X-Layout-Marker": "kept",
    });
    const server = await startServer({
      store,
      port: 0,
      routes: {
        home: {
          get: {
            method: "GET",
            render: () => ({ ...renderPage("Custom", "<p>body</p>"), headers: pageHeaders }),
          },
        },
        health: { get: { method: "GET", render: () => renderPage("Health", "<p>ok</p>") } },
      },
    });
    try {
      const reply = await send(server.origin, { path: "/" });
      assert.equal(reply.status, 200);
      // The page was wrapped in the shell, and its own headers survived.
      mainContentOf(reply.body);
      assert.equal(reply.headers["x-layout-marker"], "kept");
      assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.equal(
        reply.headers["content-security-policy"],
        "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "the wrapped page keeps default-src 'none' and permits this origin's linked sheet",
      );
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("shows correct ancestry, title and escaped names on hierarchy, work and meeting pages", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);
      const cases: Array<{ path: string; chain: string[]; title: string; section: string }> = [
        {
          path: `/clients/${r.client.id}`,
          chain: [`/clients/${r.client.id}`],
          title: r.client.name,
          section: "/clients",
        },
        {
          path: `/clients/${r.client.id}/edit`,
          chain: [`/clients/${r.client.id}`],
          title: "Edit client",
          section: "/clients",
        },
        {
          path: `/engagements/${r.engagement.id}`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
          title: r.engagement.name,
          section: "/clients",
        },
        {
          path: `/engagements/${r.engagement.id}/edit`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
          title: "Edit engagement",
          section: "/clients",
        },
        {
          path: `/projects/${r.project.id}`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
          title: r.project.name,
          section: "/clients",
        },
        {
          path: `/projects/${r.project.id}/edit`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
          title: "Edit project",
          section: "/clients",
        },
        {
          path: `/tasks/${r.task.id}`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
          title: r.task.title,
          section: "/tasks",
        },
        {
          path: `/tasks/${r.task.id}/edit`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
          title: "Edit task",
          section: "/tasks",
        },
        {
          path: `/items/${r.item.id}`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
          title: r.item.title,
          section: "/items",
        },
        {
          path: `/items/${r.item.id}/edit`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
          title: "Edit work item",
          section: "/items",
        },
        {
          path: `/meetings/${r.meeting.id}`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
          title: r.meeting.title,
          section: "/meetings",
        },
        {
          path: `/meetings/${r.meeting.id}/edit`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
          title: "Edit meeting",
          section: "/meetings",
        },
      ];
      for (const entry of cases) {
        const reply = await send(server.origin, { path: entry.path });
        assert.equal(reply.status, 200, entry.path);
        const main = mainContentOf(reply.body);
        // The page title is the single h1 inside the main landmark, escaped.
        assert.match(main, new RegExp(`<h1>${escapeHtml(entry.title)}</h1>`), entry.path);
        // The ancestry is exactly the known chain, escaped.
        assert.deepEqual(
          ancestryOf(reply.body).map((link) => link.href),
          entry.chain,
          `${entry.path} ancestry`,
        );
        // Each original navigation fixture carries the eight exact ordered
        // destinations, its own one current section and its exact shortcut set,
        // and New client is first of the five New… links.
        const links = navLinks(reply.body);
        assert.deepEqual(
          links.map((link) => [link.label, link.href]),
          PRIMARY_PAIRS.map((pair) => [...pair]),
          `${entry.path} carries the nine fixed destinations in order`,
        );
        assert.deepEqual(
          links.filter((link) => link.current).map((link) => link.href),
          [entry.section],
          `${entry.path} marks its own section current`,
        );
        const shortcuts = shortcutLinks(reply.body);
        assert.deepEqual(
          shortcuts.map((link) => link.href),
          [`/clients/${r.client.id}`, `/clients/${r.other.id}`],
          `${entry.path} lists the active clients in stored order`,
        );
        assert.deepEqual(
          shortcuts.filter((link) => link.current).map((link) => link.href),
          [`/clients/${r.client.id}`],
          `${entry.path} marks exactly one current client shortcut`,
        );
        assert.deepEqual(
          newMenuLinks(reply.body).map((link) => [link.label, link.href]),
          NEW_PAIRS.map((pair) => [...pair]),
          `${entry.path} offers New client first among the New… links`,
        );
      }
      // Stored hostile names are escaped everywhere they are shown.
      const clientPage = await send(server.origin, { path: `/clients/${r.client.id}` });
      assert.ok(!clientPage.body.includes("<Ltd>"));
      assert.ok(clientPage.body.includes(escapeHtml(r.client.name)));
      assert.ok(!clientPage.body.includes("Other <client>"));
      assert.ok(clientPage.body.includes(escapeHtml(r.other.name)));
    } finally {
      await server.close();
    }
  });

  it("shows the parent ancestry on create forms under a client, engagement or project", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);
      const cases: Array<{ path: string; chain: string[] }> = [
        {
          path: `/clients/${r.client.id}/engagements/new`,
          chain: [`/clients/${r.client.id}`],
        },
        {
          path: `/engagements/${r.engagement.id}/projects/new`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
        },
        {
          path: `/engagements/${r.engagement.id}/tasks/new`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
        },
        {
          path: `/projects/${r.project.id}/items/new`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
        },
        {
          path: `/engagements/${r.engagement.id}/meetings/new`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
        },
        {
          path: `/projects/${r.project.id}/meetings/new`,
          chain: [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
        },
      ];
      for (const entry of cases) {
        const reply = await send(server.origin, { path: entry.path });
        assert.equal(reply.status, 200, entry.path);
        mainContentOf(reply.body);
        assert.deepEqual(ancestryOf(reply.body).map((link) => link.href), entry.chain, entry.path);
      }
      const newClient = await send(server.origin, { path: "/clients/new" });
      assert.equal(newClient.status, 200);
      assert.deepEqual(ancestryOf(newClient.body), []);
      // The global New client page still has a Location landmark, no ancestors.
      assert.deepEqual(
        locationTexts(newClient.body),
        ["Workspace", "Clients"],
        "the create form names the root and its own section",
      );
    } finally {
      await server.close();
    }
  });

  it("keeps authoritative ancestry and escapes values on correction pages", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);

      // Refuse a client edit: the correction page keeps the URL record's context.
      const editPage = await send(server.origin, { path: `/clients/${r.client.id}/edit` });
      const editForm = parseForm(editPage.body);
      editForm.controls.name = "   ";
      const editRefused = await send(server.origin, {
        method: "POST",
        path: `/clients/${r.client.id}/edit`,
        form: editForm.controls,
      });
      assert.equal(editRefused.status, 400);
      assert.match(String(editRefused.headers["content-type"]), /^text\/html/);
      const editMain = mainContentOf(editRefused.body);
      assert.match(editMain, /role="alert"/);
      assert.deepEqual(
        ancestryOf(editRefused.body).map((link) => link.href),
        [`/clients/${r.client.id}`],
      );
      assert.deepEqual(
        navLinks(editRefused.body).filter((link) => link.current).map((link) => link.href),
        ["/clients"],
        "a refused hierarchy edit keeps Clients current",
      );
      const editShortcuts = shortcutLinks(editRefused.body);
      assert.equal(editShortcuts.filter((link) => link.current).length, 1);
      assert.equal(editShortcuts.find((link) => link.current)?.href, `/clients/${r.client.id}`);

      // Refuse an engagement create: the hidden validated parent supplies it.
      const engagementRefused = await send(server.origin, {
        method: "POST",
        path: "/engagements/new",
        form: { clientId: r.client.id, name: "  ", objectives: "", status: "active" },
      });
      assert.equal(engagementRefused.status, 400);
      assert.match(engagementRefused.body, /role="alert"/);
      mainContentOf(engagementRefused.body);
      assert.deepEqual(
        ancestryOf(engagementRefused.body).map((link) => link.href),
        [`/clients/${r.client.id}`],
      );
      assert.ok(engagementRefused.body.includes(escapeHtml(r.client.name)));

      // Refuse a project create: the validated engagement parent supplies the
      // client and engagement ancestry, and the hidden parent stays in the form.
      const projectRefused = await send(server.origin, {
        method: "POST",
        path: "/projects/new",
        form: { engagementId: r.engagement.id, name: "", objectives: "", status: "planned" },
      });
      assert.equal(projectRefused.status, 400);
      assert.deepEqual(
        ancestryOf(projectRefused.body).map((link) => link.href),
        [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`],
      );
      assert.match(
        projectRefused.body,
        new RegExp(`type="hidden" name="engagementId" value="${r.engagement.id}"`),
      );

      // Refuse a task edit: the task's own authoritative chain is kept.
      const taskPage = await send(server.origin, { path: `/tasks/${r.task.id}/edit` });
      const taskForm = parseForm(taskPage.body);
      taskForm.controls.title = "";
      const taskRefused = await send(server.origin, {
        method: "POST",
        path: `/tasks/${r.task.id}/edit`,
        form: taskForm.controls,
      });
      assert.equal(taskRefused.status, 400);
      assert.deepEqual(
        ancestryOf(taskRefused.body).map((link) => link.href),
        [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
      );

      // A refused client create is a global page: no invented ancestors.
      const clientRefused = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "" },
      });
      assert.equal(clientRefused.status, 400);
      assert.deepEqual(ancestryOf(clientRefused.body), []);
      // A refused client create is still a global page with a Location landmark.
      assert.deepEqual(locationTexts(clientRefused.body), ["Workspace", "Clients"]);
      mainContentOf(clientRefused.body);
    } finally {
      await server.close();
    }
  });

  it("scopes record isolation to main content while the global client navigation is explicit", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);
      // A sibling's engagement-only task must never appear in the main content,
      // but the shell deliberately links every active client, including the
      // sibling client, outside the main landmark.
      const reply = await send(server.origin, { path: `/engagements/${r.engagement.id}` });
      assert.equal(reply.status, 200);
      const main = mainContentOf(reply.body);
      assert.ok(!main.includes("Other <client>"));
      // The scoped Start timer dialog's placement choices name every client,
      // so the sibling is read as a dialog option only, never as a record link
      // or row in the engagement's own content.
      const outsideDialog = main.replace(/<section[^>]*data-start-timer-dialog[\s\S]*?<\/section>/g, "");
      assert.ok(!outsideDialog.includes(escapeHtml(r.other.name)));
      const shortcuts = shortcutLinks(reply.body);
      // The sibling client is listed and its own id is never current; every
      // other shortcut and the one current section are exact, so a wrong current
      // marker or a changed destination fails here.
      assert.deepEqual(
        shortcuts.map((link) => link.href),
        [`/clients/${r.client.id}`, `/clients/${r.other.id}`],
        "the sibling client's shortcuts are listed in stored order",
      );
      assert.deepEqual(
        shortcuts.filter((link) => link.current).map((link) => link.href),
        [`/clients/${r.client.id}`],
        "the record's own client is the one current shortcut, never the sibling",
      );
      assert.deepEqual(
        navLinks(reply.body).map((link) => [link.label, link.href]),
        PRIMARY_PAIRS.map((pair) => [...pair]),
        "the nine fixed destinations in order",
      );
      assert.deepEqual(
        navLinks(reply.body).filter((link) => link.current).map((link) => link.href),
        ["/clients"],
        "Clients is the one current primary destination",
      );
      assert.deepEqual(
        newMenuLinks(reply.body).map((link) => [link.label, link.href]),
        NEW_PAIRS.map((pair) => [...pair]),
        "New client is first among the New… links",
      );
      assert.ok(reply.body.includes(escapeHtml(r.other.name)));
    } finally {
      await server.close();
    }
  });

  it("keeps protocol rejections and missing records as plain text without navigation", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);
      const missing = await send(server.origin, { path: `/clients/no-such-client` });
      assert.equal(missing.status, 404);
      assert.match(String(missing.headers["content-type"]), /^text\/plain/);
      assert.ok(!missing.body.includes("Primary"));
      assert.ok(!missing.body.includes(`/clients/${r.client.id}`));
      const unknown = await send(server.origin, { path: "/nowhere" });
      assert.equal(unknown.status, 404);
      assert.match(String(unknown.headers["content-type"]), /^text\/plain/);
      assert.ok(!unknown.body.includes("Skip to main content"));
    } finally {
      await server.close();
    }
  });

  it("returns the generic 500 when the layout snapshot cannot be read", async () => {
    const store = await openStore(tempDir());
    const failingStore: Store = {
      ...store,
      snapshot: () => {
        throw new Error("Failed to read workspace.json");
      },
    };
    const server = await startServer({ store: failingStore, port: 0, routes: registerRoutes(store) });
    try {
      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 500);
      assert.match(String(reply.headers["content-type"]), /^text\/plain/);
      assert.match(reply.body, /An unexpected error occurred\./);
      assert.ok(!reply.body.includes("workspace.json"));
      assert.ok(!reply.body.includes("Skip to main content"));
    } finally {
      await server.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Presentation: semantic controls, responsive CSS, focus and contrast
// ---------------------------------------------------------------------------

/** Parse a `#rrggbb` colour into its channels. */
function rgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  assert.equal(value.length, 6, `expected a six-digit hex colour, got ${hex}`);
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16)) as [
    number,
    number,
    number,
  ];
}

/** WCAG relative luminance of an sRGB colour. */
function luminance(hex: string): number {
  const channels = rgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** WCAG contrast ratio between two colours. */
function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

/** The default (`:root`) tokens and the dark overrides the shell emits. */
function tokensOf(style: string): {
  readonly light: ReadonlyMap<string, string>;
  readonly dark: ReadonlyMap<string, string>;
} {
  const declared = (block: string): Map<string, string> => {
    const found = new Map<string, string>();
    for (const part of block.split(";")) {
      const index = part.indexOf(":");
      if (index < 0) continue;
      const name = part.slice(0, index).trim();
      if (name.startsWith("--")) found.set(name, part.slice(index + 1).trim());
    }
    return found;
  };
  const light = /(?:^|[}]):root\{([^}]*)\}/.exec(style);
  assert.ok(light !== null, "stylesheet defines default tokens on :root");
  const dark = /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(style);
  assert.ok(dark !== null, "stylesheet overrides tokens under prefers-color-scheme:dark");
  return { light: declared(light[1]), dark: declared(dark[1]) };
}

/** Resolve a declaration value through a token map. */
function resolvedBy(value: string, tokens: ReadonlyMap<string, string>): string {
  return value.replace(/var\((--[A-Za-z0-9-]+)\)/g, (whole, name: string) => {
    const found = tokens.get(name);
    return found === undefined ? whole : resolvedBy(found, tokens);
  });
}

/** The declaration block of the first rule with this exact selector. */
function rule(style: string, selector: string): string {
  const start = style.indexOf(`${selector}{`);
  assert.ok(start >= 0, `stylesheet has a ${selector} rule`);
  const end = style.indexOf("}", start);
  assert.ok(end >= 0);
  return style.slice(start + selector.length + 1, end);
}

/** The values of one property's declarations in a rule, in order. */
function declarations(block: string, property: string): string[] {
  const found = [...block.matchAll(new RegExp(`(?:^|;)${property}:([^;]*)`, "g"))].map((match) => match[1]);
  assert.ok(found.length > 0, `rule has a ${property} declaration`);
  return found;
}

/** The first value of a declaration in a rule. */
function declaration(block: string, property: string): string {
  return declarations(block, property)[0] ?? "";
}

describe("layout: presentation", () => {
  it("uses semantic, keyboard-operable navigation controls and a skip link", async () => {
    const server = await running();
    try {
      const reply = await send(server.origin, { path: "/" });
      const shell = readShell(reply.body);
      // The skip link names its job and resolves to the one main landmark.
      assert.equal(shell.skipLink().label, "Skip to main content");
      assert.equal(shell.skipLink().target?.tag, "main");
      // A native details/summary is keyboard operable without scripts.
      assert.equal(shell.menu().disclosure.name, "Menu", "the phone Menu is a native disclosure named in words");
      assert.equal(shell.menu().disclosure.summary, "", "the Menu control prints no text of its own");
      assert.equal(shell.menu().disclosure.open, false, "the phone Menu arrives closed");
      // Both navigation copies carry the same Primary landmark.
      for (const copy of shell.copies()) {
        assert.ok(copy.workspace.length > 0, `the ${copy.name} copy carries its Primary landmark`);
      }
      assert.deepEqual(shell.workspaceLinks()[0], shell.workspaceLinks()[1], "both copies carry the same Workspace links");
      // The content security policy still forbids scripts and every off-origin
      // asset; it permits only this origin's own stylesheet and inline styles.
      assert.equal(
        reply.headers["content-security-policy"],
        "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      );
      assert.ok(!reply.body.includes("<script"));
      const styles = servedStyles(reply.body);
      assert.equal(styles.href, UI_STYLESHEET_PATH, "the shell links the shared sheet at its content-addressed path");
      assert.ok(!reply.body.includes(styles.shared), "the shell carries no inline copy of the shared sheet");
      for (const link of new Page(reply.body).elements.filter((element) => element.tag === "link")) {
        assert.ok((link.href ?? "").startsWith("/"), "the shell links no off-origin asset");
      }
    } finally {
      await server.close();
    }
  });

  it("has a persistent laptop sidebar and a phone layout that reflows at 360px and 1280px", async () => {
    const server = await running();
    try {
      const style = styleOf((await send(server.origin, { path: "/" })).body);
      // Phone first: one column, hidden sidebar, full-width controls.
      assert.match(rule(style, ".sidebar"), /display:none/);
      assert.match(rule(style, "input,textarea,select"), /width:100%/);
      assert.match(rule(style, "form"), /max-width:32rem/);
      // Laptop: a persistent sidebar beside the content.
      const laptop = style.slice(style.indexOf("@media (min-width:901px)"));
      assert.ok(laptop.includes(".sidebar{grid-area:sidebar;background:var(--nav)"), "sidebar is persistent on laptops");
      assert.ok(laptop.includes(".sidebar .rail-inner{display:flex;flex-direction:column;position:sticky"), "the rail content is its own sticky column");
      // The rail is 14 rem beside one shrinking content track, and the
      // masthead spans both tracks across the viewport.
      assert.ok(laptop.includes("grid-template-columns:14rem minmax(0,1fr)"), "14 rem rail beside the content track");
      assert.ok(laptop.includes("grid-template-areas:'sidebar masthead' 'sidebar content'"), "the rail spans the top bar and content rows");
      assert.match(rule(style, ".sidebar"), /display:none/);
      assert.ok(laptop.includes("background:var(--nav);color:var(--navtext);border-right:1px solid var(--navline)"), "the rail is navy-backed with a divider");
      assert.ok(laptop.includes(".content{padding:var(--space-0) var(--space-8)"), "content keeps 32 px inline padding");
      assert.ok(laptop.includes(".masthead .phone-menu{display:none}"), "the phone Menu steps aside whole on laptops");
      assert.ok(laptop.includes(".masthead .desktop-location{display:block"), "the desktop Location draws the top bar's own row");
      // A narrow phone still reflows without clipping actions.
      assert.ok(style.includes("@media (max-width:560px)"));
      // Long unbroken stored names wrap instead of overflowing the sidebar or
      // the viewport into the content and its actions.
      assert.match(rule(style, ".primary-nav a,.archived-nav a"), /min-height:44px/);
      assert.match(rule(style, ".breadcrumb li"), /overflow-wrap:anywhere/);
      assert.match(rule(style, "main"), /overflow-wrap:anywhere/);
      assert.match(rule(style, ".content"), /min-width:0/);
      assert.match(rule(style, "input,textarea,select"), /max-width:100%/);
      // No fixed overlay covers the main content or an action.
      assert.ok(!/position:fixed/.test(style));
    } finally {
      await server.close();
    }
  });

  it("shows a visible focus outline and text contrast of at least 4.5:1", async () => {
    const server = await running();
    try {
      const style = styleOf((await send(server.origin, { path: "/" })).body);
      const tokens = tokensOf(style);
      // Only the declaration inspection changes: the literal hex values are
      // resolved through the shared tokens in both themes. Every selector role,
      // contrast pair and threshold below is the original check.
      const themes = [
        ["light", new Map(tokens.light)],
        ["dark", new Map([...tokens.light, ...tokens.dark])],
      ] as const;
      // A visible 3 px outline, 2 px off, on every interactive control and
      // the table scroller; the ring's colour is the `--focus` token.
      const focus = rule(
        style,
        "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible",
      );
      assert.match(declaration(focus, "outline"), /^3px solid /, "focus is a 3 px outline");
      // The ring's colour is the `--focus` token, which both themes re-point;
      // the single outline rule resolves it, so no dark-only override of the
      // outline is needed.
      assert.equal(declaration(focus, "outline"), "3px solid var(--focus)");
      assert.equal(declaration(focus, "outline-offset"), "2px", "the focus outline is offset by 2 px");
      assert.ok(!style.includes("outline-color:var(--focus)"), "no redundant dark outline override");
      assert.notEqual(
        resolvedBy("var(--focus)", new Map([...tokens.light, ...tokens.dark])),
        resolvedBy("var(--focus)", new Map(tokens.light)),
        "the dark theme re-points the focus token",
      );

      for (const [theme, palette] of themes) {
        const at = (value: string): string => resolvedBy(value, palette);
        const body = rule(style, "body");
        const background = at(declaration(body, "background"));
        assert.match(background, /^#[0-9a-f]{6}$/, `${theme} body background resolves to a colour`);
        assert.ok(contrast(at(declaration(body, "color")), background) >= 4.5, `body text contrast in ${theme}`);

        const link = rule(style, "a");
        assert.ok(contrast(at(declaration(link, "color")), background) >= 4.5, `link contrast in ${theme}`);
        const visited = rule(style, "a:visited");
        assert.ok(contrast(at(declaration(visited, "color")), background) >= 4.5, `visited link contrast in ${theme}`);

        const current = rule(style, ".primary-nav a[aria-current=page]");
        assert.ok(
          contrast(at(declaration(current, "color")), at(declaration(current, "background"))) >= 4.5,
          `active client contrast in ${theme}`,
        );
        // The visited override keeps the current client readable on its background.
        const currentVisited = rule(
          style,
          ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited",
        );
        assert.ok(
          contrast(at(declaration(currentVisited, "color")), at(declaration(current, "background"))) >= 4.5,
          `visited active client contrast in ${theme}`,
        );

        // The current Archived anchor keeps the primary current pair, so its
        // label clears 4.5:1 on the accent fill as a link and once visited.
        const archivedCurrent = rule(style, ".archived-nav a[aria-current=page]");
        assert.ok(
          contrast(at(declaration(archivedCurrent, "color")), at(declaration(archivedCurrent, "background"))) >= 4.5,
          `current Archived contrast in ${theme}`,
        );
        const archivedVisited = rule(
          style,
          ".archived-nav a[aria-current=page]:link,.archived-nav a[aria-current=page]:visited",
        );
        assert.ok(
          contrast(at(declaration(archivedVisited, "color")), at(declaration(archivedCurrent, "background"))) >= 4.5,
          `visited current Archived contrast in ${theme}`,
        );

        // The skip link keeps its text on its accent background once visited.
        const skipLinks = rule(style, ".skip-link:link,.skip-link:visited");
        assert.ok(
          contrast(at(declaration(skipLinks, "color")), at(declaration(skipLinks, "background"))) >= 4.5,
          `skip link contrast in ${theme}`,
        );

        const button = rule(style, "button");
        assert.ok(
          contrast(at(declaration(button, "color")), at(declaration(button, "background"))) >= 4.5,
          `button label contrast in ${theme}`,
        );

        const alert = rule(style, "[role=alert]");
        assert.ok(contrast(at(declaration(alert, "color")), background) >= 4.5, `alert contrast in ${theme}`);
      }

      // No external font asset: the family is the shared token's local Inter
      // stack, falling back through the ordinary system families.
      assert.match(resolvedBy(declaration(rule(style, "body"), "font-family"), tokens.light), /^Inter,/);
      assert.match(declaration(rule(style, "body"), "font-family"), /var\(--font-sans\)/);
      assert.ok(!style.includes("@font-face"));
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The full-width frame: masthead, rail, disclosures and the hidden crumb
// ---------------------------------------------------------------------------

describe("layout: the full-width frame and its navigation", () => {
  it("spans the masthead across the viewport over a surface-backed 14 rem rail", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const style = styleOf((await send(server.origin, { path: "/tasks" })).body);
      // No outer grid gutter: the masthead and the content carry their own
      // inline padding, so the surface runs edge to edge at both widths.
      const layout = rule(style, ".layout");
      assert.equal(declaration(layout, "padding"), "var(--space-0)", "the grid has no outer gutter");
      assert.match(declaration(layout, "grid-template-columns"), /minmax\(0,1fr\)/, "one shrinkable track on a phone");
      assert.equal(declaration(rule(style, ".masthead"), "padding"), "var(--space-2) var(--space-3)", "the masthead carries its own 12 px inline gutter around the one bar");
      assert.match(declaration(rule(style, ".content"), "padding"), /^var\(--space-0\) var\(--space-3\)/, "the content carries its own 12 px gutter");
      const laptop = style.slice(style.indexOf("@media (min-width:901px)"));
      assert.ok(laptop.includes("grid-template-columns:14rem minmax(0,1fr)"), "a 14 rem rail beside the content track");
      // The rail is a viewport-height sticky column with a content-sized masthead
      // row, so a short page's rail reaches the window bottom and an overfull
      // one scrolls to Archived.
      assert.ok(laptop.includes("grid-template-rows:auto minmax(0,1fr)"), "the masthead keeps a content-sized row");
      assert.ok(laptop.includes(".sidebar .rail-inner{display:flex;flex-direction:column;position:sticky;top:var(--space-0)"), "the rail content sticks to the viewport");
      assert.ok(laptop.includes("height:100vh;height:100dvh"), "the inner column is a viewport tall, with the fallback first");
      assert.ok(laptop.includes("overflow-y:auto"), "an overfull inner column scrolls to Archived");
      assert.ok(laptop.includes(".content{padding:var(--space-0) var(--space-8)"), "32 px inline padding on the desktop content");
      assert.ok(laptop.includes(".sidebar{grid-area:sidebar;background:var(--nav)"), "the rail is one column of the grid");
      assert.ok(laptop.includes(".sidebar .rail-inner{display:flex;flex-direction:column;position:sticky"), "its content is the sticky column");
      assert.ok(laptop.includes("background:var(--nav);color:var(--navtext);border-right:1px solid var(--navline)"), "the rail is navy-backed and divided");
      assert.ok(laptop.includes(".masthead{padding:var(--space-3) var(--space-6)"), "the desktop masthead keeps its own gutter");
      // The two-line wordmark takes the heading stack and the shared ink.
      assert.match(style, /\.brand>span\{[^}]*font-family:var\(--font-heading\)/);
      // Main has no ch or rem maximum; prose alone keeps the 70ch measure.
      assert.equal(declaration(rule(style, "main"), "max-width"), "none", "main is uncapped");
      assert.match(declaration(rule(style, "p,dd.prose,li.prose,dd:is(.prose)"), "max-width"), /var\(--prose-measure\)/, "prose keeps its measure");
      assert.equal(declaration(rule(style, "form"), "max-width"), "32rem", "an ordinary form keeps its measure");
      assert.match(declaration(rule(style, "main.bare"), "max-width"), /none/, "the bare main treatment stays");

      const tasks = await send(server.origin, { path: "/tasks" });
      assert.match(tasks.body, /<header class="masthead app-header">/);
      assert.match(tasks.body, /<a class="brand mobile-brand ui-link" href="\/"><svg class="mark"[^>]*aria-hidden="true" focusable="false">[\s\S]*?<\/svg><span>DevMesh<small>Client operations<\/small><\/span><\/a>/, "the two-line brand names the product in visible text");
      const disclosure = /<details class="new-menu">([\s\S]*?)<\/details>/.exec(tasks.body);
      assert.ok(disclosure !== null && !disclosure[0].startsWith('<details class="new-menu" open'), "New… is initially closed and native");
      // A 200-character unbroken client name wraps inside the disclosure and
      // the shortcuts, and the frame adds no second title band.
      const long = await server.store.createClient({ name: "C" + "x".repeat(199) });
      const detail = await send(server.origin, { path: `/clients/${long.id}` });
      assert.equal(detail.status, 200);
      assert.ok(detail.body.includes(escapeHtml(long.name)), "the 200-character name is rendered");
      const shortcutCopies = [...detail.body.matchAll(/<nav class="client-shortcuts" aria-label="Client shortcuts">([\s\S]*?)<\/nav>/g)];
      assert.equal(shortcutCopies.length, 2, "both presentations carry the visible shortcuts");
      for (const copy of shortcutCopies) {
        assert.ok(copy[1].includes(escapeHtml(long.name)), "the visible shortcut carries the whole name");
        assert.match(copy[1], /^<div class="nav-title">Client shortcuts<\/div>/, "under its own visible heading");
      }
      assert.ok(!detail.body.includes('class="client-shortcuts-menu"'), "no closed disclosure hides them");
      assert.match(style, /\.new-menu a,\.client-shortcuts a,\.primary-nav a\{[^}]*overflow-wrap:anywhere/, "navigation labels wrap anywhere");
    } finally {
      await server.close();
    }
  });

  it("shows the client shortcuts in both copies and omits an archived client", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);
      const archived = await server.store.createClient({ name: "Gone away" });
      await server.store.setArchived("client", archived.id, true);
      const detail = await send(server.origin, { path: `/clients/${r.client.id}` });
      assert.equal(detail.status, 200);
      const disclosures = [...detail.body.matchAll(/<nav class="client-shortcuts" aria-label="Client shortcuts">([\s\S]*?)<\/nav>/g)];
      assert.equal(disclosures.length, 2, "one visible landmark per navigation copy");
      const active = server.store.snapshot().clients.filter((client) => client.id !== archived.id);
      for (const disclosure of disclosures) {
        assert.match(disclosure[0], /^<nav class="client-shortcuts" aria-label="Client shortcuts"><div class="nav-title">Client shortcuts<\/div>/, "named by its own heading");
        const links = [...disclosure[1].matchAll(/<a href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g)];
        assert.deepEqual(
          links.map((match) => unescapeHtml(match[1])),
          active.map((client) => `/clients/${client.id}`),
          "stored order, archived omitted",
        );
        assert.deepEqual(
          links.filter((match) => match[2].includes('aria-current="location"')).map((match) => unescapeHtml(match[1])),
          [`/clients/${r.client.id}`],
          "only the current client is marked as the location",
        );
      }
      // With no active clients at all the disclosure is absent altogether.
      const empty = renderLayoutDocument({ clients: [], ancestry: [] }, "Home", "<p>body</p>");
      assert.ok(!empty.includes('class="client-shortcuts"'), "no clients, no landmark");
      assert.ok(!empty.includes("Client shortcuts"), "not even an empty landmark");
    } finally {
      await server.close();
    }
  });

  it("hides the empty-ancestry crumb visually while keeping it available", async () => {
    const server = await running();
    try {
      const r = await seed(server.store);
      const tasks = await send(server.origin, { path: "/tasks" });
      assert.deepEqual(
        locationTexts(tasks.body),
        ["Workspace", "Tasks"],
        "the Location landmark names the root and the current section",
      );
      assert.equal(tasks.body.split("<h1>").length - 1, 1, "one page heading");
      // A record page's chain is visible even with a single linked ancestor,
      // and its stored names read back as literal text.
      const task = await send(server.origin, { path: `/tasks/${r.task.id}` });
      assert.match(task.body, /<nav class="breadcrumb" aria-label="Location">/, "a record crumb is visible");
      assert.ok(!task.body.includes('<nav class="breadcrumb visually-hidden"'), "the linked ancestry is never hidden");
      assert.deepEqual(
        ancestryOf(task.body).map((crumb) => crumb.href),
        [`/clients/${r.client.id}`, `/engagements/${r.engagement.id}`, `/projects/${r.project.id}`],
        "the stored client, engagement and project in order",
      );
      assert.deepEqual(
        ancestryOf(task.body).map((crumb) => crumb.label),
        [r.client.name, r.engagement.name, r.project.name],
        "stored names with < and & read back literally",
      );
      // The visually hidden utility clips the crumb without removing it.
      assert.match(rule(styleOf(tasks.body), ".visually-hidden"), /^position:absolute;width:1px;height:1px/);
    } finally {
      await server.close();
    }
  });

  it("keeps the skip link, the one main and its one h1 reachable", async () => {
    const server = await running();
    try {
      await seed(server.store);
      const reply = await send(server.origin, { path: "/tasks" });
      const shell = readShell(reply.body);
      assert.equal(shell.skipLink().label, "Skip to main content");
      assert.equal(shell.skipLink().target?.tag, "main", "the skip link reaches the main landmark");
      // The parsed document's only `h1` is the Tasks heading, and it sits inside
      // the main landmark rather than in the shell around it.
      const sole = shell.soleHeading();
      assert.equal(sole.heading.text, "Tasks", "the sole visible page title is Tasks");
      assert.equal(sole.main.id, "main", "and that one h1 is inside the main landmark");
      assert.deepEqual(shell.headings(), ["Tasks"], "main holds no second heading");
    } finally {
      await server.close();
    }
  });
});
