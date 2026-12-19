import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { createPlugin } from "../index.js";

describe("BOFF-25807: plugin version", () => {
  it("reports the exact package.json version instead of a hardcoded string", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
    ) as { version: string };
    const plugin = createPlugin({
      name: "default",
      dataDir: "/tmp",
    });
    expect(plugin.version).toBe(pkg.version);
  });
});
