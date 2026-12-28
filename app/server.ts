import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, sep } from "node:path";
import { cleanCache, duration, FfmpegMissing, peaks, preview, previewFile, saveClip, thumbnail } from "./media.ts";
import { addClip, BadRequest, type Clip, listIds, load, readSettings, readTimes, recordSaved, saveDecision, savePath, saveSettings } from "./recordings.ts";

const PORT = Number(process.env.PORT) || 4710;
const HOSTS = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
/** Seconds of video on each side of a clip, so its ends can be dragged outwards. The page uses the same number. */
const MARGIN = 30;
const MAX_PREVIEW = 900;
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".woff2": "font/woff2",
	".mp4": "video/mp4",
	".jpg": "image/jpeg",
};

class NotFound extends Error {}

/** Serves the review page from a folder and returns its address. */
export async function startServer(webFolder: string, log: (message: string) => void): Promise<string> {
	const server = createServer((req, res) => void handle(req, res, webFolder));
	await new Promise<void>((done) => {
		server.on("error", (error) => {
			log(`The review page could not start: ${error.message}`);
			done();
		});
		server.listen(PORT, "127.0.0.1", done);
	});
	cleanCache();
	return `http://${HOSTS[0]}`;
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
		if (!HOSTS.includes(req.headers.host ?? "")) return json(res, 403, { error: "Open the page from this computer." });
		if (req.method !== "GET" && !HOSTS.some((host) => req.headers.origin === `http://${host}`)) {
			return json(res, 403, { error: "Changes have to come from the review page." });
		}
		await route(req, res, new URL(req.url ?? "/", `http://${HOSTS[0]}`), webFolder);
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
		if (req.method === "PUT") saveSettings(await body(req));
		return json(res, 200, readSettings());
	}
	if (area === "previews") {
		const file = previewFile(id);
		if (!file) throw new NotFound("Not found");
		return sendFile(req, res, file);
	}
	if (area !== "recordings") throw new NotFound("Not found");
	if (!id) return json(res, 200, listIds().map(summary));

	const recording = load(id);
	if (!recording) throw new NotFound("That recording isn't in the list any more.");
	if (!kind) return json(res, 200, await details(id));

	if (kind === "parts") {
		const part = recording.parts[Number(item)];
		if (!part) throw new NotFound("Not found");
		if (req.method === "PUT") {
			savePath(id, Number(item), await body(req));
			return json(res, 200, await details(id));
		}
		if (req.method === "POST" && action === "clips") {
			const added = addClip(id, Number(item), await body(req));
			return json(res, 200, findClip(id, added));
		}
		return sendMedia(req, res, url, sourceOf(part), action);
	}

	if (kind !== "clips") throw new NotFound("Not found");
	const clip = findClip(id, item);
	if (req.method === "PUT") {
		saveDecision(id, item, await body(req));
		return json(res, 200, findClip(id, item));
	}
	if (req.method === "POST" && action === "save") {
		const times = readTimes(await body(req));
		const name = clipName(recording.startedAt, clip, recording.parts[clip.part]!.startsAt);
		const source = sourceOf(recording.parts[clip.part]!);
		const file = await saveClip(source, times.start, times.end, readSettings().clipFolder, name);
		recordSaved(id, item, times, file);
		return json(res, 200, findClip(id, item));
	}
	throw new NotFound("Not found");
}

/** Sends the picture, waveform or video for one stretch of a recording. */
async function sendMedia(req: IncomingMessage, res: ServerResponse, url: URL, source: string, action = ""): Promise<void> {
	const from = Math.max(0, number(url, "from") ?? 0);
	if (action === "thumbnail") return sendFile(req, res, await thumbnail(source, from));
	if (action !== "preview") throw new NotFound("Not found");
	const to = Math.min(number(url, "to") ?? from + 60, from + MAX_PREVIEW);
	const ready = await preview(source, from, to, !url.searchParams.has("later"));
	json(res, 200, { from: ready.from, to: ready.to, video: `/api/previews/${basename(ready.file)}`, peaks: await peaks(ready.file) });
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

/** Such as "2026-01-31 Big play 1-02-03": the stream's date, the label and the time in the recording. */
function clipName(startedAt: string, clip: Clip, partStartsAt: number): string {
	const date = new Date(startedAt);
	const pad = (value: number) => String(value).padStart(2, "0");
	const day = Number.isNaN(date.getTime()) ? "" : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `;
	const at = Math.floor(partStartsAt + (clip.presses[0] ?? clip.start));
	const time = `${Math.floor(at / 3600)}-${pad(Math.floor(at / 60) % 60)}-${pad(at % 60)}`;
	const label = clip.labels.join(" and ").replace(/[^\p{L}\p{N} _-]/gu, "").trim() || "Clip";
	return `${day}${label} ${time}`;
}

function summary(id: string) {
	const { startedAt, clips } = load(id)!;
	return { id, startedAt, clips: clips.length, reviewed: clips.filter((c) => c.status !== "new").length };
}

async function details(id: string) {
	const recording = load(id)!;
	const lengths = await Promise.all(recording.parts.map((p) => (p.found ? duration(p.path!) : null)));
	return { ...recording, parts: recording.parts.map((part, i) => ({ ...part, length: lengths[i] })) };
}

function number(url: URL, name: string): number | null {
	const value = url.searchParams.get(name);
	return value !== null && Number.isFinite(Number(value)) ? Number(value) : null;
}

async function body(req: IncomingMessage): Promise<unknown> {
	let text = "";
	for await (const chunk of req.setEncoding("utf8")) {
		text += chunk;
		if (text.length > 10_000) throw new BadRequest("That's too much data.");
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new BadRequest("That isn't valid JSON.");
	}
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
	createReadStream(file, { start, end: Math.max(start, end) }).on("error", () => res.destroy()).pipe(res);
}
