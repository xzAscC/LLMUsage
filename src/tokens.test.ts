import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayKey } from "./history.ts";
import { cacheDir } from "./paths.ts";
import { cachedTokenSeries, formatTokens, modelLabel, scanTokens, tokenSeries, type ModelDays } from "./tokens.ts";

const roots = [
  process.env.CLAUDE_PROJECTS_DIR!,
  join(process.env.CODEX_HOME!, "sessions"),
  join(process.env.PI_CODING_AGENT_DIR!, "sessions"),
  process.env.AGY_CONVERSATIONS_DIR!,
  cacheDir(),
];
afterEach(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function jsonl(path: string, rows: object[]) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

// Minimal protobuf wire encoder for building realistic agy SQLite fixtures
function pbVarint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}

function pbFieldVarint(field: number, val: number): number[] {
  return [...pbVarint(field * 8), ...pbVarint(val)];
}

function pbFieldBytes(field: number, payload: number[] | Uint8Array): number[] {
  const arr = Array.from(payload);
  return [...pbVarint(field * 8 + 2), ...pbVarint(arr.length), ...arr];
}

function pbFieldStr(field: number, s: string): number[] {
  return pbFieldBytes(field, new TextEncoder().encode(s));
}

function pbTimestampWrapper(wrapperField: number, unixSec: number): Uint8Array {
  return new Uint8Array(pbFieldBytes(wrapperField, pbFieldVarint(1, unixSec)));
}

function agyGenBlob(opts: {
  model?: string;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  thinking?: number;
  responseOut?: number;
  lastStepIndex?: number;
  requestId?: string;
}): Uint8Array {
  const usage: number[] = [
    ...pbFieldVarint(1, 1532), // model enum (must be ignored)
    ...pbFieldVarint(6, 24), // api_provider enum (must be ignored)
  ];
  if (opts.input) usage.push(...pbFieldVarint(2, opts.input));
  if (opts.output) usage.push(...pbFieldVarint(3, opts.output));
  if (opts.cacheWrite) usage.push(...pbFieldVarint(4, opts.cacheWrite));
  if (opts.cacheRead) usage.push(...pbFieldVarint(5, opts.cacheRead));
  if (opts.thinking) usage.push(...pbFieldVarint(9, opts.thinking));
  if (opts.responseOut) usage.push(...pbFieldVarint(10, opts.responseOut));

  const inner: number[] = [...pbFieldBytes(4, usage)];
  if (opts.model) inner.push(...pbFieldStr(19, opts.model));
  if (opts.lastStepIndex !== undefined) {
    inner.push(...pbFieldBytes(20, [...pbFieldStr(1, "last_step_index"), ...pbFieldStr(2, String(opts.lastStepIndex))]));
  }
  if (opts.requestId) {
    inner.push(...pbFieldBytes(20, [...pbFieldStr(1, "request_id"), ...pbFieldStr(2, opts.requestId)]));
  }
  return new Uint8Array(pbFieldBytes(1, inner));
}

function createAgyDb(
  name: string,
  opts: {
    wal?: boolean;
    keepOpen?: boolean;
    trajectorySec?: number;
    steps?: { idx: number; sec: number }[];
    gens?: { idx: number; blob: Uint8Array }[];
  },
): { path: string; db?: Database } {
  const dir = process.env.AGY_CONVERSATIONS_DIR!;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  const db = new Database(path);
  if (opts.wal) db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
  db.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  db.run("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  if (opts.trajectorySec !== undefined) {
    db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      pbTimestampWrapper(2, opts.trajectorySec),
    );
  }
  for (const s of opts.steps ?? []) {
    db.query("INSERT INTO steps (idx, metadata) VALUES (?, ?)").run(s.idx, pbTimestampWrapper(1, s.sec));
  }
  for (const g of opts.gens ?? []) {
    db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(g.idx, g.blob);
  }
  if (opts.keepOpen) return { path, db };
  db.close();
  return { path };
}

const ts = new Date(Date.now() - 3600_000).toISOString();
const cc = (id: string, model: string, n: number) => ({
  type: "assistant",
  timestamp: ts,
  requestId: `req-${id}`,
  message: { id, model, usage: { input_tokens: n, output_tokens: 0, cache_read_input_tokens: 0 } },
});

describe("modelLabel", () => {
  test("Claude ids read as their product names; others stay", () => {
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelLabel("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(modelLabel("claude-opus-5")).toBe("Opus 5");
    expect(modelLabel("gpt-6-astra")).toBe("gpt-6-astra");
    expect(modelLabel("<synthetic>")).toBe("unknown");
    expect(modelLabel(undefined)).toBe("unknown");
  });
});

describe("tokens per model", () => {
  test("Claude Code, Codex (model from turn_context), pi and agy — clean labels, merged in CLI summary", () => {
    const now = Date.now();
    const recentSec = Math.floor((now - 3600_000) / 1000);
    jsonl(join(roots[0]!, "proj", "a.jsonl"), [cc("m1", "claude-opus-5-5", 100), cc("m1", "claude-opus-5-5", 100), cc("m2", "claude-fable-5-2", 30)]);
    jsonl(join(roots[1]!, "2026", "11", "22", "rollout-x.jsonl"), [
      { timestamp: ts, type: "turn_context", payload: { model: "gpt-6-astra" } },
      { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 50 } } } },
      { timestamp: ts, type: "turn_context", payload: { model: "gpt-6.2-sol" } },
      { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 20 } } } },
    ]);
    jsonl(join(roots[2]!, "s", "b.jsonl"), [
      { type: "message", timestamp: ts, message: { role: "assistant", provider: "antigravity", model: "claude-opus-4-6", usage: { totalTokens: 7 } } },
      { type: "message", timestamp: ts, message: { role: "assistant", provider: "antigravity-acp", model: "gemini-4-neon", usage: { totalTokens: 15 } } },
      { type: "message", timestamp: ts, message: { role: "assistant", provider: "zai", model: "glm-5.3", usage: { totalTokens: 60 } } },
    ]);
    jsonl(join(roots[0]!, "proj", "b.jsonl"), [cc("m3", "claude-opus-4-6", 5)]);
    createAgyDb("conv-1.db", {
      steps: [{ idx: 3, sec: recentSec }],
      gens: [
        {
          idx: 0,
          blob: agyGenBlob({
            model: "gemini-4-neon",
            input: 40,
            output: 10,
            thinking: 6, // already inside output (field 3); must not double-count
            responseOut: 4,
            cacheWrite: 5,
            cacheRead: 25,
            lastStepIndex: 3,
            requestId: "req-agy-1",
          }),
        },
      ],
    });

    const models: ModelDays = {};
    const data = scanTokens(2, now, models);
    const series = tokenSeries(data, 2, now, models);
    const totals = series.models.map((m) => [m.label, m.source, m.days.reduce((a, b) => a + b, 0)]);
    expect(totals).toEqual([
      ["Opus 5.5", "Claude Code", 100], // duplicate message id counted once
      ["gemini-4-neon", "agy", 80], // 40 + 10 + 5 + 25; enum/thinking fields excluded
      ["glm-5.3", "pi", 60],
      ["gpt-6-astra", "Codex", 50],
      ["Fable 5.2", "Claude Code", 30],
      ["gpt-6.2-sol", "Codex", 20],
      ["gemini-4-neon", "pi", 15], // clean label (no "(pi)" suffix) so UI merges in All view
      ["Opus 4.6", "pi", 7],
      ["Opus 4.6", "Claude Code", 5],
    ]);
    // per-agent totals stay separate
    expect(series.sources["Claude Code"].reduce((a, b) => a + b, 0)).toBe(135);
    expect(series.sources.pi.reduce((a, b) => a + b, 0)).toBe(82);
    expect(series.sources.agy.reduce((a, b) => a + b, 0)).toBe(80);

    // CLI output merges same-name models across sources and lists contributing agents
    const text = formatTokens(data, 2, now, models);
    expect(text).toContain("gemini-4-neon");
    expect(text).toMatch(/gemini-4-neon\s+95\s+agy, pi/);
    expect(text).toMatch(/Opus 4\.6\s+12\s+pi, Claude Code/);
    expect(text).not.toContain("(pi)");
    expect(text).not.toContain("(agy)");
  });
});

describe("agy conversation logs", () => {
  test("splits turns across days by step timestamp and deduplicates request_id across DBs", () => {
    const now = Date.now();
    const todaySec = Math.floor((now - 1800_000) / 1000);
    const yesterdaySec = Math.floor((now - 86400_000 - 1800_000) / 1000);
    createAgyDb("multi-day.db", {
      steps: [
        { idx: 1, sec: yesterdaySec },
        { idx: 2, sec: todaySec },
      ],
      gens: [
        { idx: 0, blob: agyGenBlob({ model: "gemini-4-neon", input: 100, cacheRead: 900, lastStepIndex: 1, requestId: "r-y" }) },
        { idx: 1, blob: agyGenBlob({ model: "gemini-4-carbon", input: 200, output: 50, lastStepIndex: 2, requestId: "r-t" }) },
      ],
    });
    // Second DB repeats r-t and adds one unique row using trajectory_metadata_blob fallback
    createAgyDb("dup-and-fallback.db", {
      trajectorySec: todaySec,
      gens: [
        { idx: 0, blob: agyGenBlob({ model: "gemini-4-carbon", input: 200, output: 50, requestId: "r-t" }) },
        { idx: 1, blob: agyGenBlob({ model: "gemini-4-neon", input: 500, output: 100, requestId: "r-fb" }) },
      ],
    });

    const models: ModelDays = {};
    const data = scanTokens(3, now, models);
    expect(data[dayKey(new Date(yesterdaySec * 1000))]?.agy).toBe(1000);
    expect(data[dayKey(new Date(todaySec * 1000))]?.agy).toBe(850);
  });

  test("prefers exact step timestamp over fallback timestamp across DBs regardless of filename order", () => {
    const now = Date.now();
    const todaySec = Math.floor((now - 1800_000) / 1000);
    const oldSec = Math.floor((now - 10 * 86400_000) / 1000); // outside 3-day window

    // Sorts first ("a-"), lacks steps row, falls back to out-of-window trajectory timestamp.
    createAgyDb("a-fallback.db", {
      trajectorySec: oldSec,
      gens: [{ idx: 0, blob: agyGenBlob({ model: "gemini-4-neon", input: 300, output: 100, requestId: "shared-req" }) }],
    });
    // Sorts second ("z-"), has authoritative step timestamp for today.
    createAgyDb("z-exact.db", {
      trajectorySec: oldSec,
      steps: [{ idx: 7, sec: todaySec }],
      gens: [
        {
          idx: 0,
          blob: agyGenBlob({
            model: "gemini-4-neon",
            input: 300,
            output: 100,
            lastStepIndex: 7,
            requestId: "shared-req",
          }),
        },
      ],
    });

    const data = scanTokens(3, now);
    expect(data[dayKey(new Date(todaySec * 1000))]?.agy).toBe(400);
  });

  test("merges split protobuf field 1 chunks without resetting token counters", () => {
    const now = Date.now();
    const todaySec = Math.floor((now - 1800_000) / 1000);
    const chunk1 = pbFieldBytes(1, pbFieldBytes(4, [...pbFieldVarint(2, 120), ...pbFieldVarint(5, 880)]));
    const chunk2 = pbFieldBytes(1, [
      ...pbFieldStr(19, "gemini-4-neon"),
      ...pbFieldBytes(20, [...pbFieldStr(1, "last_step_index"), ...pbFieldStr(2, "4")]),
      ...pbFieldBytes(20, [...pbFieldStr(1, "request_id"), ...pbFieldStr(2, "split-req")]),
    ]);
    createAgyDb("split-pb.db", {
      steps: [{ idx: 4, sec: todaySec }],
      gens: [{ idx: 0, blob: new Uint8Array([...chunk1, ...chunk2]) }],
    });

    const models: ModelDays = {};
    const data = scanTokens(2, now, models);
    expect(data[dayKey(new Date(todaySec * 1000))]?.agy).toBe(1000);
    expect(models[dayKey(new Date(todaySec * 1000))]?.["agy\tgemini-4-neon"]).toBe(1000);
  });

  test("reads uncheckpointed WAL rows even when the base .db mtime is stale", () => {
    const now = Date.now();
    const recentSec = Math.floor((now - 600_000) / 1000);
    const { path, db } = createAgyDb("active-wal.db", {
      wal: true,
      keepOpen: true,
      steps: [{ idx: 0, sec: recentSec }],
      gens: [{ idx: 0, blob: agyGenBlob({ model: "gemini-4-neon", input: 300, cacheRead: 700, lastStepIndex: 0, requestId: "wal-1" }) }],
    });
    try {
      // Backdate the main .db file far beyond the scan window; only .db-wal is recent.
      const old = new Date(now - 60 * 86400_000);
      utimesSync(path, old, old);
      // Add another uncheckpointed row into the WAL while writer stays open.
      db!.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
        1,
        agyGenBlob({ model: "gemini-4-neon", input: 200, output: 50, lastStepIndex: 0, requestId: "wal-2" }),
      );

      const data = scanTokens(2, now);
      expect(data[dayKey(new Date(recentSec * 1000))]?.agy).toBe(1250);
    } finally {
      db?.close();
    }
  });

  test("skips empty, schemaless, or corrupted DBs and blobs safely", () => {
    const dir = process.env.AGY_CONVERSATIONS_DIR!;
    mkdirSync(dir, { recursive: true });
    // 0-byte db
    writeFileSync(join(dir, "empty.db"), "");
    // not a sqlite file
    writeFileSync(join(dir, "garbage.db"), "not-sqlite");
    // sqlite file without gen_metadata table
    const bare = new Database(join(dir, "no-table.db"));
    bare.run("CREATE TABLE other (id INTEGER)");
    bare.close();
    // valid db with one truncated blob + one zero-token row + one valid row
    const now = Date.now();
    const recentSec = Math.floor((now - 600_000) / 1000);
    createAgyDb("mixed.db", {
      steps: [{ idx: 1, sec: recentSec }],
      gens: [
        { idx: 0, blob: new Uint8Array([0x0a, 0xff, 0xff]) }, // truncated length-delimited field
        { idx: 1, blob: agyGenBlob({ lastStepIndex: 1, requestId: "zero-tok" }) }, // 0 tokens
        { idx: 2, blob: agyGenBlob({ model: "gemini-4-neon", input: 42, lastStepIndex: 1, requestId: "ok-1" }) },
      ],
    });

    const data = scanTokens(2, now);
    expect(data[dayKey(new Date(recentSec * 1000))]?.agy).toBe(42);
  });

  test("cachedTokenSeries invalidates stale v1 cache lacking agy", () => {
    const now = Date.now();
    const recentSec = Math.floor((now - 600_000) / 1000);
    createAgyDb("fresh.db", {
      steps: [{ idx: 0, sec: recentSec }],
      gens: [{ idx: 0, blob: agyGenBlob({ model: "gemini-4-neon", input: 500, lastStepIndex: 0, requestId: "c-1" }) }],
    });

    mkdirSync(cacheDir(), { recursive: true });
    // Write a legacy v1 cache (no version field, no agy source)
    writeFileSync(
      join(cacheDir(), "tokens-2d.json"),
      JSON.stringify({
        generatedAt: new Date(now).toISOString(),
        days: [dayKey(new Date(now - 86400_000)), dayKey(new Date(now))],
        sources: { "Claude Code": [0, 0], Codex: [0, 0], pi: [0, 0] },
        models: [],
      }),
    );

    const series = cachedTokenSeries(2, 900);
    expect(series.sources.agy.reduce((a, b) => a + b, 0)).toBe(500);
  });
});
