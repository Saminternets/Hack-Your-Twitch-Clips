import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { ADDED, defaultDirectory, type Entry, LOOK_BACK, marksIn } from "../src/markers.ts";
import type { ChatMessage, Heard, Moment, Reason } from "./moments.ts";
import { rename } from "./rename.ts";

/** Seconds to include before and after a press. Stories take longer to tell than jokes. */
const WINDOWS: Record<string, { before: number; after: number }> = {
	Story: { before: 90, after: 10 },
	[LOOK_BACK]: { before: 150, after: 0 },
};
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
type Short = Record<string, unknown> & { file?: string; exported?: Exported };
/** What a Short was when it was exported, to tell whether the clip has changed since. */
type Exported = { start: number; end: number; title: string };
type Review = { paths: Record<string, string>; clips: Record<string, Decision>; shorts?: Record<string, Short> };
/** How many moments to suggest: so many an hour, but at least and at most this many in a recording. */
const AMOUNTS = { off: [0, 0, 0], few: [2, 2, 6], some: [5, 3, 15], many: [12, 6, 40] } as const;
type Settings = {
	clipFolder: string;
	openWhenFinished: boolean;
	find: keyof typeof AMOUNTS;
	/** The person's channel on Twitch, to see when its chat reacts. */
	channel: string;
	/** What is set once for every Short, such as where the facecam is. */
	short: Record<string, unknown>;
};
/** What was found in one video file. The size tells whether the file is still the same. */
type Found = { version: number; size: number; seconds: number; moments: Moment[] };
/** The label of a moment that nobody marked, until the person gives it another. */
export const FOUND = "Found";
/** Two found moments this close, in seconds, are the same one. */
const SAME_MOMENT = 20;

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
	/** Why the clipper suggests it, for a moment that nobody marked. */
	found?: Reason[];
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
	const rough = groupClips(entries, starts, review.clips);
	const pressed = rough.map((clip): Clip => {
		const { label, ...decision } = review.clips[clip.id] ?? {};
		return { ...clip, ...decision, labels: label ? [label] : clip.labels };
	});
	const added = Object.entries(review.clips).flatMap(([clipId, { part, label, ...decision }]): Clip[] =>
		part === undefined ? [] : [{ id: clipId, part, presses: [], labels: [label ?? "Mark"], ...decision }],
	);
	const position = (clip: Clip) => (starts[clip.part] ?? 0) + (clip.presses[0] ?? clip.start);
	const marked = [...pressed, ...added].sort((a, b) => position(a) - position(b));
	// What the person marked comes first. Suggestions come after, best first, so they can stop at any point.
	const clips = [...marked, ...foundClips(id, rough, review.clips)]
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

/**
 * Turns found moments into clips, leaving out what was marked already. It goes by the clips as they were
 * before anyone changed them, so that trimming one never takes another out of the list.
 */
function foundClips(id: string, marked: Clip[], decided: Review["clips"]): Clip[] {
	const found = readFound(id);
	const moments = found.flatMap((file, part) => (file?.moments ?? []).map((moment) => ({ ...moment, part, id: `found-${part}-${Math.round(moment.at * 10)}` })));
	const [perHour, least, most] = AMOUNTS[readSettings().find];
	const hours = found.reduce((sum, file) => sum + (file?.seconds ?? 0), 0) / 3600;
	const isMarked = ({ part, at }: { part: number; at: number }) => marked.some((clip) => clip.part === part && at > clip.start && at < clip.end);

	// Clips that were decided about stay, even when listening again finds something else.
	const kept = Object.entries(decided).flatMap(([clipId, { label, part: _, ...decision }]) => {
		const [, part, at] = /^found-(\d+)-(\d+)$/.exec(clipId) ?? [];
		if (part === undefined) return [];
		const moment = moments.find((other) => other.id === clipId);
		return [{ id: clipId, part: Number(part), at: Number(at) / 10, score: moment?.score ?? 0, reasons: moment?.reasons ?? [], label, decision }];
	});
	const others = moments
		.filter((moment) => !isMarked(moment) && !kept.some((other) => other.part === moment.part && Math.abs(other.at - moment.at) < SAME_MOMENT))
		.sort((a, b) => b.score - a.score)
		.slice(0, Math.max(0, Math.min(most, Math.max(least, Math.round(perHour * hours))) - kept.length))
		.map((moment) => ({ ...moment, label: undefined, decision: { start: moment.start, end: moment.end, status: "new" as const } }));
	return [...kept, ...others]
		.sort((a, b) => b.score - a.score)
		.map(({ id, part, reasons, label, decision }) => ({ id, part, labels: [label ?? FOUND], presses: [], found: reasons, ...decision }));
}

/** Turns presses into rough clips, joining the ones that overlap. */
export function groupClips(entries: Entry[], partStarts: number[], decided: Record<string, { lastLine?: number }> = {}): Clip[] {
	const clips: Clip[] = [];
	const marks = marksIn(entries)
		.map(({ line, label, ms }) => ({ line, label, at: ms / 1000 }))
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
	const { file, exported } = review.shorts?.[clip] ?? {};
	review.shorts = { ...review.shorts, [clip]: { ...readObject(input), ...(file && { file, exported }) } };
	writeReview(id, review);
}

/** Changes only the title, since the rest of the design belongs to the page that makes the Short. */
export function saveTitle(id: string, clip: string, input: unknown): void {
	const { title } = readObject(input);
	if (typeof title !== "string" || title.length > 120) throw new BadRequest("A title can have up to 120 characters.");
	const review = readReview(id);
	review.shorts = { ...review.shorts, [clip]: { ...review.shorts?.[clip], title } };
	writeReview(id, review);
}

export function recordExported(id: string, clip: string, file: string, { start, end }: { start: number; end: number }): void {
	const review = readReview(id);
	review.shorts = { ...review.shorts, [clip]: { ...review.shorts?.[clip], file, exported: { start, end, title: String(review.shorts?.[clip]?.title ?? "") } } };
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

// What the clipper heard and found, in files of their own beside the marks

const foundFile = (id: string) => join(directory, `${id}.found.json`);
const heardFile = (id: string, part: number) => join(directory, `${id}.heard-${part}.json`);

export const readFound = (id: string): (Found | null)[] => readJson<(Found | null)[]>(foundFile(id)) ?? [];
export const readHeard = (id: string, part: number): Heard | null => readJson<Heard>(heardFile(id, part));
export const saveHeard = (id: string, part: number, heard: Heard): void => writeFileSync(heardFile(id, part), JSON.stringify(heard));

export function saveFound(id: string, part: number, result: Found): void {
	const found = readFound(id);
	while (found.length < part) found.push(null);
	found[part] = result;
	writeJson(foundFile(id), found);
}

/** The chat messages that came during one video file. */
export function readChat(id: string, part: number): ChatMessage[] {
	const file = join(directory, `${id}.chat`);
	const { parts } = load(id) ?? { parts: [] };
	if (!existsSync(file) || !parts[part]) return [];
	const [from, to] = [parts[part].startsAt, parts[part + 1]?.startsAt ?? Infinity];
	return readFileSync(file, "utf8").split("\n").flatMap((line) => {
		const [ms, weight] = line.split(" ").map(Number);
		const at = ms! / 1000;
		return line && Number.isFinite(at) && weight! > 0 && at >= from && at < to ? [{ at: at - from, weight: weight! }] : [];
	});
}

/** Puts a video file in the list that wasn't marked while it was recorded, such as an older one. */
export function addRecording(path: string, length: number): string {
	const known = listIds().find((id) => load(id)?.parts.some((part) => part.path === path));
	if (known) return known;
	const startedAt = new Date(statSync(path).mtimeMs - length * 1000).toISOString();
	const id = `${startedAt.replace(/[:.]/g, "-")}${ADDED}`;
	const entries: Entry[] = [
		{ type: "start", at: startedAt, recordDirectory: null, path },
		{ type: "stop", at: new Date().toISOString(), path },
	];
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, `${id}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	return id;
}

export const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

export function readSettings(): Settings {
	const defaults = { clipFolder: join(homedir(), "Videos", "Stream clips"), openWhenFinished: true, find: "some" as const, channel: "", short: {} };
	return { ...defaults, ...readJson<Settings>(settingsFile) };
}

export function saveSettings(input: unknown): void {
	const settings = readSettings();
	const { clipFolder: path, openWhenFinished = settings.openWhenFinished, find = settings.find, channel = settings.channel, short = settings.short } = (input ?? {}) as Record<string, unknown>;
	const clipFolder = path === undefined ? settings.clipFolder : readPath({ path });
	if (!Object.keys(AMOUNTS).includes(String(find))) throw new BadRequest("Unknown number of moments to find.");
	try {
		mkdirSync(clipFolder, { recursive: true });
	} catch {
		throw new BadRequest("That folder can't be used. Check the drive and the path.");
	}
	mkdirSync(directory, { recursive: true });
	const saved: Settings = {
		clipFolder,
		openWhenFinished: openWhenFinished === true,
		find: find as Settings["find"],
		channel: readChannel(channel),
		short: readObject(short),
	};
	writeJson(settingsFile, saved);
}

/** A channel's name, also when its address was pasted. */
function readChannel(input: unknown): string {
	const name = String(input ?? "").trim().replace(/^(https?:\/\/)?((www|m)\.)?twitch\.tv\//i, "").replace(/^@|[/?].*$/g, "").toLowerCase();
	if (name && !/^[a-z0-9_]{1,25}$/.test(name)) throw new BadRequest("That isn't a Twitch channel name. Use the name from your channel's address.");
	return name;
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

const readReview = (id: string): Review => readJson<Review>(reviewFile(id)) ?? { paths: {}, clips: {} };

const readJson = <T>(file: string): T | null => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null);

const writeReview = (id: string, review: Review): void => writeJson(reviewFile(id), review);

function writeJson(file: string, data: unknown): void {
	writeFileSync(`${file}.tmp`, JSON.stringify(data, null, "\t"));
	rename(`${file}.tmp`, file);
}
