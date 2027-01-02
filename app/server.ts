import { spawn } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { basename, extname, join, sep } from "node:path";
import { find, suggestTimes } from "./finder.ts";
import { type Box, cleanCache, exportShort, FfmpegMissing, hasVideo, joinClips, lengthAndTracks, peaks, preview, previewFile, saveClip, SHORT_WIDTH, type Short, sound, thumbnail } from "./media.ts";
import { addClip, addRecording, BadRequest, type Clip, FOUND, isFile, listIds, load, readPath, readSettings, readTimes, type Recording, recordExported, recordSaved, saveDecision, savePath, saveSettings, saveShort, saveTitle } from "./recordings.ts";
import { listen, speechStatus } from "./speech.ts";

const FIRST_PORT = Number(process.env.PORT) || 4710;
const PORTS_TO_TRY = 10;
/** The addresses this server answers to, set once it is listening. */
let hosts: string[] = [];
/** Seconds of video on each side of a clip, so its ends can be dragged outwards. The page uses the same number. */
const MARGIN = 30;
const MAX_PREVIEW = 900;
/** Enough for the captions of a clip as long as a preview can be. */
const MAX_TEXT = 200_000;
/** Enough for the sound of a clip as long as a preview can be. */
const MAX_UPLOAD = 200e6;
const SHORT_HEIGHT = 1920;
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".woff2": "font/woff2",
	".mp4": "video/mp4",
	".wav": "audio/wav",
	".jpg": "image/jpeg",
};

class NotFound extends Error {}

/** Called when the settings were changed on the page. */
let onSettings: () => void = () => {};

/** Serves the review page from a folder. Returns its address, or null if no port was free. */
export async function startServer(webFolder: string, log: (message: string) => void, settingsChanged = onSettings): Promise<string | null> {
	cleanCache();
	onSettings = settingsChanged;
	for (let port = FIRST_PORT; port < FIRST_PORT + PORTS_TO_TRY; port++) {
		const server = createServer((req, res) => void handle(req, res, webFolder));
		const problem = await new Promise<Error | null>((done) => {
			server.once("error", done);
			server.listen(port, "127.0.0.1", () => done(null));
		});
		if (!problem) {
			hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
			return `http://${hosts[0]}`;
		}
		log(`The review page can't use port ${port}: ${problem.message}`);
	}
	return null;
}

/** Makes the first clip's video ahead of time, so it is ready when the page asks for it. */
export async function prepareFirstClip(id: string): Promise<void> {
	const recording = load(id);
	const clip = recording?.clips[0];
	const path = recording?.parts[clip?.part ?? 0]?.path;
	if (!path) return;
	const { start, end } = clip ?? { start: 0, end: 60 };
	await preview(path, Math.max(0, start - MARGIN), end + MARGIN, true);
}

async function handle(req: IncomingMessage, res: ServerResponse, webFolder: string): Promise<void> {
	try {
		// Other websites must not be able to read recordings or change clips through the browser.
		if (!hosts.includes(req.headers.host ?? "")) return json(res, 403, { error: "Open the page from this computer." });
		if (req.method !== "GET" && !hosts.some((host) => req.headers.origin === `http://${host}`)) {
			return json(res, 403, { error: "Changes have to come from the review page." });
		}
		await route(req, res, new URL(req.url ?? "/", `http://${hosts[0]}`), webFolder);
	} catch (error) {
		if (res.headersSent) return void res.destroy();
		const status = error instanceof BadRequest || error instanceof RangeError ? 400 : error instanceof NotFound ? 404 : 500;
		json(res, status, {
			error: error instanceof Error ? error.message : String(error),
			...(error instanceof FfmpegMissing && { code: "ffmpeg-missing" }),
		});
	}
}

async function route(req: IncomingMessage, res: ServerResponse, url: URL, webFolder: string): Promise<void> {
	const [area, id = "", kind, item = "", action] = url.pathname.split("/").slice(2).map(decodeURIComponent);
	if (!url.pathname.startsWith("/api/")) return sendWebFile(req, res, url.pathname, webFolder);
	if (area === "settings") {
		if (req.method === "PUT") {
			saveSettings(await body(req));
			onSettings();
		}
		return json(res, 200, readSettings());
	}
	if (area === "folder" && req.method === "POST") {
		openFolder(id === "shorts" ? shortsFolder() : readSettings().clipFolder);
		return json(res, 200, {});
	}
	if (area === "speech") return json(res, 200, speechStatus());
	if (area === "previews") {
		const file = previewFile(id);
		if (!file) throw new NotFound("Not found");
		return sendFile(req, res, file);
	}
	if (area !== "recordings") throw new NotFound("Not found");
	if (!id && req.method === "POST") {
		const path = await readVideo(req);
		const { length } = await lengthAndTracks(path);
		if (!length) throw new BadRequest("That video is still being written. Add it when it is finished.");
		return json(res, 200, { id: addRecording(path, length) });
	}
	if (!id) return json(res, 200, listIds().map(summary));

	const recording = load(id);
	if (!recording) throw new NotFound("That recording isn't in the list any more.");
	if (!kind) return json(res, 200, await details(id));
	if (kind === "finding") return json(res, 200, find(id));
	if (kind === "joined" && req.method === "POST") return json(res, 200, await joinRecording(recording, await body(req)));

	if (kind === "parts") {
		const part = recording.parts[Number(item)];
		if (!part) throw new NotFound("Not found");
		if (req.method === "PUT") {
			savePath(id, Number(item), await readVideo(req));
			return json(res, 200, await details(id));
		}
		if (req.method === "POST" && action === "clips") {
			const added = addClip(id, Number(item), await body(req));
			return json(res, 200, findClip(id, added));
		}
		if (req.method === "POST" && action === "tighten") return json(res, 200, suggestTimes(id, Number(item), readTimes(await body(req))));
		return sendMedia(req, res, url, sourceOf(part), action);
	}

	if (kind !== "clips") throw new NotFound("Not found");
	const clip = findClip(id, item);
	if (req.method === "POST" && action === "captions") {
		const input = await body(req);
		const { start, end } = readTimes(input);
		const source = sourceOf(recording.parts[clip.part]!);
		const { track, isMic } = input as { track?: unknown; isMic?: unknown };
		const heard = await readTrack(source, track);
		if (end - start > MAX_PREVIEW) throw new BadRequest("This clip is too long for captions.");
		return json(res, 200, await listen(source, heard, isMic === true, start, end));
	}
	if (action === "short") {
		if (req.method === "PUT") saveShort(id, item, await body(req));
		else if (req.method === "PATCH") saveTitle(id, item, await body(req));
		else if (req.method === "POST") {
			const { start, end, part } = clip;
			const short = await readShort(req, end - start);
			const name = titleAsName(findClip(id, item).short?.title) || `${clipName(recording.startedAt, clip, recording.parts[part]!.startsAt)} Short`;
			const file = await exportShort(sourceOf(recording.parts[part]!), start, end, shortsFolder(), name, short);
			recordExported(id, item, file, { start, end });
		} else throw new NotFound("Not found");
		return json(res, 200, findClip(id, item));
	}
	if (req.method === "PUT") {
		saveDecision(id, item, await body(req));
		return json(res, 200, findClip(id, item));
	}
	if (req.method === "POST" && action === "save") {
		const input = await body(req);
		const times = readTimes(input);
		const before = clip;
		const name = clipName(recording.startedAt, clip, recording.parts[clip.part]!.startsAt);
		const source = sourceOf(recording.parts[clip.part]!);
		const file = await saveClip(source, times.start, times.end, readSettings().clipFolder, name);
		recordSaved(id, item, input, before, file);
		return json(res, 200, findClip(id, item));
	}
	throw new NotFound("Not found");
}

const shortsFolder = () => join(readSettings().clipFolder, "Shorts");

/** Shows a folder in Explorer, or what the computer has instead. */
function openFolder(folder: string): void {
	if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new NotFound("That folder isn't there any more.");
	const program = { win32: "explorer.exe", darwin: "open" }[process.platform as string] ?? "xdg-open";
	// Explorer says it failed even when it didn't, so only a program that can't start is a problem, and then nothing opens.
	spawn(program, [folder], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

/** Such as "Big play", or why the clipper suggested it. */
const labelOf = ({ labels, found }: Clip): string => (labels[0] === FOUND ? (found?.[0] ?? FOUND) : labels.join(" and "));

/** Reads the path of a video file, and makes sure it is one. */
async function readVideo(req: IncomingMessage): Promise<string> {
	const path = readPath(await body(req));
	if (!isFile(path)) throw new BadRequest("There is no file at that path.");
	if (!(await hasVideo(path))) throw new BadRequest("That file isn't a video the clipper can read.");
	return path;
}

/** Joins clips into one video, in the order they happened. Says where each begins, for YouTube's chapters. */
async function joinRecording({ id, startedAt, parts, clips }: Recording, input: unknown) {
	const { clips: wanted } = (input ?? {}) as { clips?: unknown };
	if (!Array.isArray(wanted)) throw new BadRequest("Say which clips to join.");
	const position = (clip: Clip) => parts[clip.part]!.startsAt + clip.start;
	const chosen = clips.filter((clip) => wanted.includes(clip.id)).sort((a, b) => position(a) - position(b));
	if (chosen.length < 2) throw new BadRequest("Save at least two clips to join them.");
	// The same seconds shouldn't come twice when clips overlap.
	const shownUntil = new Map<number, number>();
	const stretches = chosen.flatMap((clip) => {
		const { part, start: wantedStart, end, short } = clip;
		const name = typeof short?.title === "string" ? short.title.replace(/\s+/g, " ").trim() : "";
		const start = Math.max(wantedStart, shownUntil.get(part) ?? 0);
		if (end - start < 1) return [];
		shownUntil.set(part, end);
		return [{ source: sourceOf(parts[part]!), start, end, label: name || labelOf(clip) }];
	});
	const file = await joinClips(stretches, readSettings().clipFolder, `${dayOf(startedAt)}Best moments`);
	let at = 0;
	const chapters = stretches.map(({ start, end, label }) => {
		const chapter = { at, label };
		at += end - start;
		return chapter;
	});
	return { id, file, seconds: at, chapters };
}

/** Sends the picture, waveform or video for one stretch of a recording. */
async function sendMedia(req: IncomingMessage, res: ServerResponse, url: URL, source: string, action = ""): Promise<void> {
	const from = Math.max(0, number(url, "from") ?? 0);
	if (action === "thumbnail") return sendFile(req, res, await thumbnail(source, from));
	if (action === "sound") {
		const track = await readTrack(source, number(url, "track") ?? 0);
		const end = Math.min(number(url, "to") ?? from + 60, from + MAX_PREVIEW);
		return sendFile(req, res, await sound(source, track, from, end));
	}
	if (action !== "preview") throw new NotFound("Not found");
	const to = Math.min(number(url, "to") ?? from + 60, from + MAX_PREVIEW);
	const ready = await preview(source, from, to, !url.searchParams.has("later"));
	json(res, 200, { from: ready.from, to: ready.to, video: `/api/previews/${basename(ready.file)}`, peaks: await peaks(ready.file) });
}

async function readTrack(source: string, track: unknown): Promise<number> {
	const { tracks } = await lengthAndTracks(source);
	if (!Number.isInteger(track) || (track as number) < 0 || (track as number) >= tracks) throw new NotFound("There is no such audio track.");
	return track as number;
}

function findClip(id: string, clipId: string): Clip {
	const clip = load(id)?.clips.find((c) => c.id === clipId);
	if (!clip) throw new NotFound("That clip isn't in the list any more.");
	return clip;
}

function sourceOf({ path, found }: { path: string | null; found: boolean }): string {
	if (!path || !found) throw new NotFound("The recording has moved.");
	return path;
}

/** YouTube suggests a file's name as the title of the video, so a Short is named after its title. */
function titleAsName(title: unknown): string {
	if (typeof title !== "string") return "";
	// Windows doesn't allow these signs, nor a dot at the end or the names of old devices.
	const name = title.replace(/[<>:"/\\|?*\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 100).replace(/[. ]+$/, "");
	return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? "" : name;
}

/** Such as "2026-01-31 Big play 1-02-03": the stream's date, the label and the time in the recording. */
function clipName(startedAt: string, clip: Clip, partStartsAt: number): string {
	const at = Math.floor(partStartsAt + (clip.presses[0] ?? clip.start));
	const time = `${Math.floor(at / 3600)}-${pad(Math.floor(at / 60) % 60)}-${pad(at % 60)}`;
	const label = labelOf(clip).replace(/[^\p{L}\p{N} _-]/gu, "").trim() || "Clip";
	return `${dayOf(startedAt)}${label} ${time}`;
}
const pad = (value: number) => String(value).padStart(2, "0");
function dayOf(startedAt: string): string {
	const date = new Date(startedAt);
	return Number.isNaN(date.getTime()) ? "" : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `;
}

function summary(id: string) {
	const { startedAt, clips } = load(id)!;
	return { id, startedAt, clips: clips.length, reviewed: clips.filter((c) => c.status !== "new").length };
}

async function details(id: string) {
	// Asked first, so that what was found is in the list whenever this says it is done.
	const finding = find(id);
	const recording = load(id)!;
	const parts = await Promise.all(
		recording.parts.map(async (part) => ({ ...part, ...(part.found ? await lengthAndTracks(part.path!) : { length: null, tracks: 0 }) })),
	);
	// A press near the end leaves less than the usual time after it.
	const clips = recording.clips.map((clip) => {
		const length = parts[clip.part]?.length;
		return length && clip.start < length ? { ...clip, end: Math.min(clip.end, length) } : clip;
	});
	return { ...recording, clips, parts, finding };
}

function number(url: URL, name: string): number | null {
	const value = url.searchParams.get(name);
	return value !== null && Number.isFinite(Number(value)) ? Number(value) : null;
}

async function body(req: IncomingMessage): Promise<unknown> {
	let text = "";
	for await (const chunk of req.setEncoding("utf8")) {
		text += chunk;
		if (text.length > MAX_TEXT) throw new BadRequest("That's too much data.");
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new BadRequest("That isn't valid JSON.");
	}
}

/** Reads an export: how to cut the picture, the sound mix, and images of the title and captions. */
async function readShort(req: IncomingMessage, length: number): Promise<Short> {
	if (!(Number(req.headers["content-length"]) <= MAX_UPLOAD)) throw new BadRequest("This clip is too long to export as a Short.");
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] ?? "" } })
		.formData()
		.catch(() => {
			throw new BadRequest("The export couldn't be read.");
		});
	const bytes = async (file: unknown) => {
		if (!(file instanceof Blob)) throw new BadRequest("The export is missing something.");
		return new Uint8Array(await file.arrayBuffer());
	};
	const pieces = readPieces(String(form.get("pieces")));
	const mix = await bytes(form.get("mix"));
	const lasting = form.getAll("textSeconds").map(Number);
	const images = await Promise.all(form.getAll("text").map(bytes));
	if (lasting.length !== images.length || !lasting.every((seconds) => seconds > 0 && seconds <= MAX_PREVIEW)) {
		throw new BadRequest("The title and captions need a time each.");
	}
	const peek = form.has("peek") ? readPeek(String(form.get("peek")), length) : undefined;
	return { pieces, mix, ...(peek && { peek }), texts: images.map((image, i) => ({ image, seconds: lasting[i]! })) };
}

function readPeek(text: string, length: number): { from: number; to: number } {
	const problem = new BadRequest("The beginning isn't valid.");
	let input: { from?: unknown; to?: unknown } | null;
	try {
		input = JSON.parse(text);
	} catch {
		throw problem;
	}
	const { from, to } = input ?? {};
	if (typeof from !== "number" || typeof to !== "number" || !(from >= 0 && to - from >= 0.1 && to <= length + 0.01)) {
		throw problem;
	}
	return { from, to };
}

/** These numbers go into ffmpeg's filters, so nothing but sensible numbers gets through. */
function readPieces(text: string): Short["pieces"] {
	const problem = new BadRequest("The layout isn't valid.");
	let input: unknown;
	try {
		input = JSON.parse(text);
	} catch {
		throw problem;
	}
	if (!Array.isArray(input) || !input.length) throw problem;
	const readBox = (value: unknown): Box => {
		const { x, y, w, h } = (value ?? {}) as Box;
		const isShare = (share: unknown) => typeof share === "number" && share >= 0 && share <= 1;
		if (![x, y, w, h].every(isShare) || w < 0.01 || h < 0.01 || x + w > 1.0001 || y + h > 1.0001) throw problem;
		return { x, y, w, h };
	};
	/** Video stores color for every second pixel, so sizes and places have to be even. */
	const isEven = (value: unknown, least: number) => Number.isInteger(value) && (value as number) >= least && (value as number) % 2 === 0;
	const readPlace = (value: unknown, height: number): Box => {
		const { x, y, w, h } = (value ?? {}) as Box;
		if (!isEven(x, 0) || !isEven(y, 0) || !isEven(w, 2) || !isEven(h, 2) || x + w > SHORT_WIDTH || y + h > height) throw problem;
		return { x, y, w, h };
	};
	const pieces = input.map((piece) => {
		const box = readBox(piece?.box);
		const height = piece.height as number;
		if (!isEven(height, 2)) throw problem;
		if (piece.place === undefined) return { box, height };
		return { box, height, inset: { place: readPlace(piece.place, height), behind: readBox(piece.behind) } };
	});
	if (pieces.reduce((sum, piece) => sum + piece.height, 0) !== SHORT_HEIGHT) throw problem;
	return pieces;
}

function json(res: ServerResponse, status: number, data: unknown): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(data));
}

function sendWebFile(req: IncomingMessage, res: ServerResponse, pathname: string, webFolder: string): void {
	const file = join(webFolder, pathname === "/" ? "index.html" : decodeURIComponent(pathname));
	if (!file.startsWith(webFolder + sep)) throw new NotFound("Not found");
	sendFile(req, res, file);
}

/** Sends a file, or the range of it that a video player asks for. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string): void {
	const stats = statSync(file, { throwIfNoEntry: false });
	if (!stats?.isFile()) throw new NotFound("Not found");
	const headers = { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "accept-ranges": "bytes", "cache-control": "no-cache" };
	const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
	const start = range ? Number(range[1]) : 0;
	const end = Math.min(range?.[2] ? Number(range[2]) : Infinity, stats.size - 1);
	if (range && start > end) return void res.writeHead(416, { "content-range": `bytes */${stats.size}` }).end();
	res.writeHead(range ? 206 : 200, {
		...headers,
		"content-length": Math.max(0, end - start + 1),
		...(range && { "content-range": `bytes ${start}-${end}/${stats.size}` }),
	});
	// pipeline also closes the file when the browser drops the request, as it does when seeking.
	pipeline(createReadStream(file, { start, end: Math.max(start, end) }), res, () => {});
}
