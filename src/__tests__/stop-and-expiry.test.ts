import { afterEach, describe, expect, it } from "bun:test";
import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";

import { createPlugin } from "../index.js";
import { TunnelManager } from "../manager.js";
import { createTunnelManagerRoutes } from "../routes.js";
import type {
  IssueSessionRequest,
  TunnelInfo,
  TunnelProvider,
  TunnelSessionInfo,
  TunnelStatus,
} from "../types.js";

function makeFakeProvider(
  name: string,
  opts: {
    tunnels?: Map<string, TunnelInfo>;
    stopResultStatus?: TunnelStatus | null;
    stopResultPid?: number;
    onIssueSession?: (req: IssueSessionRequest) => void;
    onStop?: (tunnelId: string) => void;
    throwOnGetStatusAfterStop?: boolean;
  } = {},
): TunnelProvider {
  const tunnels = opts.tunnels ?? new Map<string, TunnelInfo>();
  let stopCalled = false;

  return {
    name,
    getCapabilities: () => ({
      provider: name,
      supportsHttp: true,
      supportsHttps: true,
      supportsTcp: false,
      supportsUdp: false,
      supportsCustomDomains: false,
      supportsManagedSubdomains: true,
      supportsSessionTokens: false,
      supportsLiveLogs: false,
      supportsUsageMetrics: false,
      supportsRotateCredentials: false,
      platforms: ["linux"],
    }),
    healthCheck: async () => ({ ok: true }),
    issueSession: async (req): Promise<TunnelSessionInfo> => {
      opts.onIssueSession?.(req);
      return {
        sessionId: "sess-1",
        tunnelId: "tun-1",
        provider: name,
        expiresAt: req.expiresAt,
        credentials: {},
      };
    },
    start: async (id) => {
      const existing = tunnels.get(id);
      if (!existing) throw new Error(`Missing ${id}`);
      return existing;
    },
    stop: async (id) => {
      stopCalled = true;
      opts.onStop?.(id);
      if (opts.stopResultStatus === null) {
        tunnels.delete(id);
        return;
      }
      if (opts.stopResultStatus !== undefined) {
        const existing = tunnels.get(id);
        if (existing) {
          tunnels.set(id, {
            ...existing,
            status: opts.stopResultStatus,
            pid: opts.stopResultPid,
          });
        }
        return;
      }
      const existing = tunnels.get(id);
      if (existing) {
        tunnels.set(id, { ...existing, status: "stopped", pid: undefined });
      }
    },
    delete: async (id) => {
      tunnels.delete(id);
    },
    rotate: async (id) => ({
      sessionId: "sess-rot",
      tunnelId: id,
      provider: name,
      credentials: {},
    }),
    getStatus: async (id) => {
      if (stopCalled && opts.throwOnGetStatusAfterStop) {
        throw new Error("status check exploded");
      }
      return tunnels.get(id) ?? null;
    },
    list: async () => [...tunnels.values()],
    attachCustomDomain: async () => undefined,
    detachCustomDomain: async () => undefined,
    listSessions: async () => [],
  };
}

function makeManager(
  providers: Array<{
    name: string;
    isDefault: boolean;
    provider: TunnelProvider;
  }>,
) {
  const manager = new TunnelManager();
  const byName = new Map(providers.map((p) => [p.name, p.provider]));
  const hostServices = {
    logger: undefined,
    serviceRegistry: {
      getProviderByName: (type: string, name: string) =>
        type === "tunnel" ? byName.get(name) : undefined,
      listProvidersForType: (type: string) =>
        type === "tunnel"
          ? providers.map((p) => ({
              pluginName: p.name,
              isDefault: p.isDefault,
            }))
          : [],
    },
  } as unknown as HostServices;
  manager.init(hostServices);
  return manager;
}

function tunnelRecord(id: string, providerName: string): TunnelInfo {
  return {
    id,
    providerName,
    status: "active",
    protocol: "http",
    localPort: 3000,
    localHost: "127.0.0.1",
    url: `https://${id}.example.com`,
    pid: 4242,
    createdAt: new Date().toISOString(),
  };
}

describe("BOFF-25831: tunnel manager stop confirmation & expiresAt forwarding", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("forwards expiresAt on POST /issue-session", async () => {
    let seenReq: IssueSessionRequest | undefined;
    const provider = makeFakeProvider("tunnel-cloudflare", {
      onIssueSession: (req) => {
        seenReq = req;
      },
    });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider },
    ]);
    const app = createTunnelManagerRoutes(manager);
    const expiresAt = "2027-01-01T00:00:00.000Z";

    const res = await app.handle(
      new Request("http://localhost/issue-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "http",
          localPort: 8080,
          expiresAt,
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(seenReq?.expiresAt).toBe(expiresAt);
    const body = (await res.json()) as { expiresAt?: string };
    expect(body.expiresAt).toBe(expiresAt);
  });

  it("returns confirmed=true on POST /:id/stop when provider confirms stopped", async () => {
    const tunnels = new Map<string, TunnelInfo>([
      ["tun-ok", tunnelRecord("tun-ok", "tunnel-cloudflare")],
    ]);
    const provider = makeFakeProvider("tunnel-cloudflare", { tunnels });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider },
    ]);
    const app = createTunnelManagerRoutes(manager);

    const res = await app.handle(
      new Request("http://localhost/tun-ok/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "tunnel-cloudflare" }),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      confirmed: boolean;
      status: string;
    };
    expect(body.success).toBe(true);
    expect(body.confirmed).toBe(true);
    expect(body.status).toBe("stopped");
  });

  it("returns HTTP 500 and confirmed=false when provider leaves tunnel stopping or active", async () => {
    const tunnels = new Map<string, TunnelInfo>([
      ["tun-stuck", tunnelRecord("tun-stuck", "tunnel-cloudflare")],
    ]);
    const provider = makeFakeProvider("tunnel-cloudflare", {
      tunnels,
      stopResultStatus: "stopping",
      stopResultPid: 4242,
    });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider },
    ]);
    const app = createTunnelManagerRoutes(manager);

    const res = await app.handle(
      new Request("http://localhost/tun-stuck/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "tunnel-cloudflare" }),
      }),
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      success: boolean;
      confirmed: boolean;
      status: string;
      error: string;
    };
    expect(body.success).toBe(false);
    expect(body.confirmed).toBe(false);
    expect(body.status).toBe("stopping");
    expect(body.error).toContain("did not confirm stop");
  });

  it("treats missing tunnel after stop as confirmed=true stopped", async () => {
    const provider = makeFakeProvider("tunnel-cloudflare", {
      tunnels: new Map(),
      stopResultStatus: null,
    });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider },
    ]);

    const result = await manager.stopTunnel("tun-gone", {
      provider: "tunnel-cloudflare",
    });
    expect(result).toEqual({
      confirmed: true,
      status: "stopped",
      provider: "tunnel-cloudflare",
    });
  });

  it("returns confirmed=false when post-stop getStatus throws", async () => {
    const tunnels = new Map<string, TunnelInfo>([
      ["tun-err", tunnelRecord("tun-err", "tunnel-cloudflare")],
    ]);
    const provider = makeFakeProvider("tunnel-cloudflare", {
      tunnels,
      throwOnGetStatusAfterStop: true,
    });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider },
    ]);

    const result = await manager.stopTunnel("tun-err");
    expect(result.confirmed).toBe(false);
    expect(result.status).toBe("stopping");
    expect(result.error).toContain("status check exploded");
  });

  it("returns confirmed=false when provider marks stopped but still retains a pid", async () => {
    const tunnels = new Map<string, TunnelInfo>([
      ["tun-pid", tunnelRecord("tun-pid", "tunnel-cloudflare")],
    ]);
    const provider = makeFakeProvider("tunnel-cloudflare", {
      tunnels,
      stopResultStatus: "stopped",
      stopResultPid: 9999,
    });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider },
    ]);

    const result = await manager.stopTunnel("tun-pid");
    expect(result.confirmed).toBe(false);
    expect(result.status).toBe("stopped");
  });

  it("fans out stopTunnel when provider is omitted and default provider does not own tunnel", async () => {
    const stopped: string[] = [];
    const cf = makeFakeProvider("tunnel-cloudflare", {
      tunnels: new Map(),
      onStop: (id) => stopped.push(`cf:${id}`),
    });
    const vt = makeFakeProvider("tunnel-vibetunnels", {
      tunnels: new Map([
        ["tun-vt", tunnelRecord("tun-vt", "tunnel-vibetunnels")],
      ]),
      onStop: (id) => stopped.push(`vt:${id}`),
    });
    const manager = makeManager([
      { name: "tunnel-cloudflare", isDefault: true, provider: cf },
      { name: "tunnel-vibetunnels", isDefault: false, provider: vt },
    ]);

    const result = await manager.stopTunnel("tun-vt");
    expect(result.confirmed).toBe(true);
    expect(result.provider).toBe("tunnel-vibetunnels");
    expect(stopped).toEqual(["vt:tun-vt"]);
  });

  it("renders stopping... instead of active URL when tunnel status is stopping", async () => {
    const statusSections: Array<{
      render: (ctx: { agentUrl: string }) => Promise<string | null>;
    }> = [];
    const plugin = createPlugin({} as ProfileContext);
    const hostServices: HostServices = {
      cliContributors: {
        addStatusSection: (section) => {
          statusSections.push(
            section as unknown as {
              render: (ctx: { agentUrl: string }) => Promise<string | null>;
            },
          );
        },
        addDoctorCheck: () => undefined,
      },
    };
    const fakeProgram = {
      command: () => fakeProgram,
      description: () => fakeProgram,
      option: () => fakeProgram,
      argument: () => fakeProgram,
      alias: () => fakeProgram,
      action: () => fakeProgram,
    };
    plugin.onCliSetup?.(fakeProgram, hostServices);
    expect(statusSections).toHaveLength(1);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: "stopping",
          url: "https://still-listed.trycloudflare.com",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const output = await statusSections[0]!.render({
      agentUrl: "http://127.0.0.1:3005",
    });
    expect(output).toContain("stopping...");
    expect(output).not.toContain("still-listed.trycloudflare.com");
  });
});
