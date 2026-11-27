import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { bounded } from "./bounded";
import type { PaceSnapshot } from "./pace";

const LIST_RESOURCES = "provider-usage.v1.listResources";
const GET_RESOURCE = "provider-usage.v1.getResource";
const FIRST_LOOKUP_TIMEOUT_MS = 750;
const RETRY_LOOKUP_TIMEOUT_MS = 1250;
const NATIVE_PUBLISHERS = new Map([
  ["claude-code", "provider-claude-code"],
  ["codex", "provider-codex"],
]);

// Reject oversized arrays before parsing individual entries.
function limitedArray<T extends z.ZodType>(item: T, max: number) {
  return z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= max).pipe(z.array(item));
}

const identifier = z.string().min(1).max(256);
const discoverySchema = limitedArray(z.object({ pluginId: identifier }), 24);
const environmentSchema = z.object({ hostId: identifier });
const resourceListSchema = z.object({
  resources: limitedArray(z.object({
    id: z.string().min(1).max(1024),
    providerId: identifier,
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("host"), hostId: identifier }),
      z.object({ kind: z.literal("shared") }),
    ]),
  }), 256).refine((resources) => new Set(resources.map(({ id }) => id)).size === resources.length),
});
const measurementSchema = z.object({
  observedAt: z.number().int().nonnegative().nullable(),
  usage: z.object({
    status: z.literal("ok"),
    windows: limitedArray(z.object({
      kind: z.string().min(1).max(64).default("custom"),
      usedPercent: z.number().nonnegative(),
      resetsAt: z.string().max(64).pipe(z.iso.datetime({ offset: true })).nullish(),
    }), 64),
  }),
});

type Inventory = z.infer<typeof resourceListSchema> & { pluginId: string };
type EnvironmentInventory = { hostId: string; inventories: Inventory[]; hasAccountPool: boolean };

function coalesce<T>(pending: Map<string, Promise<T>>, key: string, start: () => Promise<T>): Promise<T> {
  const running = pending.get(key);
  if (running) return running;
  const promise = start().finally(() => pending.delete(key));
  pending.set(key, promise);
  return promise;
}

async function timeboxed<T>(timeoutMs: number, read: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const controller = new AbortController();
  try {
    return await bounded(Promise.resolve().then(() => read(controller.signal)), timeoutMs, null);
  } finally {
    controller.abort();
  }
}

export function createUsageReader(
  sdk: BbPluginApi["sdk"],
): (environmentId: string, providers: readonly string[]) => Promise<Map<string, PaceSnapshot> | null> {
  const pendingInventories = new Map<string, Promise<EnvironmentInventory | null>>();
  const pendingSnapshots = new Map<string, Promise<PaceSnapshot | null>>();

  function readInventories(environmentId: string, timeoutMs: number) {
    // The retry must not join an inventory request still settling from the first attempt.
    const key = JSON.stringify([environmentId, timeoutMs]);
    return coalesce(pendingInventories, key, () => timeboxed(timeoutMs, async (signal) => {
      const [rawEnvironment, rawSources] = await Promise.all([
        sdk.environments.get({ environmentId, signal }),
        sdk.plugins.experimental_discoverRpc({ method: LIST_RESOURCES, signal }),
      ]);
      const { hostId } = environmentSchema.parse(rawEnvironment);
      const sources = discoverySchema.parse(rawSources);
      const pluginIds = [...new Set(sources.map(({ pluginId }) => pluginId))];

      signal.throwIfAborted();
      const inventories = await Promise.all(pluginIds.map(async (pluginId) => {
        const result = await sdk.plugins.callRpc({
          pluginId, method: LIST_RESOURCES, input: {}, outputSchema: resourceListSchema, signal,
        });
        return { pluginId, ...resourceListSchema.parse(result) };
      }));
      return { hostId, inventories, hasAccountPool: pluginIds.includes("account-pool") };
    }));
  }

  function readSnapshot(environmentId: string, providerId: string) {
    const key = JSON.stringify([environmentId, providerId]);
    const attempt = (timeoutMs: number) => timeboxed(timeoutMs, async (signal) => {
      const inventory = await readInventories(environmentId, timeoutMs);
      if (!inventory) return null;
      const nativePublisher = NATIVE_PUBLISHERS.get(providerId);
      // The pool can supply Claude/Codex credentials even with no subscription resources to list.
      if (inventory.hasAccountPool && nativePublisher) return null;

      const matches = inventory.inventories.flatMap(({ pluginId, resources }) =>
        resources.filter(({ providerId: id, scope }) =>
          id === providerId && (scope.kind === "shared" || scope.hostId === inventory.hostId),
        ).map((resource) => ({ pluginId, resource })),
      );
      if (matches.length !== 1) return null;
      const { pluginId, resource } = matches[0];
      if (resource.scope.kind !== "host" || (nativePublisher !== undefined && pluginId !== nativePublisher)) return null;

      signal.throwIfAborted();
      const result = await sdk.plugins.callRpc({
        pluginId, method: GET_RESOURCE, input: { resourceId: resource.id, refresh: false },
        outputSchema: measurementSchema, signal,
      });
      const { observedAt, usage } = measurementSchema.parse(result);
      return {
        observedAt,
        windows: usage.windows.map(({ kind, usedPercent, resetsAt }) => ({
          kind, usedPercent, resetsAt: resetsAt == null ? null : Date.parse(resetsAt),
        })),
      };
    });
    return coalesce(pendingSnapshots, key, async () =>
      await attempt(FIRST_LOOKUP_TIMEOUT_MS) ?? attempt(RETRY_LOOKUP_TIMEOUT_MS),
    );
  }

  return async (environmentId, providers) => {
    const uniqueProviders = [...new Set(providers)];
    const entries = await Promise.all(uniqueProviders.map(async (providerId) =>
      [providerId, await readSnapshot(environmentId, providerId)] as const,
    ));
    const snapshots = new Map<string, PaceSnapshot>();
    for (const [providerId, snapshot] of entries) {
      if (snapshot === null) return null;
      snapshots.set(providerId, snapshot);
    }
    return snapshots;
  };
}
