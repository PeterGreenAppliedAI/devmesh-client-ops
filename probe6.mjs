const baseMod = await import("/tmp/basewt/src/transcript-source-pages.ts");
const baseHtml = await import("/tmp/basewt/src/html.ts");
const baseStyle = (await import("/tmp/basewt/src/ui-style.ts")).UI_STYLE;
const curMod = await import("./src/transcript-source-pages.ts");
const curHtml = await import("./src/html.ts");
const curStyle = (await import("./src/ui-style.ts")).UI_STYLE;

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
function docSize(mod, html, read) {
  const s = mod.passagesSection(read, "meeting-1", { page: 1 });
  return { bytes: Buffer.byteLength(html.renderPage(s.title, s.body).html, "utf8"), finalPage: s.finalPage };
}
const one = readFor(["A".repeat(100)]);
const twenty = readFor(Array.from({ length: 20 }, (_, i) => `Point ${i + 1}: short.\n\n`));
const b1 = docSize(baseMod, baseHtml, one);
const c1 = docSize(curMod, curHtml, one);
const b20 = docSize(baseMod, baseHtml, twenty);
const c20 = docSize(curMod, curHtml, twenty);
console.log(JSON.stringify({
  styleDelta: Buffer.byteLength(curStyle) - Buffer.byteLength(baseStyle),
  oneRowSaving: b1.bytes - c1.bytes,
  twentyRowSaving: b20.bytes - c20.bytes,
}));
