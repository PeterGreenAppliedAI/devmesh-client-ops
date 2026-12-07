const baseMod = await import("/tmp/basewt/src/transcript-source-pages.ts");
const baseHtml = await import("/tmp/basewt/src/html.ts");
const curMod = await import("./src/transcript-source-pages.ts");
const curHtml = await import("./src/html.ts");

function readFor(len) {
  const text = "A".repeat(len);
  const transcriptId = `sha256:${"a".repeat(64)}`;
  const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
  return {
    transcriptId, engagementId: "engagement", meetingId: "meeting-1", sourceId,
    format: "paste", filename: "Pasted text",
    originalBytes: new TextEncoder().encode(text), originalSha256: "d".repeat(64),
    extractedText: text,
    passages: [{ id: `${transcriptId}/p1`, sourceId, range: { start: 0, end: len }, location: { start: 0, end: len, line: 1, column: 1 }, text }],
  };
}
const L = 300000;
for (const [name, mod, html] of [["base", baseMod, baseHtml], ["cur", curMod, curHtml]]) {
  const p1 = mod.passagesSection(readFor(L), "meeting-1", { page: 1 });
  const p2 = mod.passagesSection(readFor(L), "meeting-1", { page: 2 });
  const doc1 = html.renderPage(p1.title, p1.body).html;
  const doc2 = html.renderPage(p2.title, p2.body).html;
  const ids1 = [...doc1.matchAll(/id="([^"]+)"/g)].map((m) => m[1].slice(-12));
  const ids2 = [...doc2.matchAll(/id="([^"]+)"/g)].map((m) => m[1].slice(-12));
  console.log(name, "finalPage", p1.finalPage, "doc1", Buffer.byteLength(doc1), "doc2", Buffer.byteLength(doc2), "rows1", ids1.length, ids1, "rows2", ids2.length, ids2);
}
