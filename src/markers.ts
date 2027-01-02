import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Each recording gets one JSON Lines file. Every line is appended as it happens,
 * so a crash in OBS or the plugin can't lose moments that were already marked.
 */
export type Entry =
	| { type: "start"; at: string; recordDirectory: string | null; path: string | null }
	| { type: "mark"; at: string; label: string; ms: number }
	/** Takes back the newest mark that is still there. */
	| { type: "undo"; at: string }
	| { type: "file"; at: string; path: string; ms: number }
	| { type: "stop"; at: string; path: string | null };

export const defaultDirectory = (): string =>
	process.env.STREAM_CLIPPER_DIR ?? join(homedir(), "stream-clipper", "markers");

/** Ends the names of files for recordings that were added by hand, which OBS knows nothing about. */
export const ADDED = "-added";

/** The marks that weren't taken back, each with its line in the file. */
export function marksIn(entries: Entry[]): { line: number; label: string; ms: number }[] {
	const marks: { line: number; label: string; ms: number }[] = [];
	entries.forEach((entry, line) => {
		if (entry.type === "mark") marks.push({ line, label: entry.label, ms: entry.ms });
		if (entry.type === "undo") marks.pop();
	});
	return marks;
}

/** Saved by the button for something that happened a while ago. */
export const LOOK_BACK = "Look back";
