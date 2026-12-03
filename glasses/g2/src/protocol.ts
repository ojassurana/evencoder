/** Glasses microphone format: PCM s16le mono. */
export const SAMPLE_RATE = 16000;

/** One row of the left toolbar. */
export interface RailItem {
  n: number;
  name: string;
  agent: "claude" | "pi" | "shell";
  /** idle | working | needs | done */
  status: string;
  current: boolean;
}

/** The terminal as it is on the computer: `rows` lines of at most `cols` characters. */
export interface Grid {
  lines: string[];
  cols: number;
  rows: number;
  /** Cursor cell, or -1. */
  cx: number;
  cy: number;
  /** Lines scrolled up from the live bottom. */
  scrolled: number;
}

/** Hub -> app */
export type HubMessage =
  | { type: "hello"; host: string; voice: boolean }
  | { type: "screen"; rail: string; items?: RailItem[]; title: string; body: string; head?: string; status?: string; grid?: Grid | null; collapsed?: boolean; position?: string }
  | { type: "voice_config"; model: string; reasoning?: string; instructions: string; tools: unknown[]; keyterms?: string[] }
  | { type: "agent_event"; terminal: number; text: string }
  | { type: "artifacts"; items: import("./phone").Artifact[]; focus: number | null }
  | { type: "artifact_new"; n: number; title: string; kind: string }
  | { type: "devices"; items: import("./phone").Device[]; active: string | null }
  | { type: "pair_result"; ok: boolean; error: string | null; name: string | null }
  | { type: "note_added"; n: number | null; error: string | null }
  | { type: "note_text"; n: number; text: string }
  | { type: "tool_result"; id: string; output: string; label: string }
  | { type: "alert"; text: string }
  | { type: "pong"; t: number };

export interface ToolResult {
  output: string;
  label: string;
}
