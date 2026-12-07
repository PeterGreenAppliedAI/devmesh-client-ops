const curMod = await import("./src/transcript-source-pages.ts");
const curHtml = await import("./src/html.ts");
const { UI_STYLE } = await import("./src/ui-style.ts");

const transcriptId = `sha256:${"a".repeat(64)}`;
const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
function readFor(len) {
  const text = "A".repeat(len);
  return {
    transcriptId, engagementId: "engagement", meetingId: "meeting-1", sourceId,
    format: "paste", filename: "Pasted text",
    originalBytes: new TextEncoder().encode(text), originalSha256: "d".repeat(64),
    extractedText: text,
    passages: [{ id: `${transcriptId}/p1`, sourceId, range: { start: 0, end: len }, location: { start: 0, end: len, line: 1, column: 1 }, text }],
  };
}
function served(len) {
  const s = curMod.passagesSection(readFor(len), "meeting-1", { page: 1 });
  return { bytes: Buffer.byteLength(curHtml.renderPage(s.title, s.body).html, "utf8"), finalPage: s.finalPage };
}
let low = 1, high = 200000;
while (low < high) {
  const mid = Math.floor((low + high + 1) / 2);
  if (served(mid).finalPage === 1) low = mid; else high = mid - 1;
}
console.log(JSON.stringify({ maxLen: low, atMax: served(low), atMaxPlus1: served(low + 1), styleBytes: Buffer.byteLength(UI_STYLE) }));
