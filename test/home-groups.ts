/**
 * Reading a rendered Home page by its stable group fragments.
 *
 * Home's agenda groups carry the reference's short display names (Overdue, Due
 * soon, Waiting, High-priority tasks, …), so a test that wants one group must
 * name it the way the page itself does: by the stable fragment id the group's
 * own `<section>` carries. This module is the one place that mapping lives, so
 * every Home test reads the same ids the tiles and rows link to.
 */
import { escapeHtml } from "../src/html.ts";

/** The selector's section title as the stable fragment id Home renders. */
export const HOME_GROUP_IDS: Readonly<Record<string, string>> = Object.freeze({
  "Overdue tasks": "overdue",
  "Tasks due soon": "due-soon",
  "Waiting tasks": "waiting",
  "High-priority tasks": "high-priority",
  "Open blockers": "blockers",
  "Open questions": "questions",
  "Open commitments": "commitments",
  "Open waiting items": "waiting-items",
  "Open follow-ups": "follow-ups",
  "Recent activity": "recent-activity",
  "Engagements in progress": "engagements",
});

/** The fragment id for a selector section title. */
export function homeGroupId(title: string): string {
  const id = HOME_GROUP_IDS[title];
  if (id === undefined) throw new Error(`unknown Home group ${title}`);
  return id;
}

/**
 * One Home group's markup, from its own `<section>` carrying the group's
 * stable fragment id through that section's closing tag. A group the page
 * leaves out returns the empty string rather than failing.
 */
export function homeGroup(document: string, title: string): string {
  const at = document.indexOf(`<section class="group agenda-group" id="${escapeHtml(homeGroupId(title))}">`);
  const panelAt =
    at < 0 ? document.indexOf(`id="${escapeHtml(homeGroupId(title))}"`) : at;
  if (panelAt < 0) return "";
  const start = at < 0 ? document.lastIndexOf("<section", panelAt) : at;
  const end = document.indexOf("</section>", start);
  return document.slice(start, end < 0 ? undefined : end);
}

/** Every agenda group's fragment id, in the order the page draws them. */
export function homeGroupOrder(document: string): string[] {
  return [...document.matchAll(/<section class="group agenda-group" id="([^"]+)">/g)].map((m) => m[1]);
}
