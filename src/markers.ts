import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Each recording gets one JSON Lines file. Every line is appended as it happens,
 * so a crash in OBS or the plugin can't lose moments that were already marked.
 */
export type Entry =
	| { type: "start"; at: string; recordDirectory: string | null; path: string | null }
	| { type: "mark"; at: string; label: string; ms: number }
	| { type: "file"; at: string; path: string; ms: number }
	| { type: "stop"; at: string; path: string | null };

export const defaultDirectory = (): string =>
	process.env.STREAM_CLIPPER_DIR ?? join(homedir(), "stream-clipper", "markers");
