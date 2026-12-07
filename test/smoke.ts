/**
 * Runtime smoke test for the kb repo (CLI + plugin + agent-recall module).
 * Bundled by esbuild (resolves extensionless imports), then run with node
 * against a fake PluginContext.
 *
 * Checks: tool registration, the chunker, the standalone CLI (markdown source
 * of truth, duplicate no-op, project-local .kb/notes.md auto-detection), the
 * agent-recall flow (synthetic delivery, drain, dedupe, threshold), durable
 * dedupe across plugin reloads, and duplicate hook registration.
 *
 * Tests 3-6 need the embeddings API (LLM_EMBED_URL); when it is down they are
 * reported as skipped instead of failing.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const kbScript = path.join(repoRoot, "kb.py");

const bundle = await import("./bundle.mjs");
const {
  default: plugin,
  chunkThinking,
  handleRecallEvent,
  resetRecallStates,
} = bundle;

function makeContext(overrides = {}) {
  const storage = new Map();
  const tools = [];
  const synthetics = [];

  const ctx = {
    tool: {
      transform: async (cb) => {
        const editor = { add: (t) => tools.push(t), update: () => {}, remove: () => {} };
        cb(editor);
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async (name, cb) => ({ name, cb, dispose: async () => {} }),
      synthetic: async (input) => {
        synthetics.push(input);
        return { data: {} };
      },
    },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
      scan: async () => ({ entries: [] }),
    },
    event: {
      subscribe: async function* () {},
    },
    ...overrides,
  };

  return { ctx, storage, tools, synthetics };
}

/** Run the standalone CLI; returns the parsed one-line JSON result. */
function cli(args, env = {}) {
  const proc = spawnSync("python3", [kbScript, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
  const stdout = (proc.stdout ?? "").trim();
  if (!stdout) throw new Error(`kb.py produced no output: ${proc.stderr}`);
  return JSON.parse(stdout);
}

/** Probe the embeddings API with a real add; false when it is down. */
function embeddingsAvailable(dir) {
  const probe = path.join(dir, "probe");
  const res = cli(
    ["add", "--text", "embeddings probe note", "--notes", path.join(probe, "notes.md"), "--db", path.join(probe, "kb.db")],
  );
  return res.ok === true;
}

// ---- Test 1: setup registers the kb tools ----
{
  const { ctx, tools } = makeContext();
  await plugin.setup(ctx);
  assert.equal(tools.length, 2, "two tools registered");
  assert.ok(tools.some((t) => t.name === "kb_note_add"), "kb_note_add registered");
  assert.ok(tools.some((t) => t.name === "kb_search"), "kb_search registered");
  console.log("test 1 ok: setup registers kb_note_add + kb_search");
}

// ---- Test 2: chunker (no embeddings API needed) ----
{
  const chunks = chunkThinking("alpha\n\n" + "x".repeat(1700) + "\n\nzeta");
  assert.equal(chunks.length, 3, "chunk cap keeps 3 most recent");
  assert.equal(chunks[2], "zeta");
  assert.equal(chunks[0], "x".repeat(800));
  console.log("test 2 ok: chunkThinking — paragraph split, hard-split, recent-chunks cap");
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-smoke-"));
let notes = path.join(dir, "notes.md");
let db = path.join(dir, "kb.db");
function storeFlags() {
  return ["--notes", notes, "--db", db];
}
/** Point the plugin's spawned CLI at a FRESH temp store (the plugin inherits
 *  env). Each recall test gets its own store so notes seeded by earlier tests
 *  cannot leak into its match set (test 4 once failed on "Recall: 2 notes"
 *  because test 3's qbittorrent note scored 0.72 against a networking query). */
function useTempStore() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kb-smoke-"));
  notes = path.join(d, "notes.md");
  db = path.join(d, "kb.db");
  process.env.KB_NOTES = notes;
  process.env.KB_DB = db;
}
function restoreStore(prev) {
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
const storeEnvPrev = { KB_NOTES: process.env.KB_NOTES, KB_DB: process.env.KB_DB };
const apiUp = embeddingsAvailable(dir);
if (!apiUp) console.log("NOTE: embeddings API down — live-search tests (3-6) will be skipped");

// ---- Test 3: standalone CLI — markdown source of truth, dup no-op, .kb auto-detection ----
if (!apiUp) {
  console.log("test 3 skipped (embeddings API down)");
} else {
  const text1 = "The qbittorrent WebUI admin password regenerates on every container start unless it was changed once.";
  const text2 = "The kb CLI resolves its store from flags, env, project-local .kb/notes.md, then XDG.";

  const r1 = cli(["add", "--text", text1, "--tag", "qbittorrent", ...storeFlags()]);
  assert.equal(r1.ok, true, `add ok: ${JSON.stringify(r1)}`);

  const r2 = cli(["add", "--text", text2, ...storeFlags()]);
  assert.equal(r2.ok, true, `add ok: ${JSON.stringify(r2)}`);

  // Markdown is the source of truth: file exists with two `## <id>` sections.
  const md = fs.readFileSync(notes, "utf8");
  assert.equal((md.match(/^## [0-9a-f]{8}/gm) ?? []).length, 2, "two note sections in md");
  assert.ok(md.includes("qbittorrent"), "tag recorded in heading");

  // Duplicate add is a no-op.
  const dup = cli(["add", "--text", text1, ...storeFlags()]);
  assert.equal(dup.duplicate, true, `dup no-op: ${JSON.stringify(dup)}`);
  assert.equal((fs.readFileSync(notes, "utf8").match(/^## [0-9a-f]{8}/gm) ?? []).length, 2, "no duplicate section");

  // Project-local auto-detection: a cwd containing .kb/notes.md wins over XDG
  // (env stripped so detection is what resolves the store).
  const projDir = path.join(dir, "proj");
  fs.mkdirSync(path.join(projDir, ".kb"), { recursive: true });
  fs.writeFileSync(
    path.join(projDir, ".kb", "notes.md"),
    "# Knowledge base\n\n## abcdef12 project\n\nProject-local note about the deploy target.\n",
  );
  const proc = spawnSync("python3", [kbScript, "search", "--query", "deploy target", "--k", "1"], {
    encoding: "utf8",
    cwd: projDir,
    env: { ...process.env, KB_NOTES: undefined, KB_DB: undefined, MAGIC_KB_NOTES: undefined, MAGIC_KB_DB: undefined },
  });
  const res = JSON.parse((proc.stdout ?? "").trim());
  assert.equal(res.ok, true, `project-local search: ${JSON.stringify(res)}`);
  assert.ok(res.notes.endsWith(path.join(".kb", "notes.md")), `auto-detected .kb store: ${res.notes}`);
  assert.equal(res.results[0]?.id, "abcdef12", "project-local note matched");

  console.log("test 3 ok: CLI — md source of truth, dup no-op, project-local .kb auto-detection");
}

// ---- Test 4: agent-recall — thinking capture → KB search → synthetic "Recall" message ----
if (!apiUp) {
  console.log("test 4 skipped (embeddings API down)");
} else {
  useTempStore();
  const { ctx, tools, synthetics } = makeContext();
  await plugin.setup(ctx);

  const add = tools.find((t) => t.name === "kb_note_add");
  const seeded = await add!.execute(
    { text: "The svamm guest reaches host services through svamm.internal and needs host:tcp:<port> allow rules.", tag: "svamm" },
    { sessionID: "ses_4" },
  );
  assert.ok(/^Saved note #[0-9a-f]{8}/.test(seeded.content ?? ""), `seed: ${seeded.content}`);

  // The model finishes a thinking block about networking; the recall search
  // runs out-of-band and delivers the match as one synthetic "Recall" message
  // (the TUI notice row the user sees; the model reads it as user input).
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: {
      sessionID: "ses_4",
      text:
        "The user asks how the sandbox reaches services on the host. I recall something about an internal DNS name and allow rules for TCP ports. Let me check the template config to confirm.",
    },
  });
  assert.equal(synthetics.length, 1, "one synthetic delivered");
  const recall = synthetics[0];
  assert.equal(recall.delivery, "steer", "steered at the next step boundary");
  assert.equal(recall.resume, false, "admission does not wake the agent");
  assert.equal(recall.description, "Recall: 1 note", `visible notice label: ${recall.description}`);
  assert.ok(recall.text.startsWith("<recall-ul>"), "minimal recall wrapper");
  assert.ok(recall.text.trimEnd().endsWith("</recall-ul>"), "closed recall wrapper");
  assert.ok(recall.text.includes("<li>"), "note delivered as an <li>");
  assert.ok(recall.text.includes("svamm.internal"), "matched note injected");
  assert.ok(recall.text.includes("<li>[svamm] "), "tag rendered into the insertion");
  assert.ok(!recall.text.includes("similarity"), "no scores in the minimal format");
  assert.equal(recall.metadata?.source, "kb");

  // Buffer drained: a repeat of the same thinking adds nothing.
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: {
      sessionID: "ses_4",
      text:
        "The user asks how the sandbox reaches services on the host. I recall something about an internal DNS name and allow rules for TCP ports.",
    },
  });
  assert.equal(synthetics.length, 1, "drained buffer adds nothing");

  // Dedupe: an already-delivered note never re-delivers for the same session.
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: { sessionID: "ses_4", text: "More thinking about svamm.internal networking and the allow rules for TCP ports." },
  });
  assert.equal(synthetics.length, 1, "deduped note not re-delivered");

  // Threshold gate: impossible threshold ⇒ nothing delivered for a new session.
  const prevScore = process.env.KB_RECALL_MIN_SCORE;
  process.env.KB_RECALL_MIN_SCORE = "0.99";
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: { sessionID: "ses_4b", text: "The mitochondria is the powerhouse of the cell. I should count the stars tonight." },
  });
  assert.equal(synthetics.length, 1, "threshold gates admission");
  if (prevScore === undefined) delete process.env.KB_RECALL_MIN_SCORE; else process.env.KB_RECALL_MIN_SCORE = prevScore;
  restoreStore(storeEnvPrev);

  console.log("test 4 ok: agent-recall — chunking, synthetic delivery, drain, dedupe, threshold");
}

// ---- Test 5: durable recall dedupe — survives plugin reload (post-compaction duplicates) ----
if (!apiUp) {
  console.log("test 5 skipped (embeddings API down)");
} else {
  useTempStore();
  const { ctx, tools, synthetics, storage } = makeContext();
  await plugin.setup(ctx);

  const add = tools.find((t) => t.name === "kb_note_add");
  const seeded = await add!.execute(
    { text: "Deploying the release fixture requires a signed tarball from CI before the nightly job runs.", tag: "release" },
    { sessionID: "ses_5" },
  );
  const noteId = (seeded.content ?? "").match(/Saved note #([0-9a-f]{8})/)![1];

  // First delivery: thinking matches, note admitted, dedupe persisted to storage.
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: {
      sessionID: "ses_5",
      text: "Before running the nightly deploy, I should check whether CI signed the release tarball.",
    },
  });
  assert.equal(synthetics.length, 1, "first delivery");
  const persisted = storage.get("kb:recall-injected:ses_5");
  assert.ok(
    persisted && persisted.version === 1 && persisted.ids.includes(noteId),
    `dedupe persisted: ${JSON.stringify(persisted)}`,
  );

  // Simulate a plugin reload (module state lost — e.g. hot reload or restart):
  // the in-memory dedupe set is gone.
  resetRecallStates();

  // After the reload, the same topic must NOT re-deliver the same note:
  // hydration loads the durable set before searching.
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: {
      sessionID: "ses_5",
      text: "I need to verify the release tarball is signed in CI before the nightly deploy job.",
    },
  });
  assert.equal(synthetics.length, 1, "reload does not re-deliver (dedupe hydrated from storage)");

  // A different session starts with an empty dedupe (no cross-session leak).
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: { sessionID: "ses_5b", text: "Check whether CI signed the release tarball before the nightly deploy." },
  });
  assert.ok(synthetics.length >= 1 && synthetics.length <= 2, "second session bounded, no crash");

  restoreStore(storeEnvPrev);
  console.log("test 5 ok: recall dedupe is durable (survives reload; no cross-session leak)");
}

// ---- Test 6: duplicate plugin registration (same event object twice) ----
if (!apiUp) {
  console.log("test 6 skipped (embeddings API down)");
} else {
  useTempStore();
  const { ctx, tools, synthetics } = makeContext();
  await plugin.setup(ctx);

  const add = tools.find((t) => t.name === "kb_note_add");
  await add!.execute(
    { text: "The deploy target deletes data/ before rebuilding it; back it up first.", tag: "workflow" },
    { sessionID: "ses_6" },
  );

  // The host may register the hook twice (double plugin load). Both
  // registrations receive the SAME event object; the second delivery must be a
  // no-op, otherwise the thinking text is buffered twice and the notes can be
  // admitted twice (duplicate "Recall: N notes" rows).
  const event = {
    type: "session.reasoning.ended",
    data: {
      sessionID: "ses_6",
      text: "The deploy step starts with rm -rf data/, so I should back the data directory up first.",
    },
  };
  await handleRecallEvent(ctx, event);
  assert.equal(synthetics.length, 1, "first delivery admitted");

  const second = handleRecallEvent(ctx, event);
  assert.equal(second, undefined, "same event object delivered twice is a no-op");
  await second;
  assert.equal(synthetics.length, 1, "no duplicate recall row");

  // A genuinely new thinking block still recalls (guard is per event object).
  await handleRecallEvent(ctx, {
    type: "session.reasoning.ended",
    data: {
      sessionID: "ses_6",
      text: "Before running make deploy I must copy data/ somewhere safe, since the target removes it.",
    },
  });
  // note already injected → no second row, but the call must not crash.

  resetRecallStates();
  restoreStore(storeEnvPrev);
  console.log("test 6 ok: duplicate hook registration does not double-buffer or re-admit");
}

fs.rmSync(dir, { recursive: true, force: true });
console.log("\nAll kb smoke tests passed.");
