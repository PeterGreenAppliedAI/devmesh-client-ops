export function collisionIds(
  rows: readonly { readonly id: string; readonly name: string; readonly date?: string }[],
): ReadonlySet<string> {
  const counts = new Map<string, Map<string | undefined, number>>();
  for (const row of rows) {
    const byDate = counts.get(row.name);
    if (byDate === undefined) {
      counts.set(row.name, new Map([[row.date, 1]]));
      continue;
    }
    byDate.set(row.date, (byDate.get(row.date) ?? 0) + 1);
  }
  const collisions = new Set<string>();
  for (const row of rows) {
    if ((counts.get(row.name)?.get(row.date) ?? 0) > 1) collisions.add(row.id);
  }
  return collisions;
}

export function numberedLabel(
  kind: 'Client' | 'Engagement' | 'Project' | 'Meeting',
  id: string,
  name: string,
): string {
  const suffix = id.slice(id.lastIndexOf('-') + 1);
  return `${name} (${kind} #${suffix})`;
}
