import { escapeHtml, link, renderPage } from "./src/html.ts";
import { UI_STYLE } from "./src/ui-style.ts";
import { openStore } from "./src/store.ts";
import { transcriptService } from "./src/transcript-store.ts";
import { passagesSection, sourcePageHref } from "./src/transcript-source-pages.ts";
import { layoutContextFor } from "./src/layout.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// base row markup, faithful copy
function baseRow(p: any, f: string, text: string, start: number, end: number, part: number, anchor: string, href: string): string {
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
function baseHeader(s: any): string {
  const textHref = sourcePageHref(s.meetingId, s.transcriptId, s.sourceId, "text");
  return [
    `<p data-passages-source>Source: <span data-source-filename>${escapeHtml(s.filename)}</span> <span data-source-format-label>Pasted text</span> (<span data-source-format>paste</span>)</p>`,
    `<p data-passages-views>${link(textHref, "Extracted text")} · ${link(textHref, "Original")}</p>`,
  ].join("\n");
}
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const store = await openStore(dir);
const client = await store.createClient({ name: "C" });
const engagement = await store.createEngagement({ clientId: client.id, name: "E" });
const meeting = await store.createMeeting({ clientId: client.id, engagementId: engagement.id, title: "M", date: "2026-03-01" });
const service = transcriptService(store);
const imported = await service.importTranscript({ kind: "paste", text: "A".repeat(300_000) }, { meetingId: meeting.id });
const read = await service.readSource(imported.transcript.id, imported.sourceIds[0], engagement.id);
const layout = layoutContextFor(sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, 1), store.snapshot());
const p1 = passagesSection(read, meeting.id, { page: 1, layout });
const p2 = passagesSection(read, meeting.id, { page: 2, layout });
const servedDoc1 = Buffer.byteLength(renderPage(p1.title, p1.body, layout).html, "utf8");
const servedDoc2 = Buffer.byteLength(renderPage(p2.title, p2.body, layout).html, "utf8");
const legacyRow1 = baseRow(read.passages[0], read.format, "", 0, 300000, 1, "X".repeat(10), "/p");
const legacyRow2 = baseRow(read.passages[0], read.format, "", 185439, 300000, 2, "X".repeat(10), "/p");
const servedRow1 = (p1.body.match(/<li data-passage-row[\s\S]*?<\/li>/) ?? [""])[0];
const servedRow2 = (p2.body.match(/<li data-passage-row[\s\S]*?<\/li>/) ?? [""])[0];
console.log("row delta page1 (served - legacy):", Buffer.byteLength(servedRow1.replace(/A+/,""),"utf8") - Buffer.byteLength(legacyRow1.replace(/A+/,""),"utf8"));
console.log("row delta page2:", Buffer.byteLength(servedRow2.replace(/A+/,""),"utf8") - Buffer.byteLength(legacyRow2.replace(/A+/,""),"utf8"));
console.log("served doc1", servedDoc1, "doc2", servedDoc2, "cap", 262144);
console.log("style bytes", Buffer.byteLength(UI_STYLE,"utf8"));
await store.close();
