import { afterEach, describe, expect, it } from "bun:test";
import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";

import { createPlugin } from "../index.js";

describe("BOFF-25803: tunnel doctor check remediation hint", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("recommends `vibe kill --all` (not nonexistent `vibe tunnel kill --orphans`) when tunnel state is unhealthy", async () => {
    const doctorChecks: Array<{
      source: string;
      run: () => Promise<Array<{ name: string; ok: boolean; hint?: string }>>;
    }> = [];

    const plugin = createPlugin({} as ProfileContext);
    const hostServices: HostServices = {
      cliContributors: {
        addStatusSection: () => undefined,
        addDoctorCheck: (check) => {
          doctorChecks.push(
            check as unknown as {
              source: string;
              run: () => Promise<
                Array<{ name: string; ok: boolean; hint?: string }>
              >;
            },
          );
        },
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
    expect(doctorChecks).toHaveLength(1);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "error" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const results = await doctorChecks[0]!.run();
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.hint).toContain("vibe kill --all");
    expect(results[0]?.hint).not.toContain("vibe tunnel kill --orphans");
  });
});
