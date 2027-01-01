import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { defaultDirectory, type Entry } from "../src/markers.ts";

/** Seconds to include before and after a press. Stories take longer to tell than jokes. */
const WINDOWS: Record<string, { before: number; after: number }> = { Story: { before: 90, after: 10 } };
const DEFAULT_WINDOW = { before: 30, after: 10 };
/** The longest a Short can be, so overlapping moments aren't merged past it. */
const MAX_MERGED = 180;

export type Status = "new" | "saved" | "skipped";
/** What the person decided about a clip. Times are seconds into the clip's video file. */
type Decision = {
	start: number;
	end: number;
	status: Status;
	label?: string;
	/** Where the clip was saved last. */
	file?: string;
	/** Set on clips the person added where there was no press. */
	part?: number;
	/** The last press this was decided about. Later ones become clips of their own. */
	lastLine?: number;
};
/** How a clip looks and sounds as a Short. Only the page reads it, apart from the exported file. */
type Short = Record<string, unknown> & { file?: string };
type Review = { paths: Record<string, string>; clips: Record<string, Decision>; shorts?: Record<string, Short> };
/** `short` holds what is set once for every Short, such as where the facecam is. */
type Settings = { clipFolder: string; openWhenFinished: boolean; short: Record<string, unknown> };

/** One video file. OBS can split a recording into several. */
export type Part = { path: string | null; found: boolean; startsAt: number };
export type Clip = {
	id: string;
	part: number;
	labels: string[];
	/** When the button was pressed, in seconds into the video file. */
	presses: number[];
	start: number;
	end: number;
	status: Status;
	file?: string;
	/** Line of the newest press in the marker file. */
	lastLine?: number;
	short?: Short;
};
export type Recording = { id: string; startedAt: string; finished: boolean; parts: Part[]; clips: Clip[] };

const directory = defaultDirectory();
const reviewFile = (id: string) => join(directory, `${id}.review.json`);
const settingsFile = join(directory, "settings.json");

export function listIds(): string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => basename(name, ".jsonl"))
		.sort()
		.reverse();
}

export function load(id: string): Recording | null {
	// Only ids that are really in the folder are read, so an id can't point anywhere else.
	if (!listIds().includes(id)) return null;
	const entries = readEntries(join(directory, `${id}.jsonl`));
	const start = entries.find((e) => e.type === "start");
	const stop = entries.findLast((e) => e.type === "stop");
	const review = readReview(id);

	const parts = [
		{ path: start?.path ?? null, startsAt: 0 },
		...entries.filter((e) => e.type === "file").map((e) => ({ path: e.path as string | null, startsAt: e.ms / 1000 })),
	];
	parts.at(-1)!.path ??= stop?.path ?? null;

	const starts = parts.map((part) => part.startsAt);
	const pressed = groupClips(entries, starts, review.clips).map((clip): Clip => {
		const { label, ...decision } = review.clips[clip.id] ?? {};
		return { ...clip, ...decision, labels: label ? [label] : clip.labels };
	});
	const added = Object.entries(review.clips).flatMap(([clipId, { part, label, ...decision }]): Clip[] =>
		part === undefined ? [] : [{ id: clipId, part, presses: [], labels: [label ?? "Mark"], ...decision }],
	);
	const position = (clip: Clip) => (starts[clip.part] ?? 0) + (clip.presses[0] ?? clip.start);
	const clips = [...pressed, ...added]
		.sort((a, b) => position(a) - position(b))
		.map((clip) => ({ ...clip, ...(review.shorts?.[clip.id] && { short: review.shorts[clip.id] }) }));
	return {
		id,
		startedAt: start?.at ?? "",
		finished: stop !== undefined,
		clips,
		parts: parts.map(({ path, startsAt }, index) => {
			const chosen = review.paths[index] ?? path;
			return { path: chosen, found: chosen !== null && isFile(chosen), startsAt };
		}),
	};
}

/** Turns presses into rough clips, joining the ones that overlap. */
export function groupClips(entries: Entry[], partStarts: number[], decided: Record<string, { lastLine?: number }> = {}): Clip[] {
	const clips: Clip[] = [];
	const marks = entries
		.flatMap((entry, line) => (entry.type === "mark" ? [{ line, label: entry.label, at: entry.ms / 1000 }] : []))
		.sort((a, b) => a.at - b.at);

	for (const { line, label, at } of marks) {
		const part = partStarts.findLastIndex((startsAt) => startsAt <= at);
		const press = at - partStarts[part]!;
		const { before, after } = WINDOWS[label] ?? DEFAULT_WINDOW;
		const start = Math.max(0, press - before);
		const end = press + after;

		const last = clips.at(-1);
		const isOpen = last && line <= (decided[last.id]?.lastLine ?? Infinity);
		if (last && isOpen && last.part === part && start <= last.end && end - Math.min(start, last.start) <= MAX_MERGED) {
			last.start = Math.min(last.start, start);
			last.end = Math.max(last.end, end);
			last.presses.push(press);
			last.lastLine = line;
			if (!last.labels.includes(label)) last.labels.push(label);
		} else {
			clips.push({ id: String(line), part, labels: [label], presses: [press], start, end, status: "new", lastLine: line });
		}
	}
	return clips;
}

/** Checks and stores the times, status and label the page sends for a clip. */
export function saveDecision(id: string, clip: string, input: unknown): void {
	const { status } = (input ?? {}) as Record<string, unknown>;
	const times = readTimes(input);
	const label = readLabel(input);
	if (status !== "new" && status !== "saved" && status !== "skipped") throw new BadRequest("Unknown clip status.");
	const review = readReview(id);
	review.clips[clip] = { ...review.clips[clip], ...times, ...readLastLine(input), status, ...(label && { label }) };
	writeReview(id, review);
}

/** Adds a clip at a place with no press, and returns its id. */
export function addClip(id: string, part: number, input: unknown): string {
	const label = readLabel(input);
	const review = readReview(id);
	const highest = Math.max(0, ...Object.keys(review.clips).map((key) => Number(/^added-(\d+)$/.exec(key)?.[1] ?? 0)));
	const clip = `added-${highest + 1}`;
	review.clips[clip] = { ...readTimes(input), status: "new", part, ...(label && { label }) };
	writeReview(id, review);
	return clip;
}

/** Notes that a clip was saved. Changes made to it while it was saving stay, and it then isn't marked as saved. */
export function recordSaved(id: string, clip: string, input: unknown, before: Clip, file: string): void {
	const review = readReview(id);
	const stored = review.clips[clip];
	const changed = stored && (stored.start !== before.start || stored.end !== before.end || stored.status !== before.status);
	review.clips[clip] = changed ? { ...stored, file } : { ...stored, ...readTimes(input), ...readLastLine(input), status: "saved", file };
	writeReview(id, review);
}

export function saveShort(id: string, clip: string, input: unknown): void {
	const review = readReview(id);
	const { file } = review.shorts?.[clip] ?? {};
	review.shorts = { ...review.shorts, [clip]: { ...readObject(input), ...(file && { file }) } };
	writeReview(id, review);
}

export function recordExported(id: string, clip: string, file: string): void {
	const review = readReview(id);
	review.shorts = { ...review.shorts, [clip]: { ...review.shorts?.[clip], file } };
	writeReview(id, review);
}

function readObject(input: unknown): Record<string, unknown> {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new BadRequest("Expected an object.");
	return input as Record<string, unknown>;
}

function readLastLine(input: unknown): { lastLine?: number } {
	const { lastLine } = (input ?? {}) as Record<string, unknown>;
	return Number.isInteger(lastLine) ? { lastLine: lastLine as number } : {};
}

export function readTimes(input: unknown): { start: number; end: number } {
	const { start, end } = (input ?? {}) as Record<string, unknown>;
	const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
	if (!isTime(start) || !isTime(end) || end <= start) throw new BadRequest("A clip has to end after it starts.");
	return { start, end };
}

function readLabel(input: unknown): string | undefined {
	const { label } = (input ?? {}) as Record<string, unknown>;
	if (label === undefined) return undefined;
	if (typeof label !== "string" || !label.trim() || label.length > 40) throw new BadRequest("A label needs 1 to 40 characters.");
	return label;
}

export function savePath(id: string, part: number, path: string): void {
	const review = readReview(id);
	review.paths[part] = path;
	writeReview(id, review);
}

export const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

export function readSettings(): Settings {
	const defaults = { clipFolder: join(homedir(), "Videos", "Stream clips"), openWhenFinished: true, short: {} };
	return existsSync(settingsFile) ? { ...defaults, ...JSON.parse(readFileSync(settingsFile, "utf8")) } : defaults;
}

export function saveSettings(input: unknown): void {
	const settings = readSettings();
	const { clipFolder: path, openWhenFinished = settings.openWhenFinished, short = settings.short } = (input ?? {}) as Record<string, unknown>;
	const clipFolder = path === undefined ? settings.clipFolder : readPath({ path });
	try {
		mkdirSync(clipFolder, { recursive: true });
	} catch {
		throw new BadRequest("That folder can't be used. Check the drive and the path.");
	}
	mkdirSync(directory, { recursive: true });
	writeJson(settingsFile, { clipFolder, openWhenFinished: openWhenFinished === true, short: readObject(short) });
}

export function readPath(input: unknown): string {
	// Windows puts quotes around a path when you use "Copy as path".
	const path = String((input as { path?: unknown } | null)?.path ?? "").trim().replace(/^"(.*)"$/, "$1");
	if (!isAbsolute(path)) throw new BadRequest("Paste the full path, starting with the drive.");
	return path;
}

export class BadRequest extends Error {}

function readEntries(file: string): Entry[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				return line ? [JSON.parse(line) as Entry] : [];
			} catch {
				return []; // A crash can leave the last line half written.
			}
		});
}

function readReview(id: string): Review {
	const file = reviewFile(id);
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Review) : { paths: {}, clips: {} };
}

const writeReview = (id: string, review: Review): void => writeJson(reviewFile(id), review);

function writeJson(file: string, data: unknown): void {
	writeFileSync(`${file}.tmp`, JSON.stringify(data, null, "\t"));
	renameSync(`${file}.tmp`, file);
}
