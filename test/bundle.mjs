// src/kb.ts
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
var KB_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "kb.py"
);
var MAX_NOTE_CHARS = 600;
function runKb(args) {
  const proc = spawnSync("python3", [KB_SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 12e4,
    maxBuffer: 16 * 1024 * 1024
  });
  if (proc.error) {
    return { ok: false, error: `spawn failed: ${String(proc.error.message ?? proc.error)}` };
  }
  const stdout = (proc.stdout ?? "").trim();
  if (!stdout) {
    const stderr = (proc.stderr ?? "").trim();
    return { ok: false, error: stderr || `kb.py exited with status ${proc.status} and no output` };
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return { ok: false, error: `unparseable kb.py output: ${stdout.slice(0, 400)}` };
  }
}
function searchNotes(query, k = 5) {
  const res = runKb(["search", "--query", query, "--k", String(Math.max(1, Math.min(20, k)))]);
  if (!res.ok) return { ok: false, error: res.error ?? "unknown error", results: [] };
  return { ok: true, results: res.results ?? [] };
}
var kbNoteAdd = {
  name: "kb_note_add",
  description: "Save a short note into the persistent knowledge base (an agent-maintained markdown file that survives sessions; recall it later with kb_search by MEANING, not just keywords). Use it to record facts, decisions, gotchas, and findings learned during work that may be useful later. One small, self-contained fact per note. Re-adding identical text is a no-op.",
  input: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "The note content: one self-contained fact, decision, or lesson."
      },
      tag: {
        type: "string",
        description: "Optional short label for grouping (topic, project, or session name)."
      }
    },
    required: ["text"],
    additionalProperties: false
  },
  execute: async (input) => {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) {
      return { content: "kb_note_add: 'text' is required and must not be empty." };
    }
    const tag = typeof input.tag === "string" ? input.tag.trim() : "";
    const args = ["add", "--text", text];
    if (tag) args.push("--tag", tag);
    const res = runKb(args);
    if (!res.ok) {
      return { content: `kb_note_add failed: ${res.error ?? "unknown error"}` };
    }
    if (res.duplicate) {
      return {
        content: `Note #${res.id} is already in the knowledge base \u2014 nothing saved.`
      };
    }
    return {
      content: `Saved note #${res.id} (${text.length} chars${tag ? `, tag: ${tag}` : ""}) to the knowledge base.`
    };
  }
};
var kbSearch = {
  name: "kb_search",
  description: "Semantic search over the persistent knowledge base (agent-maintained markdown notes): returns notes similar in meaning to the query, ranked by cosine similarity. Use it to recall prior knowledge before planning or whenever the task relates to earlier work.",
  input: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Natural-language search query."
      },
      k: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "Maximum number of results to return (default 5)."
      }
    },
    required: ["query"],
    additionalProperties: false
  },
  execute: async (input) => {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) {
      return { content: "kb_search: 'query' is required." };
    }
    const k = Number.isInteger(input.k) && input.k >= 1 ? Math.min(20, input.k) : 5;
    const res = runKb(["search", "--query", query, "--k", String(k)]);
    if (!res.ok) {
      return { content: `kb_search failed: ${res.error ?? "unknown error"}` };
    }
    const results = res.results ?? [];
    if (results.length === 0) {
      return { content: `No knowledge-base notes matched "${query}".` };
    }
    const lines = results.map((r) => {
      const text = r.text.length > MAX_NOTE_CHARS ? `${r.text.slice(0, MAX_NOTE_CHARS)}\u2026[truncated]` : r.text;
      const tag = r.tag ? ` [${r.tag}]` : "";
      return `#${r.id}${tag} (score ${r.score.toFixed(3)})
${text}`;
    });
    return {
      content: `${results.length} knowledge-base note(s) for "${query}":

${lines.join("\n\n")}`
    };
  }
};

// src/recall.ts
import { appendFileSync, statSync } from "node:fs";
var RECALL_MARKER = "<recall-ul>";
function shared() {
  const g = globalThis;
  if (!g.__kbRecall) {
    g.__kbRecall = { states: /* @__PURE__ */ new Map(), seen: /* @__PURE__ */ new WeakSet() };
  }
  return g.__kbRecall;
}
var states = shared().states;
function resetRecallStates() {
  states.clear();
}
function recallInjectedKey(sessionID) {
  return `kb:recall-injected:${sessionID}`;
}
async function hydrateInjected(storage, sessionID, s) {
  if (s.hydrated) return;
  try {
    const value = await storage.get(recallInjectedKey(sessionID));
    if (typeof value === "object" && value !== null && value.version === 1 && Array.isArray(value.ids)) {
      for (const id of value.ids) {
        if (typeof id === "string") s.injected.add(id);
      }
    }
    s.hydrated = true;
  } catch {
  }
}
async function persistInjected(storage, sessionID, s) {
  await storage.set(recallInjectedKey(sessionID), {
    version: 1,
    ids: [...s.injected]
  });
}
var DEFAULT_MIN_SCORE = 0.65;
var CHUNK_CHARS = 800;
var MAX_CHUNKS = 3;
var NOTES_PER_CHUNK = 2;
var MAX_NOTES = 3;
var MAX_NOTE_CHARS2 = 500;
var DEBUG_FLAG = "/tmp/opencode/kb-recall-debug";
function debugLogPath() {
  return env().KB_RECALL_LOG || "/tmp/opencode/kb-recall.log";
}
function env() {
  return globalThis.process?.env ?? {};
}
function debugEnabled() {
  if (env().KB_RECALL_DEBUG) return true;
  try {
    statSync(DEBUG_FLAG);
    return true;
  } catch {
    return false;
  }
}
function debug(line) {
  if (!debugEnabled()) return;
  try {
    appendFileSync(debugLogPath(), `${(/* @__PURE__ */ new Date()).toISOString()} ${line}
`);
  } catch {
  }
}
function chunkThinking(text) {
  const chunks = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    for (let i = 0; i < trimmed.length; i += CHUNK_CHARS) {
      chunks.push(trimmed.slice(i, i + CHUNK_CHARS));
    }
  }
  return chunks.slice(-MAX_CHUNKS);
}
function minScore() {
  const v = Number(env().KB_RECALL_MIN_SCORE ?? env().MAGIC_RECALL_MIN_SCORE);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MIN_SCORE;
}
function stateOf(sessionID) {
  let s = states.get(sessionID);
  if (!s) {
    s = { buffer: "", injected: /* @__PURE__ */ new Set(), running: null, hydrated: false };
    states.set(sessionID, s);
  }
  return s;
}
function handleRecallEvent(ctx, event) {
  if (event.type !== "session.reasoning.ended") return;
  const seen = shared().seen;
  if (seen.has(event)) return;
  seen.add(event);
  const data = event.data ?? {};
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
  const text = typeof data.text === "string" ? data.text.trim() : "";
  if (!sessionID || !text) return;
  const s = stateOf(sessionID);
  if (s.buffer === text || s.buffer.endsWith(`

${text}`)) {
    debug(`session ${sessionID}: duplicate thinking block skipped`);
    return;
  }
  s.buffer += (s.buffer ? "\n\n" : "") + text;
  debug(`session ${sessionID}: buffered ${text.length} chars of thinking`);
  return runRecall(ctx, sessionID, s);
}
function runRecall(ctx, sessionID, s) {
  if (s.running) return s.running;
  const p = (async () => {
    try {
      await null;
      await hydrateInjected(ctx.storage, sessionID, s);
      const added = [];
      while (s.buffer.trim()) {
        const chunks = chunkThinking(s.buffer);
        if (chunks.length === 0) break;
        const matches = [];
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
        if (anyOk) s.buffer = "";
        if (matches.length > 0) await admitRecall(ctx, sessionID, matches);
        if (!anyOk) break;
      }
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
function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}\u2026[truncated]` : text;
}
function renderRecall(notes) {
  const items = notes.map((n) => {
    const tag = typeof n.tag === "string" && n.tag.trim() !== "" ? `[${n.tag.trim()}] ` : "";
    return `<li>${tag}${truncate(n.text, MAX_NOTE_CHARS2)}</li>`;
  }).join("\n");
  return `${RECALL_MARKER}
${items}
</recall-ul>`;
}
async function admitRecall(ctx, sessionID, notes) {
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
      resume: false
    });
    debug(
      `session ${sessionID}: admitted recall for ${notes.length} note(s) (${notes.map((n) => `#${n.id}`).join(",")})`
    );
  } catch (err) {
    debug(`session ${sessionID}: synthetic admission failed: ${String(err)}`);
  }
}

// src/index.ts
var index_default = {
  id: "kb",
  async setup(context) {
    const ctx = context;
    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.add(kbNoteAdd);
      editor.add(kbSearch);
    });
    const stepListener = listenForEvents(ctx);
    return async () => {
      await toolRegistration.dispose();
      void stepListener;
    };
  }
};
async function listenForEvents(ctx) {
  try {
    for await (const event of ctx.event.subscribe()) {
      handleRecallEvent(ctx, event);
    }
  } catch {
  }
}
export {
  chunkThinking,
  index_default as default,
  handleRecallEvent,
  renderRecall,
  resetRecallStates,
  searchNotes
};
