import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, type Stats, statSync, utimesSync, writeFileSync } from "node:fs";
import { constants, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { rename } from "./rename.ts";

export const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const CACHE = join(tmpdir(), "hack-your-twitch-clips");
const CACHE_MS = 7 * 86_400_000;
const CACHE_BYTES = 5e9;
/** Previews this new may still be open in the page. */
const IN_USE_MS = 10 * 60_000;
const MAX_JOBS = 2;
/** A file changed this recently may still be recording, and reading all of it would slow the stream. */
export const RECORDING_MS = 30_000;
export const SHORT_WIDTH = 1080;
const PEAKS_PER_SECOND = 10;
const SAMPLE_RATE = 8000;

export class FfmpegMissing extends Error {}

/** Keeps previews for a week at most, and drops the oldest ones when they take too much space. */
export function cleanCache(): void {
	mkdirSync(CACHE, { recursive: true });
	const files = readdirSync(CACHE)
		.map((name) => ({ file: join(CACHE, name), ...pick(statSync(join(CACHE, name), { throwIfNoEntry: false })) }))
		.sort((a, b) => b.changed - a.changed);
	let total = 0;
	for (const { file, size, changed } of files) {
		total += size;
		const age = Date.now() - changed;
		if (age > CACHE_MS || (total > CACHE_BYTES && age > IN_USE_MS)) rmSync(file, { force: true, recursive: true });
	}
}
const pick = (stats?: Stats) => ({ size: stats?.size ?? 0, changed: stats?.mtimeMs ?? 0 });

/** Work that takes long has a line of its own, so the next clip still opens at once while others are being saved. */
const lines = {
	/** What the page is waiting for, such as a preview. */
	quick: { most: MAX_JOBS, running: 0, waiting: [] as (() => void)[] },
	/** Videos that are written for the person to keep. */
	writing: { most: 1, running: 0, waiting: [] as (() => void)[] },
	/** Writing down what is said. */
	speech: { most: 1, running: 0, waiting: [] as (() => void)[] },
};
/** "later" is for what may be needed soon, and goes after everything else that is quick. */
type When = "now" | "later" | "writing" | "speech";

/** Runs ffmpeg, in turn with other work of the same kind. */
export async function ffmpeg(args: string[], when: When, cwd?: string): Promise<{ stdout: Buffer; stderr: string; code: number | null }> {
	const line = lines[when === "now" || when === "later" ? "quick" : when];
	if (line.running >= line.most) await new Promise<void>((go) => (when === "now" ? line.waiting.unshift(go) : line.waiting.push(go)));
	else line.running++;
	try {
		return await new Promise((resolve, reject) => {
			const child = spawn(FFMPEG, ["-nostdin", "-hide_banner", ...args], { windowsHide: true, cwd });
			if (line !== lines.quick) yieldToOthers(child.pid);
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
			child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
			child.on("error", (error: NodeJS.ErrnoException) =>
				reject(error.code === "ENOENT" ? new FfmpegMissing("ffmpeg is not installed") : error),
			);
			child.on("close", (code) => resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString(), code }));
		});
	} finally {
		const next = line.waiting.shift();
		if (next) next();
		else line.running--;
	}
}

/** Lets the page, games and OBS go first. */
export function yieldToOthers(pid: number | undefined): void {
	try {
		if (pid) setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL);
	} catch {
		// Then it runs like everything else.
	}
}

/** Marks a file as in use, so cleaning up leaves it alone. */
function touch(file: string): string {
	const now = new Date();
	utimesSync(file, now, now);
	return file;
}

const jobs = new Map<string, Promise<string>>();

/** Makes a file once and keeps it, even when it is asked for twice at the same time. */
function cached(source: string, settings: string, extension: string, args: string[], urgent: boolean): Promise<string> {
	const { size, mtimeMs } = statSync(source);
	const key = createHash("sha256").update([source, size, mtimeMs, settings].join("\0")).digest("hex").slice(0, 32);
	const file = join(CACHE, `${key}.${extension}`);
	if (existsSync(file)) return Promise.resolve(touch(file));
	let job = jobs.get(key);
	if (!job) {
		job = (async () => {
			mkdirSync(CACHE, { recursive: true });
			const partial = join(CACHE, `${key}.partial.${extension}`);
			const { code, stderr } = await ffmpeg(["-v", "error", "-y", ...args, partial], urgent ? "now" : "later");
			if (code !== 0 || !existsSync(partial)) throw new Error(`ffmpeg could not read the video. ${stderr.trim().split("\n").at(-1) ?? ""}`);
			rename(partial, file);
			cleanCache();
			return file;
		})().finally(() => jobs.delete(key));
		jobs.set(key, job);
	}
	return job;
}

export type Preview = { file: string; from: number; to: number };

/**
 * Part of the recording in a file the browser can play. Video a browser already understands is
 * copied as it is, which takes a moment. Copies have to begin on a keyframe, so they can start early.
 */
export async function preview(source: string, start: number, end: number, urgent: boolean): Promise<Preview> {
	const { length, playable, playableSound } = await inspect(source);
	const to = Math.min(length ?? Infinity, end);
	if (to <= start) throw new RangeError("That is past the end of the video.");
	const from = playable ? await keyframeBefore(source, start) : start;
	const video = playable
		? ["-c:v", "copy"]
		: ["-vf", "scale=-2:480", "-r", "30", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-g", "15", "-pix_fmt", "yuv420p"];
	const file = await cached(source, `preview ${from} ${to}`, "mp4", [
		// Just after the keyframe, so rounding can't land on the one before it.
		"-ss", String(from ? from + 0.002 : 0), "-i", source, "-t", String(to - from),
		"-map", "0:v:0", "-map", "0:a:0?", ...video,
		...(playableSound ? ["-c:a", "copy"] : ["-c:a", "aac", "-ac", "2"]), "-movflags", "+faststart",
	], urgent);
	return { file, from, to };
}

/** The file for a preview the page was told about. */
export function previewFile(name: string): string | null {
	const file = join(CACHE, name);
	return /^[0-9a-f]{32}\.(mp4|wav)$/.test(name) && existsSync(file) ? touch(file) : null;
}

async function keyframeBefore(source: string, seconds: number): Promise<number> {
	if (seconds <= 0) return 0;
	const { stdout } = await ffmpeg(["-v", "error", "-ss", String(seconds), "-copyts", "-i", source, "-map", "0:v:0", "-c", "copy", "-frames:v", "1", "-f", "framecrc", "-"], "now");
	const text = stdout.toString();
	const base = /#tb 0: (\d+)\/(\d+)/.exec(text);
	const packet = /^0,\s*-?\d+,\s*(-?\d+),/m.exec(text);
	if (!base || !packet) return 0;
	const { startsAt } = await inspect(source);
	return Math.max(0, (Number(packet[1]) * Number(base[1])) / Number(base[2]) - startsAt);
}

/** Cuts a full-quality clip exactly at the chosen times, with every audio track kept separate. */
export async function saveClip(source: string, start: number, end: number, folder: string, name: string): Promise<string> {
	return writeClip(source, start, folder, name, [
		"-ss", String(start), "-i", source, "-t", String(end - start),
		"-map", "0:v:0", "-map", "0:a?",
		"-c:v", "libx264", "-preset", "superfast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
	]);
}

/** Joins stretches of recordings into one video, with everything sounding at once as on the first audio track. */
export async function joinClips(clips: { source: string; start: number; end: number }[], folder: string, name: string): Promise<string> {
	const scratch = join(CACHE, randomUUID());
	try {
		mkdirSync(scratch, { recursive: true });
		const { width, height, rate } = await pictureOf(clips[0]!.source);
		// One at a time, so a long video doesn't need every recording open at once.
		for (const [i, { source, start, end }] of clips.entries()) {
			const seconds = end - start;
			const { tracks } = await inspect(source);
			const { code, stderr } = await ffmpeg([
				"-v", "error", "-y", "-ss", String(start), "-t", String(seconds), "-i", source,
				...(tracks ? [] : ["-f", "lavfi", "-t", String(seconds), "-i", "anullsrc=r=48000:cl=stereo"]),
				"-map", "0:v:0", "-map", tracks ? "0:a:0" : "1:a:0",
				"-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:-1:-1,setsar=1,fps=${rate},format=yuv420p`,
				// Short fades, so the sound doesn't click where clips meet.
				"-af", `aresample=48000:async=1:first_pts=0,apad,atrim=end=${seconds},afade=d=0.05,afade=t=out:st=${Math.max(0, seconds - 0.05)}:d=0.05`,
				"-t", String(seconds), "-c:v", "libx264", "-preset", "superfast", "-crf", "18", "-c:a", "pcm_s16le", "-ac", "2", join(scratch, `${i}.mkv`),
			], "writing");
			if (code !== 0) throw new Error(`ffmpeg could not cut clip ${i + 1}. ${stderr.trim().split("\n").at(-1) ?? ""}`);
		}
		const list = join(scratch, "clips.txt");
		writeFileSync(list, clips.map((_, i) => `file ${i}.mkv\n`).join(""));
		return await writeFile(folder, name, ["-f", "concat", "-i", list, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k"]);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

async function pictureOf(source: string): Promise<{ width: number; height: number; rate: string }> {
	const { stderr } = await ffmpeg(["-i", source], "now");
	const video = /Video: .*/.exec(stderr)?.[0] ?? "";
	const size = /, (\d{2,5})x(\d{2,5})/.exec(video);
	if (!size) throw new Error("There is no video in this recording.");
	const even = (pixels: string) => Math.floor(Number(pixels) / 2) * 2;
	return { width: even(size[1]!), height: even(size[2]!), rate: /([\d.]+) fps/.exec(video)?.[1] ?? "30" };
}

async function writeClip(source: string, start: number, folder: string, name: string, args: string[]): Promise<string> {
	const { length } = await inspect(source);
	if (length !== null && start >= length) throw new RangeError("That is past the end of the video.");
	return writeFile(folder, name, args);
}

/** Runs ffmpeg into a file that gets its real name only once it is complete. Never replaces a file. */
async function writeFile(folder: string, name: string, args: string[]): Promise<string> {
	mkdirSync(folder, { recursive: true });
	const partial = join(folder, `${name}.${randomUUID().slice(0, 8)}.partial.mp4`);
	try {
		const { code, stderr } = await ffmpeg(["-v", "error", "-y", ...args, "-movflags", "+faststart", partial], "writing");
		if (code !== 0) throw new Error(`ffmpeg could not cut the clip. ${stderr.trim().split("\n").at(-1) ?? ""}`);
		if (!(await inspect(partial)).length) throw new Error("There is no video at those times.");
		let file = join(folder, `${name}.mp4`);
		for (let copy = 2; existsSync(file); copy++) file = join(folder, `${name} (${copy}).mp4`);
		rename(partial, file);
		return file;
	} finally {
		rmSync(partial, { force: true });
	}
}

/** One audio track of a stretch, kept in step with the video even where the track starts late. */
export const sound = (source: string, track: number, from: number, to: number): Promise<string> =>
	cached(source, `sound ${track} ${from} ${to}`, "wav", [
		"-ss", String(from), "-i", source, "-t", String(to - from), "-map", `0:a:${track}`,
		"-af", "aresample=48000:async=1:first_pts=0", "-ac", "2", "-c:a", "pcm_s16le",
	], true);

/** A rectangle, in shares of the picture's width and height from 0 to 1. */
export type Box = { x: number; y: number; w: number; h: number };
export type Short = {
	/**
	 * Parts of the picture, stacked from the top. Each fills the width and is `height` pixels tall.
	 * With an inset it sits at a place in that area, in pixels, over a blurred part of the picture.
	 */
	pieces: { box: Box; height: number; inset?: { place: Box; behind: Box } }[];
	/** 1080 x 1920 PNGs with the title and captions, shown one after the other from the start. */
	texts: { image: Uint8Array; seconds: number }[];
	/** The finished sound mix, as a WAV. */
	mix: Uint8Array;
	/** A stretch of the clip to show first, in seconds from its start. The texts and the mix already begin with it. */
	peek?: { from: number; to: number };
};

/** Makes the vertical video for Shorts and Reels. */
export async function exportShort(source: string, start: number, end: number, folder: string, name: string, { pieces, texts, mix, peek }: Short): Promise<string> {
	const scratch = join(CACHE, randomUUID());
	const mixFile = join(scratch, "mix.wav");
	const textList = join(scratch, "texts.txt");
	try {
		mkdirSync(scratch, { recursive: true });
		writeFileSync(mixFile, mix);
		texts.forEach(({ image }, i) => writeFileSync(join(scratch, `${i}.png`), image));
		// Without the frame rate, ffmpeg would round the times to 0.04 seconds. Setting it needs "-safe 0".
		const shown = texts.map(({ seconds }, i) => `file ${i}.png\noption framerate 1000\nduration ${seconds.toFixed(3)}\n`);
		writeFileSync(textList, `ffconcat version 1.0\n${shown.join("")}`);
		// With color stored for every second pixel, crop would round places down to even pixels.
		const crop = ({ x, y, w, h }: Box) => `format=yuv444p,crop=iw*${w}:ih*${h}:iw*${x}:ih*${y}`;
		const cut = pieces.flatMap(({ box, height, inset }, i) => {
			if (!inset) return [`[in${i}]${crop(box)},scale=${SHORT_WIDTH}:${height}:flags=lanczos,setsar=1[piece${i}]`];
			const { place, behind } = inset;
			// Blurred at a tenth of the size, with the same numbers as BLUR in web/frame.js.
			const [w, h] = [SHORT_WIDTH / 10, Math.round(height / 10)];
			return [
				`[in${i}]split[front${i}][back${i}]`,
				`[back${i}]${crop(behind)},scale=${w + 36}:${h + 36}:flags=area,gblur=sigma=6,crop=${w}:${h}:18:18,scale=${SHORT_WIDTH}:${height}:flags=bilinear,setsar=1[blur${i}]`,
				`[front${i}]${crop(box)},scale=${place.w}:${place.h}:flags=lanczos,setsar=1[sharp${i}]`,
				`[blur${i}][sharp${i}]overlay=${place.x}:${place.y}[piece${i}]`,
			];
		});
		const all = (label: string) => pieces.map((_, i) => `[${label}${i}]`).join("");
		const filters = [
			...(peek ? [`[${texts.length ? 3 : 2}:v:0]setpts=PTS-STARTPTS[first]`, "[0:v:0]setpts=PTS-STARTPTS[clip]", "[first][clip]concat=n=2:v=1:a=0[whole]"] : []),
			`[${peek ? "whole" : "0:v:0"}]split=${pieces.length}${all("in")}`,
			...cut,
			`${all("piece")}${pieces.length > 1 ? `vstack=inputs=${pieces.length}` : "null"}[picture]`,
			texts.length ? "[picture][2:v]overlay,format=yuv420p[video]" : "[picture]format=yuv420p[video]",
			`[1:a]${await evenLoudness(mixFile)}[audio]`,
		];
		return await writeClip(source, start, folder, name, [
			"-ss", String(start), "-t", String(end - start), "-i", source, "-i", mixFile, ...(texts.length ? ["-f", "concat", "-safe", "0", "-i", textList] : []),
			...(peek ? ["-ss", String(start + peek.from), "-t", String(peek.to - peek.from), "-i", source] : []),
			"-filter_complex", filters.join(";"), "-map", "[video]", "-map", "[audio]", "-t", String(end - start + (peek ? peek.to - peek.from : 0)),
			"-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
		]);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** The filter that brings a mix to the loudness YouTube plays at, so every Short sounds equally loud. */
async function evenLoudness(file: string): Promise<string> {
	const target = "loudnorm=I=-14:TP=-1:LRA=11";
	const { stderr } = await ffmpeg(["-i", file, "-af", `${target}:print_format=json`, "-f", "null", "-"], "now");
	const measured = (name: string) => Number(new RegExp(`"${name}" : "(-?[\\d.]+)"`).exec(stderr)?.[1] ?? NaN);
	const [i, tp, lra, threshold, offset] = ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"].map(measured);
	if ([i, tp, lra, threshold, offset].some(Number.isNaN)) return "anull"; // Silence has no loudness to change.
	return `${target}:measured_I=${i}:measured_TP=${tp}:measured_LRA=${lra}:measured_thresh=${threshold}:offset=${offset}:linear=true`;
}

export const thumbnail = (source: string, at: number): Promise<string> =>
	cached(source, `thumbnail ${at}`, "jpg", ["-ss", String(at), "-i", source, "-frames:v", "1", "-vf", "scale=224:-2", "-update", "1"], false);

/** Loudness from 0 to 1, ten times a second, for drawing the waveform. */
export async function peaks(file: string): Promise<number[]> {
	const { stdout } = await ffmpeg(["-v", "error", "-i", file, "-map", "0:a:0?", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "-"], "now");
	const perPeak = SAMPLE_RATE / PEAKS_PER_SECOND;
	const result: number[] = [];
	for (let sample = 0; sample < Math.floor(stdout.length / 2); sample += perPeak) {
		let highest = 0;
		for (let i = sample; i < Math.min(sample + perPeak, Math.floor(stdout.length / 2)); i++) {
			highest = Math.max(highest, Math.abs(stdout.readInt16LE(i * 2)));
		}
		result.push(Math.round((highest / 32768) * 100) / 100);
	}
	return result;
}

type Info = { hasVideo: boolean; length: number | null; startsAt: number; playable: boolean; playableSound: boolean; tracks: number };
const inspected = new Map<string, Info>();

const seconds = ([, hours, minutes, rest]: string[]): number => Number(hours) * 3600 + Number(minutes) * 60 + Number(rest);

/** Finds the length of a recording that was cut off by reading it to the end, which can take a while. */
async function measure(source: string): Promise<number | null> {
	const { stderr } = await ffmpeg(["-i", source, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], "now");
	const last = [...stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
	return last ? seconds(last) : null;
}

/** Reads the length and format. The length is null while OBS is still writing the file. */
async function inspect(source: string): Promise<Info> {
	const { size, mtimeMs } = statSync(source);
	const key = [source, size, mtimeMs].join("\0");
	let info = inspected.get(key);
	if (!info) {
		const { stderr } = await ffmpeg(["-i", source], "now");
		const length = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
		const hasVideo = /Video: /.test(stderr);
		const stillRecording = Date.now() - mtimeMs < RECORDING_MS;
		info = {
			hasVideo,
			length: length ? seconds(length) : hasVideo && !stillRecording ? await measure(source) : null,
			startsAt: Number(/Duration:.*start: (-?[\d.]+)/.exec(stderr)?.[1] ?? 0),
			playable: /Video: (h264|av1|vp9)\b[^\n]*\byuv(j)?420p\b/.test(stderr),
			tracks: stderr.match(/Stream #\S+ Audio: |: Audio: /g)?.length ?? 0,
			playableSound: /Audio: (aac|opus|mp3)\b/.test(stderr),
		};
		inspected.set(key, info);
	}
	return info;
}

export const hasVideo = async (source: string): Promise<boolean> => (await inspect(source)).hasVideo;

export const lengthAndTracks = async (source: string): Promise<{ length: number | null; tracks: number }> => {
	const { length, tracks } = await inspect(source);
	return { length, tracks };
};
