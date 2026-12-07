/**
 * Reading one rendered board card: its visible face and its disclosed options.
 *
 * A card is marked where it is rendered (`src/kanban-pages.ts`), never inferred
 * from the page's structure or from the position of a tag inside a card: a
 * `li.row.board-card` carries its stored id on its opening tag, one
 * `div.card-face` (the decisions an operator reads without opening anything)
 * and one `details.card-options` (the ancestry, missing facts and the native
 * move form). These helpers read those marks, so a card that loses its face or
 * its disclosure fails the count below instead of quietly answering with the
 * wrong slice of a lane.
 *
 * The opening tag is read with whatever attributes the renderer writes between
 * the class and the closing bracket, so a card that gains a hook (such as its
 * `data-record-id`) still reads as one card here rather than being missed.
 *
 * Every helper here answers for exactly one card: a lane or a page holding two
 * cards is refused, which forces the caller to name the card it means instead
 * of relying on document order.
 */
import assert from "node:assert/strict";

/** The whole markup of every `li.row.board-card` in a fragment, in order. */
export function cardsOf(fragment: string): string[] {
  return [...fragment.matchAll(/<li class="row board-card"[\s\S]*?<\/li>/g)].map((match) => match[0]);
}

/** The stored task id a card names on its opening tag, decoded as written. */
export function idOf(card: string): string {
  const match = /data-record-id="([^"]*)"/.exec(card);
  assert.notEqual(match, null, "the card names its stored task id");
  return match![1];
}

/** The one card in a fragment, refusing a lane or page that holds none or many. */
export function onlyCardOf(fragment: string): string {
  const cards = cardsOf(fragment);
  assert.equal(cards.length, 1, "the fragment holds exactly one board card");
  return cards[0];
}

/**
 * The fragment is one complete card: never a lane or a page, which hold a card
 * plus the markup around it. The card pattern matches the list item the
 * renderer draws, so a complete card reads as exactly itself and a lane is
 * refused by both single-card helpers below.
 */
function assertOneCompleteCard(card: string): void {
  const cards = cardsOf(card);
  assert.ok(cards.length === 1 && cards[0] === card, "the fragment is one card, not a lane");
}

/** One card's visible face: the marked `div.card-face`, and nothing after it. */
export function faceOf(card: string): string {
  assertOneCompleteCard(card);
  const match = /<div class="card-face"[^>]*>([\s\S]*?)<\/div>/.exec(card);
  assert.notEqual(match, null, "the card marks its visible face");
  return match![1];
}

/** One card's `Task options` disclosure, with its summary and its form. */
export function optionsOf(card: string): string {
  assertOneCompleteCard(card);
  const match = /<details class="card-options"[^>]*>([\s\S]*?)<\/details>/.exec(card);
  assert.notEqual(match, null, "the card offers one Task options disclosure");
  return match![0];
}

/** One card's face and one card's options in a fragment: one pair per card. */
export function cardPartsOf(fragment: string): { readonly face: string; readonly options: string }[] {
  return cardsOf(fragment).map((card) => ({ face: faceOf(card), options: optionsOf(card) }));
}
