import { escapeHtml, link } from "./src/html.ts";
export function baseRow(p: any, f: string, text: string, start: number, end: number, part: number, anchor: string, href: string): string {
  const loc = f === "pdf" ? (p.page === undefined ? "" : `PDF page ${p.page}`) : f === "docx" ? "Extracted block" : "";
  const meta = [
    `<span class="passage-id" data-passage-id>passage ${escapeHtml(p.id)}</span>`,
    `<span class="offsets" data-passage-offsets>offsets ${p.range.start}–${p.range.end} (UTF-16, start inclusive, end exclusive)</span>`,
    `<span class="citation" data-passage-citation>citation range ${p.range.start}–${p.range.end}</span>`,
    `<span class="displayed-range" data-passage-displayed-range>displayed range ${start}–${end} (UTF-16, start inclusive, end exclusive)</span>`,
    `<span class="position" data-passage-position>line ${p.location.line}, column ${p.location.column}</span>`,
    ...(loc === "" ? [] : [`<span class="location" data-passage-location>${escapeHtml(loc)}</span>`]),
    ...(part === 1 ? [] : [`<span class="continuation" data-passage-continuation>continuation ${part}</span>`]),
    link(`${href}#${encodeURIComponent(anchor)}`, "link to this passage", "passage-link ui-link"),
  ].join(" ");
  return `<li class="passage" data-passage-row id="${escapeHtml(anchor)}"><p class="passage-text" data-passage-text>${escapeHtml(text)}</p><p class="passage-meta">${meta}</p></li>`;
}
