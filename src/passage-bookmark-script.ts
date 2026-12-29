/**
 * The one fixed browser script a transcript passages reader opts into so a
 * saved bookmark keeps reaching its quotation when the live interface changes
 * pagination. A fragment stays in the browser and is never sent with the
 * request, so only the browser can notice that the saved row is no longer on
 * the page it opened.
 *
 * The script reads only the raw `location.hash` and the current
 * `location.pathname`. It recognises the reader's complete canonical passage
 * anchor spelling — lowercase four-digit UTF-16 code-unit groups with an
 * optional canonical positive safe hexadecimal continuation offset — and
 * leaves every other fragment alone: the empty fragment, `#main`, unrelated
 * fragments and malformed or percent-encoded spellings simply return. A row
 * already present in the document carrying `data-passage-row` is the browser's
 * native fragment destination and also returns unchanged; an alias element (or
 * a missing row) is sent to the existing verified resolver under the same
 * current reader path with only its optional `/page/N` suffix removed, so the
 * resolver's own 303 selects the current canonical row bookmark. The
 * destination is built from the current pathname alone, so navigation stays on
 * the same origin, and `location.replace` keeps the preceding document as the
 * browser's Back destination rather than stacking redirect entries.
 */
const PASSAGE_BOOKMARK_SCRIPT_LINES = [
  "(function(){",
  "'use strict';",
  "function canonicalPassageAnchor(raw){",
  "  var m=/^(passage-(?:[0-9a-f]{4})+-(?:[0-9a-f]{4})+)(?:--([1-9a-f][0-9a-f]*))?$/.exec(raw);",
  "  if(m===null){return null;}",
  "  if(m[2]!==undefined){",
  "    var offset=Number.parseInt(m[2],16);",
  "    if(!Number.isSafeInteger(offset)||offset<=0||offset.toString(16)!==m[2]){return null;}",
  "  }",
  "  return raw;",
  "}",
  "function readerBase(pathname){",
  "  var m=/^\\/meetings\\/[^/]+\\/transcripts\\/[^/]+\\/sources\\/[^/]+\\/passages(?:\\/page\\/([1-9][0-9]*))?$/.exec(pathname);",
  "  if(m===null){return null;}",
  "  if(m[1]!==undefined&&!Number.isSafeInteger(Number(m[1]))){return null;}",
  "  return pathname.replace(/\\/page\\/[0-9]+$/,'');",
  "}",
  "function recover(){",
  "  var hash=location.hash;",
  "  if(typeof hash!=='string'||hash.charAt(0)!=='#'){return;}",
  "  var raw=hash.slice(1);",
  "  if(raw===''){return;}",
  "  var anchor=canonicalPassageAnchor(raw);",
  "  if(anchor===null){return;}",
  "  var existing=document.getElementById(anchor);",
  "  if(existing!==null&&existing.hasAttribute('data-passage-row')){return;}",
  "  var base=readerBase(location.pathname);",
  "  if(base===null){return;}",
  "  location.replace(base+'/resolve/'+anchor);",
  "}",
  "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',recover);}else{recover();}",
  "window.addEventListener('hashchange',recover);",
  "})();",
];

/** The exact bytes of the fixed passage-bookmark recovery script. */
export const PASSAGE_BOOKMARK_SCRIPT: string = PASSAGE_BOOKMARK_SCRIPT_LINES.join("\n");
