import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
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

/** Allowance for clock differences when matching a recording to a file. */
const SLOP_MS = 2000;

export const defaultDirectory = (): string =>
	process.env.STREAM_CLIPPER_DIR ?? join(homedir(), "stream-clipper", "markers");

export class MarkerStore {
	private file: string | null = null;

	constructor(private readonly directory: string = defaultDirectory()) {}

	get isOpen(): boolean {
		return this.file !== null;
	}

	/** Starts a file for a new recording, or carries on with the one already in progress. */
	open(durationMs: number, recordDirectory: string | null, path: string | null, now = Date.now()): void {
		mkdirSync(this.directory, { recursive: true });
		const startedAt = now - durationMs;
		const unfinished = this.findUnfinished(startedAt, path);
		if (unfinished) {
			this.file = unfinished;
			return;
		}
		const at = new Date(startedAt).toISOString();
		this.file = join(this.directory, `${at.replace(/[:.]/g, "-")}.jsonl`);
		this.append({ type: "start", at, recordDirectory, path });
	}

	mark(label: string, ms: number): void {
		this.append({ type: "mark", at: new Date().toISOString(), label, ms });
	}

	fileChanged(path: string, ms: number): void {
		this.append({ type: "file", at: new Date().toISOString(), path, ms });
	}

	close(path: string | null): void {
		if (!this.file) return;
		this.append({ type: "stop", at: new Date().toISOString(), path });
		this.file = null;
	}

	/** Forgets the current file without ending it, for when the connection to OBS drops. */
	detach(): void {
		this.file = null;
	}

	private append(entry: Entry): void {
		if (!this.file) throw new Error("No recording is open");
		appendFileSync(this.file, `${JSON.stringify(entry)}\n`, "utf8");
	}

	/**
	 * Finds the newest file if it belongs to the running recording. The video's path settles it.
	 * Without one, a recording that began after the file's last entry must be a different one.
	 */
	private findUnfinished(startedAt: number, path: string | null): string | null {
		const newest = readdirSync(this.directory).filter((name) => name.endsWith(".jsonl")).sort().at(-1);
		if (!newest) return null;
		const file = join(this.directory, newest);
		try {
			const entries = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Entry);
			const last = entries.at(-1)!;
			if (last.type === "stop") return null;
			const known = entries.flatMap((entry) => ("path" in entry && entry.path ? [samePath(entry.path)] : []));
			if (path && known.length) return known.includes(samePath(path)) ? file : null;
			return startedAt <= Date.parse(last.at) + SLOP_MS ? file : null;
		} catch {
			return null; // A half-written line: leave that file alone and start a new one.
		}
	}
}

/** OBS reports Windows paths with either kind of slash. */
const samePath = (path: string): string => path.replaceAll("\\", "/").toLowerCase();
