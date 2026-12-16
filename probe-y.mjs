// Engagement-heading diagnostic: the padding Chromium computes for the two h2
// headings of an engagement detail at 1366 and 390 px in the light theme, and
// the padding rules the shared stylesheet authors for an h2, read through the
// shared Chromium stylesheet inspector rather than a local cascade.
//
// Run with: node --experimental-strip-types probe-y.mjs
import assert from "node:assert/strict";
import { browserStyles, closeBrowser, computedStyle, inspectStylesheet } from "./test/browser-styles.ts";
import { UI_STYLE } from "./src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "./src/ui-stylesheet.ts";

// The served engagement detail's own hierarchy: the main landmark sits in the
// shell's content column, on a hierarchy detail grid, whose outer section
// carries the project scope the heading rules are written against. Inside the
// scope, one nested section draws its own h2 and one group-head draws the
// group heading.
const document = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>Engagement</title>",
  `<link rel="stylesheet" href="${UI_STYLESHEET_PATH}">`,
  "</head>",
  "<body>",
  '<div class="content">',
  '<main id="main">',
  '<div class="detail-grid hierarchy-detail engagement-detail">',
  "<section>",
  '<section data-project-scope="project-1">',
  "<section><h2 data-heading=\"nested\">Pilot work</h2></section>",
  '<div class="group-head" data-group-head><h2 data-heading="group">Project Pilot</h2></div>',
  "</section>",
  "</section>",
  "</div>",
  "</main>",
  "</div>",
  "</body>",
  "</html>",
].join("\n");

const browserFixture = browserStyles();
try {
  for (const width of [1366, 390]) {
    await browserFixture.withPage({ html: document }, { width, theme: "light" }, async (view) => {
      for (const which of ["nested", "group"]) {
        const heading = view.locator(`[data-heading="${which}"]`);
        assert.equal(await heading.count(), 1, `${which}: the emitted document carries exactly one heading`);
        const style = await computedStyle(heading, ["padding", "padding-left", "padding-right"]);
        console.log(width, which, style["padding"], style["padding-left"], style["padding-right"]);
      }
    });
  }

  // Every padding rule of the shared stylesheet that names an h2, with its
  // source order, its media condition and the declarations it carries, as
  // Chromium read them from the linked sheet's own bytes.
  const inspected = await browserFixture.withPage({ html: document }, { width: 1366, theme: "light" }, async (view) =>
    await inspectStylesheet(view, UI_STYLE, (property) => property.toLowerCase().startsWith("padding")),
  );
  for (const rule of inspected.rules) {
    if (!rule.selectors.some((selector) => /(^|[^a-z0-9-])h2\b/.test(selector))) continue;
    const declarations = rule.declarations.map((one) => `${one.property}:${one.value}`).join(";");
    console.log(rule.order, rule.media.join(" "), rule.selectors.join(" | "), declarations.slice(0, 90));
  }
} finally {
  await closeBrowser();
}
