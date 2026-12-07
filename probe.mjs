const dir = process.argv[2];
const length = Number(process.argv[3] ?? 300000);
const { passagesSection, sourcePageHref } = await import(`${dir}/src/transcript-source-pages.ts`);
const { renderPage } = await import(`${dir}/src/html.ts`);

const text = "A".repeat(length);
const transcriptId = `sha256:${"a".repeat(64)}`;
const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
const passageId = `${transcriptId}/p1`;
const read = {
  transcriptId,
  engagementId: "engagement",
  meetingId: "meeting-1",
  sourceId,
  format: "paste",
  filename: "Pasted text",
  originalBytes: new TextEncoder().encode(text),
  originalSha256: "d".repeat(64),
  extractedText: text,
  passages: [
    { id: passageId, sourceId, range: { start: 0, end: length }, location: { start: 0, end: length, line: 1, column: 1 }, text },
  ],
};
const one = passagesSection(read, "meeting-1", { page: 1 });
const two = passagesSection(read, "meeting-1", { page: 2 });
const b1 = Buffer.byteLength(renderPage(one.title, one.body).html, "utf8");
const b2 = Buffer.byteLength(renderPage(two.title, two.body).html, "utf8");
const rows = two.body.match(/id="passage-[0-9a-f-]+"/g) || [];
const { UI_STYLE } = await import(`${dir}/src/ui-style.ts`);
console.log(JSON.stringify({ finalPage: one.finalPage, b1, b2, page2First: rows[0], styleBytes: UI_STYLE.length }));
