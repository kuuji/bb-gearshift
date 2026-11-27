import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUsageReader } from "./provider-usage";

const LIST = "provider-usage.v1.listResources";
const GET = "provider-usage.v1.getResource";
const OBSERVED = Date.UTC(2026, 10, 26, 23, 30);
const RESET = "2026-11-27T09:59:59.000Z";
const PLUGINS = ["provider-claude-code", "provider-codex", "provider-acp"];
const resource = (id: string, providerId: string, hostId: string) => ({
  id, providerId, scope: { kind: "host", hostId, hostName: hostId },
  label: providerId, accountKey: "private-account",
});
const inventories: Record<string, unknown> = {
  "account-pool": { resources: [] },
  "provider-claude-code": { resources: [
    resource("remote", "claude-code", "another-host"),
    resource("local-claude", "claude-code", "execution-host"),
  ] },
  "provider-codex": { resources: [resource("local-codex", "codex", "execution-host")] },
  "provider-acp": { resources: [resource("local-acp", "acp-custom", "execution-host")] },
};
const measurement = {
  accountKey: "private-account",
  observedAt: OBSERVED,
  usage: {
    status: "ok", accountEmail: "account@example.test", planLabel: null,
    windows: [
      { id: "one", kind: "weekly", label: "Weekly limit", usedPercent: 104, resetsAt: RESET, model: "model", cost: null },
      { id: "two", kind: "new-kind", label: "New window", usedPercent: 0, resetsAt: null, model: null, cost: null },
    ],
  },
};

type RpcCall = { pluginId: string; method: string; input: unknown; signal: AbortSignal };

function setup() {
  const discover = vi.fn(async (_input: unknown) => PLUGINS.map((pluginId) => ({ pluginId, method: LIST })));
  const environment = vi.fn(async (_input: unknown) => ({ hostId: "execution-host" }));
  const rpc = vi.fn(async ({ pluginId, method }: RpcCall): Promise<unknown> =>
    method === LIST ? inventories[pluginId] : measurement,
  );
  const { bb } = createFakePluginHost({ sdk: {
    environments: { get: environment },
    plugins: { experimental_discoverRpc: discover, callRpc: rpc },
  } } as never);
  return { read: createUsageReader(bb.sdk), discover, environment, rpc };
}

afterEach(() => vi.useRealTimers());

describe("createUsageReader", () => {
  it("uses native same-host resources alongside an unrelated ACP source and returns only pace fields", async () => {
    const { read, discover, environment, rpc } = setup();
    const snapshots = await read("environment", ["claude-code", "codex"]);
    expect(snapshots).toEqual(new Map(["claude-code", "codex"].map((providerId) => [providerId, {
      observedAt: OBSERVED,
      windows: [
        { kind: "weekly", usedPercent: 104, resetsAt: Date.parse(RESET) },
        { kind: "new-kind", usedPercent: 0, resetsAt: null },
      ],
    }])));
    expect(environment).toHaveBeenCalledWith({ environmentId: "environment", signal: expect.any(AbortSignal) });
    expect(discover).toHaveBeenCalledWith({ method: LIST, signal: expect.any(AbortSignal) });
    const gets = rpc.mock.calls.map(([input]) => input).filter(({ method }) => method === GET);
    expect(gets).toEqual([
      expect.objectContaining({ pluginId: "provider-claude-code", input: { resourceId: "local-claude", refresh: false } }),
      expect.objectContaining({ pluginId: "provider-codex", input: { resourceId: "local-codex", refresh: false } }),
    ]);
  });

  it.each(["wrong host", "duplicate", "reused ID", "shared"] as const)("returns null for a required candidate with %s resources", async (mode) => {
    const { read, rpc } = setup();
    const codex = resource("codex", "codex", "execution-host");
    const resources = {
      "wrong host": [resource("codex", "codex", "remote-host")],
      duplicate: [codex, { ...codex, id: "other" }],
      "reused ID": [codex, resource("codex", "codex", "remote-host")],
      shared: [codex, { ...codex, id: "shared", scope: { kind: "shared" } }],
    }[mode];
    rpc.mockImplementation(async ({ pluginId, method }) => {
      if (method !== LIST) return measurement;
      return pluginId === "provider-codex" ? { resources } : inventories[pluginId];
    });
    expect(await read("environment", ["claude-code", "codex"])).toBeNull();
  });

  it("accepts an unambiguous host-local ACP resource and rejects a native provider from a different publisher", async () => {
    const { read, rpc } = setup();
    expect((await read("environment", ["acp-custom"]))?.has("acp-custom")).toBe(true);
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "provider-acp", method: GET, input: { resourceId: "local-acp", refresh: false },
    }));

    rpc.mockImplementation(async ({ pluginId, method }) => {
      if (method !== LIST) return measurement;
      if (pluginId === "provider-codex") return { resources: [] };
      if (pluginId === "provider-acp") return { resources: [resource("custom-codex", "codex", "execution-host")] };
      return inventories[pluginId];
    });
    expect(await read("environment", ["codex"])).toBeNull();
  });

  it("fails open when the account pool is active, including pools with no OAuth resources", async () => {
    const { read, discover, rpc } = setup();
    discover.mockResolvedValue([{ pluginId: "account-pool", method: LIST }, ...PLUGINS.map((pluginId) => ({ pluginId, method: LIST }))]);
    expect(await read("environment", ["codex"])).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith(expect.objectContaining({ method: GET, pluginId: "provider-codex" }));
    expect((await read("environment", ["acp-custom"]))?.has("acp-custom")).toBe(true);
  });

  it.each(["malformed", "oversized", "unavailable", "RPC error"])("fails open on %s measurements", async (mode) => {
    const { read, rpc } = setup();
    const usage = measurement.usage;
    rpc.mockImplementation(async ({ pluginId, method }) => {
      if (method === LIST) return inventories[pluginId];
      if (mode === "RPC error") throw new Error("source unavailable");
      if (mode === "unavailable") return { ...measurement, usage: { status: "unauthenticated" } };
      const windows = mode === "malformed"
        ? [{ ...usage.windows[0], resetsAt: "tomorrow" }]
        : Array(65).fill(usage.windows[0]);
      return { ...measurement, usage: { ...usage, windows } };
    });
    expect(await read("environment", ["codex"])).toBeNull();
  });

  it("coalesces overlapping provider sets and drops finished snapshots", async () => {
    const { read, rpc, discover } = setup();
    const [both, codex] = await Promise.all([
      read("environment", ["claude-code", "codex"]),
      read("environment", ["codex"]),
    ]);
    expect(codex?.get("codex")).toEqual(both?.get("codex"));
    const codexGets = () => rpc.mock.calls.filter(([{ pluginId, method }]) => pluginId === "provider-codex" && method === GET);
    expect(codexGets()).toHaveLength(1);
    expect(discover).toHaveBeenCalledTimes(1);
    await read("environment", ["codex"]);
    expect(codexGets()).toHaveLength(2);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it("shares the retry and aborts both attempts within two seconds", async () => {
    vi.useFakeTimers();
    const { read, rpc } = setup();
    const fetchSignals: AbortSignal[] = [];
    rpc.mockImplementation(async ({ pluginId, method, signal }) => {
      if (method === LIST) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return inventories[pluginId];
      }
      fetchSignals.push(signal);
      return new Promise(() => {});
    });

    const pending = read("environment", ["codex"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchSignals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(fetchSignals[0]?.aborted).toBe(true);
    const overlapping = read("environment", ["codex"]);
    await vi.advanceTimersByTimeAsync(1249);
    expect(fetchSignals[1]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
    expect(await overlapping).toBeNull();
    expect(fetchSignals).toHaveLength(2);
    expect(fetchSignals[1]?.aborted).toBe(true);

    rpc.mockImplementation(async ({ pluginId, method }) => method === LIST ? inventories[pluginId] : measurement);
    expect((await read("environment", ["codex"]))?.has("codex")).toBe(true);
  });

  it("retries inventory discovery after a timed-out inventory request", async () => {
    vi.useFakeTimers();
    const { read, environment } = setup();
    environment.mockImplementationOnce(async () => new Promise(() => {}));
    const pending = read("environment", ["codex"]);
    await vi.advanceTimersByTimeAsync(750);
    expect((await pending)?.has("codex")).toBe(true);
    expect(environment).toHaveBeenCalledTimes(2);
  });

  it("recovers from an unavailable measurement on the first attempt", async () => {
    const { read, rpc } = setup();
    let fetches = 0;
    rpc.mockImplementation(async ({ pluginId, method }) => {
      if (method === LIST) return inventories[pluginId];
      fetches++;
      return fetches === 1 ? { ...measurement, usage: { status: "unavailable" } } : measurement;
    });
    expect((await read("environment", ["codex"]))?.has("codex")).toBe(true);
    expect(fetches).toBe(2);
  });
});
