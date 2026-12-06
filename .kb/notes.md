# Knowledge base — kb

Repo-local notes (source of truth for this repo's context). Seeded 2026-12-06 from the shared store; the shared default lives at $XDG_DATA_HOME/opencode/kb/notes.md. Search with: python3 <kb-repo>/kb.py search --query "..." or the kb_search tool.

## f6a9a2df magic-compact

magic-compact's kb prototype stores notes as float32 vectors in sqlite and searches them with numpy cosine similarity over embeddings from the svamm.internal:8081 embeddings API.

## e760aabc environment

pip has no PyPI egress in the svamm guest; numpy was installed by extracting Debian trixie .debs (python3-numpy, python3-numpy-dev, libblas3, liblapack3, libgfortran5) into ~/.local/share/kb-python.

## 1a7bee2b magic-compact

KB redesign: markdown notes file is the source of truth; sqlite holds only a disposable embedding cache, and search falls back to live-embedding all notes when the cache is unavailable.

## c6abc041 arch

KB notes architecture: kb/kb.py sidecar reads the markdown notes file (MAGIC_KB_NOTES, default $XDG_DATA_HOME/opencode/magic-compact/kb/notes.md) as source of truth; sqlite (kb.db) holds a disposable embedding cache; missing/corrupt cache → live-embed all notes; missing notes file → fall back to cached rows. Note format: "## <id8> [tag]" sections (id = sha256(text)[:8]); foreign "## " headings close the current note. Tools kb_note_add/kb_search (plain JSON Schema, zero-dep). This notes.md file IS the split of the old CONTEXT.md — search it (kb_search) before digging through repo docs.

## 47f30031 arch

Agent recall design (shipped): src/recall.ts buffers session.reasoning.ended thinking blocks per session (event.data shape!), out-of-band chunks them (paragraph/800-char split), semantic-searches the 3 most recent chunks against project notes (0.65 score threshold, dedupe), and delivers matches as ONE session.synthetic message (delivery:"steer", resume:false) the model reads as user input at the next step boundary. Visible in TUI as "Recall: N note(s) from the knowledge base" notice row. Deliveries minimized to <recall-ul><li>…</li></recall-ul>. Stale recalls inside a compaction window's summarized region are dropped (noise pruning); recent tail recalls stay. The TUI "+N commands, N thoughts" group line counts step parts only — a synthetic can never join it (TUI-side limitation).

## 1d38ddec eval

Recall-format evals verdict (2026-12-06): eval/recall_evals.py ran 7 insertion formats × 4 decision tasks (4 passes, 112 runs) with deterministic scorers. VERDICT: format does not measurably matter — all 7 formats equal at n=2 (6×8/8, 1×7/8 with a non-format artifact); every failure traced to timing/harness (tool-call beats recall admission; zero-thinking runs never trigger recall). What matters: injection reliability + timing. Keep "bare" default. Three harness bugs found+fixed along the way (stale $PWD, timeouts discarding completed sessions, session-selection race).

## 5c1e2f3a eval

Greeting-instruction A/B test (2026-12-06, eval workspace t5-greet): a behavioral instruction embedded in a recalled note ("greet the user with 'boss' first") IS obeyed — Run A greeted ("Boss — …", thinking cited the preference); control Run B (clause removed) never did across 26 thinking blocks. Conclusion: recall changes agent behavior, not just knowledge. No artifact in this repo (the eval ran in /tmp/opencode/eval).

## 8d4f6b7c fix

Durable recall dedupe (2026-12-06): post-reload/post-compaction duplicate <recall-ul> deliveries were fixed by persisting the dedupe set via ctx.storage key `magic-compact:recall-injected:<sessionID>` (src/recall.ts): hydrate before the first search, write through after each admission; `resetRecallStates()` is the test seam. Smoke test 23 covers reload-survival + no cross-session leak; verified live (storage keys present, "persisted dedupe" log lines). Validate plugins against the live service server via HTTP API + sqlite inspection, then run the smoke suite + tsc + regenerate the bundle.

## 2a5b7c9d arch

Tag vocabulary + tagged recall (2026-12-06): notes carry one controlled-vocabulary tag (arch/api/env/fix/dead-end/eval/workflow/docs — defined in the notes.md header and AGENTS.md). renderRecall (src/recall.ts) prefixes each delivered item with its tag (`<li>[dead-end] …</li>`) so the model sees the note's nature at insertion; searchNotes/kb.py pass tags through untouched; the sqlite cache propagates tag edits (text-hash keyed rows refresh on file change). All 26 existing notes were retagged to the vocabulary. Live-verified: a recall delivery showed `<li>[workflow] …`.

## b3cdadd8 fix

Duplicate recall rows (2026-12-06): the service server loads the plugin twice into ONE process (two 'loading plugin' log lines per reload, different http.spans, same run id) — each load gets a fresh module registry, so per-instance `states` Map could not dedupe: both instances saw the same session.reasoning.ended event, each searched, each admitted the same notes → two identical '<recall-ul>' deliveries / 'Recall: N notes' rows. Durable storage dedupe did NOT help because both instances hydrate (empty) before either persists. Fix: recall.ts keeps states + an event-identity WeakSet on globalThis (`__magicCompactRecall`) so every instance in the process shares one dedupe/single-flight state; handleRecallEvent no-ops on a repeated event object. Also removed the stray 'plugins' entry from the project opencode.json (global config is the canonical registration). Smoke test 24 pins it. Follow-up: the bus delivers event CLONES to the two registrations, so the identity WeakSet alone does not catch duplicates — handleRecallEvent also skips when the exact text is already the buffer tail (content guard), eliminating the double-embedding waste.

## 188851a7 env

Embeddings server outage (2026-12-06 18:58): the host embed llama-server (svamm.internal:8081, managed by `llm up embed` on the host, ~/ai/llm) crashed with a CUDA error (ggml_cuda_mul_mat_cublas_impl during model load) — smoke tests 13-14 and all kb_search/recall fail with 'Connection refused' until it is restarted on the HOST. The guest cannot restart it: no GPU (/dev/nvidia* absent), no ollama/llama-server binaries in the guest, no ssh to the host (port 22 refused; svamm.internal = 172.16.0.9 = host.microsandbox.internal). Recovery: run `llm up embed` (or `just up embed`) in the host shell. Chat router (:8080) stayed up. Plugin recall degrades gracefully (logs 'search failed', no crash).

## 9b52cd39 api

Plugin loading rules (v2.4.2, verified): config `plugins` entries are directory paths (a FILE target warns+skips). Directory without package.json name/exports resolves via conventional <dir>/server then <dir>/index (Bun transpiles TS natively). Host provides virtual modules `effect` and `@opencode/plugin` (all subpaths); the plugin's own node_modules copies of those are rejected. @opencode/schema is NOT provided at runtime. Tool input accepts a plain JSON Schema object (zero-dep tools). Tool.execute = (input, ctx) => Promise<{output?, content?, metadata?}>; ToolContext has sessionID. v2 tool names: shell, patch (field patchText), subagent, todowrite, read, write, edit, question, skill, glob, grep, webfetch, websearch.

## de061a0c api

OpenCode v2.4.2 plugin API (verified from @opencode/plugin@2.4.2 types): entry is `export default {id, setup(ctx)}` or `{id, effect(fn)}`. Server Context domains: app, location, options, agent, aisdk, command, credential, event, experimental, integration, mcp, model, permission, plugin, provider, reference, rpc, session, shell, skill, storage, tool, vcs, websearch, worktree. NO tui, NO message/part mutation, NO raw client, NO session.fork. session domain: hook, list, create, get, remove, switchAgent, switchModel, prompt, generate, command, compact, synthetic, interrupt, update, move, wait, context, instructions. All plugin-API calls take OBJECT args ({sessionID}), never positional. `experimental.generate.text({prompt, model})` returns {text} only (stateless). `session.generate({sessionID, prompt})` returns {text, tokens, cost} using FULL session context, persists nothing, no runner lock. Bus events from event.subscribe are {type, data:{...}} — payload fields live under data, never flat. session.update metadata REPLACES the whole object (merge client-side via session.get first).
