/**
 * The recorded hourly price of a time entry is the value its own `rate` or
 * `inheritedRate` field holds: repeating that number leaves the billing basis
 * intact, while a different number is a price change. These fixtures start
 * independently through the real store, reprice the engagement and set the
 * workspace bounds, then read the mutation result, the committed document and
 * the reopened snapshot.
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
import { renderReviewDialog, renderReviewEditForm } from "../src/time-entry-form.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { withDetachedPage } from "./browser-styles.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

/** The one editor root of a rendered fragment. */
function editorRootOf(page: Page): PageElement {
  const roots = page.elements.filter((element) => element.attrs.some((entry) => entry.name === "data-time-editor"));
  assert.equal(roots.length, 1, "the fragment carries one editor root");
  return roots[0]!;
}

/** The visible amount preview of one editor root. */
function previewAmountOf(page: Page): string {
  const amount = page.descendants(editorRootOf(page)).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"));
  assert.ok(amount !== undefined, "the editor shows an amount preview");
  return visibleText(amount);
}

/** The submitted rate text one editor root keeps. */
function rateValueOf(page: Page): string {
  const control = page.descendants(editorRootOf(page)).find((element) => attrOf(element, "data-field") === "rate");
  assert.ok(control !== undefined, "the editor shows a rate control");
  return attrOf(control, "value");
}


const roots: string[] = [];
const stores: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-recorded-rate-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

/** One real JSON request to the registered operation endpoint. */
function sendOps(origin: string, operation: string, args: Record<string, unknown>): Promise<Reply> {
  const url = new URL(origin);
  const body = JSON.stringify({ operation, arguments: args });
  const headers: Record<string, string | number> = {
    host: url.host,
    origin,
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  };
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "POST", path: "/api/ops", headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** One raw stored entry read back from the committed document. */
function savedEntry(dir: string, index = 0): Record<string, unknown> {
  return (JSON.parse(readFileSync(storePath(dir), "utf8")) as { timeEntries: Record<string, unknown>[] }).timeEntries[index]!;
}

/** True when the raw stored record carries the named billing field. */
function hasField(entry: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(entry, field);
}

/**
 * The independent fixture of the issue: an unlocked confirmed billable manual
 * entry `time-1` for 60 minutes with quarter-hour rounding and description
 * `Planning`, created while its engagement charges $40, then the engagement is
 * repriced to $125 and the workspace bounds become $50 and $150.
 */
async function recordedFixture(parentRate = 125): Promise<{ readonly store: Store; readonly dir: string }> {
  const dir = tempDir();
  const store = await openStore(dir);
  stores.push(store);
  await store.createClient({ name: "Acme" });
  await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 40, roundingRule: "quarter_hour" });
  const created = await store.createTimeEntry({
    engagementId: "engagement-1",
    date: "2026-12-18",
    minutes: 60,
    kind: "prep",
    type: "billable",
    description: "Planning",
    state: "confirmed",
  });
  assert.equal(created.id, "time-1");
  assert.equal(created.rate, 40, "the entry recorded the engagement's $40 at creation");
  assert.equal(created.rateInherited, true, "an omitted rate records an inherited basis");
  await store.updateEngagement("engagement-1", { hourlyRate: parentRate });
  if (parentRate <= 150) await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
  return { store, dir };
}

describe("repeating and changing a time entry's recorded price", () => {
  it("D1: repeating the inherited $40 with a description edit succeeds and keeps the inherited basis", async () => {
    const { store, dir } = await recordedFixture();
    const view = await store.updateTimeEntry("time-1", { description: "Planning revised", rate: 40 });
    assert.equal(view.description, "Planning revised", "the other supplied edit is applied");
    assert.equal(view.rate, 40, "the projection shows the effective rate");
    assert.equal(view.rateInherited, true, "the repeated number keeps the inherited billing basis");
    assert.equal(view.hours, 1, "one hour of quarter-hour rounded work");
    assert.equal(view.amount, 40, "one hour at $40.00 is $40.00");

    const raw = savedEntry(dir);
    assert.equal(raw["description"], "Planning revised");
    assert.equal(raw["inheritedRate"], 40, "the sole stored pricing field is the inherited basis");
    assert.equal(hasField(raw, "rate"), false, "no explicit rate field is introduced");
    assert.equal("hours" in raw, false, "hours stay derived, never stored");
    assert.equal("amount" in raw, false, "amount stays derived, never stored");

    await store.close();
    const reopened = await openStore(dir);
    stores.push(reopened);
    const snapshotEntry = (reopened.snapshot().timeEntries ?? [])[0]!;
    assert.equal(snapshotEntry.description, "Planning revised");
    assert.equal(snapshotEntry.rate, 40);
    assert.equal(snapshotEntry.rateInherited, true);
    assert.equal(snapshotEntry.hours, 1);
    assert.equal(snapshotEntry.amount, 40);
  });

  it("accepts an inherited $42.50 client fallback, an in-band repetition and an inherited zero", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    stores.push(store);
    await store.createClient({ name: "Acme", hourlyRate: 42.5 });
    await store.createEngagement({ clientId: "client-1", name: "Retainer", roundingRule: "quarter_hour" });
    const created = await store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-18",
      minutes: 60,
      kind: "prep",
      type: "billable",
      description: "Planning",
      state: "confirmed",
    });
    assert.equal(created.rate, 42.5, "the client fallback supplied the recorded basis");
    assert.equal(created.rateInherited, true);
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });

    const repeated = await store.updateTimeEntry("time-1", { rate: 42.5, description: "Planning revised" });
    assert.equal(repeated.rate, 42.5, "the historical $42.50 is its own exception");
    assert.equal(repeated.rateInherited, true, "a matching number keeps its original field");
    assert.equal(repeated.description, "Planning revised");
    assert.equal(repeated.amount, 42.5);
    const raw = savedEntry(dir);
    assert.equal(raw["inheritedRate"], 42.5);
    assert.equal(hasField(raw, "rate"), false);

    // A changed valid number becomes an explicit rate.
    const changed = await store.updateTimeEntry("time-1", { rate: 50 });
    assert.equal(changed.rate, 50);
    assert.equal(changed.rateInherited, undefined, "a changed number is an explicit replacement");
    assert.equal(changed.amount, 50);
    assert.equal(savedEntry(dir)["rate"], 50);
    assert.equal(hasField(savedEntry(dir), "inheritedRate"), false);

    // Once changed, the old $42.50 is no longer the record's own price.
    const before = readFileSync(storePath(dir), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    await assert.rejects(() => store.updateTimeEntry("time-1", { rate: 42.5 }), /Enter an hourly rate from \$50\.00 to \$150\.00/);
    assert.equal(readFileSync(storePath(dir), "utf8"), before, "the refusal writes no byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the refusal leaves the snapshot unchanged");

    // An inherited zero repeats as zero and stays inherited; a changed zero is
    // the independent unpaid-work exception.
    const zeroDir = tempDir();
    const zeroStore = await openStore(zeroDir);
    stores.push(zeroStore);
    await zeroStore.createClient({ name: "Acme" });
    await zeroStore.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 0, roundingRule: "quarter_hour" });
    const zero = await zeroStore.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-18",
      minutes: 60,
      kind: "prep",
      type: "billable",
      description: "Pro bono",
      state: "confirmed",
    });
    assert.equal(zero.rate, 0);
    assert.equal(zero.rateInherited, true);
    await zeroStore.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const zeroRepeated = await zeroStore.updateTimeEntry("time-1", { rate: 0 });
    assert.equal(zeroRepeated.rate, 0, "an inherited zero repeats");
    assert.equal(zeroRepeated.rateInherited, true, "the matching zero keeps its inherited field");
    assert.equal(savedEntry(zeroDir)["inheritedRate"], 0);
    assert.equal(hasField(savedEntry(zeroDir), "rate"), false);
  });

  it("refuses a different out-of-band parent price, another entry's price and a previously refused number", async () => {
    const { store, dir } = await recordedFixture(200);
    // Another entry's price confers no exception: time-2 records an out-of-band
    // $200 by inheriting it from a different engagement.
    await store.createEngagement({ clientId: "client-1", name: "Second", hourlyRate: 200, roundingRule: "quarter_hour" });
    const other = await store.createTimeEntry({
      engagementId: "engagement-2",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      type: "billable",
      description: "Other",
      state: "confirmed",
    });
    assert.equal(other.id, "time-2");
    assert.equal(other.rate, 200, "the other entry recorded its own out-of-band price");
    assert.equal(other.rateInherited, true);
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const before = readFileSync(storePath(dir), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    const refusal = /Enter an hourly rate from \$50\.00 to \$150\.00, or \$0\.00 for unpaid work\./;

    // The engagement now charges $200, out of band, and that is not time-1's price.
    await assert.rejects(() => store.updateTimeEntry("time-1", { rate: 200 }), refusal);
    await assert.rejects(() => store.updateTimeEntry("time-1", { rate: 200 }), refusal);
    // A refused number cannot become a later exception.
    await assert.rejects(() => store.updateTimeEntry("time-1", { rate: 40.01 }), refusal);
    await assert.rejects(() => store.updateTimeEntry("time-1", { rate: 40.01 }), refusal);
    assert.equal(readFileSync(storePath(dir), "utf8"), before, "the refusals write no byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the refusals leave the snapshot unchanged");
    assert.equal(savedEntry(dir)["inheritedRate"], 40, "the recorded basis stays stored");

    // A valid replacement is queued ahead of the old out-of-band rate, and the
    // second edit sees the replacement, not the superseded basis.
    const queued = await Promise.allSettled([
      store.updateTimeEntry("time-1", { rate: 55 }),
      store.updateTimeEntry("time-1", { rate: 40 }),
    ]);
    assert.equal(queued[0]!.status, "fulfilled", "the valid replacement is accepted");
    assert.equal(queued[0]!.value.rate, 55);
    assert.equal(queued[0]!.value.rateInherited, undefined);
    assert.equal(queued[1]!.status, "rejected", "the old out-of-band rate is refused after the replacement");
    assert.equal(savedEntry(dir)["rate"], 55, "the valid replacement is the stored price");
    assert.equal(hasField(savedEntry(dir), "inheritedRate"), false);
  });

  it("accepts the recorded inherited number through POST /api/ops and refuses another out-of-band number", async () => {
    const { store, dir } = await recordedFixture();
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    servers.push(server);
    const origin = server.origin;

    const accepted = await sendOps(origin, "update_time_entry", { timeEntryId: "time-1", rate: 40 });
    assert.equal(accepted.status, 200, "the repeated recorded number succeeds through the JSON endpoint");
    const result = (JSON.parse(accepted.body) as { result: Record<string, unknown> }).result;
    const view = result["timeEntry"] as Record<string, unknown>;
    assert.equal(view["id"], "time-1");
    assert.equal(view["rate"], 40, "the public view carries the effective rate");
    assert.equal(view["amount"], 40, "the public view carries the derived amount");
    assert.equal(view["hours"], 1);
    assert.equal(hasField(view, "inheritedRate"), false, "the inherited basis stays private");
    assert.equal(hasField(view, "rateInherited"), false, "the projection's inheritance marker is not exposed here");
    assert.equal(hasField(result, "scope"), false, "the scope belongs to the timeEntry record");
    const scope = view["scope"] as Record<string, unknown>;
    assert.equal((scope["client"] as Record<string, unknown>)["id"], "client-1", "the named scope is intact");
    assert.equal((scope["engagement"] as Record<string, unknown>)["id"], "engagement-1");
    assert.equal(scope["project"], null, "the entry has no project");
    assert.equal(savedEntry(dir)["inheritedRate"], 40, "the durable record stays inherited");
    assert.equal(hasField(savedEntry(dir), "rate"), false);

    const before = readFileSync(storePath(dir), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    const refused = await sendOps(origin, "update_time_entry", { timeEntryId: "time-1", rate: 40.01 });
    assert.equal(refused.status, 400, "a different out-of-band number is refused");
    assert.deepEqual(JSON.parse(refused.body), {
      error: "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.",
    });
    assert.equal(readFileSync(storePath(dir), "utf8"), before, "the refusal writes no byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the refusal leaves the snapshot unchanged");
  });

  it("previews the recorded $40 repetition and withholds a changed out-of-band price in both saved renderers", async () => {
    const { store } = await recordedFixture();
    const snapshot = store.snapshot();
    const entry = (snapshot.timeEntries ?? [])[0]!;
    assert.equal(entry.rate, 40);
    for (const render of [renderReviewEditForm, renderReviewDialog]) {
      const repeated = new Page(
        render({
          snapshot,
          now: new Date("2026-12-18T10:00:00.000Z"),
          entry,
          prefix: "rep",
          values: { minutes: "60", description: "Agreed price", rate: "40.00" },
        }),
      );
      assert.equal(previewAmountOf(repeated), "$40.00", "the repeated recorded price previews its own rate");
      assert.equal(rateValueOf(repeated), "40.00", "the renderer retains the submitted text");

      const changed = new Page(
        render({
          snapshot,
          now: new Date("2026-12-18T10:00:00.000Z"),
          entry,
          prefix: "chg",
          values: { minutes: "60", description: "Agreed price", rate: "40.01" },
        }),
      );
      assert.equal(previewAmountOf(changed), "\u2014", "a changed out-of-band price withholds the preview amount");
      assert.equal(rateValueOf(changed), "40.01", "the renderer retains the submitted text");
    }
  });

  it("refuses a changed typed price with 400 and 40.01 retained, then accepts the 50.00 correction through the real server", async () => {
    const { store, dir } = await recordedFixture();
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    servers.push(server);
    const origin = server.origin;
    const refusal = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";
    const before = readFileSync(storePath(dir), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());

    const outcome = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.goto(`${origin}/time/time-1`, { waitUntil: "load" });
      const editor = browser.locator('form[data-time-editor][data-mode="review"]').first();
      const rate = editor.locator('[data-field="rate"]');
      await rate.fill("40.00");
      assert.equal(await editor.locator("[data-preview-amount]").innerText(), "$40.00", "the repeated recorded price previews");
      await rate.fill("40.01");
      await editor.locator('[data-field="description"]').fill("Agreed price");
      assert.equal(await editor.locator("[data-preview-amount]").innerText(), "\u2014", "a changed out-of-band price withholds the amount");
      assert.equal(await rate.inputValue(), "40.01", "typed digits stay in the field");

      const refusedResponse = browser.waitForResponse(
        (response) => new URL(response.url()).pathname === "/time/time-1" && response.request().method() === "POST",
      );
      await editor.locator('button[type="submit"]').click();
      const refused = await refusedResponse;
      const refusedStatus = refused.status();
      await browser.waitForLoadState("load");

      const refusedEditor = browser.locator('form[data-time-editor][data-mode="review"]').first();
      const retainedRate = await refusedEditor.locator('[data-field="rate"]').inputValue();
      const retainedDescription = await refusedEditor.locator('[data-field="description"]').inputValue();
      const refusedAmount = await refusedEditor.locator("[data-preview-amount]").innerText();
      const rateError = await refusedEditor.locator('[data-field-error="rate"]').innerText();
      const bytesAfterRefusal = readFileSync(storePath(dir), "utf8");
      const snapshotAfterRefusal = JSON.stringify(store.snapshot());

      // Retry from that correction with an in-band price.
      await refusedEditor.locator('[data-field="rate"]').fill("50.00");
      const retryResponse = browser.waitForResponse(
        (response) => new URL(response.url()).pathname === "/time/time-1" && response.request().method() === "POST",
      );
      await refusedEditor.locator('button[type="submit"]').click();
      const retry = await retryResponse;
      await browser.waitForLoadState("load").catch(() => undefined);
      return {
        refusedStatus,
        retainedRate,
        retainedDescription,
        refusedAmount,
        rateError,
        bytesAfterRefusal,
        snapshotAfterRefusal,
        retryStatus: retry.status(),
        retryBody: await retry.text().catch(() => ""),
        retryLocation: retry.headers()["location"] ?? "",
      };
    });

    assert.equal(outcome.refusedStatus, 400, "a changed out-of-band number is refused with 400");
    assert.equal(outcome.rateError, refusal, "the shared rate message is associated with Rate");
    assert.equal(outcome.retainedRate, "40.01", "the refused rate text survives the refusal");
    assert.equal(outcome.retainedDescription, "Agreed price", "the refused description survives the refusal");
    assert.equal(outcome.refusedAmount, "\u2014", "the refused correction shows a dash for Amount");
    assert.equal(outcome.bytesAfterRefusal, before, "the refusal writes no byte");
    assert.equal(outcome.snapshotAfterRefusal, snapshotBefore, "the refusal leaves the snapshot unchanged");

    assert.equal(outcome.retryStatus, 303, "the corrected price is accepted");
    assert.equal(outcome.retryLocation, "/time", "the correction returns to Time");
    assert.equal(savedEntry(dir)["rate"], 50, "the sole stored pricing field is the explicit rate");
    assert.equal(hasField(savedEntry(dir), "inheritedRate"), false, "the inherited basis is replaced");
    assert.equal(savedEntry(dir)["description"], "Agreed price");
    // The compact editor on /time offers the same historical typed-price exception.
    const compact = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.goto(`${origin}/time`, { waitUntil: "load" });
      const trigger = browser.locator("[data-unbilled-edit='time-1']");
      const target = await trigger.getAttribute("popovertarget");
      await trigger.click();
      const dialog = browser.locator(`#${target}`);
      const dialogRate = dialog.locator('[data-field="rate"]');
      await dialogRate.fill("50.00");
      const matching = await dialog.locator("[data-preview-amount]").innerText();
      await dialogRate.fill("150.01");
      const changed = await dialog.locator("[data-preview-amount]").innerText();
      return { matching, changed };
    });
    assert.equal(compact.matching, "$50.00", "the compact editor prices its recorded explicit $50.00");
    assert.equal(compact.changed, "\u2014", "the compact editor withholds a changed out-of-band price");
    await store.close();
    const reopened = await openStore(dir);
    stores.push(reopened);
    const reopenedEntry = (reopened.snapshot().timeEntries ?? [])[0]!;
    assert.equal(reopenedEntry.rate, 50);
    assert.equal(reopenedEntry.amount, 50);
    assert.equal(reopenedEntry.description, "Agreed price");
    assert.equal(reopenedEntry.rateInherited, undefined);
  });

  it("accepts a rate-only repetition of the recorded inherited number", async () => {
    const { store, dir } = await recordedFixture();
    const view = await store.updateTimeEntry("time-1", { rate: 40 });
    assert.equal(view.rate, 40);
    assert.equal(view.rateInherited, true, "a rate-only repetition is a successful edit");
    assert.equal(view.amount, 40);
    const raw = savedEntry(dir);
    assert.equal(raw["inheritedRate"], 40);
    assert.equal(hasField(raw, "rate"), false);
    assert.equal(raw["description"], "Planning");
  });
});
