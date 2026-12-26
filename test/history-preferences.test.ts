/**
 * The remembered visibility preferences: one guarded URL-encoded POST at
 * `/preferences/history`, its persistent host-only cookies and the request-local
 * choices an eligible GET receives.
 *
 * The suite runs over real loopback HTTP against a temporary on-disk store and
 * follows the search-pages and ops-http harness conventions. Every browser
 * cookie map is kept independently from the `Set-Cookie` answers, redirects are
 * followed by hand, and each successful handler is observed through a wrapper
 * that captures the `RouteRequest` it actually received. The read-only boundary
 * is checked by comparing `workspace.json` bytes, snapshots and the activity
 * journal before and after the requests.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer, type Route, type RouteRequest, type RouteResult, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { readHistoryPreferences, type HistoryPreferences } from "../src/history-preferences.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "history-preferences-"));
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
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly origin?: string | null;
  readonly contentType?: string | null;
  readonly omitOrigin?: boolean;
}

/** Send one loopback request with the canonical Host and, for a POST, a matching Origin. */
function send(origin: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(origin);
  const method = options.method ?? "GET";
  const body = options.body ?? "";
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (options.omitOrigin !== true && options.origin !== null) headers.origin = options.origin ?? origin;
  }
  if (options.origin !== undefined && options.origin !== null) headers.origin = options.origin;
  if (options.contentType !== null) headers["content-type"] = options.contentType ?? "application/x-www-form-urlencoded";
  for (const [name, value] of Object.entries(options.headers ?? {})) headers[name] = value;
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

function setCookies(reply: Reply): string[] {
  const value = reply.headers["set-cookie"];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** The browser's own cookie jar, updated only from the response's `Set-Cookie`. */
type CookieJar = Map<string, string>;

function applySetCookies(jar: CookieJar, cookies: readonly string[]): void {
  for (const cookie of cookies) {
    const first = cookie.split(";")[0] ?? "";
    const at = first.indexOf("=");
    if (at <= 0) continue;
    jar.set(first.slice(0, at).trim(), first.slice(at + 1).trim());
  }
}

function cookieHeader(jar: CookieJar): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

interface Captured {
  readonly method: string;
  readonly path: string;
  readonly history: HistoryPreferences | undefined;
  readonly hasHistory: boolean;
}

function wrapRoute(route: Route, captured: Captured[]): Route {
  return {
    ...route,
    render(request: RouteRequest): Promise<RouteResult> | RouteResult {
      captured.push({
        method: request.method,
        path: request.path,
        history: request.history,
        hasHistory: Object.prototype.hasOwnProperty.call(request, "history"),
      });
      return route.render(request);
    },
  };
}

/** Wrap every ordinary route of a table so a test sees the request it received. */
function captureRoutes(base: Routes, captured: Captured[]): Routes {
  const wrapGet = (slot: { readonly get: Route & { readonly method: "GET" } } | undefined) =>
    slot === undefined ? undefined : { get: wrapRoute(slot.get, captured) as Route & { readonly method: "GET" } };
  const workspaceGets = base.workspaceGets;
  const wrappedWorkspaceGets =
    workspaceGets === undefined
      ? undefined
      : (Object.fromEntries(
          Object.entries(workspaceGets).map(([key, slot]) => {
            const wrapped = wrapGet(slot);
            return [key, wrapped ?? slot];
          }),
        ) as NonNullable<Routes["workspaceGets"]>);
  const hierarchy = base.hierarchy;
  return {
    ...base,
    home: {
      get: wrapRoute(base.home.get, captured),
      ...(base.home.post === undefined ? {} : { post: wrapRoute(base.home.post, captured) }),
    },
    health: {
      get: wrapRoute(base.health.get, captured),
      ...(base.health.post === undefined ? {} : { post: wrapRoute(base.health.post, captured) }),
    },
    ...(base.due === undefined ? {} : { due: { get: wrapRoute(base.due.get, captured) as Route & { readonly method: "GET" } } }),
    ...(wrappedWorkspaceGets === undefined ? {} : { workspaceGets: wrappedWorkspaceGets }),
    ...(base.historyPreferences === undefined
      ? {}
      : {
          historyPreferences: {
            post: wrapRoute(base.historyPreferences.post, captured) as Route & { readonly method: "POST" },
          },
        }),
    ...(hierarchy === undefined
      ? {}
      : {
          hierarchy: {
            match: (path: string) => hierarchy.match(path),
            route: (matched: unknown, method: "GET" | "POST") => {
              const route = hierarchy.route(matched, method);
              return route === undefined ? undefined : wrapRoute(route, captured);
            },
          },
        }),
  };
}

async function running(
  options: { routes?: (store: Store) => Routes; store?: Store } = {},
): Promise<{ origin: string; store: Store; directory: string; close(): Promise<void> }> {
  const directory = tempDir();
  const store = options.store ?? (await openStore(directory));
  const routes = options.routes === undefined ? registerRoutes(store) : options.routes(store);
  let server: StartedServer;
  try {
    server = await startServer({ store, port: 0, routes });
  } catch (error) {
    await store.close();
    throw error;
  }
  return {
    origin: server.origin,
    store,
    directory,
    async close() {
      await server.close();
      if (options.store === undefined) await store.close();
    },
  };
}

/** Synthetic hierarchy and work records, one of every family. */
async function seed(store: Store): Promise<{ clientId: string; engagementId: string; projectId: string; taskId: string; itemId: string; meetingId: string }> {
  const client = await store.createClient({ name: "Northwind" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Launch" });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Prepare launch",
    owner: "Sam",
    status: "open",
    priority: "normal",
  });
  const item = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    kind: "blocker",
    title: "Blocking question",
    state: "open",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Kick-off",
    date: "2026-09-09",
    notes: "Notes.",
  });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    taskId: task.id,
    itemId: item.id,
    meetingId: meeting.id,
  };
}

function historyOf(captured: Captured[]): Captured {
  const last = captured[captured.length - 1];
  assert.ok(last !== undefined, "a wrapped route handled the request");
  return last;
}

function snapshotJson(snapshot: Snapshot): string {
  return JSON.stringify(snapshot);
}

// ---------------------------------------------------------------------------
// D1: the guarded preference POST, its cookie and the follow-up /tasks GET
// ---------------------------------------------------------------------------

describe("history preferences", () => {
  it("D1: a valid done preference redirects to the constructed Tasks sort and sets its only cookie", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const jar: CookieJar = new Map();
      const submitted = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=1&returnTo=%2Ftasks&sort=client",
      });
      assert.equal(submitted.status, 303);
      assert.equal(submitted.headers.location, "/tasks?sort=client");
      assert.equal(submitted.headers["cache-control"], "no-store");
      const cookies = setCookies(submitted);
      assert.equal(cookies.length, 1, "exactly one preference cookie is written");
      assert.equal(
        cookies[0],
        "devmesh_show_done=1; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax",
      );
      applySetCookies(jar, cookies);
      assert.equal(jar.get("devmesh_show_done"), "1");
      assert.equal(jar.get("devmesh_show_closed"), undefined, "the other preference is untouched");
      // The POST itself carries no history property: it is not an eligible GET.
      const postCapture = captured.find((entry) => entry.method === "POST" && entry.path === "/preferences/history");
      assert.ok(postCapture !== undefined && postCapture.hasHistory === false);

      captured.length = 0;
      const followed = await send(app.origin, {
        method: "GET",
        path: submitted.headers.location as string,
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(followed.status, 200);
      assert.equal(followed.headers["cache-control"], "no-store");
      const seen = historyOf(captured);
      assert.equal(seen.path, "/tasks");
      assert.equal(seen.method, "GET");
      assert.equal(seen.hasHistory, true);
      assert.deepEqual(seen.history, { showDone: true, showClosed: false });
      assert.equal(setCookies(followed).length, 0, "a GET never writes a cookie");
    } finally {
      await app.close();
    }
  });

  // -------------------------------------------------------------------------
  // D1: a descending Tasks sort survives correcting only the submitted value
  // -------------------------------------------------------------------------

  it("D1: a bad value beside a descending sort is refused, and correcting only the value keeps the descending sort", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const jar: CookieJar = new Map([
        ["devmesh_show_done", "0"],
        ["devmesh_show_closed", "1"],
      ]);
      const refused = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=2&returnTo=%2Ftasks&sort=title-desc",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(refused.status, 400);
      assert.match(refused.body, /Choose a valid history preference\./);
      assert.equal(refused.headers.location, undefined, "a refused submission redirects nowhere");
      assert.equal(setCookies(refused).length, 0, "a refused submission writes no cookie");
      assert.equal(refused.headers["cache-control"], "no-store");

      captured.length = 0;
      const before = await send(app.origin, {
        method: "GET",
        path: "/tasks",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(before.status, 200);
      const seenBefore = historyOf(captured);
      assert.equal(seenBefore.path, "/tasks");
      assert.equal(seenBefore.hasHistory, true);
      assert.deepEqual(seenBefore.history, { showDone: false, showClosed: true });

      const corrected = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=1&returnTo=%2Ftasks&sort=title-desc",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(corrected.status, 303);
      assert.equal(corrected.headers.location, "/tasks?sort=title-desc");
      assert.equal(corrected.headers["cache-control"], "no-store");
      const cookies = setCookies(corrected);
      assert.equal(cookies.length, 1, "exactly one preference cookie is written");
      assert.equal(
        cookies[0],
        "devmesh_show_done=1; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax",
      );
      applySetCookies(jar, cookies);

      captured.length = 0;
      const followed = await send(app.origin, {
        method: "GET",
        path: corrected.headers.location as string,
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(followed.status, 200);
      const seen = historyOf(captured);
      assert.equal(seen.path, "/tasks");
      assert.equal(seen.hasHistory, true);
      assert.deepEqual(seen.history, { showDone: true, showClosed: true });
    } finally {
      await app.close();
    }
  });

  // -------------------------------------------------------------------------
  // D2: independent cookies, replacing only the submitted choice
  // -------------------------------------------------------------------------

  it("D2: disabling closed keeps done, redirects to the canonical project path and leaves a fresh browser all-off", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      const seeded = await seed(app.store);
      const jar: CookieJar = new Map([
        ["devmesh_show_done", "1"],
        ["devmesh_show_closed", "1"],
      ]);
      const submitted = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: `kind=closed&value=0&returnTo=${encodeURIComponent(`/projects/${seeded.projectId}`)}`,
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(submitted.status, 303);
      assert.equal(submitted.headers.location, `/projects/${seeded.projectId}`);
      const cookies = setCookies(submitted);
      assert.equal(cookies.length, 1);
      assert.equal(cookies[0], "devmesh_show_closed=0; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax");
      applySetCookies(jar, cookies);
      assert.equal(jar.get("devmesh_show_done"), "1", "the other preference stays");
      assert.equal(jar.get("devmesh_show_closed"), "0");

      captured.length = 0;
      const projectGet = await send(app.origin, {
        method: "GET",
        path: submitted.headers.location as string,
        headers: { cookie: `devmesh_show_done=1; devmesh_show_closed=0` },
      });
      assert.equal(projectGet.status, 200);
      const seen = historyOf(captured);
      assert.equal(seen.path, `/projects/${seeded.projectId}`);
      assert.deepEqual(seen.history, { showDone: true, showClosed: false });

      captured.length = 0;
      const fresh = await send(app.origin, {
        method: "GET",
        path: `/projects/${seeded.projectId}`,
      });
      assert.equal(fresh.status, 200);
      const freshSeen = historyOf(captured);
      assert.deepEqual(freshSeen.history, { showDone: false, showClosed: false });
    } finally {
      await app.close();
    }
  });

  // -------------------------------------------------------------------------
  // D2: a refused descending sort leaves both choices on, and a corrected sort is accepted
  // -------------------------------------------------------------------------

  it("D2: an unlisted descending sort is refused with both preferences intact and retrying with client-desc turns only Show done off", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const jar: CookieJar = new Map([
        ["devmesh_show_done", "1"],
        ["devmesh_show_closed", "1"],
      ]);
      const refused = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=0&returnTo=%2Ftasks&sort=owner-desc",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(refused.status, 400);
      assert.match(refused.body, /Choose a valid history preference\./);
      assert.equal(refused.headers.location, undefined, "a refused submission redirects nowhere");
      assert.equal(setCookies(refused).length, 0, "a refused submission writes no cookie");
      assert.equal(refused.headers["cache-control"], "no-store");

      captured.length = 0;
      const before = await send(app.origin, {
        method: "GET",
        path: "/tasks",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(before.status, 200);
      const seenBefore = historyOf(captured);
      assert.equal(seenBefore.path, "/tasks");
      assert.equal(seenBefore.hasHistory, true);
      assert.deepEqual(seenBefore.history, { showDone: true, showClosed: true });

      const retried = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=0&returnTo=%2Ftasks&sort=client-desc",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(retried.status, 303);
      assert.equal(retried.headers.location, "/tasks?sort=client-desc");
      assert.equal(retried.headers["cache-control"], "no-store");
      const cookies = setCookies(retried);
      assert.equal(cookies.length, 1, "exactly one preference cookie is written");
      assert.equal(
        cookies[0],
        "devmesh_show_done=0; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax",
      );
      applySetCookies(jar, cookies);
      assert.equal(jar.get("devmesh_show_closed"), "1", "the other preference stays");

      captured.length = 0;
      const followed = await send(app.origin, {
        method: "GET",
        path: retried.headers.location as string,
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(followed.status, 200);
      const seen = historyOf(captured);
      assert.equal(seen.path, "/tasks");
      assert.equal(seen.hasHistory, true);
      assert.deepEqual(seen.history, { showDone: false, showClosed: true });
    } finally {
      await app.close();
    }
  });

  // -------------------------------------------------------------------------
  // D3: an unsafe destination is refused and changes nothing
  // -------------------------------------------------------------------------

  it("D3: an unsafe return destination answers 400 without a cookie and leaves workspace bytes, snapshots and journal unchanged", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const workspace = join(app.directory, "workspace.json");
      const beforeBytes = readFileSync(workspace);
      const beforeSnapshot = snapshotJson(app.store.snapshot());
      const beforeActivity = JSON.stringify(app.store.snapshot().activity);
      const jar: CookieJar = new Map([["devmesh_show_done", "1"]]);
      const refused = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=1&returnTo=%2F%2Fevil.example",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(refused.status, 400);
      assert.match(refused.body, /Choose a valid history preference\./);
      assert.doesNotMatch(refused.body, /evil\.example/);
      assert.equal(refused.headers["cache-control"], "no-store");
      assert.equal(setCookies(refused).length, 0, "no cookie is written on failure");
      assert.equal(jar.get("devmesh_show_done"), "1", "the browser retains its previous choices");
      assert.deepEqual(readFileSync(workspace), beforeBytes, "workspace.json bytes are unchanged");
      assert.equal(snapshotJson(app.store.snapshot()), beforeSnapshot, "snapshots are unchanged");
      assert.equal(JSON.stringify(app.store.snapshot().activity), beforeActivity, "activity is unchanged");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Cookie parsing: independent names, malformed and conflicting duplicates
// ---------------------------------------------------------------------------

describe("history preference cookies", () => {
  it("reads the two exact names independently and defaults both off without a header", () => {
    assert.deepEqual(readHistoryPreferences(undefined), { showDone: false, showClosed: false });
    assert.deepEqual(readHistoryPreferences(""), { showDone: false, showClosed: false });
    assert.deepEqual(readHistoryPreferences("devmesh_show_done=1"), { showDone: true, showClosed: false });
    assert.deepEqual(readHistoryPreferences("devmesh_show_closed=1"), { showDone: false, showClosed: true });
    assert.deepEqual(readHistoryPreferences("devmesh_show_done=0; devmesh_show_closed=1"), { showDone: false, showClosed: true });
    // Malformed or conflicting values disable only that one choice.
    assert.deepEqual(readHistoryPreferences("devmesh_show_done=maybe; devmesh_show_closed=1"), { showDone: false, showClosed: true });
    assert.deepEqual(readHistoryPreferences("devmesh_show_done=1; devmesh_show_done=0"), { showDone: false, showClosed: false });
    assert.deepEqual(
      readHistoryPreferences("devmesh_show_done=1; devmesh_show_done=0; devmesh_show_closed=1"),
      { showDone: false, showClosed: true },
    );
    // A repeated Show done name never enables the choice, even when both
    // occurrences are literal `1`s; a near name never matches at all.
    assert.deepEqual(
      readHistoryPreferences("devmesh_show_done=1; devmesh_show_done=1; devmesh_show_closed=0"),
      { showDone: false, showClosed: false },
    );
    assert.deepEqual(readHistoryPreferences("devmesh_show_done_extra=1; devmesh_show_closed=1"), {
      showDone: false,
      showClosed: true,
    });
    assert.deepEqual(readHistoryPreferences("devmesh_show_done; devmesh_show_closed"), {
      showDone: false,
      showClosed: false,
    });
  });
});

// ---------------------------------------------------------------------------
// Eligible and unrelated GET request shapes
// ---------------------------------------------------------------------------

describe("history preference request shapes", () => {
  it("supplies history only to the eligible GETs and omits it from unrelated requests", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      const seeded = await seed(app.store);
      const eligible = [
        "/tasks",
        "/items",
        "/kanban",
        `/clients/${seeded.clientId}`,
        `/engagements/${seeded.engagementId}`,
        `/projects/${seeded.projectId}`,
        `/clients/${seeded.clientId}/kanban`,
        `/engagements/${seeded.engagementId}/kanban`,
        `/projects/${seeded.projectId}/kanban`,
      ];
      for (const path of eligible) {
        captured.length = 0;
        const reply = await send(app.origin, {
          method: "GET",
          path,
          headers: { cookie: "devmesh_show_done=1" },
        });
        assert.equal(reply.status, 200, `${path} is served`);
        const seen = historyOf(captured);
        assert.equal(seen.path, path);
        assert.equal(seen.hasHistory, true, `${path} receives history`);
        assert.deepEqual(seen.history, { showDone: true, showClosed: false }, `${path} reads the cookie`);
        assert.equal(setCookies(reply).length, 0, `${path} writes no cookie`);
      }
      const unrelated = [
        "/search",
        "/health",
        "/due",
        "/clients",
        `/tasks/${seeded.taskId}`,
        `/meetings/${seeded.meetingId}`,
      ];
      for (const path of unrelated) {
        captured.length = 0;
        const reply = await send(app.origin, {
          method: "GET",
          path,
          headers: { cookie: "devmesh_show_done=1; devmesh_show_closed=1" },
        });
        assert.equal(reply.status, 200, `${path} is served`);
        const seen = historyOf(captured);
        assert.equal(seen.hasHistory, false, `${path} receives no history property`);
        assert.equal(seen.history, undefined);
      }
    } finally {
      await app.close();
    }
  });

  it("enables Show done only for one literal cookie and leaves a malformed header all-off", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const cases: { readonly cookie: string; readonly history: HistoryPreferences }[] = [
        // D1 positive control: the ordinary browser header enables Show done.
        {
          cookie: "devmesh_show_closed=1; devmesh_show_done=1",
          history: { showDone: true, showClosed: true },
        },
        // D1: an appended duplicate literal value disables Show done alone.
        {
          cookie: "devmesh_show_closed=1; devmesh_show_done=1; devmesh_show_done=1",
          history: { showDone: false, showClosed: true },
        },
        // D2: a padded value is not the literal `1`.
        { cookie: "devmesh_show_done= 1", history: { showDone: false, showClosed: false } },
        // D3: a bare duplicate name counts as a second occurrence.
        { cookie: "devmesh_show_done=1; devmesh_show_done", history: { showDone: false, showClosed: false } },
      ];
      for (const one of cases) {
        captured.length = 0;
        const reply = await send(app.origin, {
          method: "GET",
          path: "/tasks",
          headers: { cookie: one.cookie },
        });
        assert.equal(reply.status, 200, `${one.cookie} is served`);
        const seen = historyOf(captured);
        assert.equal(seen.path, "/tasks");
        assert.equal(seen.hasHistory, true, `${one.cookie} receives history`);
        assert.deepEqual(seen.history, one.history, `${one.cookie} reads as ${JSON.stringify(one.history)}`);
        assert.equal(setCookies(reply).length, 0, `${one.cookie} writes no cookie`);
      }
    } finally {
      await app.close();
    }
  });

  it("keeps eligible query decoding unchanged and both choices false for a cookieless browser", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const reply = await send(app.origin, { method: "GET", path: "/tasks?sort=client" });
      assert.equal(reply.status, 200);
      const seen = historyOf(captured);
      assert.equal(seen.path, "/tasks");
      assert.equal(seen.hasHistory, true);
      assert.deepEqual(seen.history, { showDone: false, showClosed: false });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Destination, sort and canonical-path validation
// ---------------------------------------------------------------------------

describe("history preference destinations", () => {
  it("accepts the allowlisted destinations and validates the closed collection sorts", async () => {
    const app = await running();
    try {
      const seeded = await seed(app.store);
      const cases: { readonly body: string; readonly location: string; readonly cookie: string }[] = [
        {
          body: "kind=done&value=1&returnTo=%2Ftasks&sort=client",
          location: "/tasks?sort=client",
          cookie: "devmesh_show_done=1",
        },
        {
          body: "kind=done&value=0&returnTo=%2Ftasks&sort=title",
          location: "/tasks?sort=title",
          cookie: "devmesh_show_done=0",
        },
        {
          body: "kind=done&value=1&returnTo=%2Ftasks&sort=date",
          location: "/tasks?sort=date",
          cookie: "devmesh_show_done=1",
        },
        {
          body: "kind=closed&value=1&returnTo=%2Fitems&sort=title",
          location: "/items?sort=title",
          cookie: "devmesh_show_closed=1",
        },
        {
          body: "kind=closed&value=1&returnTo=%2Fitems&sort=client",
          location: "/items?sort=client",
          cookie: "devmesh_show_closed=1",
        },
        {
          body: "kind=done&value=1&returnTo=%2Fitems",
          location: "/items",
          cookie: "devmesh_show_done=1",
        },
        {
          body: "kind=done&value=1&returnTo=%2Fkanban&sort=client",
          location: "/kanban",
          cookie: "devmesh_show_done=1",
        },
        {
          body: `kind=closed&value=0&returnTo=${encodeURIComponent(`/clients/${seeded.clientId}`)}&sort=client`,
          location: `/clients/${seeded.clientId}`,
          cookie: "devmesh_show_closed=0",
        },
        {
          body: `kind=done&value=1&returnTo=${encodeURIComponent(`/engagements/${seeded.engagementId}`)}`,
          location: `/engagements/${seeded.engagementId}`,
          cookie: "devmesh_show_done=1",
        },
        {
          body: `kind=done&value=1&returnTo=${encodeURIComponent(`/projects/${seeded.projectId}/kanban`)}&sort=title`,
          location: `/projects/${seeded.projectId}/kanban`,
          cookie: "devmesh_show_done=1",
        },
        {
          body: `kind=done&value=1&returnTo=${encodeURIComponent(`/clients/${seeded.clientId}/kanban`)}`,
          location: `/clients/${seeded.clientId}/kanban`,
          cookie: "devmesh_show_done=1",
        },
        {
          body: `kind=done&value=1&returnTo=${encodeURIComponent(`/engagements/${seeded.engagementId}/kanban`)}`,
          location: `/engagements/${seeded.engagementId}/kanban`,
          cookie: "devmesh_show_done=1",
        },
      ];
      for (const entry of cases) {
        const reply = await send(app.origin, { method: "POST", path: "/preferences/history", body: entry.body });
        assert.equal(reply.status, 303, `${entry.body} is accepted`);
        assert.equal(reply.headers.location, entry.location);
        const cookies = setCookies(reply);
        assert.equal(cookies.length, 1);
        assert.ok(cookies[0]?.startsWith(`${entry.cookie}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`));
        assert.doesNotMatch(cookies[0] ?? "", /Domain=|Secure/i, "host-only loopback cookies omit Domain and Secure");
      }
    } finally {
      await app.close();
    }
  });

  it("accepts a done date-desc return to /tasks without touching the workspace", async () => {
    const captured: Captured[] = [];
    const app = await running({ routes: (store) => captureRoutes(registerRoutes(store), captured) });
    try {
      await seed(app.store);
      const workspace = join(app.directory, "workspace.json");
      const beforeBytes = readFileSync(workspace);
      const beforeSnapshot = snapshotJson(app.store.snapshot());
      const beforeActivity = JSON.stringify(app.store.snapshot().activity);
      const jar: CookieJar = new Map([["devmesh_show_closed", "1"]]);
      const reply = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=1&returnTo=%2Ftasks&sort=date-desc",
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(reply.status, 303);
      assert.equal(reply.headers.location, "/tasks?sort=date-desc");
      assert.equal(reply.headers["cache-control"], "no-store");
      const cookies = setCookies(reply);
      assert.equal(cookies.length, 1, "exactly one preference cookie is written");
      assert.equal(
        cookies[0],
        "devmesh_show_done=1; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax",
      );
      applySetCookies(jar, cookies);

      captured.length = 0;
      const followed = await send(app.origin, {
        method: "GET",
        path: reply.headers.location as string,
        headers: { cookie: cookieHeader(jar) },
      });
      assert.equal(followed.status, 200);
      const seen = historyOf(captured);
      assert.equal(seen.path, "/tasks");
      assert.equal(seen.hasHistory, true);
      assert.deepEqual(seen.history, { showDone: true, showClosed: true });
      assert.deepEqual(readFileSync(workspace), beforeBytes, "workspace.json bytes are unchanged");
      assert.equal(snapshotJson(app.store.snapshot()), beforeSnapshot, "snapshots are unchanged");
      assert.equal(JSON.stringify(app.store.snapshot().activity), beforeActivity, "activity is unchanged");
    } finally {
      await app.close();
    }
  });

  it("refuses invalid sorts, empty sorts, wrong sorts for items and non-allowlisted destinations", async () => {
    const app = await running();
    try {
      await seed(app.store);
      const invalidInputs = [
        "kind=done&value=1&returnTo=%2Ftasks&sort=owner",
        "kind=done&value=1&returnTo=%2Ftasks&sort=",
        "kind=done&value=1&returnTo=%2Fitems&sort=date",
        "kind=done&value=1&returnTo=%2Fitems&sort=owner",
        "kind=done&value=2&returnTo=%2Ftasks",
        "kind=unknown&value=1&returnTo=%2Ftasks",
        "kind=done&value=1",
        "kind=done&value=1&returnTo=",
        "kind=done&value=1&returnTo=%2Ftasks%3Fsort%3Dclient",
        "kind=done&value=1&returnTo=%2Ftasks%23top",
        "kind=done&value=1&returnTo=%2F%2Fevil.example",
        "kind=done&value=1&returnTo=https%3A%2F%2Fevil.example",
        "kind=done&value=1&returnTo=%2Ftasks%5Cevil",
        "kind=done&value=1&returnTo=%2Ftasks%2F..%2F..%2Fetc",
        "kind=done&value=1&returnTo=%2Fclients%2Fnew",
        "kind=done&value=1&returnTo=%2Fclients%2Fnew%2Fkanban",
        "kind=done&value=1&returnTo=%2Fclients",
        "kind=done&value=1&returnTo=%2Fitems%2Fnew",
        "kind=done&value=1&returnTo=%2Ftasks%2Ftask-1",
        "kind=done&value=1&returnTo=%2Fclients%2Fclient-1%2Fedit",
        "kind=done&value=1&returnTo=%2Fclients%2Fclient-1%2Fkanban%2Fextra",
      ];
      for (const body of invalidInputs) {
        const reply = await send(app.origin, { method: "POST", path: "/preferences/history", body });
        assert.equal(reply.status, 400, `${body} is refused`);
        assert.match(reply.body, /Choose a valid history preference\./);
        assert.equal(setCookies(reply).length, 0, `${body} writes no cookie`);
        assert.equal(reply.headers["cache-control"], "no-store");
      }
    } finally {
      await app.close();
    }
  });

  it("refuses descending sorts for Work items, for Show closed and for Tasks destinations carrying a query", async () => {
    const app = await running();
    try {
      await seed(app.store);
      const descending = ["title-desc", "date-desc", "client-desc"];
      const invalidBodies: string[] = [];
      for (const sort of descending) {
        for (const kind of ["done", "closed"]) {
          invalidBodies.push(`kind=${kind}&value=1&returnTo=%2Fitems&sort=${sort}`);
        }
        invalidBodies.push(`kind=closed&value=1&returnTo=%2Ftasks&sort=${sort}`);
      }
      // A destination that already carries an encoded query is still refused
      // even beside a descending sort the kind=done Tasks branch would accept.
      invalidBodies.push("kind=done&value=1&returnTo=%2Ftasks%3Fsort%3Dclient&sort=title-desc");
      for (const body of invalidBodies) {
        const reply = await send(app.origin, { method: "POST", path: "/preferences/history", body });
        assert.equal(reply.status, 400, `${body} is refused`);
        assert.match(reply.body, /Choose a valid history preference\./);
        assert.equal(reply.headers.location, undefined, `${body} sets no Location`);
        assert.equal(setCookies(reply).length, 0, `${body} writes no cookie`);
        assert.equal(reply.headers["cache-control"], "no-store");
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Dispatch precedence, refusal and transport guards
// ---------------------------------------------------------------------------

describe("history preference transport guards", () => {
  it("resolves the registered slot before the hierarchy extension, and falls through when absent", async () => {
    let extensionHits = 0;
    const extensionRoute: Route = {
      method: "POST",
      render() {
        extensionHits += 1;
        return { status: 200, body: "extension\n" };
      },
    };
    const app = await running({
      routes: (store) => {
        const base = registerRoutes(store);
        const inner = base.hierarchy;
        assert.ok(inner !== undefined);
        return {
          ...base,
          hierarchy: {
            match: (path: string) =>
              path === "/preferences/history" ? { pattern: "extension" } : (inner.match(path) as unknown),
            route: (matched: unknown, method: "GET" | "POST") =>
              (matched as { pattern?: string }).pattern === "extension"
                ? method === "POST"
                  ? extensionRoute
                  : undefined
                : inner.route(matched, method),
          },
        };
      },
    });
    try {
      await seed(app.store);
      const registered = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=1&returnTo=%2Ftasks",
      });
      assert.equal(registered.status, 303);
      assert.equal(registered.headers.location, "/tasks");
      assert.equal(extensionHits, 0, "the registered slot wins over the hierarchy extension");
    } finally {
      await app.close();
    }

    const absentApp = await running({
      routes: (store) => {
        const base = appRoutes(store);
        const inner = base.hierarchy;
        return {
          ...base,
          historyPreferences: undefined,
          hierarchy: {
            match: (path: string) =>
              path === "/preferences/history" ? { pattern: "extension" } : (inner?.match(path) ?? null) as unknown,
            route: (matched: unknown, method: "GET" | "POST") =>
              (matched as { pattern?: string }).pattern === "extension"
                ? method === "POST"
                  ? extensionRoute
                  : undefined
                : inner?.route(matched, method),
          },
        };
      },
    });
    try {
      await seed(absentApp.store);
      const fallback = await send(absentApp.origin, {
        method: "POST",
        path: "/preferences/history",
        body: "kind=done&value=1&returnTo=%2Ftasks",
      });
      assert.equal(fallback.status, 200, "an absent slot lets the extension answer");
      assert.equal(fallback.body, "extension\n");
      assert.equal(extensionHits, 1);
    } finally {
      await absentApp.close();
    }
  });

  it("refuses GET on the registered slot with 405 and Allow: POST", async () => {
    const app = await running();
    try {
      await seed(app.store);
      const reply = await send(app.origin, { method: "GET", path: "/preferences/history" });
      assert.equal(reply.status, 405);
      assert.equal(reply.headers.allow, "POST");
      assert.equal(reply.headers["cache-control"], "no-store");
    } finally {
      await app.close();
    }
  });

  it("keeps the ordinary Host, Origin, media-type and body-limit guards", async () => {
    const app = await running();
    try {
      await seed(app.store);
      const validBody = "kind=done&value=1&returnTo=%2Ftasks";
      const body = validBody;
      const badHost = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body,
        headers: { host: "evil.example" },
      });
      assert.equal(badHost.status, 403);
      assert.equal(setCookies(badHost).length, 0);

      const badOrigin = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body,
        origin: "http://evil.example",
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(setCookies(badOrigin).length, 0);

      const missingOrigin = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body,
        omitOrigin: true,
      });
      assert.equal(missingOrigin.status, 403);

      const wrongMedia = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body,
        contentType: "application/json",
      });
      assert.equal(wrongMedia.status, 415);

      const oversized = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        body: `${validBody}&pad=${"x".repeat(17000)}`,
      });
      assert.equal(oversized.status, 413);
      assert.equal(setCookies(oversized).length, 0);
    } finally {
      await app.close();
    }
  });
});
