/**
 * The card's two regions are marked where they are rendered, never inferred
 * from a page's structure or from the position of one tag inside a card.
 *
 * This suite holds the shared readers in `test/fixtures/board-card.ts` to that
 * mark over every board the application renders: the whole-workspace board, a
 * client, an engagement and a project board, a directly archived client and
 * engagement board, and a board that only inherits an archive. Each card must
 * carry exactly one `div.card-face` before exactly one `details.card-options`;
 * the face must hold no label/value table, no ancestry link, no select and no
 * form, and the disclosure must hold the ancestry and the card's own form.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("a board card marks its visible face and its disclosed options", () => {
  it("marks one face before one options disclosure on every board and every card", async () => {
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
        const cards = cardsOf(page.html);
        const label = JSON.stringify(scope);
        for (const card of cards) {
          seen += 1;
          assert.equal((card.match(/<div class="card-face">/g) ?? []).length, 1, `${label}: one card face`);
          assert.equal((card.match(/<details class="card-options">/g) ?? []).length, 1, `${label}: one Task options`);
          assert.ok(
            card.indexOf('<div class="card-face">') < card.indexOf('<details class="card-options">'),
            `${label}: the face is emitted before the disclosed options`,
          );
          const face = faceOf(card);
          const options = optionsOf(card);
          // The face is the decisions only.
          assert.doesNotMatch(face, /<dl|<dt>|<dd>|<select|<form|class="move-form"|card-options/);
          assert.doesNotMatch(face, /href="\/clients\//, `${label}: no ancestor link on the face`);
          assert.doesNotMatch(face, /href="\/engagements\//, `${label}: no ancestor link on the face`);
          assert.doesNotMatch(face, /href="\/projects\//, `${label}: no ancestor link on the face`);
          assert.match(face, /<p class="card-title" id="[^"]+"><a href="\/tasks\/[^"]+" class="ui-link">/);
          assert.match(face, /<p class="card-facts">/);
          // The disclosure holds the ancestry and the card's own native form.
          assert.match(options, /^<details class="card-options"><summary>Task options<\/summary>/);
          assert.match(options, /<dt>Client<\/dt>/);
          assert.match(options, /<dt>Engagement<\/dt>/);
          assert.match(options, /<dt>Project<\/dt>/);
          assert.match(options, /<form class="move-form"/);
        }
      }
      // Every lane of the active project board holds its own cards, so a lane
      // reading was exercised where one lane holds more than one card.
      const projectBoard = renderBoard(snapshot, { kind: "project", id: seeded.projectId });
      for (const heading of ["Open", "In progress", "Waiting", "Done"]) {
        const at = projectBoard.html.search(new RegExp(`<h2>${heading} \\d+<\\/h2>`));
        assert.ok(at >= 0, `the project board shows ${heading}`);
        const start = projectBoard.html.lastIndexOf('<section class="board-column', at);
        const end = projectBoard.html.indexOf("</section>", at);
        const lane = projectBoard.html.slice(start, end < 0 ? undefined : end);
        const laneCards = cardsOf(lane);
        assert.ok(laneCards.length > 0, `the ${heading} lane holds a card`);
        if (heading === "Open") manyInOneLane = laneCards.length;
        // A lane holding several cards reads card by card, one pair each.
        const parts = cardPartsOf(lane);
        assert.equal(parts.length, laneCards.length, `the ${heading} lane reads one pair per card`);
        for (const part of parts) {
          assert.match(part.face, /<p class="card-title"/, `a card in ${heading} marks its face`);
          assert.match(part.options, /<form class="move-form"/, `a card in ${heading} discloses its form`);
        }
        // A lane is never answered as one card, even when it holds only one:
        // the readers refuse it, so a caller cannot pick up a lane's card by
        // accident and the lane must be read through `cardPartsOf`.
        for (const reader of [faceOf, optionsOf]) {
          assert.throws(() => reader(lane), /not a lane/, `the ${heading} lane is not one card`);
        }
      }
      assert.ok(manyInOneLane >= 2, "the Open lane holds more than one card");
      assert.ok(seen > 8, "the boards rendered many cards");
    } finally {
      await store.close();
    }
  });
});
