import { escapeHtml, link, renderPage } from "./src/html.ts";
import { UI_STYLE } from "./src/ui-style.ts";
import { openStore } from "./src/store.ts";
import { transcriptService } from "./src/transcript-store.ts";
import { passagesSection, sourcePageHref } from "./src/transcript-source-pages.ts";
import { layoutContextFor } from "./src/layout.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
function baseHeader(s: any, meetingId: string): string {
  const textHref = sourcePageHref(s.meetingId, s.transcriptId, s.sourceId, "text");
  const originalHref = sourcePageHref(s.meetingId, s.transcriptId, s.sourceId, "original");
  return [
    `<p data-passages-source>Source: <span data-source-filename>${escapeHtml(s.filename)}</span> <span data-source-format-label>Pasted text</span> (<span data-source-format>paste</span>)</p>`,
    `<p data-passages-views>${link(textHref, "Extracted text")} · ${link(originalHref, "Download original")}</p>`,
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
// extract served rows fully
const rows1 = p1.body.match(/<li data-passage-row[\s\S]*?<\/li>/g) ?? [];
const rows2 = p2.body.match(/<li data-passage-row[\s\S]*?<\/li>/g) ?? [];
const disp1 = /displayed range (\d+)–(\d+)/.exec(p1.body)!;
const disp2 = /displayed range (\d+)–(\d+)/.exec(p2.body)!;
const a1 = /id="([^"]+)"/.exec(rows1[0])![1];
const anchor2 = /id="([^"]+)"/.exec(rows2[0])![1];
const start1 = Number(disp1[1]), end1 = Number(disp1[2]);
const start2 = Number(disp2[1]), end2 = Number(disp2[2]);
const leg1 = baseRow(read.passages[0], "paste", "", start1, end1, 1, a1, "/p");
const serv1 = rows1[0].replace(/<p data-passage-text>[\s\S]*?<\/p>/, "<p data-passage-text></p>");
console.log("row1 served", Buffer.byteLength(serv1,"utf8"), "legacy", Buffer.byteLength(leg1,"utf8"), "delta", Buffer.byteLength(serv1,"utf8")-Buffer.byteLength(leg1,"utf8"));
const leg2 = baseRow(read.passages[0], "paste", "", start2, end2, 2, anchor2, "/p");
const serv2 = rows2[0].replace(/<p data-passage-text>[\s\S]*?<\/p>/, "<p data-passage-text></p>");
console.log("row2 delta", Buffer.byteLength(serv2,"utf8")-Buffer.byteLength(leg2,"utf8"));
const servedHeader = p1.body.slice(0, p1.body.indexOf("<ol"));
console.log("header served", Buffer.byteLength(servedHeader,"utf8"), "legacy", Buffer.byteLength(baseHeader(read, meeting.id),"utf8"));
// pager delta
const pag = /<nav class="pager"[\s\S]*?<\/nav>/.exec(p1.body)?.[0] ?? "";
console.log("pager served", Buffer.byteLength(pag,"utf8"));
console.log("served rows1 bytes", Buffer.byteLength(rows1.join(""),"utf8"), "served text1", end1-start1);
await store.close();
