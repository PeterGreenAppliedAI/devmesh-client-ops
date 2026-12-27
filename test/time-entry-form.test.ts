/**
 * The reusable time-entry editor fragments and their fixed browser script.
 *
 * Each Done item has one focused test: the calculated previews (D1), the
 * over-12-hour timer draft correction (D2), the compact assistant review (D3),
 * placement inference and rate-override preservation, the raw-HTML injection
 * checks, the guarded POST payloads, dialog id isolation, the locked action and
 * the script selection. The browser cases render the real shared shell through
 * `renderPage`, serve `renderPage`'s own headers and the shared stylesheet in
 * headless Chromium with the fixed editor script, and read by accessible names
 * and visible text.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, describe, it } from "node:test";
import { renderPage, trustedScriptHash } from "../src/html.ts";
import { layoutContextFor, type LayoutContext } from "../src/layout.ts";
import { layoutScripts } from "../src/html.ts";
import { timerContextFor } from "../src/timer-bar.ts";
import { TIME_EDITOR_SCRIPT } from "../src/time-editor-script.ts";
import {
  OVER_12_HOURS_WARNING,
  renderLockedEntry,
  renderManualEditor,
  renderReviewDialog,
  renderReviewEditForm,
  renderTimerDraftEditor,
  type EditorInput,
} from "../src/time-entry-form.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";
import { readForm } from "./form-page.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

const NOW = new Date("2026-12-18T10:00:00.000Z");

/** The one manual editor scope of a rendered fragment. */
function editorScopeOf(page: Page): PageElement {
  const matches = page.elements.filter(
    (element) => element.attrs.some((entry) => entry.name === "data-time-editor") && attrOf(element, "data-mode") === "manual",
  );
  assert.equal(matches.length, 1, "the fragment carries one manual editor");
  return matches[0]!;
}

/** The visible label text of one placement field. */
function placementName(page: Page, scope: PageElement, label: string): string {
  const wrapper = page.descendants(scope).find((element) => attrOf(element, "name") !== "" && element.attrs.some((entry) => entry.name === "name"));
  void wrapper;
  const names = page.descendants(scope).filter((element) => element.tag === "label").map((element) => visibleText(element));
  const matched = names.find((name) => name === label || name.startsWith(label));
  return matched ?? "";
}

/** The option list of one placement select, in offered order. */
function optionValues(page: Page, scope: PageElement, key: string): readonly string[] {
  const select = page.descendants(scope).find((element) => attrOf(element, "data-placement-select") === key);
  assert.ok(select !== undefined, `the editor shows the ${key} selector`);
  return page.descendants(select).map((option) => attrOf(option, "value"));
}

/** The selected value of one placement select. */
function choiceOf(page: Page, scope: PageElement, key: string): { readonly value: string; readonly label: string } {
  const select = page.descendants(scope).find((element) => attrOf(element, "data-placement-select") === key);
  assert.ok(select !== undefined, `the editor shows the ${key} selector`);
  const chosen = page.descendants(select).find((option) => option.attrs.some((entry) => entry.name === "selected"));
  return { value: attrOf(chosen, "value"), label: visibleText(chosen) };
}

/** The one inline error text shown for a named control, or the empty string. */
function namedError(page: Page, scope: PageElement, name: string): string {
  const messages = page
    .descendants(scope)
    .filter((element) => attrOf(element, "data-field-error") === name)
    .map((element) => visibleText(element));
  return messages.join(" ");
}
/** The visible current source title of one saved manual editor root. */
function sourceTitle(page: Page, scope: PageElement): string {
  const title = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-title"));
  return title === undefined ? "" : visibleText(title).trim();
}

/** The visible current source owner of one saved manual editor root. */
function sourceOwner(page: Page, scope: PageElement): string {
  const owner = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-owner"));
  return owner === undefined ? "" : visibleText(owner).trim();
}
const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-entry-form-"));
  roots.push(dir);
  return dir;
}

async function seeded(): Promise<Snapshot> {
  const store = await openStore(tempDir(), { now: () => new Date("2026-12-18T08:00:00.000Z") });
  stores.push(store);
  await store.createClient({ name: "Northwind Advisory" });
  await store.createClient({ name: "Harbor Lane Studio" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Spring Planning Review",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createEngagement({ clientId: "client-2", name: "Brand Audit" });
  await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
  await store.createProject({ engagementId: "engagement-2", name: "Pricing Study" });
  return store.snapshot();
}

/** One saved entry view, built from the public create path and the snapshot. */
async function draftAssistant(snapshot: Snapshot, store: Store) {
  const created = await store.createTimeEntry({
    clientId: "client-1",
    engagementId: "engagement-1",
    date: "2026-12-17",
    minutes: 50,
    kind: "prep",
    type: "billable",
    description: "Prepare agenda",
    source: "assistant",
  });
  void snapshot;
  const view = store.snapshot().timeEntries?.find((entry) => entry.id === created.id);
  assert.ok(view !== undefined, "the saved draft projects to a view");
  return view!;
}

function layout(snapshot: Snapshot): LayoutContext {
  return { ...layoutContextFor("/time", snapshot), editor: true };
}

async function openEditor(page: BrowserPage, rendered: ReturnType<typeof renderPage>, origin = "http://time-form.test"): Promise<void> {
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/") {
      await route.fulfill({ status: 200, headers: { ...rendered.headers }, body: rendered.html });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/css; charset=utf-8" },
        body: UI_STYLE,
      });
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

describe("time-entry editor fragments", () => {
  it("D1: a $100 quarter-hour engagement with 50 minutes previews 50 min, 0.75 h and $75.00, and a rate override leaves the engagement's rate at 100", async () => {
    const snapshot = await seeded();
    const input: EditorInput = {
      snapshot,
      now: NOW,
      prefix: "manual",
      values: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        date: "2026-12-18",
        minutes: "50",
        kind: "prep",
        type: "billable",
        description: "Prepare the workshop agenda",
      },
    };
    const rendered = renderPage("Log time", renderManualEditor(input), layout(snapshot));
    const served = new Page(rendered.html);
    const scope = editorScopeOf(served);
    const previewOf = (hook: string): string => {
      const node = served.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === hook));
      return visibleText(node);
    };
    assert.equal(previewOf("data-preview-minutes"), "50 min", "the server previews the actual minutes");
    assert.equal(previewOf("data-preview-hours"), "0.75 h", "the server previews the rounded hours");
    assert.equal(previewOf("data-preview-amount"), "$75.00", "the server previews the inherited amount");
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, rendered);
      await page.locator('[data-rate-input]').fill("80");
      await page.locator('[data-rate-input]').dispatchEvent("input");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$60.00", "the preview follows the overridden rate");
      assert.equal(snapshot.engagements.find((e) => e.id === "engagement-1")?.hourlyRate, 100, "the engagement's rate is untouched");
    });
  });

  it("D2: a 07:00–19:15 timer draft shows the over-12-hour warning and editable end, and moving the end to 18:30 previews 690 minutes", async () => {
    const snapshot = await seeded();
    const entry = {
      id: "time-1",
      date: "2026-12-16",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 735,
      kind: "build" as const,
      type: "billable" as const,
      rate: 100,
      roundingRule: "quarter_hour" as const,
      description: "Build the homepage layout",
      invoiceNumber: "",
      state: "draft" as const,
      source: "timer" as const,
      startedAt: "2026-12-16T07:00:00.000Z",
      endedAt: "2026-12-16T19:15:00.000Z",
      hours: 12.25,
      amount: 1225,
    };
    const rendered = renderPage(
      "Review time entry",
      renderTimerDraftEditor({ snapshot, now: new Date("2026-12-17T10:00:00.000Z"), entry, prefix: "timer" }),
      layout(snapshot),
    );
    assert.ok(rendered.html.includes(OVER_12_HOURS_WARNING), "the exact over-12 warning is rendered");
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, rendered);
      assert.equal(await page.getByText(OVER_12_HOURS_WARNING).isVisible(), true, "the warning is visible for a 735-minute session");
      assert.equal(await page.locator("[data-start-time]").inputValue(), "07:00", "the saved start is read-only");
      assert.equal(await page.locator("[data-end-time]").inputValue(), "19:15", "the saved end is editable");
      await page.locator("[data-end-date]").fill("2026-12-16");
      await page.locator("[data-end-time]").fill("18:30");
      await page.locator("[data-end-time]").dispatchEvent("input");
      assert.equal(await page.locator('[data-field="minutes"]').inputValue(), "690", "the uninterrupted duration previews 690 minutes");
      assert.equal(await page.locator("[data-end-time]").isDisabled(), false, "the end stays editable");
    });
  });

  it("keeps an explicit over12Hours decision at 720 minutes and falls back to the minute rule", async () => {
    const snapshot = await seeded();
    const entry = {
      id: "time-1",
      date: "2026-12-18",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 720,
      kind: "build" as const,
      type: "billable" as const,
      rate: 100,
      roundingRule: "quarter_hour" as const,
      description: "Long session",
      invoiceNumber: "",
      state: "draft" as const,
      source: "timer" as const,
      startedAt: "2026-12-18T09:00:00.000Z",
      endedAt: "2026-12-18T21:00:30.000Z",
      hours: 12,
      amount: 1200,
    };
    const hiddenOf = (over12Hours: boolean | undefined) => {
      const input: EditorInput = {
        snapshot,
        now: new Date("2026-12-18T21:30:00.000Z"),
        entry,
        prefix: "timer",
        ...(over12Hours === undefined ? {} : { over12Hours }),
      };
      const fragment = renderTimerDraftEditor(input);
      const parsed = new Page(fragment);
      const warning = parsed.withAttr("data-timer-warning")[0];
      assert.ok(warning !== undefined, "the timer fragment renders the warning element");
      return attrOf(warning, "hidden") !== "" || warning.attrs.some((a) => a.name === "hidden");
    };
    assert.equal(hiddenOf(false), true, "an explicit false decision hides the warning at 720 minutes");
    assert.equal(hiddenOf(true), false, "an explicit true decision shows the warning at 720 minutes");
    assert.equal(hiddenOf(undefined), true, "an omitted decision keeps the whole-minute rule");
    const shown = renderTimerDraftEditor({ snapshot, now: new Date("2026-12-18T21:30:00.000Z"), entry, prefix: "timer", over12Hours: true });
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.setContent(`<!doctype html><html lang="en"><body>${shown}</body></html>`);
      assert.equal(await page.locator("[data-timer-warning]").isVisible(), true, "the fragment shows the warning without the editor script");
      assert.equal(await page.locator("[data-timer-warning-text]").innerText(), OVER_12_HOURS_WARNING);
    });
  });

  it("keeps the server's saved warning decision through initialization, end changes and Minutes restoration in each editor", async () => {
    const snapshot = await seeded();
    const entry = {
      id: "time-1",
      date: "2026-12-18",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 720,
      kind: "build" as const,
      type: "billable" as const,
      rate: 100,
      roundingRule: "quarter_hour" as const,
      description: "Long session",
      invoiceNumber: "",
      state: "draft" as const,
      source: "timer" as const,
      startedAt: "2026-12-18T09:00:00.000Z",
      endedAt: "2026-12-18T21:00:30.000Z",
      hours: 12,
      amount: 1200,
    };
    const now = new Date("2026-12-18T21:30:00.000Z");
    const body =
      renderTimerDraftEditor({ snapshot, now, entry, prefix: "over", over12Hours: true }) +
      renderTimerDraftEditor({ snapshot, now, entry, prefix: "exact", over12Hours: false });
    const rendered = renderPage("Review time entry", body, layout(snapshot));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, rendered);
      const over = page.locator('form[data-mode="timer"][data-instance="over"]');
      const exact = page.locator('form[data-mode="timer"][data-instance="exact"]');
      assert.equal(await over.locator("[data-timer-warning]").isVisible(), true, "the saved true decision shows the warning after initialization");
      assert.equal(await exact.locator("[data-timer-warning]").isVisible(), false, "the saved false decision hides the warning in its own editor");
      assert.equal(await over.locator('[data-field="minutes"]').inputValue(), "720");
      assert.equal(await over.locator('[data-field="minutes"]').isDisabled(), false, "pending Minutes stays editable");
      await over.locator("[data-end-time]").fill("20:59");
      await over.locator("[data-end-time]").dispatchEvent("input");
      assert.equal(await over.locator('[data-field="minutes"]').inputValue(), "719", "changing the end previews the shorter session");
      assert.equal(await over.locator("[data-timer-warning]").isVisible(), false, "719 minutes is under the threshold");
      assert.equal(await exact.locator("[data-timer-warning]").isVisible(), false, "the other editor keeps its own decision");
      await over.locator("[data-end-time]").evaluate((node) => {
        const input = node as HTMLInputElement;
        input.value = "21:00";
        input.dispatchEvent(new Event("input"));
      });
      assert.equal(await over.locator('[data-field="minutes"]').inputValue(), "720", "restoring the saved end restores the original Minutes");
      assert.equal(await over.locator("[data-timer-warning]").isVisible(), true, "restoring the saved end restores the server's warning decision");
      await over.locator('[data-field="minutes"]').fill("800");
      await over.locator('[data-field="minutes"]').dispatchEvent("input");
      assert.equal(await over.locator("[data-timer-warning]").isVisible(), true, "a pending Minutes value over 720 shows the warning");
      await over.locator('[data-field="minutes"]').fill("720");
      await over.locator('[data-field="minutes"]').dispatchEvent("input");
      assert.equal(await over.locator("[data-timer-warning]").isVisible(), true, "restoring the original Minutes restores the saved true decision");
      await exact.locator('[data-field="minutes"]').fill("800");
      await exact.locator('[data-field="minutes"]').dispatchEvent("input");
      assert.equal(await exact.locator("[data-timer-warning]").isVisible(), true, "a genuine pending Minutes edit shows the warning in the second editor");
      await exact.locator('[data-field="minutes"]').fill("720");
      await exact.locator('[data-field="minutes"]').dispatchEvent("input");
      assert.equal(await exact.locator("[data-timer-warning]").isVisible(), false, "restoring the original Minutes restores the saved false decision");
    });
  });

  it("D3: the compact review for assistant draft 'Prepare agenda' shows its scope, editable fields, rate and rounded hours with Save draft and Confirm entry", async () => {
    const snapshot = await seeded();
    const store = stores[0]!;
    const entry = await draftAssistant(snapshot, store);
    const rendered = renderPage(
      "Time",
      renderReviewDialog({ snapshot, now: NOW, entry, prefix: "prep" }),
      layout(snapshot),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, rendered);
      const dialog = page.locator("#te-review-prep");
      await dialog.evaluate((element) => (element as HTMLElement & { showPopover?: () => void }).showPopover?.());
      const visibleText = await dialog.innerText();
      assert.ok(visibleText.includes("Northwind Advisory"), "the client is shown");
      assert.ok(visibleText.includes("Assistant"), "the source is shown");
      assert.equal(await dialog.locator('[data-field="description"]').inputValue(), "Prepare agenda", "the description is shown");
      assert.equal(await dialog.locator('[data-field="minutes"]').inputValue(), "50", "minutes are editable");
      assert.equal(await dialog.locator('[data-field="date"]').inputValue(), "2026-12-17", "the date is editable");
      assert.equal(await dialog.locator('[data-field="kind"]').inputValue(), "prep", "the kind is editable");
      assert.equal(await dialog.locator('[data-field="type"]').inputValue(), "billable", "the type is editable");
      assert.equal(await dialog.locator("[data-rate-input]").inputValue(), "100", "the rate is editable");
      assert.match(await dialog.locator("[data-preview-hours]").innerText(), /0\.75 h/u, "rounded hours are shown");
      assert.equal(await dialog.getByRole("button", { name: "Save draft" }).isVisible(), true);
      assert.equal(await dialog.getByRole("button", { name: "Confirm entry" }).isVisible(), true);
    });
  });

  it("requires an explicit engagement choice, keeps Project optional and offers archived choices nowhere", async () => {
    const snapshot = await seeded();
    const fresh = renderManualEditor({ snapshot, now: NOW, prefix: "solo", values: { clientId: "client-1", minutes: "60" } });
    const freshPage = new Page(fresh);
    const freshScope = editorScopeOf(freshPage);
    assert.equal(placementName(freshPage, freshScope, "Engagement"), "Engagement (required)");
    assert.equal(placementName(freshPage, freshScope, "Project"), "Project (optional)");
    assert.equal(choiceOf(freshPage, freshScope, "engagement").value, "", "the sole visible engagement is never inferred");
    assert.equal(choiceOf(freshPage, freshScope, "project").value, "");
    assert.deepEqual(
      optionValues(freshPage, freshScope, "engagement"),
      ["", "engagement-1", "engagement-2"],
      "one, several and archived engagements are offered as visible choices alone",
    );
    assert.equal(
      freshPage.descendants(freshScope).find((element) => attrOf(element, "name") === "engagementId")!.attrs.some((entry) => entry.name === "required"),
      true,
      "Engagement is marked required",
    );
    assert.equal(
      freshPage.descendants(freshScope).find((element) => attrOf(element, "name") === "projectId")!.attrs.some((entry) => entry.name === "required"),
      false,
      "Project stays optional",
    );
    const withChoice = renderManualEditor({ snapshot, now: NOW, prefix: "chosen", values: { clientId: "client-1", engagementId: "engagement-1", minutes: "60" } });
    const chosenPage = new Page(withChoice);
    const chosenScope = editorScopeOf(chosenPage);
    assert.equal(choiceOf(chosenPage, chosenScope, "engagement").value, "engagement-1", "an explicit visible engagement stays selected");
    assert.equal(choiceOf(chosenPage, chosenScope, "project").value, "", "no project is invented");

    await stores[0]!.setArchived("engagement", "engagement-1", true);
    const archived = stores[0]!.snapshot();
    const afterArchive = renderManualEditor({
      snapshot: archived,
      now: NOW,
      prefix: "arc",
      values: { clientId: "client-1", engagementId: "engagement-1", minutes: "60" },
    });
    const archivedPage = new Page(afterArchive);
    const archivedScope = editorScopeOf(archivedPage);
    assert.equal(choiceOf(archivedPage, archivedScope, "engagement").value, "", "an archived engagement is displayed as the empty choice");
    assert.equal(optionValues(archivedPage, archivedScope, "engagement").includes("engagement-1"), false, "an archived engagement is not offered");
    assert.equal(
      namedError(archivedPage, archivedScope, "engagementId"),
      "Spring Planning Review is unavailable. Choose another engagement.",
      "the archived engagement is explained on Engagement",
    );
    await stores[0]!.setArchived("engagement", "engagement-1", false);
    await stores[0]!.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 120, roundingRule: "half_hour" });
    const several = stores[0]!.snapshot();
    const needsChoice = renderManualEditor({ snapshot: several, now: NOW, prefix: "many", values: { clientId: "client-1", minutes: "60" } });
    const manyPage = new Page(needsChoice);
    const manyScope = editorScopeOf(manyPage);
    assert.deepEqual(optionValues(manyPage, manyScope, "engagement"), ["", "engagement-1", "engagement-2", "engagement-3"], "several visible engagements are all offered");
    assert.equal(choiceOf(manyPage, manyScope, "engagement").value, "", "several visible engagements require an explicit choice");
    assert.equal(attrOf(manyScope, "data-rule"), "quarter_hour", "no engagement means no inherited rounding rule");
    assert.equal(attrOf(manyScope, "data-default-rate"), "", "no engagement means no inherited rate");
    const neither = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, renderPage("Log time", needsChoice, layout(several)));
      return (await page.locator("[data-rate-source]").innerText()).replace(/\s+/g, " ").trim();
    });
    assert.equal(neither, "Choose an engagement to see its rate.", "an unselected engagement prices nothing and prompts for one");
  });

  it("renders the selected engagement's link beside the rounding rule and the prerequisite spans with their setup target", async () => {
    const snapshotNorthwind = renderManualEditor({
      snapshot: { clients: [{ id: "client-1", name: "Northwind Advisory" }], engagements: [], projects: [] } as unknown as Snapshot,
      now: NOW,
      prefix: "empty",
      values: { clientId: "client-1", minutes: "60" },
    });
    const emptyPage = new Page(snapshotNorthwind);
    const emptyScope = editorScopeOf(emptyPage);
    const emptyInset = emptyPage.descendants(emptyScope).find((element) => element.attrs.some((entry) => entry.name === "data-placement-prerequisite"));
    assert.ok(emptyInset !== undefined, "the manual form carries its prerequisite container");
    const emptySpan = emptyPage.descendants(emptyInset).find((element) => attrOf(element, "data-prereq-for") === "client-1");
    assert.ok(emptySpan !== undefined, "the client's own prerequisite span is rendered");
    assert.match(visibleText(emptySpan), /Add an engagement for Northwind Advisory before logging this time\./u, "the prerequisite explains the missing engagement");
    const setup = emptyPage.descendants(emptySpan).find((element) => element.tag === "a");
    assert.ok(setup !== undefined, "the prerequisite offers the setup destination");
    assert.equal(setup.href, "/clients/client-1/engagements/new", "the setup link opens the client's new engagement form");
    assert.equal(visibleText(setup), "Add engagement", "the setup link is labelled Add engagement");

    const linksOf = (html: string): readonly { readonly name: string; readonly href: string }[] => {
      const page = new Page(html);
      const scope = editorScopeOf(page);
      const row = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-preview-rule-row"));
      assert.ok(row !== undefined, "the amount card carries its rounding-rule row");
      return page
        .descendants(row)
        .filter((element) => element.tag === "a")
        .map((anchor) => ({ name: visibleText(anchor), href: anchor.href ?? "" }));
    };
    const snapshot = await seeded();
    const fresh = renderManualEditor({ snapshot, now: NOW, prefix: "row", values: { clientId: "client-1", engagementId: "engagement-1", minutes: "60" } });
    const rowLinks = linksOf(fresh);
    assert.ok(
      rowLinks.some((anchor) => anchor.name === "Spring Planning Review" && anchor.href === "/engagements/engagement-1"),
      "the selected compatible engagement is linked beside the rule",
    );
    const armed = renderManualEditor({ snapshot, now: NOW, prefix: "armed", values: { clientId: "client-1", minutes: "60" } });
    assert.ok(armed.includes('data-preview-rule-row'), "the rule row is marked once in the resolved and unresolved renderings");
    assert.ok(armed.includes('data-engagement-link="engagement-1"') && armed.includes('data-engagement-link="engagement-2"'), "each visible engagement keeps its own link hook");
    const served = renderPage("Log time", armed, layout(snapshot));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, served);
      const visibleLinks = () =>
        page
          .locator('[data-preview-rule-row] a')
          .evaluateAll((nodes) =>
            nodes
              .filter((node) => (node as HTMLElement).getClientRects().length > 0)
              .map((node) => (node as HTMLElement).innerText),
          );
      assert.deepEqual(await visibleLinks(), [], "no engagement is linked while the placement is unresolved");
      await page.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.deepEqual(await visibleLinks(), ["Spring Planning Review"], "only the compatible selected engagement is linked");
      assert.equal(await page.locator('[data-engagement-sep]').isVisible(), true, "the separator joins the rule and the engagement link once a pair is selected");
    });
  });

  it("keeps every submitted and stored value escaped in the raw HTML", () => {
    const snapshot = {
      clients: [{ id: "client-1", name: `<script>alert("x")</script>` }],
      engagements: [],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
    } as unknown as Snapshot;
    const html = renderManualEditor({
      snapshot,
      now: NOW,
      prefix: "inj",
      values: { clientId: "client-1", description: `"><img src=x onerror=alert(1)>`, minutes: "30" },
    });
    assert.equal(html.includes(`<script>alert`), false, "no raw script tag appears");
    assert.equal(html.includes(`<img src=x`), false, "no raw image tag appears");
    assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"), "the client name is escaped as text");
  });

  it("groups a refused manual editor's field errors under their control's data-field-errors hook", () => {
    const snapshot = {
      clients: [{ id: "client-1", name: "North" }],
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "Build", status: "active" }],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
    } as unknown as Snapshot;
    const rendered = renderPage(
      "Log time",
      renderManualEditor({
        snapshot,
        now: NOW,
        prefix: "grp",
        values: { clientId: "client-1", engagementId: "", minutes: "0" },
        errors: [
          { field: "engagementId", message: "Choose an engagement for this client." },
          { field: "minutes", message: "minutes must be a whole number of at least 1." },
        ],
        summary: "Choose an engagement for this client.",
      }),
      layout(snapshot),
    );
    const page = new Page(rendered.html);
    const scope = editorScopeOf(page);
    const groups = page.descendants(scope).filter((element) => element.attrs.some((entry) => entry.name === "data-field-errors"));
    const byField = new Map(groups.map((group) => [attrOf(group, "data-field-errors"), group]));
    assert.equal(byField.has("engagementId"), true, "the engagement refusal is grouped");
    assert.equal(byField.has("minutes"), true, "the minutes refusal is grouped");
    const engagementGroup = byField.get("engagementId")!;
    const message = page.descendants(engagementGroup).find((element) => attrOf(element, "data-field-error") === "engagementId");
    assert.ok(message !== undefined, "the grouped paragraph keeps its field-error hook");
    assert.equal(visibleText(message), "Choose an engagement for this client.");
    const engagement = page.descendants(scope).find((element) => attrOf(element, "name") === "engagementId");
    assert.ok(engagement !== undefined, "the editor shows the engagement control");
    assert.equal(attrOf(engagement, "aria-invalid"), "true");
    assert.equal(attrOf(engagement, "aria-describedby"), attrOf(message, "id"), "the control's description names its own message");
    const form = readForm(rendered.html);
    assert.deepEqual(form.inlineErrors("engagementId"), ["Choose an engagement for this client."]);
    assert.deepEqual(form.inlineErrors("minutes"), ["minutes must be a whole number of at least 1."]);
    assert.deepEqual(form.inlineErrors("description"), [], "an error-free control shows no inline correction");
  });

  it("keeps ordinary guidance outside the error grouping of an error-free control", () => {
    const snapshot = {
      clients: [{ id: "client-1", name: "North" }],
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "Build", status: "active" }],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
    } as unknown as Snapshot;
    const rendered = renderPage(
      "Log time",
      renderManualEditor({
        snapshot,
        now: NOW,
        prefix: "plain",
        values: { clientId: "client-1", engagementId: "engagement-1", minutes: "60" },
      }),
      layout(snapshot),
    );
    const form = readForm(rendered.html);
    assert.deepEqual(form.inlineErrors("minutes"), [], "a valid minutes control shows no inline reason");
    assert.deepEqual(form.inlineErrors("description"), [], "a valid description shows no inline reason");
    const page = new Page(rendered.html);
    const groups = page.withAttr("data-field-errors").map((element) => attrOf(element, "data-field-errors"));
    assert.equal(groups.includes("minutes"), false, "no refused minutes control is grouped");
  });

  it("keeps dialog ids and popover targets distinct across several dialogs", async () => {
    const snapshot = await seeded();
    const store = stores[0]!;
    const one = await draftAssistant(snapshot, store);
    const html =
      renderReviewDialog({ snapshot, now: NOW, entry: one, prefix: "prep" }) +
      renderReviewDialog({ snapshot, now: NOW, entry: one, prefix: "build" }) +
      renderLockedEntry({ snapshot, now: NOW, entry: { ...one, invoiceNumber: "DEMO-12" }, prefix: "locked" });
    assert.ok(html.includes('id="te-review-prep"'));
    assert.ok(html.includes('id="te-review-build"'));
    assert.ok(html.includes('popovertarget="te-review-prep"'));
    assert.ok(html.includes('aria-labelledby="prep-review-title"'));
    assert.equal(html.includes('id="prep-minutes"') && html.includes('id="build-minutes"'), true, "control ids are per instance");
  });

  it("offers only the single-entry clear-invoice POST for a locked entry with its escaped invoice number", async () => {
    const snapshot = await seeded();
    const store = stores[0]!;
    const one = await draftAssistant(snapshot, store);
    const html = renderLockedEntry({
      snapshot,
      now: NOW,
      entry: { ...one, invoiceNumber: `DEMO-"12"` },
      prefix: "locked",
    });
    assert.ok(html.includes(`action="/time/${encodeURIComponent(one.id)}/clear-invoice"`));
    assert.ok(html.includes("DEMO-&quot;12&quot;"), "the invoice number is escaped");
    assert.equal(html.includes("Save changes"), false, "no editable action is offered");
  });

  it("posts a manual entry to /new/time-entry as draft or confirm and an edit to /time/{id} with state", async () => {
    const snapshot = await seeded();
    const store = stores[0]!;
    const manual = renderManualEditor({ snapshot, now: NOW, prefix: "m", values: { clientId: "client-1", engagementId: "engagement-1", minutes: "50" } });
    const manualPage = new Page(manual);
    const manualScope = editorScopeOf(manualPage);
    assert.equal(manualScope.tag, "form", "the manual editor is one form");
    assert.equal(attrOf(manualScope, "method"), "post", "the manual editor posts");
    assert.equal(attrOf(manualScope, "action"), "/new/time-entry", "the manual editor posts to the new-entry destination");
    const submitters = manualPage
      .descendants(manualScope)
      .filter((element) => attrOf(element, "name") === "action" && element.tag === "button")
      .map((element) => ({ value: attrOf(element, "value"), label: visibleText(element), type: attrOf(element, "type") }));
    assert.deepEqual(
      submitters.map((button) => button.value),
      ["confirm", "draft"],
      "both manual submit actions are offered, confirm first",
    );
    assert.deepEqual(submitters.map((button) => button.label), ["Confirm entry", "Save draft"], "each submitter names its action");
    assert.deepEqual(submitters.map((button) => button.type), ["submit", "submit"], "both are submitting buttons");
    const one = await draftAssistant(snapshot, store);
    const edit = renderReviewEditForm({ snapshot, now: NOW, entry: one, prefix: "e" });
    assert.match(edit, new RegExp(`action="/time/${encodeURIComponent(one.id)}"`, "u"));
    assert.match(edit, /name="state"/u);
    assert.match(edit, /Save changes/u);
    assert.equal(edit.includes(">Cancel<"), true, "a non-submitting Cancel control is offered");
  });


  it("keeps a typed override across unrelated changes, shows inheritance guidance and resumes inheritance when cleared", async () => {
    const snapshot = await seeded();
    const rendered = renderPage(
      "Log time",
      renderManualEditor({ snapshot, now: NOW, prefix: "ovr", values: { clientId: "client-1", engagementId: "engagement-1", minutes: "60" } }),
      layout(snapshot),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, rendered);
      assert.equal(await page.locator("[data-rate-input]").inputValue(), "", "the manual rate box starts empty");
      assert.equal(await page.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the empty box names the inherited price and its kind");
      assert.equal(await page.locator("[data-rate-live-owner]").innerText(), "Spring Planning Review", "the source names the price owner");
      await page.locator("[data-rate-input]").fill("80");
      await page.locator("[data-rate-input]").dispatchEvent("input");
      await page.locator('[data-field="minutes"]').fill("90");
      await page.locator('[data-field="minutes"]').dispatchEvent("input");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$120.00", "the override survives an unrelated minutes change");
      assert.equal(await page.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the fallback price stays shown while an override is typed");
      assert.equal(await page.locator("[data-rate-live-owner]").innerText(), "Spring Planning Review", "the owner stays shown while an override is typed");
      const reset = page.getByRole("button", { name: /Reset/u });
      assert.equal(await reset.count(), 1, "the restore control is offered beside an active override");
      assert.match(await reset.getAttribute("aria-label") ?? "", /\$100\.00/u, "the restart names the amount it restores");
      assert.equal(await reset.isVisible(), true, "the restore control is visible while an override is active");
      await page.locator('[data-field="description"]').fill("Workshop agenda");
      await reset.click();
      assert.equal(await page.locator("[data-rate-input]").inputValue(), "", "Reset clears only the override");
      assert.equal(await page.locator("[data-field=\"description\"]").inputValue(), "Workshop agenda", "Reset leaves the work details intact");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$150.00", "Reset recalculates from the current selection");
      assert.equal(await page.getByRole("button", { name: /Reset/u }).isVisible(), false, "the restore control disappears with an empty field");
      await page.locator("[data-rate-input]").fill("80");
      await page.locator("[data-rate-input]").dispatchEvent("input");
      await page.locator("[data-rate-input]").fill("");
      await page.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$150.00", "clearing the box by hand resumes inheritance for the 90 minutes");
    });
  });

  it("moves the inheritance source with the engagement while keeping a typed override", async () => {
    const snapshot = await seeded();
    const annual = await stores[0]!.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 200, roundingRule: "half_hour" });
    const several = stores[0]!.snapshot();
    const rendered = renderPage(
      "Log time",
      renderManualEditor({ snapshot: several, now: NOW, prefix: "swap", values: { clientId: "client-1", engagementId: annual.id, minutes: "30" } }),
      layout(several),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, rendered);
      assert.equal(await page.locator("[data-rate-input]").inputValue(), "", "the rate box stays empty");
      assert.equal(await page.locator("[data-rate-live-title]").innerText(), "Engagement rate · $200.00 per hour");
      assert.match(await page.locator("[data-rate-live-owner]").innerText(), /^Annual Advisory Retainer/u, "the owner label names the engagement, numbering a collision");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$100.00", "half an hour at the inherited price");
      await page.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.equal(await page.locator("[data-rate-input]").inputValue(), "", "an empty box stays empty across a placement change");
      assert.equal(await page.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the source follows the newly compatible engagement");
      assert.equal(await page.locator("[data-rate-live-owner]").innerText(), "Spring Planning Review", "the owner follows the newly compatible engagement");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$50.00", "the preview follows the new inherited price");
      await page.locator("[data-rate-input]").fill("80");
      await page.locator("[data-rate-input]").dispatchEvent("input");
      await page.locator('[data-placement-select="engagement"]').selectOption(annual.id);
      assert.equal(await page.locator("[data-rate-input]").inputValue(), "80", "a typed override stays in the box across the placement change");
      assert.equal(await page.locator("[data-rate-live-title]").innerText(), "Engagement rate · $200.00 per hour", "the fallback names the new engagement's reference price");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$40.00", "the override still prices the entry");
    });
  });

  it("distinguishes a blank manual rate (inherited) from a zero rate (a monetary zero)", async () => {
    const snapshot = await seeded();
    const blank = renderManualEditor({
      snapshot,
      now: NOW,
      prefix: "zero",
      values: { clientId: "client-1", engagementId: "engagement-1", minutes: "60", rate: "" },
    });
    const blankPage = new Page(blank);
    const blankScope = editorScopeOf(blankPage);
    const blankRate = blankPage.descendants(blankScope).find((element) => attrOf(element, "name") === "rate");
    assert.equal(attrOf(blankRate, "value"), "", "the manual rate box starts empty");
    const inheritedSource = blankPage.descendants(blankScope).find((element) => attrOf(element, "data-rate-ref") === "engagement-1");
    assert.ok(inheritedSource !== undefined, "the source inset names the engagement's own reference");
    const inheritedText = visibleText(inheritedSource);
    assert.ok(inheritedText.includes("Engagement rate · $100.00 per hour"), "a blank manual rate names the engagement price it inherits");
    assert.ok(inheritedText.includes("Spring Planning Review"), "the inherited source names the price owner");
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, renderPage("Log time", blank, layout(snapshot)));
      assert.equal(await page.locator("[data-rate-input]").inputValue(), "", "the served rate control is literally empty");
      assert.equal(await page.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the live source shows the inherited price");
      assert.equal(await page.locator("[data-rate-live-owner]").innerText(), "Spring Planning Review", "the live source names its owner");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$100.00", "a blank rate previews the inherited price");
      await page.locator("[data-rate-input]").fill("0");
      await page.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await page.locator("[data-preview-amount]").innerText(), "$0.00", "a typed zero is a monetary zero");
    });
    const zeroEntry = {
      id: "time-2",
      date: "2026-12-18",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 60,
      kind: "research" as const,
      type: "billable" as const,
      rate: 0,
      roundingRule: "quarter_hour" as const,
      description: "Zero rate",
      invoiceNumber: "",
      state: "confirmed" as const,
      source: "manual" as const,
      hours: 1,
      amount: 0,
    };
    const zero = new Page(renderReviewEditForm({ snapshot, now: NOW, entry: zeroEntry, prefix: "z" }));
    const zeroScope = zero.withAttr("data-time-editor")[0]!;
    const zeroRate = zero.descendants(zeroScope).find((element) => attrOf(element, "data-field") === "rate");
    assert.equal(attrOf(zeroRate, "value"), "0", "a zero rate opens literally");
    const zeroAmount = zero.descendants(zeroScope).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"));
    assert.equal(visibleText(zeroAmount!), "$0.00", "a zero rate shows a monetary zero");
    assert.equal(
      sourceTitle(zero, zeroScope),
      "Engagement rate · $100.00 per hour",
      "a zero override still names the current fallback it would inherit if cleared",
    );
    const unpriced = new Page(renderReviewEditForm({ snapshot, now: NOW, entry: { ...zeroEntry, rate: null }, prefix: "u" }));
    const unpricedScope = unpriced.withAttr("data-time-editor")[0]!;
    assert.equal(
      visibleText(unpriced.descendants(unpricedScope).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))!),
      "No rate set",
      "a null rate shows an explicit unpriced state",
    );
    assert.equal(
      sourceTitle(unpriced, unpricedScope),
      "Engagement rate · $100.00 per hour",
      "an explicitly unpriced manual entry still names the current price a blank submission would inherit",
    );
  });

  it("shows the current source title, owner, rate box and historical amount in the browser for zero, unpriced and overridden saved manual entries", async () => {
    const snapshot = await seeded();
    const baseEntry = {
      id: "time-9",
      date: "2026-12-18",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 60,
      kind: "research" as const,
      type: "billable" as const,
      roundingRule: "quarter_hour" as const,
      description: "Saved work",
      invoiceNumber: "",
      state: "confirmed" as const,
      source: "manual" as const,
      hours: 1,
      amount: 0,
    };
    const zeroRendered = renderPage(
      "Edit time entry",
      renderReviewEditForm({ snapshot, now: NOW, prefix: "z", entry: { ...baseEntry, rate: 0 } }),
      layout(snapshot),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, zeroRendered);
      const root = page.locator('[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      assert.equal(await root.locator('[data-field="rate"]').inputValue(), "0", "a zero override opens literally");
      assert.equal(
        (await root.locator("[data-rate-source-title]").innerText()).trim(),
        "Engagement rate · $100.00 per hour",
        "the current fallback is named while the entry keeps its zero override",
      );
      assert.equal((await root.locator("[data-rate-source-owner]").innerText()).trim(), "Spring Planning Review");
      assert.equal(await root.locator("[data-preview-amount]").innerText(), "$0.00", "the opening amount is the historical zero");
      await root.locator('[data-field="rate"]').fill("");
      assert.equal(await root.locator("[data-preview-amount]").innerText(), "$100.00", "clearing previews the current engagement price");
    });

    const unpricedSnapshot = await seeded();
    await stores[0]!.updateEngagement("engagement-2", { hourlyRate: null });
    await stores[0]!.updateClient("client-2", { hourlyRate: null });
    const unpriced = stores[0]!.snapshot();
    const unpricedRendered = renderPage(
      "Edit time entry",
      renderReviewEditForm({
        snapshot: unpriced,
        now: NOW,
        prefix: "u",
        entry: { ...baseEntry, clientId: "client-2", engagementId: "engagement-2", rate: 80 },
      }),
      layout(unpriced),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, unpricedRendered);
      const root = page.locator('[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      assert.equal((await root.locator("[data-rate-source-title]").innerText()).trim(), "No rate set", "an unpriced fallback says so");
      assert.equal((await root.locator("[data-rate-source-owner]").innerText()).trim(), "", "an unpriced fallback names no owner");
      assert.match(await root.locator("[data-rate-help]").innerText(), /leaves this entry unpriced/u);
      assert.equal(await root.locator("[data-preview-amount]").innerText(), "$80.00", "the saved override still prices the entry");
    });

    // An engagement override that differs from the historical basis and rule:
    // historical 120 half-hour on a blank inherited record, current engagement 200 quarter-hour.
    await stores[0]!.updateEngagement("engagement-1", { hourlyRate: 200, roundingRule: "quarter_hour" });
    const overridden = stores[0]!.snapshot();
    const engagementRendered = renderPage(
      "Edit time entry",
      renderReviewEditForm({
        snapshot: overridden,
        now: NOW,
        prefix: "e",
        entry: { ...baseEntry, rate: null, roundingRule: "half_hour" as const },
      }),
      layout(overridden),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openEditor(page, engagementRendered);
      const root = page.locator('[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      assert.equal(
        (await root.locator("[data-rate-source-title]").innerText()).trim(),
        "Engagement rate · $200.00 per hour",
        "the current engagement price is named",
      );
      assert.equal((await root.locator("[data-rate-source-owner]").innerText()).trim(), "Spring Planning Review");
      assert.equal(await root.locator('[data-field="rate"]').inputValue(), "", "an unset historical rate opens blank");
      assert.equal(await root.locator("[data-preview-amount]").innerText(), "No rate set", "an unset historical basis shows an unpriced readout");
      await root.locator('[data-field="rate"]').fill("130");
      assert.equal(
        await root.locator("[data-preview-amount]").innerText(),
        "$130.00",
        "a typed rate prices the hour and the saved rounding rule stays in force",
      );
      assert.equal((await root.locator("[data-preview-hours]").innerText()).trim(), "1 h");
    });
  });

  it("selects the editor script alone or alongside the timer bar, never on ordinary or locked-only layouts", async () => {
    const first = await seeded();
    void first;
    await stores[0]!.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "research" });
    const snapshot = stores[0]!.snapshot();
    const timer = timerContextFor(snapshot, NOW);
    assert.ok(timer !== undefined, "the seeded session projects a timer context");
    const both = { ...layoutContextFor("/time", snapshot, timer), editor: true };
    assert.deepEqual(layoutScripts(both), ["timerBar", "timeEditor"]);
    assert.deepEqual(layoutScripts({ ...layoutContextFor("/time", snapshot, timer) }), ["timerBar"]);
    assert.deepEqual(layoutScripts(layoutContextFor("/", snapshot)), []);
    assert.deepEqual(layoutScripts({ ...layoutContextFor("/time", snapshot), editor: true }), ["timeEditor"]);
    const editorOnly = renderPage("Log time", renderManualEditor({ snapshot, now: NOW, prefix: "m", values: { clientId: "client-1" } }), { ...layoutContextFor("/time", snapshot), editor: true });
    assert.ok(editorOnly.headers["Content-Security-Policy"]?.includes(`'${trustedScriptHash("timeEditor")}'`));
    assert.equal(editorOnly.headers["Content-Security-Policy"]?.includes(trustedScriptHash("timerBar")), false);
    assert.equal(editorOnly.html.split("<script>").length - 1, 1, "the fixed script is emitted exactly once");
  });

  it("authorizes exactly the selected trusted scripts, including the editor alongside a timer bar", async () => {
    const snapshot = await seeded();
    const editorScript = TIME_EDITOR_SCRIPT;
    const digest = createHash("sha256").update(Buffer.from(editorScript, "utf8")).digest("base64");
    assert.equal(trustedScriptHash("timeEditor"), `sha256-${digest}`);
    const withEditor = renderPage("Log time", renderManualEditor({ snapshot, now: NOW, prefix: "m", values: { clientId: "client-1" } }), layout(snapshot));
    assert.ok(withEditor.headers["Content-Security-Policy"]?.includes(`'sha256-${digest}'`), "the editor hash is authorized");
    const plain = renderPage("Home", "<p>body</p>", layoutContextFor("/", snapshot));
    assert.equal(plain.headers["Content-Security-Policy"], renderPage("Home", "<p>body</p>").headers["Content-Security-Policy"], "an ordinary page stays script-free");
  });
});

/** Serve the one corrected sheet for a controller read by the script. */
void UI_STYLE;
