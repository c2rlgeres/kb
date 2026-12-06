# kb — semantic-note knowledge base

A small, agent-native knowledge base: notes live in a **markdown file that is
the source of truth**; a sqlite vector store is a **disposable cache** of
per-note embeddings; search is brute-force numpy cosine over LLM embeddings.

It ships as three things from one repo:

1. **`kb.py`** — a standalone CLI (no OpenCode needed).
2. **An OpenCode plugin** (zero runtime dependencies) registering the
   `kb_note_add` / `kb_search` tools.
3. **The agent-recall module** — while the model thinks, its reasoning blocks
   are buffered, chunked, searched against the store out-of-band, and matching
   notes are delivered to the model as a visible **"Recall: N notes"** row.
   Recall needs the note store (or vector RAG) to work at all, so it lives
   here, beside the CLI it searches through.

Resilience: cache missing/corrupt → notes are live-embedded and search still
works; notes file missing → the vector cache answers; embeddings API down →
hard error (a query needs its embedding).

## CLI

```sh
python3 kb.py add --text "One small self-contained fact." [--tag tag]
python3 kb.py search --query "what do I know about X" [--k 5]
```

Each subcommand prints exactly one line of JSON on stdout; exit 1 on error.

Install as a command (optional):

```sh
ln -s /path/to/kb/kb.py ~/.local/bin/kb   # then: kb add --text "..."
```

### Store resolution (first hit wins)

1. `--notes` / `--db` flags
2. `KB_NOTES` / `KB_DB` env (`MAGIC_KB_NOTES` / `MAGIC_KB_DB` accepted as
   aliases for compatibility)
3. **project-local auto-detection**: walking up from the working directory,
   the first of `.kb/notes.md`, `notes/notes.md`, `knowledge/notes.md` that
   exists is used (its vector cache defaults to `<notes-dir>/.cache/kb.db`)
4. `$XDG_DATA_HOME/opencode/kb/notes.md` (+ `kb.db` next to it)

The project-local convention is deliberate: **each repo carries its own
`.kb/notes.md`**, and the installed kb tool searches that repo's notes when
run inside it. Notes are agent-maintained markdown: `## <id8> [tag]` sections,
id = first 8 hex of sha256 of the note text, duplicate text is a no-op,
foreign `## ` headings are ignored — humans and agents can read or edit the
file directly.

### Embeddings

`LLM_EMBED_URL` (default `http://svamm.internal:8081`), `LLM_API_KEY`
bearer. numpy comes from the system python or, if absent, from a
deb-extracted prefix at `~/.local/share/kb-python` (`KB_PYTHON`, formerly
`MAGIC_KB_PYTHON`; ctypes-preloaded so no `LD_LIBRARY_PATH` is needed).
Brute force is fine to ~100k notes; beyond that move to sqlite-vec or HNSW.

## OpenCode plugin

Point your OpenCode config at this directory (it must be a directory, not a
file):

```json
{
  "plugins": ["/absolute/path/to/kb"]
}
```

The plugin registers:

- `kb_note_add({ text, tag? })` — append one note to the store and embed it.
- `kb_search({ query, k? })` — semantic search by meaning (default 5, max 20;
  note text capped at 600 chars in tool output).
- agent-recall (below).

Both tools spawn the bundled `kb.py` and parse its one-line JSON result —
the plugin stays zero-dependency.

## Agent recall

Flow (all via the public plugin API, verified against v2.4.2):

1. **Capture** — `session.reasoning.ended` events carry each completed
   thinking block; the plugin buffers them per session (shared across double
   plugin loads via globalThis + a durable, storage-backed dedupe set).
2. **Search** — an out-of-band search runs on each completed block (overlapping
   tool execution, never blocking the model): paragraphs are split, long
   paragraphs hard-split at 800 chars, only the 3 most recent chunks are
   searched (2 notes per chunk). Matches above the score threshold are queued,
   deduped by note id, capped at 3.
3. **Deliver** — matches become ONE synthetic message via `session.synthetic`:
   a minimal `<recall-ul><li>…</li></recall-ul>` list (notes truncated to 500
   chars, each prefixed with its knowledge-base tag — `arch`, `api`, `env`,
   `fix`, `eval`, `workflow`, `docs`, `dead-end`, …) so the model sees the
   note's nature at insertion time. Mid-turn it is promoted at the next step
   boundary; `resume: false` means a note queued after the turn ended waits
   for the next run instead of provoking an acknowledgment. `description`
   ("Recall: N notes") is the visible TUI notice row.

Compaction (magic-compact) drops stale `<recall-ul>` messages from the
summarized region; trim keeps them.

Tuning: `KB_RECALL_MIN_SCORE` (default 0.65; `MAGIC_RECALL_MIN_SCORE` alias),
`KB_RECALL_DEBUG=1` or the marker file `/tmp/opencode/kb-recall-debug`
(logs to `/tmp/opencode/kb-recall.log`). Search failures are silent and
retry-safe: the thinking buffer is only consumed on a successful search.

Insertion-format evals (7 formats × 4 decision tasks, 2026-12-06) found the
format does not measurably change agent decisions — bare `<li>` lists kept.

## Roadmap

- MCP server front-end over the same CLI (for mcpfs experiments).

## License

BSD-3-Clause — see [LICENSE.md](LICENSE.md).

## Development

```sh
npx -y -p typescript tsc --noEmit        # type check (zero-dep; "types": [])
npx -y esbuild src/index.ts --bundle --format=esm --platform=node --outfile=test/bundle.mjs
node test/smoke.ts                        # 6 smoke tests (3-6 need the embeddings API; skipped otherwise)
```
