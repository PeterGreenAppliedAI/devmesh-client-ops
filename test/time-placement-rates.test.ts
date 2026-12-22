/**
 * The placement projection carries the current applicable rate of each visible
 * engagement beside its raw own rate: D1 covers a client-priced, engagement-
 * priced and zero-priced engagement in stored order; D2 covers duplicate
 * client names with the numbered source label and an engagement override; D3
 * covers an unpriced pair with the half-hour rounding rule and the archived
 * owner removing the engagement. Supplementary cases cover the inherited
 * client zero, duplicate engagement names with numbered source labels, the
 * preserved project ownership, the quarter_hour fallback and unchanged input
 * snapshots.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { placementOptions } from "../src/time-placement-options.ts";

const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-placement-rates-"));
  roots.push(dir);
  return dir;
}

async function opened(): Promise<Store> {
  const store = await openStore(tempDir(), { now: () => new Date("2026-12-18T08:00:00.000Z") });
  stores.push(store);
  return store;
}

/** One engagement option read by its stored id. */
function optionOf(snapshot: Snapshot, id: string) {
  const found = placementOptions(snapshot).engagements.find((option) => option.id === id);
  assert.ok(found !== undefined, `the projection offers engagement ${id}`);
  return found;
}

describe("placementOptions applicable rates", () => {
  it("D1 projects client, engagement and zero prices in stored order", async () => {
    const store = await opened();
    await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    await store.createEngagement({ clientId: "client-1", name: "Survey" });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 80 });
    await store.createEngagement({ clientId: "client-1", name: "Courtesy", hourlyRate: 0 });
    const snapshot = store.snapshot();

    const options = placementOptions(snapshot).engagements;
    assert.deepEqual(
      options.map((option) => [option.name, option.applicableRate, option.rateSource, option.rateSourceLabel]),
      [
        ["Survey", 120, "client", "Birch Studio"],
        ["Build", 80, "engagement", "Build"],
        ["Courtesy", 0, "engagement", "Courtesy"],
      ],
    );
    assert.equal(options[0]!.hourlyRate, null, "Survey carries no raw own rate");
    assert.equal(options[1]!.hourlyRate, 80);
    assert.equal(options[2]!.hourlyRate, 0);
  });

  it("D2 names the numbered duplicate client as the source, then the engagement once priced", async () => {
    const store = await opened();
    await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    await store.createClient({ name: "Birch Studio", hourlyRate: 130 });
    await store.createEngagement({ clientId: "client-2", name: "Survey" });
    const snapshot = store.snapshot();

    assert.deepEqual(
      [optionOf(snapshot, "engagement-1").applicableRate, optionOf(snapshot, "engagement-1").rateSource, optionOf(snapshot, "engagement-1").rateSourceLabel],
      [130, "client", "Birch Studio (Client #2)"],
    );

    await store.updateEngagement("engagement-1", { hourlyRate: 130 });
    const priced = optionOf(store.snapshot(), "engagement-1");
    assert.equal(priced.applicableRate, 130);
    assert.equal(priced.rateSource, "engagement");
    assert.equal(priced.rateSourceLabel, "Survey");
    assert.equal(priced.hourlyRate, 130);
  });

  it("D3 keeps the rounding rule for an unpriced pair and drops the engagement with an archived owner", async () => {
    const store = await opened();
    await store.createClient({ name: "Birch Studio" });
    await store.createEngagement({ clientId: "client-1", name: "Survey", roundingRule: "half_hour" });
    const snapshot = store.snapshot();

    const unpriced = optionOf(snapshot, "engagement-1");
    assert.equal(unpriced.applicableRate, null);
    assert.equal(unpriced.rateSource, null);
    assert.equal(unpriced.rateSourceLabel, null);
    assert.equal(unpriced.roundingRule, "half_hour");

    await store.setArchived("client", "client-1", true);
    assert.deepEqual(placementOptions(store.snapshot()).engagements, []);
  });

  it("inherits a client zero as a client source, not as unpriced", async () => {
    const store = await opened();
    await store.createClient({ name: "Harbor Lane Studio", hourlyRate: 0 });
    await store.createEngagement({ clientId: "client-1", name: "Brand Audit" });
    const option = optionOf(store.snapshot(), "engagement-1");
    assert.equal(option.applicableRate, 0);
    assert.equal(option.rateSource, "client");
    assert.equal(option.rateSourceLabel, "Harbor Lane Studio");
  });

  it("labels a duplicate engagement source with its numbered engagement label", async () => {
    const store = await opened();
    await store.createClient({ name: "Northwind Advisory", hourlyRate: 90 });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 75 });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 75 });
    const options = placementOptions(store.snapshot()).engagements;
    assert.deepEqual(
      options.map((option) => [option.label, option.rateSource, option.rateSourceLabel]),
      [
        ["Build (Engagement #1)", "engagement", "Build (Engagement #1)"],
        ["Build (Engagement #2)", "engagement", "Build (Engagement #2)"],
      ],
    );
  });

  it("preserves project ownership and the quarter_hour fallback", async () => {
    const store = await opened();
    await store.createClient({ name: "Northwind Advisory", hourlyRate: 110 });
    await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review" });
    await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
    const snapshot = store.snapshot();

    const options = placementOptions(snapshot);
    assert.deepEqual(
      options.projects.map((project) => [project.id, project.engagementId, project.clientId, project.label]),
      [["project-1", "engagement-1", "client-1", "Website Refresh"]],
    );
    assert.equal(optionOf(snapshot, "engagement-1").roundingRule, "quarter_hour");
    assert.equal(optionOf(snapshot, "engagement-1").applicableRate, 110);
  });

  it("leaves the input snapshot records untouched", async () => {
    const store = await opened();
    await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    await store.createEngagement({ clientId: "client-1", name: "Survey" });
    const snapshot = store.snapshot();
    const before = JSON.stringify(snapshot);

    placementOptions(snapshot);

    assert.equal(JSON.stringify(snapshot), before);
    assert.equal(snapshot.engagements[0]!.hourlyRate, undefined);
  });
});
