/**
 * kb — knowledge-base tools.
 *
 * `kb_note_add` / `kb_search` delegate to the standalone `kb.py` CLI that ships
 * in this repo: notes live in a markdown file (the source of truth,
 * agent-appended); the CLI embeds via the embeddings API (LLM_EMBED_URL +
 * LLM_API_KEY) and keeps a disposable sqlite vector cache, falling back to
 * live numpy cosine search over freshly-embedded notes whenever the cache is
 * unavailable. The TS side only spawns the script and formats its one-line
 * JSON result for the model — keeping the plugin zero-dependency.
 *
 * Store resolution is delegated to kb.py (flags > env > project-local
 * .kb/notes.md auto-detection > XDG default), so the same store serves the CLI,
 * the plugin, and the agent-recall module.
 */
// @ts-expect-error node builtin; the zero-dep project has no @types/node.
import { spawnSync } from "node:child_process";
// @ts-expect-error node builtin; the zero-dep project has no @types/node.
import { fileURLToPath } from "node:url";
// @ts-expect-error node builtin; the zero-dep project has no @types/node.
import * as path from "node:path";
import type { ToolDefinition } from "./types";

/** Resolve relative to this module: works from src/ (Bun) and from the test bundle. */
const KB_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "kb.py",
);

/** Per-note text cap in search results (keeps tool output prompt-sized). */
const MAX_NOTE_CHARS = 600;

/** One ranked knowledge-base note (programmatic consumers). */
export interface KbNote {
  id: string;
  score: number;
  tag?: string | null;
  text: string;
}

interface KbResponse {
  ok?: boolean;
  error?: string;
  id?: string;
  duplicate?: boolean;
  results?: KbNote[];
  [key: string]: unknown;
}

function runKb(args: string[]): KbResponse {
  const proc = spawnSync("python3", [KB_SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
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
    return JSON.parse(stdout) as KbResponse;
  } catch {
    return { ok: false, error: `unparseable kb.py output: ${stdout.slice(0, 400)}` };
  }
}

/**
 * Programmatic semantic search for the agent-recall module: returns raw ranked
 * notes without tool-result formatting. Same CLI, same env.
 */
export function searchNotes(
  query: string,
  k = 5,
): { ok: boolean; error?: string; results: KbNote[] } {
  const res = runKb(["search", "--query", query, "--k", String(Math.max(1, Math.min(20, k)))]);
  if (!res.ok) return { ok: false, error: res.error ?? "unknown error", results: [] };
  return { ok: true, results: res.results ?? [] };
}

export const kbNoteAdd: ToolDefinition = {
  name: "kb_note_add",
  description:
    "Save a short note into the persistent knowledge base (an agent-maintained " +
    "markdown file that survives sessions; recall it later with kb_search by " +
    "MEANING, not just keywords). Use it to record facts, decisions, gotchas, and " +
    "findings learned during work that may be useful later. One small, " +
    "self-contained fact per note. Re-adding identical text is a no-op.",
  input: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "The note content: one self-contained fact, decision, or lesson.",
      },
      tag: {
        type: "string",
        description: "Optional short label for grouping (topic, project, or session name).",
      },
    },
    required: ["text"],
    additionalProperties: false,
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
        content: `Note #${res.id} is already in the knowledge base — nothing saved.`,
      };
    }
    return {
      content: `Saved note #${res.id} (${text.length} chars${tag ? `, tag: ${tag}` : ""}) to the knowledge base.`,
    };
  },
};

export const kbSearch: ToolDefinition = {
  name: "kb_search",
  description:
    "Semantic search over the persistent knowledge base (agent-maintained " +
    "markdown notes): returns notes similar in meaning to the query, ranked by " +
    "cosine similarity. Use it to recall prior knowledge before planning or " +
    "whenever the task relates to earlier work.",
  input: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Natural-language search query.",
      },
      k: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "Maximum number of results to return (default 5).",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  execute: async (input) => {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) {
      return { content: "kb_search: 'query' is required." };
    }
    const k =
      Number.isInteger(input.k) && (input.k as number) >= 1
        ? Math.min(20, input.k as number)
        : 5;
    const res = runKb(["search", "--query", query, "--k", String(k)]);
    if (!res.ok) {
      return { content: `kb_search failed: ${res.error ?? "unknown error"}` };
    }
    const results = res.results ?? [];
    if (results.length === 0) {
      return { content: `No knowledge-base notes matched "${query}".` };
    }
    const lines = results.map((r) => {
      const text = r.text.length > MAX_NOTE_CHARS
        ? `${r.text.slice(0, MAX_NOTE_CHARS)}…[truncated]`
        : r.text;
      const tag = r.tag ? ` [${r.tag}]` : "";
      return `#${r.id}${tag} (score ${r.score.toFixed(3)})\n${text}`;
    });
    return {
      content: `${results.length} knowledge-base note(s) for "${query}":\n\n${lines.join("\n\n")}`,
    };
  },
};
