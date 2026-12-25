/**
 * Numbered meeting identities in the hierarchy Meetings panels: the client's
 * existing qualification rule applied once to each engagement and project
 * history, through corrected edits (D2), a project reassignment (D3) and the
 * live layout of the numbered rows at both widths and themes (D1).
 */
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { after, describe, it } from "node:test";
import type { Browser, BrowserContext } from "playwright-core";
import type { Store } from "../src/store.ts";
import { openReviewServer } from "./fixtures/time-billing-review.ts";
import { readRecord, type RecordRow } from "./record-page.ts";
import { readForm } from "./form-page.ts";
import { attrOf, spokenText, visibleText, type PageElement } from "./page-reader.ts";
import { browserStyles, launchChromium, type BrowserPage } from "./browser-styles.ts";

const browserFixture = browserStyles();
after(async () => {
  // The fixture's own `after` hook closes the browser it launched.
});

const THEMES = ["light", "dark"] as const;
const LAYOUT_EPSILON = 0.5;

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly location: string;
}

function get(origin: string, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, origin), { method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), location: String(response.headers.location ?? "") }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

/** POST url-encoded to the running server with manual redirect handling. */
function post(origin: string, path: string, form: Readonly<Record<string, string>>): Promise<Reply> {
  const body = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL(path, origin),
      {
        method: "POST",
        headers: {
          host: new URL(origin).host,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
          origin,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), location: String(response.headers.location ?? "") }),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** The D1 active Northwind Advisory hierarchy: client-1, engagement-1, project-1. */
async function seedNorthwind(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Northwind Advisory", status: "active" });
  await store.createProject({ engagementId: "engagement-1", name: "Northwind Advisory" });
}

/** The four D1 colliding pairs in project-1, created in issue order. */
async function seedD1Pairs(store: Store): Promise<void> {
  const pairs: readonly { readonly title: string; readonly date: string }[] = [
    { title: "Draft the quarterly plan", date: "2026-12-13" },
    { title: "Review the figures", date: "2026-12-20" },
    { title: "Agree the agenda", date: "2027-01-07" },
    { title: "Prepare the year-end review", date: "2027-01-14" },
  ];
  await seedNorthwind(store);
  for (const pair of pairs) {
    for (let index = 0; index < 2; index += 1) {
      await store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: pair.title,
        date: pair.date,
      });
    }
  }
}

const PROJECT = "Northwind Advisory (Project #1)";
const EXPECTED_D1: readonly { readonly id: string; readonly label: string; readonly date: string; readonly day: string }[] = [
  { id: "meeting-8", label: `Prepare the year-end review (Meeting #8) · ${PROJECT}`, date: "2027-01-14", day: "Thu 14 Jan 2027" },
  { id: "meeting-7", label: `Prepare the year-end review (Meeting #7) · ${PROJECT}`, date: "2027-01-14", day: "Thu 14 Jan 2027" },
  { id: "meeting-6", label: `Agree the agenda (Meeting #6) · ${PROJECT}`, date: "2027-01-07", day: "Thu 7 Jan 2027" },
  { id: "meeting-5", label: `Agree the agenda (Meeting #5) · ${PROJECT}`, date: "2027-01-07", day: "Thu 7 Jan 2027" },
  { id: "meeting-4", label: `Review the figures (Meeting #4) · ${PROJECT}`, date: "2026-12-20", day: "Sun 20 Dec 2026" },
  { id: "meeting-3", label: `Review the figures (Meeting #3) · ${PROJECT}`, date: "2026-12-20", day: "Sun 20 Dec 2026" },
  { id: "meeting-2", label: `Draft the quarterly plan (Meeting #2) · ${PROJECT}`, date: "2026-12-13", day: "Sun 13 Dec 2026" },
  { id: "meeting-1", label: `Draft the quarterly plan (Meeting #1) · ${PROJECT}`, date: "2026-12-13", day: "Sun 13 Dec 2026" },
];

/** The Meetings section element of one served detail page. */
function meetingsSection(html: string): { readonly read: ReturnType<typeof readRecord>; readonly element: PageElement } {
  const read = readRecord(html);
  const section = read.section("Meetings");
  assert.ok(section !== undefined, "the page carries its one Meetings panel");
  return { read, element: section!.element };
}

/** One Meetings row read through the table and the marked holders alike. */
interface NumberedRow {
  readonly row: RecordRow;
  readonly dateText: string;
  readonly datetime: string;
  readonly editName: string;
}

function numberedRows(html: string): readonly NumberedRow[] {
  const { read, element } = meetingsSection(html);
  const rows = read.section("Meetings")!.rows;
  const holders = read.page.within(element, "data-record-id");
  assert.equal(holders.length, rows.length, "every Meetings row carries its own holder and table row");
  return rows.map((row, index) => {
    const holder = holders[index]!;
    assert.equal(attrOf(holder, "data-record-id"), row.id, "the holder names the row's stored id");
    const dateFact = read.page
      .within(holder, "data-fact")
      .find((entry) => attrOf(entry, "data-fact") === "meeting-date");
    const time = read.page.descendants(dateFact).find((entry) => entry.tag === "time");
    const edit = read.page.links(holder).find((anchor) => anchor.href?.endsWith("/edit") === true);
    return {
      row,
      dateText: visibleText(dateFact),
      datetime: attrOf(time, "datetime"),
      editName: spokenText(edit),
    };
  });
}

/** Assert the eight D1 numbered rows on one served hierarchy history. */
function assertD1Rows(html: string, path: string, expected: readonly typeof EXPECTED_D1[number][]): void {
  const rows = numberedRows(html);
  assert.deepEqual(rows.map((entry) => entry.row.id), expected.map((want) => want.id), `${path}: dated order, id descending`);
  rows.forEach((entry, index) => {
    const want = expected[index]!;
    const at = `${path} ${want.id}`;
    assert.equal(entry.row.title, want.label, `${at}: the linked title is qualified`);
    assert.equal(entry.row.detailHref, `/meetings/${want.id}`, `${at}: the title opens its own meeting`);
    assert.equal(entry.row.editHref, `/meetings/${want.id}/edit`, `${at}: the pencil opens its own edit`);
    assert.equal(entry.datetime, want.date, `${at}: the stored datetime`);
    assert.equal(entry.dateText, want.day, `${at}: the readable date beside the tile`);
    assert.equal(entry.editName, `Edit ${want.label}`, `${at}: the pencil is named with the same qualified label`);
  });
}

/** Measure one rendered Meetings row in the browser, as client-acceptance does. */
async function measureRow(page: BrowserPage, holderId: string, hrefs: { titleHref: string; editHref: string }) {
  const holder = page.locator(`[data-record-panel="Meetings"] [data-record-id="${holderId}"]`);
  assert.equal(await holder.count(), 1, `${holderId}: the row is marked with its stored id`);
  const rowElement = holder.locator("xpath=ancestor::li[1]");
  await rowElement.evaluate((element) => element.scrollIntoView({ block: "center", inline: "nearest" }));
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const geometry = await rowElement.evaluate((row, wanted) => {
    interface Box { left: number; top: number; right: number; bottom: number; width: number; height: number }
    const boxOf = (rect: DOMRect): Box => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
    const anchors = Array.from(row.querySelectorAll("a"));
    const title = anchors.find((anchor) => anchor.getAttribute("href") === wanted.titleHref)!;
    const pencil = anchors.find((anchor) => anchor.getAttribute("href") === wanted.editHref)!;
    const svg = pencil.querySelector("svg")!;
    const tile = row.querySelector('[data-fact="tile"]')!;
    const date = row.querySelector('[data-fact="meeting-date"]')!;
    const fragmentsOf = (roots: Element[]): Box[] => {
      const found: Box[] = [];
      for (const root of roots) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if ((node.textContent ?? "").trim() === "") continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of Array.from(range.getClientRects())) {
            if (rect.width > 0 && rect.height > 0) found.push(boxOf(rect));
          }
        }
      }
      return found;
    };
    const clips: { name: string; box: Box }[] = [];
    let index = 0;
    for (let ancestor: Element | null = row.parentElement; ancestor !== null; ancestor = ancestor.parentElement, index += 1) {
      const style = getComputedStyle(ancestor);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const rect = ancestor.getBoundingClientRect();
      const left = rect.left + ancestor.clientLeft;
      const top = rect.top + ancestor.clientTop;
      clips.push({ name: `${ancestor.tagName.toLowerCase()}#${index}`, box: { left, top, right: left + ancestor.clientWidth, bottom: top + ancestor.clientHeight, width: ancestor.clientWidth, height: ancestor.clientHeight } });
    }
    return {
      row: boxOf(row.getBoundingClientRect()),
      title: boxOf(title.getBoundingClientRect()),
      date: boxOf(date.getBoundingClientRect()),
      tile: boxOf(tile.getBoundingClientRect()),
      pencil: boxOf(pencil.getBoundingClientRect()),
      glyph: boxOf(svg.getBoundingClientRect()),
      titleFragments: fragmentsOf([title]),
      dateFragments: fragmentsOf([date]),
      clips,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
    };
  }, hrefs);
  return geometry;
}

type Geometry = Awaited<ReturnType<typeof measureRow>>;
type Box = Geometry["row"];

function inside(inner: Box, outer: Box): boolean {
  return (
    inner.left >= outer.left - LAYOUT_EPSILON &&
    inner.right <= outer.right + LAYOUT_EPSILON &&
    inner.top >= outer.top - LAYOUT_EPSILON &&
    inner.bottom <= outer.bottom + LAYOUT_EPSILON
  );
}

function clears(first: Box, second: Box): boolean {
  const apartHorizontally = first.right <= second.left + LAYOUT_EPSILON || first.left >= second.right - LAYOUT_EPSILON;
  const apartVertically = first.bottom <= second.top + LAYOUT_EPSILON || first.top >= second.bottom - LAYOUT_EPSILON;
  return apartHorizontally || apartVertically;
}

function draws(box: Box): boolean {
  return box.width > 0 && box.height > 0;
}

describe("numbered meeting identities across the hierarchy histories", { concurrency: 1 }, () => {
  it("D1: engagement and project Meetings panels number the four colliding pairs and name each pencil", async () => {
    const server = await openReviewServer("meeting-panel-identity-");
    try {
      await seedD1Pairs(server.store);
      for (const path of ["/engagements/engagement-1", "/projects/project-1"]) {
        const page = await get(server.origin, path);
        assert.equal(page.status, 200, path);
        assertD1Rows(page.body, path, EXPECTED_D1);
      }
      // Follow #8 and #7 detail and edit destinations from both panels.
      for (const path of ["/engagements/engagement-1", "/projects/project-1"]) {
        const page = await get(server.origin, path);
        for (const id of ["meeting-8", "meeting-7"]) {
          const row = numberedRows(page.body).find((entry) => entry.row.id === id)!.row;
          const detail = await get(server.origin, row.detailHref);
          assert.equal(detail.status, 200, `${path} ${id}: detail opens`);
          assert.ok(detail.body.includes("Prepare the year-end review"), `${path} ${id}: the stored title is intact`);
          const edit = await get(server.origin, row.editHref);
          assert.equal(edit.status, 200, `${path} ${id}: edit opens`);
          assert.equal(readForm(edit.body).controlLabeled("Title")?.value, "Prepare the year-end review",
            `${path} ${id}: the edit form holds the original title`);
        }
      }
    } finally {
      await server.close();
    }
  });

  it("D1 layout: the numbered rows stay readable in both served panels at both widths and themes", async () => {
    const server = await openReviewServer("meeting-panel-identity-layout-");
    try {
      await seedD1Pairs(server.store);
      for (const path of ["/engagements/engagement-1", "/projects/project-1"]) {
        for (const width of [390, 1366] as const) {
          for (const theme of THEMES) {
            const where = `${path} ${width}px ${theme}`;
            await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (view) => {
              const panel = view.locator('[data-record-panel="Meetings"]');
              assert.equal(await panel.count(), 1, `${where}: the page carries its one Meetings panel`);
              for (const want of [EXPECTED_D1[0]!, EXPECTED_D1[1]!, EXPECTED_D1[6]!, EXPECTED_D1[7]!]) {
                const titleHref = `/meetings/${want.id}`;
                const editHref = `/meetings/${want.id}/edit`;
                const at = `${where} ${want.id}`;
                const geometry = await measureRow(view, want.id, { titleHref, editHref });
                const viewport: Box = { left: 0, top: 0, right: geometry.viewport.width, bottom: geometry.viewport.height, width: geometry.viewport.width, height: geometry.viewport.height };
                assert.ok(inside(geometry.row, viewport), `${at}: the row sits inside the viewport`);
                assert.ok(geometry.scrollWidth <= geometry.viewport.width + LAYOUT_EPSILON, `${at}: the page fits the viewport width`);
                for (const [what, box] of [["title", geometry.title], ["date", geometry.date], ["tile", geometry.tile], ["pencil", geometry.pencil], ["glyph", geometry.glyph]] as const) {
                  assert.ok(draws(box), `${at}: the ${what} has nonzero bounds`);
                  assert.ok(inside(box, geometry.row), `${at}: the ${what} stays inside its row`);
                  assert.ok(inside(box, viewport), `${at}: the ${what} stays inside the viewport`);
                  for (const clip of geometry.clips) {
                    assert.ok(inside(box, clip.box), `${at}: the ${what} stays inside the ${clip.name} clip`);
                  }
                }
                assert.ok(inside(geometry.glyph, geometry.pencil), `${at}: the glyph sits inside the pencil`);
                for (const [what, fragments] of [["title", geometry.titleFragments], ["date", geometry.dateFragments]] as const) {
                  assert.ok(fragments.length > 0, `${at}: the ${what} prints at least one fragment`);
                  for (const fragment of fragments) {
                    assert.ok(draws(fragment), `${at}: every ${what} fragment has nonzero bounds`);
                    assert.ok(inside(fragment, geometry.row), `${at}: every ${what} fragment stays inside the row`);
                    assert.ok(inside(fragment, viewport), `${at}: every ${what} fragment stays inside the viewport`);
                    for (const clip of geometry.clips) {
                      assert.ok(inside(fragment, clip.box), `${at}: every ${what} fragment stays inside the ${clip.name} clip`);
                    }
                    assert.ok(clears(fragment, geometry.pencil), `${at}: every ${what} fragment stays clear of the pencil`);
                    assert.ok(clears(fragment, geometry.tile), `${at}: every ${what} fragment stays clear of the tile`);
                  }
                }
                assert.ok(clears(geometry.title, geometry.date), `${at}: the title stays clear of its date line`);
                assert.ok(clears(geometry.tile, geometry.pencil), `${at}: the tile stays clear of the pencil`);
              }
            });
          }
        }
      }
    } finally {
      await server.close();
    }
  });

  it("D2: a corrected edit keeps the qualification and stores only the edited meeting", async () => {
    const server = await openReviewServer("meeting-panel-identity-edit-");
    try {
      await server.store.createClient({ name: "Northwind Advisory" });
      await server.store.createEngagement({ clientId: "client-1", name: "Delivery", status: "active" });
      for (let index = 0; index < 2; index += 1) {
        await server.store.createMeeting({ clientId: "client-1", engagementId: "engagement-1", title: "Review", date: "2026-12-13" });
      }
      const before = await get(server.origin, "/engagements/engagement-1");
      assert.equal(before.status, 200);
      const rows = numberedRows(before.body);
      assert.deepEqual(rows.map((entry) => [entry.row.id, entry.row.title]), [
        ["meeting-2", "Review (Meeting #2) · Delivery (Engagement #1)"],
        ["meeting-1", "Review (Meeting #1) · Delivery (Engagement #1)"],
      ]);

      // Follow #2's pencil: its edit form holds the original title.
      const pencil = rows[0]!.row.editHref;
      assert.equal(pencil, "/meetings/meeting-2/edit");
      const opened = await get(server.origin, pencil);
      assert.equal(opened.status, 200);
      const openedForm = readForm(opened.body);
      assert.equal(openedForm.controlLabeled("Title")?.value, "Review");
      assert.equal(openedForm.value("projectId"), "");

      // A blank title with an impossible date and notes: 400 naming the title.
      const values = { ...openedForm.values };
      values.title = "";
      values.date = "2026-02-30";
      values.notes = "Agreed";
      const first = await post(server.origin, openedForm.action, values);
      assert.equal(first.status, 400);
      const firstForm = readForm(first.body);
      assert.ok(firstForm.alertItems.includes("Title is required"), "the alert names the missing title");
      assert.equal(firstForm.value("notes"), "Agreed");
      assert.equal(firstForm.value("date"), "2026-02-30");

      // Restore the title on that correction form: 400 naming the date, notes kept.
      const restored = { ...firstForm.values, title: "Review" };
      const second = await post(server.origin, firstForm.action, restored);
      assert.equal(second.status, 400);
      const secondForm = readForm(second.body);
      assert.deepEqual(secondForm.alertItems, ["Enter a valid date for date"]);
      assert.equal(secondForm.value("notes"), "Agreed");
      assert.equal(secondForm.value("title"), "Review");

      // Correct the date and save: 303 to the meeting's own detail page.
      const saved = await post(server.origin, secondForm.action, { ...secondForm.values, date: "2026-12-13" });
      assert.equal(saved.status, 303);
      assert.equal(saved.location, "/meetings/meeting-2");

      // The panel qualifies both again, and only meeting-2 carries the notes.
      const after = await get(server.origin, "/engagements/engagement-1");
      assert.equal(after.status, 200);
      assert.deepEqual(numberedRows(after.body).map((entry) => [entry.row.id, entry.row.title]), [
        ["meeting-2", "Review (Meeting #2) · Delivery (Engagement #1)"],
        ["meeting-1", "Review (Meeting #1) · Delivery (Engagement #1)"],
      ]);
      const stored = server.store.snapshot().meetings;
      const two = stored.find((meeting) => meeting.id === "meeting-2")!;
      const one = stored.find((meeting) => meeting.id === "meeting-1")!;
      assert.equal(two.notes, "Agreed");
      assert.equal(one.notes, "");
      assert.deepEqual([two.title, one.title], ["Review", "Review"]);
      assert.deepEqual([two.date, one.date], ["2026-12-13", "2026-12-13"]);
    } finally {
      await server.close();
    }
  });

  it("D3: reassigning #8 to Rollout without JavaScript moves its number between the project panels", async () => {
    const server = await openReviewServer("meeting-panel-identity-reassign-");
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    try {
      await seedD1Pairs(server.store);
      await server.store.createProject({ engagementId: "engagement-1", name: "Rollout" });
      await server.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-2",
        title: "Prepare the year-end review",
        date: "2027-01-14",
      });
      assert.equal(server.store.snapshot().projects[1]!.id, "project-2");

      browser = await launchChromium();
      context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
      const page = await context.newPage();
      const origin = server.origin;
      await page.goto(`${origin}/projects/project-1`, { waitUntil: "load" });

      // Follow #8's pencil without JavaScript.
      const pencil = page.getByRole("link", { name: "Edit Prepare the year-end review (Meeting #8) · Northwind Advisory (Project #1)", exact: true });
      assert.equal(await pencil.count(), 1, "the #8 row carries its own pencil");
      await Promise.all([page.waitForURL(`${origin}/meetings/meeting-8/edit`), pencil.click()]);

      // The form starts with the original title and project-1 selected.
      const opened = readForm(await page.content());
      assert.equal(opened.controlLabeled("Title")?.value, "Prepare the year-end review");
      assert.equal(opened.value("projectId"), "project-1");

      // Clear Project, verify the clear, then choose Rollout.
      await page.selectOption('select[name="projectId"]', "");
      assert.equal(await page.locator('select[name="projectId"]').inputValue(), "");
      await page.selectOption('select[name="projectId"]', "project-2");
      assert.equal(await page.locator('select[name="projectId"]').inputValue(), "project-2");

      // Submit Save meeting once and observe the redirect and final navigation.
      const submit = page.getByRole("button", { name: "Save meeting", exact: true });
      assert.equal(await submit.count(), 1);
      const [response] = await Promise.all([
        page.waitForResponse((reply) => reply.request().method() === "POST"),
        submit.click(),
      ]);
      assert.equal(response.status(), 303);
      await page.waitForURL(`${origin}/meetings/meeting-8`);
      assert.equal(new URL(page.url()).pathname, "/meetings/meeting-8");

      // Both project panels read through the shared numbered row assertions.
      const rolloutPage = await get(origin, "/projects/project-2");
      assert.equal(rolloutPage.status, 200);
      assert.deepEqual(
        numberedRows(rolloutPage.body).map((entry) => [entry.row.id, entry.row.title, entry.row.editHref]),
        [
          ["meeting-9", "Prepare the year-end review (Meeting #9) · Rollout (Project #2)", "/meetings/meeting-9/edit"],
          ["meeting-8", "Prepare the year-end review (Meeting #8) · Rollout (Project #2)", "/meetings/meeting-8/edit"],
        ],
        "/projects/project-2 numbers #9 then #8 under Rollout",
      );

      const northwindPage = await get(origin, "/projects/project-1");
      assert.equal(northwindPage.status, 200);
      const northwindRows = numberedRows(northwindPage.body);
      assert.deepEqual(northwindRows.map((entry) => entry.row.id), ["meeting-7", "meeting-6", "meeting-5", "meeting-4", "meeting-3", "meeting-2", "meeting-1"]);
      const seven = northwindRows.find((entry) => entry.row.id === "meeting-7")!;
      assert.equal(seven.row.title, "Prepare the year-end review", "meeting-7 is now the plain singleton title on its date");
      assert.equal(seven.datetime, "2027-01-14");
      assert.equal(seven.row.editHref, "/meetings/meeting-7/edit");
      assert.equal(northwindRows.some((entry) => entry.row.id === "meeting-8"), false, "meeting-8 has left project-1");
      assert.equal(northwindRows.find((entry) => entry.row.id === "meeting-2")!.row.title,
        `Draft the quarterly plan (Meeting #2) · ${PROJECT}`, "the untouched pairs keep their numbers");

      const eight = server.store.snapshot().meetings.find((meeting) => meeting.id === "meeting-8")!;
      assert.equal(eight.projectId, "project-2");
      assert.equal(eight.title, "Prepare the year-end review");
    } finally {
      if (context !== undefined) await context.close().catch(() => undefined);
      if (browser !== undefined) await browser.close().catch(() => undefined);
      await server.close();
    }
  });
});
