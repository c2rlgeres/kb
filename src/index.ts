/**
 * kb — semantic-note knowledge base for OpenCode (zero-dep plugin) + the
 * agent-recall module.
 *
 * Plugin:
 *   kb_note_add({ text, tag? }) — append one small note to the agent-maintained
 *     markdown store and embed it.
 *   kb_search({ query, k? })   — semantic search over the notes by meaning.
 *   agent-recall               — while the model thinks, its reasoning blocks
 *     are buffered, chunked, searched against the store out-of-band, and
 *     matching notes are delivered as a visible "Recall: N notes" row.
 *
 * The same store is reachable without OpenCode through the standalone `kb.py`
 * CLI (add/search, one-line JSON on stdout). Store resolution: flags >
 * KB_NOTES/KB_DB env > project-local .kb/notes.md auto-detection (walking up
 * from the cwd) > $XDG_DATA_HOME/opencode/kb/.
 *
 * Future: an MCP server front-end over the same CLI (mcpfs experiments).
 */
import { kbNoteAdd, kbSearch } from "./kb";
import { handleRecallEvent } from "./recall";
import type { PluginContext } from "./types";

// Re-exported for the smoke tests (the host only consumes the default export).
export { chunkThinking, handleRecallEvent, renderRecall, resetRecallStates } from "./recall";
export { searchNotes } from "./kb";

export default {
  id: "kb",
  async setup(context: PluginContext) {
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
  },
};

async function listenForEvents(ctx: PluginContext): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe()) {
      handleRecallEvent(ctx, event);
    }
  } catch {
    // The event stream ended or is unavailable; recall simply stops.
  }
}
