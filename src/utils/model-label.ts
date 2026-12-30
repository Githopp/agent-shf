/**
 * How a model is named in the agent prompt, the model picker and the query
 * box: its `modelLabels` entry if it has one, then the backend's own label,
 * otherwise `provider/id` when the provider says more than the backend's own
 * name (ash: `strata/swift-1.5`; pi already reports `provider/id`), otherwise
 * the id (claude-code: `opus`).
 */
export function modelDisplayName(
  model: string | undefined,
  provider: string | undefined,
  backend: string | undefined,
  labels: Record<string, string> | undefined = {},
  discoveredLabel?: string,
): string | undefined {
  if (!model) return undefined;
  const qualified = !provider || provider === backend || model.startsWith(`${provider}/`)
    ? model
    : `${provider}/${model}`;
  const bare = qualified.includes("/") ? qualified.slice(qualified.indexOf("/") + 1) : qualified;
  const label = labels?.[qualified] ?? labels?.[model] ?? labels?.[bare];
  if (typeof label === "string" && label.trim()) return label;
  return typeof discoveredLabel === "string" && discoveredLabel.trim() ? discoveredLabel : qualified;
}
