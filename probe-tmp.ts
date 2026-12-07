import { openStore } from "./src/store.ts";
import { transcriptService } from "./src/transcript-store.ts";
import { passagesSection, sourcePageHref } from "./src/transcript-source-pages.ts";
import { layoutContextFor } from "./src/layout.ts";
import { renderPage } from "./src/html.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const store = await openStore(dir);
const client = await store.createClient({ name: "C" });
const engagement = await store.createEngagement({ clientId: client.id, name: "E" });
const meeting = await store.createMeeting({ clientId: client.id, engagementId: engagement.id, title: "M", date: "2026-03-01" });
const service = transcriptService(store);
const text = "A".repeat(300_000);
const imported = await service.importTranscript({ kind: "paste", text }, { meetingId: meeting.id });
const read = await service.readSource(imported.transcript.id, imported.sourceIds[0], engagement.id);
const layout = layoutContextFor(sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, 1), store.snapshot());
for (const p of [1, 2]) {
  const section = passagesSection(read, meeting.id, { page: p, layout });
  const html = renderPage(section.title, section.body, layout).html;
  console.log("page", p, "bytes", Buffer.byteLength(html, "utf8"), "final", section.finalPage, "displayed", /displayed range (\d+)–(\d+)/.exec(section.body)?.slice(1), "anchorTail", (section.body.match(/id="[^"]*"/g) ?? []).map(a=>a.slice(-20)).join(","));
}
await store.close();
