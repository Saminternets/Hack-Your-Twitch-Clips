import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ADDED, defaultDirectory, type Entry, marksIn } from "./markers.ts";

/** Allowance for clock differences when matching a recording to a file. */
const SLOP_MS = 2000;
/** A video that stopped growing longer ago than this is from an earlier session. */
const JUST_ENDED_MS = 10 * 60_000;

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

	/** Takes back the newest mark of this recording, and says which one it was. */
	undo(): { label: string; ms: number } | null {
		const mark = this.file ? marksIn(readEntries(this.file)).at(-1) : undefined;
		if (!mark) return null;
		this.append({ type: "undo", at: new Date().toISOString() });
		return mark;
	}

	/** Notes that a chat message came, without what it said or who wrote it. */
	chat(weight: number, ms: number): void {
		if (this.file) appendFileSync(this.file.replace(/\.jsonl$/, ".chat"), `${Math.round(ms)} ${weight}\n`, "utf8");
	}

	fileChanged(path: string, ms: number): void {
		this.append({ type: "file", at: new Date().toISOString(), path, ms });
	}

	/** Ends the recording and returns the id the review page knows it by. */
	close(path: string | null): string | null {
		if (!this.file) return null;
		this.append({ type: "stop", at: new Date().toISOString(), path });
		const id = basename(this.file, ".jsonl");
		this.file = null;
		return id;
	}

	/** Ends a recording that stopped while the plugin wasn't running, if that was just now. */
	closeMissed(now = Date.now()): string | null {
		const newest = this.newest();
		if (this.file || !newest || newest.entries.at(-1)!.type === "stop") return null;
		const path = newest.entries.findLast((entry) => "path" in entry && entry.path);
		const video = path && "path" in path && path.path ? statSync(path.path, { throwIfNoEntry: false }) : undefined;
		if (!video || now - video.mtimeMs > JUST_ENDED_MS) return null;
		this.file = newest.file;
		return this.close(null);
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
		const newest = this.newest();
		if (!newest) return null;
		const { file, entries } = newest;
		const last = entries.at(-1)!;
		if (last.type === "stop") return null;
		const known = entries.flatMap((entry) => ("path" in entry && entry.path ? [samePath(entry.path)] : []));
		if (path && known.length) return known.includes(samePath(path)) ? file : null;
		return startedAt <= Date.parse(last.at) + SLOP_MS ? file : null;
	}

	private newest(): { file: string; entries: Entry[] } | null {
		try {
			const name = readdirSync(this.directory).filter((name) => name.endsWith(".jsonl") && !name.endsWith(`${ADDED}.jsonl`)).sort().at(-1);
			if (!name) return null;
			const file = join(this.directory, name);
			return { file, entries: readEntries(file) };
		} catch {
			return null; // No folder yet, or a half-written line: leave that file alone and start a new one.
		}
	}
}

const readEntries = (file: string): Entry[] => readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Entry);

/** OBS reports Windows paths with either kind of slash. */
const samePath = (path: string): string => path.replaceAll("\\", "/").toLowerCase();
