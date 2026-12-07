const baseMod = await import("/tmp/basewt/src/transcript-source-pages.ts");
const curMod = await import("./src/transcript-source-pages.ts");

// Identical content for both readers: same ids, same text.
const transcriptId = `sha256:${"a".repeat(64)}`;
const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
function readFor(texts) {
  let start = 0;
  const passages = texts.map((text, index) => {
    const p = { id: `${transcriptId}/p${index + 1}`, sourceId, range: { start, end: start + text.length }, location: { start, end: start + text.length, line: 1, column: 1 }, text };
    start += text.length;
    return p;
  });
  const full = texts.join("");
  return {
    transcriptId, engagementId: "engagement", meetingId: "meeting-1", sourceId,
    format: "paste", filename: "Pasted text",
    originalBytes: new TextEncoder().encode(full), originalSha256: "d".repeat(64),
    extractedText: full, passages,
  };
}
const one = readFor(["A".repeat(1000)]);
const twenty = readFor(Array.from({ length: 20 }, (_, i) => `Point ${i + 1}: short.\n\n`));
const long = readFor(["A".repeat(300000)]);
const pdf = { ...one, format: "pdf", filename: "notes.pdf", passages: one.passages.map((p) => ({ ...p, page: 3 })) };
const report = (name, read) => {
  const b = baseMod.passagesSection(read, "meeting-1", { page: 1 });
  const c = curMod.passagesSection(read, "meeting-1", { page: 1 });
  console.log(name, "bodyDelta", Buffer.byteLength(b.body) - Buffer.byteLength(c.body));
};
report("one", one);
report("twenty", twenty);
report("long", long);
report("pdf", pdf);
