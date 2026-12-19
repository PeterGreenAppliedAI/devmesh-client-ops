/**
 * The shared live timer bar: its two D1 projections, the D2 idle prompt and its
 * native idle-stop POST, and the D3 Keep going recovery followed by the prompt's
 * return and an ordinary Stop now POST.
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
  options: { readonly pauseAt?: string; readonly clientName?: string } = {},
): Promise<{ readonly store: Store; readonly snapshot: Snapshot }> {
  const clock = mutableClock(START);
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  await store.createClient({ name: options.clientName ?? "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100 });
  clock.set(START);
  await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "research" });
  if (options.pauseAt !== undefined) {
    clock.set(options.pauseAt);
    await store.pauseTimer();
  }
  return { store, snapshot: store.snapshot() };
}

function timerLayout(snapshot: Snapshot, reference: string, timer?: TimerContext): LayoutContext {
  return layoutContextFor("/", snapshot, timer ?? timerContextFor(snapshot, new Date(reference)));
}

interface PostedForm {
  readonly path: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** Serve one rendered document under the timer origin with its own headers and sheet. */
async function openRendered(
  page: BrowserPage,
  rendered: ReturnType<typeof renderPage>,
  options: {
    readonly at: string;
    readonly posts: PostedForm[];
    readonly storage?: Readonly<Record<string, unknown>>;
  },
): Promise<void> {
  const origin = "http://timer.test";
  await page.clock.install({ time: new Date(options.at) });
  await page.clock.pauseAt(new Date(new Date(options.at).getTime() + 500));
  if (options.storage !== undefined) {
    await page.addInitScript((entries: Readonly<Record<string, unknown>>) => {
      try {
        for (const [key, value] of Object.entries(entries)) {
          window.localStorage.setItem(key, JSON.stringify(value));
        }
      } catch {
        // A document whose storage is unavailable keeps the script's memory fallback.
      }
    }, options.storage);
  }
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "POST") {
      options.posts.push({
        path: url.pathname,
        fields: Object.fromEntries(new URLSearchParams(request.postData() ?? "")),
      });
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
        body: "<!doctype html><html lang=\"en\"><body><p>submitted</p></body></html>",
      });
      return;
    }
    if (url.pathname === "/") {
      await route.fulfill({ status: 200, headers: { ...rendered.headers }, body: rendered.html });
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
}

function timerRegion(page: BrowserPage) {
  return page.getByRole("region", { name: "Running timer" });
}

function clockText(page: BrowserPage): Promise<string> {
  return timerRegion(page).locator("[data-timer-clock]").innerText();
}

function expectedScriptHash(): string {
  const digest = createHash("sha256").update(Buffer.from(TIMER_BAR_SCRIPT, "utf8")).digest("base64");
  return `sha256-${digest}`;
}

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
      assert.equal(await clockText(page), "00:42:18", "the clock reads the projected elapsed time");
      const pause = timer.getByRole("button", { name: "Pause timer" });
      assert.equal(await pause.isVisible(), true, "the Pause control is offered");
      assert.equal(await pause.innerText(), "Pause", "the Pause control reads Pause");
      const stop = timer.getByRole("button", { name: "Stop timer and review draft" });
      assert.equal(await stop.isVisible(), true, "the Stop control is offered");
      assert.equal(await stop.innerText(), "Stop", "the Stop control reads Stop");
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
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const posts: PostedForm[] = [];
      await openRendered(page, rendered, { at: "2026-12-21T10:00:00.000Z", posts });
      const timer = timerRegion(page);
      assert.equal(await timer.getByText("North", { exact: true }).isVisible(), true, "the paused bar keeps the client name");
      assert.equal(await timer.getByText("Research", { exact: true }).isVisible(), true, "the paused bar keeps the kind");
      assert.equal(await clockText(page), "00:42:18", "the paused clock shows the frozen duration");
      const paused = timer.locator("[data-timer-paused]");
      assert.equal(await paused.isVisible(), true, "the paused disclosure is open");
      const pausedText = await paused.innerText();
      for (const word of ["Paused", "00:42:18", "Resume", "Stop and review"]) {
        assert.ok(pausedText.includes(word), `the paused disclosure shows ${word}`);
      }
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
      // An overdue interval must not prompt a paused session, and the frozen
      // duration must survive both a delayed callback and a clock jump.
      await page.clock.fastForward(60 * 60 * 1000);
      assert.equal(await clockText(page), "00:42:18", "the paused clock stays frozen after a clock jump");
      assert.equal(
        await page.getByRole("heading", { name: "Still on this?" }).count(),
        0,
        "a paused session opens no idle prompt",
      );
      assert.equal(posts.length, 0, "no form posts while paused");
    });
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
    const hiddenParent = [{ name: "clientId", hidden: true, value: "client-1" }];
    const correctedLayout = layoutContextForFormError(hiddenParent, "/engagements/new", snapshot, timer);
    assert.equal(correctedLayout.timer?.startedAt, START, "a corrected form keeps the prepared timer context");
    const failure = new FormError("Name is required", { name: "" }, [], [], TIME_ACTION_TARGETS["settings"]);
    const corrected = renderFormError(failure, "Check the form", correctedLayout);
    assert.equal(corrected.html.includes("data-timer"), true, "the corrected form still renders the bar");
    assert.equal(
      corrected.headers["Content-Security-Policy"]?.includes(`'${expectedScriptHash()}'`),
      true,
      "the corrected form authorizes exactly the trusted script hash",
    );
    assert.equal(corrected.html.includes(`<script>${TIMER_BAR_SCRIPT}</script>`), true, "the corrected form carries the trusted script bytes");
  });
});
