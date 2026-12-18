/**
 * A board card shows its decisions and its client on its closed face and keeps
 * its ancestry, its missing facts and its own movement form inside one `Task
 * options` disclosure, on every board the application renders.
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
import { cardOfId, laneNamed, readKanban, type BoardCard } from "./kanban-page.ts";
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
 * One card's face carries its decisions and its client: no table, no form, and
 * no engagement or project link. The client's own link is the one ancestry
 * destination the face shows, and the engagement and the project wait inside
 * the disclosure beside the missing facts and the move form.
 */
function assertFaceIsDecisions(card: BoardCard, label: string, expected: Seeded): void {
  assert.ok(card.title !== "", `${label}: the face shows its title`);
  assert.equal(card.href, `/tasks/${card.id}`, `${label}: the title links to the task`);
  assert.ok(card.oneFaceAndOneDisclosure, `${label}: the card marks one face and one disclosure`);
  assert.equal(card.client, "Acme", `${label}: the face names the client`);
  assert.equal(card.clientHref, `/clients/${expected.clientId}`, `${label}: the face links the client's own record`);
  // The face links the client and nothing else: the engagement and the project
  // are read inside the disclosure, never beside the decisions.
  assert.deepEqual(card.faceHrefs, [`/tasks/${card.id}`, `/clients/${expected.clientId}`], `${label}: the face links the task and its client only`);
  assert.deepEqual(card.faceControls, { selects: 0, forms: 0, factTables: 0 }, `${label}: no control or fact table on the face`);
  assert.ok(card.toolsBeforeFace, `${label}: the priority and options row reads before the face`);
  // The ancestry sits in the disclosure: each fact's own destination is
  // resolved inside the disclosure and is the record's own link.
  assert.ok(card.options !== undefined, `${label}: the card offers one Task options disclosure`);
  assert.equal(card.options!.name, `Task options for ${card.title}`, `${label}: the disclosure carries the task's own name`);
  assert.ok(!card.options!.open, `${label}: the disclosure is closed`);
  assert.deepEqual(
    [...card.facts.keys()],
    ["client", "engagement", "project", "owner", "due-date"],
    `${label}: the disclosure names its facts`,
  );
  assert.equal(card.factLinks.get("client"), `/clients/${expected.clientId}`, `${label}: the client destination is the record's own`);
  assert.equal(card.factLinks.get("engagement"), `/engagements/${expected.engagementId}`, `${label}: the engagement destination is the record's own`);
  assert.equal(card.factLinks.get("project"), `/projects/${expected.projectId}`, `${label}: the project destination is the record's own`);
  for (const kind of ["clients", "engagements", "projects"]) {
    const href = [...card.factLinks.values()].find((one) => one.startsWith(`/${kind}/`));
    assert.ok(href !== undefined, `${label}: the disclosure holds the ${kind} link`);
  }
  assert.equal(card.factLinks.get("owner"), "", `${label}: the owner fact is plain text, not a link`);
  assert.ok(card.move !== undefined, `${label}: the card discloses its own move form`);
  assert.equal(card.move!.action, `/tasks/${card.id}/move`, `${label}: the form posts to its own task`);
  assert.equal(card.move!.label, "Move to", `${label}: the select is labelled`);
  assert.equal(card.move!.submit, "Move", `${label}: the form submits with Move`);
  assert.equal(card.move!.hidden.size, 6, `${label}: the form carries all six hidden scope and identity fields`);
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
      // Every active lane of the project board holds its own cards, and the
      // Open lane holds more than one, so a lane is read card by card. The
      // finished cards are revealed by the remembered preference and read with
      // the same card reader as the active lanes.
      const projectBoard = readKanban(
        renderBoard(snapshot, { kind: "project", id: seeded.projectId }, true).html,
      );
      let manyInOneLane = 0;
      for (const heading of ["Open", "In progress", "Waiting"]) {
        const lane = laneNamed(projectBoard, heading);
        assert.ok(lane !== undefined, `the project board shows ${heading}`);
        assert.ok(lane!.cards.length > 0, `the ${heading} lane holds a card`);
        assert.equal(lane!.count, lane!.cards.length, `the ${heading} header counts its cards`);
        if (heading === "Open") manyInOneLane = lane!.cards.length;
      }
      assert.ok(manyInOneLane >= 2, "the Open lane holds more than one card");
      const finished = projectBoard.historyPeriods.flatMap((period) => period.cards);
      assert.ok(finished.length > 0, "Show done reveals the project board's finished cards");
      for (const card of finished) {
        assertFaceIsDecisions(
          { ...card, date: card.date.replace(/^Due /, "") },
          "project / finished",
          seeded,
        );
        assert.equal(card.status.label, "Done", `${card.id}: the finished card states Done`);
        assert.equal(card.status.tone, "success", `${card.id}: the Done badge carries its tone`);
      }
      assert.ok(seen > 8, "the boards rendered many cards");
      // Every card is read from its own lane, once: one face and one disclosure
      // per card, the priority and options row before the face, and every lane's
      // heading counting the cards it actually draws.
      for (const scope of scopes.slice(0, 4)) {
        const scoped = scope.kind !== "all";
        const board = readKanban(renderBoard(snapshot, scope, scoped).html);
        const label = JSON.stringify(scope);
        assert.deepEqual(
          board.lanes.map((lane) => lane.kind),
          ["open", "in_progress", "waiting"],
          `${label}: the three active lanes read in document order`,
        );
        // The done tasks of that reading stay reachable through the remembered
        // switch, on the scoped board's own reveal and the all-scope document's.
        if (scope.kind === "all") {
          const revealed = readKanban(renderBoard(snapshot, scope, true).html);
          assert.ok(revealed.historyPeriods.length > 0, `${label}: Show done reveals the finished cards`);
        }
        const ids = [
          ...board.lanes.flatMap((lane) => lane.cards.map((card) => card.id)),
          ...board.historyPeriods.flatMap((period) => period.cards.map((card) => card.id)),
        ];
        assert.equal(new Set(ids).size, ids.length, `${label}: every card names its own stored task`);
        for (const card of board.historyPeriods.flatMap((period) => period.cards)) {
          const at = `${label} / finished / ${card.id}`;
          assert.equal(card.options?.summary, "Task options", `${at}: the disclosure is named Task options`);
          assert.ok(card.oneFaceAndOneDisclosure, `${at}: one face and one disclosure per card`);
          assert.ok(card.toolsBeforeFace, `${at}: the options row reads before the face`);
          assert.deepEqual(
            { id: card.id, tag: card.listItem.tag, insideList: card.listItem.insideList, listTag: card.listItem.listTag },
            { id: card.id, tag: "li", insideList: true, listTag: "ul" },
            `${at}: the card is one list item of its period's list`,
          );
          assert.equal(cardOfId(board, card.id), card, `${at}: the card is found once on the board`);
        }
        for (const lane of board.lanes) {
          assert.equal(lane.count, lane.cards.length, `${label} / ${lane.name}: the heading counts its cards`);
          for (const card of lane.cards) {
            const at = `${label} / ${lane.name} / ${card.id}`;
            assert.equal(card.options?.summary, "Task options", `${at}: the disclosure is named Task options`);
            assert.ok(card.oneFaceAndOneDisclosure, `${at}: one face and one disclosure per card`);
            assert.ok(card.toolsBeforeFace, `${at}: the options row reads before the face`);
            assert.ok(card.id !== "", `${at}: the card names its stored id`);
            assert.equal(cardOfId(board, card.id), card, `${at}: the card is found once on the board`);
            // The card reads as one list item of its own lane's list: its
            // identity, its grouping and its list-item semantics together, so a
            // card drawn outside a list or grouped in the wrong lane fails here.
            assert.deepEqual(
              { id: card.id, lane: card.listItem.lane, tag: card.listItem.tag, insideList: card.listItem.insideList, listTag: card.listItem.listTag },
              { id: card.id, lane: lane.kind, tag: "li", insideList: true, listTag: "ul" },
              `${at}: the card is one list item in the ${lane.name} lane's list`,
            );
          }
        }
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
