/**
 * Rendered-measurement harness for the shared stylesheet.
 *
 * The repository's own test runner is Node-only, so the stylesheet tests read
 * the emitted CSS. This script closes the gap the CSS inspection cannot: it
 * starts the real application on a temporary store, seeds the 200-character
 * unbroken client name and task title, serves `/clients/new`, `/due` and
 * `/kanban` plus the bare `renderPage('Example', ...)` fixture, and measures
 * what a browser actually renders in both system themes at 390, 800 and 1366
 * CSS px: computed colours and contrast pairs, element bounds, keyboard focus,
 * scroll positions, board column counts and the accent override.
 *
 * It is not part of `npm test` because it needs a browser; run it directly:
 *
 *   PLAYWRIGHT_PATH=/path/to/playwright node scripts/measure-rendered.mjs
 *
 * `PLAYWRIGHT_PATH` may point at a Playwright package directory (for example a
 * scratch install) whose browsers are found through `PLAYWRIGHT_BROWSERS_PATH`.
 * The script exits non-zero when a measured outcome misses its threshold and
 * prints the failure, so it can gate a release without changing the suite.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeHtml, renderPage } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore } from "../src/store.ts";

// ---------------------------------------------------------------------------
// Fixture: the same 200-character values and wide table as the CSS tests
// ---------------------------------------------------------------------------

const LONG_CLIENT_NAME = "Client" + "x".repeat(194);
const LONG_TASK_TITLE = "Task" + "y".repeat(196);
const TABLE_COLUMNS = 8;
const TABLE_COLUMN_PX = 180;
const WIDE_TABLE_PX = TABLE_COLUMNS * TABLE_COLUMN_PX;

function exampleBody() {
  const cols = Array.from({ length: TABLE_COLUMNS }, () => `<col style="width:${TABLE_COLUMN_PX}px">`).join("");
  const head = Array.from({ length: TABLE_COLUMNS }, (_, index) => `<th scope="col">Column ${index + 1}</th>`).join("");
  const cells =
    Array.from({ length: TABLE_COLUMNS - 1 }, (_, index) => `<td>Row ${index + 1}</td>`).join("") +
    `<td id="last-cell">${LONG_CLIENT_NAME}</td>`;
  return [
    '<p class="summary">Workspace summary</p>',
    '<div class="section">Separated section</div>',
    '<ul class="rows"><li class="row"><span>Compact row</span></li></ul>',
    '<div class="table-scroll" tabindex="0" aria-label="Wide example table">',
    `<table style="min-width:${WIDE_TABLE_PX}px"><colgroup>${cols}</colgroup>` +
      `<thead><tr>${head}</tr></thead><tbody><tr>${cells}</tr></tbody></table>`,
    "</div>",
    `<p>${LONG_TASK_TITLE}</p>`,
    '<span class="badge">open</span>',
    '<span class="badge badge-info">info</span>',
    '<span class="badge badge-success">done</span>',
    '<span class="badge badge-warning">waiting</span>',
    '<span class="badge badge-danger">blocked</span>',
    '<a class="action-secondary" href="/due">Open Due</a>',
    '<button class="action-primary" type="button">Primary</button>',
    '<button class="action-danger" type="button">Danger</button>',
    '<div role="alert">Problem text</div>',
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

const channels = (hex) => {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16));
};

const luminance = (hex) =>
  channels(hex)
    .map((channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    })
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);

const contrast = (foreground, background) => {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
};

/**
 * The `#rrggbb` of a computed colour: a custom property keeps its authored hex,
 * while a normal property computes to `rgb()`. Null when transparent.
 */
const hexOf = (value) => {
  const hex = /^#[0-9a-f]{6}$/i.exec((value ?? "").replace(/^["']|["']$/g, "").trim());
  if (hex !== null) return hex[0].toLowerCase();
  const match = /rgba?\(([^)]+)\)/.exec(value ?? "");
  if (match === null) return null;
  const parts = match[1].split(/[, ]+/).filter(Boolean).map(Number);
  if (parts.length > 3 && parts[3] === 0) return null;
  return `#${parts.slice(0, 3).map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
};

// ---------------------------------------------------------------------------
// The measured checks, run inside the page
// ---------------------------------------------------------------------------

const MEASURE = () => {
  const cs = (element, property) => getComputedStyle(element).getPropertyValue(property).trim();
  const boxOf = (element) => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height, left: rect.left, right: rect.right, top: rect.top };
  };
  /** The background actually painted behind an element. */
  const paintedBackground = (element) => {
    for (let node = element; node !== null; node = node.parentElement) {
      const background = cs(node, "background-color");
      if (background !== "rgba(0, 0, 0, 0)" && background !== "transparent") return background;
    }
    return cs(document.documentElement, "background-color");
  };
  const paint = (selector) => {
    const element = document.querySelector(selector);
    if (element === null || element.getClientRects().length === 0) return null;
    return {
      color: cs(element, "color"),
      background: paintedBackground(element),
      borderColor: cs(element, "border-top-color"),
      borderWidth: cs(element, "border-top-width"),
      backgroundColour: cs(element, "background-color"),
      fontSize: cs(element, "font-size"),
      fontWeight: cs(element, "font-weight"),
      box: boxOf(element),
    };
  };
  /**
   * A token's resolved value as CSS pixels. Chrome serialises a custom property
   * as authored (a hex colour keeps its quotes), so the surrounding quotes are
   * stripped first; `0` stays zero and a rem value is scaled by the 16 px root.
   */
  const unquote = (value) => value.replace(/^["']|["']$/g, "").trim();
  const pixel = (name) => {
    const raw = unquote(cs(document.documentElement, name));
    const rem = /^([\d.]+)rem$/.exec(raw);
    if (rem !== null) return Math.round(Number.parseFloat(rem[1]) * 16);
    return raw === "0" ? 0 : raw;
  };
  const visible = (element) =>
    element.getClientRects().length > 0 &&
    cs(element, "display") !== "none" &&
    cs(element, "visibility") !== "hidden";

  const longValues = [...document.querySelectorAll("main *")]
    .filter((element) => element.children.length === 0 && /^(Clientx{100,}|Tasky{100,})$/.test(element.textContent ?? ""))
    .map((element) => ({
      tag: element.tagName,
      className: String(element.className),
      box: boxOf(element),
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      length: (element.textContent ?? "").length,
    }));

  const scroller = document.querySelector(".table-scroll");
  const lastCell = document.querySelector("#last-cell");
  let table = null;
  if (scroller !== null && lastCell !== null) {
    scroller.scrollLeft = scroller.scrollWidth;
    table = {
      scrollWidth: scroller.scrollWidth,
      clientWidth: scroller.clientWidth,
      scrolledTo: scroller.scrollLeft,
      lastCellRight: lastCell.getBoundingClientRect().right,
      scrollerRight: scroller.getBoundingClientRect().right,
      tableWidth: document.querySelector("table").getBoundingClientRect().width,
    };
  }

  const board = document.querySelector(".board");
  const prose = document.querySelector("p");

  return {
    colorScheme: cs(document.documentElement, "color-scheme"),
    tokens: {
      sizes: ["--size-xs", "--size-sm", "--size-base", "--size-md", "--size-lg", "--size-xl"].map(pixel),
      spacing: ["--space-0", "--space-1", "--space-2", "--space-3", "--space-4", "--space-6", "--space-8", "--space-12"].map(pixel),
      weights: ["--weight-normal", "--weight-semibold", "--weight-bold"].map((name) => cs(document.documentElement, name)),
      proseMeasure: unquote(cs(document.documentElement, "--prose-measure")),
      fontSans: unquote(cs(document.documentElement, "--font-sans")),
      ground: unquote(cs(document.documentElement, "--ground")),
      surface: unquote(cs(document.documentElement, "--surface")),
      accent: unquote(cs(document.documentElement, "--accent")),
      focus: unquote(cs(document.documentElement, "--focus")),
    },
    page: {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      rootOverflow: cs(document.documentElement, "overflow"),
      bodyOverflow: cs(document.body, "overflow"),
    },
    longValues,
    table,
    columns: board === null ? null : cs(board, "grid-template-columns").split(" ").length,
    prose: prose === null ? null : { maxWidth: cs(prose, "max-width"), width: boxOf(prose).width },
    paint: {
      body: paint("body"),
      paragraph: paint("main p"),
      muted: paint("small, .note, .field-label"),
      link: paint("main a[href]:not(.action-primary):not(.action-danger):not(.action-secondary)"),
      currentNav: paint(".primary-nav a[aria-current=page]"),
      otherNav: paint(".primary-nav a:not([aria-current])"),
      skipLink: paint(".skip-link"),
      input: paint("input"),
      select: paint("select"),
      // An ordinary outlined button: the shared rule fills it with the surface
      // and draws its edge in the control-border token.
      // An ordinary outlined button, never the one filled primary submit.
      button: paint("button:not(.action-primary):not(.action-danger):not([type=submit])"),
      primary: paint(".action-primary"),
      danger: paint(".action-danger"),
      secondary: paint(".action-secondary"),
      alert: paint("[role=alert]"),
      badge: paint(".badge"),
      badgeSuccess: paint(".badge-success"),
      badgeWarning: paint(".badge-warning"),
      badgeDanger: paint(".badge-danger"),
      summary: paint(".summary"),
      boardHeading: paint(".board-column h2"),
      moveButton: paint(".move-form button"),
      scroller: paint(".table-scroll"),
    },
    controls: [...document.querySelectorAll("button, a, input, select, textarea, summary")]
      .filter(visible)
      .map((element) => ({
        tag: element.tagName,
        className: String(element.className),
        box: boxOf(element),
        label: (element.textContent ?? element.getAttribute("aria-label") ?? "").trim().slice(0, 24),
      })),
    surfaces: {
      summary: paint(".summary"),
      sectionBorder: (() => {
        const element = document.querySelector(".section");
        return element === null ? null : `${cs(element, "border-top-width")} ${cs(element, "border-top-style")}`;
      })(),
      badgeRadius: (() => {
        const element = document.querySelector(".badge");
        return element === null ? null : cs(element, "border-top-left-radius");
      })(),
    },
  };
};

const TAB_PROBE = () => {
  const element = document.activeElement;
  if (element === null || element === document.body) return null;
  const style = getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
  const y = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
  const top = document.elementFromPoint(x, y);
  return {
    tag: element.tagName,
    className: String(element.className),
    outline: style.outline,
    outlineOffset: style.outlineOffset,
    top: rect.top,
    unobscured: top === element || (top !== null && (element.contains(top) || top.contains(element))),
  };
};

// ---------------------------------------------------------------------------
// The browser and the served documents
// ---------------------------------------------------------------------------

async function playwright() {
  const candidates = [process.env.PLAYWRIGHT_PATH, "playwright"].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const require = createRequire(import.meta.url);
      const resolved = candidate.startsWith("/") ? `${candidate}/index.mjs` : require.resolve(candidate);
      return await import(resolved);
    } catch {
      // Try the next candidate; the caller reports the miss.
    }
  }
  throw new Error(
    "Playwright is not installed. Set PLAYWRIGHT_PATH to a Playwright package directory " +
      "(its browsers are found through PLAYWRIGHT_BROWSERS_PATH) and run again.",
  );
}

const failures = [];
const measured = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};
const record = (message) => measured.push(message);

async function main() {
  const { chromium } = await playwright();
  const dir = mkdtempSync(join(tmpdir(), "measure-rendered-"));
  const store = await openStore(dir);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });

  const client = await store.createClient({ name: LONG_CLIENT_NAME });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Pilot" });
  for (const status of ["open", "in_progress", "waiting", "done"]) {
    await store.createTask({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: LONG_TASK_TITLE,
      owner: "Ada",
      dueDate: "2026-06-30",
      status,
    });
  }

  const pages = new Map([["/bare", renderPage("Example", exampleBody()).html]]);
  for (const path of ["/clients/new", "/due", "/kanban"]) {
    const reply = await fetch(server.origin + path);
    pages.set(path, await reply.text());
  }

  // Serve the same documents from a local origin so request logs stay inside
  // this process and no asset can escape.
  const documents = createServer((request, response) => {
    const body = pages.get((request.url ?? "/").split("?")[0]);
    if (body === undefined) {
      response.writeHead(404);
      response.end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  await new Promise((resolve) => documents.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${documents.address().port}`;

  const browser = await chromium.launch();
  try {
    for (const theme of ["light", "dark"]) {
      for (const width of [390, 800, 1366]) {
        for (const [name, path] of [["bare", "/bare"], ["/clients/new", "/clients/new"], ["/due", "/due"], ["/kanban", "/kanban"]]) {
          const label = `${name}@${width}px/${theme}`;
          const context = await browser.newContext({
            colorScheme: theme,
            viewport: { width, height: 900 },
            deviceScaleFactor: 1,
          });
          const page = await context.newPage();
          const requests = [];
          page.on("request", (request) => requests.push(request.url()));
          await page.goto(origin + path, { waitUntil: "load" });
          const result = await page.evaluate(MEASURE);

          // Theme, scale and prose measure.
          check(result.colorScheme === theme, `${label}: color-scheme is ${result.colorScheme}, not ${theme}`);
          check(
            JSON.stringify(result.tokens.sizes) === JSON.stringify([13, 14, 16, 20, 24, 30]),
            `${label}: type scale ${result.tokens.sizes}`,
          );
          check(
            JSON.stringify(result.tokens.spacing) === JSON.stringify([0, 4, 8, 12, 16, 24, 32, 48]),
            `${label}: spacing scale ${result.tokens.spacing}`,
          );
          check(
            JSON.stringify(result.tokens.weights) === JSON.stringify(["400", "600", "700"]),
            `${label}: weights ${result.tokens.weights}`,
          );
          check(result.tokens.proseMeasure === "70ch", `${label}: prose measure ${result.tokens.proseMeasure}`);
          check(/^system-ui/.test(result.tokens.fontSans), `${label}: font stack ${result.tokens.fontSans}`);

          // Palette: light warm-grey ground with a white surface and a blue
          // accent; dark warm-neutral ground with a distinguishable surface.
          const ground = hexOf(result.tokens.ground);
          const surface = hexOf(result.tokens.surface);
          const accent = hexOf(result.tokens.accent);
          check(ground !== null && surface !== null && accent !== null, `${label}: palette resolves`);
          if (theme === "light") {
            check(luminance(ground) > 0.85 && luminance(ground) < 1, `${label}: ground ${ground} is an off-white`);
            check(surface === "#ffffff", `${label}: surface ${surface} is white`);
            const [red, green, blue] = channels(accent);
            check(blue > red && blue > green, `${label}: accent ${accent} is blue`);
          } else {
            check(luminance(ground) < 0.05, `${label}: dark ground ${ground} is dark`);
            check(
              luminance(surface) > luminance(ground) && luminance(surface) < 0.1,
              `${label}: dark surface ${surface} stands off ${ground}`,
            );
          }

          // Contrast on the actual painted background.
          for (const [key, paint] of Object.entries(result.paint)) {
            if (paint === null) continue;
            const foreground = hexOf(paint.color);
            const background = hexOf(paint.background);
            if (foreground === null || background === null) continue;
            const threshold = key === "scroller" ? 3 : 4.5;
            const ratio = contrast(foreground, background);
            check(ratio >= threshold, `${label}: ${key} contrast ${ratio.toFixed(2)} (${foreground} on ${background})`);
          }
          // Essential control edges clear 3:1 against their adjacent surface.
          for (const key of ["input", "select", "button", "secondary", "moveButton"]) {
            const paint = result.paint[key];
            if (paint === null || paint.borderWidth === "0px") continue;
            const edge = hexOf(paint.borderColor);
            const adjacent = hexOf(paint.backgroundColour);
            if (edge === null || adjacent === null) continue;
            const ratio = contrast(edge, adjacent);
            check(ratio >= 3, `${label}: ${key} control edge ${ratio.toFixed(2)} (${edge} on ${adjacent})`);
          }
          // A filled action is bounded against the page ground by its fill (the
          // primary action) or its own complete border (the danger action whose
          // pale fill would otherwise sit close to the ground).
          const pageGround = hexOf(result.tokens.ground);
          const primary = result.paint.primary;
          if (primary !== null && pageGround !== null) {
            const ratio = contrast(hexOf(primary.backgroundColour), pageGround);
            check(ratio >= 3, `${label}: primary fill ${ratio.toFixed(2)} on the page ground`);
          }
          const dangerPaint = result.paint.danger;
          if (dangerPaint !== null && pageGround !== null && dangerPaint.borderWidth !== "0px") {
            const ratio = contrast(hexOf(dangerPaint.borderColor), pageGround);
            check(ratio >= 3, `${label}: danger border ${ratio.toFixed(2)} on the page ground`);
          }
          // The focus ring clears 3:1 against the surfaces it sits on.
          const ring = hexOf(result.tokens.focus);
          check(ring !== null, `${label}: the focus token resolves`);
          if (ring !== null) {
            for (const backing of [ground, surface]) {
              if (backing === null) continue;
              const ratio = contrast(ring, backing);
              check(ratio >= 3, `${label}: focus ring ${ratio.toFixed(2)} on ${backing}`);
            }
          }

          // Reflow: the document is never wider than its viewport, neither root
          // nor body clips, and the 200-character values wrap inside it.
          check(result.page.scrollWidth <= result.page.clientWidth, `${label}: page scroll width ${result.page.scrollWidth} > ${result.page.clientWidth}`);
          check(result.page.bodyScrollWidth <= result.page.clientWidth, `${label}: body scroll width ${result.page.bodyScrollWidth} > ${result.page.clientWidth}`);
          check(result.page.rootOverflow === "visible", `${label}: root clips overflow (${result.page.rootOverflow})`);
          check(result.page.bodyOverflow === "visible", `${label}: body clips overflow (${result.page.bodyOverflow})`);
          for (const value of result.longValues) {
            if (value.tag === "OPTION") continue;
            check(
              value.scrollWidth <= value.clientWidth + 1 || value.tag === "TD" || value.tag === "TH",
              `${label}: 200-character value overflows ${value.tag}.${value.className} (${value.scrollWidth} > ${value.clientWidth})`,
            );
            check(value.box.width > 0 && value.box.height > 0, `${label}: ${value.tag}.${value.className} carries no box`);
            check(value.box.width <= result.page.clientWidth, `${label}: ${value.tag}.${value.className} is wider than the viewport`);
          }
          // The wide table reaches its last cell by scrolling its container,
          // and the container is the only thing that scrolls sideways.
          if (name === "bare") {
            check(result.table !== null, `${label}: the bare fixture has no table scroller`);
            if (result.table !== null) {
              check(
                result.table.scrollWidth > result.table.clientWidth,
                `${label}: the fixture table (${result.table.tableWidth}px) does not exceed its container (${result.table.clientWidth}px)`,
              );
              check(result.table.scrolledTo > 0, `${label}: the table container did not scroll`);
              check(
                result.table.lastCellRight <= result.table.scrollerRight + 1,
                `${label}: the last cell is unreachable (${result.table.lastCellRight} > ${result.table.scrollerRight})`,
              );
            }
          }
          // Controls are at least 24x24; primary touch actions at least 44x44.
          for (const control of result.controls) {
            check(
              control.box.width >= 24 && control.box.height >= 24,
              `${label}: ${control.tag}.${control.className} "${control.label}" is ${control.box.width.toFixed(1)}x${control.box.height.toFixed(1)}`,
            );
            if (/action-(primary|danger)/.test(control.className)) {
              check(
                control.box.width >= 44 && control.box.height >= 44,
                `${label}: primary touch ${control.tag}.${control.className} is ${control.box.width.toFixed(1)}x${control.box.height.toFixed(1)}`,
              );
            }
          }
          // Zero script or external asset requests.
          for (const request of requests) {
            check(new URL(request).pathname === path, `${label}: external request ${request}`);
          }
          // The Example fixture visibly renders its shared surfaces.
          if (name === "bare") {
            const surfaces = result.surfaces;
            check(surfaces.summary !== null && surfaces.summary.backgroundColour !== "rgba(0, 0, 0, 0)", `${label}: no summary surface`);
            check(surfaces.sectionBorder === "1px solid", `${label}: the section is not separated (${surfaces.sectionBorder})`);
            check(surfaces.badgeRadius === "999px", `${label}: badges are not rounded (${surfaces.badgeRadius})`);
            // Prose is capped at 70ch (about 712 px at this type) and never
            // exceeds the space its column offers.
            check(
              result.prose !== null && result.tokens.proseMeasure === "70ch" && result.prose.width <= 760 &&
                (width < 800 || result.prose.width >= 640),
              `${label}: prose measures ${result.prose && result.prose.width.toFixed(1)}px`,
            );
            record(`${label}: prose ${result.prose.maxWidth} = ${result.prose.width.toFixed(1)}px, table ${result.table.tableWidth.toFixed(1)}px in ${result.table.clientWidth}px`);
          }
          if (name === "/kanban") {
            const expected = width <= 560 ? 1 : width <= 1000 ? 2 : 4;
            check(result.columns === expected, `${label}: ${result.columns} board columns, expected ${expected}`);
            record(`${label}: ${result.columns} board columns`);
          }
          record(`${label}: scroll ${result.page.scrollWidth}/${result.page.clientWidth}, sizes ${result.tokens.sizes.join("/")}, spacing ${result.tokens.spacing.join("/")}`);
          await context.close();
        }
      }
    }

    // Keyboard traversal: the skip link reveals on the first Tab, and every
    // focused control carries an unobscured 3 px outline with a 2 px offset.
    for (const theme of ["light", "dark"]) {
      for (const [name, path] of [["/clients/new", "/clients/new"], ["/due", "/due"], ["/kanban", "/kanban"]]) {
        const context = await browser.newContext({ colorScheme: theme, viewport: { width: 1366, height: 900 } });
        const page = await context.newPage();
        await page.goto(origin + path, { waitUntil: "load" });
        const hidden = await page.evaluate(() => {
          const link = document.querySelector(".skip-link");
          return link === null ? null : link.getBoundingClientRect().top;
        });
        check(hidden !== null, `${name}/${theme}: no skip link`);
        check(hidden !== null && hidden < 0, `${name}/${theme}: the skip link is visible before focus (top=${hidden})`);
        const steps = [];
        for (let index = 0; index < 6; index += 1) {
          await page.keyboard.press("Tab");
          steps.push(await page.evaluate(TAB_PROBE));
        }
        const first = steps[0];
        check(first !== null && /skip-link/.test(first.className), `${name}/${theme}: first Tab lands on ${first && first.className}`);
        check(first !== null && first.top >= 0 && first.top <= 200, `${name}/${theme}: the skip link is not revealed on focus (top=${first && first.top})`);
        for (const step of steps) {
          if (step === null) continue;
          check(/3px/.test(step.outline), `${name}/${theme}: ${step.tag}.${step.className} outline ${step.outline}`);
          check(step.outlineOffset === "2px", `${name}/${theme}: ${step.tag}.${step.className} offset ${step.outlineOffset}`);
          check(step.unobscured, `${name}/${theme}: ${step.tag}.${step.className} is obscured`);
        }
        record(`${name}/${theme} tab order: ${steps.map((step) => step === null ? "-" : `${step.tag}.${step.className}`).join(" > ")}`);
        await context.close();
      }
    }

    // Overriding only `--accent` moves the primary and current-nav treatments
    // and leaves the outlined secondary actions alone.
    for (const theme of ["light", "dark"]) {
      for (const [name, path, selectors] of [
        ["/clients/new", "/clients/new", { submit: 'form[action="/clients/new"] button[type=submit]', filter: "button" }],
        ["/due", "/due", { current: ".primary-nav a[aria-current=page]", filter: ".due-filter button" }],
        ["/kanban", "/kanban", { move: ".move-form button" }],
      ]) {
        const context = await browser.newContext({ colorScheme: theme, viewport: { width: 1366, height: 900 } });
        const page = await context.newPage();
        await page.goto(origin + path, { waitUntil: "load" });
        const read = (map) =>
          page.evaluate((entries) => {
            const out = {};
            for (const [key, selector] of Object.entries(entries)) {
              const element = document.querySelector(selector);
              out[key] = element === null
                ? null
                : {
                    fill: getComputedStyle(element).backgroundColor,
                    color: getComputedStyle(element).color,
                    borderWidth: getComputedStyle(element).borderTopWidth,
                  };
            }
            return out;
          }, map);
        const before = await read(selectors);
        await page.evaluate(() => {
          const style = document.createElement("style");
          style.textContent = ":root{--accent:#7b2d8e}";
          document.head.appendChild(style);
        });
        const after = await read(selectors);
        record(`accent ${name}/${theme}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
        if (name === "/clients/new") {
          check(before.submit !== null && hexOf(after.submit.fill) === "#7b2d8e", `${name}/${theme}: the submit fill did not follow the accent`);
          check(before.filter !== null && before.filter.borderWidth === "1px", `${name}/${theme}: a second filled button sits in the form`);
        }
        if (name === "/due") {
          check(before.current !== null && hexOf(after.current.fill) === "#7b2d8e", `${name}/${theme}: the current nav fill did not follow the accent`);
          check(
            before.filter !== null && before.filter.fill === after.filter.fill && before.filter.borderWidth === "1px",
            `${name}/${theme}: the Due filter button is not an outlined secondary`,
          );
        }
        if (name === "/kanban") {
          check(
            before.move !== null && before.move.fill === after.move.fill && before.move.borderWidth === "1px",
            `${name}/${theme}: the Kanban move button is not an outlined secondary`,
          );
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
    documents.close();
    await server.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  for (const line of measured) console.log(`measured ${line}`);
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(`\n${failures.length === 0 ? "all measured outcomes hold" : `${failures.length} measured failures`}`);
  if (failures.length > 0) process.exitCode = 1;
}

await main();
