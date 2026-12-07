import { openStore } from "./src/store.ts";
import { transcriptService } from "./src/transcript-store.ts";
import { passagesSection, sourcePageHref } from "./src/transcript-source-pages.ts";
import { layoutContextFor } from "./src/layout.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseRow } from "./probe-helpers.ts";
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const store = await openStore(dir);
const c = await store.createClient({ name: "C" });
const e = await store.createEngagement({ clientId: c.id, name: "E" });
const m = await store.createMeeting({ clientId: c.id, engagementId: e.id, title: "M", date: "2026-03-01" });
const svc = transcriptService(store);
for (const [label, text] of [["paste300k","A".repeat(300_000)],["pasteSmall","Small one."]] as const) {
  const imp = await svc.importTranscript({ kind: "paste", text }, { meetingId: m.id });
  const read = await svc.readSource(imp.transcript.id, imp.sourceIds[0], e.id);
  const layout = layoutContextFor(sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, 1), store.snapshot());
  const p1 = passagesSection(read, m.id, { page: 1, layout });
  const rows = p1.body.match(/<li data-passage-row[\s\S]*?<\/li>/g) ?? [];
  rows.slice(0,2).forEach((served, i) => {
    const anchor = /id="([^"]+)"/.exec(served)![1];
    const disp = /Shown<\/dt><dd data-passage-displayed-range>(\d+)–(\d+)/.exec(served);
    const start = Number(disp![1]), end = Number(disp![2]);
    const stripped = served.replace(/<p data-passage-text>[\s\S]*?<\/p>/, "<p data-passage-text></p>");
    const legacy = baseRow(read.passages[0], "paste", "", start, end, i+1, anchor, "/p");
    console.log(label, "row", i, "served", Buffer.byteLength(stripped,"utf8"), "legacy", Buffer.byteLength(legacy,"utf8"), "delta", Buffer.byteLength(stripped,"utf8")-Buffer.byteLength(legacy,"utf8"));
  });
}
await store.close();
