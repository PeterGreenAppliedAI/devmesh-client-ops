/**
 * Registered-server invoice memo tests: the populated reviewed preview, the
 * stale-mark refusal form, the mark confirmation and the single-entry clear.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { Page, visibleText } from "./page-reader.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-invoice-pages-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string> | URLSearchParams } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined
    ? ""
    : options.form instanceof URLSearchParams
      ? options.form.toString()
      : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const NOW = new Date(Date.UTC(2026, 11, 18, 12, 0));

async function startApp(): Promise<{ store: Store; base: string; dir: string }> {
  const dir = tempDir();
  const store = await openStore(dir, { now: () => NOW });
  opened.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now: () => NOW }), now: () => NOW });
  servers.push(server);
  await store.createClient({ name: "North" });
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO" });
  await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-14", minutes: 45, kind: "prep", description: "North planning", state: "confirmed" });
  await store.createTimeEntry({ engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "build", description: "South build", state: "confirmed" });
  return { store, base: server.origin, dir };
}

/** One fresh application whose two confirmed entries are both locked on DEMO-12. */
async function startLockedApp(): Promise<{ store: Store; base: string; dir: string }> {
  const started = await startApp();
  await started.store.setTimeEntriesInvoice(["time-1", "time-2"], "DEMO-12");
  return started;
}

/** A URL-encoded form retaining repeated controls and literal field names. */
function formParams(...entries: readonly (readonly [string, string])[]): URLSearchParams {
  const params = new URLSearchParams();
  for (const [name, value] of entries) params.append(name, value);
  return params;
}

/** The stored workspace document text of one application directory. */
function workspaceBytes(dir: string): string {
  return readFileSync(join(dir, "workspace.json"), "utf8");
}

/** The stored time-entry records persisted in the workspace document. */
function storedTimeEntries(dir: string): readonly Record<string, unknown>[] {
  const document = JSON.parse(workspaceBytes(dir)) as { timeEntries?: readonly Record<string, unknown>[] };
  return document.timeEntries ?? [];
}

/** The visible words of the page's form alert. */
function alertText(html: string): string {
  const alerts = new Page(html).having("role", "alert");
  assert.equal(alerts.length, 1, "the refusal page shows one alert");
  return visibleText(alerts[0]);
}

/** Read one hidden control's value from a form's markup. */
function hiddenValue(html: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  return match === null ? "" : match[1];
}

describe("registered invoice memo pages", () => {
  it("renders a populated reviewed preview with ordered memo, subtotals and mark confirmation", async () => {
    const { store, base } = await startApp();
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 200);
    assert.match(preview.body, /data-invoice-review/);
    assert.match(preview.body, /DEMO-12/);
    assert.match(preview.body, /North planning/);
    assert.match(preview.body, /South build/);
    assert.ok(preview.body.indexOf("North planning") < preview.body.indexOf("South build"), "entries keep their order");
    assert.match(preview.body, /data-invoice-subtotals/);
    assert.match(preview.body, /data-invoice-mark-trigger/);
    assert.match(preview.body, /data-invoice-confirm/);
    assert.match(preview.body, /1\.75 hours · 2 entries · 2 clients/);
    assert.match(preview.body, /data-confirm-number>DEMO-12</);
  });

  it("refuses a stale mark on the restored period form and marks a fresh review", async () => {
    const { store, base } = await startApp();
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    const digest = hiddenValue(preview.body, "digest");
    assert.notEqual(digest, "");

    // A changed selection makes the reviewed digest stale: the refusal restores the period form.
    await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-16", minutes: 30, kind: "prep", description: "Late work", state: "confirmed" });
    const stale = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/mark",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18", invoiceNumber: "DEMO-12", digest },
    });
    assert.equal(stale.status, 400);
    assert.match(stale.body, /data-invoice-period/);
    assert.match(stale.body, /Update the preview/);
    assert.match(stale.body, /name="suffix"[^>]*value="12"/);
    assert.match(stale.body, /name="from"[^>]*value="2026-12-14"/);

    // A fresh review marks the whole batch and redirects back to the memo page.
    const fresh = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    const freshDigest = hiddenValue(fresh.body, "digest");
    const marked = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/mark",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18", invoiceNumber: "DEMO-12", digest: freshDigest },
    });
    assert.equal(marked.status, 303);
    assert.equal(marked.headers.location, "/time/invoice-memo");

    // The memo page now shows the locked invoice group and its clear control.
    const memo = await send(base, { path: "/time/invoice-memo" });
    assert.equal(memo.status, 200);
    assert.match(memo.body, /data-locked-result/);
    assert.match(memo.body, /data-locked-number>DEMO-12</);
    assert.match(memo.body, /action="\/time\/time-1\/clear-invoice"/);

    // Clearing one entry returns to the memo page and frees it for editing.
    const cleared = await send(base, { method: "POST", path: "/time/time-1/clear-invoice", form: { id: "time-1" } });
    assert.equal(cleared.status, 303);
    assert.equal(cleared.headers.location, "/time/invoice-memo");
    const entry = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === "time-1");
    assert.equal(entry?.invoiceNumber, "");
  });

  it("keeps the preview form on a stale mark with an empty submission", async () => {
    const { base } = await startApp();
    const stale = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/mark",
      form: { suffix: "", from: "2026-12-14", to: "2026-12-18", invoiceNumber: "DEMO-", digest: "x" },
    });
    assert.equal(stale.status, 400);
    assert.match(stale.body, /data-invoice-period/);
    assert.match(stale.body, /action="\/time\/invoice-memo\/preview"/);
  });
});

describe("registered clear-invoice submissions", () => {
  it("D1: refuses an unsupported field and leaves both locked entries unchanged", async () => {
    const { store, base, dir } = await startLockedApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-2"], ["unexpected", "1"]),
    });
    assert.equal(reply.status, 400);
    assert.match(alertText(reply.body), /The form carried an unsupported field "unexpected"\./);
    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
    const entries = store.snapshot().timeEntries ?? [];
    assert.deepEqual(entries.map((entry) => entry.invoiceNumber), ["DEMO-12", "DEMO-12"]);
  });

  it("D2: refuses a conflicting supplied identity without clearing either entry", async () => {
    const { store, base, dir } = await startLockedApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: { id: "time-2" },
    });
    assert.equal(reply.status, 400);
    assert.equal(reply.body, "Invalid input: The submitted time entry does not match the requested entry.\n");
    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
    const entries = store.snapshot().timeEntries ?? [];
    assert.deepEqual(entries.map((entry) => entry.invoiceNumber), ["DEMO-12", "DEMO-12"]);
  });

  it("D3: clears only the requested entry's invoice number and returns to the memo page", async () => {
    const { store, base, dir } = await startLockedApp();
    const storedBefore = storedTimeEntries(dir);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-2/clear-invoice",
      form: { id: "time-2" },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time/invoice-memo");
    const storedAfter = storedTimeEntries(dir);
    assert.deepEqual(storedAfter[0], storedBefore[0]);
    assert.deepEqual(storedAfter[1], { ...storedBefore[1], invoiceNumber: "" });
    assert.deepEqual(storedAfter.map((entry) => entry.invoiceNumber), ["DEMO-12", ""]);
    const projected = store.snapshot().timeEntries ?? [];
    assert.deepEqual(projected.map((entry) => entry.invoiceNumber), ["DEMO-12", ""]);
  });

  it("keeps both locked entries whenever the clear submission is refused", async () => {
    const { store, base, dir } = await startLockedApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);

    const unsupportedOnly = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: { id: "time-1", unexpected: "1" },
    });
    assert.equal(unsupportedOnly.status, 400);
    assert.match(alertText(unsupportedOnly.body), /The form carried an unsupported field "unexpected"\./);

    const blank = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: { id: "" },
    });
    assert.equal(blank.status, 400);
    assert.equal(blank.body, "Invalid input: The submitted time entry does not match the requested entry.\n");

    for (const mismatched of ["TIME-1", "time- 1", " time-1", "time-1 "]) {
      const reply = await send(base, {
        method: "POST",
        path: "/time/time-1/clear-invoice",
        form: { id: mismatched },
      });
      assert.equal(reply.status, 400, mismatched);
      assert.equal(reply.body, "Invalid input: The submitted time entry does not match the requested entry.\n");
    }

    const conflictingRepeat = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-2"], ["id", "time-1"]),
    });
    assert.equal(conflictingRepeat.status, 400);
    assert.equal(conflictingRepeat.body, "Invalid input: The submitted time entry does not match the requested entry.\n");

    const conflictingWithUnsupported = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-2"], ["id", "time-1"], ["unexpected", "1"]),
    });
    assert.equal(conflictingWithUnsupported.status, 400);
    assert.match(alertText(conflictingWithUnsupported.body), /The form carried an unsupported field "unexpected"\./);

    const protoControl = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-1"], ["__proto__", "1"]),
    });
    assert.equal(protoControl.status, 400);
    assert.match(alertText(protoControl.body), /The form carried an unsupported field "__proto__"\./);

    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
    const entries = store.snapshot().timeEntries ?? [];
    assert.deepEqual(entries.map((entry) => entry.invoiceNumber), ["DEMO-12", "DEMO-12"]);

    const identicalRepeat = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-1"], ["id", "time-1"]),
    });
    assert.equal(identicalRepeat.status, 303);
    assert.equal(identicalRepeat.headers.location, "/time/invoice-memo");
    const cleared = store.snapshot().timeEntries ?? [];
    assert.deepEqual(cleared.map((entry) => entry.invoiceNumber), ["", "DEMO-12"]);
  });
});
