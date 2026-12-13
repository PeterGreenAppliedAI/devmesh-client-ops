/**
 * Reading the stylesheets a served document actually applies, in cascade order.
 *
 * The document shells no longer carry the shared sheet inline: the head links
 * one content-addressed asset, `/assets/ui-<sha256>.css`, and a page may still
 * emit its own local `<style>` additions after the shared sheet. A reader that
 * searched the HTML for the shared CSS would find nothing, so this module
 * resolves the linked sheet back to the exact bytes `UI_STYLE` holds — the same
 * bytes the endpoint serves, whose digest the link names — and keeps every local
 * block in document order after it. Callers therefore compare the same cascade a
 * browser applies: shared sheet first, each page addition after it.
 *
 * Resolution is strict: exactly one active stylesheet link in the head, at the
 * expected root-relative content-addressed path, carrying nothing that would
 * make it apply differently or not at all, and no other asset link in the head.
 * A missing, duplicated, incorrect or off-origin link fails here rather than
 * silently supplying CSS the server never sent.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Page, attrOf, type PageElement } from "./page-reader.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";

/** The verified shared sheet and every local block the document adds after it. */
export interface ServedStyles {
  /** The href the document links the shared sheet at. */
  readonly href: string;
  /** The shared sheet's own bytes, resolved through the verified link. */
  readonly shared: string;
  /** The document's local `<style>` blocks, in document order, as written. */
  readonly local: readonly string[];
  /** The cascade in order: the shared sheet, then each local block. */
  readonly blocks: readonly string[];
  /** Every block joined with a newline, so a rule search reads the cascade. */
  readonly joined: string;
}

/** True when the value names no other origin: no scheme, no authority. */
function isLocal(value: string): boolean {
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !value.startsWith("//") && value.startsWith("/");
}

/** True when the element is an active stylesheet link with nothing that changes how it applies. */
function isActiveLink(link: PageElement): boolean {
  const refused = ["disabled", "alternate", "title", "media", "type", "integrity", "crossorigin", "nonce"];
  if (link.attrs.some((entry) => refused.includes(entry.name))) return false;
  return attrOf(link, "rel") === "stylesheet" && attrOf(link, "href") !== "";
}

/** The inline text of one `<style>` element, exactly as written. */
function styleText(element: PageElement): string {
  const outer = element.outer;
  const open = outer.indexOf(">");
  const close = outer.lastIndexOf("</");
  if (open < 0) return "";
  return close <= open ? outer.slice(open + 1) : outer.slice(open + 1, close);
}

/**
 * Resolve one served document's stylesheets. `expectedPath` and `expectedCss`
 * default to the application's own `UI_STYLESHEET_PATH` and `UI_STYLE`; an
 * isolated regression running a copied module graph supplies its own pair, so
 * the copy's digest and bytes are verified rather than the live ones.
 */
export function servedStyles(
  html: string,
  expectedPath: string = UI_STYLESHEET_PATH,
  expectedCss: string = UI_STYLE,
): ServedStyles {
  const page = new Page(html);
  const head = page.elements.find((element) => element.tag === "head");
  assert.ok(head !== undefined, "the document has a head");
  const links = page.descendants(head).filter((element) => element.tag === "link");
  const active = links.filter(isActiveLink);
  assert.equal(active.length, 1, `the head links exactly one active stylesheet, not ${active.length}`);
  assert.equal(links.length, 1, "the head links no other asset: the shared sheet is the only linked resource");
  const href = attrOf(active[0], "href");
  assert.ok(isLocal(href), `the stylesheet link is root-relative and same-origin: ${href}`);
  assert.equal(href, expectedPath, "the stylesheet link is the expected content-addressed path");
  const digest = createHash("sha256").update(Buffer.from(expectedCss, "utf8")).digest("hex");
  assert.equal(href, `/assets/ui-${digest}.css`, "the link's digest is the digest of the resolved sheet");
  const local = page.elements.filter((element) => element.tag === "style").map(styleText);
  const blocks = [expectedCss, ...local];
  return { href, shared: expectedCss, local, blocks, joined: blocks.join("\n") };
}

/** The shared sheet's own bytes, verified through the document's one link. */
export function sharedStyle(html: string, expectedPath?: string, expectedCss?: string): string {
  return servedStyles(html, expectedPath, expectedCss).shared;
}

/** The document's own local `<style>` blocks, in document order. */
export function localStyles(html: string, expectedPath?: string, expectedCss?: string): readonly string[] {
  return servedStyles(html, expectedPath, expectedCss).local;
}

/** The ordered stylesheet blocks: the shared sheet first, then each local block. */
export function stylesheetBlocks(html: string, expectedPath?: string, expectedCss?: string): readonly string[] {
  return servedStyles(html, expectedPath, expectedCss).blocks;
}

/** Every applied stylesheet joined with a newline, in cascade order. */
export function cascadeStyle(html: string, expectedPath?: string, expectedCss?: string): string {
  return servedStyles(html, expectedPath, expectedCss).joined;
}
