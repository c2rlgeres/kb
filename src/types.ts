/**
 * Structural types for the kb plugin (zero-dependency by design: the host
 * provides `effect` and `@opencode/plugin` as virtual modules, so every host
 * shape is described structurally; TypeScript erases these declarations).
 */

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** Plain JSON Schema object (Tool.ValueSchema accepts one). */
  readonly input: Record<string, unknown>;
  readonly execute: (
    input: Record<string, unknown>,
    context: { sessionID?: string; [key: string]: unknown },
  ) => Promise<{ output?: unknown; content?: string }>;
}

export interface ToolEditor {
  add(tool: ToolDefinition): void;
  update(id: string, update: (tool: unknown) => void): void;
  remove(id: string): void;
}

export interface Registration {
  readonly dispose: () => Promise<void>;
}

/** Minimal structural view of the plugin context — only the members used here. */
export interface PluginContext {
  readonly tool: {
    transform: (cb: (editor: ToolEditor) => void) => Promise<Registration>;
  };
  readonly session: {
    hook: {
      (name: string, cb: (event: Record<string, unknown>) => void | Promise<void>): Promise<Registration>;
    };
    /**
     * Admits a synthetic message: the model reads it as user input, the user did
     * not type it. `description` is a short label shown in the transcript instead
     * of the full text; `resume: false` adds it without starting the agent (it
     * is delivered the next time the session runs).
     */
    synthetic: (input: {
      sessionID: string;
      text: string;
      description?: string;
      metadata?: Record<string, unknown>;
      delivery?: "steer" | "queue";
      resume?: boolean;
    }) => Promise<unknown>;
  };
  readonly storage: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<void>;
    remove: (key: string) => Promise<void>;
    scan: (options: { prefix?: string }) => Promise<{ entries?: unknown[] }>;
  };
  readonly event: {
    subscribe: (options?: { type?: string | string[] }) => AsyncIterable<Record<string, unknown>>;
  };
}
