const dir = process.argv[2];
const { renderPage } = await import(`${dir}/src/html.ts`);
const { UI_STYLE } = await import(`${dir}/src/ui-style.ts`);
const { passagesSection } = await import(`${dir}/src/transcript-source-pages.ts`);
const text = "A".repeat(300000);
const transcriptId = `sha256:${"a".repeat(64)}`;
const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
const read = {
  transcriptId, engagementId: "engagement", meetingId: "meeting-1", sourceId,
  format: "paste", filename: "Pasted text",
  originalBytes: new TextEncoder().encode(text), originalSha256: "d".repeat(64),
  extractedText: text,
  passages: [{ id: `${transcriptId}/p1`, sourceId, range: { start: 0, end: 300000 }, location: { start: 0, end: 300000, line: 1, column: 1 }, text }],
};
const s = passagesSection(read, "meeting-1", { page: 1 });
const shell = renderPage("X", "").html;
console.log(JSON.stringify({ styleBytes: Buffer.byteLength(UI_STYLE, "utf8"), emptyShell: Buffer.byteLength(shell, "utf8"), body: Buffer.byteLength(s.body, "utf8") }));
