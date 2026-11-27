// Teams and roles: which sub-agents a tier gets, what each runs on, and when its budget runs out. Pure, no I/O.
import { resolveGear, type CatalogModel, type Gear } from "./gears";
import type { Policy, RoleGearSpec, Tier } from "./policy";
import { TIERS } from "./policy";
import type { Usage } from "./pricing";

export const NUDGE_AT = 0.8;
export const STOP_AT = 1;
const AT_LEAST_MEDIUM = new Set<Tier>(["medium", "large", "xlarge"]);
/** A route note goes on medium-or-larger messages, and on any message whose signals added a fan-out role. */
export const noteWorthy = (tier: Tier | null, signalRoleCount = 0): boolean => !!tier && (AT_LEAST_MEDIUM.has(tier) || signalRoleCount > 0);
/** The roles a message's signals add to its tier's team (the team's own roles excluded). */
export const signalRolesFor = (policy: Policy, tier: Tier, contributionIds: readonly string[]): string[] =>
  teamRoles(policy, tier, contributionIds).slice(policy.teams[tier].roles.length);
export const NOTE_PREFIX = "[gearshift]";
/**
 * The operating model the note hands the agent: the lead keeps its capable gear to plan and synthesize, and the
 * saving comes from fanning the gathering and building out to cheaper roles, not from the lead running cheap.
 */
export const LEAD_INSTRUCTION = "you are the lead: plan and synthesize on this gear, and fan the gathering and building out to these roles with the gearshift_spawn tool (independent pieces in parallel, one sub-agent per source or area); do small lookups yourself";

/** Spend tokens: input + cache writes + output + 0.1 x cache reads. */
export function spendTokens(u: Usage): number {
  return Math.round(u.inputTokens + u.cacheWriteTokens + u.outputTokens + 0.1 * u.cacheReadTokens);
}

export interface RoleTarget { role: string; providerId: string; spec: RoleGearSpec; effort: string | undefined; budget: number }

function targetForSpec(role: string, providerId: string, spec: RoleGearSpec, tier: Tier, budget: number): RoleTarget {
  const effort = AT_LEAST_MEDIUM.has(tier) && spec.effortMediumUp ? spec.effortMediumUp : spec.effort;
  return { role, providerId: spec.providerId ?? providerId, spec, effort, budget };
}

/** The role's gear spec for the parent's provider ("*" fallback), the provider it runs on, and its budget at the tier. Null for an unknown role. */
export function roleTarget(policy: Policy, role: string, parentProviderId: string, tier: Tier): RoleTarget | null {
  const r = Object.hasOwn(policy.roles, role) ? policy.roles[role] : undefined;
  if (!r) return null;
  const spec = r.gears[parentProviderId] ?? r.gears["*"];
  return spec ? targetForSpec(role, parentProviderId, spec, tier, r.budget[tier]) : null;
}

export function paceProviders(policy: Policy, legacy: RoleTarget): string[] {
  const pace = policy.subagentPace;
  if (!pace.enabled) return [];
  const byRole = pace.roles[legacy.role];
  const order = byRole?.length ? byRole : pace.providers;
  if (!order.length || !legacy.spec.providerId) return order;
  const pin = legacy.spec.providerId;
  return byRole?.length ? [...new Set([...order, pin])] : [...new Set([pin, ...order])];
}

/** A pace candidate uses its own row or a wildcard that can run on that provider. */
export function paceTarget(policy: Policy, legacy: RoleTarget, providerId: string, tier: Tier): RoleTarget | null {
  const gears = policy.roles[legacy.role]!.gears;
  const own = Object.hasOwn(gears, providerId) ? gears[providerId] : undefined;
  const spec = own && (!own.providerId || own.providerId === providerId) ? own : gears["*"];
  return spec && (!spec.providerId || spec.providerId === providerId)
    ? targetForSpec(legacy.role, providerId, spec, tier, legacy.budget) : null;
}

export function gearForRole(target: RoleTarget, catalog: CatalogModel[] | null): Gear | null {
  return catalog ? resolveGear({ model: target.spec.model, effort: target.effort, serviceTier: target.spec.serviceTier }, catalog) : null;
}

export interface ResolvedRole extends RoleTarget { gear: Gear | null }

export function resolveRole(policy: Policy, role: string, parentProviderId: string, tier: Tier, catalogs: ReadonlyMap<string, CatalogModel[]>): ResolvedRole | null {
  const t = roleTarget(policy, role, parentProviderId, tier);
  if (!t) return null;
  return { ...t, gear: gearForRole(t, catalogs.get(t.providerId) ?? null) };
}

/** Provider ids whose model catalogs are needed to resolve these roles. */
export function providersFor(policy: Policy, roles: readonly string[], parentProviderId: string, tier: Tier): string[] {
  const out = new Set<string>();
  for (const r of roles) { const t = roleTarget(policy, r, parentProviderId, tier); if (t) out.add(t.providerId); }
  return [...out];
}

const kfmt = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export const formatBudget = kfmt;
export const gearLabel = (g: Gear | null, fallback: string) => (g ? `${g.label}${g.effort ? ` · ${g.effort}` : ""}` : fallback);

/** The tier's team plus the roles its message's signals add (deduplicated). Empty for a tier with no team. */
export function teamRoles(policy: Policy, tier: Tier, contributionIds: readonly string[] = []): string[] {
  const base = policy.teams[tier].roles;
  if (base.length === 0) return [];
  const out = [...base];
  for (const id of contributionIds) for (const r of policy.signalRoles[id] ?? []) if (!out.includes(r)) out.push(r);
  return out;
}

/** The single agent-only line appended to a medium-or-larger message. */
export function formatRouteNote(a: { tier: Tier; score: number | null; signalIds?: readonly string[]; policy: Policy; parentProviderId: string; catalogs: ReadonlyMap<string, CatalogModel[]> }): string {
  const team = a.policy.teams[a.tier];
  const roles = teamRoles(a.policy, a.tier, a.signalIds).map((name) => {
    const r = resolveRole(a.policy, name, a.parentProviderId, a.tier, a.catalogs);
    if (!r) return null;
    if (paceProviders(a.policy, r).length) return `${name} → provider chosen at spawn (budget ${kfmt(r.budget)})`;
    const where = r.providerId === a.parentProviderId ? "" : ` on ${r.providerId}`;
    return `${name} → ${gearLabel(r.gear, r.spec.model)}${where} (budget ${kfmt(r.budget)})`;
  }).filter((x): x is string => !!x);
  const parts = [`${NOTE_PREFIX} tier=${a.tier}`, `score=${a.score ?? "?"}`, `team: ${team.summary}`];
  if (roles.length) parts.push(`roles: ${roles.join(", ")}`);
  parts.push(LEAD_INSTRUCTION);
  return parts.join(" · ");
}

export type GuardAction = "none" | "nudge" | "stop";
/** What the budget guard does at this spend. Thresholds are 80% (once) and 100%; a zero budget never triggers. */
export function guardAction(spent: number, budget: number, status: "running" | "nudged" | string): GuardAction {
  if (!(budget > 0)) return "none";
  const f = spent / budget;
  if (f >= STOP_AT && (status === "running" || status === "nudged")) return "stop";
  if (f >= NUDGE_AT && status === "running") return "nudge";
  return "none";
}

export const TIER_LIST = TIERS;
