import { UI_STYLE } from "./src/ui-style.ts";
import { parseRules, styleElement, effectiveCss } from "./test/style-rules.ts";

const page = styleElement("div", {
  classes: ["detail-grid", "hierarchy-detail", "engagement-detail"],
  parent: styleElement("main", { attrs: { id: "main" }, parent: styleElement("div", { classes: ["content"], parent: styleElement("body") }) }),
});
const outer = styleElement("section", { parent: page });
const scope = styleElement("section", { attrs: { "data-project-scope": "project-1" }, parent: outer });
const nested = styleElement("h2", { parent: styleElement("section", { parent: scope }) });
const groupHead = styleElement("div", { classes: ["group-head"], parent: scope });
const groupH2 = styleElement("h2", { parent: groupHead });
for (const width of [1366, 390]) {
  for (const [name, el] of [["nested", nested], ["group", groupH2]]) {
    const css = effectiveCss(UI_STYLE, el, { width, theme: "light" });
    console.log(width, name, css.get("padding"), css.get("padding-left"), css.get("padding-right"));
  }
}
for (const r of parseRules(UI_STYLE)) {
  if (!r.body.includes("padding")) continue;
  const s = r.selectors.join(" | ");
  if (!/h2/.test(s)) continue;
  console.log(r.order, r.media, s, r.body.slice(0, 90));
}
