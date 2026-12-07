// Compare base vs current per-row and per-header markup sizes for one fixture.
const baseDir = "/tmp/basewt";
const curDir = ".";
const baseMod = await import(`${baseDir}/src/transcript-source-pages.ts`);

// Build a 300k paste read and measure base's page one body directly.
const text = "A".repeat(300000);
const transcriptId = `sha256:${"a".repeat(64)}`;
const sourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
const passageId = `${transcriptId}/p1`;
const read = {
  transcriptId, engagementId: "engagement", meetingId: "meeting-1", sourceId,
  format: "paste", filename: "Pasted text",
  originalBytes: new TextEncoder().encode(text), originalSha256: "d".repeat(64),
  extractedText: text,
};
const passages = [{ id: passageId, sourceId, range: { start: 0, end: 300000 }, location: { start: 0, end: 300000, line: 1, column: 1 }, text }];
const baseSection = baseMod.passagesSection({ ...read, passages }, "meeting-1", { page: 1 });
console.log("base body bytes", Buffer.byteLength(baseSection.body, "utf8"));
console.log("base body head:", baseSection.body.slice(0, 900));
const curMod = await import(`${curDir}/src/transcript-source-pages.ts`);
const curSection = curMod.passagesSection({ ...read, passages }, "meeting-1", { page: 1 });
console.log("cur body bytes", Buffer.byteLength(curSection.body, "utf8"));
console.log("cur body head:", curSection.body.slice(0, 900));
