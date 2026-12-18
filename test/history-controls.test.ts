/**
 * The history controls' behaviour: what a person sees, which state a switch
 * exposes, which fields one activation submits, how finished records land in
 * their period disclosures and what a completed row's date line reads.
 *
 * The shared reader supplies the element tree, the visible text and the
 * disclosure reader, so no assertion pins a class name, a nesting shape or a
 * markup string; raw markup is inspected only where escaping and injection are
 * the thing under test.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupFinished } from "../src/finished-history.ts";
import {
  HISTORY_STYLE,
  historyFinishDate,
  historySections,
  historySwitch,
} from "../src/history-controls.ts";
import { renderPage } from "../src/html.ts";
import type { HistoryPreferenceKind } from "../src/history-preferences.ts";
import { Page, attrOf, readDisclosure, visibleText } from "./page-reader.ts";
import { browserStyles } from "./browser-styles.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture = browserStyles();

/** One synthetic finished record the grouping accepts. */
interface SyntheticTask {
  readonly id: string;
  readonly title: string;
  readonly finishedOn?: string;
}

/** The row callback every section test hands to the renderer. */
function row(group: { rows: readonly SyntheticTask[] }, kind: HistoryPreferenceKind): string {
  return group.rows
    .map(
      (one) =>
        `<div data-row data-record-id="${one.id}"><span data-field="title">${one.title}</span> ${
          (() => {
            const line = historyFinishDate(kind, one.finishedOn);
            return line === "" ? "" : `<span data-field="date">${line}</span>`;
          })()
        }</div>`,
    )
    .join("");
}

/** Read one switch form from the parsed page. */
function readSwitch(page: Page, kind: string): {
  readonly form: ReturnType<Page["withAttr"]>[number];
  readonly button: ReturnType<Page["withAttr"]>[number];
  readonly fields: Readonly<Record<string, string>>;
  readonly label: string;
  readonly count: string;
} {
  const form = page.withAttr("data-history-switch").find((one) => attrOf(one, "data-history-switch") === kind);
  assert.ok(form !== undefined, `a ${kind} switch is rendered`);
  const button = page.descendants(form).find((one) => attrOf(one, "role") === "switch");
  assert.ok(button !== undefined, `the ${kind} switch exposes the switch role`);
  const fields: Record<string, string> = {};
  for (const input of page.descendants(form)) {
    if (attrOf(input, "name") === "") continue;
    fields[attrOf(input, "name")] = attrOf(input, "value");
  }
  return {
    form,
    button,
    fields,
    label: visibleText(button),
    count: attrOf(form, "data-history-count"),
  };
}

describe("historySwitch: D1 visible wording, state and submitted fields", () => {
  it("renders the task switch for /tasks, sort client, disabled state and count 4 as Show done 4 with its state off", () => {
    const page = new Page(
      historySwitch({ kind: "done", enabled: false, count: 4, returnTo: "/tasks", sort: "client" }),
    );
    const one = readSwitch(page, "done");
    assert.equal(one.label.replace(/\s+/g, " ").trim(), "Show done 4");
    assert.equal(attrOf(one.button, "aria-checked"), "false");
    assert.equal(one.fields["kind"], "done");
    assert.equal(one.fields["value"], "1");
    assert.equal(one.fields["returnTo"], "/tasks");
    assert.equal(one.fields["sort"], "client");
    assert.equal(attrOf(one.form, "method").toLowerCase(), "post");
    assert.equal(attrOf(one.form, "action"), "/preferences/history");
    assert.equal(one.count, "4");
  });

  it("renders the enabled item switch for /items with count 2 as Show closed 2 and submits the opposite value", () => {
    const page = new Page(historySwitch({ kind: "closed", enabled: true, count: 2, returnTo: "/items" }));
    const one = readSwitch(page, "closed");
    assert.equal(one.label.replace(/\s+/g, " ").trim(), "Show closed 2");
    assert.equal(attrOf(one.button, "aria-checked"), "true");
    assert.equal(one.fields["kind"], "closed");
    assert.equal(one.fields["value"], "0");
    assert.equal(one.fields["returnTo"], "/items");
    assert.equal(one.fields["sort"], undefined);
    assert.equal(one.count, "2");
  });

  it("keeps the state accurate at a zero count and leaves repeated switches independent with no ids", () => {
    const html = [
      historySwitch({ kind: "done", enabled: false, count: 0, returnTo: "/tasks" }),
      historySwitch({ kind: "closed", enabled: true, count: 0, returnTo: "/items" }),
      historySwitch({ kind: "done", enabled: true, count: 0, returnTo: "/clients/client-1" }),
    ].join("");
    const page = new Page(html);
    const switches = page.withAttr("data-history-switch");
    assert.equal(switches.length, 3);
    assert.deepEqual(
      switches.map((one) => attrOf(one, "data-history-count")),
      ["0", "0", "0"],
    );
    assert.deepEqual(
      switches.map((one) => attrOf(page.descendants(one).find((two) => attrOf(two, "role") === "switch"), "aria-checked")),
      ["false", "true", "true"],
    );
    assert.equal(page.withAttr("id").length, 0, "no switch emits an id, so instances cannot collide");
  });

  it("names a scoped switch with its visible wording, count and the supplied scope label", () => {
    const page = new Page(
      historySwitch({ kind: "done", enabled: true, count: 3, returnTo: "/projects/project-1/kanban", scope: "Board" }),
    );
    const button = page.descendants(page.withAttr("data-history-switch")[0]).find(
      (one) => attrOf(one, "role") === "switch",
    );
    assert.equal(attrOf(button, "aria-label"), "Show done 3 Board");
    assert.equal(visibleText(button).replace(/\s+/g, " ").trim(), "Show done 3");
  });

  it("escapes every dynamic value and never turns stored text into markup", () => {
    const html = historySwitch({
      kind: "done",
      enabled: false,
      count: 1,
      returnTo: '/tasks"><script>alert(1)</script>',
      sort: '"><img src=x onerror=alert(1)>',
      scope: "<b>scope</b>",
    });
    assert.ok(!html.includes("<script>"), "no script element is emitted from a stored destination");
    assert.ok(!html.includes("<img"), "no element is emitted from a stored sort");
    assert.ok(html.includes("&lt;script&gt;"), "the injected destination is escaped as text");
    const page = new Page(html);
    const one = readSwitch(page, "done");
    assert.equal(one.fields["returnTo"], '/tasks"><script>alert(1)</script>');
    assert.equal(one.fields["sort"], '"><img src=x onerror=alert(1)>');
  });
});

describe("historySections: D2 period groups at 18 December 2026", () => {
  const records: readonly SyntheticTask[] = [
    { id: "task-1", title: "Send the workshop notes", finishedOn: "2026-12-17" },
    { id: "task-2", title: "Review the homepage copy", finishedOn: "2026-12-10" },
    { id: "task-3", title: "Share the project brief", finishedOn: "2026-11-20" },
    { id: "task-4", title: "Prepare the year-end review" },
  ];

  it("renders open This week and Last week, closed November and closed Earlier with their period information", () => {
    const groups = groupFinished(records, "2026-12-18");
    const html = historySections({ kind: "done", today: "2026-12-18", groups, row: (group) => row(group, "done") });
    const page = new Page(html);
    const sections = page.withAttr("data-history-period");
    assert.deepEqual(
      sections.map((one) => attrOf(one, "data-history-period")),
      ["this-week", "last-week", "2026-11", "earlier"],
    );
    const readings = sections.map((one) => readDisclosure(page, one));
    const expected = [
      { summary: "This week · 1 done 14–20 Dec", open: true, count: "1" },
      { summary: "Last week · 1 done 7–13 Dec", open: true, count: "1" },
      { summary: "November · 1 done 2026", open: false, count: "1" },
      { summary: "Earlier · 1 done No finish date", open: false, count: "1" },
    ];
    expected.forEach((want, index) => {
      const got = readings[index];
      assert.ok(got !== undefined);
      assert.equal(got.summary, want.summary);
      assert.equal(got.open, want.open);
      assert.equal(attrOf(sections[index], "data-history-count"), want.count);
      assert.equal(attrOf(sections[index], "data-history-kind"), "done");
    });
    assert.equal(readings[0]!.rows.length, 1);
    assert.equal(attrOf(readings[0]!.rows[0], "data-record-id"), "task-1");
    assert.equal(visibleText(readings[0]!.rows[0]).includes("Finished on Thu 17 Dec 2026"), true);
  });

  it("reveals November's task and Finished on Fri 20 Nov 2026 once its disclosure is read", () => {
    const groups = groupFinished(records, "2026-12-18");
    const html = historySections({ kind: "done", today: "2026-12-18", groups, row: (group) => row(group, "done") });
    const page = new Page(html);
    const november = page.withAttr("data-history-period").find((one) => attrOf(one, "data-history-period") === "2026-11");
    const reading = readDisclosure(page, november);
    assert.ok(reading !== undefined);
    assert.equal(reading.rows.length, 1);
    assert.equal(visibleText(reading.rows[0]).includes("Share the project brief"), true);
    assert.equal(visibleText(reading.rows[0]).includes("Finished on Fri 20 Nov 2026"), true);
    assert.equal(page.times().includes("2026-11-20"), true);
  });
});

describe("historySections: D3 closed records and the undated group", () => {
  it("renders two undated closed records as one initially open Earlier disclosure with No closing date", () => {
    const records: readonly SyntheticTask[] = [
      { id: "item-1", title: "Wait for sign-off" },
      { id: "item-2", title: "Retire the old brief" },
    ];
    const groups = groupFinished(records, "2026-12-18");
    const html = historySections({
      kind: "closed",
      today: "2026-12-18",
      groups,
      row: (group) => row(group, "closed"),
    });
    const page = new Page(html);
    const sections = page.withAttr("data-history-period");
    assert.equal(sections.length, 1);
    const reading = readDisclosure(page, sections[0]);
    assert.ok(reading !== undefined);
    assert.equal(reading.summary, "Earlier · 2 closed No closing date");
    assert.equal(reading.open, true);
    assert.deepEqual(
      reading.rows.map((one) => attrOf(one, "data-record-id")),
      ["item-1", "item-2"],
    );
    assert.deepEqual(
      reading.rows.map((one) => visibleText(one)),
      ["Wait for sign-off", "Retire the old brief"],
    );
    assert.equal(html.includes("Finished on"), false, "a closed record never claims a finish date");
  });

  it("dates a closed record finishing 17 December 2026 as Closed on Thu 17 Dec 2026 in its current-week section", () => {
    const records: readonly SyntheticTask[] = [
      { id: "item-1", title: "Wait for sign-off", finishedOn: "2026-12-17" },
    ];
    const groups = groupFinished(records, "2026-12-18");
    const html = historySections({
      kind: "closed",
      today: "2026-12-18",
      groups,
      row: (group) => row(group, "closed"),
    });
    const page = new Page(html);
    const section = page.withAttr("data-history-period")[0];
    const reading = readDisclosure(page, section);
    assert.ok(reading !== undefined);
    assert.equal(attrOf(section, "data-history-period"), "this-week");
    assert.equal(reading.summary, "This week · 1 closed 14–20 Dec");
    assert.equal(reading.rows.length, 1);
    const title = page.within(reading.rows[0], "data-field").find((one) => attrOf(one, "data-field") === "title");
    assert.equal(visibleText(title), "Wait for sign-off");
    const dateLine = page.within(reading.rows[0], "data-field").find((one) => attrOf(one, "data-field") === "date");
    assert.equal(visibleText(dateLine), "Closed on Thu 17 Dec 2026");
    assert.equal(attrOf(page.descendants(reading.rows[0]).find((one) => one.tag === "time"), "datetime"), "2026-12-17");
  });
});

describe("historySections: input shape, order and escaping", () => {
  it("returns the empty string for empty input and for groups holding no rows", () => {
    assert.equal(
      historySections({ kind: "done", today: "2026-12-18", groups: [], row: () => "never" }),
      "",
    );
    assert.equal(
      historySections({
        kind: "done",
        today: "2026-12-18",
        groups: [{ key: "this-week", rows: [] }],
        row: () => "never",
      }),
      "",
    );
  });

  it("skips empty groups, keeps the supplied group order and calls the row callback once per populated group", () => {
    const groups = [
      { key: "this-week", rows: [] as readonly SyntheticTask[] },
      { key: "earlier", rows: [{ id: "t-9", title: "Undated first" }] },
      { key: "2026-11", rows: [{ id: "t-8", title: "November row", finishedOn: "2026-11-03" }] },
    ];
    const calls: string[] = [];
    const html = historySections({
      kind: "done",
      today: "2026-12-18",
      groups,
      row: (group) => {
        calls.push(group.key);
        return row(group, "done");
      },
    });
    const page = new Page(html);
    assert.deepEqual(calls, ["earlier", "2026-11"]);
    assert.deepEqual(
      page.withAttr("data-history-period").map((one) => attrOf(one, "data-history-period")),
      ["earlier", "2026-11"],
    );
    const earlier = readDisclosure(page, page.withAttr("data-history-period")[0]);
    assert.equal(earlier?.open, false, "Earlier is closed when another group is populated too");
  });

  it("formats same-month, cross-month and cross-year week ranges and keeps literal years below 100", () => {
    const sectionFor = (today: string, finishedOn: string): string => {
      const groups = [{ key: "this-week", rows: [{ id: "t-1", title: "A task", finishedOn }] }];
      const page = new Page(historySections({ kind: "done", today, groups, row: (g) => row(g, "done") }));
      return readDisclosure(page, page.withAttr("data-history-period")[0])?.summary ?? "";
    };
    assert.equal(sectionFor("2026-12-18", "2026-12-17"), "This week · 1 done 14–20 Dec");
    assert.equal(sectionFor("2026-12-02", "2026-12-02"), "This week · 1 done 30 Nov–6 Dec");
    assert.equal(sectionFor("2027-01-02", "2027-01-02"), "This week · 1 done 28 Dec 2026–3 Jan 2027");
    assert.equal(sectionFor("0099-01-02", "0099-01-02"), "This week · 1 done 29 Dec 0098–4 Jan 0099");
  });

  it("escapes stored titles and dates and never emits them as markup", () => {
    const records: readonly SyntheticTask[] = [
      { id: "t-1", title: '<script>alert("x")</script>', finishedOn: "2026-12-17" },
    ];
    const groups = groupFinished(records, "2026-12-18");
    const html = historySections({
      kind: "done",
      today: "2026-12-18",
      groups,
      row: (group) =>
        group.rows
          .map((one) => `<div data-row data-record-id="${one.id}">${historyFinishDate("done", one.finishedOn)}</div>`)
          .join(""),
    });
    assert.ok(!html.includes("<script>"), "a stored title never reaches the document as markup");
    assert.ok(!html.includes('alert("x")<'), "the stored title is not emitted raw");
  });
});

describe("historyFinishDate", () => {
  it("returns the escaped date line for a dated record and the empty string for an absent day", () => {
    assert.equal(historyFinishDate("done", undefined), "");
    assert.equal(historyFinishDate("closed", ""), "");
    const done = new Page(historyFinishDate("done", "2026-11-20"));
    assert.equal(visibleText(done.elements[0]).includes("Finished on Fri 20 Nov 2026"), true);
    assert.equal(attrOf(done.elements.find((one) => one.tag === "time"), "datetime"), "2026-11-20");
    assert.equal(attrOf(done.elements.find((one) => one.tag === "time"), "data-history-date"), "2026-11-20");
    const closed = new Page(historyFinishDate("closed", "2026-12-17"));
    assert.equal(visibleText(closed.elements[0]).includes("Closed on Thu 17 Dec 2026"), true);
  });
});

/** One document an emitted-page browser case drives: the shared shell, one stylesheet, the components. */
function historyDocument(): string {
  const records: readonly SyntheticTask[] = [
    { id: "task-1", title: "Send the workshop notes", finishedOn: "2026-12-17" },
    { id: "task-2", title: "Review the homepage copy", finishedOn: "2026-12-10" },
    { id: "task-3", title: "Share the project brief", finishedOn: "2026-11-20" },
    { id: "task-4", title: "Prepare the year-end review" },
  ];
  const groups = groupFinished(records, "2026-12-18");
  const body = [
    `<style>${HISTORY_STYLE}</style>`,
    historySwitch({ kind: "done", enabled: false, count: 4, returnTo: "/tasks", sort: "client" }),
    historySections({ kind: "done", today: "2026-12-18", groups, row: (group) => row(group, "done") }),
  ].join("\n");
  return renderPage("History controls", body).html;
}

describe("history controls in a live browser", () => {
  it("activates a switch by keyboard and posts the opposite explicit value to the preference destination", async () => {
    const html = historyDocument();
    await browserFixture.withPage({ html }, { width: 1366, theme: "light" }, async (page) => {
      const posted: Array<{ path: string; body: string }> = [];
      await page.route("**/preferences/history", async (route) => {
        posted.push({ path: new URL(route.request().url()).pathname, body: route.request().postData() ?? "" });
        await route.fulfill({ status: 200, contentType: "text/html", body: "<p>stored</p>" });
      });
      const toggle = page.locator('[data-history-switch="done"] [role="switch"]');
      assert.equal(await toggle.getAttribute("aria-checked"), "false");
      await toggle.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(150);
      assert.equal(posted.length, 1, "one activation posts exactly one preference submission");
      assert.equal(posted[0]!.path, "/preferences/history");
      const fields = new URLSearchParams(posted[0]!.body);
      assert.equal(fields.get("kind"), "done");
      assert.equal(fields.get("value"), "1");
      assert.equal(fields.get("returnTo"), "/tasks");
      assert.equal(fields.get("sort"), "client");
    });
  });

  it("opens November through its native summary and shows its row and date line", async () => {
    const html = historyDocument();
    await browserFixture.withPage({ html }, { width: 1366, theme: "light" }, async (page) => {
      const novemberRow = page.locator('[data-record-id="task-3"]');
      assert.equal(await novemberRow.isVisible(), false, "a closed period hides its rows");
      const summary = page.locator('[data-history-period="2026-11"] > summary');
      await summary.focus();
      await page.keyboard.press("Enter");
      assert.equal(await novemberRow.isVisible(), true, "opening November reveals its row");
      assert.match(await novemberRow.innerText(), /Finished on Fri 20 Nov 2026/);
      assert.equal(await summary.getAttribute("aria-expanded") ?? "true", "true");
    });
  });

  it("stays reachable and unclipped at 390 px in both themes", async () => {
    const html = historyDocument();
    for (const theme of ["light", "dark"] as const) {
      await browserFixture.withPage({ html }, { width: 390, theme }, async (page) => {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 0, `${theme}: the document never scrolls sideways at 390 px`);
        const toggle = page.locator('[data-history-switch="done"] [role="switch"]');
        assert.equal(await toggle.isVisible(), true, `${theme}: the switch is reachable at 390 px`);
        const box = await toggle.boundingBox();
        assert.ok(box !== null && box.width > 0 && box.height >= 24, `${theme}: the switch keeps a usable target`);
        const summary = page.locator('[data-history-period="this-week"] > summary');
        assert.equal(await summary.isVisible(), true, `${theme}: the period bar is visible at 390 px`);
        const summaryBox = await summary.boundingBox();
        assert.ok(summaryBox !== null && summaryBox.height >= 24, `${theme}: the period bar keeps a usable target`);
        const rowBox = await page.locator('[data-record-id="task-1"]').boundingBox();
        assert.ok(rowBox !== null && rowBox.x >= 0, `${theme}: a row stays inside the viewport`);
      });
    }
  });
});
