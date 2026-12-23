/**
 * The saved-entry editors keep an inherited manual entry's recorded pricing
 * basis through routine edits: the displayed help and amount, the server
 * preview, the live browser recalculation and the committed charge all follow
 * one shared decision, independently of the recorded price's size or today's
 * workspace limits.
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
import { readEntryEditForm } from "../src/time-forms.ts";
import { renderReviewEditForm } from "../src/time-entry-form.ts";
import { launchChromium, type BrowserPage } from "./browser-styles.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

const roots: string[] = [];
const stores: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-recorded-rate-editors-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  origin: string,
  options: { method?: string; path?: string; form?: Record<string, string> },
): Promise<Reply> {
  const url = new URL(origin);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = origin;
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

/** One fresh workspace store registered behind a real loopback server. */
async function startApp(): Promise<{
  readonly store: Store;
  readonly origin: string;
  readonly directory: string;
}> {
  const directory = tempDir();
  const store = await openStore(directory);
  stores.push(store);
  const server = await startServer({
    store,
    port: 0,
    routes: registerRoutes(store, { now: () => new Date("2026-12-23T12:00:00.000Z") }),
  });
  servers.push(server);
  return { store, origin: server.origin, directory };
}

/** One fresh client and engagement placed for an inherited manual entry. */
async function seedParent(
  store: Store,
  options: { readonly clientRate: number | null; readonly engagementRate: number | null },
): Promise<void> {
  await store.createClient({ name: "Acme", ...(options.clientRate === null ? {} : { hourlyRate: options.clientRate }) });
  await store.createEngagement({
    clientId: "client-1",
    name: "Retainer",
    ...(options.engagementRate === null ? {} : { hourlyRate: options.engagementRate }),
  });
}

/** One confirmed unbilled manual entry with its rate omitted. */
async function seedEntry(store: Store): Promise<void> {
  const created = await store.createTimeEntry({
    clientId: "client-1",
    engagementId: "engagement-1",
    date: "2026-12-22",
    minutes: 60,
    kind: "prep",
    type: "billable",
    description: "Planning",
    state: "confirmed",
    source: "manual",
  });
  assert.equal(created.id, "time-1");
}

/** The one shared fixture: an inherited $40 hour whose parent rises to $125 under $50/$150 bounds. */
async function inheritedFortyApp(): Promise<{
  readonly store: Store;
  readonly origin: string;
  readonly directory: string;
}> {
  const app = await startApp();
  await seedParent(app.store, { clientRate: null, engagementRate: 40 });
  await seedEntry(app.store);
  await app.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
  await app.store.updateEngagement("engagement-1", { hourlyRate: 125 });
  return app;
}

/** One visible element of an editor scope by its data attribute name. */
function marked(page: Page, scope: PageElement, name: string): PageElement {
  const found = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === name));
  assert.ok(found !== undefined, `the editor carries ${name}`);
  return found;
}

/** The one editor form a page serves for a given destination. */
function editorOf(page: Page, action: string): PageElement {
  const forms = page.elements.filter((element) => element.tag === "form" && attrOf(element, "action") === action);
  assert.ok(forms.length >= 1, `the page serves an editor posting to ${action}`);
  return forms[0]!;
}

/** One visible control of an editor scope through its submitted name. */
function controlOf(page: Page, scope: PageElement, name: string): PageElement {
  const control = page.descendants(scope).find((element) => attrOf(element, "name") === name);
  assert.ok(control !== undefined, `the editor shows a ${name} control`);
  return control;
}

/** Every named control's submitted value, as a browser sends them. */
function formValuesOf(page: Page, scope: PageElement): Record<string, string> {
  const values: Record<string, string> = {};
  for (const element of page.descendants(scope)) {
    const name = attrOf(element, "name");
    if (name === "" || element.tag === "button") continue;
    if (element.tag === "select") {
      const chosen = page.descendants(element).find((option) => option.attrs.some((entry) => entry.name === "selected"));
      values[name] = chosen === undefined ? "" : attrOf(chosen, "value");
    } else {
      values[name] = attrOf(element, "value");
    }
  }
  return values;
}

/** The visible amount preview of one editor scope. */
function amountOf(page: Page, scope: PageElement): string {
  return visibleText(marked(page, scope, "data-preview-amount"));
}

/** The visible rate help of one editor scope. */
function helpOf(page: Page, scope: PageElement): string {
  return visibleText(marked(page, scope, "data-rate-help"));
}

/** The visible rate source title and owner of one editor scope. */
function sourceTitleOf(page: Page, scope: PageElement): string {
  return visibleText(marked(page, scope, "data-rate-source-title"));
}

function sourceOwnerOf(page: Page, scope: PageElement): string {
  return visibleText(marked(page, scope, "data-rate-source-owner"));
}

/** The visible minute reason associated with the Minutes control. */
function minutesReasonOf(page: Page, scope: PageElement): string {
  const control = controlOf(page, scope, "minutes");
  const tokens = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
  const texts = tokens.map((token) => visibleText(page.byId(token))).filter((text) => text !== "");
  return texts[texts.length - 1] ?? "";
}

/** The one durable entry read back from the committed document. */
function savedEntry(directory: string, index = 0): Record<string, unknown> {
  return (JSON.parse(readFileSync(join(directory, "workspace.json"), "utf8")) as {
    timeEntries: Record<string, unknown>[];
  }).timeEntries[index]!;
}

function readCommittedText(directory: string): string {
  return readFileSync(join(directory, "workspace.json"), "utf8");
}

/** The reopened snapshot's one projected entry. */
function reopenedEntry(store: Store): {
  readonly description: string;
  readonly minutes: number;
  readonly kind: string;
  readonly state: string;
  readonly rate: number | null;
  readonly rateInherited?: true;
  readonly hours: number;
  readonly amount: number | null;
} {
  return (store.snapshot().timeEntries ?? [])[0]! as never;
}

/**
 * Reopen the committed document from disk as a fresh store read. The running
 * store's lock is released first, exactly as a process restart would release it.
 */
async function reopen(directory: string, prior: Store): Promise<Store> {
  await prior.close();
  const fresh = await openStore(directory);
  stores.push(fresh);
  return fresh;
}

/** One confirmed entry view for the pure adapter: an inherited manual $40 hour. */
function inheritedView() {
  return {
    id: "time-1",
    date: "2026-12-22",
    clientId: "client-1",
    engagementId: "engagement-1",
    minutes: 60,
    kind: "prep" as const,
    type: "billable" as const,
    rate: 40,
    rateInherited: true as const,
    roundingRule: "quarter_hour" as const,
    description: "Planning",
    invoiceNumber: "",
    state: "confirmed" as const,
    source: "manual" as const,
    hours: 1,
    amount: 40,
  };
}

describe("keepsRecordedHistoricalRate and editorDetailsSubmitted", () => {
  it("treats minutes as an editor detail so a blank rate beside minutes keeps the recorded basis", () => {
    const form = readEntryEditForm({ minutes: "75", rate: "" }, inheritedView());
    assert.equal(form.edit.minutes, 75, "the submitted minutes are parsed");
    assert.equal("rate" in form.edit, false, "no explicit rate is written");
    assert.equal("inheritRate" in form.edit, false, "no inheritance command is written");
  });
});

describe("saved-entry editors keep the recorded inherited price", () => {
  it("D1: saves a description-only edit scriptlessly, keeping the recorded $40.00 inherited basis", async () => {
    const app = await inheritedFortyApp();
    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
      try {
        const page = await context.newPage();
        const opened = await page.goto(new URL("/time/time-1", app.origin).href, { waitUntil: "load" });
        assert.equal(opened?.status(), 200, "the saved editor opens");
        assert.equal(await page.locator('input[name="rate"]').inputValue(), "", "the inherited override field is empty");
        assert.match(
          await page.locator("[data-rate-help]").first().innerText(),
          /recorded rate of \$40\.00 per hour/u,
          "the help explains that blank keeps the recorded $40.00 hourly price",
        );
        assert.equal(
          await page.locator("[data-preview-amount]").first().innerText(),
          "$40.00",
          "the opening amount is the recorded charge",
        );

        await page.locator('input[name="description"]').first().fill("Planning revised");
        const [posted] = await Promise.all([
          page.waitForResponse(
            (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/time/time-1",
          ),
          page.getByRole("button", { name: "Save changes" }).click(),
        ]);
        assert.equal(posted.status(), 303, "the accountless form's own controls save");
        assert.equal(posted.headers().location, "/time", "the save returns to Time");
        await page.waitForURL((url) => url.pathname === "/time");
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
    const durable = savedEntry(app.directory);
    assert.equal(durable["description"], "Planning revised");
    assert.equal(durable["minutes"], 60);
    assert.equal(durable["inheritedRate"], 40, "the recorded inherited basis is kept");
    assert.equal("rate" in durable, false, "no explicit rate is introduced");
    const fresh = await reopen(app.directory, app.store);
    const projected = reopenedEntry(fresh);
    assert.equal(projected.state, "confirmed");
    assert.equal(projected.description, "Planning revised");
    assert.equal(projected.minutes, 60);
    assert.equal(projected.rate, 40);
    assert.equal(projected.rateInherited, true);
    assert.equal(projected.hours, 1);
    assert.equal(projected.amount, 40);
    assert.deepEqual(
      Object.keys(durable).filter((key) => key === "rate" || key === "inheritedRate"),
      ["inheritedRate"],
      "the entry carries the sole pricing field inheritedRate",
    );
  });

  it("D2: refuses 1441 minutes, keeps the correction, then saves 60 minutes at the recorded $40.00", async () => {
    const app = await inheritedFortyApp();
    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ javaScriptEnabled: true, viewport: { width: 1366, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(new URL("/time/time-1", app.origin).href, { waitUntil: "load" });
        await page.locator('input[name="description"]').first().fill("Planning corrected");
        await page.locator('input[name="minutes"]').first().fill("1441");
        const before = readCommittedText(app.directory);
        const [refused] = await Promise.all([
          page.waitForResponse(
            (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/time/time-1",
          ),
          page.getByRole("button", { name: "Save changes" }).click(),
        ]);
        assert.equal(refused.status(), 400, "the excessive duration is refused");
        const refusedPage = new Page(await page.content());
        const scope = editorOf(refusedPage, "/time/time-1");
        assert.equal(attrOf(controlOf(refusedPage, scope, "description"), "value"), "Planning corrected", "the correction retains the description");
        assert.equal(attrOf(controlOf(refusedPage, scope, "minutes"), "value"), "1441", "the correction retains 1441 minutes");
        assert.equal(attrOf(controlOf(refusedPage, scope, "rate"), "value"), "", "the correction retains the blank rate");
        assert.equal(
          minutesReasonOf(refusedPage, scope),
          "Enter 1 to 1440 whole minutes (24 hours maximum).",
          "the shared duration message is associated with Minutes",
        );
        assert.match(helpOf(refusedPage, scope), /recorded rate of \$40\.00 per hour/u, "the correction explains the recorded price");
        assert.equal(amountOf(refusedPage, scope), "\u2014", "the amount is withheld beside the invalid duration");
        assert.equal(readCommittedText(app.directory), before, "the refusal writes no committed byte");
        assert.equal(savedEntry(app.directory)["description"], "Planning", "the saved entry is untouched");
        assert.equal(savedEntry(app.directory)["inheritedRate"], 40, "the saved basis is untouched");

        await page.locator('input[name="minutes"]').first().fill("60");
        await page.waitForFunction(
          () => document.querySelector('[data-preview-amount]')?.textContent === "$40.00",
          undefined,
          { timeout: 5000 },
        );
        const [saved] = await Promise.all([
          page.waitForResponse(
            (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/time/time-1",
          ),
          page.getByRole("button", { name: "Save changes" }).click(),
        ]);
        assert.equal(saved.status(), 303, "the corrected minutes save");
        assert.equal(saved.headers().location, "/time", "the save returns to Time");
        await page.waitForURL((url) => url.pathname === "/time");
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
    const durable = savedEntry(app.directory);
    assert.equal(durable["description"], "Planning corrected");
    assert.equal(durable["minutes"], 60);
    assert.equal(durable["inheritedRate"], 40, "the inherited basis is still 40");
    assert.equal("rate" in durable, false, "no explicit rate is introduced");
    const fresh = await reopen(app.directory, app.store);
    assert.equal(reopenedEntry(fresh).amount, 40, "the reopened amount is the recorded $40.00");
  });

  it("D3: drives the compact /time editor through Kind changes, an override, clearing, and a repeated 40.00", async () => {
    const app = await inheritedFortyApp();
    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ javaScriptEnabled: true, viewport: { width: 1366, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(new URL("/time", app.origin).href, { waitUntil: "load" });
        const trigger = page.locator('[data-unbilled-edit="time-1"]').first();
        const dialogId = await trigger.getAttribute("popovertarget");
        assert.ok(dialogId !== null && dialogId !== "", "the unbilled pencil targets its own dialog");
        await trigger.click();
        const dialog = page.locator(`#${dialogId}`);
        const amount = dialog.locator("[data-preview-amount]").first();
        assert.equal(await amount.innerText(), "$40.00", "the compact editor opens at the recorded $40.00");
        const kind = dialog.locator('select[name="kind"]');
        await kind.selectOption("build");
        assert.equal(await amount.innerText(), "$40.00", "a Kind change keeps the recorded blank-rate amount");
        await kind.selectOption("research");
        assert.equal(await amount.innerText(), "$40.00", "a second Kind change keeps the recorded blank-rate amount");
        const rate = dialog.locator('input[name="rate"]');
        await rate.fill("75");
        assert.equal(await amount.innerText(), "$75.00", "a typed override previews its own price");
        await rate.fill("");
        assert.equal(await amount.innerText(), "$40.00", "clearing the override restores the recorded price");
        await rate.fill("40.00");
        assert.equal(await amount.innerText(), "$40.00", "repeating the recorded price previews $40.00");
        const [posted] = await Promise.all([
          page.waitForResponse(
            (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/time/time-1",
          ),
          dialog.getByRole("button", { name: "Save changes" }).click(),
        ]);
        assert.equal(posted.status(), 303, "the compact submission saves");
        assert.equal(posted.headers().location, "/time", "the compact save returns to Time");
        await page.waitForURL((url) => url.pathname === "/time");
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
    const durable = savedEntry(app.directory);
    assert.equal(durable["kind"], "research");
    assert.equal(durable["inheritedRate"], 40, "the recorded inherited basis survives");
    assert.equal("rate" in durable, false, "no explicit rate is introduced");
    const reopenedPage = new Page((await send(app.origin, { path: "/time/time-1" })).body);
    const scope = editorOf(reopenedPage, "/time/time-1");
    assert.equal(attrOf(controlOf(reopenedPage, scope, "rate"), "value"), "", "the reopened override field is empty");
    const kindControl = controlOf(reopenedPage, scope, "kind");
    const chosen = reopenedPage.descendants(kindControl).find((option) => option.attrs.some((entry) => entry.name === "selected"));
    assert.equal(attrOf(chosen, "value"), "research", "the reopened entry reads Research");
    assert.equal(amountOf(reopenedPage, scope), "$40.00", "the reopened amount is $40.00");
  });

  it("refuses a 40.01 override, keeps the correction and saves the cleared field at the recorded $40.00", async () => {
    const app = await inheritedFortyApp();
    const before = readCommittedText(app.directory);
    const refusal = await send(app.origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "60", description: "Agreed price", rate: "40.01" },
    });
    assert.equal(refusal.status, 400, "a changed out-of-bounds override is refused");
    const refusedPage = new Page(refusal.body);
    const scope = editorOf(refusedPage, "/time/time-1");
    assert.equal(attrOf(controlOf(refusedPage, scope, "rate"), "value"), "40.01", "the submitted rate text is retained");
    const rateErrors = refusedPage.descendants(scope).filter((element) => attrOf(element, "data-error-for") !== "");
    assert.equal(rateErrors.length, 1, "the rate control carries one associated error");
    assert.equal(
      visibleText(rateErrors[0]),
      "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.",
      "the shared bounds message is associated with Rate",
    );
    assert.equal(amountOf(refusedPage, scope), "\u2014", "the refused override withholds the amount");
    assert.equal(readCommittedText(app.directory), before, "the refusal leaves the committed bytes untouched");
    assert.equal(savedEntry(app.directory)["description"], "Planning");

    const cleared = formValuesOf(refusedPage, scope);
    cleared["rate"] = "";
    const preview = new Page(
      renderReviewEditForm({
        snapshot: app.store.snapshot(),
        now: new Date("2026-12-23T12:00:00.000Z"),
        entry: (app.store.snapshot().timeEntries ?? [])[0]!,
        prefix: "cleared",
        values: cleared,
        summary: "ignored",
      }),
    );
    const previewScope = editorOf(preview, "/time/time-1");
    assert.equal(attrOf(previewScope, "data-default-rate"), "40", "the cleared field falls back to the recorded rate");
    assert.equal(amountOf(preview, previewScope), "$40.00", "clearing the override previews the recorded $40.00");
    assert.match(helpOf(preview, previewScope), /recorded rate of \$40\.00 per hour/u);

    const saved = await send(app.origin, { method: "POST", path: "/time/time-1", form: cleared });
    assert.equal(saved.status, 303, "the cleared correction saves the recorded basis");
    assert.equal(saved.headers.location, "/time");
    const durable = savedEntry(app.directory);
    assert.equal(durable["description"], "Agreed price");
    assert.equal(durable["inheritedRate"], 40, "the recorded inherited basis survives the cleared correction");
    assert.equal("rate" in durable, false, "no explicit rate is introduced");
  });
});

describe("supplementary inherited fixtures", () => {
  interface Fixture {
    readonly name: string;
    readonly parent: { readonly clientRate: number | null; readonly engagementRate: number | null };
    readonly after: (store: Store) => Promise<void>;
    readonly assertSource: (title: string, owner: string) => void;
    readonly preview: string;
    readonly helpPattern: RegExp;
    readonly durable: Record<string, unknown>;
  }

  const fixtures: readonly Fixture[] = [
    {
      name: "a client fallback that rises from $120 to $130 keeps the recorded $120",
      parent: { clientRate: 120, engagementRate: null },
      after: async (store) => {
        await store.updateClient("client-1", { hourlyRate: 130 });
      },
      assertSource: (title, owner) => {
        assert.match(title, /Client rate · \$130\.00 per hour/u, "the current client price is named");
        assert.match(owner, /Acme/u, "the owning client is named");
      },
      preview: "$120.00",
      helpPattern: /recorded rate of \$120\.00 per hour/u,
      durable: { inheritedRate: 120 },
    },
    {
      name: "an inherited zero previews $0.00 and keeps its recorded zero",
      parent: { clientRate: null, engagementRate: 0 },
      after: async (store) => {
        await store.updateEngagement("engagement-1", { hourlyRate: 125 });
      },
      assertSource: (title, owner) => {
        assert.match(title, /Engagement rate · \$125\.00 per hour/u, "the current engagement price is named");
        assert.match(owner, /Retainer/u, "the owning engagement is named");
      },
      preview: "$0.00",
      helpPattern: /recorded rate of \$0\.00 per hour/u,
      durable: { inheritedRate: 0 },
    },
    {
      name: "an inherited null stays unpriced and reads No rate set beside a priced parent",
      parent: { clientRate: null, engagementRate: null },
      after: async (store) => {
        await store.updateEngagement("engagement-1", { hourlyRate: 80 });
      },
      assertSource: (title, owner) => {
        assert.match(title, /Engagement rate · \$80\.00 per hour/u, "the priced parent is named as the current reference");
        assert.match(owner, /Retainer/u);
      },
      preview: "No rate set",
      helpPattern: /keep this entry unpriced/u,
      durable: { inheritedRate: null },
    },
  ];

  for (const fixture of fixtures) {
    it(fixture.name, async () => {
      const app = await startApp();
      await app.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      await seedParent(app.store, fixture.parent);
      await seedEntry(app.store);
      await fixture.after(app.store);

      const opened = await send(app.origin, { path: "/time/time-1" });
      assert.equal(opened.status, 200);
      const page = new Page(opened.body);
      const scope = editorOf(page, "/time/time-1");
      assert.equal(attrOf(controlOf(page, scope, "rate"), "value"), "", "the inherited override field stays empty");
      fixture.assertSource(sourceTitleOf(page, scope), sourceOwnerOf(page, scope));
      assert.match(helpOf(page, scope), fixture.helpPattern, "the help names the recorded blank-rate outcome");
      assert.equal(amountOf(page, scope), fixture.preview, "the opening preview is the recorded basis");
      if (fixture.preview === "$0.00") {
        assert.notEqual(fixture.preview, "No rate set", "a recorded zero is a monetary zero, not an unset price");
      }
      if (fixture.preview === "No rate set") {
        assert.notEqual(fixture.preview, "$0.00", "an unset inherited price is distinct from a zero");
      }

      const values = formValuesOf(page, scope);
      assert.equal(values["rate"], "", "the submission carries the blank rate control");
      const edited = { ...values, description: "Planning revised" };
      const correction = new Page(
        renderReviewEditForm({
          snapshot: app.store.snapshot(),
          now: new Date("2026-12-23T12:00:00.000Z"),
          entry: (app.store.snapshot().timeEntries ?? [])[0]!,
          prefix: "edit",
          values: edited,
        }),
      );
      const correctionScope = editorOf(correction, "/time/time-1");
      assert.equal(amountOf(correction, correctionScope), fixture.preview, "the edited blank-rate preview keeps the recorded basis");
      assert.match(helpOf(correction, correctionScope), fixture.helpPattern);

      const saved = await send(app.origin, { method: "POST", path: "/time/time-1", form: edited });
      assert.equal(saved.status, 303, "the actual controls save");
      assert.equal(saved.headers.location, "/time");
      const durable = savedEntry(app.directory);
      assert.equal(durable["description"], "Planning revised");
      assert.equal("rate" in durable, false, "no explicit rate is introduced");
      for (const [field, value] of Object.entries(fixture.durable)) {
        assert.deepEqual(durable[field], value, `the durable ${field} keeps the recorded value`);
      }
    });
  }
});
