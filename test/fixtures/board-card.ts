/**
 * Reading one rendered board card: its visible face and its disclosed options.
 *
 * A card is marked where it is rendered (`src/kanban-pages.ts`), never inferred
 * from the page's structure or from the position of a tag inside a card:
 * `li.row.board-card` holds one `div.card-face` (the decisions an operator reads
 * without opening anything) and one `details.card-options` (the ancestry,
 * missing facts and the native move form). These helpers read those marks, so a
 * card that loses its face or its disclosure fails the count below instead of
 * quietly answering with the wrong slice of a lane.
 *
 * Every helper here answers for exactly one card: a lane or a page holding two
 * cards is refused, which forces the caller to name the card it means instead
 * of relying on document order.
 */
import assert from "node:assert/strict";

/** The inner markup of every `li.row.board-card` in a fragment, in order. */
export function cardsOf(fragment: string): string[] {
  return [...fragment.matchAll(/<li class="row board-card">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
}

/** The one card in a fragment, refusing a lane or page that holds none or many. */
export function onlyCardOf(fragment: string): string {
  const cards = cardsOf(fragment);
  assert.equal(cards.length, 1, "the fragment holds exactly one board card");
  return cards[0];
}

/** The one card in a fragment whose markup links the given href fragment. */
export function cardFor(fragment: string, href: string): string {
  const cards = cardsOf(fragment).filter((card) => card.includes(href));
  assert.equal(cards.length, 1, `the fragment holds exactly one card linking ${href}`);
  return cards[0];
}

/** One card's visible face: the marked `div.card-face`, and nothing after it. */
export function faceOf(card: string): string {
  assert.equal(cardsOf(card).length, 0, "the fragment is one card, not a lane");
  const match = /<div class="card-face">([\s\S]*?)<\/div>/.exec(card);
  assert.notEqual(match, null, "the card marks its visible face");
  return match![1];
}

/** One card's `Task options` disclosure, with its summary and its form. */
export function optionsOf(card: string): string {
  assert.equal(cardsOf(card).length, 0, "the fragment is one card, not a lane");
  const match = /<details class="card-options">([\s\S]*?)<\/details>/.exec(card);
  assert.notEqual(match, null, "the card offers one Task options disclosure");
  return match![0];
}

/**
 * Every card's face and every card's options in a fragment: one pair per card,
 * so a lane or a board with several cards is read card by card rather than as
 * one run of markup.
 */
export function cardPartsOf(fragment: string): { readonly face: string; readonly options: string }[] {
  return cardsOf(fragment).map((card) => ({ face: faceOf(card), options: optionsOf(card) }));
}
