import { openStore } from "./src/store.ts";
import { transcriptService } from "./src/transcript-store.ts";
import { passagesSection, sourcePageHref } from "./src/transcript-source-pages.ts";
import { layoutContextFor } from "./src/layout.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const store = await openStore(dir);
const c = await store.createClient({ name: "C" });
const e = await store.createEngagement({ clientId: c.id, name: "E" });
const svc = transcriptService(store);
const texts: Record<string,string> = {};
texts["ascii300k"] = "A".repeat(300_000);
const block = 'A < B & C "D" \'E\' 😀 漢字. ';
texts["tricky"] = block.repeat(Math.floor((2*1024*1024)/Buffer.byteLength(block,"utf8"))) + "A".repeat(2*1024*1024 - Buffer.byteLength(block.repeat(Math.floor((2*1024*1024)/Buffer.byteLength(block,"utf8")))));
const many: string[] = [];
for (let i=1;i<=40;i++) many.push(`Point ${i}: a short agreed note.`);
texts["many40"] = many.join("\n\n");
texts["unicode"] = "😀".repeat(80_000);
const out: Record<string, string[]> = {};
for (const [label, text] of Object.entries(texts)) {
  const m = await store.createMeeting({ clientId: c.id, engagementId: e.id, title: label, date: "2026-03-01" });
  const imp = await svc.importTranscript({ kind: "paste", text }, { meetingId: m.id });
  const read = await svc.readSource(imp.transcript.id, imp.sourceIds[0], e.id);
  const layout = layoutContextFor(sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, 1), store.snapshot());
  const first = passagesSection(read, m.id, { page: 1, layout });
  const anchors: string[] = [];
  for (let p = 1; p <= first.finalPage; p++) {
    const s = passagesSection(read, m.id, { page: p, layout });
    anchors.push(...(s.body.match(/id="([^"]+)"/g) ?? []).map(a=>a.slice(4,-1)));
  }
  out[label] = anchors;
}
console.log(JSON.stringify(out));
await store.close();
