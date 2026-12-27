import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayKey, sparkline } from "./history.ts";
import { agyConversationsDir, cacheDir, claudeProjectsDir, codexHome, piAgentDir } from "./paths.ts";

/**
 * Daily token throughput from the agents' own local session logs — real
 * history that is already on disk, no API calls:
 *   Claude Code  ~/.claude/projects/**\/*.jsonl   assistant message.usage (deduped by message id)
 *   Codex        ~/.codex/sessions/**\/rollout-*.jsonl   token_count.last_token_usage (per-turn delta)
 *   pi           ~/.pi/agent/sessions/**\/*.jsonl   assistant message.usage.totalTokens
 *   agy          ~/.gemini/antigravity-cli/conversations/*.db   gen_metadata ModelUsageStats protobuf
 */
export type TokenSource = "Claude Code" | "Codex" | "pi" | "agy";

/** day → source → tokens */
export type TokenDays = Record<string, Partial<Record<TokenSource, number>>>;

/** day → "<source>\t<model>" → tokens */
export type ModelDays = Record<string, Record<string, number>>;

/** "claude-opus-5-5" → "Opus 5.5"; other ids (gpt-6-astra, glm-5.3, …) stay as they are. */
export function modelLabel(id: unknown): string {
  if (typeof id !== "string" || !id || id.startsWith("<")) return "unknown";
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

function* jsonlFiles(dir: string, sinceMs: number, match: (name: string) => boolean): Generator<string> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* jsonlFiles(p, sinceMs, match);
    else if (e.isFile() && match(e.name)) {
      try {
        if (statSync(p).mtimeMs >= sinceMs) yield p;
      } catch {
        continue;
      }
    }
  }
}

function eachLine(path: string, needle: string | string[], fn: (row: any) => void): void {
  const needles = Array.isArray(needle) ? needle : [needle];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    if (!needles.some((n) => line.includes(n))) continue;
    try {
      fn(JSON.parse(line));
    } catch {
      continue;
    }
  }
}

function add(
  days: TokenDays,
  ts: string | number | undefined,
  src: TokenSource,
  n: number,
  sinceMs: number,
  models?: ModelDays,
  model?: unknown,
): void {
  if (!ts || !Number.isFinite(n) || n <= 0) return;
  const d = new Date(ts);
  if (!(d.getTime() >= sinceMs)) return;
  const key = dayKey(d);
  const day = (days[key] ??= {});
  day[src] = (day[src] ?? 0) + n;
  if (models) {
    const m = (models[key] ??= {});
    const k = `${src}\t${modelLabel(model)}`;
    m[k] = (m[k] ?? 0) + n;
  }
}

/** Pass `models` to also collect tokens per model. */
export function scanTokens(days: number, now = Date.now(), models?: ModelDays): TokenDays {
  const start = new Date(now - (days - 1) * 86400_000);
  start.setHours(0, 0, 0, 0);
  const sinceMs = start.getTime();
  const out: TokenDays = {};

  const seen = new Set<string>();
  for (const f of jsonlFiles(claudeProjectsDir(), sinceMs, (n) => n.endsWith(".jsonl"))) {
    eachLine(f, '"usage"', (row) => {
      const m = row.message;
      const u = m?.usage;
      if (row.type !== "assistant" || !u) return;
      const id = `${m.id ?? ""}:${row.requestId ?? ""}`;
      if (m.id && seen.has(id)) return;
      seen.add(id);
      const n =
        (u.input_tokens ?? 0) +
        (u.output_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0);
      add(out, row.timestamp, "Claude Code", n, sinceMs, models, m.model);
    });
  }

  for (const sub of ["sessions", "archived_sessions"]) {
    for (const f of jsonlFiles(join(codexHome(), sub), sinceMs, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) {
      // token_count rows carry no model; the turn_context before them does
      let model: unknown;
      eachLine(f, ['"turn_context"', '"token_count"'], (row) => {
        if (row.type === "turn_context") model = row.payload?.model ?? model;
        const n = row.payload?.info?.last_token_usage?.total_tokens;
        if (row.payload?.type === "token_count") add(out, row.timestamp, "Codex", n, sinceMs, models, model);
      });
    }
  }

  for (const f of jsonlFiles(join(piAgentDir(), "sessions"), sinceMs, (n) => n.endsWith(".jsonl"))) {
    eachLine(f, '"totalTokens"', (row) => {
      const m = row.message;
      if (row.type === "message" && m?.role === "assistant") {
        add(out, row.timestamp ?? m.timestamp, "pi", m.usage?.totalTokens, sinceMs, models, m.model);
      }
    });
  }

  scanAgyTokens(out, sinceMs, models);
  return out;
}

// --- agy CLI local conversation SQLite DBs (~/.gemini/antigravity-cli/conversations/*.db) ---

const utf8 = new TextDecoder();
const MIN_VALID_UNIX_SEC = 1_577_836_800; // 2020-01-01T00:00:00Z
const MAX_VALID_UNIX_SEC = 4_102_444_800; // 2100-01-01T00:00:00Z

/** Decode a protobuf varint without 32-bit bitwise truncation. Returns null on truncation or invalid length. */
function readVarint(buf: Uint8Array, pos: number, end: number): [number, number] | null {
  let val = 0;
  let mult = 1;
  for (let i = 0; i < 10 && pos < end; i++) {
    const b = buf[pos++]!;
    val += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return [val, pos];
    mult *= 128;
  }
  return null;
}

/** Walk protobuf wire fields in [start, end). Stops safely on malformed/truncated bytes. */
function eachPbField(
  buf: Uint8Array,
  start: number,
  end: number,
  fn: (field: number, wireType: number, val: number, sliceEnd: number) => void,
): void {
  let pos = start;
  while (pos < end) {
    const tagRes = readVarint(buf, pos, end);
    if (!tagRes) return;
    const [tag, afterTag] = tagRes;
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    pos = afterTag;
    if (wireType === 0) {
      const v = readVarint(buf, pos, end);
      if (!v) return;
      fn(field, 0, v[0], v[1]);
      pos = v[1];
    } else if (wireType === 1) {
      if (pos + 8 > end) return;
      pos += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, pos, end);
      if (!lenRes) return;
      const [len, dataStart] = lenRes;
      const dataEnd = dataStart + len;
      if (!Number.isSafeInteger(len) || len < 0 || dataEnd > end) return;
      fn(field, 2, dataStart, dataEnd);
      pos = dataEnd;
    } else if (wireType === 5) {
      if (pos + 4 > end) return;
      pos += 4;
    } else {
      return;
    }
  }
}

/** Read a google.protobuf.Timestamp wrapped in `wrapperField` → epoch ms, or undefined. */
function pbTimestampMs(buf: Uint8Array, wrapperField: number): number | undefined {
  let ms: number | undefined;
  eachPbField(buf, 0, buf.length, (field, wt, start, end) => {
    if (field !== wrapperField || wt !== 2) return;
    eachPbField(buf, start, end, (sf, swt, sv) => {
      if (sf === 1 && swt === 0 && sv >= MIN_VALID_UNIX_SEC && sv <= MAX_VALID_UNIX_SEC) {
        ms = sv * 1000;
      }
    });
  });
  return ms;
}

interface AgyGenRecord {
  tokens: number;
  model?: string;
  lastStepIndex?: number;
  requestId?: string;
}

/**
 * Extract usage from agy's gen_metadata.data protobuf blob:
 *   top.1 (generation response)
 *     .4  ModelUsageStats: .2 input_tokens, .3 output_tokens (includes thinking),
 *                          .4 cache_write_tokens, .5 cache_read_tokens
 *     .19 model id string (e.g. "gemini-4-neon")
 *     .20 repeated metadata map entry (.1 key, .2 value): "last_step_index", "request_id"
 */
function parseAgyGenMetadata(buf: Uint8Array): AgyGenRecord | null {
  let found = false;
  let inTok = 0;
  let outTok = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let model: string | undefined;
  let lastStepIndex: number | undefined;
  let requestId: string | undefined;

  eachPbField(buf, 0, buf.length, (field, wt, start, end) => {
    if (field !== 1 || wt !== 2) return;
    found = true;

    eachPbField(buf, start, end, (f2, wt2, s2, e2) => {
      if (f2 === 4 && wt2 === 2) {
        eachPbField(buf, s2, e2, (f3, wt3, v3) => {
          if (wt3 !== 0 || !Number.isSafeInteger(v3) || v3 < 0) return;
          if (f3 === 2) inTok = v3;
          else if (f3 === 3) outTok = v3;
          else if (f3 === 4) cacheWrite = v3;
          else if (f3 === 5) cacheRead = v3;
        });
      } else if (f2 === 19 && wt2 === 2) {
        model = utf8.decode(buf.subarray(s2, e2));
      } else if (f2 === 20 && wt2 === 2) {
        let key: string | undefined;
        let val: string | undefined;
        eachPbField(buf, s2, e2, (f3, wt3, s3, e3) => {
          if (wt3 !== 2) return;
          if (f3 === 1) key = utf8.decode(buf.subarray(s3, e3));
          else if (f3 === 2) val = utf8.decode(buf.subarray(s3, e3));
        });
        if (key === "last_step_index" && val !== undefined) {
          const parsed = Number.parseInt(val, 10);
          if (Number.isSafeInteger(parsed) && parsed >= 0) lastStepIndex = parsed;
        } else if (key === "request_id" && val) {
          requestId = val;
        }
      }
    });
  });

  const tokens = inTok + outTok + cacheWrite + cacheRead;
  if (!found || !Number.isSafeInteger(tokens) || tokens <= 0) return null;
  return { tokens, model, lastStepIndex, requestId };
}

function tryMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function scanAgyTokens(out: TokenDays, sinceMs: number, models?: ModelDays): void {
  const dir = agyConversationsDir();
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const byRequestId = new Map<string, { tokens: number; model?: string; ts: number; hasStepTs: boolean }>();
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".db")) continue;
    const dbPath = join(dir, e.name);
    // Active agy sessions write to -wal before checkpointing; check both mtimes.
    const latestMtime = Math.max(tryMtimeMs(dbPath), tryMtimeMs(`${dbPath}-wal`));
    if (latestMtime < sinceMs) continue;

    let db: Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true });
      db.run("PRAGMA busy_timeout = 100");
      const tables = new Set(
        (
          db
            .query(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps', 'trajectory_metadata_blob')",
            )
            .all() as { name: string }[]
        ).map((r) => r.name),
      );
      if (!tables.has("gen_metadata")) continue;

      const stepTs = new Map<number, number>();
      if (tables.has("steps")) {
        for (const row of db.query("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL").all() as {
          idx: number;
          metadata: Uint8Array;
        }[]) {
          if (!(row.metadata instanceof Uint8Array)) continue;
          const ms = pbTimestampMs(row.metadata, 1);
          if (ms !== undefined) stepTs.set(row.idx, ms);
        }
      }

      let fallbackTs = latestMtime;
      if (tables.has("trajectory_metadata_blob")) {
        const trow = db.query("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as {
          data?: Uint8Array;
        } | null;
        if (trow?.data instanceof Uint8Array) {
          const ms = pbTimestampMs(trow.data, 2);
          if (ms !== undefined) fallbackTs = ms;
        }
      }

      for (const row of db.query("SELECT data FROM gen_metadata WHERE data IS NOT NULL").all() as {
        data: Uint8Array;
      }[]) {
        if (!(row.data instanceof Uint8Array)) continue;
        const rec = parseAgyGenMetadata(row.data);
        if (!rec) continue;
        const stepTime = rec.lastStepIndex !== undefined ? stepTs.get(rec.lastStepIndex) : undefined;
        const hasStepTs = stepTime !== undefined;
        const ts = stepTime ?? fallbackTs;
        if (rec.requestId) {
          const prev = byRequestId.get(rec.requestId);
          // Prefer exact step timestamps over coarse trajectory/mtime fallbacks regardless of DB order.
          if (!prev || (!prev.hasStepTs && hasStepTs)) {
            byRequestId.set(rec.requestId, { tokens: rec.tokens, model: rec.model, ts, hasStepTs });
          }
          continue;
        }
        add(out, ts, "agy", rec.tokens, sinceMs, models, rec.model);
      }
    } catch {
      continue;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  for (const r of byRequestId.values()) {
    add(out, r.ts, "agy", r.tokens, sinceMs, models, r.model);
  }
}

export function humanTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(Math.round(n));
}

const SOURCES: TokenSource[] = ["Claude Code", "Codex", "pi", "agy"];

export function formatTokens(data: TokenDays, days: number, now = Date.now(), models?: ModelDays): string {
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(dayKey(new Date(now - i * 86400_000)));
  const lines = [`Local tokens · last ${days} days (input + output + cache)`, ""];
  let grand = 0;
  for (const src of SOURCES) {
    const vals = dayList.map((d) => data[d]?.[src] ?? 0);
    const total = vals.reduce((a, b) => a + b, 0);
    if (total === 0) continue;
    grand += total;
    const max = Math.max(...vals);
    lines.push(
      `${src.padEnd(12)} ${sparkline(vals.map((v) => (v ? v : null)), max)}  total ${humanTokens(total).padStart(6)}  today ${humanTokens(vals[vals.length - 1]!)}`,
    );
  }
  if (grand === 0) lines.push("No session logs found in this range.");
  const byModel = models ? mergedModelTotals(modelSeries(models, dayList)) : [];
  if (byModel.length) {
    lines.push("", "By model");
    for (const m of byModel) {
      lines.push(`${m.label.padEnd(24)} ${humanTokens(m.total).padStart(6)}  ${m.sources.join(", ")}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function tokensCsv(data: TokenDays): string {
  const rows = ["day,source,tokens"];
  for (const d of Object.keys(data).sort()) {
    for (const src of SOURCES) {
      const n = data[d]?.[src];
      if (n) rows.push(`${d},${src},${n}`);
    }
  }
  return rows.join("\n") + "\n";
}

export interface ModelSeries {
  /** Model display name (e.g. "Opus 5.5", "gemini-4-neon"); kept clean so callers can merge across sources */
  label: string;
  source: TokenSource;
  days: number[];
}

export interface TokenSeries {
  version?: number;
  generatedAt: string;
  days: string[];
  sources: Record<TokenSource, number[]>;
  /** biggest total first */
  models: ModelSeries[];
}

const CACHE_VERSION = 2;

function mergedModelTotals(series: ModelSeries[]): { label: string; total: number; sources: TokenSource[] }[] {
  const byLabel = new Map<string, { total: number; bySource: Map<TokenSource, number> }>();
  for (const m of series) {
    const total = m.days.reduce((a, b) => a + b, 0);
    if (total <= 0) continue;
    let entry = byLabel.get(m.label);
    if (!entry) {
      entry = { total: 0, bySource: new Map() };
      byLabel.set(m.label, entry);
    }
    entry.total += total;
    entry.bySource.set(m.source, (entry.bySource.get(m.source) ?? 0) + total);
  }
  return [...byLabel.entries()]
    .map(([label, e]) => ({
      label,
      total: e.total,
      sources: [...e.bySource.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s),
    }))
    .sort((a, b) => b.total - a.total);
}

function modelSeries(models: ModelDays, dayList: string[]): ModelSeries[] {
  const keys = new Set(dayList.flatMap((d) => Object.keys(models[d] ?? {})));
  const out = [...keys].map((k) => {
    const [source, label] = k.split("\t") as [TokenSource, string];
    return { label, source, days: dayList.map((d) => models[d]?.[k] ?? 0) };
  });
  const sum = (m: ModelSeries) => m.days.reduce((a, b) => a + b, 0);
  return out.sort((a, b) => sum(b) - sum(a));
}

export function tokenSeries(data: TokenDays, days: number, now = Date.now(), models: ModelDays = {}): TokenSeries {
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(dayKey(new Date(now - i * 86400_000)));
  const sources = {} as Record<TokenSource, number[]>;
  for (const src of SOURCES) sources[src] = dayList.map((d) => data[d]?.[src] ?? 0);
  return { version: CACHE_VERSION, generatedAt: new Date(now).toISOString(), days: dayList, sources, models: modelSeries(models, dayList) };
}

/** Scanning months of logs takes a second or two; the bar popup reuses a recent result. */
export function cachedTokenSeries(days: number, maxAgeSec: number, force = false): TokenSeries {
  const path = join(cacheDir(), `tokens-${days}d.json`);
  if (!force) {
    try {
      const cached = JSON.parse(readFileSync(path, "utf8")) as TokenSeries;
      const age = (Date.now() - Date.parse(cached.generatedAt)) / 1000;
      if (
        cached.version === CACHE_VERSION &&
        age >= 0 &&
        age < maxAgeSec &&
        cached.days.at(-1) === dayKey() &&
        Array.isArray(cached.models) &&
        SOURCES.every((s) => Array.isArray(cached.sources?.[s]))
      ) {
        return cached;
      }
    } catch {
      // no cache yet
    }
  }
  const models: ModelDays = {};
  const series = tokenSeries(scanTokens(days, Date.now(), models), days, Date.now(), models);
  try {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(path + ".tmp", JSON.stringify(series));
    renameSync(path + ".tmp", path);
  } catch {
    // cache is best-effort
  }
  return series;
}
