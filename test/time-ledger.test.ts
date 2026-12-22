/**
 * The Time ledger's data-driven lists: Drafts to confirm, Unbilled by client
 * and This week by day, with their shared editors, the temporary manual entry
 * dialog and the fragment presentation a stopped timer draft opens by.
 *
 * Every case renders the real shared shell through `renderPage`, serves its
 * headers and the one shared stylesheet in headless Chromium and reads the page
 * as a person does: visible text, accessible controls, link targets and the
 * ledger's own data hooks. Raw HTML assertions are reserved for escaping.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { renderPage } from "../src/html.ts";
import { layoutContextFor, type LayoutContext } from "../src/layout.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { renderTimeLedger, actualDuration, ledgerDollars } from "../src/time-ledger.ts";
import { timeRoutes } from "../src/time-routes.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";

/** Friday December 18, 2026: the reference date every case reads. */
const NOW = new Date("2026-12-18T10:00:00.000Z");
const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Clock {
  set(instant: string): void;
  now: () => Date;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-ledger-"));
  roots.push(dir);
  return dir;
}

async function freshStore(at = "2026-12-18T08:00:00.000Z"): Promise<{ store: Store; clock: Clock }> {
  let current = Date.parse(at);
  const clock: Clock = {
    set(instant: string) {
      current = Date.parse(instant);
    },
    now: () => new Date(current),
  };
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  return { store, clock };
}

/** North with one billable engagement at $100/h and South with one at $100/h. */
async function twoClients(): Promise<{ store: Store; clock: Clock }> {
  const opened = await freshStore();
  const { store } = opened;
  await store.createClient({ name: "Northwind Advisory" });
  await store.createClient({ name: "Southbank Studio" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-2", name: "Brand Audit", hourlyRate: 100, roundingRule: "quarter_hour" });
  return opened;
}

function ledgerLayout(snapshot: Snapshot): LayoutContext {
  return { ...layoutContextFor("/time", snapshot), editor: true };
}

function rendered(snapshot: Snapshot, prefix = "ledger") {
  const ledger = renderTimeLedger({ snapshot, now: NOW, prefix });
  return renderPage("Time", ledger.body, { ...ledgerLayout(snapshot), renderHeading: ledger.renderHeading });
}

/** Serve the rendered document and the one shared sheet in the browser. */
async function openPage(page: BrowserPage, page1: ReturnType<typeof renderPage>, origin = "http://time-ledger.test"): Promise<void> {
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/") {
      await route.fulfill({ status: 200, headers: { ...page1.headers }, body: page1.html });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({ status: 200, headers: { "Content-Type": "text/css; charset=utf-8" }, body: UI_STYLE });
      return;
    }
    if (url.pathname === "/favicon.ico") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    await route.abort();
  });
  await page.goto(`${origin}/`, { waitUntil: "load" });
}

/** The shared sample week: North's three unbilled billable entries and South's two. */
async function unbilledWeek(): Promise<{ store: Store; clock: Clock }> {
  const opened = await twoClients();
  const { store } = opened;
  const north = [
    ["2026-12-14", 240, "Quarterly planning", "prep", "billable"],
    ["2026-12-16", 180, "Workshop preparation", "prep", "billable"],
    ["2026-12-18", 90, "Year-end review", "meeting", "billable"],
  ] as const;
  for (const [date, minutes, description, kind, type] of north) {
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date, minutes, kind, type,
      description, state: "confirmed", source: "manual",
    });
  }
  const south = [
    ["2026-12-15", 240, "Website research", "research", "billable"],
    ["2026-12-17", 240, "Homepage build", "build", "billable"],
  ] as const;
  for (const [date, minutes, description, kind, type] of south) {
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date, minutes, kind, type,
      description, state: "confirmed", source: "manual",
    });
  }
  await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "research" });
  return opened;
}

describe("time ledger", () => {
  it("formats actual durations and grouped dollars", () => {
    assert.equal(actualDuration(50), "50 min");
    assert.equal(actualDuration(735), "12 h 15 min");
    assert.equal(actualDuration(240), "4 h");
    assert.equal(ledgerDollars(1650), "$1,650");
    assert.equal(ledgerDollars(850), "$850");
    assert.equal(ledgerDollars(12.5), "$12.50");
  });

  it("D1: the drafts panel shows count, order, hours, source and the clock warning", async () => {
    const { store, clock } = await twoClients();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-17", minutes: 50, kind: "prep",
      type: "billable", description: "Prepare the workshop agenda", state: "draft", source: "assistant",
    });
    clock.set("2026-12-16T07:00:00.000Z");
    await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "build" });
    clock.set("2026-12-16T19:15:00.000Z");
    const stopped = await store.stopTimer({ description: "Build the homepage layout" });
    assert.equal(stopped.entry.minutes, 735, "the seeded draft is the long timer session");
    const page = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      assert.equal(await browser.locator("[data-draft-count]").innerText(), "2", "the count chip shows two drafts");
      assert.equal(await browser.locator("[data-draft-count]").getAttribute("data-draft-count"), "2");
      const rows = browser.locator("[data-draft-entry]");
      assert.equal(await rows.count(), 2, "two draft rows");
      const ids = await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-draft-entry")));
      assert.equal(ids[0], "time-1", "the assistant draft is first in newest-date order");
      const first = rows.nth(0);
      assert.match(await first.innerText(), /Prepare the workshop agenda/u);
      assert.match(await first.innerText(), /Northwind Advisory · Prep · Assistant/u);
      assert.match(await first.innerText(), /50 min/u);
      assert.match(await first.innerText(), /0\.75 h rounded/u);
      const second = rows.nth(1);
      assert.match(await second.innerText(), /Build the homepage layout/u);
      assert.match(await second.innerText(), /Harbor Lane Studio|Northwind Advisory · Build · Timer/u);
      assert.match(await second.innerText(), /12 h 15 min/u);
      assert.match(await second.innerText(), /12\.25 h rounded/u);
      assert.equal(await second.locator("[data-draft-warning]").innerText(), "Over 12 h · Check end time");
    });
  });

  it("D2: unbilled work groups by client with five editable rows and a combined total", async () => {
    const { store } = await unbilledWeek();
    const page = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const bands = browser.locator("[data-unbilled-client]");
      assert.equal(await bands.count(), 2, "two named client groups");
      assert.deepEqual(await bands.locator("h3").allInnerTexts(), ["Northwind Advisory", "Southbank Studio"]);
      assert.deepEqual(await bands.locator(".tl-client-tile").allInnerTexts(), ["NA", "SS"]);
      assert.equal(await browser.locator("[data-unbilled-client='client-1'] [data-client-hours]").innerText(), "8.5 h");
      assert.equal(await browser.locator("[data-unbilled-client='client-1'] [data-client-amount]").innerText(), "$850");
      assert.equal(await browser.locator("[data-unbilled-client='client-2'] [data-client-hours]").innerText(), "8 h");
      assert.equal(await browser.locator("[data-unbilled-client='client-2'] [data-client-amount]").innerText(), "$800");
      assert.equal(await browser.locator("[data-unbilled-entry]").count(), 5, "five editable rows");
      assert.equal(await browser.locator("[data-unbilled-edit]").count(), 5, "each row offers an edit pencil");
      const first = browser.locator("[data-unbilled-entry='time-1']");
      assert.match(await first.innerText(), /Quarterly planning/u);
      assert.match(await first.innerText(), /14 Dec · Prep · \$100\/h/u);
      assert.equal(await browser.locator("[data-total-hours]").innerText(), "16.5 h");
      assert.equal(await browser.locator("[data-total-amount]").innerText(), "$1,650", "whole dollars are grouped");
      assert.equal(await browser.locator("[data-invoice-memo]").getAttribute("href"), "/time/invoice-memo");
    });
  });

  it("D3: this week by day opens today, expands Monday on demand and shows Sunday at 0 h", async () => {
    const { store } = await unbilledWeek();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-14", minutes: 30, kind: "admin",
      type: "admin_time", description: "Planning follow-up", state: "confirmed", source: "manual",
    });
    const page = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const friday = browser.locator("details[data-week-day='2026-12-18']");
      assert.equal(await friday.getAttribute("open"), "", "today's populated disclosure opens initially");
      assert.match(await friday.innerText(), /Year-end review/u);
      assert.match(await friday.innerText(), /1\.5 h/u);
      const monday = browser.locator("details[data-week-day='2026-12-14']");
      assert.equal(await monday.getAttribute("open"), null, "other populated days start closed");
      await monday.locator("summary").click();
      assert.equal(await monday.locator("[data-day-entry]").count(), 2, "Monday reveals both entries");
      assert.match(await monday.innerText(), /Quarterly planning/u);
      assert.match(await monday.innerText(), /4 h/u);
      assert.match(await monday.innerText(), /Planning follow-up/u);
      assert.match(await monday.innerText(), /0\.5 h/u);
      assert.match(await monday.innerText(), /Northwind Advisory · Admin time/u);
      const sunday = browser.locator("[data-week-day='2026-12-20']");
      assert.match(await sunday.innerText(), /Sunday/u);
      assert.match(await sunday.innerText(), /0 h/u);
      assert.equal(await sunday.getAttribute("data-day-empty"), "true", "an empty day is explicit and not expandable");
      assert.equal(await browser.locator("details[data-week-day]").count(), 5, "only populated days are disclosures");
    });
  });

  it("shares one editor per saved entry across the unbilled pencil and the daily entry", async () => {
    const { store } = await unbilledWeek();
    const snapshot = store.snapshot();
    const page = rendered(snapshot);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const editable = browser.locator("[data-unbilled-edit]").first();
      const target = await editable.getAttribute("popovertarget");
      const dayEntry = browser.locator("[data-day-entry='time-1']");
      assert.equal(await dayEntry.getAttribute("popovertarget"), target, "both rows open the same dialog");
      assert.equal(await browser.locator(`#${target}`).count(), 1, "the dialog exists once");
      await editable.click();
      const dialog = browser.locator(`#${target}`);
      assert.equal(await dialog.isVisible(), true, "the shared dialog opens");
      assert.match(await dialog.innerText(), /Edit time entry/u);
      assert.equal(await dialog.locator('[data-field="description"]').inputValue(), "Quarterly planning");
      assert.equal(await dialog.locator('[data-field="minutes"]').inputValue(), "240");
      assert.equal(await dialog.locator('[data-field="state"]').inputValue(), "confirmed");
      assert.equal(await dialog.getByRole("button", { name: "Save changes" }).isVisible(), true);
      assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isVisible(), true);
      assert.equal(await dialog.locator("form").getAttribute("action"), "/time/time-1");
      assert.equal(await browser.locator("[data-dialog][data-mode='review']").count(), 5, "one dialog per editable saved entry");
    });
  });

  it("D3: opens two 30-minute Annual manual drafts with inherited and explicit-200 editors and saves the first draft override", async () => {
    const { store } = await freshStore();
    await store.createClient({ name: "Northwind Advisory" });
    await store.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 200, roundingRule: "half_hour" });
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-17", minutes: 30, kind: "prep",
      type: "billable", description: "Inherited draft", state: "draft", source: "manual",
    });
    const explicit = await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-18", minutes: 30, kind: "prep",
      type: "billable", description: "Explicit draft", state: "draft", source: "manual", rate: 200,
    });
    assert.equal(store.snapshot().timeEntries?.find((entry) => entry.id === "time-1")?.rateInherited, true);
    assert.equal(store.snapshot().timeEntries?.find((entry) => entry.id === explicit.id)?.rateInherited, undefined);
    const page = rendered(store.snapshot());
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const inheritedTrigger = browser.locator("[data-draft-review='time-1']");
      const explicitTrigger = browser.locator("[data-draft-review='time-2']");
      const inheritedTarget = await inheritedTrigger.getAttribute("popovertarget");
      const explicitTarget = await explicitTrigger.getAttribute("popovertarget");
      assert.notEqual(inheritedTarget, explicitTarget, "each draft opens its own compact editor");
      const first = browser.locator(`#${inheritedTarget}`);
      const second = browser.locator(`#${explicitTarget}`);
      await inheritedTrigger.click();
      assert.equal(await first.isVisible(), true, "the inherited dialog opens");
      const firstRate = first.locator('[data-field="rate"]');
      assert.equal(await firstRate.inputValue(), "", "the inherited draft opens with an empty rate");
      assert.match(await first.locator("[data-rate-source]").innerText(), /Inherits \$200\.00 from Annual Advisory Retainer/u);
      assert.equal(await first.locator("[data-preview-amount]").innerText(), "$100.00", "the inherited preview uses the engagement price");
      await firstRate.fill("80");
      assert.equal(await first.locator("[data-preview-amount]").innerText(), "$40.00", "the override previews in the first dialog");
      assert.equal(await second.locator('[data-field="rate"]').inputValue(), "200", "the second dialog keeps its explicit 200");
      await browser.keyboard.press("Escape");

      await explicitTrigger.click();
      assert.equal(await second.isVisible(), true, "the explicit dialog opens");
      assert.equal(await second.locator('[data-field="rate"]').inputValue(), "200", "the explicit override stays 200");
      assert.match(await second.locator("[data-rate-source]").innerText(), /If blank, this entry inherits \$200\.00 from Annual Advisory Retainer/u);
      assert.equal(await second.locator("[data-preview-amount]").innerText(), "$100.00");
      await second.locator('[data-field="rate"]').fill("90");
      assert.equal(await second.locator("[data-preview-amount]").innerText(), "$45.00", "the second dialog previews independently");
      assert.equal(await first.locator('[data-field="rate"]').inputValue(), "80", "the first dialog keeps its own value");
      await browser.keyboard.press("Escape");

      await inheritedTrigger.click();
      const controls = await first.locator("form").first().evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[name="state"][value="draft"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
      return controls;
    });
    assert.equal(seen.action, "/time/time-1");
    assert.equal(seen.fields.rate, "80");
    assert.equal(seen.fields.state, "draft");
    const table = timeRoutes(store, {});
    const matched = table.match(seen.action);
    assert.notEqual(matched, null, "the dialog posts to the entry's registered route");
    const route = table.route(matched!, "POST");
    assert.notEqual(route, undefined, "the entry route accepts POST");
    await route!.render({
      method: "POST",
      path: seen.action,
      origin: "http://127.0.0.1:3000",
      form: seen.fields,
      file: null,
    });
    const stored = store.snapshot().timeEntries ?? [];
    const firstSaved = stored.find((entry) => entry.id === "time-1")!;
    const secondStored = stored.find((entry) => entry.id === "time-2")!;
    assert.equal(firstSaved.rate, 80, "saving the first draft stores its $80 override");
    assert.equal(firstSaved.rateInherited, undefined);
    assert.equal(firstSaved.state, "draft");
    assert.equal(firstSaved.description, "Inherited draft");
    assert.equal(secondStored.rate, 200, "the second draft is untouched");
    assert.equal(secondStored.rateInherited, undefined);
  });

  it("opens a stopped timer draft by its canonical fragment and reveals only that editor", async () => {
    const { store, clock } = await twoClients();
    clock.set("2026-12-16T07:00:00.000Z");
    await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "build" });
    clock.set("2026-12-16T19:15:00.000Z");
    await store.stopTimer({ description: "Build the homepage layout" });
    const snapshot = store.snapshot();
    const ledger = renderTimeLedger({ snapshot, now: NOW, prefix: "ledger" });
    const page = renderPage("Time", ledger.body, { ...ledgerLayout(snapshot), renderHeading: ledger.renderHeading });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      assert.equal(await browser.locator("#time-1").isVisible(), false, "a stopped draft editor is hidden without its fragment");
      assert.equal(await browser.locator("#time-1").getAttribute("popover"), null, "the fragment presentation has no popover");
      assert.equal(await browser.locator("[data-fragment-close]").getAttribute("href"), "#drafts");
      await browser.locator("[data-draft-review='time-1']").click();
      await browser.waitForFunction(() => window.location.hash === "#time-1");
      assert.equal(await browser.locator("#time-1").isVisible(), true, "the matching editor is revealed");
      assert.equal(await browser.locator("[data-dialog][data-mode='review']:visible").count(), 1, "only the matching editor shows");
      assert.equal(await browser.locator("#time-1 .te-dialog").count(), 0);
      await browser.locator("[data-fragment-close]").click();
      await browser.waitForFunction(() => window.location.hash === "#drafts");
      assert.equal(await browser.locator("#time-1").isVisible(), false, "closing returns to the drafts list");
    });
  });

  it("renders locked entries with their invoice number and offers the temporary manual dialog", async () => {
    const { store } = await unbilledWeek();
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    const snapshot = store.snapshot();
    const page = rendered(snapshot);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const locked = browser.locator("[data-day-entry='time-1']");
      assert.equal(await locked.getAttribute("data-locked"), "true");
      assert.match((await locked.textContent()) ?? "", /invoice DEMO-12/u, "the locked day row names its invoice");
      const target = await locked.getAttribute("popovertarget");
      await browser.locator("details[data-week-day='2026-12-14'] summary").click();
      await locked.click();
      const dialog = browser.locator(`#${target}`);
      assert.equal(await dialog.isVisible(), true);
      assert.match(await dialog.innerText(), /Entry locked on invoice/u);
      assert.equal(await dialog.locator("[data-invoice-number]").innerText(), "DEMO-12");
      assert.equal(await dialog.getByRole("button", { name: "Clear invoice" }).isVisible(), true);
      await browser.keyboard.press("Escape");
      const logTime = browser.locator("[data-ledger-log-time]");
      assert.equal(await logTime.getAttribute("href"), "/new/time-entry", "Log time is the dedicated page link");
      assert.match(await logTime.innerText(), /Log time/u);
      assert.equal(await browser.locator("[data-ledger-manual]").count(), 0, "the temporary manual dialog is gone");
    });
  });

  it("shows missing-description prompts, a rate-needed state and preserves a priced zero", async () => {
    const { store } = await twoClients();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-14", minutes: 60, kind: "prep",
      type: "billable", description: "", state: "draft", source: "assistant",
    });
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "prep",
      type: "billable", description: "Zero-rate work", state: "confirmed", source: "manual", rate: 0,
    });
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "prep",
      type: "billable", description: "Unpriced work", state: "confirmed", source: "manual", rate: null,
    });
    const snapshot = store.snapshot();
    const page = rendered(snapshot);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const draft = browser.locator("[data-draft-entry='time-1']");
      assert.match(await draft.innerText(), /Add a description/u, "a missing description asks for one");
      const zeroRow = browser.locator("[data-unbilled-entry='time-2']");
      assert.match(await zeroRow.innerText(), /\$0\/h/u, "a priced zero rate is shown as zero");
      assert.equal(await zeroRow.locator("[data-unbilled-amount]").innerText(), "$0", "a priced zero keeps its dollar zero");
      const unpricedRow = browser.locator("[data-unbilled-entry='time-3']");
      assert.equal(await unpricedRow.locator("[data-unbilled-amount]").innerText(), "Rate needed", "an unset rate reads Rate needed");
      assert.equal(await unpricedRow.locator("[data-unbilled-amount]").getAttribute("data-state"), "unpriced");
      assert.equal(await browser.locator("[data-total-hours]").innerText(), "2 h");
      assert.equal(await browser.locator("[data-total-amount]").innerText(), "Rate needed", "an affected total says Rate needed");
      assert.equal(await browser.locator("[data-unbilled-client='client-2'] [data-client-amount]").innerText(), "Rate needed");
    });
  });

  it("shows both empty messages and keeps escaping on every stored value", async () => {
    const { store } = await twoClients();
    const emptyPage = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, emptyPage);
      assert.equal(await browser.locator("[data-draft-count]").innerText(), "0");
      assert.match(await browser.locator("[data-drafts-empty]").innerText(), /No drafts to confirm/u);
      assert.match(await browser.locator("[data-unbilled-empty]").innerText(), /No confirmed unbilled billable entries/u);
      assert.equal(await browser.locator("[data-unbilled-total]").count(), 0, "no total band is drawn for an empty list");
      assert.equal(await browser.locator("[data-week-day]").count(), 7, "seven days including empty ones");
    });
    await store.createClient({ name: `<script>alert("x")</script>` });
    await store.createEngagement({ clientId: "client-3", name: "Hostile", hourlyRate: 50, roundingRule: "quarter_hour" });
    await store.createTimeEntry({
      clientId: "client-3", engagementId: "engagement-3", date: "2026-12-14", minutes: 60, kind: "prep",
      type: "billable", description: `"><img src=x onerror=alert(1)>`, state: "confirmed", source: "manual",
    });
    const hostile = rendered(store.snapshot()).html;
    assert.equal(hostile.includes("<script>alert"), false, "no raw script tag appears");
    assert.equal(hostile.includes("<img src=x"), false, "no raw image tag appears");
    assert.ok(hostile.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"), "the client name is escaped once");
    assert.ok(hostile.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"), "the description is escaped once");
  });

  it("renders the heading actions beside the shell's one h1", async () => {
    const { store } = await unbilledWeek();
    const snapshot = store.snapshot();
    const ledger = renderTimeLedger({ snapshot, now: NOW, prefix: "ledger" });
    assert.equal(ledger.editor, true, "the layout opts into the shared editor script");
    const page = rendered(snapshot);
    await withDetachedPage({ width: 390, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      assert.equal(await browser.getByRole("heading", { level: 1, name: "Time" }).count(), 1, "the shell supplies one h1");
      const actions = browser.locator("[data-ledger-actions]");
      assert.equal(await actions.locator("button").count(), 2, "Settings and Start timer stay heading buttons");
      assert.deepEqual(await actions.locator("button").allInnerTexts(), ["Settings", "Start timer"]);
      const logTime = actions.locator("[data-ledger-log-time]");
      assert.equal(await logTime.getAttribute("href"), "/new/time-entry", "Log time is a link to the dedicated page");
      await browser.locator("[data-start-timer-trigger='ledger']").click();
      assert.equal(await browser.locator("#ledger-start").isVisible(), true, "Start timer opens its dialog");
      await browser.keyboard.press("Escape");
      await browser.locator("[data-time-settings-trigger='ledger']").click();
      assert.equal(await browser.locator("#ledger-settings").isVisible(), true, "Settings opens its dialog");
    });
  });
});
