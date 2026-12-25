/**
 * The shared live timer bar: its two D1 projections, the Chromium screen-lock
 * pause and its guard, the D2 idle prompt and its native idle-stop POST, and the
 * D3 Keep going recovery followed by the prompt's return, an ordinary Stop now
 * POST and the receiving same-origin tab's reconciled dialog.
 *
 * The browser cases render the real shared shell through `renderPage`, serve it
 * with that page's own headers and the shared stylesheet, install a controlled
 * browser clock before navigating, and read the bar by its accessible names and
 * visible text while inspecting the native POST body a form actually sends.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  FormError,
  PAGE_HEADERS,
  escapeHtml,
  pageHeadersFor,
  renderFormError,
  renderPage,
  trustedScriptHash,
  type FieldSpec,
} from "../src/html.ts";
import {
  layoutContextFor,
  layoutContextForFormError,
  renderLayoutDocument,
  type LayoutContext,
} from "../src/layout.ts";
import { localDayOf, localTimeOf, TIME_ACTION_TARGETS } from "../src/time-forms.ts";
import { TIMER_BAR_SCRIPT, timerContextFor, type TimerContext } from "../src/timer-bar.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";
import { readForm, type FormPage } from "./form-page.ts";
import { attrOf, visibleText, type PageElement } from "./page-reader.ts";
import { readShell, type ShellPage } from "./shell-page.ts";

const START = "2026-12-21T09:00:00.000Z";
const REFERENCE = "2026-12-21T09:42:18.000Z";
const IDLE_BASELINE = "2026-12-21T09:20:00.000Z";
const IDLE_KEY = `devmesh.timer.idle.${START}`;

const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "timer-bar-"));
  roots.push(dir);
  return dir;
}

interface MutableClock {
  readonly now: () => Date;
  set(at: string): void;
}

function mutableClock(at: string): MutableClock {
  let instant = new Date(at);
  return {
    now: () => new Date(instant.getTime()),
    set(next: string) {
      instant = new Date(next);
    },
  };
}

async function seededTimer(
  options: { readonly pauseAt?: string; readonly clientName?: string; readonly start?: string } = {},
): Promise<{ readonly store: Store; readonly snapshot: Snapshot; readonly clock: MutableClock }> {
  const start = options.start ?? START;
  const clock = mutableClock(start);
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  await store.createClient({ name: options.clientName ?? "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100 });
  clock.set(start);
  await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "research" });
  if (options.pauseAt !== undefined) {
    clock.set(options.pauseAt);
    await store.pauseTimer();
  }
  return { store, snapshot: store.snapshot(), clock };
}

function timerLayout(snapshot: Snapshot, reference: string, timer?: TimerContext): LayoutContext {
  return layoutContextFor("/", snapshot, timer ?? timerContextFor(snapshot, new Date(reference)));
}

/**
 * The timer context one response builds with an explicit server zone and offset,
 * so a fixture can hold the zone fixed while the offset changes across a
 * daylight-saving transition.
 */
function zonedTimer(snapshot: Snapshot, reference: string, offsetMinutes: number): TimerContext {
  const timer = timerContextFor(snapshot, new Date(reference));
  assert.ok(timer !== undefined, "the seeded session has a timer context");
  return { ...timer, serverTimeZone: "America/New_York", serverOffsetMinutes: offsetMinutes };
}

interface PostedForm {
  readonly path: string;
  readonly fields: Readonly<Record<string, string>>;
}

/**
 * Serve one rendered document under the timer origin with its own headers and
 * sheet, pausing the controlled clock exactly at `at` so the page reads the
 * literal instants of an example. The document, stylesheet and POST routes live
 * on the browser context so a second tab of the same origin shares them; the
 * controlled clock is the context's too. Storage is seeded once per browser tab
 * so a later navigation cannot overwrite the interaction a Resume POST
 * recorded; an untrusted click's submission is cancelled in the fixture only;
 * a captured pause POST answers 204 when `pauseStatus` asks for it so the
 * document survives a lock pause; and when a resumed document is supplied it
 * answers `/` after the Resume POST has been captured. Returns the origin so a
 * test can navigate again by itself.
 */
async function openRendered(
  page: BrowserPage,
  rendered: ReturnType<typeof renderPage>,
  options: {
    readonly at: string;
    readonly posts: PostedForm[];
    readonly storage?: Readonly<Record<string, unknown>>;
    readonly resumed?: ReturnType<typeof renderPage>;
    readonly pauseStatus?: number;
  },
): Promise<string> {
  const origin = "http://timer.test";
  await page.clock.install({ time: new Date(options.at) });
  await page.clock.pauseAt(new Date(options.at));
  await page.addInitScript(() => {
    window.addEventListener(
      "click",
      (event) => {
        if (event.isTrusted === false) document.documentElement.dataset.timerSyntheticClick = "1";
      },
      true,
    );
    document.addEventListener(
      "submit",
      (event) => {
        if (document.documentElement.dataset.timerSyntheticClick !== "1") return;
        delete document.documentElement.dataset.timerSyntheticClick;
        event.preventDefault();
      },
      true,
    );
  });
  if (options.storage !== undefined) {
    await page.addInitScript((entries: Readonly<Record<string, unknown>>) => {
      try {
        if (window.sessionStorage.getItem("timerFixtureSeeded") === "1") return;
        window.sessionStorage.setItem("timerFixtureSeeded", "1");
        for (const [key, value] of Object.entries(entries)) {
          window.localStorage.setItem(key, JSON.stringify(value));
        }
      } catch {
        // A document whose storage is unavailable keeps the script's memory fallback.
      }
    }, options.storage);
  }
  await page.context().route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "POST") {
      options.posts.push({
        path: url.pathname,
        fields: Object.fromEntries(new URLSearchParams(request.postData() ?? "")),
      });
      if (options.pauseStatus === 204 && url.pathname === TIME_ACTION_TARGETS["timer-pause"]) {
        await route.fulfill({ status: 204, body: "" });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
        body: "<!doctype html><html lang=\"en\"><body><p>submitted</p></body></html>",
      });
      return;
    }
    if (url.pathname === "/") {
      const document = options.resumed !== undefined && options.posts.length > 0 ? options.resumed : rendered;
      await route.fulfill({ status: 200, headers: { ...document.headers }, body: document.html });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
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
  return origin;
}


/** Wait in real time until the fixture's generic submitted response has rendered. */
async function waitForSubmitted(page: BrowserPage): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const body = await page
      .evaluate(() => document.body?.textContent ?? "")
      .catch(() => "");
    if (body === "submitted") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("the captured form POST rendered its submitted response");
}

/** Reach the Resume control with real Tab presses, so Enter activates it natively. */
async function tabToResume(page: BrowserPage): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await page.keyboard.press("Tab");
    const label = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
    if (label === "Resume timer") return;
  }
  assert.fail("the Resume control is reachable from the keyboard");
}

function timerRegion(page: BrowserPage) {
  return page.getByRole("region", { name: "Running timer" });
}

/** Read the shared interaction instant one page has stored for a session. */
async function storedInteraction(page: BrowserPage, startedAt: string): Promise<number | null> {
  return await page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as { at?: unknown };
      return typeof parsed.at === "number" ? parsed.at : null;
    } catch {
      return null;
    }
  }, `devmesh.timer.idle.${startedAt}`);
}

/** True when the idle dialog is closed, read by its accessible heading. */
async function idlePromptCount(page: BrowserPage): Promise<number> {
  return await page.getByRole("heading", { name: "Still on this?" }).count();
}

function clockText(page: BrowserPage): Promise<string> {
  return timerRegion(page).locator("[data-timer-clock]").innerText();
}

/** The visible duration, machine duration and accessible label of the shared clock, read together. */
async function clockReading(
  page: BrowserPage,
): Promise<{ readonly text: string; readonly datetime: string; readonly label: string }> {
  const clock = timerRegion(page).locator("[data-timer-clock]");
  return {
    text: (await clock.innerText()).trim(),
    datetime: (await clock.getAttribute("datetime")) ?? "",
    label: (await clock.getAttribute("aria-label")) ?? "",
  };
}

/** Count the non-overlapping occurrences of one word in a block of visible text. */
function occurrences(text: string, word: string): number {
  return text.split(word).length - 1;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const EMPTY_BOX: Box = { x: 0, y: 0, width: 0, height: 0 };

/** The rendered box of one element, or an empty box when it draws nothing. */
async function renderedBox(locator: {
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}): Promise<Box> {
  const box = await locator.boundingBox();
  return box === null ? EMPTY_BOX : { x: box.x, y: box.y, width: box.width, height: box.height };
}

/** True when an element draws a non-empty box. */
function drawn(box: Box): boolean {
  return box.width > 0 && box.height > 0;
}

/** Wait in real time until the receiving tab has recorded one storage event. */
async function waitForStorageKey(page: BrowserPage, key: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const seen = await page.evaluate(
      () => (window as unknown as { __storageKeys?: string[] }).__storageKeys ?? [],
    );
    if (seen.includes(key)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`the receiving tab recorded a storage event for ${key}`);
}

/** Wait in real time until a tab shows the requested number of idle headings. */
async function waitForPromptCount(page: BrowserPage, expected: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if ((await idlePromptCount(page)) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`the idle dialog count reached ${expected}`);
}

function expectedScriptHash(): string {
  const digest = createHash("sha256").update(Buffer.from(TIMER_BAR_SCRIPT, "utf8")).digest("base64");
  return `sha256-${digest}`;
}

describe("timer bar: D1 rendered clock, duration and accessible label agree", () => {
  /** Render the seeded session with one overridden elapsed value and read its clock. */
  async function initialClock(elapsedMs: number): Promise<void> {
    const { snapshot } = await seededTimer();
    const timer = timerContextFor(snapshot, new Date(REFERENCE));
    assert.ok(timer !== undefined, "the seeded session has a timer context");
    const rendered = renderPage(
      "Home",
      "<p>body</p>",
      timerLayout(snapshot, REFERENCE, { ...timer, elapsedMs }),
    );
    const shell = readShell(rendered.html);
    const region = runningTimers(shell)[0];
    assert.ok(region !== undefined, "the rendered page carries one Running timer region");
    const clock = shell.page.within(region, "data-timer-clock")[0];
    assert.ok(clock !== undefined, "the bar carries its shared clock");
    const expected = (() => {
      const total = Math.max(0, Math.floor(elapsedMs / 1000));
      const pad = (value: number) => String(value).padStart(2, "0");
      return {
        text: `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`,
        datetime: `PT${Math.floor(total / 3600)}H${Math.floor((total % 3600) / 60)}M${total % 60}S`,
        label: `${Math.floor(total / 60)} minutes, ${total % 60} seconds`,
      };
    })();
    assert.equal(visibleText(clock), expected.text, `${elapsedMs}: the visible clock reads nonnegative whole seconds`);
    assert.equal(attrOf(clock, "datetime"), expected.datetime, `${elapsedMs}: the machine duration matches the clock`);
    assert.equal(attrOf(clock, "aria-label"), expected.label, `${elapsedMs}: the accessible label matches the clock`);
  }

  it("reads one clamped elapsed time for a negative elapsed value", async () => {
    await initialClock(-7500);
  });

  it("rounds a fractional elapsed second down for the clock, duration and label", async () => {
    await initialClock(2538999);
  });

  it("keeps the whole duration, including over an hour, in the clock, duration and label", async () => {
    await initialClock(3962000);
  });
});

describe("timer bar: D1 rendered shell states", () => {
  it("shows the active North research session at 00:42:18 with Pause and Stop", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: REFERENCE, posts });
      const timer = timerRegion(page);
      assert.equal(await timer.getByText("North", { exact: true }).isVisible(), true, "the bar shows the client name");
      assert.equal(await timer.getByText("Research", { exact: true }).isVisible(), true, "the bar shows the kind");
      const clock = await clockReading(page);
      assert.equal(clock.text, "00:42:18", "the clock reads the projected elapsed time");
      assert.equal(clock.label, "42 minutes, 18 seconds", "the clock names the same duration");
      const pause = timer.getByRole("button", { name: "Pause timer" });
      const stop = timer.getByRole("button", { name: "Stop timer and review draft" });
      assert.equal(await pause.isVisible(), true, "the Pause control is offered");
      assert.equal(await stop.isVisible(), true, "the Stop control is offered");
      // Each control draws its glyph alone at rest: the short caption is taken
      // out of the flow until the control is hovered or focused.
      for (const [name, button, caption] of [
        ["Pause", pause, "Pause"],
        ["Stop", stop, "Stop"],
      ] as const) {
        const glyph = await renderedBox(button.locator("svg").first());
        const control = await renderedBox(button);
        assert.equal(drawn(glyph), true, `the ${name} glyph is drawn`);
        assert.ok(
          glyph.x >= control.x && glyph.y >= control.y && glyph.x + glyph.width <= control.x + control.width && glyph.y + glyph.height <= control.y + control.height,
          `the ${name} glyph sits inside its own control`,
        );
        assert.ok(control.height >= 44 && control.width >= 44, `the ${name} control keeps a reachable target`);
        const captionBox = await renderedBox(button.locator("span").first());
        assert.equal(drawn(captionBox), false, `the ${name} caption draws nothing at rest`);
        assert.equal(
          await button.locator("span").first().textContent(),
          caption,
          `the ${name} caption still names the action`,
        );
      }
      assert.equal(await timer.getByRole("button", { name: "Resume timer" }).count(), 0, "no Resume control is shown");
      assert.equal(
        await timer.locator('form[data-timer-action="pause"]').getAttribute("action"),
        TIME_ACTION_TARGETS["timer-pause"],
        "Pause posts to the guarded pause target",
      );
      assert.equal(
        await timer.locator('form[data-timer-action="pause"] input[name="startedAt"]').inputValue(),
        START,
        "Pause carries the canonical session identity",
      );
      assert.equal(
        await timer.locator('form[data-timer-action="stop"]').getAttribute("action"),
        TIME_ACTION_TARGETS["timer-stop"],
        "Stop posts to the guarded stop target",
      );
      assert.equal(
        await timer.locator('form[data-timer-action="stop"] input[name="startedAt"]').inputValue(),
        START,
        "Stop carries the canonical session identity",
      );
      await page.clock.runFor(1000);
      assert.equal(await clockText(page), "00:42:19", "the clock advances from timestamps on a later tick");
      assert.equal(posts.length, 0, "no form posts without a person choosing one");
    });
  });

  it("shows the paused session at 00:42:18 with Resume and Stop and review, frozen against clock advancement", async () => {
    const { snapshot } = await seededTimer({ pauseAt: REFERENCE });
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, "2026-12-21T10:00:00.000Z"));
    await withDetachedPage({ width: 390, theme: "dark" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: "2026-12-21T10:00:00.000Z", posts });
      const timer = timerRegion(page);
      assert.equal(await timer.getByText("North", { exact: true }).isVisible(), true, "the paused bar keeps the client name");
      assert.equal(await timer.getByText("Research", { exact: true }).isVisible(), true, "the paused bar keeps the kind");
      const frozen = await clockReading(page);
      assert.equal(frozen.text, "00:42:18", "the paused clock shows the frozen duration");
      assert.equal(frozen.label, "42 minutes, 18 seconds", "the paused clock names the frozen duration");
      const paused = timer.locator("[data-timer-paused]");
      assert.equal(await paused.isVisible(), true, "the paused disclosure is open");
      assert.equal(
        (await paused.locator("summary").innerText()).trim(),
        "Paused",
        "the open disclosure reads Paused and repeats no duration of its own",
      );
      assert.equal(await paused.locator("time").count(), 0, "the paused disclosure carries no second clock");
      const pausedText = await paused.innerText();
      for (const action of ["Resume", "Stop and review"]) {
        assert.ok(pausedText.includes(action), `the paused disclosure shows the ${action} action`);
      }
      const shown = async () => occurrences(await timer.innerText(), "00:42:18");
      assert.equal(await shown(), 1, "the paused bar shows 00:42:18 exactly once with the disclosure open");
      assert.equal(
        await timer.getByRole("button", { name: "Resume timer" }).isVisible(),
        true,
        "the Resume control is offered",
      );
      assert.equal(
        await timer.getByRole("button", { name: "Stop and review timer" }).isVisible(),
        true,
        "the Stop and review control is offered",
      );
      assert.equal(await timer.getByRole("button", { name: "Pause timer" }).count(), 0, "no Pause control is shown while paused");
      assert.equal(
        await timer.locator('form[data-timer-action="resume"]').getAttribute("action"),
        TIME_ACTION_TARGETS["timer-resume"],
        "Resume posts to the guarded resume target",
      );
      assert.equal(
        await timer.locator('form[data-timer-action="resume"] input[name="startedAt"]').inputValue(),
        START,
        "Resume carries the canonical session identity",
      );
      assert.equal(
        await timer.locator('form[data-timer-action="stop"]').getAttribute("action"),
        TIME_ACTION_TARGETS["timer-stop"],
        "the paused Stop control posts to the guarded stop target",
      );
      assert.equal(
        await timer.locator('form[data-timer-action="stop"] input[name="startedAt"]').inputValue(),
        START,
        "the paused Stop control carries the canonical session identity",
      );

      // Over an hour of browser time the paused duration stays frozen.
      await page.clock.fastForward(60 * 60 * 1000);
      assert.equal((await clockReading(page)).text, "00:42:18", "the paused clock stays frozen after a clock jump");
      assert.equal(await shown(), 1, "the frozen 00:42:18 is still shown once after an hour");

      // Collapsing the disclosure hides both actions and leaves one clock.
      await paused.locator("summary").click();
      await page.clock.fastForward(60 * 60 * 1000);
      assert.equal(
        await timer.getByRole("button", { name: "Resume timer" }).isVisible(),
        false,
        "a collapsed paused disclosure hides Resume",
      );
      assert.equal(
        await timer.getByRole("button", { name: "Stop and review timer" }).isVisible(),
        false,
        "a collapsed paused disclosure hides Stop and review",
      );
      assert.equal((await clockReading(page)).text, "00:42:18", "the frozen clock stays visible while collapsed");
      assert.equal(await shown(), 1, "exactly one frozen 00:42:18 is visible while collapsed");

      // Reopening restores both actions and still shows one frozen duration.
      await paused.locator("summary").click();
      assert.equal(
        await timer.getByRole("button", { name: "Resume timer" }).isVisible(),
        true,
        "reopening the disclosure restores Resume",
      );
      assert.equal(
        await timer.getByRole("button", { name: "Stop and review timer" }).isVisible(),
        true,
        "reopening the disclosure restores Stop and review",
      );
      assert.equal((await clockReading(page)).text, "00:42:18", "the reopened clock is still frozen at 00:42:18");
      assert.equal(await shown(), 1, "exactly one frozen 00:42:18 remains visible after reopening");
      assert.equal(
        await page.getByRole("heading", { name: "Still on this?" }).count(),
        0,
        "a paused session opens no idle prompt",
      );
      assert.equal(posts.length, 0, "no form posts while paused");

      // Resume and Stop and review each submit the original session identity
      // from their own copy of the open paused document.
      for (const [name, path] of [
        ["Resume timer", TIME_ACTION_TARGETS["timer-resume"]],
        ["Stop and review timer", TIME_ACTION_TARGETS["timer-stop"]],
      ] as const) {
        const submitted: PostedForm[] = [];
        await openRendered(page, rendered, { at: "2026-12-21T10:00:00.000Z", posts: submitted });
        await timerRegion(page).getByRole("button", { name }).click();
        await waitForSubmitted(page);
        assert.equal(submitted.length, 1, `${name} submits its own form once`);
        assert.equal(submitted[0].path, path, `${name} posts to its guarded target`);
        assert.deepEqual(submitted[0].fields, { startedAt: START }, `${name} carries the original session identity`);
      }
    });
  });

  it("reveals each active control's caption on hover and keyboard focus without moving the buttons", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: REFERENCE, posts });
      const pause = timerRegion(page).getByRole("button", { name: "Pause timer" });
      const stop = timerRegion(page).getByRole("button", { name: "Stop timer and review draft" });
      const before = { pause: await renderedBox(pause), stop: await renderedBox(stop) };
      const pauseCaption = pause.locator("span").first();
      const stopCaption = stop.locator("span").first();
      assert.equal(drawn(await renderedBox(pauseCaption)), false, "the Pause caption draws nothing at rest");
      assert.equal(drawn(await renderedBox(stopCaption)), false, "the Stop caption draws nothing at rest");

      await pause.hover();
      const hovered = await renderedBox(pauseCaption);
      assert.equal(drawn(hovered), true, "hovering Pause reveals its caption");
      assert.equal((await pauseCaption.innerText()).trim(), "Pause", "the revealed Pause caption reads Pause");
      assert.equal(drawn(await renderedBox(stopCaption)), false, "hovering Pause leaves the Stop caption hidden");
      assert.deepEqual(await renderedBox(pause), before.pause, "hovering Pause does not move its button");
      assert.deepEqual(await renderedBox(stop), before.stop, "hovering Pause does not move the Stop button");

      // Move the pointer away and reach Stop with the keyboard instead.
      await page.mouse.move(0, 0);
      await page.keyboard.press("Tab");
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const label = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
        if (label === "Stop timer and review draft") break;
        await page.keyboard.press("Tab");
      }
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
        "Stop timer and review draft",
        "the keyboard reaches the Stop control",
      );
      const focused = await renderedBox(stopCaption);
      assert.equal(drawn(focused), true, "keyboard focus reveals the Stop caption");
      assert.equal((await stopCaption.innerText()).trim(), "Stop", "the revealed Stop caption reads Stop");
      assert.deepEqual(await renderedBox(stop), before.stop, "focusing Stop does not move its button");
      assert.equal(drawn(await renderedBox(pauseCaption)), false, "focusing Stop leaves the Pause caption hidden");
      assert.equal(posts.length, 0, "hovering and focusing submit nothing");
    });
  });

  it("keeps the visible clock, datetime and accessible label in step on one open document", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, IDLE_BASELINE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: IDLE_BASELINE, posts });
      assert.deepEqual(
        await clockReading(page),
        { text: "00:20:00", datetime: "PT0H20M0S", label: "20 minutes, 0 seconds" },
        "the initial render states 20 minutes in its clock, duration and accessible label",
      );
      assert.equal(await idlePromptCount(page), 0, "the fresh page opens no idle prompt");

      // A trusted keypress at 10:00Z records the session's interaction without navigating.
      await page.clock.fastForward(Date.parse("2026-12-21T10:00:00.000Z") - Date.parse(IDLE_BASELINE));
      await page.keyboard.press("Shift");
      assert.equal(
        await storedInteraction(page, START),
        Date.parse("2026-12-21T10:00:00.000Z"),
        "the trusted keypress records 10:00Z as the interaction instant",
      );

      // 50 more minutes on the same document: 110 whole minutes elapsed.
      await page.clock.fastForward(Date.parse("2026-12-21T10:50:00.000Z") - Date.parse("2026-12-21T10:00:00.000Z"));
      assert.deepEqual(
        await clockReading(page),
        { text: "01:50:00", datetime: "PT1H50M0S", label: "110 minutes, 0 seconds" },
        "at 10:50Z the clock, duration and accessible label all read 110 minutes",
      );
      assert.equal(await idlePromptCount(page), 0, "the recent interaction keeps the idle prompt closed");

      // Two seconds later on the same document: 110 minutes 2 seconds.
      await page.clock.runFor(2000);
      assert.deepEqual(
        await clockReading(page),
        { text: "01:50:02", datetime: "PT1H50M2S", label: "110 minutes, 2 seconds" },
        "two seconds later the clock, duration and accessible label all read 110 minutes 2 seconds",
      );
      assert.equal(await idlePromptCount(page), 0, "the idle prompt stays closed two seconds later");
    });
  });
});

describe("timer bar: D2 the 1366 px light header runs Location, timer, New record", () => {
  it("places the shared timer between the Location breadcrumb and New record with a readable clock", async () => {
    const { snapshot } = await seededTimer({ clientName: "Northwind Advisory" });
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: REFERENCE, posts });
      const timer = timerRegion(page);
      assert.equal(
        await timer.getByText("Northwind Advisory", { exact: true }).isVisible(),
        true,
        "the bar names the client",
      );
      assert.equal(await timer.getByText("Research", { exact: true }).isVisible(), true, "the bar names the kind");
      const clock = await clockReading(page);
      assert.deepEqual(
        { text: clock.text, label: clock.label },
        { text: "00:42:18", label: "42 minutes, 18 seconds" },
        "the clock reads 00:42:18 and names the same duration",
      );
      const breadcrumb = await renderedBox(page.getByRole("navigation", { name: "Location" }).first());
      const timerBox = await renderedBox(timer);
      const newRecord = await renderedBox(page.locator(".new-menu > summary").first());
      assert.ok(breadcrumb.x + breadcrumb.width <= timerBox.x, "the timer follows the Location breadcrumb on the row");
      assert.ok(timerBox.x + timerBox.width <= newRecord.x, "New record follows the timer on the row");
      assert.ok(Math.abs(timerBox.y + timerBox.height / 2 - (newRecord.y + newRecord.height / 2)) <= 12, "the timer and New record share one row");
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
        true,
        "the header fits the 1366 px viewport without sideways scrolling",
      );
      const clockBox = await renderedBox(timer.locator("[data-timer-clock]"));
      assert.ok(clockBox.width >= 60 && clockBox.height > 0, "the clock keeps its own readable room in the bar");
      for (const [name, control] of [
        ["Pause", timer.getByRole("button", { name: "Pause timer" })],
        ["Stop", timer.getByRole("button", { name: "Stop timer and review draft" })],
      ] as const) {
        const box = await renderedBox(control);
        assert.ok(box.width >= 44 && box.height >= 44, `${name} keeps a reachable target in the header`);
        assert.ok(
          box.x >= timerBox.x && box.x + box.width <= timerBox.x + timerBox.width + 1,
          `${name} stays inside the timer bar`,
        );
      }
      assert.equal(posts.length, 0, "laying out the header submits nothing");
    });
  });
});

describe("timer bar: D2 active controls submit their own native POST", () => {
  it("submits Pause and Stop from separate copies of the running session with the original startedAt", async () => {
    const { snapshot } = await seededTimer({ clientName: "Northwind Advisory" });
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    for (const [name, path] of [
      ["Pause timer", TIME_ACTION_TARGETS["timer-pause"]],
      ["Stop timer and review draft", TIME_ACTION_TARGETS["timer-stop"]],
    ] as const) {
      await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
        const posts: PostedForm[] = [];
        await openRendered(page, rendered, { at: REFERENCE, posts });
        await timerRegion(page).getByRole("button", { name }).click();
        await waitForSubmitted(page);
        assert.equal(posts.length, 1, `${name} submits its own form once`);
        assert.equal(posts[0].path, path, `${name} posts to its guarded target`);
        assert.deepEqual(posts[0].fields, { startedAt: START }, `${name} carries the original session identity`);
      });
    }
  });

  it("submits the active controls from the keyboard alone", async () => {
    const { snapshot } = await seededTimer({ clientName: "Northwind Advisory" });
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    for (const [name, path] of [
      ["Pause timer", TIME_ACTION_TARGETS["timer-pause"]],
      ["Stop timer and review draft", TIME_ACTION_TARGETS["timer-stop"]],
    ] as const) {
      await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
        const posts: PostedForm[] = [];
        await openRendered(page, rendered, { at: REFERENCE, posts });
        for (let attempt = 0; attempt < 40; attempt += 1) {
          await page.keyboard.press("Tab");
          const label = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
          if (label === name) break;
        }
        assert.equal(
          await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
          name,
          `the keyboard reaches ${name}`,
        );
        await page.keyboard.press("Enter");
        await waitForSubmitted(page);
        assert.equal(posts.length, 1, `${name} submits its own form once from the keyboard`);
        assert.equal(posts[0].path, path, `${name} posts to its guarded target from the keyboard`);
        assert.deepEqual(posts[0].fields, { startedAt: START }, `${name} carries the original session identity from the keyboard`);
      });
    }
  });
});

describe("timer bar: D3 the 390 px dark active bar keeps its own row and controls", () => {
  it("puts the timer below the header controls on a phone and keeps every control reachable", async () => {
    const { snapshot } = await seededTimer({ clientName: "Northwind Advisory" });
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 390, theme: "dark" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: REFERENCE, posts });
      const timer = timerRegion(page);
      assert.equal(await timer.getByText("Northwind Advisory", { exact: true }).isVisible(), true, "the phone bar names the client");
      assert.equal(await timer.getByText("Research", { exact: true }).isVisible(), true, "the phone bar names the kind");
      const timerBox = await renderedBox(timer);
      const menu = await renderedBox(page.locator(".phone-menu > summary").first());
      assert.ok(timerBox.y >= menu.y + menu.height - 1, "the timer takes its own row below the header controls");
      assert.ok(timerBox.x >= 0 && timerBox.x + timerBox.width <= 391, "the timer row stays within the 390 px viewport");
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
        true,
        "the phone header fits without sideways scrolling",
      );
      const clockBox = await renderedBox(timer.locator("[data-timer-clock]"));
      assert.ok(clockBox.width >= 60 && clockBox.height > 0, "the clock stays readable at 390 px");
      let previousRight = -1;
      for (const [name, control] of [
        ["Pause", timer.getByRole("button", { name: "Pause timer" })],
        ["Stop", timer.getByRole("button", { name: "Stop timer and review draft" })],
      ] as const) {
        const box = await renderedBox(control);
        assert.ok(box.width >= 44 && box.height >= 44, `${name} keeps a reachable target on the phone`);
        assert.ok(box.x >= timerBox.x && box.x + box.width <= timerBox.x + timerBox.width + 1, `${name} stays inside the phone row`);
        assert.ok(box.x >= previousRight, `${name} does not overlap the control before it`);
        previousRight = box.x + box.width;
        assert.ok(
          clockBox.x + clockBox.width <= box.x + 1,
          `the clock does not overlap the ${name} control`,
        );
      }
      assert.equal(await idlePromptCount(page), 0, "the phone page opens no idle prompt");
    });
  });
});

describe("timer bar: D1 Chromium screen lock pauses once per locked period", () => {
  /**
   * Install the idle-detection fixtures Chromium's own API exposes: a granted
   * (or refused) permission query and an EventTarget-based detector whose
   * `screenState` and `userState` a test drives, recording the threshold it was
   * started with and the one started instance. No permission is ever requested.
   */
  async function installIdleDetector(
    page: BrowserPage,
    permission: "granted" | "denied" | "rejected",
  ): Promise<void> {
    await page.addInitScript((answer: string) => {
      const state: {
        threshold: number | null;
        instance: EventTarget | null;
        requested: string[];
      } = { threshold: null, instance: null, requested: [] };
      (window as unknown as { __idleDetector: typeof state }).__idleDetector = state;
      const permissions = {
        state: answer === "denied" ? "denied" : "granted",
        query(request: { name?: string }) {
          state.requested.push(String(request.name));
          if (answer === "rejected") return Promise.reject(new Error("idle detection unavailable"));
          return Promise.resolve({ state: this.state, onchange: null, addEventListener() {}, removeEventListener() {} });
        },
      };
      Object.defineProperty(navigator, "permissions", { configurable: true, get: () => permissions });
      class FakeIdleDetector extends EventTarget {
        screenState = "unlocked";
        screenLockState = "unlocked";
        userState = "active";
        start(options?: { threshold?: number }) {
          state.threshold = options?.threshold ?? null;
          state.instance = this;
          return Promise.resolve();
        }
      }
      Object.defineProperty(window, "IdleDetector", { configurable: true, writable: true, value: FakeIdleDetector });
    }, permission);
  }

  interface IdleFixture {
    threshold: number | null;
    instance: EventTarget | null;
    requested: string[];
  }

  async function idleFixture(page: BrowserPage): Promise<IdleFixture> {
    return await page.evaluate(() => {
      const state = (window as unknown as { __idleDetector: IdleFixture }).__idleDetector;
      return { threshold: state.threshold, instance: state.instance, requested: state.requested };
    });
  }

  /** Set the detector's own states and dispatch one change event on it. */
  async function notifyDetector(page: BrowserPage, screenState: string, userState: string): Promise<void> {
    await page.evaluate(
      ([screen, user]) => {
        const detector = (window as unknown as { __idleDetector: { instance: EventTarget & { screenState: string; userState: string } } }).__idleDetector.instance;
        if (detector === null) throw new Error("the timer script started no IdleDetector instance");
        detector.screenState = String(screen);
        detector.userState = String(user);
        detector.dispatchEvent(new Event("change"));
      },
      [screenState, userState],
    );
  }

  async function pausePosts(page: BrowserPage, posts: PostedForm[], count: number): Promise<PostedForm[]> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const pause = posts.filter((post) => post.path === TIME_ACTION_TARGETS["timer-pause"]);
      if (pause.length >= count) return pause;
      await page.waitForTimeout(10);
    }
    return posts.filter((post) => post.path === TIME_ACTION_TARGETS["timer-pause"]);
  }

  it("ignores user inactivity, pauses once on a screen lock, rearms on unlock and leaves manual Pause available", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await installIdleDetector(page, "granted");
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: REFERENCE, posts, pauseStatus: 204 });
      let fixture = await idleFixture(page);
      assert.equal(fixture.threshold, 90 * 60000, "the detector starts with the configured 90-minute threshold");
      assert.deepEqual(fixture.requested, ["idle-detection"], "only the existing granted-permission query reads the permission");
      assert.equal(posts.length, 0, "no pause is posted before any screen-lock signal");
      assert.equal(await idlePromptCount(page), 0, "a running timer with an unlocked screen opens no prompt");

      // User inactivity alone leaves the timer running.
      await notifyDetector(page, "unlocked", "idle");
      await page.waitForTimeout(50);
      assert.deepEqual(posts, [], "user inactivity submits no pause");

      // The first locked notification submits the existing native pause form once.
      await notifyDetector(page, "locked", "idle");
      const first = await pausePosts(page, posts, 1);
      assert.equal(first.length, 1, "a screen lock submits the pause form once");
      assert.equal(first[0].path, TIME_ACTION_TARGETS["timer-pause"], "the lock pause posts to the guarded pause target");
      assert.deepEqual(first[0].fields, { startedAt: START }, "the lock pause carries only the canonical session identity");

      // A duplicate locked notification in the same lock period submits nothing more.
      await notifyDetector(page, "locked", "idle");
      await page.waitForTimeout(80);
      assert.equal(posts.length, 1, "a repeated locked notification submits no second pause");

      // Unlocking rearms the guard; the next lock pauses again.
      await notifyDetector(page, "unlocked", "active");
      await notifyDetector(page, "locked", "idle");
      const rearmed = await pausePosts(page, posts, 2);
      assert.equal(rearmed.length, 2, "an unlocked screen rearms the lock pause guard");
      assert.deepEqual(rearmed[1].fields, { startedAt: START }, "the rearmed lock pause carries only the session identity");
      assert.equal(rearmed[1].path, TIME_ACTION_TARGETS["timer-pause"], "the rearmed lock pause posts to the guarded pause target");

      // A person can still pause by hand after the detector ran.
      await timerRegion(page).getByRole("button", { name: "Pause timer" }).click();
      const manual = await pausePosts(page, posts, 3);
      assert.equal(manual.length, 3, "the manual Pause control stays available");
      assert.deepEqual(manual[2].fields, { startedAt: START }, "the manual Pause control carries the session identity");
    });
  });

  it("submits nothing when idle detection is denied or rejects, and keeps manual Pause available", async () => {
    for (const permission of ["denied", "rejected"] as const) {
      const { snapshot } = await seededTimer();
      const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
      await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
        await installIdleDetector(page, permission);
        const posts: PostedForm[] = [];
        await openRendered(page, rendered, { at: REFERENCE, posts, pauseStatus: 204 });
        const fixture = await idleFixture(page);
        assert.equal(fixture.threshold, null, `${permission}: no detector starts without granted permission`);
        assert.equal(fixture.instance, null, `${permission}: no detector instance is created`);
        assert.deepEqual(fixture.requested, ["idle-detection"], `${permission}: the existing query runs once`);
        assert.equal(await timerRegion(page).getByRole("button", { name: "Pause timer" }).isVisible(), true, `${permission}: manual Pause is still offered`);
        await timerRegion(page).getByRole("button", { name: "Pause timer" }).click();
        const manual = await pausePosts(page, posts, 1);
        assert.equal(manual.length, 1, `${permission}: manual Pause still posts once`);
        assert.deepEqual(manual[0].fields, { startedAt: START }, `${permission}: manual Pause carries the session identity`);
      });
    }
  });
});

describe("timer bar: D1 trusted Resume activation across the New York daylight-saving transition", () => {
  const D1_START = "2026-03-08T06:30:00.000Z";
  const D1_PAUSE = "2026-03-08T06:40:00.000Z";
  const D1_RENDER = "2026-03-08T06:45:00.000Z";
  const D1_RESUME = "2026-03-08T13:20:00.000Z";
  const D1_RESUMED_RENDER = "2026-03-08T13:21:00.000Z";
  const D1_CLEAR_UNTIL = "2026-03-08T14:49:59.000Z";
  const D1_PROMPT_AT = "2026-03-08T14:50:00.000Z";
  const D1_KEY = `devmesh.timer.idle.${D1_START}`;

  /**
   * One fixture run: the paused March session, the synthetic and unrelated
   * inputs that must leave the interaction alone, a trusted activation of the
   * named sort, the captured Resume POST and the resumed document with its own
   * rendered headers and HTML in the same browser context.
   */
  async function d1ResumeRun(activation: "pointer" | "keyboard"): Promise<void> {
    const seeded = await seededTimer({ start: D1_START, pauseAt: D1_PAUSE });
    const pausedSnapshot = seeded.snapshot;
    const pausedDocument = renderPage(
      "Home",
      "<p>body</p>",
      timerLayout(pausedSnapshot, D1_RENDER, zonedTimer(pausedSnapshot, D1_RENDER, -300)),
    );
    seeded.clock.set(D1_RESUME);
    await seeded.store.resumeTimer();
    seeded.clock.set(D1_RESUMED_RENDER);
    const resumedSnapshot = seeded.store.snapshot();
    const resumedDocument = renderPage(
      "Home",
      "<p>body</p>",
      timerLayout(resumedSnapshot, D1_RESUMED_RENDER, zonedTimer(resumedSnapshot, D1_RESUMED_RENDER, -240)),
    );

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      const origin = await openRendered(page, pausedDocument, {
        at: D1_RENDER,
        posts,
        storage: { [D1_KEY]: { at: Date.parse(D1_PAUSE) } },
        resumed: resumedDocument,
      });
      // The paused bar at 06:45Z: frozen at the paused duration, no prompt, and
      // the seeded 06:40Z interaction in place.
      assert.equal(await clockText(page), "00:10:00", "the paused March clock shows the frozen 10 minutes");
      assert.equal(await idlePromptCount(page), 0, "a paused session opens no idle prompt");
      assert.equal(await storedInteraction(page, D1_START), Date.parse(D1_PAUSE), "the older interaction is seeded from the pause instant");

      // Advance to the activation instant: still frozen, still no prompt.
      await page.clock.fastForward(Date.parse(D1_RESUME) - Date.parse(D1_RENDER));
      assert.equal(
        new Date(await page.evaluate(() => Date.now())).toISOString(),
        D1_RESUME,
        "the paused page's controlled clock reads 13:20Z",
      );
      assert.equal(await clockText(page), "00:10:00", "the paused clock stays frozen at 13:20Z");
      assert.equal(await idlePromptCount(page), 0, "the paused page opens no idle prompt at 13:20Z");

      // Unrelated trusted input while paused advances nothing.
      await page.keyboard.press("Shift");
      await timerRegion(page).getByText("North", { exact: true }).click();
      assert.equal(
        await storedInteraction(page, D1_START),
        Date.parse(D1_PAUSE),
        "unrelated trusted input while paused leaves the interaction unchanged",
      );

      // A synthetic Resume click advances nothing and posts nothing: the fixture
      // cancels only that synthetic submission, so the page stays in place.
      await page
        .getByRole("button", { name: "Resume timer" })
        .evaluate((element) => {
          element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });
      await page.waitForTimeout(150);
      assert.equal(posts.length, 0, "a synthetic Resume click posts nothing");
      assert.equal(
        await storedInteraction(page, D1_START),
        Date.parse(D1_PAUSE),
        "a synthetic Resume click leaves the interaction unchanged",
      );

      // A real person activates Resume at 13:20Z: 09:20 server-local.
      if (activation === "pointer") {
        await page.getByRole("button", { name: "Resume timer" }).click();
      } else {
        await tabToResume(page);
        await page.keyboard.press("Enter");
      }
      await waitForSubmitted(page);
      assert.equal(posts.length, 1, "the Resume form posts once");
      assert.equal(posts[0].path, TIME_ACTION_TARGETS["timer-resume"], "Resume posts to the guarded resume target");
      assert.deepEqual(
        posts[0].fields,
        { startedAt: D1_START },
        "Resume posts the canonical session identity",
      );
      assert.equal(
        await storedInteraction(page, D1_START),
        Date.parse(D1_RESUME),
        "the shared interaction value becomes the trusted activation instant",
      );

      // The resumed document is served at 13:21Z in the same browser context.
      await page.clock.fastForward(Date.parse(D1_RESUMED_RENDER) - Date.parse(D1_RESUME));
      await page.goto(`${origin}/`, { waitUntil: "load" });
      assert.equal(
        new Date(await page.evaluate(() => Date.now())).toISOString(),
        D1_RESUMED_RENDER,
        "the resumed document loads at 13:21Z",
      );
      assert.equal(await clockText(page), "00:11:00", "the resumed clock continues from the paused duration");
      assert.equal(await idlePromptCount(page), 0, "the resumed page opens no prompt at 13:21Z");

      // Clear of the prompt through 14:49:59Z.
      await page.clock.fastForward(Date.parse(D1_CLEAR_UNTIL) - Date.parse(D1_RESUMED_RENDER));
      assert.equal(
        new Date(await page.evaluate(() => Date.now())).toISOString(),
        D1_CLEAR_UNTIL,
        "the resumed page reaches 14:49:59Z",
      );
      assert.equal(await idlePromptCount(page), 0, "the resumed page stays clear of the prompt through 14:49:59Z");

      // At 14:50Z: 90 idle minutes and the captured 09:20 server-local end.
      await page.clock.fastForward(Date.parse(D1_PROMPT_AT) - Date.parse(D1_CLEAR_UNTIL));
      assert.equal(
        await page.getByRole("heading", { name: "Still on this?" }).isVisible(),
        true,
        "the resumed page opens the idle dialog at 14:50Z",
      );
      assert.equal(await page.locator("[data-timer-idle-who]").innerText(), "North · Research", "the dialog names the client and kind");
      assert.equal(await page.locator("[data-timer-idle-minutes]").innerText(), "90", "the dialog reports 90 idle minutes");
      await page.getByRole("button", { name: "Stop at the time I went idle" }).click();
      await waitForSubmitted(page);
      assert.equal(posts.length, 2, "the idle stop form submits once");
      assert.equal(posts[1].path, TIME_ACTION_TARGETS["timer-stop"], "the idle stop posts to the guarded stop target");
      assert.deepEqual(
        posts[1].fields,
        { startedAt: D1_START, endDate: "2026-03-08", endTime: "09:20" },
        "the idle stop posts the captured 09:20 America/New_York minute of the trusted interaction",
      );
    });
  }

  it("records a trusted pointer Resume activation at 13:20Z and recovers the 09:20 server-local idle minute", async () => {
    await d1ResumeRun("pointer");
  });

  it("records a trusted keyboard Resume activation at 13:20Z and recovers the 09:20 server-local idle minute", async () => {
    await d1ResumeRun("keyboard");
  });
});

describe("timer bar: D2 idle prompt and idle stop", () => {
  it("displays Still on this? at 10:50 after 90 idle minutes and submits the 09:20 end", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, {
        at: "2026-12-21T10:50:00.000Z",
        posts,
        storage: { [IDLE_KEY]: { at: Date.parse(IDLE_BASELINE) } },
      });
      assert.equal(
        await page.getByRole("heading", { name: "Still on this?" }).isVisible(),
        true,
        "the overdue session opens the accessible idle dialog",
      );
      assert.equal(await page.locator("[data-timer-idle-who]").innerText(), "North · Research", "the dialog names the client and kind");
      assert.equal(await page.locator("[data-timer-idle-minutes]").innerText(), "90", "the dialog states the whole idle minutes");
      for (const choice of ["Keep going", "Stop now", "Stop at the time I went idle"]) {
        assert.equal(
          await page.getByRole("button", { name: choice }).isVisible(),
          true,
          `the dialog offers ${choice}`,
        );
      }
      await page.getByRole("button", { name: "Stop at the time I went idle" }).click();
      assert.equal(posts.length, 1, "the idle stop form submits once");
      assert.equal(posts[0].path, TIME_ACTION_TARGETS["timer-stop"], "the idle stop posts to the guarded stop target");
      assert.deepEqual(
        posts[0].fields,
        {
          startedAt: START,
          endDate: localDayOf(IDLE_BASELINE),
          endTime: localTimeOf(IDLE_BASELINE),
        },
        "the idle stop submits the captured interaction end for the current session",
      );
    });
  });

  it("keeps the 03:20 named-zone idle end across the New York offset change on a still-open UTC page", async () => {
    const marchStart = "2026-03-08T06:30:00.000Z";
    const renderedAt = "2026-03-08T06:40:00.000Z";
    const interactionAt = "2026-03-08T07:20:00.000Z";
    const promptAt = "2026-03-08T08:50:00.000Z";
    const { snapshot } = await seededTimer({ start: marchStart });
    const rendered = renderPage(
      "Home",
      "<p>body</p>",
      timerLayout(snapshot, renderedAt, zonedTimer(snapshot, renderedAt, -300)),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: renderedAt, posts });
      assert.equal(
        await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
        "UTC",
        "the browser runs in UTC, not in the server zone",
      );
      assert.equal(await page.evaluate(() => new Date().getTimezoneOffset()), 0, "the browser's own offset is zero");
      assert.equal(
        await page.locator("[data-timer]").getAttribute("data-server-offset"),
        "-300",
        "the render-time server offset is the pre-transition -300 minutes",
      );
      assert.equal(
        await page.locator("[data-timer]").getAttribute("data-server-time-zone"),
        "America/New_York",
        "the bar names the server's own time zone",
      );
      assert.equal(await idlePromptCount(page), 0, "the active page opens no prompt at 06:40Z");

      // A trusted key interaction at 07:20Z, after the 02:00 local transition.
      await page.clock.fastForward(Date.parse(interactionAt) - Date.parse(renderedAt));
      assert.equal(
        new Date(await page.evaluate(() => Date.now())).toISOString(),
        interactionAt,
        "the open page reaches 07:20Z",
      );
      await page.keyboard.press("Shift");
      assert.equal(
        await storedInteraction(page, marchStart),
        Date.parse(interactionAt),
        "the trusted key interaction records 07:20Z as the interaction instant",
      );

      // 90 minutes later: 08:50Z is 03:20 in the named server zone.
      await page.clock.fastForward(Date.parse(promptAt) - Date.parse(interactionAt));
      assert.equal(
        await page.getByRole("heading", { name: "Still on this?" }).isVisible(),
        true,
        "the still-open page opens the idle dialog at 08:50Z",
      );
      assert.equal(await page.locator("[data-timer-idle-minutes]").innerText(), "90", "the dialog reports 90 idle minutes");
      assert.equal(
        await page.locator("[data-timer]").getAttribute("data-server-offset"),
        "-300",
        "the render-time offset is unchanged, so the posted minute cannot come from it",
      );
      await page.getByRole("button", { name: "Stop at the time I went idle" }).click();
      await waitForSubmitted(page);
      assert.equal(posts.length, 1, "the idle stop form submits once");
      assert.equal(posts[0].path, TIME_ACTION_TARGETS["timer-stop"], "the idle stop posts to the guarded stop target");
      assert.deepEqual(
        posts[0].fields,
        { startedAt: marchStart, endDate: "2026-03-08", endTime: "03:20" },
        "the idle stop posts the 03:20 America/New_York minute of the 07:20Z interaction, not the -300 fallback's 02:20",
      );
    });
  });
});

describe("timer bar: D3 Keep going and the returning prompt", () => {
  it("dismisses the prompt, continues the timer, returns after 90 more idle minutes and Stop now posts only startedAt", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, {
        at: "2026-12-21T10:50:00.000Z",
        posts,
        storage: { [IDLE_KEY]: { at: Date.parse(IDLE_BASELINE) } },
      });
      const prompt = page.getByRole("heading", { name: "Still on this?" });
      assert.equal(await prompt.isVisible(), true, "the prompt is visible before Keep going");
      await page.getByRole("button", { name: "Keep going" }).click();
      assert.equal(await prompt.count(), 0, "Keep going closes the dialog");
      await page.clock.runFor(1000);
      assert.equal(await clockText(page), "01:50:01", "the existing timer continues advancing after Keep going");
      // Another 90 idle minutes from the fresh baseline returns the prompt.
      await page.clock.fastForward(90 * 60 * 1000);
      assert.equal(await prompt.isVisible(), true, "the prompt returns after another 90 idle minutes");
      assert.equal(await page.locator("[data-timer-idle-minutes]").innerText(), "90", "the returning prompt states the whole idle minutes");
      assert.equal(await clockText(page), "03:20:01", "the timer keeps advancing while the prompt is shown");
      await page.getByRole("button", { name: "Stop now" }).click();
      assert.equal(posts.length, 1, "Stop now submits once");
      assert.equal(posts[0].path, TIME_ACTION_TARGETS["timer-stop"], "Stop now posts to the guarded stop target");
      assert.deepEqual(
        posts[0].fields,
        { startedAt: START },
        "Stop now is an ordinary stop carrying only the canonical session identity",
      );
    });
  });
});

describe("timer bar: D3 Keep going reaches the other same-origin tab", () => {
  it("closes the open dialog in the receiving tab, keeps both timers running and returns after 90 shared idle minutes", async () => {
    const { snapshot } = await seededTimer();
    const rendered = renderPage("Home", "<p>body</p>", timerLayout(snapshot, REFERENCE));
    await withDetachedPage({ width: 1366, theme: "light" }, async (tabA) => {
      const posts: PostedForm[] = [];
      const origin = await openRendered(tabA, rendered, {
        at: "2026-12-21T10:50:00.000Z",
        posts,
        storage: { [IDLE_KEY]: { at: Date.parse(IDLE_BASELINE) } },
      });
      // The second tab shares the first tab's origin, storage and controlled
      // clock without being seeded again or installing the fixture's own hooks.
      const tabB = await tabA.context().newPage();
      await tabB.goto(`${origin}/`, { waitUntil: "load" });
      const promptA = tabA.getByRole("heading", { name: "Still on this?" });
      const promptB = tabB.getByRole("heading", { name: "Still on this?" });
      assert.equal(await promptA.isVisible(), true, "tab A opens the idle dialog at 10:50Z");
      assert.equal(await promptB.isVisible(), true, "tab B opens the idle dialog at 10:50Z");
      assert.equal(await tabA.locator("[data-timer-idle-minutes]").innerText(), "90", "tab A reports 90 idle minutes");
      assert.equal(await tabB.locator("[data-timer-idle-minutes]").innerText(), "90", "tab B reports 90 idle minutes");
      await tabB.evaluate(() => {
        const seen: string[] = [];
        (window as unknown as { __storageKeys: string[] }).__storageKeys = seen;
        window.addEventListener("storage", (event) => {
          if (event.key !== null) seen.push(event.key);
        });
      });

      // Another session's newer interaction reaches tab B's storage listener but
      // must leave the open dialogs alone.
      const otherKey = "devmesh.timer.idle.2026-12-21T08:00:00.000Z";
      await tabA.evaluate(
        ([key, at]) => {
          window.localStorage.setItem(String(key), JSON.stringify({ at: Number(at) }));
        },
        [otherKey, Date.parse("2026-12-21T10:50:00.000Z")],
      );
      await waitForStorageKey(tabB, otherKey);
      assert.equal(await promptB.isVisible(), true, "an unrelated session key leaves tab B's dialog open");
      assert.equal(await promptA.isVisible(), true, "an unrelated session key leaves tab A's dialog open");

      // Keep going in tab A shares its instant and closes both dialogs.
      await tabA.getByRole("button", { name: "Keep going" }).click();
      await waitForPromptCount(tabB, 0);
      assert.equal(await promptA.count(), 0, "Keep going closes tab A's dialog");
      assert.equal(await promptB.count(), 0, "the shared interaction closes tab B's dialog");
      assert.equal(
        await storedInteraction(tabA, START),
        Date.parse("2026-12-21T10:50:00.000Z"),
        "Keep going records the 10:50Z interaction for the session",
      );
      assert.equal(
        await storedInteraction(tabB, START),
        Date.parse("2026-12-21T10:50:00.000Z"),
        "both tabs share the same stored interaction",
      );
      assert.equal(await clockText(tabA), "01:50:00", "tab A's timer continues after Keep going");
      assert.equal(await clockText(tabB), "01:50:00", "tab B's timer continues after Keep going");
      assert.deepEqual(posts, [], "Keep going and the storage event post no form from either tab");

      // 89 minutes 59 seconds later both tabs stay clear of the prompt.
      await tabA.clock.fastForward(Date.parse("2026-12-21T12:19:59.000Z") - Date.parse("2026-12-21T10:50:00.000Z"));
      for (const [name, tab] of [["tab A", tabA], ["tab B", tabB]] as const) {
        assert.equal(
          new Date(await tab.evaluate(() => Date.now())).toISOString(),
          "2026-12-21T12:19:59.000Z",
          `${name} reads 12:19:59Z`,
        );
        assert.equal(await idlePromptCount(tab), 0, `${name} stays clear of the prompt at 12:19:59Z`);
        assert.equal(await clockText(tab), "03:19:59", `${name} keeps the timer running at 12:19:59Z`);
      }

      // One shared second later the prompt returns with 90 idle minutes.
      await tabA.clock.runFor(1000);
      for (const [name, tab] of [["tab A", tabA], ["tab B", tabB]] as const) {
        assert.equal(
          new Date(await tab.evaluate(() => Date.now())).toISOString(),
          "2026-12-21T12:20:00.000Z",
          `${name} reads 12:20:00Z`,
        );
        assert.equal(
          await tab.getByRole("heading", { name: "Still on this?" }).isVisible(),
          true,
          `${name} shows the prompt again at 12:20Z`,
        );
        assert.equal(await tab.locator("[data-timer-idle-minutes]").innerText(), "90", `${name} reports 90 idle minutes again`);
        assert.equal(await clockText(tab), "03:20:00", `${name} keeps the timer running at 12:20Z`);
      }
      assert.deepEqual(posts, [], "no form submits through either tab");
    });
  });
});

describe("timer bar: trusted script and escaping", () => {
  it("pins the exact inline script hash while keeping the ordinary shell script-free", async () => {
    const { snapshot } = await seededTimer({ clientName: '<script>alert("x")</script> & North' });
    const layout = timerLayout(snapshot, REFERENCE);
    const timerPage = renderPage("Home", "<p>body</p>", layout);
    const hash = expectedScriptHash();
    assert.equal(trustedScriptHash("timerBar"), hash, "the exported trusted hash is the exact script digest");
    const csp = timerPage.headers["Content-Security-Policy"] ?? "";
    assert.ok(csp.includes(`script-src '${hash}'`), "the timer page authorizes exactly the inline script hash");
    for (const directive of [
      "default-src 'none'",
      "style-src 'self' 'unsafe-inline'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]) {
      assert.ok(csp.includes(directive), `the timer page keeps the ${directive} directive`);
    }
    assert.deepEqual(timerPage.headers, pageHeadersFor(["timerBar"]), "the rendered page and its headers share one script selection");
    const hostile = '<script>alert("x")</script> & North';
    assert.ok(timerPage.html.includes(escapeHtml(hostile)), "a hostile stored name is escaped in the timer bar");
    assert.equal(timerPage.html.includes(hostile), false, "a hostile stored name never appears raw");
    assert.equal(timerPage.html.includes(`<script>${TIMER_BAR_SCRIPT}</script>`), true, "the page emits the trusted script bytes once");

    const ordinary = renderPage("Plain", "<p>body</p>");
    assert.deepEqual(ordinary.headers, PAGE_HEADERS, "an ordinary page keeps the ordinary headers");
    assert.equal(ordinary.headers["Content-Security-Policy"]?.includes("script-src"), false, "an ordinary page authorizes no script");
    assert.equal(ordinary.html.includes("<script"), false, "an ordinary page carries no script");
    const shell = renderLayoutDocument({ clients: [], ancestry: [] }, "Plain", "<p>body</p>");
    assert.equal(shell.includes("data-timer"), false, "an empty timer context adds no timer markup");
    assert.equal(shell.includes("<script"), false, "an ordinary shell carries no script");
  });

  it("keeps the timer bar through layoutContextForFormError, a corrected form and renderPage", async () => {
    const { snapshot } = await seededTimer();
    const timer = timerContextFor(snapshot, new Date(REFERENCE));
    assert.ok(timer !== undefined, "the seeded session has a timer context");
    const base = layoutContextFor("/clients/new", snapshot, timer);
    assert.equal(base.timer?.startedAt, START, "layoutContextFor accepts a prepared timer context");
    const rendered = renderPage("Home", "<p>body</p>", base);
    assert.equal(rendered.html.includes("data-timer"), true, "a timer-bearing page renders the bar");
    assert.equal(rendered.html.includes("<script"), true, "a timer-bearing page carries the trusted script");

    // A corrected form rebuilt from a refused submission keeps the same bar,
    // the same trusted script and the same shallow hash exception.
    const engagementFields: readonly FieldSpec[] = [
      { name: "clientId", label: "Client", hidden: true, value: "client-1" },
      { name: "name", label: "Name", required: true },
    ];
    const engagementError = new FormError(
      "Name is required",
      { name: "" },
      [{ field: "name", message: "Name is required", value: "" }],
      engagementFields,
      "/engagements/new",
    );
    const correctedLayout = layoutContextForFormError(
      engagementError.fields,
      engagementError.action,
      snapshot,
      timer,
    );
    assert.deepEqual(
      correctedLayout.timer,
      timer,
      "a corrected form keeps the complete prepared timer context",
    );
    assert.equal(correctedLayout.timer?.reference, REFERENCE, "the corrected timer keeps the supplied 09:42:18 reference");
    assert.equal(correctedLayout.timer?.elapsedMs, 2538000, "the corrected timer keeps the 42 minutes 18 seconds elapsed");
    assert.equal(correctedLayout.timer?.paused, false, "the corrected timer stays unpaused");
    assert.equal(correctedLayout.timer?.startedAt, START, "a corrected form keeps the prepared timer context");
    const corrected = renderFormError(engagementError, "Check the form", correctedLayout);
    assert.equal(corrected.html.includes("data-timer"), true, "the corrected form still renders the bar");
    assert.equal(
      corrected.headers["Content-Security-Policy"]?.includes(`'${expectedScriptHash()}'`),
      true,
      "the corrected form authorizes exactly the trusted script hash",
    );
    assert.equal(corrected.html.includes(`<script>${TIMER_BAR_SCRIPT}</script>`), true, "the corrected form carries the trusted script bytes");

    const correctedShell = readShell(corrected.html);
    assert.deepEqual(
      correctedShell.ancestry(),
      [{ label: "North", href: "/clients/client-1" }],
      "the corrected engagement form links the validated client parent",
    );
    assert.deepEqual(
      correctedShell.currentWorkspaces(),
      ["/clients", "/clients"],
      "the corrected engagement form marks the Clients section current in both copies",
    );
    assert.deepEqual(
      correctedShell.currentShortcuts(),
      ["/clients/client-1", "/clients/client-1"],
      "the corrected engagement form marks North as the active client",
    );
    const correctedForm = readForm(correctedShell.main().outer);
    assert.equal(correctedForm.action, "/engagements/new", "the retry form posts back to the engagement create route");
    assert.equal(correctedForm.value("clientId"), "client-1", "the retry form keeps the validated hidden parent");
    assert.equal(correctedForm.alert, "Name is required", "the retry form shows the blank Name refusal");
    const engagementName = correctedForm.control("name");
    assert.equal(engagementName?.label, "Name", "the Name control is labelled");
    assert.equal(engagementName?.required, true, "the Name control is required");
    assert.equal(engagementName?.value, "", "the blank submitted Name is kept");
    assert.equal(engagementName?.invalid, true, "the blank Name is marked invalid");

    const engagementTimers = runningTimers(correctedShell);
    assert.equal(engagementTimers.length, 1, "the corrected engagement form shows one Running timer region");
    assert.equal(attrOf(engagementTimers[0], "data-state"), "active", "the corrected session stays active");
    assert.equal(attrOf(engagementTimers[0], "data-reference"), REFERENCE, "the bar reads the prepared reference instant");
    assert.equal(attrOf(engagementTimers[0], "data-started-at"), START, "the bar keeps the original session identity");
    assert.equal(attrOf(engagementTimers[0], "data-elapsed-ms"), "2538000", "the bar states 42 minutes 18 seconds elapsed");
    assertTimerReads(correctedShell, engagementTimers[0], { client: "North", kind: "Research", clock: "00:42:18" });
    assert.deepEqual(
      timerAction(correctedShell, engagementTimers[0], "pause"),
      { name: "Pause timer", target: TIME_ACTION_TARGETS["timer-pause"], startedAt: START },
      "Pause carries the original session identity to the guarded pause target",
    );
    assert.deepEqual(
      timerAction(correctedShell, engagementTimers[0], "stop"),
      { name: "Stop timer and review draft", target: TIME_ACTION_TARGETS["timer-stop"], startedAt: START },
      "Stop carries the original session identity to the guarded stop target",
    );
  });

  it("keeps the paused timer through a corrected project form rebuilt from its hidden engagement", async () => {
    const { snapshot } = await seededTimer({ pauseAt: REFERENCE });
    const timer = timerContextFor(snapshot, new Date(PROJECT_REFERENCE));
    assert.ok(timer !== undefined, "the paused session has a timer context");
    assert.equal(timer.paused, true, "the prepared context is paused");
    assert.equal(timer.reference, PROJECT_REFERENCE, "the prepared context keeps the supplied 10:00 reference");
    assert.equal(timer.elapsedMs, 2538000, "the prepared context keeps the frozen 42 minutes 18 seconds");

    const error = projectCorrection();
    const layout = layoutContextForFormError(error.fields, error.action, snapshot, timer);
    assert.deepEqual(layout.timer, timer, "the corrected project form keeps the complete prepared timer context");
    assert.equal(layout.timer?.reference, PROJECT_REFERENCE, "the corrected timer keeps the 10:00 reference");
    assert.equal(layout.timer?.paused, true, "the corrected timer stays paused");
    assert.equal(layout.timer?.startedAt, START, "the corrected timer keeps the original session start");
    assert.equal(layout.timer?.elapsedMs, 2538000, "the corrected timer keeps the frozen 42 minutes 18 seconds");

    const corrected = renderFormError(error, "Check the form", layout);
    const correctedShell = readShell(corrected.html);
    assertProjectRetry(correctedShell, readForm(correctedShell.main().outer));

    const timers = runningTimers(correctedShell);
    assert.equal(timers.length, 1, "the corrected project form shows one Running timer region");
    assert.equal(attrOf(timers[0], "data-state"), "paused", "the corrected session stays paused");
    assert.equal(attrOf(timers[0], "data-reference"), PROJECT_REFERENCE, "the bar reads the supplied 10:00 reference");
    assert.equal(attrOf(timers[0], "data-started-at"), START, "the bar keeps the original session identity");
    assertTimerReads(correctedShell, timers[0], { client: "North", kind: "Research", clock: "00:42:18" });
    assert.deepEqual(
      timerAction(correctedShell, timers[0], "resume"),
      { name: "Resume timer", target: TIME_ACTION_TARGETS["timer-resume"], startedAt: START },
      "Resume carries the original session identity to the guarded resume target",
    );
    assert.deepEqual(
      timerAction(correctedShell, timers[0], "stop"),
      { name: "Stop and review timer", target: TIME_ACTION_TARGETS["timer-stop"], startedAt: START },
      "Stop and review carries the original session identity to the guarded stop target",
    );
  });

  it("renders the project correction without any timer outside a request scope", async () => {
    const { snapshot } = await seededTimer({ pauseAt: REFERENCE });
    assert.ok(snapshot.runningTimer !== undefined && snapshot.runningTimer !== null, "the seeded session is still running in the snapshot");
    const error = projectCorrection();
    const layout = layoutContextForFormError(error.fields, error.action, snapshot);
    assert.equal(layout.timer, undefined, "an omitted timer argument adds no timer at all outside a request scope");

    const corrected = renderFormError(error, "Check the form", layout);
    const correctedShell = readShell(corrected.html);
    assertProjectRetry(correctedShell, readForm(correctedShell.main().outer));
    assert.equal(runningTimers(correctedShell).length, 0, "the scriptless correction renders no Running timer region");
    assert.equal(corrected.html.includes("data-timer"), false, "the scriptless correction carries no timer markup");
    assert.equal(corrected.html.includes("<script"), false, "the scriptless correction carries no timer script");
    assert.equal(
      corrected.headers["Content-Security-Policy"]?.includes("script-src"),
      false,
      "the scriptless correction authorizes no script",
    );
    assert.deepEqual(corrected.headers, PAGE_HEADERS, "the scriptless correction keeps the ordinary page headers");
  });
});

/** The reference instant the paused project correction is prepared at, distinct from the pause instant. */
const PROJECT_REFERENCE = "2026-12-21T10:00:00.000Z";

/** The project create correction a refused blank-name submission produces. */
function projectCorrection(): FormError {
  const fields: readonly FieldSpec[] = [
    { name: "engagementId", label: "Engagement", hidden: true, value: "engagement-1" },
    { name: "name", label: "Name", required: true },
    { name: "objectives", label: "Objectives", type: "textarea", optional: true },
  ];
  return new FormError(
    "Name is required",
    { name: "", objectives: "Prepare launch" },
    [{ field: "name", message: "Name is required", value: "" }],
    fields,
    "/projects/new",
  );
}

/** Every Running timer region of one rendered document, found by its accessible name. */
function runningTimers(shell: ShellPage): PageElement[] {
  return shell.page
    .withAttr("data-timer")
    .filter((element) => element.tag === "section" && attrOf(element, "aria-label") === "Running timer");
}

/** The shared facts of a corrected project form: its breadcrumb, active client, section and retry values. */
function assertProjectRetry(shell: ShellPage, form: FormPage): void {
  assert.deepEqual(
    shell.ancestry(),
    [
      { label: "North", href: "/clients/client-1" },
      { label: "Build", href: "/engagements/engagement-1" },
    ],
    "the corrected project form links North then Build",
  );
  assert.deepEqual(
    shell.currentWorkspaces(),
    ["/clients", "/clients"],
    "the corrected project form marks the Clients section current in both copies",
  );
  assert.deepEqual(
    shell.currentShortcuts(),
    ["/clients/client-1", "/clients/client-1"],
    "the corrected project form marks North as the active client",
  );
  assert.equal(form.action, "/projects/new", "the retry form posts back to the project create route");
  assert.equal(form.alert, "Name is required", "the retry form shows the blank Name refusal");
  assert.equal(form.value("engagementId"), "engagement-1", "the retry form keeps the validated hidden parent");
  const name = form.control("name");
  assert.equal(name?.label, "Name", "the Name control is labelled");
  assert.equal(name?.required, true, "the Name control is required");
  assert.equal(name?.value, "", "the blank submitted Name is kept");
  assert.equal(name?.invalid, true, "the blank Name is marked invalid");
  assert.equal(form.control("objectives")?.label, "Objectives (optional)", "the Objectives textarea is labelled");
  assert.equal(form.value("objectives"), "Prepare launch", "the retry form keeps the submitted objectives");
}

/** The bar's named client, kind and elapsed clock, read from the region's own controls. */
function assertTimerReads(
  shell: ShellPage,
  region: PageElement,
  words: { readonly client: string; readonly kind: string; readonly clock: string },
): void {
  const descendants = shell.page.descendants(region);
  assert.ok(
    descendants.some((element) => element.tag === "strong" && visibleText(element) === words.client),
    `the bar names ${words.client}`,
  );
  assert.ok(
    descendants.some((element) => element.tag === "span" && visibleText(element) === words.kind),
    `the bar names ${words.kind}`,
  );
  const clock = shell.page.within(region, "data-timer-clock")[0];
  assert.ok(clock !== undefined, "the bar carries its elapsed clock");
  assert.equal(visibleText(clock), words.clock, "the bar states the elapsed duration");
}

/** One timer action form of a Running timer region: its control's name, destination and session identity. */
function timerAction(
  shell: ShellPage,
  region: PageElement,
  action: string,
): { readonly name: string; readonly target: string; readonly startedAt: string } {
  const forms = shell.page
    .within(region, "data-timer-action")
    .filter((element) => element.tag === "form" && attrOf(element, "data-timer-action") === action);
  assert.equal(forms.length, 1, `the Running timer carries one ${action} form`);
  const submit = shell.page
    .descendants(forms[0])
    .find((element) => element.tag === "button" && attrOf(element, "type") === "submit");
  assert.ok(submit !== undefined, `the ${action} form carries its submit control`);
  const startedAt = shell.page
    .descendants(forms[0])
    .find((element) => element.tag === "input" && attrOf(element, "name") === "startedAt");
  return {
    name: attrOf(submit, "aria-label") || visibleText(submit),
    target: attrOf(forms[0], "action"),
    startedAt: attrOf(startedAt, "value"),
  };
}
