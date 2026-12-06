/**
 * agent-recall: read the model's thinking, chunk it, semantically search the
 * knowledge base, and deliver matching notes to the model — visibly, as a
 * "Recall" row in the transcript.
 *
 * This is a module of the kb repo: recall needs the note store (or vector RAG)
 * to work at all, so it ships beside the kb CLI it searches through.
 *
 * Flow: `session.reasoning.ended` text accumulates per session → an out-of-band
 * search runs (overlapping tool execution) → matches above the score threshold
 * (deduped by note id, capped) become ONE synthetic message:
 *
 *   ctx.session.synthetic({ delivery: "steer", resume: false, description })
 *
 * - the model reads a synthetic message as user input (to-llm-message renders
 *   it as a user message);
 * - mid-turn the runner promotes it at the next step boundary, so the notes
 *   reach the model in the very next request — before any further tool calls;
 * - `resume: false` admits it WITHOUT starting the agent: a note queued after
 *   the turn ended waits for the next run instead of provoking an
 *   acknowledgment reply;
 * - `description` is the short label the TUI timeline renders as a notice row
 *   ("Recall: N notes") instead of the full text — this is what makes the
 *   injection visible in the harness UI.
 *
 * The delivered body is a minimal `<recall-ul><li>…</li></recall-ul>` list: no
 * wrapper prose, no scores. The tag makes the message mechanically removable
 * from old context (magic-compact's compaction drops stale recalls).
 *
 * (An earlier design appended an ephemeral `<agent-recall>` message in the
 * mutable `context` hook. That was invisible in the TUI and would have
 * duplicated the synthetic in the same request, so it was replaced.)
 *
 * Nothing in this path ever throws into the event loop.
 */
// @ts-expect-error node builtin; the zero-dep project has no @types/node.
import { appendFileSync, statSync } from "node:fs";
import { searchNotes } from "./kb";
import type { KbNote } from "./kb";
import type { PluginContext } from "./types";

/**
 * Marker that opens the recall list. Kept minimal on purpose — the model gets a
 * bare <li> list and the TUI shows only the short description — and mechanically
 * recognizable so compaction can drop old recall messages from the window.
 */
export const RECALL_MARKER = "<recall-ul>";

interface RecallState {
  /** Unconsumed thinking text since the last successful search. */
  buffer: string;
  /** Note ids already delivered for this session (dedupe; hydrated from and
   *  persisted to plugin storage so it survives reloads/restarts). */
  injected: Set<string>;
  /** In-flight out-of-band search (shared promise; null when idle). */
  running: Promise<void> | null;
  /** True once the durable dedupe set has been loaded from storage. */
  hydrated: boolean;
}

/**
 * The host may load the plugin more than once into the same process (the config
 * watcher re-resolves it, and a path listed under two config sources registers
 * twice). Each load gets a fresh module registry — and with it a fresh
 * `states` Map — so per-instance state alone cannot dedupe: two instances saw
 * the same reasoning.ended event, each ran its own search, and each admitted the
 * same notes, producing duplicate "Recall: N notes" rows. Keeping the state on
 * globalThis makes every instance in the process share one dedupe/single-flight
 * state per session. Cross-process duplicates are handled by the durable
 * storage set (hydrate/persist below).
 */
interface RecallShared {
  states: Map<string, RecallState>;
  /** Identity guard: the same event object delivered to two registrations of
   *  the hook must not buffer its text twice. */
  seen: WeakSet<Record<string, unknown>>;
}

function shared(): RecallShared {
  const g = globalThis as { __kbRecall?: RecallShared };
  if (!g.__kbRecall) {
    g.__kbRecall = { states: new Map<string, RecallState>(), seen: new WeakSet() };
  }
  return g.__kbRecall;
}

const states = shared().states;

/** Test seam: drop all in-memory state (simulates a plugin reload). */
export function resetRecallStates(): void {
  states.clear();
}

export function recallInjectedKey(sessionID: string): string {
  return `kb:recall-injected:${sessionID}`;
}

interface InjectedRecord {
  version: number;
  ids: string[];
}

async function hydrateInjected(
  storage: { get: (key: string) => Promise<unknown> },
  sessionID: string,
  s: RecallState,
): Promise<void> {
  if (s.hydrated) return;
  try {
    const value = await storage.get(recallInjectedKey(sessionID));
    if (
      typeof value === "object" && value !== null &&
      (value as InjectedRecord).version === 1 &&
      Array.isArray((value as InjectedRecord).ids)
    ) {
      for (const id of (value as InjectedRecord).ids) {
        if (typeof id === "string") s.injected.add(id);
      }
    }
    s.hydrated = true;
  } catch {
    // Transient storage failure: stay unhydrated and retry on the next event
    // rather than delivering duplicates for the rest of the session's life.
  }
}

async function persistInjected(
  storage: { set: (key: string, value: unknown) => Promise<void> },
  sessionID: string,
  s: RecallState,
): Promise<void> {
  await storage.set(recallInjectedKey(sessionID), {
    version: 1,
    ids: [...s.injected],
  } satisfies InjectedRecord);
}

const DEFAULT_MIN_SCORE = 0.65;
const CHUNK_CHARS = 800;
const MAX_CHUNKS = 3;
const NOTES_PER_CHUNK = 2;
const MAX_NOTES = 3;
const MAX_NOTE_CHARS = 500;
const DEBUG_FLAG = "/tmp/opencode/kb-recall-debug";

function debugLogPath(): string {
  return env().KB_RECALL_LOG || "/tmp/opencode/kb-recall.log";
}

function env(): Record<string, string | undefined> {
  // Zero-dep project: no @types/node, so reach process via globalThis.
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env ?? {}
  );
}

function debugEnabled(): boolean {
  if (env().KB_RECALL_DEBUG) return true;
  // Marker file: lets a long-running server log recall activity without a restart
  // (touch /tmp/opencode/kb-recall-debug to enable, remove to disable).
  try {
    statSync(DEBUG_FLAG);
    return true;
  } catch {
    return false;
  }
}

function debug(line: string): void {
  if (!debugEnabled()) return;
  try {
    appendFileSync(debugLogPath(), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // best-effort
  }
}

/**
 * Chunk thinking text: paragraph split, long paragraphs hard-split, keep the
 * most recent chunks. Exported for tests.
 */
export function chunkThinking(text: string): string[] {
  const chunks: string[] = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    for (let i = 0; i < trimmed.length; i += CHUNK_CHARS) {
      chunks.push(trimmed.slice(i, i + CHUNK_CHARS));
    }
  }
  return chunks.slice(-MAX_CHUNKS);
}

function minScore(): number {
  const v = Number(env().KB_RECALL_MIN_SCORE ?? env().MAGIC_RECALL_MIN_SCORE);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MIN_SCORE;
}

function stateOf(sessionID: string): RecallState {
  let s = states.get(sessionID);
  if (!s) {
    s = { buffer: "", injected: new Set(), running: null, hydrated: false };
    states.set(sessionID, s);
  }
  return s;
}

/**
 * Event-bus dispatch: accumulate completed thinking blocks and run the recall
 * search out-of-band (fire-and-forget for the event loop; the returned promise
 * lets tests await the search). Never throws.
 */
export function handleRecallEvent(
  ctx: PluginContext,
  event: Record<string, unknown>,
): Promise<void> | undefined {
  if (event.type !== "session.reasoning.ended") return;
  // Same event object delivered to two registrations of the hook (double plugin
  // load): buffer its text once, not twice.
  const seen = shared().seen;
  if (seen.has(event)) return;
  seen.add(event);
  const data = (event.data ?? {}) as Record<string, unknown>;
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
  const text = typeof data.text === "string" ? data.text.trim() : "";
  if (!sessionID || !text) return;
  const s = stateOf(sessionID);
  // The bus may deliver the same reasoning block to two plugin registrations as
  // distinct event objects (clones): the identity guard above only catches the
  // same-object case, so also skip when this exact text is already the tail of
  // the buffer. Otherwise the text is appended twice and every chunk gets
  // re-embedded for nothing.
  if (s.buffer === text || s.buffer.endsWith(`\n\n${text}`)) {
    debug(`session ${sessionID}: duplicate thinking block skipped`);
    return;
  }
  s.buffer += (s.buffer ? "\n\n" : "") + text;
  debug(`session ${sessionID}: buffered ${text.length} chars of thinking`);
  return runRecall(ctx, sessionID, s);
}

function runRecall(
  ctx: PluginContext,
  sessionID: string,
  s: RecallState,
): Promise<void> {
  if (s.running) return s.running;
  const p = (async () => {
    try {
      // Yield first: the search below is synchronous, so without this the
      // `finally` could run before `s.running = p` and leave a resolved stale
      // promise behind that suppresses every later recall.
      await null;
      // Load the durable dedupe set BEFORE the first search of this session's
      // life: after a reload/restart the in-memory set is empty, and without
      // hydration the next match would re-deliver notes already in context
      // (or already dropped by compaction) as duplicates.
      await hydrateInjected(ctx.storage, sessionID, s);
      const added: string[] = [];
      // Loop: text appended while a search is in flight is picked up on the
      // next pass instead of being wiped by `s.buffer = ""` below.
      while (s.buffer.trim()) {
        const chunks = chunkThinking(s.buffer);
        if (chunks.length === 0) break;
        const matches: KbNote[] = [];
        let anyOk = false;
        for (const chunk of chunks) {
          const res = searchNotes(chunk, NOTES_PER_CHUNK);
          if (!res.ok) {
            debug(`session ${sessionID}: search failed: ${res.error}`);
            continue;
          }
          anyOk = true;
          for (const note of res.results) {
            if (matches.length >= MAX_NOTES) break;
            if (note.score < minScore()) {
              debug(`session ${sessionID}: note #${note.id} below threshold (${note.score})`);
              continue;
            }
            if (s.injected.has(note.id)) continue;
            s.injected.add(note.id);
            added.push(note.id);
            matches.push(note);
            debug(`session ${sessionID}: matched note #${note.id} (${note.score.toFixed(2)})`);
          }
          if (matches.length >= MAX_NOTES) break;
        }
        if (anyOk) s.buffer = ""; // consumed; failed searches leave it for retry
        if (matches.length > 0) await admitRecall(ctx, sessionID, matches);
        if (!anyOk) break; // everything failed; do not spin on the retained buffer
      }
      // Write the dedupe set through to durable storage so it survives plugin
      // reloads and restarts; compaction drops old recalls from the window but
      // must not bring the same notes back as duplicates.
      if (added.length > 0) {
        try {
          await persistInjected(ctx.storage, sessionID, s);
          debug(`session ${sessionID}: persisted dedupe for ${added.length} note(s)`);
        } catch (err) {
          debug(`session ${sessionID}: dedupe persist failed: ${String(err)}`);
        }
      }
    } catch (err) {
      debug(`session ${sessionID}: recall error ${String(err)}`);
    } finally {
      s.running = null;
    }
  })();
  s.running = p;
  return p;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

/**
 * Insertion format (minimal, mechanically recognizable): a bare <li> list with
 * no wrapper prose, no note ids, no scores — compaction can strip old ones.
 * Each item is prefixed with its knowledge-base tag (`<li>[dead-end] …</li>`)
 * when the note carries one, so the model sees the note's nature (architecture
 * fact vs failed approach vs environment quirk) at insertion time. Earlier
 * evals (magic-compact eval/REPORT.md, 2026-12-06) compared six richer
 * framings and found no measurable influence on agent decisions; bare was kept.
 */
export function renderRecall(notes: KbNote[]): string {
  const items = notes
    .map((n) => {
      const tag = typeof n.tag === "string" && n.tag.trim() !== "" ? `[${n.tag.trim()}] ` : "";
      return `<li>${tag}${truncate(n.text, MAX_NOTE_CHARS)}</li>`;
    })
    .join("\n");
  return `${RECALL_MARKER}\n${items}\n</recall-ul>`;
}

/** Admit one synthetic message carrying the matched notes (visible as "Recall"). */
async function admitRecall(
  ctx: PluginContext,
  sessionID: string,
  notes: KbNote[],
): Promise<void> {
  const text = renderRecall(notes);
  try {
    await ctx.session.synthetic({
      sessionID,
      text,
      description: `Recall: ${notes.length} note${notes.length === 1 ? "" : "s"}`,
      metadata: { source: "kb", recall: { notes: notes.length } },
      delivery: "steer",
      // Do not start the agent for this: mid-turn the runner promotes it at the
      // next step boundary; after the turn it waits for the next run.
      resume: false,
    });
    debug(
      `session ${sessionID}: admitted recall for ${notes.length} note(s) ` +
        `(${notes.map((n) => `#${n.id}`).join(",")})`,
    );
  } catch (err) {
    debug(`session ${sessionID}: synthetic admission failed: ${String(err)}`);
  }
}
