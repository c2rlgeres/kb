#!/usr/bin/env python3
"""kb — minimal semantic-note knowledge base.

Standalone CLI. Agent-native: the notes live in a small markdown file that is
the SOURCE OF TRUTH; the sqlite vector store is a disposable CACHE of per-note
embeddings.

  add    --text TEXT [--tag TAG]   append a `## <id8> [tag]` section to the
                                   markdown notes file, embed it, cache the
                                   vector (cache write is best-effort).
  search --query Q [--k N]         parse the markdown file, use cached vectors
                                   where available, live-embed the rest (one
                                   batched embeddings-API call), rank by numpy
                                   cosine similarity, print top-k as JSON.

Notes resolution (first hit wins):
  1. --notes / --db flags
  2. KB_NOTES / KB_DB env (MAGIC_KB_NOTES / MAGIC_KB_DB accepted as aliases)
  3. project-local stores, auto-detected from the working directory upward:
     .kb/notes.md, notes/notes.md, knowledge/notes.md (db defaults to
     <notes-dir>/.cache/kb.db)
  4. $XDG_DATA_HOME/opencode/kb/notes.md (+ kb.db next to it)

Resilience (either side can be unavailable):
  - vector cache missing/corrupt/unopenable  -> embed all notes live,
    semantic search still works via numpy.
  - markdown notes file missing              -> fall back to the cached rows.
  - embeddings API down                      -> hard error (a query needs its
    embedding; semantic search is impossible without it).

Note format (human-editable, agent-appended):

    ## a1b2c3d4 some-tag

    The note text. One small self-contained fact per section.

    id = first 8 hex chars of sha256(note text); adding a duplicate text is a
    no-op. `## ` sections that don't start with an 8-hex id are ignored.

Each subcommand prints exactly one line of JSON on stdout; exit 1 on error.

Env:
  LLM_EMBED_URL    embeddings base URL         (default http://svamm.internal:8081)
  LLM_API_KEY      bearer token for the API    (default empty)
  KB_NOTES         markdown notes file         (see resolution order above)
  KB_DB            sqlite vector cache         (see resolution order above)
  KB_PYTHON        prefix dir providing numpy when the system python lacks it
                   (default ~/.local/share/kb-python; deb-extracted numpy+blas;
                   ctypes-preloaded so no LD_LIBRARY_PATH is needed)
"""

import argparse
import ctypes
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request

EMBED_URL = os.environ.get("LLM_EMBED_URL", "http://svamm.internal:8081").rstrip("/")
API_KEY = os.environ.get("LLM_API_KEY", "")

MD_HEADER = (
    "# Knowledge base\n"
    "\n"
    "Agent-maintained notes. This markdown file is the source of truth; the\n"
    "vector cache is disposable. Each note is a\n"
    "`## <id8> [tag]` section followed by its text.\n"
)
ID_RE = re.compile(r"^## ([0-9a-f]{8})(?:[ \t]+(.*?))?[ \t]*$")
ANY_H2_RE = re.compile(r"^##[ \t]")

PROJECT_NOTE_DIRS = (".kb", "notes", "knowledge")


def xdg_path(*rest):
    base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, "opencode", "kb", *rest)


def resolve_store(args):
    """Resolve (notes, db) from flags, env, project-local auto-detection, XDG."""
    notes = args.notes or os.environ.get("KB_NOTES") or os.environ.get("MAGIC_KB_NOTES")
    db = args.db or os.environ.get("KB_DB") or os.environ.get("MAGIC_KB_DB")
    if notes and db:
        return notes, db
    if not notes:
        # Project-local auto-detection: walk up from the cwd looking for a
        # notes store so `kb search` inside a repo finds that repo's notes.
        d = os.path.abspath(os.getcwd())
        while True:
            for sub in PROJECT_NOTE_DIRS:
                cand = os.path.join(d, sub, "notes.md")
                if os.path.exists(cand):
                    notes = cand
                    break
            if notes or d == os.path.dirname(d) or d == "/":
                break
            d = os.path.dirname(d)
    if not notes:
        notes = xdg_path("notes.md")
    if not db:
        db = (
            os.path.join(os.path.dirname(notes), ".cache", "kb.db")
            if notes != xdg_path("notes.md")
            else xdg_path("kb.db")
        )
    return notes, db


def embed(texts):
    body = json.dumps({"input": texts}).encode()
    headers = {"Content-Type": "application/json"}
    if API_KEY:
        headers["Authorization"] = f"Bearer {API_KEY}"
    req = urllib.request.Request(
        f"{EMBED_URL}/v1/embeddings", data=body, headers=headers
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.load(resp)["data"]
    return [d["embedding"] for d in sorted(data, key=lambda d: d["index"])]


def ensure_numpy():
    """Import numpy; if missing, load a deb-extracted prefix (ctypes preload
    keeps the BLAS/LAPACK sonames resolvable without LD_LIBRARY_PATH)."""
    try:
        import numpy  # noqa: F401
        return
    except ImportError:
        pass
    prefix = os.environ.get("KB_PYTHON") or os.environ.get("MAGIC_KB_PYTHON") or os.path.expanduser(
        "~/.local/share/kb-python"
    )
    lib = os.path.join(prefix, "usr", "lib")
    for name in sorted(os.listdir(lib)) if os.path.isdir(lib) else []:
        if name.endswith("linux-gnu"):
            libdir = os.path.join(lib, name)
            # order matters: liblapack's DT_NEEDED for libgfortran must resolve
            for rel in ("libgfortran.so.5", "blas/libblas.so.3", "lapack/liblapack.so.3"):
                so = os.path.join(libdir, rel)
                if os.path.exists(so):
                    ctypes.CDLL(so, mode=ctypes.RTLD_GLOBAL)
            break
    dist = os.path.join(lib, "python3", "dist-packages")
    if os.path.isdir(dist) and dist not in sys.path:
        sys.path.insert(0, dist)
    import numpy  # noqa: F401  (must succeed now)


def note_id(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:8]


def parse_markdown(md):
    """Parse `## <id8> [tag]` sections into [{id, tag, text}]."""
    notes, cur = [], None
    for line in md.splitlines():
        m = ID_RE.match(line)
        if m:
            if cur is not None:
                notes.append(cur)
            cur = {
                "id": m.group(1),
                "tag": (m.group(2) or "").strip() or None,
                "lines": [],
            }
        elif ANY_H2_RE.match(line):
            if cur is not None:
                notes.append(cur)
            cur = None  # foreign heading: ignore its body
        elif cur is not None:
            cur["lines"].append(line)
    if cur is not None:
        notes.append(cur)
    for n in notes:
        n["text"] = "\n".join(n["lines"]).strip()
    return [n for n in notes if n["text"]]


def read_notes(path):
    """Return parsed notes from the markdown file, or None if unreadable
    (caller may then fall back to the vector cache)."""
    try:
        with open(path, encoding="utf-8") as f:
            return parse_markdown(f.read())
    except OSError:
        return None


def append_note(path, note):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    if not os.path.exists(path):
        with open(path, "w", encoding="utf-8") as f:
            f.write(MD_HEADER)
    heading = f"## {note['id']}" + (f" {note['tag']}" if note["tag"] else "")
    with open(path, "a", encoding="utf-8") as f:
        f.write(f"\n{heading}\n\n{note['text']}\n")


def open_cache(db):
    """Open the disposable vector cache; None when unavailable."""
    try:
        os.makedirs(os.path.dirname(db) or ".", exist_ok=True)
        conn = sqlite3.connect(db, timeout=5)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vec("
            "hash TEXT PRIMARY KEY, text TEXT, tag TEXT, dim INTEGER, "
            "vec BLOB, updated REAL)"
        )
        conn.commit()
        return conn
    except Exception:
        return None


def cache_lookup(conn, ids):
    out = {}
    if conn is None:
        return out
    try:
        for h, text, tag, blob in conn.execute(
            f"SELECT hash, text, tag, vec FROM vec WHERE hash IN "
            f"({','.join('?' * len(ids))})",
            ids,
        ):
            out[h] = {"text": text, "tag": tag, "vec": blob}
    except Exception:
        out.clear()
    return out


def cache_put(conn, rows):
    if conn is None:
        return
    try:
        conn.executemany(
            "INSERT OR REPLACE INTO vec(hash, text, tag, dim, vec, updated) "
            "VALUES(?,?,?,?,?,?)",
            [(h, text, tag, dim, blob, time.time()) for h, text, tag, dim, blob in rows],
        )
        conn.commit()
    except Exception:
        pass


def normalize(vec):
    import numpy as np
    arr = np.asarray(vec, dtype=np.float32)
    n = float(np.linalg.norm(arr))
    return arr / n if n else arr


def cmd_add(args):
    text = args.text.strip()
    if not text:
        raise ValueError("empty note text")
    notes = read_notes(args.notes)
    nid = note_id(text)
    if notes is not None and any(n["id"] == nid for n in notes):
        print(json.dumps({"ok": True, "id": nid, "duplicate": True, "notes": args.notes}))
        return
    append_note(args.notes, {"id": nid, "tag": args.tag.strip() or None, "text": text})
    # Embed + cache on a best-effort basis; the markdown note is already saved.
    vec = normalize(embed([text])[0])
    cache_put(open_cache(args.db), [(nid, text, args.tag.strip() or None, int(vec.shape[0]), vec.astype("float32").tobytes())])
    print(json.dumps({"ok": True, "id": nid, "duplicate": False, "dim": int(vec.shape[0]), "notes": args.notes}))


def cmd_search(args):
    import numpy as np

    notes = read_notes(args.notes)
    conn = open_cache(args.db)
    if notes is None:
        # markdown unavailable: fall back to whatever the cache holds.
        if conn is None:
            raise RuntimeError(f"notes file missing ({args.notes}) and no vector cache")
        notes = [
            {"id": h, "tag": tag, "text": text}
            for h, text, tag in conn.execute("SELECT hash, text, tag FROM vec")
        ]
    if not notes:
        print(json.dumps({"ok": True, "notes": args.notes, "db": args.db, "results": []}))
        return

    # A query always needs its embedding; fail early if the API is down.
    q = normalize(embed([args.query])[0])

    ids = [n["id"] for n in notes]
    cached = cache_lookup(conn, ids)
    missing = [i for i, n in enumerate(notes) if n["id"] not in cached]
    if missing:
        got = embed([notes[i]["text"] for i in missing])
        for i, v in zip(missing, got):
            notes[i]["vec"] = normalize(v)
        cache_put(
            conn,
            [
                (notes[i]["id"], notes[i]["text"], notes[i]["tag"],
                 int(notes[i]["vec"].shape[0]), notes[i]["vec"].astype("float32").tobytes())
                for i in missing
            ],
        )
    for i, n in enumerate(notes):
        if "vec" not in n:
            n["vec"] = np.frombuffer(cached[n["id"]]["vec"], dtype=np.float32)

    matrix = np.stack([n["vec"] for n in notes])  # rows L2-normalized => cosine
    scores = matrix @ q
    order = scores.argsort()[::-1][: max(1, args.k)]
    results = [
        {
            "id": notes[int(idx)]["id"],
            "score": round(float(scores[idx]), 4),
            "tag": notes[int(idx)]["tag"],
            "text": notes[int(idx)]["text"],
        }
        for idx in order
    ]
    print(json.dumps({"ok": True, "notes": args.notes, "db": args.db, "cached": len(ids) - len(missing), "embedded": len(missing), "results": results}))


def main():
    parser = argparse.ArgumentParser(description="Semantic-note knowledge base (markdown + vector cache)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_add = sub.add_parser("add", help="append and embed a note")
    p_add.add_argument("--text", required=True)
    p_add.add_argument("--tag", default="")
    p_add.add_argument("--notes", default="")
    p_add.add_argument("--db", default="")
    p_search = sub.add_parser("search", help="semantic search over the notes")
    p_search.add_argument("--query", required=True)
    p_search.add_argument("--k", type=int, default=5)
    p_search.add_argument("--notes", default="")
    p_search.add_argument("--db", default="")
    args = parser.parse_args()
    args.notes, args.db = resolve_store(args)
    try:
        ensure_numpy()
        if args.cmd == "add":
            cmd_add(args)
        else:
            cmd_search(args)
    except Exception as exc:  # one-line JSON error for the caller
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
