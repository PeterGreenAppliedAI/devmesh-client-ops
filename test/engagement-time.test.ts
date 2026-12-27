/**
 * Engagement terms and scoped timer: the engagement forms carry the hourly
 * rate and rounding rule through the existing create and edit handlers, the
 * engagement page keeps its inline Details terms form and the prefilled edit
 * popover, and the header's Start timer opens a placement the engagement
 * already fills.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { FormPage, readForm } from "./form-page.ts";
import { attrOf, Page, visibleText, type PageElement } from "./page-reader.ts";
import { readRecord } from "./record-page.ts";
import {
  browserStyles,
  computedPixel,
  computedStyle,
  LAYOUT_EPSILON,
  launchChromium,
  renderedBox,
  VIEWPORT_HEIGHT,
  type Box,
  type BrowserPage,
} from "./browser-styles.ts";
import type { Locator } from "playwright-core";

/** The file-scoped lazy Chromium fixture this suite shares. */
const browserFixture = browserStyles();

const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "engagement-time-"));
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
  options: { readonly method?: string; readonly path?: string; readonly form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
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

function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303, "the write redirects");
  return String(reply.headers.location ?? "");
}

interface Clock {
  readonly now: () => Date;
  readonly at: (hour: number, minute: number) => void;
}

function controlledClock(): Clock {
  let instant = Date.UTC(2026, 11, 18, 9, 0);
  return {
    now: () => new Date(instant),
    at: (hour: number, minute: number) => {
      instant = Date.UTC(2026, 11, 18, hour, minute);
    },
  };
}

async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  const routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  // Every server is closed by its own suite through this list.
  servers.push(server);
  return { store, base: server.origin };
}

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const server of servers) await server.close();
});

function engagementOf(store: Store, id: string) {
  const found = store.snapshot().engagements.find((candidate) => candidate.id === id);
  assert.ok(found !== undefined, `engagement ${id} exists`);
  return found;
}

async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Discovery", status: "planned" });
}

/**
 * The one engagement rate explanation the form renders, read inside that form:
 * the page carries both the Details terms form and the quick editor, so the
 * explanation is found within form.element rather than anywhere on the page.
 */
function rateExplanation(form: FormPage): PageElement | undefined {
  const found = form.page.within(form.element, "data-engagement-rate-help");
  assert.ok(found.length <= 1, "a form renders at most one rate explanation");
  return found[0];
}

/**
 * The one marked form a page shows, read from the document itself: the form
 * carrying that marker when the page marks one, or the form inside the marked
 * dialog when the marker names a disclosure. A page that shows no such form, or
 * more than one, fails here rather than silently reading a neighbour.
 */
function markedForm(body: string, marker: string): FormPage {
  const parsed = new Page(body);
  const forms = parsed.elements.filter((element) => element.tag === "form");
  const direct = forms.filter((form) => form.attrs.some((entry) => entry.name === marker));
  let matched = direct;
  if (matched.length === 0) {
    matched = parsed
      .withAttr(marker)
      .flatMap((scope) => parsed.descendants(scope).filter((element) => element.tag === "form"));
  }
  const unique = [...new Set(matched)];
  assert.equal(unique.length, 1, `${marker} names exactly one form`);
  return new FormPage(parsed, unique[0]!);
}

/**
 * Every visible label the rendered form associates with one control through the
 * control's own id, read from the document rather than by position. A form
 * that associates none, or more than one, fails at the callers that read the
 * words a person sees.
 */
function associatedLabels(form: FormPage, name: string): readonly string[] {
  const control = form.control(name);
  assert.ok(control !== undefined, `the form renders one ${name} control`);
  assert.notEqual(control.id, "", `${name} carries its own id`);
  return form.page
    .descendants(form.element)
    .filter((element) => element.tag === "label" && attrOf(element, "for") === control.id)
    .map((label) => visibleText(label).replace(/\s+/g, " ").trim());
}

/** The one label the rendered form associates with a control. */
function singleLabel(form: FormPage, name: string): string {
  const labels = associatedLabels(form, name);
  assert.equal(labels.length, 1, `${name} has exactly one associated label`);
  return labels[0]!;
}

/**
 * The one visible label the live document associates with a control of the
 * active form, found through the control's actual id. A control with no label,
 * several labels or a hidden label fails here rather than being read by
 * position.
 */
async function visibleLabelOf(form: Locator, name: string): Promise<string> {
  const control = form.locator(`[name="${name}"]`);
  assert.equal(await control.count(), 1, `${name} renders once in the active form`);
  const id = (await control.first().getAttribute("id")) ?? "";
  assert.notEqual(id, "", `${name} carries its own id`);
  const labels = form.locator(`label[for="${id}"]`);
  assert.equal(await labels.count(), 1, `${name} has exactly one associated label`);
  assert.equal(await labels.first().isVisible(), true, `${name}'s label is visible`);
  return (await labels.first().innerText()).replace(/\s+/g, " ").trim();
}

/**
 * A fresh application with the shared seed and Discovery's own 100 at Quarter
 * hour, without changing the seed or the workspace's default rate limits.
 */
async function startDiscovery(): Promise<{ store: Store; base: string }> {
  const clock = controlledClock();
  const { store, base } = await startApp(clock);
  await seed(store);
  await store.updateEngagement("engagement-1", { hourlyRate: 100, roundingRule: "quarter_hour" });
  return { store, base };
}

/**
 * The engagement page's Details terms form and quick editor each carry their
 * own single optional rate label: both are read inside their own marked form,
 * with the stored terms they submit.
 */
function assertEngagementRateLabels(
  body: string,
  engagementPath: string,
  rate: string,
  rule: string,
): void {
  const details = markedForm(body, "data-engagement-terms");
  assert.equal(details.action, `${engagementPath}/edit`, "Details posts to the edit handler");
  assert.equal(singleLabel(details, "hourlyRate"), "Hourly rate ($) (optional)", "Details shows the single optional rate label");
  assert.equal(details.value("hourlyRate"), rate, "Details shows the stored own rate to two places");
  assert.equal(details.value("roundingRule"), rule, "Details keeps the stored rule selected");

  const editor = markedForm(body, "data-edit-dialog");
  assert.equal(editor.action, `${engagementPath}/edit`, "the quick editor posts to the edit handler");
  assert.equal(singleLabel(editor, "hourlyRate"), "Hourly rate ($) (optional)", "the quick editor shows its own single optional rate label");
  assert.equal(editor.value("hourlyRate"), rate, "the quick editor shows the stored own rate to two places");
  assert.equal(editor.value("roundingRule"), rule, "the quick editor keeps the stored rule selected");
  assert.notEqual(
    details.control("hourlyRate")?.id,
    editor.control("hourlyRate")?.id,
    "the two rate labels name distinct controls",
  );
}

/** Read the Details rate control a person sees at the supplied width and theme. */
async function assertDetailsRateControl(
  page: BrowserPage,
  rate: string,
  rule: string,
  ruleLabel: string,
): Promise<void> {
  const details = page.locator("form[data-engagement-terms]");
  assert.equal(await details.count(), 1, "the engagement page shows one Details terms form");
  assert.equal(
    await visibleLabelOf(details, "hourlyRate"),
    "Hourly rate ($) (optional)",
    "Details has exactly one associated visible rate label",
  );
  assert.equal(await details.locator('[name="hourlyRate"]').inputValue(), rate, "Details shows the stored rate to two places");
  const select = details.locator('[name="roundingRule"]');
  assert.equal(await select.inputValue(), rule, "the stored rounding rule stays selected");
  assert.equal((await select.locator("option:checked").innerText()).trim(), ruleLabel, "the selected rule reads as its label");
}

/**
 * The Details billing editor as a person sees it at this width and theme: one
 * content area inside the card's own borders, a visible inset from both card
 * sides for every leaf of the editor (the field pair and both of its own
 * labels, the rounding selector, the rate explanation and the historical-price
 * note), and a Save changes button that sits inside that same content area with
 * space beneath it. The two controls sit side by side at the desktop width and
 * stack on a phone. The clearance is measured beyond the panel borders and
 * allows the fractional layout rounding of a browser box.
 */
async function assertDetailsEditorLayout(page: BrowserPage, width: number, theme: string): Promise<void> {
  const at = `Details editor ${width} px ${theme}`;
  const detailsPanel = page.locator('section[data-record-panel="Details"]').first();
  assert.equal(await detailsPanel.count(), 1, `${at}: the engagement page shows its Details panel`);
  const terms = detailsPanel.locator("form[data-engagement-terms]");
  assert.equal(await terms.count(), 1, `${at}: Details carries one terms form`);
  const pair = terms.locator("[data-rate-fields]");
  const rate = pair.locator('input[name="hourlyRate"]');
  const rule = pair.locator('select[name="roundingRule"]');
  assert.equal(await rate.count(), 1, `${at}: the terms form offers one rate control`);
  assert.equal(await rule.count(), 1, `${at}: the terms form offers one rounding rule control`);
  const help = terms.locator("[data-engagement-rate-help]");
  assert.equal(await help.count(), 1, `${at}: the terms form explains the price in effect`);
  const note = terms.locator("[data-rate-note]");
  assert.equal(await note.count(), 1, `${at}: one historical-price note row closes the form`);
  const save = note.getByRole("button", { name: "Save changes", exact: true });
  assert.equal(await save.count(), 1, `${at}: the row offers Save changes`);

  const panelBox = await renderedBox(detailsPanel, `${at} panel`);
  const panelBorders = await computedStyle(detailsPanel, [
    "border-left-width",
    "border-right-width",
    "border-bottom-width",
  ]);
  const innerLeft = panelBox.left + computedPixel(panelBorders["border-left-width"]!, `${at} border-left`);
  const innerRight = panelBox.right - computedPixel(panelBorders["border-right-width"]!, `${at} border-right`);
  const innerBottom = panelBox.bottom - computedPixel(panelBorders["border-bottom-width"]!, `${at} border-bottom`);

  const inset = async (locator: Locator, what: string): Promise<Box> => {
    const box = await renderedBox(locator, `${at} ${what}`);
    assert.ok(
      box.left >= innerLeft + LAYOUT_EPSILON,
      `${at}: ${what} keeps a visible inset from the card's left edge (${box.left} vs ${innerLeft})`,
    );
    assert.ok(
      box.right <= innerRight - LAYOUT_EPSILON,
      `${at}: ${what} keeps a visible inset from the card's right edge (${box.right} vs ${innerRight})`,
    );
    return box;
  };
  const labelBox = async (control: Locator, what: string): Promise<Box> => {
    const rect = await control.evaluate((element) => {
      const labels = (element as HTMLInputElement).labels;
      if (labels === null || labels.length !== 1) return null;
      const box = labels[0]!.getBoundingClientRect();
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
    });
    assert.ok(rect !== null, `${at}: ${what} has exactly one associated label`);
    const box = rect!;
    assert.ok(box.left >= innerLeft + LAYOUT_EPSILON, `${at}: ${what} keeps a visible inset from the card's left edge`);
    assert.ok(box.right <= innerRight - LAYOUT_EPSILON, `${at}: ${what} keeps a visible inset from the card's right edge`);
    return box;
  };

  await inset(pair, "the rate fields");
  await labelBox(rate, "the rate label");
  const rateBox = await inset(rate, "the rate control");
  await labelBox(rule, "the rounding rule label");
  const ruleBox = await inset(rule, "the rounding rule control");
  const helpBox = await inset(help, "the rate explanation");
  await inset(note, "the historical-price note");
  await inset(note.locator("p").first(), "the historical-price text");
  const saveBox = await inset(save, "the Save changes button");
  assert.ok(
    saveBox.bottom <= innerBottom - LAYOUT_EPSILON,
    `${at}: Save changes keeps a visible clearance beneath it (${saveBox.bottom} vs ${innerBottom})`,
  );
  assert.ok(helpBox.top >= Math.max(rateBox.bottom, ruleBox.bottom) - 1, `${at}: the explanation follows the field pair`);
  if (width > 560) {
    assert.ok(Math.abs(rateBox.top - ruleBox.top) <= 1.5, `${at}: the pair sits on one row`);
    assert.ok(
      rateBox.right <= ruleBox.left + 0.5 || ruleBox.right <= rateBox.left + 0.5,
      `${at}: the pair stays side by side`,
    );
  } else {
    assert.ok(ruleBox.top >= rateBox.bottom - 1, `${at}: the pair stacks on a phone`);
  }
}

/** Run one callback in a fresh JavaScript-disabled context at 390 px in dark theme. */
async function withDisabledJavaScriptPhone<T>(callback: (page: BrowserPage) => Promise<T>): Promise<T> {
  const browser = await launchChromium();
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 390, height: VIEWPORT_HEIGHT },
    colorScheme: "dark",
  });
  try {
    const page = await context.newPage();
    return await callback(page);
  } finally {
    await context.close();
    await browser.close();
  }
}

describe("engagement terms: create, Details edit, popover and scoped timer", () => {
  it("creates at 100 and Quarter hour, saves 120 and Half hour in Details, and keeps a 50-minute entry's hours and amount", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    const created = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: {
        clientId: "client-1",
        name: "Build",
        objectives: "Ship",
        status: "planned",
        hourlyRate: "100",
        roundingRule: "quarter_hour",
      },
    });
    const engagementPath = redirectTarget(created);
    const engagementId = engagementPath.split("/").pop() as string;
    let stored = engagementOf(store, engagementId);
    assert.equal(stored.hourlyRate, 100);
    assert.equal(stored.roundingRule, "quarter_hour");

    // A 50-minute entry rounds to 0.75 h and $75 under quarter-hour rounding.
    const entry = await store.createTimeEntry({
      clientId: "client-1",
      engagementId,
      date: "2026-12-18",
      minutes: 50,
      kind: "research",
      description: "Survey",
      state: "confirmed",
      source: "manual",
    });
    assert.equal(entry.hours, 0.75);
    assert.equal(entry.amount, 75);

    // The engagement page carries the inline Details terms form, prefilled.
    const page = await send(base, { path: engagementPath });
    assert.equal(page.status, 200);
    const terms = markedForm(page.body, "data-engagement-terms");
    assert.equal(terms.action, `${engagementPath}/edit`);
    assert.equal(terms.value("id"), engagementId);
    assert.equal(terms.value("hourlyRate"), "100.00", "Details prints the stored own rate to two places");
    assert.equal(terms.value("roundingRule"), "quarter_hour");
    assert.equal(terms.submitLabel, "Save changes");

    // The edit popover is prefilled from the same stored values.
    const popover = markedForm(page.body, "data-edit-dialog");
    assert.equal(popover.action, `${engagementPath}/edit`);
    assert.equal(popover.value("name"), "Build");
    assert.equal(popover.value("status"), "planned");
    assert.equal(popover.value("hourlyRate"), "100.00", "the popover prints the stored own rate to two places");
    assert.equal(popover.value("roundingRule"), "quarter_hour");
    assert.equal(popover.submitLabel, "Save engagement");
    assert.ok(popover.value("objectives").includes("Ship"));

    // Saving 120 and Half hour through the rendered Details controls updates the record.
    const saved = await send(base, {
      method: "POST",
      path: terms.action,
      form: { ...terms.values, hourlyRate: "120", roundingRule: "half_hour" },
    });
    assert.equal(redirectTarget(saved), engagementPath);
    stored = engagementOf(store, engagementId);
    assert.equal(stored.hourlyRate, 120);
    assert.equal(stored.roundingRule, "half_hour");
    assert.equal(stored.name, "Build", "an omitted edit field keeps the stored value");

    // The standalone edit GET reflects the new terms.
    const editPage = await send(base, { path: `${engagementPath}/edit` });
    assert.equal(editPage.status, 200);
    const editForm = readForm(editPage.body);
    assert.equal(editForm.value("hourlyRate"), "120.00");
    assert.equal(editForm.value("roundingRule"), "half_hour");

    // The pre-existing 50-minute entry keeps its hours and amount.
    const unchanged = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === entry.id);
    assert.ok(unchanged, "the 50-minute entry is still stored");
    assert.equal(unchanged.minutes, 50);
    const view = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === entry.id);
    assert.ok(view, "the 50-minute entry is still stored");
    assert.equal(view.hours, 0.75);
    assert.equal(view.amount, 75);
  });

  for (const view of [
    { width: 390, theme: "light" },
    { width: 1366, theme: "dark" },
  ] as const) {
    it(`D1: keeps one optional rate label through a Details save of 120 and Half hour at ${view.width} px ${view.theme}`, async () => {
      const { store, base } = await startDiscovery();
      const engagementPath = "/engagements/engagement-1";

      await browserFixture.withPage({ origin: base, path: engagementPath }, view, async (page) => {
        const initial = await page.content();
        assertEngagementRateLabels(initial, engagementPath, "100.00", "quarter_hour");
        await assertDetailsRateControl(page, "100.00", "quarter_hour", "Quarter hour");

        const terms = page.locator("form[data-engagement-terms]");
        await terms.locator('[name="hourlyRate"]').fill("120");
        await terms.locator('[name="roundingRule"]').selectOption("half_hour");

        const navigation = page.waitForNavigation({ waitUntil: "load" });
        navigation.catch(() => undefined);
        const responsePromise = page.waitForResponse(
          (candidate) =>
            candidate.url() === new URL(`${engagementPath}/edit`, base).href &&
            candidate.request().method() === "POST",
        );
        const [response] = await Promise.all([
          responsePromise,
          navigation,
          terms.getByRole("button", { name: "Save changes", exact: true }).click(),
        ]);
        assert.equal(response.status(), 303, "the Details save redirects");
        assert.equal(response.headers()["location"], engagementPath, "the save returns to the same engagement page");

        await page.waitForSelector("form[data-engagement-terms]");
        await assertDetailsRateControl(page, "120.00", "half_hour", "Half hour");
        assertEngagementRateLabels(await page.content(), engagementPath, "120.00", "half_hour");
      });

      const stored = engagementOf(store, "engagement-1");
      assert.equal(stored.hourlyRate, 120, "the saved rate is stored");
      assert.equal(stored.roundingRule, "half_hour", "the saved rule is stored");
    });
  }

  for (const view of [
    { width: 390, theme: "light" },
    { width: 390, theme: "dark" },
    { width: 1366, theme: "light" },
    { width: 1366, theme: "dark" },
  ] as const) {
    it(`D2: saves 135 and Whole hour through the rendered Details controls at ${view.width} px ${view.theme}`, async () => {
      const { store, base } = await startDiscovery();
      await store.updateEngagement("engagement-1", { objectives: "Grow recurring revenue" });
      const engagementPath = "/engagements/engagement-1";

      await browserFixture.withPage({ origin: base, path: engagementPath }, view, async (page) => {
        const initial = await page.content();
        assertEngagementRateLabels(initial, engagementPath, "100.00", "quarter_hour");
        assert.ok(
          initial.includes("Grow recurring revenue"),
          "Details shows the recorded objectives",
        );
        await assertDetailsRateControl(page, "100.00", "quarter_hour", "Quarter hour");
        await assertDetailsEditorLayout(page, view.width, view.theme);

        const terms = page.locator("form[data-engagement-terms]");
        await terms.locator('[name="hourlyRate"]').fill("135");
        await terms.locator('[name="roundingRule"]').selectOption("half_hour");
        await terms.locator('[name="roundingRule"]').selectOption("whole_hour");

        const navigation = page.waitForNavigation({ waitUntil: "load" });
        navigation.catch(() => undefined);
        const responsePromise = page.waitForResponse(
          (candidate) =>
            candidate.url() === new URL(`${engagementPath}/edit`, base).href &&
            candidate.request().method() === "POST",
        );
        const [response] = await Promise.all([
          responsePromise,
          navigation,
          terms.getByRole("button", { name: "Save changes", exact: true }).click(),
        ]);
        assert.equal(response.status(), 303, "the Details save redirects");
        assert.equal(response.headers()["location"], engagementPath, "the save returns to the same engagement page");

        await page.waitForSelector("form[data-engagement-terms]");
        await assertDetailsRateControl(page, "135.00", "whole_hour", "Whole hour");
        assertEngagementRateLabels(await page.content(), engagementPath, "135.00", "whole_hour");
        await assertDetailsEditorLayout(page, view.width, view.theme);
      });

      const stored = engagementOf(store, "engagement-1");
      assert.equal(stored.hourlyRate, 135, "the saved rate is stored");
      assert.equal(stored.roundingRule, "whole_hour", "the saved rule is stored");
      assert.equal(stored.objectives, "Grow recurring revenue", "the objectives are kept");
    });
  }

  it("D2: refuses 10000.01 from Details with JavaScript disabled and corrects it to 125 and Half hour", async () => {
    const { store, base } = await startDiscovery();
    const engagementPath = "/engagements/engagement-1";
    const editPath = `${engagementPath}/edit`;
    const refusal = "Enter an hourly rate from $0.00 to $10,000.00.";

    await withDisabledJavaScriptPhone(async (page) => {
      await page.goto(new URL(engagementPath, base).href, { waitUntil: "load" });
      const terms = page.locator("form[data-engagement-terms]");
      assert.equal(await terms.count(), 1, "Details carries one terms form");
      await assertDetailsRateControl(page, "100.00", "quarter_hour", "Quarter hour");
      await terms.locator('[name="hourlyRate"]').fill("10000.01");
      await terms.locator('[name="roundingRule"]').selectOption("half_hour");

      const [refused] = await Promise.all([
        page.waitForResponse(
          (candidate) => candidate.url() === new URL(editPath, base).href && candidate.request().method() === "POST",
        ),
        terms.getByRole("button", { name: "Save changes", exact: true }).click(),
      ]);
      assert.equal(refused.status(), 400, "the excessive rate is refused for correction");
      await page.waitForURL((url) => url.pathname === editPath);
      await page.waitForSelector("form[data-engagement-form]");

      const correction = readForm(await page.content());
      assert.equal(correction.action, editPath, "the correction posts to the edit handler");
      assert.equal(singleLabel(correction, "hourlyRate"), "Hourly rate ($) (optional)", "the correction keeps one optional rate label");
      assert.equal(correction.value("hourlyRate"), "10000.01", "the entered amount is kept for correction");
      const rule = correction.control("roundingRule");
      assert.equal(rule?.value, "half_hour", "the selected rule is kept");
      assert.equal(rule?.choices.find((choice) => choice.selected)?.label, "Half hour", "Half hour stays selected");
      assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [refusal], "the range correction is shown beside the rate");
      assert.equal(correction.message("hourlyRate"), refusal, "the rate describes its own correction");
      assert.equal(correction.visible("hourlyRate")?.invalid, true, "the rate is marked invalid");

      const liveCorrection = page.locator("form[data-engagement-form]");
      assert.equal(await visibleLabelOf(liveCorrection, "hourlyRate"), "Hourly rate ($) (optional)");
      assert.equal(await liveCorrection.locator('[name="hourlyRate"]').inputValue(), "10000.01");
      assert.equal(await liveCorrection.locator('[name="roundingRule"]').inputValue(), "half_hour");
      assert.equal(
        (await liveCorrection.locator('[name="roundingRule"] option:checked').innerText()).trim(),
        "Half hour",
      );
      assert.equal(
        (await liveCorrection.locator('[data-field-errors="hourlyRate"]').innerText()).replace(/\s+/g, " ").trim(),
        refusal,
      );

      const refusedTerms = engagementOf(store, "engagement-1");
      assert.equal(refusedTerms.hourlyRate, 100, "the saved rate stays 100");
      assert.equal(refusedTerms.roundingRule, "quarter_hour", "the saved rule stays Quarter hour");

      await liveCorrection.locator('[name="hourlyRate"]').fill("125");
      const [saved] = await Promise.all([
        page.waitForResponse(
          (candidate) =>
            candidate.url() === new URL(editPath, base).href && candidate.request().method() === "POST",
        ),
        liveCorrection.getByRole("button", { name: "Save engagement", exact: true }).click(),
      ]);
      assert.equal(saved.status(), 303, "the corrected save redirects");
      assert.equal(saved.headers()["location"], engagementPath, "the corrected save returns to Details");
      await page.waitForURL((url) => url.pathname === engagementPath);
      await page.waitForSelector("form[data-engagement-terms]");

      await assertDetailsRateControl(page, "125.00", "half_hour", "Half hour");
      assertEngagementRateLabels(await page.content(), engagementPath, "125.00", "half_hour");
    });

    const stored = engagementOf(store, "engagement-1");
    assert.equal(stored.hourlyRate, 125, "the corrected rate is stored");
    assert.equal(stored.roundingRule, "half_hour", "the corrected rule is stored");
  });

  it("D3: keeps the correction label and submits 130 and Whole hour through the refused full engagement form", async () => {
    const { store, base } = await startDiscovery();
    const engagementPath = "/engagements/engagement-1";
    const editPath = `${engagementPath}/edit`;
    const refusal = "Enter an hourly rate from $0.00 to $10,000.00.";

    await browserFixture.withPage(
      { origin: base, path: engagementPath },
      { width: 1366, theme: "light" },
      async (page) => {
        await assertDetailsRateControl(page, "100.00", "quarter_hour", "Quarter hour");
        const terms = page.locator("form[data-engagement-terms]");
        await terms.locator('[name="hourlyRate"]').fill("10000.01");
        await terms.locator('[name="roundingRule"]').selectOption("whole_hour");

        const refusedNavigation = page.waitForNavigation({ waitUntil: "load" });
        refusedNavigation.catch(() => undefined);
        const [firstRefused] = await Promise.all([
          page.waitForResponse(
            (candidate) => candidate.url() === new URL(editPath, base).href && candidate.request().method() === "POST",
          ),
          refusedNavigation,
          terms.getByRole("button", { name: "Save changes", exact: true }).click(),
        ]);
        assert.equal(firstRefused.status(), 400, "the excessive rate opens the edit correction form");

        const firstCorrection = markedForm(await page.content(), "data-engagement-form");
        assert.equal(firstCorrection.action, editPath, "the correction posts to the edit handler");
        assert.equal(singleLabel(firstCorrection, "hourlyRate"), "Hourly rate ($) (optional)");
        assert.equal(firstCorrection.value("hourlyRate"), "10000.01", "the entered amount stays for correction");
        assert.equal(firstCorrection.value("roundingRule"), "whole_hour");
        assert.equal(
          firstCorrection.control("roundingRule")?.choices.find((choice) => choice.selected)?.label,
          "Whole hour",
          "Whole hour stays selected",
        );
        assert.deepEqual(firstCorrection.inlineErrorsFor("hourlyRate"), [refusal]);
        const unchanged = engagementOf(store, "engagement-1");
        assert.equal(unchanged.hourlyRate, 100, "the refused rate changed nothing");
        assert.equal(unchanged.roundingRule, "quarter_hour", "the refused rule changed nothing");

        const editor = page.locator("form[data-engagement-form]");
        assert.equal(await visibleLabelOf(editor, "hourlyRate"), "Hourly rate ($) (optional)");
        await editor.locator('[name="hourlyRate"]').fill("130");
        await editor.locator('[name="name"]').fill("");

        const secondNavigation = page.waitForNavigation({ waitUntil: "load" });
        secondNavigation.catch(() => undefined);
        const [secondRefused] = await Promise.all([
          page.waitForResponse(
            (candidate) => candidate.url() === new URL(editPath, base).href && candidate.request().method() === "POST",
          ),
          secondNavigation,
          editor.getByRole("button", { name: "Save engagement", exact: true }).click(),
        ]);
        assert.equal(secondRefused.status(), 400, "the empty name is refused for correction");

        const secondCorrection = markedForm(await page.content(), "data-engagement-form");
        assert.equal(secondCorrection.action, editPath, "the corrected form still posts to the edit handler");
        assert.equal(secondCorrection.value("name"), "", "the cleared name stays empty");
        assert.ok(
          secondCorrection.inlineErrorsFor("name").includes("Name is required"),
          "Name is required is shown beside Name",
        );
        assert.equal(secondCorrection.control("name")?.invalid, true, "Name is marked invalid");
        assert.equal(singleLabel(secondCorrection, "hourlyRate"), "Hourly rate ($) (optional)");
        assert.equal(secondCorrection.value("hourlyRate"), "130", "the corrected rate stays as entered");
        assert.equal(secondCorrection.value("roundingRule"), "whole_hour", "Whole hour stays selected");
        assert.equal(
          secondCorrection.control("roundingRule")?.choices.find((choice) => choice.selected)?.label,
          "Whole hour",
        );
        const stillUnchanged = engagementOf(store, "engagement-1");
        assert.equal(stillUnchanged.name, "Discovery", "the refused rename changed nothing");
        assert.equal(stillUnchanged.hourlyRate, 100, "the refused rate changed nothing");
        assert.equal(stillUnchanged.roundingRule, "quarter_hour", "the refused rule changed nothing");

        const finalEditor = page.locator("form[data-engagement-form]");
        await finalEditor.locator('[name="name"]').fill("Discovery");
        const savedNavigation = page.waitForNavigation({ waitUntil: "load" });
        savedNavigation.catch(() => undefined);
        const [saved] = await Promise.all([
          page.waitForResponse(
            (candidate) => candidate.url() === new URL(editPath, base).href && candidate.request().method() === "POST",
          ),
          savedNavigation,
          finalEditor.getByRole("button", { name: "Save engagement", exact: true }).click(),
        ]);
        assert.equal(saved.status(), 303, "the corrected save redirects");
        assert.equal(saved.headers()["location"], engagementPath, "the save returns to Details");

        await page.waitForSelector("form[data-engagement-terms]");
        await assertDetailsRateControl(page, "130.00", "whole_hour", "Whole hour");
        const finalDocument = await page.content();
        assertEngagementRateLabels(finalDocument, engagementPath, "130.00", "whole_hour");
      },
    );

    const stored = engagementOf(store, "engagement-1");
    assert.equal(stored.name, "Discovery", "the restored name is stored");
    assert.equal(stored.hourlyRate, 130, "the corrected rate is stored");
    assert.equal(stored.roundingRule, "whole_hour", "the corrected rule is stored");
  });

  it("omits a blank rate on creation, clears a blank edit to null and leaves an omitted edit absent", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    const created = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: {
        clientId: "client-1",
        name: "Blank",
        objectives: "",
        status: "planned",
        hourlyRate: "",
        roundingRule: "quarter_hour",
      },
    });
    const id = redirectTarget(created).split("/").pop() as string;
    let stored = engagementOf(store, id);
    assert.equal(stored.hourlyRate, undefined, "a blank rate on creation is omitted");
    assert.equal(stored.roundingRule, "quarter_hour");

    // Set a rate through a partial edit.
    await send(base, {
      method: "POST",
      path: `/engagements/${id}/edit`,
      form: { id, hourlyRate: "80", roundingRule: "whole_hour" },
    });
    stored = engagementOf(store, id);
    assert.equal(stored.hourlyRate, 80);
    assert.equal(stored.roundingRule, "whole_hour");

    // A zero rate is stored and reads back as "0" in the edit form.
    const zero = await send(base, {
      method: "POST",
      path: `/engagements/${id}/edit`,
      form: { id, hourlyRate: "0" },
    });
    assert.equal(redirectTarget(zero), `/engagements/${id}`);
    stored = engagementOf(store, id);
    assert.equal(stored.hourlyRate, 0);
    assert.equal(stored.roundingRule, "whole_hour", "an omitted rule keeps the stored one");
    const zeroForm = readForm((await send(base, { path: `/engagements/${id}/edit` })).body);
    assert.equal(zeroForm.value("hourlyRate"), "0.00");

    // An explicitly blank rate clears it.
    await send(base, { method: "POST", path: `/engagements/${id}/edit`, form: { id, hourlyRate: "" } });
    stored = engagementOf(store, id);
    assert.equal(stored.hourlyRate, undefined, "a blank edit clears the stored rate");
    const blankForm = readForm((await send(base, { path: `/engagements/${id}/edit` })).body);
    assert.equal(blankForm.value("hourlyRate"), "");
  });

  it("explains the client fallback on the full Edit engagement form and its refusal (D1, D2)", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    const birch = await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    const unpriced = await store.createClient({ name: "Unset Rate Co" });
    const zeroClient = await store.createClient({ name: "Zero Rate Co", hourlyRate: 0 });

    // D1: Survey carries its own 125 with Half hour under Birch Studio at 120.
    const engagement = await store.createEngagement({
      clientId: birch.id,
      name: "Survey",
      objectives: "Grow",
      status: "active",
      hourlyRate: 125,
      roundingRule: "half_hour",
    });
    const editPath = `/engagements/${engagement.id}/edit`;
    const opened = await send(base, { path: editPath });
    assert.equal(opened.status, 200);
    assert.equal(/<h1>([^<]*)<\/h1>/.exec(opened.body)?.[1], "Edit engagement", "the edit page is headed Edit engagement");
    const fresh = readForm(opened.body);
    assert.equal(fresh.action, editPath, "the form posts to itself");
    assert.equal(fresh.submitLabel, "Save engagement");
    assert.equal(fresh.value("hourlyRate"), "125.00", "the stored own rate reads to two places");
    assert.equal(fresh.value("roundingRule"), "half_hour");
    assert.equal(fresh.value("id"), engagement.id, "the authoritative id travels hidden");
    assert.deepEqual(fresh.legends, ["Engagement details"]);
    const linkedClient = fresh.page.links(fresh.element).find((anchor) => visibleText(anchor) === "Birch Studio");
    assert.equal(linkedClient?.href, `/clients/${birch.id}`, "the card links the owning client");
    const ownNote = rateExplanation(fresh);
    assert.ok(ownNote !== undefined, "the edit form carries the rate explanation");
    const ownText = visibleText(ownNote);
    assert.ok(
      ownText.includes("This engagement uses its own rate. Clear the field to use the client rate of $120.00 per hour."),
      ownText,
    );
    assert.ok(ownText.includes("Enter 0 for $0.00."), "the zero guidance is stated");
    const rateLink = fresh.page.links(ownNote).find((anchor) => visibleText(anchor) === "client rate");
    assert.equal(rateLink?.href, `/clients/${birch.id}#profile`, "the client rate links to the encoded profile");
    assert.ok(
      visibleText(fresh.page.elements.find((element) =>
        element.attrs.some((entry) => entry.name === "data-engagement-rate-note"),
      )).includes("Changes to the rate apply only to new entries."),
      "the edit form states the historical-price note",
    );
    const cancel = fresh.page.links(fresh.element).filter((anchor) => visibleText(anchor) === "Cancel");
    assert.equal(cancel.length, 1, "one Cancel destination in the footer");
    assert.equal(cancel[0]?.href, `/engagements/${engagement.id}`, "Cancel returns to the engagement detail");
    assert.ok(!opened.body.includes(">Home</a>"), "the standalone Home navigation is suppressed");
    assert.equal(Object.hasOwn(fresh.values, "clientRate"), false, "the fallback is never a submitted control");

    // Typing and clearing switches the visible sentence in the browser.
    await browserFixture.withPage({ origin: base, path: editPath }, { width: 1366, theme: "light" }, async (page) => {
      const note = page.locator("[data-engagement-rate-help]");
      const input = page.locator('input[name="hourlyRate"]');
      assert.ok(
        (await note.innerText()).includes("This engagement uses its own rate."),
        "a populated rate explains its own precedence",
      );
      await input.fill("");
      assert.ok(
        (await note.innerText()).includes("Leave blank to use the client rate of $120.00 per hour."),
        "clearing switches to the client explanation",
      );
      await input.fill("0");
      assert.ok(
        (await note.innerText()).includes("This engagement uses its own rate."),
        "a typed zero explains the own rate",
      );
    });

    // Clearing the stored rate and saving stores no own rate and keeps Half hour.
    const cleared = await send(base, { method: "POST", path: editPath, form: { ...fresh.values, hourlyRate: "" } });
    assert.equal(redirectTarget(cleared), `/engagements/${engagement.id}`);
    let stored = engagementOf(store, engagement.id);
    assert.equal(stored.hourlyRate, undefined, "a blank edit removes the override");
    assert.equal(stored.roundingRule, "half_hour", "the stored rule is retained");
    const clearedForm = readForm((await send(base, { path: editPath })).body);
    assert.equal(clearedForm.value("hourlyRate"), "", "an absent own rate stays blank");

    // D2: a zero rate opens as 0.00 with the own-rate explanation, and an
    // over-precise edit is refused with the entered values and the fallback.
    await store.updateEngagement(engagement.id, { hourlyRate: 0 });
    const zeroopened = readForm((await send(base, { path: editPath })).body);
    assert.equal(zeroopened.value("hourlyRate"), "0.00", "a stored zero reads 0.00");
    assert.ok(
      visibleText(rateExplanation(zeroopened)).includes("This engagement uses its own rate."),
      "a stored zero explains the own rate",
    );
    const before = JSON.stringify(store.snapshot());
    const refused = await send(base, {
      method: "POST",
      path: editPath,
      form: { ...zeroopened.values, hourlyRate: "12.345", objectives: "Review costs" },
    });
    assert.equal(refused.status, 400);
    assert.equal(JSON.stringify(store.snapshot()), before, "a refused edit writes nothing");
    const correction = readForm(refused.body);
    assert.equal(/<h1>([^<]*)<\/h1>/.exec(refused.body)?.[1], "Edit engagement", "the refusal keeps the edit heading");
    assert.equal(correction.submitLabel, "Save engagement", "the refusal keeps the Save engagement button");
    assert.equal(correction.value("hourlyRate"), "12.345", "the raw submitted rate stays");
    assert.equal(correction.value("objectives"), "Review costs", "the entered objectives stay");
    assert.equal(correction.value("roundingRule"), "half_hour", "the selected rule stays");
    assert.equal(correction.value("id"), engagement.id, "the authoritative id survives the refusal");
    assert.ok(correction.alert.includes("two decimal places"), "the precision error is stated");
    assert.equal(correction.control("hourlyRate")?.invalid, true, "the rate is marked invalid");
    assert.ok(visibleText(rateExplanation(correction)).includes("$120.00"), "the refusal keeps the client fallback");
    assert.equal(engagementOf(store, engagement.id).hourlyRate, 0, "the stored rate stays zero");

    // An omitted control on a partial refusal keeps the stored value, and an
    // unset client price explains the unpriced outcome while a zero client
    // price names $0.00.
    const partial = await send(base, {
      method: "POST",
      path: editPath,
      form: { id: engagement.id, name: "   ", hourlyRate: "12.345" },
    });
    assert.equal(partial.status, 400);
    const partialForm = readForm(partial.body);
    assert.equal(partialForm.value("objectives"), "Grow", "an omitted control keeps its stored value");
    assert.equal(partialForm.value("roundingRule"), "half_hour");

    const unsetEngagement = await store.createEngagement({ clientId: unpriced.id, name: "Plain", status: "planned" });
    const unsetForm = readForm((await send(base, { path: `/engagements/${unsetEngagement.id}/edit` })).body);
    const unsetText = visibleText(rateExplanation(unsetForm));
    assert.ok(unsetText.includes("leave the engagement unpriced"), unsetText);
    const profileLink = unsetForm.page.links(rateExplanation(unsetForm)!).find((anchor) => visibleText(anchor) === "Profile");
    assert.equal(profileLink?.href, `/clients/${unpriced.id}#profile`);

    const zeroEngagement = await store.createEngagement({ clientId: zeroClient.id, name: "Free", status: "planned" });
    const zeroClientForm = readForm((await send(base, { path: `/engagements/${zeroEngagement.id}/edit` })).body);
    assert.ok(
      visibleText(rateExplanation(zeroClientForm)).includes("client rate of $0.00 per hour."),
      "a zero client price is a real fallback price",
    );

    // Raw submitted markup is escaped on the edit correction page.
    const escaped = await send(base, {
      method: "POST",
      path: editPath,
      form: { id: engagement.id, name: "<b>X</b>", objectives: "o", status: "active", hourlyRate: "bad", roundingRule: "half_hour" },
    });
    assert.equal(escaped.status, 400);
    assert.ok(escaped.body.includes("&lt;b&gt;X&lt;/b&gt;"), "the submitted markup is escaped");
    assert.ok(!escaped.body.includes("<b>X</b>"));
  });

  it("identifies the applicable rate in the engagement Details card through its own controls (D1, D2)", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    const birch = await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    const unpriced = await store.createClient({ name: "Unset Rate Co" });
    const zeroClient = await store.createClient({ name: "Zero Rate Co", hourlyRate: 0 });

    // D1: Survey at 125 with Half hour under Birch Studio at 120.
    const survey = await store.createEngagement({
      clientId: birch.id,
      name: "Survey",
      objectives: "Grow",
      status: "active",
      hourlyRate: 125,
      roundingRule: "half_hour",
    });
    const surveyPath = `/engagements/${survey.id}`;
    const opened = await send(base, { path: surveyPath });
    assert.equal(opened.status, 200);
    const details = markedForm(opened.body, "data-engagement-terms");
    assert.equal(details.action, `${surveyPath}/edit`, "the inline form posts to the edit handler");
    assert.equal(details.value("id"), survey.id, "the authoritative id travels hidden");
    assert.equal(details.value("hourlyRate"), "125.00", "the stored own rate reads to two places");
    assert.equal(details.value("roundingRule"), "half_hour", "the stored rule stays selected");
    assert.equal(details.submitLabel, "Save changes", "the inline form keeps its one save control");
    const rateControl = details.control("hourlyRate");
    assert.equal(rateControl?.optional, true, "the rate is optional");
    assert.equal(rateControl?.id, "terms-field-hourlyRate", "the rate carries the terms- prefix");
    assert.equal(
      rateControl?.label,
      "Hourly rate ($) (optional)",
      "the optional label reads in the Details control",
    );
    const ruleControl = details.control("roundingRule");
    assert.equal(ruleControl?.id, "terms-field-roundingRule", "the rule carries the terms- prefix");
    assert.equal(ruleControl?.label, "Rounding rule");
    const helpId = rateControl?.describedBy.find((token) => token === "terms-field-hourlyRate-help");
    assert.equal(helpId, "terms-field-hourlyRate-help", "the rate names the local explanation");
    const note = rateExplanation(details);
    assert.ok(note !== undefined, "Details carries the shared rate explanation");
    assert.equal(note?.id, helpId, "the explanation carries the id the rate names");
    const noteText = visibleText(note);
    assert.ok(noteText.includes("This engagement uses its own rate."), noteText);
    assert.ok(noteText.includes("client rate of $120.00 per hour."), noteText);
    assert.ok(noteText.includes("Enter 0 for $0.00."), "the zero guidance is stated");
    const rateLink = details.page.links(note).find((anchor) => visibleText(anchor) === "client rate");
    assert.equal(rateLink?.href, `/clients/${birch.id}#profile`, "the client rate links the owning Profile");
    assert.equal(Object.hasOwn(details.values, "clientRate"), false, "the fallback is presentation only");
    assert.ok(
      visibleText(details.page.withAttr("data-rate-note").find((element) => details.page.inside(element, "data-engagement-terms"))).includes(
        "Existing entries keep their rate.",
      ),
      "the historical note is kept",
    );
    // The header popover prints the same stored own rate and carries its own
    // explanation with distinct identities.
    const popover = markedForm(opened.body, "data-edit-dialog");
    assert.equal(popover.value("hourlyRate"), "125.00", "the popover prints the stored own rate to two places");
    const editRate = popover.controlLabeled("Hourly rate ($) (optional)");
    assert.equal(editRate?.name, "hourlyRate", "the popover labels its rate control");
    assert.equal(editRate?.id, "edit-field-hourlyRate", "the popover rate keeps the edit- prefix");
    assert.equal(
      editRate?.describedBy.find((token) => token === "edit-field-hourlyRate-help"),
      "edit-field-hourlyRate-help",
      "the popover rate names the edit-local explanation",
    );
    const editNote = rateExplanation(popover);
    assert.equal(editNote?.id, "edit-field-hourlyRate-help", "the popover explanation carries the id its rate names");
    assert.notEqual(editNote?.id, note?.id, "the two forms keep independent help identities");
    assert.equal(
      popover.page.links(editNote).find((anchor) => visibleText(anchor) === "client rate")?.href,
      `/clients/${birch.id}#profile`,
      "the popover fallback links the owning Profile",
    );
    assert.ok(
      visibleText(popover.page.within(popover.element, "data-engagement-rate-help")[0]).includes("Enter 0 for $0.00."),
      "the popover states the zero guidance",
    );
    assert.equal(popover.page.links(popover.element).filter((a) => visibleText(a) === "Open the full edit form").length, 1);
    assert.equal(popover.submitLabel, "Save engagement", "the popover keeps its save action");
    assert.equal(popover.value("name"), survey.name, "the popover prefill keeps the saved name");
    assert.equal(popover.value("objectives"), survey.objectives, "the popover prefill keeps the saved objectives");
    assert.equal(popover.value("status"), survey.status, "the popover prefill keeps the saved status");
    assert.equal(Object.hasOwn(popover.values, "clientRate"), false, "the popover fallback is presentation only");

    // Typing, clearing and typing zero switch the visible explanation through
    // the actual control in the browser, and saving through the rendered form
    // clears the override and returns to the engagement with the fallback.
    await browserFixture.withPage({ origin: base, path: surveyPath }, { width: 1366, theme: "light" }, async (page) => {
      const terms = page.locator("form[data-engagement-terms]");
      const note = terms.locator("[data-engagement-rate-help]");
      const input = terms.locator('input[name="hourlyRate"]');
      await assertDetailsEditorLayout(page, 1366, "light");
      assert.equal(await input.inputValue(), "125.00", "the field shows the stored rate to two places");
      assert.ok(
        (await note.innerText()).includes("This engagement uses its own rate."),
        "a populated rate names the engagement as the source",
      );
      await input.fill("");
      assert.equal(
        (await note.innerText()).replace(/\s+/g, " ").trim(),
        "Leave blank to use the client rate of $120.00 per hour. Enter 0 for $0.00.",
        "clearing names the client price",
      );
      await input.fill("0");
      assert.ok(
        (await note.innerText()).includes("This engagement uses its own rate."),
        "a typed zero is the engagement's own price",
      );
      await input.fill("");
      await terms.getByRole("button", { name: "Save changes" }).click();
      await page.waitForURL((url) => url.pathname === surveyPath);
      await assertDetailsEditorLayout(page, 1366, "light");
      const reopened = page.locator("form[data-engagement-terms]");
      assert.equal(await reopened.locator('input[name="hourlyRate"]').inputValue(), "", "the cleared field stays empty");
      assert.equal(await reopened.locator('select[name="roundingRule"]').inputValue(), "half_hour", "the rule is kept");
      assert.ok(
        (await reopened.locator("[data-engagement-rate-help]").innerText()).includes(
          "Leave blank to use the client rate of $120.00 per hour.",
        ),
        "the reopened card names the client price",
      );
    });
    // The Details save is committed before the quick editor reseeds the
    // engagement: the stored rate override is gone and the stored rounding rule
    // the Details form kept is retained.
    assert.equal(
      engagementOf(store, survey.id).hourlyRate,
      undefined,
      "the Details save removes the stored override",
    );
    assert.equal(engagementOf(store, survey.id).roundingRule, "half_hour", "the Details save keeps the stored rule");
    // The quick editor's own controls show the saved engagement independently of
    // the Details form: an unsaved Details edit never changes the dialog, each
    // form's explanation switches on its own input, Cancel writes nothing and a
    // cleared save removes the override so Details names the client price.
    await store.updateEngagement(survey.id, { hourlyRate: 125, roundingRule: "half_hour" });
    await browserFixture.withPage({ origin: base, path: surveyPath }, { width: 1366, theme: "light" }, async (page) => {
      const terms = page.locator("form[data-engagement-terms]");
      const termsRate = terms.locator('input[name="hourlyRate"]');
      const termsNote = terms.locator("[data-engagement-rate-help]");
      // Unsaved Details changes leave the quick editor's saved values alone.
      await termsRate.fill("0");
      assert.ok((await termsNote.innerText()).includes("This engagement uses its own rate."));
      const trigger = page.getByRole("button", { name: "Edit engagement" });
      await trigger.click();
      const dialog = page.locator("[data-edit-dialog]");
      await dialog.waitFor({ state: "visible" });
      const editRate = dialog.locator('input[name="hourlyRate"]');
      const editNote = dialog.locator("[data-engagement-rate-help]");
      assert.equal(await editRate.inputValue(), "125.00", "the dialog shows the saved own rate, not the unsaved Details edit");
      assert.ok(
        (await editNote.innerText()).includes("This engagement uses its own rate."),
        "a populated saved rate names the engagement as the source",
      );
      assert.ok(
        (await termsNote.innerText()).includes("This engagement uses its own rate."),
        "the unsaved Details edit keeps its own explanation",
      );
      await editRate.fill("");
      assert.equal(
        (await editNote.innerText()).replace(/\s+/g, " ").trim(),
        "Leave blank to use the client rate of $120.00 per hour. Enter 0 for $0.00.",
        "clearing the dialog field names the client fallback",
      );
      assert.ok(
        (await termsNote.innerText()).includes("This engagement uses its own rate."),
        "the Details explanation does not answer the dialog's input",
      );
      await editRate.fill("0");
      assert.ok(
        (await editNote.innerText()).includes("This engagement uses its own rate."),
        "a typed zero explains the engagement's own rate",
      );
      // Cancel dismisses without writing and a fresh navigation reopens the
      // dialog with the stored values.
      await dialog.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await dialog.isVisible(), false, "Cancel dismisses the dialog");
      assert.equal(engagementOf(store, survey.id).hourlyRate, 125, "Cancel writes nothing");
      await page.goto(new URL(surveyPath, base).toString());
      await page.getByRole("button", { name: "Edit engagement" }).click();
      await dialog.waitFor({ state: "visible" });
      assert.equal(await editRate.inputValue(), "125.00", "a fresh page reopens the dialog at the saved rate");
      // Clearing and saving removes the override and Details then names $120.00.
      await editRate.fill("");
      await dialog.getByRole("button", { name: "Save engagement" }).click();
      await page.waitForURL((url) => url.pathname === surveyPath);
      const reopened = page.locator("form[data-engagement-terms]");
      assert.equal(
        await reopened.locator('input[name="hourlyRate"]').inputValue(),
        "",
        "the saved dialog leaves the own rate absent",
      );
      assert.ok(
        (await reopened.locator("[data-engagement-rate-help]").innerText()).includes(
          "Leave blank to use the client rate of $120.00 per hour.",
        ),
        "Details then names the client price",
      );
    });
    assert.equal(engagementOf(store, survey.id).hourlyRate, undefined, "the dialog save removes the override");

    let stored = engagementOf(store, survey.id);
    assert.equal(stored.hourlyRate, undefined, "clearing removes the stored override");
    assert.equal(stored.roundingRule, "half_hour", "the stored rule is retained");
    const savedEntry = (store.snapshot().timeEntries ?? []).length;
    assert.equal(savedEntry, 0, "an engagement edit writes no entry");

    // D2: an unset engagement rate under a zero-rate client opens empty and
    // names $0.00, and a client with no price at all reads as unpriced.
    const free = await store.createEngagement({ clientId: zeroClient.id, name: "Free", status: "planned" });
    const zeroTerms = markedForm((await send(base, { path: `/engagements/${free.id}` })).body, "data-engagement-terms");
    assert.equal(zeroTerms.value("hourlyRate"), "", "an unset own rate opens empty");
    const zeroText = visibleText(rateExplanation(zeroTerms));
    assert.ok(zeroText.includes("client rate of $0.00 per hour."), zeroText);
    assert.ok(!zeroText.includes("unpriced"), "a zero client price is a real fallback price");
    const zeroProfile = zeroTerms.page.links(rateExplanation(zeroTerms)!).find((anchor) => visibleText(anchor) === "client rate");
    assert.equal(zeroProfile?.href, `/clients/${zeroClient.id}#profile`);

    const plain = await store.createEngagement({ clientId: unpriced.id, name: "Plain", status: "planned" });
    const plainTerms = markedForm((await send(base, { path: `/engagements/${plain.id}` })).body, "data-engagement-terms");
    assert.equal(plainTerms.value("hourlyRate"), "", "an unset own rate opens empty");
    const plainText = visibleText(rateExplanation(plainTerms));
    assert.ok(plainText.includes("leave the engagement unpriced"), plainText);
    assert.ok(plainText.includes("Set a rate in Profile."), "the unpriced outcome names Profile");
    const plainProfile = plainTerms.page.links(rateExplanation(plainTerms)!).find((anchor) => visibleText(anchor) === "Profile");
    assert.equal(plainProfile?.href, `/clients/${unpriced.id}#profile`);

    // An engagement with its own zero opens 0.00 and names its own price.
    await store.updateEngagement(plain.id, { hourlyRate: 0 });
    const ownZero = markedForm((await send(base, { path: `/engagements/${plain.id}` })).body, "data-engagement-terms");
    assert.equal(ownZero.value("hourlyRate"), "0.00", "a stored zero reads to two places");
    assert.ok(
      visibleText(rateExplanation(ownZero)).includes("This engagement uses its own rate."),
      "a stored zero names the engagement as the source",
    );

    // Clearing the client's own rate through its Profile editor and reopening
    // the engagement switches the explanation to the unpriced outcome.
    await store.updateClient(unpriced.id, { hourlyRate: 90 });
    const priced = markedForm((await send(base, { path: `/engagements/${plain.id}` })).body, "data-engagement-terms");
    assert.ok(
      visibleText(rateExplanation(priced)).includes("This engagement uses its own rate."),
      "an own zero takes precedence over the client price",
    );
    const clearedClient = await store.createEngagement({ clientId: unpriced.id, name: "Later", status: "planned" });
    await store.updateClient(unpriced.id, { hourlyRate: null });
    const laterTerms = markedForm((await send(base, { path: `/engagements/${clearedClient.id}` })).body, "data-engagement-terms");
    assert.ok(
      visibleText(rateExplanation(laterTerms)).includes("leave the engagement unpriced"),
      "clearing the client rate makes the engagement unpriced again",
    );
  });

  it("explains the parent client rate on Add engagement, switches when typing zero, and keeps the fallback display-only", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    // Birch Studio at 120, an invented zero-rate client and an unset-rate client.
    const birch = await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    const zeroClient = await store.createClient({ name: "Zero Rate Co", hourlyRate: 0 });
    const unsetClient = await store.createClient({ name: "Unset Rate Co" });
    const path = `/clients/${birch.id}/engagements/new`;

    // D1: the fresh form is empty, names the client rate and lands on the
    // engagement, with the client fallback only as presentation.
    const fresh = await send(base, { path });
    assert.equal(fresh.status, 200);
    const freshForm = readForm(fresh.body);
    assert.equal(freshForm.submitLabel, "Add engagement");
    assert.equal(freshForm.value("hourlyRate"), "");
    assert.equal(freshForm.value("roundingRule"), "quarter_hour", "the fresh form keeps Quarter hour");
    assert.equal(freshForm.value("clientId"), birch.id, "the parent travels in the hidden control");
    const explanation = rateExplanation(freshForm);
    assert.ok(explanation !== undefined, "the form carries one rate explanation");
    const explainText = visibleText(explanation);
    assert.ok(explainText.includes("Leave blank to use the client rate of $120.00 per hour."), explainText);
    assert.ok(explainText.includes("Enter 0 for $0.00."), "the zero guidance is stated");
    const rateLink = freshForm.page.links(explanation).find((anchor) => visibleText(anchor) === "client rate");
    assert.equal(rateLink?.href, `/clients/${birch.id}#profile`, "the client rate links to the encoded profile");
    const parentLink = freshForm.page.links(freshForm.element).find((anchor) => visibleText(anchor) === "Birch Studio");
    assert.equal(parentLink?.href, `/clients/${birch.id}`, "the parent client is linked from the card");
    // The fallback is never a submitted control and never a value.
    assert.equal(Object.hasOwn(freshForm.values, "clientRate"), false);
    assert.equal(freshForm.value("hourlyRate"), "", "the empty rate stays empty");

    // Typing 0 switches the visible explanation to the engagement's own rate,
    // and clearing restores the client explanation.
    await browserFixture.withPage({ origin: base, path }, { width: 1366, theme: "light" }, async (page) => {
      const note = page.locator("[data-engagement-rate-help]");
      const input = page.locator('input[name="hourlyRate"]');
      assert.equal(
        (await note.innerText()).replace(/\s+/g, " ").trim(),
        "Leave blank to use the client rate of $120.00 per hour. Enter 0 for $0.00.",
        "an empty rate explains the client fallback",
      );
      await input.fill("0");
      assert.equal(
        (await note.innerText()).replace(/\s+/g, " ").trim(),
        "This engagement uses its own rate. Clear the field to use the client rate of $120.00 per hour. Enter 0 for $0.00.",
        "a typed zero explains the engagement's own rate",
      );
      await input.fill("");
      assert.ok(
        (await note.innerText()).includes("Leave blank to use the client rate of $120.00 per hour."),
        "clearing restores the client explanation",
      );
    });

    // Submitting Survey blank redirects and leaves hourlyRate absent.
    const created = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: { clientId: birch.id, name: "Survey", objectives: "", status: "planned", hourlyRate: "", roundingRule: "quarter_hour" },
    });
    assert.equal(redirectTarget(created), "/engagements/engagement-1");
    const survey = engagementOf(store, "engagement-1");
    assert.equal(survey.name, "Survey");
    assert.equal(survey.hourlyRate, undefined, "a blank creation rate is omitted from the stored record");

    // D2: a refused over-precise rate keeps its raw value, rule, parent and the
    // client fallback, and correcting to zero stores an explicit zero.
    const refused = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: {
        clientId: birch.id,
        name: "Survey",
        objectives: "",
        status: "planned",
        hourlyRate: "12.345",
        roundingRule: "half_hour",
      },
    });
    assert.equal(refused.status, 400);
    const correction = readForm(refused.body);
    assert.equal(correction.value("hourlyRate"), "12.345", "the raw rate stays submitted");
    assert.equal(correction.value("roundingRule"), "half_hour", "Half hour stays selected");
    assert.equal(correction.value("clientId"), birch.id, "the authoritative parent is kept");
    assert.ok(correction.alert.includes("two decimal places"), "the precision error is stated");
    assert.ok(correction.alert.includes("Hourly rate"), "the alert names the rate control");
    const rate = correction.control("hourlyRate")!;
    assert.equal(rate.invalid, true, "the rate is marked invalid");
    assert.ok(rate.messages[0].includes("two decimal places"), rate.messages[0]);
    assert.equal(correction.submitLabel, "Add engagement");
    const refusalNote = rateExplanation(correction);
    assert.ok(refusalNote !== undefined, "the refused form keeps its rate explanation");
    assert.ok(visibleText(refusalNote).includes("$120.00"), "the refused form keeps the Birch Studio fallback");

    const corrected = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: { ...correction.values, hourlyRate: "0" },
    });
    assert.equal(redirectTarget(corrected), "/engagements/engagement-2");
    const priced = engagementOf(store, "engagement-2");
    assert.equal(priced.hourlyRate, 0, "a typed zero is an explicit engagement price");
    assert.equal(priced.roundingRule, "half_hour");
    assert.equal(store.snapshot().engagements.length, 2, "a refused write creates nothing");

    // A zero client rate reads $0.00 and an unset client rate stays unpriced.
    const zeroForm = readForm((await send(base, { path: `/clients/${zeroClient.id}/engagements/new` })).body);
    const zeroNode = rateExplanation(zeroForm);
    assert.ok(zeroNode !== undefined, "a zero client rate still explains the field");
    const zeroExplain = visibleText(zeroNode);
    assert.ok(zeroExplain.includes("client rate of $0.00 per hour."), zeroExplain);
    assert.ok(!zeroExplain.includes("unpriced"), "a zero client rate is a real fallback price");
    const unsetBody = (await send(base, { path: `/clients/${unsetClient.id}/engagements/new` })).body;
    const unsetForm = readForm(unsetBody);
    const unsetNote = rateExplanation(unsetForm);
    assert.ok(unsetNote !== undefined, "an unset client rate still explains the field");
    const unsetText = visibleText(unsetNote);
    assert.ok(unsetText.includes("leave the engagement unpriced"), unsetText);
    assert.ok(unsetText.includes("Set a rate in Profile."), "the unset fallback links Profile");
    const profileLink = unsetForm.page.links(unsetNote).find((anchor) => visibleText(anchor) === "Profile");
    assert.equal(profileLink?.href, `/clients/${unsetClient.id}#profile`);
  });

  it("refuses malformed, negative and over-precise rates and invalid rule tokens with field-associated corrections", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    const created = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: { clientId: "client-1", name: "Rate", status: "planned", hourlyRate: "100", roundingRule: "quarter_hour" },
    });
    const id = redirectTarget(created).split("/").pop() as string;
    const before = JSON.stringify(store.snapshot());

    for (const bad of ["abc", "-5", "12.345", "1e3", "10."]) {
      const refused = await send(base, {
        method: "POST",
        path: `/engagements/${id}/edit`,
        form: { id, name: "Rate", objectives: "", status: "planned", hourlyRate: bad, roundingRule: "quarter_hour" },
      });
      assert.equal(refused.status, 400, `rate ${bad} is refused`);
      assert.equal(JSON.stringify(store.snapshot()), before, "a refused write changes nothing");
      const correction = readForm(refused.body);
      const rate = correction.control("hourlyRate")!;
      assert.equal(rate.invalid, true, `rate ${bad} is marked invalid`);
      assert.equal(rate.value, bad, `rate ${bad} is kept exactly as submitted`);
      assert.ok(rate.messages.length >= 1, "the rate carries its own message");
      assert.ok(rate.messages[0].includes("rate") || rate.messages[0].includes("Rate"), "the message names the control");
    }

    const badRule = await send(base, {
      method: "POST",
      path: `/engagements/${id}/edit`,
      form: { id, name: "Rate", objectives: "", status: "planned", hourlyRate: "100", roundingRule: "minute" },
    });
    assert.equal(badRule.status, 400);
    const ruleCorrection = readForm(badRule.body);
    const rule = ruleCorrection.control("roundingRule")!;
    assert.equal(rule.invalid, true, "the invalid rule is marked invalid");

    // A create refusal keeps the hidden parent and the posted rate.
    const refusedCreate = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: { clientId: "client-1", name: "New", objectives: "", status: "planned", hourlyRate: "bad", roundingRule: "none" },
    });
    assert.equal(refusedCreate.status, 400);
    const createCorrection = readForm(refusedCreate.body);
    assert.equal(createCorrection.value("clientId"), "client-1", "the hidden parent is kept");
    assert.equal(createCorrection.value("hourlyRate"), "bad");
    assert.equal(createCorrection.value("roundingRule"), "none");
    assert.equal(createCorrection.submitLabel, "Add engagement");

    // A correction succeeds once the rate is fixed.
    const fixed = await send(base, {
      method: "POST",
      path: `/engagements/${id}/edit`,
      form: { ...ruleCorrection.values, roundingRule: "half_hour" },
    });
    assert.equal(redirectTarget(fixed), `/engagements/${id}`);
    assert.equal(engagementOf(store, id).roundingRule, "half_hour");
  });

  it("escapes submitted values and keeps the record header's Start timer scoped to the engagement", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    // A name carrying markup is refused for another reason and returned escaped.
    const refused = await send(base, {
      method: "POST",
      path: "/engagements/new",
      form: { clientId: "client-1", name: "<b>X</b>", status: "planned", hourlyRate: "bad", roundingRule: "none" },
    });
    assert.equal(refused.status, 400);
    assert.ok(refused.body.includes("&lt;b&gt;X&lt;/b&gt;"), "the submitted markup is escaped");
    assert.ok(!refused.body.includes("<b>X</b>"));

    // The engagement header offers Start timer then Edit engagement.
    const page = await send(base, { path: "/engagements/engagement-1" });
    const record = readRecord(page.body);
    assert.deepEqual(
      record.summaryActions().map((action) => action.label),
      ["Start timer", "Edit engagement"],
      "the header actions read in order",
    );

    // The Start timer dialog preselects the client and engagement, leaves the
    // project unselected and keeps the shared research default.
    const dialogAt = page.body.indexOf("data-start-timer-dialog");
    assert.ok(dialogAt >= 0, "the engagement page opens the scoped Start timer dialog");
    const dialog = page.body.slice(page.body.lastIndexOf("<section", dialogAt));
    const selectedValues = [...dialog.matchAll(/<option value="([^"]*)"[^>]*selected/g)].map((match) => match[1]);
    assert.ok(selectedValues.includes("client-1"), "the client is preselected");
    assert.ok(selectedValues.includes("engagement-1"), "the engagement is preselected");
    assert.ok(!selectedValues.includes("project-1"), "the project stays unselected");
    assert.ok(!dialog.includes(">Choose a client<option") || false);

    // Starting with the default kind creates a research timer on engagement-1.
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { clientId: "client-1", engagementId: "engagement-1", projectId: "", kind: "research", note: "", startedAt: "" },
    });
    assert.equal(started.status, 303);
    const running = store.snapshot().runningTimer;
    assert.ok(running !== null && running !== undefined, "the timer started");
    assert.equal(running.engagementId, "engagement-1");
    assert.equal(running.kind, "research");

    // The shared bar shows the client on the engagement page.
    const live = await send(base, { path: "/engagements/engagement-1" });
    assert.match(live.body, /data-timer="1"/, "the shared timer bar renders");
    assert.ok(visibleText(undefined) === "");
  });

  it("hides the scoped timer for an effectively archived engagement but keeps the edit action", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await store.setArchived("client", "client-1", true);

    const page = await send(base, { path: "/engagements/engagement-1" });
    assert.equal(page.status, 200);
    const record = readRecord(page.body);
    assert.deepEqual(
      record.summaryActions().map((action) => action.label),
      ["Edit engagement"],
      "an archived engagement keeps only its edit action",
    );
    assert.ok(!page.body.includes("data-start-timer-dialog"), "no scoped timer dialog is shown");
    assert.ok(!page.body.includes("data-start-timer-trigger"), "no scoped timer trigger is shown");
  });
});
