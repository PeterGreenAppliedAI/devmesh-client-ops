import { escapeHtml, link } from "./src/html.ts";
import { UI_STYLE, TRANSCRIPT_STYLE_BYTES } from "./src/ui-style.ts";
const id = "sha256:"+"a".repeat(64)+"/p1";
const p:any = { id, range:{start:0,end:300000}, location:{start:0,end:300000,line:1,column:1} };
function legacy(f:string, start:number, end:number, part:number, anchor:string, href:string){
  const loc = f==="pdf"?"PDF page 3":f==="docx"?"Extracted block":"";
  const meta = [
    `<span class="passage-id" data-passage-id>passage ${escapeHtml(id)}</span>`,
    `<span class="offsets" data-passage-offsets>offsets ${p.range.start}–${p.range.end} (UTF-16, start inclusive, end exclusive)</span>`,
    `<span class="citation" data-passage-citation>citation range ${p.range.start}–${p.range.end}</span>`,
    `<span class="displayed-range" data-passage-displayed-range>displayed range ${start}–${end} (UTF-16, start inclusive, end exclusive)</span>`,
    `<span class="position" data-passage-position>line ${p.location.line}, column ${p.location.column}</span>`,
    ...(loc===""?[]:[`<span class="location" data-passage-location>${escapeHtml(loc)}</span>`]),
    ...(part===1?[]:[`<span class="continuation" data-passage-continuation>continuation ${part}</span>`]),
    link(`${href}#${encodeURIComponent(anchor)}`,"link to this passage","passage-link ui-link"),
  ].join(" ");
  return `<li class="passage" data-passage-row id="${escapeHtml(anchor)}"><p class="passage-text" data-passage-text></p><p class="passage-meta">${meta}</p></li>`;
}
function compact(f:string, start:number, end:number, part:number, anchor:string, href:string){
  const loc = f==="pdf"?"PDF page 3":f==="docx"?"Extracted block":"";
  const facts = [
    `<dt>Id</dt><dd data-passage-id>${escapeHtml(id)}</dd>`,
    `<dt>Range</dt><dd data-passage-offsets>${p.range.start}–${p.range.end} (UTF-16, start inclusive, end exclusive)</dd>`,
    `<dt>Cite</dt><dd data-passage-citation>${p.range.start}–${p.range.end}</dd>`,
    `<dt>Shown</dt><dd data-passage-displayed-range>${start}–${end} (UTF-16, start inclusive, end exclusive)</dd>`,
    `<dt>Line</dt><dd data-passage-position>line ${p.location.line}, column ${p.location.column}</dd>`,
    ...(loc===""?[]:[`<dt>Where</dt><dd data-passage-location>${escapeHtml(loc)}</dd>`]),
    ...(part===1?[]:[`<dt>Part</dt><dd data-passage-continuation>continuation ${part}</dd>`]),
  ].join("");
  return `<li data-passage-row id="${escapeHtml(anchor)}"><p data-passage-text></p><dl data-passage-facts>${facts}</dl><a class="ui-link" data-passage-bookmark href="${escapeHtml(href)}#${encodeURIComponent(anchor)}">link to this passage</a></li>`;
}
const anchor = "passage-"+"0123456789abcdef".repeat(11);
console.log("TRANSCRIPT_STYLE_BYTES", TRANSCRIPT_STYLE_BYTES, "total CSS", Buffer.byteLength(UI_STYLE,"utf8"));
for (const f of ["paste","pdf","docx"]) for (const part of [1,2]) {
  const l = Buffer.byteLength(legacy(f,0,300000,part,anchor,"/m/passages"),"utf8");
  const c = Buffer.byteLength(compact(f,0,300000,part,anchor,"/m/passages"),"utf8");
  console.log(f, part, "legacy", l, "compact", c, "saved", l-c);
}
