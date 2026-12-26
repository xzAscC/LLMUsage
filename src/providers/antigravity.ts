import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig, type AntigravityPools } from "../config.ts";
import { shortMessage } from "../credentials.ts";
import { finalizeProvider } from "../severity.ts";
import type { ProviderStatus, UsageWindow } from "../types.ts";
import { clampPercent, secondsUntil } from "../util.ts";

/**
 * Google Antigravity quota via the official `agy` CLI (`agy usage --json`).
 * Defaults to the Gemini pool (5h + Weekly); set `antigravity.pools: "all"` in
 * config.json to also include the Claude and GPT pool.
 */
const AGY_TIMEOUT_MS = 15_000;

export interface AgyBucket {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  remaining_amount?: number;
  disabled?: boolean;
  reset_time?: string;
}

export interface AgyGroup {
  name?: string;
  description?: string;
  buckets?: AgyBucket[];
}

export interface AgyUsageOutput {
  status?: string;
  error?: string;
  response?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: AgyGroup[];
    };
  };
}

export interface AgyRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type AgyRunner = (bin: string) => Promise<AgyRunResult>;

/** Locate the `agy` CLI binary, or null when not installed. */
export function agyBinary(): string | null {
  if (process.env.AGY_BIN !== undefined) {
    return process.env.AGY_BIN.trim() || null;
  }
  const onPath = Bun.which("agy");
  if (onPath) return onPath;
  const fallback = join(homedir(), ".local", "bin", "agy");
  try {
    accessSync(fallback, constants.X_OK);
    return fallback;
  } catch {
    return null;
  }
}

export async function runAgyUsage(
  bin: string,
  timeoutMs = AGY_TIMEOUT_MS,
): Promise<AgyRunResult> {
  const proc = Bun.spawn([bin, "usage", "--json"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // passive quota polling must not trigger agy's background binary self-updater
    // ("true" works on both agy < 1.6.2 and >= 1.6.2)
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
      reject(new Error(`agy usage timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([done, timeout]);
  } catch (err) {
    // avoid unhandled rejection if streams close with an error after kill
    done.catch(() => {});
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** "18000s" (proto Duration), "5h", "weekly", … → seconds, for the pace tick. */
function windowSeconds(b: AgyBucket): number | undefined {
  const dur = /^(\d+(?:\.\d+)?)s$/.exec((b.window || "").trim());
  if (dur) return Number(dur[1]);
  const text = `${b.window || ""} ${b.name || ""} ${b.id || ""}`.toLowerCase();
  const hours = /(\d+)\s*-?\s*h(?:ou)?r?s?\b/.exec(text);
  if (hours) return Number(hours[1]) * 3600;
  if (/week/.test(text)) return 7 * 86400;
  if (/\bday|daily/.test(text)) return 86400;
  return undefined;
}

/** "Gemini Models" + "Five Hour Limit Remaining" (18000s) → "Gemini 5h" */
function bucketLabel(pool: string, b: AgyBucket, secs?: number): string {
  const name = pool.replace(/\s+models?$/i, "");
  const span =
    secs === 7 * 86400
      ? "Weekly"
      : secs && secs < 86400 && secs % 3600 === 0
        ? `${secs / 3600}h`
        : (b.name || b.id)!.replace(/\s*limit remaining$/i, "");
  return `${name} ${span}`;
}

function isGeminiGroup(group: AgyGroup): boolean {
  if (/\bgemini\b/i.test(group.name || "")) return true;
  return (group.buckets || []).some((b) =>
    /\bgemini\b/i.test(`${b.id || ""} ${b.name || ""}`),
  );
}

export function windowsFromAgyUsage(
  groups: AgyGroup[] | undefined,
  pools: AntigravityPools = "gemini",
): UsageWindow[] {
  const selected =
    pools === "all" ? groups || [] : (groups || []).filter(isGeminiGroup);
  const windows: UsageWindow[] = [];
  for (const group of selected) {
    const pool = (group.name || "Quota").trim();
    const rows: UsageWindow[] = [];
    for (const b of group.buckets || []) {
      if (!b.id && !b.name) continue;
      if (b.disabled) continue;
      // agy emits remaining_fraction: 0 when exhausted and omits it when quota
      // info is unavailable or amount-based: skip rather than fabricating 100% used
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
        continue;
      }
      const remaining = clampPercent(b.remaining_fraction * 100);
      const secs = windowSeconds(b);
      rows.push({
        id: slug(b.id || `${pool} ${b.name}`),
        label: bucketLabel(pool, b, secs),
        usedPercent: clampPercent(100 - remaining),
        remainingPercent: remaining,
        resetsAt: b.reset_time || undefined,
        resetAfterSeconds: secondsUntil(b.reset_time),
        windowSeconds: secs,
      });
    }
    // 5h before weekly, like the other cards
    rows.sort((a, b) => (a.windowSeconds ?? Infinity) - (b.windowSeconds ?? Infinity));
    windows.push(...rows);
  }
  return windows;
}

function shortError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/SUBSCRIPTION_REQUIRED/i.test(msg)) {
    return "Quota summary needs a paid Google AI plan";
  }
  if (/billing plan selection/i.test(msg)) {
    return "Billing plan selection required — run agy login";
  }
  if (/please sign in|not authenticated|unauthenticated|not logged in|login required|authentication failed/i.test(msg)) {
    return "Not signed in — run agy login";
  }
  return shortMessage(err);
}

/** null = `agy` CLI is not installed: the card is not shown, as for Kimi and MiniMax. */
export async function fetchAntigravity(opts?: {
  pools?: AntigravityPools;
  bin?: string | null;
  run?: AgyRunner;
}): Promise<ProviderStatus | null> {
  const bin = opts?.bin !== undefined ? opts.bin : agyBinary();
  if (!bin) return null;
  const pools = opts?.pools ?? loadConfig().antigravity.pools;
  const run = opts?.run ?? runAgyUsage;
  const base = {
    id: "antigravity" as const,
    name: "Antigravity",
    fetchedAt: new Date().toISOString(),
  };
  try {
    const { stdout, stderr, exitCode } = await run(bin);
    let parsed: AgyUsageOutput | null = null;
    try {
      parsed = JSON.parse(stdout.trim()) as AgyUsageOutput;
    } catch {
      // non-JSON error output handled below
    }
    if (exitCode !== 0 || (parsed?.status && parsed.status !== "SUCCESS")) {
      const detail =
        parsed?.error ||
        parsed?.response ||
        stderr.trim() ||
        stdout.trim() ||
        `agy usage exited with ${exitCode}`;
      throw new Error(detail);
    }
    if (!parsed) {
      throw new Error("agy usage returned invalid JSON");
    }
    const groups = parsed.command?.data?.groups;
    const windows = windowsFromAgyUsage(groups, pools);
    const emptyError =
      pools === "gemini" && groups?.length
        ? "No Gemini quota buckets returned"
        : "No Antigravity quota buckets returned";
    return finalizeProvider({
      ...base,
      source: "agy",
      ok: windows.length > 0,
      error: windows.length ? undefined : emptyError,
      windows,
    });
  } catch (err) {
    return finalizeProvider({ ...base, ok: false, error: shortError(err), windows: [] });
  }
}
