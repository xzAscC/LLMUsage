import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agyBinary,
  fetchAntigravity,
  runAgyUsage,
  windowsFromAgyUsage,
  type AgyGroup,
  type AgyUsageOutput,
} from "./antigravity.ts";

const tempDirs: string[] = [];

afterEach(() => {
  process.env.AGY_BIN = "";
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const in5h = new Date(Date.now() + 5 * 3600_000).toISOString();
const in7d = new Date(Date.now() + 7 * 86400_000).toISOString();

const GROUPS: AgyGroup[] = [
  {
    name: "Gemini Models",
    buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", reset_time: in7d, remaining_fraction: 0.75 },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", reset_time: in5h, remaining_fraction: 0.4 },
    ],
  },
  {
    name: "Claude and GPT models",
    buckets: [
      { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
      // remaining_fraction omitted: proto3 zero → used up
      { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", reset_time: in5h },
    ],
  },
];

function agyJson(groups: AgyGroup[] = GROUPS): string {
  const payload: AgyUsageOutput = {
    status: "SUCCESS",
    command: { name: "usage", data: { groups } },
  };
  return JSON.stringify(payload);
}

describe("windowsFromAgyUsage", () => {
  test("defaults to Gemini 5h and Weekly only, with 5h before Weekly", () => {
    const ws = windowsFromAgyUsage(GROUPS);
    expect(ws.map((w) => [w.id, w.label, w.usedPercent, w.windowSeconds])).toEqual([
      ["gemini-5h", "Gemini 5h", 60, 18000],
      ["gemini-weekly", "Gemini Weekly", 25, 604800],
    ]);
  });

  test("pools=all includes Claude and GPT, and missing remaining_fraction = used up", () => {
    const ws = windowsFromAgyUsage(GROUPS, "all");
    expect(ws.map((w) => [w.id, w.label, w.usedPercent, w.windowSeconds])).toEqual([
      ["gemini-5h", "Gemini 5h", 60, 18000],
      ["gemini-weekly", "Gemini Weekly", 25, 604800],
      ["3p-5h", "Claude and GPT 5h", 100, 18000],
      ["3p-weekly", "Claude and GPT Weekly", 0, 604800],
    ]);
  });

  test("supports proto Duration window strings like 18000s and 604800s", () => {
    const ws = windowsFromAgyUsage([
      {
        name: "Gemini Models",
        buckets: [
          { id: "g-w", name: "Weekly", window: "604800s", remaining_fraction: 0.8 },
          { id: "g-5", name: "5h", window: "18000s", remaining_fraction: 0.5 },
        ],
      },
    ]);
    expect(ws.map((w) => [w.label, w.windowSeconds, w.usedPercent])).toEqual([
      ["Gemini 5h", 18000, 50],
      ["Gemini Weekly", 604800, 20],
    ]);
  });
});

describe("agyBinary", () => {
  test("respects AGY_BIN override and empty string disables it", () => {
    process.env.AGY_BIN = "";
    expect(agyBinary()).toBeNull();
    process.env.AGY_BIN = "/custom/bin/agy";
    expect(agyBinary()).toBe("/custom/bin/agy");
  });
});

describe("fetchAntigravity", () => {
  test("no agy binary: no card, as for Kimi and MiniMax", async () => {
    expect(await fetchAntigravity({ bin: null })).toBeNull();
  });

  test("defaults to Gemini 5h and Weekly via agy CLI", async () => {
    const r = await fetchAntigravity({
      bin: "/fake/agy",
      pools: "gemini",
      run: async () => ({ stdout: agyJson(), stderr: "", exitCode: 0 }),
    });
    expect(r).not.toBeNull();
    expect(r!.ok).toBe(true);
    expect(r!.source).toBe("agy");
    expect(r!.usedPercent).toBe(60);
    expect(r!.windows.map((w) => [w.id, w.label, w.usedPercent])).toEqual([
      ["gemini-5h", "Gemini 5h", 60],
      ["gemini-weekly", "Gemini Weekly", 25],
    ]);
  });

  test("pools=all includes Claude and GPT buckets", async () => {
    const r = await fetchAntigravity({
      bin: "/fake/agy",
      pools: "all",
      run: async () => ({ stdout: agyJson(), stderr: "", exitCode: 0 }),
    });
    expect(r!.ok).toBe(true);
    expect(r!.usedPercent).toBe(100);
    expect(r!.windows.map((w) => w.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
  });

  test("reports clearly when only non-Gemini buckets are returned under pools=gemini", async () => {
    const r = await fetchAntigravity({
      bin: "/fake/agy",
      pools: "gemini",
      run: async () => ({ stdout: agyJson([GROUPS[1]!]), stderr: "", exitCode: 0 }),
    });
    expect(r!.ok).toBe(false);
    expect(r!.error).toBe("No Gemini quota buckets returned");
  });

  test("maps unauthenticated CLI errors to a clear sign-in message", async () => {
    const r = await fetchAntigravity({
      bin: "/fake/agy",
      run: async () => ({
        stdout: JSON.stringify({ status: "ERROR", error: "not authenticated" }),
        stderr: "",
        exitCode: 1,
      }),
    });
    expect(r!.ok).toBe(false);
    expect(r!.error).toBe("Not signed in — run agy login");
  });

  test("maps SUBSCRIPTION_REQUIRED to a clear paid-plan message", async () => {
    const r = await fetchAntigravity({
      bin: "/fake/agy",
      run: async () => ({
        stdout: "",
        stderr: "PERMISSION_DENIED: SUBSCRIPTION_REQUIRED",
        exitCode: 1,
      }),
    });
    expect(r!.ok).toBe(false);
    expect(r!.error).toBe("Quota summary needs a paid Google AI plan");
  });

  test("handles non-JSON stdout gracefully", async () => {
    const r = await fetchAntigravity({
      bin: "/fake/agy",
      run: async () => ({ stdout: "not json", stderr: "", exitCode: 0 }),
    });
    expect(r!.ok).toBe(false);
    expect(r!.error).toBe("agy usage returned invalid JSON");
  });

  test("runAgyUsage executes a CLI binary and enforces timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-usage-agy-bin-"));
    tempDirs.push(dir);

    const okBin = join(dir, "fake-agy");
    writeFileSync(okBin, `#!/bin/sh\nprintf '%s' '${agyJson()}'\n`);
    chmodSync(okBin, 0o755);

    const okRes = await runAgyUsage(okBin, 5000);
    expect(okRes.exitCode).toBe(0);
    const card = await fetchAntigravity({ bin: okBin, pools: "gemini" });
    expect(card!.ok).toBe(true);
    expect(card!.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly"]);

    const slowBin = join(dir, "slow-agy");
    writeFileSync(slowBin, "#!/bin/sh\nexec sleep 5\n");
    chmodSync(slowBin, 0o755);

    await expect(runAgyUsage(slowBin, 100)).rejects.toThrow(/timed out/);
  });
});
