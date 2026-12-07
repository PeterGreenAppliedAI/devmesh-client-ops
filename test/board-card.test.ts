/**
 * A board card shows its decisions on its face and keeps its ancestry, its
 * missing facts and its own movement form inside one `Task options` disclosure,
 * on every board the application renders.
 *
 * The reader in `test/kanban-page.ts` reads a card once, by the hooks the page
 * writes where it renders it: the card's stored id, its face, each named fact
 * and its own move form. This suite holds that reading to every scope - the
 * whole workspace, a client, an engagement and a project - and to the archived
 * boards, so a card that loses its face or its disclosure fails here instead of
 * quietly answering with the wrong slice of a lane.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneNamed, readKanban, type BoardCard } from "./kanban-page.ts";
import { cardPartsOf, cardsOf, faceOf, optionsOf } from "./fixtures/board-card.ts";
import { renderBoard } from "../src/kanban-pages.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "board-card-"));
  roots.push(dir);
  return dir;
}

interface Seeded {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly archivedClientId: string;
  readonly archivedEngagementId: string;
  readonly inheritedProjectId: string;
}

/**
 * A client with an engagement and a project holding one task in every lane (two
 * in Open, so a lane holds more than one card), plus an archived client whose
 * engagement is archived too and a project under that engagement that only
 * inherits the flag.
 */
async function seed(store: Store): Promise<Seeded> {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Rollout" });
  for (const status of ["open", "in_progress", "waiting", "done"] as const) {
    await store.createTask({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: `${status} <one>`,
      status,
      owner: status === "open" ? "" : "Sam",
      priority: status === "waiting" ? "high" : "normal",
    });
  }
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Second open",
  });

  const archivedClient = await store.createClient({ name: "Archived" });
  await store.setArchived("client", archivedClient.id, true);
  const hiddenEngagement = await store.createEngagement({ clientId: archivedClient.id, name: "Hidden" });
  await store.setArchived("engagement", hiddenEngagement.id, true);
  const inheritedProject = await store.createProject({ engagementId: hiddenEngagement.id, name: "Inherited" });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    archivedClientId: archivedClient.id,
    archivedEngagementId: hiddenEngagement.id,
    inheritedProjectId: inheritedProject.id,
  };
}

/**
 * One card's face carries only decisions: no table, no form, no ancestry link.
 * The three ancestry destinations are resolved inside the disclosure, and each
 * one is the record's own link rather than a repeat of the face.
 */
function assertFaceIsDecisions(card: BoardCard, label: string, expected: Seeded): void {
  assert.ok(card.title !== "", `${label}: the face shows its title`);
  assert.equal(card.href, `/tasks/${card.id}`, `${label}: the title links to the task`);
  assert.ok(card.outer.includes(`data-record-id="${card.id}"`), `${label}: the card names its stored id`);
  // Not one of the three ancestry link types appears on the face: the client,
  // the engagement and the project each wait inside the disclosure.
  for (const kind of ["clients", "engagements", "projects"]) {
    assert.ok(!card.faceOuter.includes(`href="/${kind}/`), `${label}: no ${kind} link on the face`);
  }
  assert.ok(!card.faceOuter.includes("<select"), `${label}: no select on the face`);
  assert.ok(!card.faceOuter.includes("<form"), `${label}: no form on the face`);
  assert.ok(!card.faceOuter.includes("<dl"), `${label}: no fact table on the face`);
  // The ancestry sits in the disclosure, never on the face: each fact's own
  // destination is resolved inside the disclosure, and it is the record's own
  // link rather than a repeat of the face.
  assert.ok(card.options !== undefined, `${label}: the card offers one Task options disclosure`);
  assert.ok(!card.options!.open, `${label}: the disclosure is closed`);
  assert.deepEqual(
    [...card.facts.keys()],
    ["client", "engagement", "project", "owner", "due-date"],
    `${label}: the disclosure names its facts`,
  );
  assert.match(card.factLinks.get("client") ?? "", /^\/clients\/[^/]+$/, `${label}: the disclosure links the client`);
  assert.equal(card.factLinks.get("client"), `/clients/${expected.clientId}`, `${label}: the client destination is the record's own`);
  assert.equal(card.factLinks.get("engagement"), `/engagements/${expected.engagementId}`, `${label}: the engagement destination is the record's own`);
  assert.equal(card.factLinks.get("project"), `/projects/${expected.projectId}`, `${label}: the project destination is the record's own`);
  for (const kind of ["clients", "engagements", "projects"]) {
    const href = [...card.factLinks.values()].find((one) => one.startsWith(`/${kind}/`));
    assert.ok(href !== undefined, `${label}: the disclosure holds the ${kind} link`);
    assert.ok(card.outer.includes(`href="${href}"`), `${label}: the disclosure's own markup carries the ${kind} link`);
  }
  assert.ok(card.factLinks.get("owner") === "", `${label}: the owner fact is plain text, not a link`);
  assert.ok(card.move !== undefined, `${label}: the card discloses its own move form`);
  assert.equal(card.move!.action, `/tasks/${card.id}/move`, `${label}: the form posts to its own task`);
}

describe("a board card shows its decisions and discloses the rest", () => {
  it("reads one face and one Task options on every board, and each card's own form", async () => {
    const store = await openStore(tempDir());
    try {
      const seeded = await seed(store);
      const snapshot: Snapshot = store.snapshot();
      const scopes = [
        { kind: "all" } as const,
        { kind: "client", id: seeded.clientId } as const,
        { kind: "engagement", id: seeded.engagementId } as const,
        { kind: "project", id: seeded.projectId } as const,
        { kind: "client", id: seeded.archivedClientId } as const,
        { kind: "engagement", id: seeded.archivedEngagementId } as const,
        { kind: "project", id: seeded.inheritedProjectId } as const,
      ];
      let seen = 0;
      let manyInOneLane = 0;
      for (const scope of scopes) {
        const page = renderBoard(snapshot, scope);
        const board = readKanban(page.html);
        const label = JSON.stringify(scope);
        for (const lane of board.lanes) {
          for (const card of lane.cards) {
            seen += 1;
            assertFaceIsDecisions(card, `${label} / ${lane.name}`, seeded);
          }
        }
      }
      // Every lane of the active project board holds its own cards, and the
      // Open lane holds more than one, so a lane is read card by card. A lane
      // is never answered as one card, even when it holds only one: both
      // single-card helpers refuse it and accept one of its cards, so a caller
      // cannot pick up a lane's card by accident.
      const projectMarkup = renderBoard(snapshot, { kind: "project", id: seeded.projectId }).html;
      const projectBoard = readKanban(projectMarkup);
      for (const heading of ["Open", "In progress", "Waiting", "Done"]) {
        const lane = laneNamed(projectBoard, heading);
        assert.ok(lane !== undefined, `the project board shows ${heading}`);
        assert.ok(lane!.cards.length > 0, `the ${heading} lane holds a card`);
        assert.equal(lane!.count, lane!.cards.length, `the ${heading} heading counts its cards`);
        if (heading === "Open") manyInOneLane = lane!.cards.length;
        const section = lane!.outer;
        for (const reader of [faceOf, optionsOf]) {
          assert.throws(() => reader(section), /not a lane/, `the ${heading} lane is not one card`);
          assert.doesNotThrow(() => reader(lane!.cards[0].outer), `the ${heading} lane's card is one card`);
        }
        const parts = cardPartsOf(section);
        assert.equal(parts.length, lane!.cards.length, `the ${heading} lane reads one pair per card`);
        for (const part of parts) {
          assert.match(part.face, /card-title/, `a card in ${heading} marks its face`);
          assert.match(part.options, /move-form/, `a card in ${heading} discloses its form`);
        }
      }
      assert.ok(manyInOneLane >= 2, "the Open lane holds more than one card");
      assert.ok(seen > 8, "the boards rendered many cards");
      // The raw markup agrees with the reader card for card: one list item per
      // read card, each with one marked face and one Task options disclosure, so
      // a card that loses either fails here as well as in the lane reader.
      for (const scope of scopes.slice(0, 4)) {
        const markup = renderBoard(snapshot, scope).html;
        const board = readKanban(markup);
        const laneMarkup = markup.split('data-lane="').slice(1);
        assert.equal(laneMarkup.length, board.lanes.length, "the board draws every lane the reader finds");
        let readCards = 0;
        for (const [index, section] of laneMarkup.entries()) {
          const kind = section.slice(0, section.indexOf('"'));
          const lane = board.lanes[index];
          assert.equal(lane.kind, kind, "the lane reader follows document order");
          const cards = cardsOf(section);
          assert.equal(cards.length, lane.cards.length, `the ${kind} lane's markup matches its read cards`);
          for (const [position, card] of lane.cards.entries()) {
            assert.equal(cards[position], card.outer, `the ${kind} lane's card markup is one list item`);
            assert.equal(faceOf(card.outer), card.faceOuter.slice("<div class=\"card-face\" data-field=\"face\">".length, -"</div>".length), "the marked face is the read face");
            assert.ok(optionsOf(card.outer).length > 0, "each card marks one Task options disclosure");
            const parts = cardPartsOf(card.outer);
            assert.equal(parts.length, 1, "a card is never read as a lane");
            assert.deepEqual(Object.keys(parts[0]), ["face", "options"], "a card reads as one face and one disclosure");
            // One face and one Task options in that order, read through the
            // card-scoped hooks rather than by counting class names.
            const faceAt = card.outer.indexOf('<div class="card-face"');
            const optionsAt = card.outer.indexOf('<details class="card-options"');
            assert.ok(faceAt >= 0 && optionsAt >= 0, "the card marks its face and its Task options");
            assert.ok(faceAt < optionsAt, "the face is emitted before the disclosed options");
            assert.equal(card.outer.split('data-field="face"').length - 1, 1, "the card marks exactly one face");
            assert.equal(card.outer.split('data-disclosure="options"').length - 1, 1, "the card marks exactly one Task options");
            assert.equal(card.options?.summary, "Task options", "the disclosure is named Task options");
            readCards += 1;
          }
        }
        assert.equal(readCards, board.lanes.reduce((total, lane) => total + lane.cards.length, 0), "every rendered card is read from its own markup");
      }
      // An archived scope's board shows an empty board and no card at all.
      const archived = readKanban(
        renderBoard(snapshot, { kind: "project", id: seeded.inheritedProjectId }).html,
      );
      assert.deepEqual(archived.lanes.flatMap((lane) => lane.cards), []);
    } finally {
      await store.close();
    }
  });
});
