const baseDir = "/tmp/basewt";
const curDir = ".";
const baseMod = await import(`${baseDir}/src/transcript-source-pages.ts`);
const curMod = await import(`${curDir}/src/transcript-source-pages.ts`);
const baseHtml = await import(`${baseDir}/src/html.ts`);
const curHtml = await import(`${curDir}/src/html.ts`);

const L = 300000;
const transcriptId = `sha256:${"a".repeat(64)}`;
const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
const passageId = `${transcriptId}/p1`;
function readFor(len) {
  const text = "A".repeat(len);
  return {
    transcriptId, engagementId: "engagement", meetingId: "meeting-1", sourceId,
    format: "paste", filename: "Pasted text",
    originalBytes: new TextEncoder().encode(text), originalSha256: "d".repeat(64),
    extractedText: text,
    passages: [{ id: passageId, sourceId, range: { start: 0, end: len }, location: { start: 0, end: len, line: 1, column: 1 }, text }],
  };
}
const base = baseMod.passagesSection(readFor(L), "meeting-1", { page: 1 });
const b2 = baseMod.passagesSection(readFor(L), "meeting-1", { page: 2 });
const firstLen = Number(/id="[^"]*--([0-9a-f]+)"/.exec(b2.body)?.[1] ?? "");
const page1Chars = parseInt(firstLen, 16);
const baseBodyBytes = Buffer.byteLength(base.body, "utf8");
const baseDocBytes = Buffer.byteLength(baseHtml.renderPage(base.title, base.body).html, "utf8");
const cur = curMod.passagesSection(readFor(page1Chars), "meeting-1", { page: 1 });
const curBodyBytes = Buffer.byteLength(cur.body, "utf8");
const curDocBytes = Buffer.byteLength(curHtml.renderPage(cur.title, cur.body).html, "utf8");
console.log(JSON.stringify({ basePage1Chars: page1Chars, baseBodyBytes, baseDocBytes, curBodyBytes, curDocBytes, bodySaving: baseBodyBytes - curBodyBytes }));
