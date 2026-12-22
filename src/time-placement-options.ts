/**
 * The one shared placement vocabulary of a snapshot: the effectively visible
 * clients, engagements (whose client is visible) and projects (whose engagement
 * is visible), each labelled with the shared numbered collision label and
 * carrying its stored parent ids, raw hourly rate, rounding rule and the
 * current applicable rate with the label of the record that supplies it.
 * Read-only and side-effect free, so the manual editor and the manual-entry
 * correction route offer exactly the same choices from one implementation.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { resolveHourlyRate } from "./hourly-rate.ts";
import { type Client, type RoundingRule } from "./model.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import type { Snapshot } from "./store.ts";

/** The fallback rule when an engagement has none; the store uses the same. */
const DEFAULT_ROUNDING_RULE: RoundingRule = "quarter_hour";

/** One visible client option, its display name resolved once. */
interface ClientOption {
  readonly id: string;
  readonly name: string;
  readonly label: string;
}

/** One visible engagement option with its stored parent and pricing. */
interface EngagementOption {
  readonly id: string;
  readonly clientId: string;
  readonly name: string;
  readonly label: string;
  readonly hourlyRate: number | null;
  readonly applicableRate: number | null;
  readonly rateSource: "engagement" | "client" | null;
  readonly rateSourceLabel: string | null;
  readonly roundingRule: RoundingRule;
}

/** One visible project option with its stored engagement and client. */
interface ProjectOption {
  readonly id: string;
  readonly engagementId: string;
  readonly clientId: string;
  readonly name: string;
  readonly label: string;
}

/** The complete, effectively visible placement vocabulary of one snapshot. */
interface PlacementOptions {
  readonly clients: readonly ClientOption[];
  readonly engagements: readonly EngagementOption[];
  readonly projects: readonly ProjectOption[];
}

/**
 * The effectively visible hierarchy choices: clients, engagements (whose
 * client is visible) and projects (whose engagement is visible), each labelled
 * with the shared numbered collision label so a duplicate name reads as the
 * records do everywhere else.
 */
export function placementOptions(snapshot: Snapshot): PlacementOptions {
  const visibleClients = snapshot.clients.filter((client) => !isEffectivelyArchived(snapshot, client));
  const clientCollisions = collisionIds(visibleClients);
  const clients: ClientOption[] = [];
  const visibleClientById = new Map<string, { readonly client: Client; readonly label: string }>();
  for (const client of visibleClients) {
    const label = clientCollisions.has(client.id) ? numberedLabel("Client", client.id, client.name) : client.name;
    clients.push({ id: client.id, name: client.name, label });
    visibleClientById.set(client.id, { client, label });
  }
  const visibleEngagements = snapshot.engagements.filter(
    (engagement) => visibleClientById.has(engagement.clientId) && !isEffectivelyArchived(snapshot, engagement),
  );
  const engagementCollisions = collisionIds(visibleEngagements);
  const engagements: EngagementOption[] = visibleEngagements.map((engagement) => {
    const label = engagementCollisions.has(engagement.id)
      ? numberedLabel("Engagement", engagement.id, engagement.name)
      : engagement.name;
    const owner = visibleClientById.get(engagement.clientId)!;
    const resolved = resolveHourlyRate(engagement.hourlyRate, owner.client.hourlyRate);
    return {
      id: engagement.id,
      clientId: engagement.clientId,
      name: engagement.name,
      label,
      hourlyRate: engagement.hourlyRate ?? null,
      applicableRate: resolved.rate,
      rateSource: resolved.source,
      rateSourceLabel:
        resolved.source === "engagement" ? label : resolved.source === "client" ? owner.label : null,
      roundingRule: engagement.roundingRule ?? DEFAULT_ROUNDING_RULE,
    };
  });
  const engagementIds = new Set(engagements.map((engagement) => engagement.id));
  const visibleProjects = snapshot.projects.filter(
    (project) => engagementIds.has(project.engagementId) && !isEffectivelyArchived(snapshot, project),
  );
  const projectCollisions = collisionIds(visibleProjects);
  const projects: ProjectOption[] = visibleProjects.map((project) => {
    const engagement = engagements.find((candidate) => candidate.id === project.engagementId)!;
    return {
      id: project.id,
      engagementId: project.engagementId,
      clientId: engagement.clientId,
      name: project.name,
      label: projectCollisions.has(project.id)
        ? numberedLabel("Project", project.id, project.name)
        : project.name,
    };
  });
  return { clients, engagements, projects };
}
