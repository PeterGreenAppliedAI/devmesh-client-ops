/**
 * The shared test reader on its own: document order, nested text, parentage,
 * decoded attributes and the disclosure boundary. Each case is markup a page
 * could really emit — reordered attributes, an element nested inside another
 * element's text and a stored name written escaped — so a Home assertion that
 * leans on the reader leans on something exercised here.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Page, attrOf, fragmentOf, readDisclosure, visibleText } from "./page-reader.ts";

describe("page reader: elements, text and order", () => {
  it("keeps document order and reads each element's own nested text", () => {
    const page = new Page('<main id="main"><h1>Head</h1><p>one <b>bold</b> two</p><p>three</p></main>');
    assert.deepEqual(
      page.elements.map((element) => element.tag),
      ["main", "h1", "p", "b", "p"],
    );
    assert.equal(visibleText(page.elements[2]), "one bold two", "a nested element's text stays in its parent");
    assert.equal(visibleText(page.elements[3]), "bold", "the child carries its own text");
    assert.deepEqual(page.times(), [], "a document with no time carries none");
  });

  it("records parentage, so a scope excludes its siblings", () => {
    const page = new Page(
      '<section data-section="a"><div data-row data-record-id="r1">one</div></section>' +
        '<section data-section="b"><div data-row data-record-id="r2">two</div></section>',
    );
    const a = page.having("data-section", "a")[0];
    const b = page.having("data-section", "b")[0];
    assert.deepEqual(page.within(a, "data-row").map((row) => attrOf(row, "data-record-id")), ["r1"]);
    assert.deepEqual(page.within(b, "data-row").map((row) => attrOf(row, "data-record-id")), ["r2"]);
    const r2 = page.withAttr("data-record-id")[1];
    assert.ok(page.inside(r2, "data-section"), "a row knows it sits inside a section");
    assert.equal(page.first(a, "does-not-exist"), undefined, "a scope returns nothing for an absent attribute");
  });

  it("reads attribute values whatever order they are written in", () => {
    const page = new Page(
      '<a data-action="title" class="ui-link" href="/tasks/t1">First</a>' +
        '<a class="ui-link" href="/tasks/t2" data-action="title">Second</a>',
    );
    const [first, second] = page.withAttr("data-action");
    assert.equal(attrOf(first, "href"), "/tasks/t1");
    assert.equal(attrOf(second, "href"), "/tasks/t2", "a reordered start tag reads the same");
    assert.deepEqual(page.links(undefined).map((anchor) => visibleText(anchor)), ["First", "Second"]);
    assert.deepEqual(page.withHref("/tasks/t2").map((anchor) => visibleText(anchor)), ["Second"]);
  });

  it("decodes an escaped stored name back to what the person stored", () => {
    const page = new Page('<p title="Acme &lt;Ltd&gt; &amp; &quot;Co&quot;">Acme &lt;Ltd&gt; &amp; &quot;Co&quot;</p>');
    const [paragraph] = page.elements;
    assert.equal(visibleText(paragraph), 'Acme <Ltd> & "Co"');
    assert.equal(attrOf(paragraph, "title"), 'Acme <Ltd> & "Co"');
    assert.match(paragraph.outer, /&lt;Ltd&gt;/, "the raw markup stays available for escaping checks");
  });

  it("reads a time's machine-readable day and a fragment destination", () => {
    const page = new Page(
      '<span class="range"><time datetime="2026-11-22" title="Sun 22 Nov 2026">22 Nov</time></span>' +
        '<a href="#overdue" class="stat ui-link">Overdue</a>',
    );
    assert.deepEqual(page.times(), ["2026-11-22"]);
    assert.equal(fragmentOf(attrOf(page.links(undefined)[0], "href")), "overdue");
    assert.equal(fragmentOf("/kanban"), "", "a plain path names no fragment");
  });
});

describe("page reader: disclosures", () => {
  it("separates a disclosure's summary from its closed contents", () => {
    const page = new Page(
      '<details data-disclosure="earlier"><summary>1 earlier event</summary>' +
        '<ul><li data-row data-record-id="e1">older</li></ul></details>',
    );
    const disclosure = readDisclosure(page, page.withAttr("data-disclosure")[0]);
    assert.ok(disclosure !== undefined);
    assert.equal(disclosure.summary, "1 earlier event");
    assert.equal(disclosure.open, false, "no open attribute means closed");
    assert.deepEqual(disclosure.rows.map((row) => attrOf(row, "data-record-id")), ["e1"]);
  });

  it("reads an explicit open attribute as open, whatever its position", () => {
    const page = new Page(
      '<details data-disclosure="x" open class="dropdown"><summary>two more</summary><ol><li data-row>x</li></ol></details>',
    );
    const disclosure = readDisclosure(page, page.withAttr("data-disclosure")[0]);
    assert.equal(disclosure?.open, true, "a boolean attribute is read by presence");
    assert.equal(disclosure?.summary, "two more");
    assert.equal(readDisclosure(page, undefined), undefined, "a missing disclosure reads as absent");
  });
});
