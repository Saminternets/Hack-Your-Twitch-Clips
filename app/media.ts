import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, type Stats, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const CACHE = join(tmpdir(), "hack-your-twitch-clips");
const CACHE_MS = 7 * 86_400_000;
const CACHE_BYTES = 5e9;
/** Previews this new may still be open in the page. */
const IN_USE_MS = 10 * 60_000;
const MAX_JOBS = 2;
/** A file changed this recently may still be recording, and reading all of it would slow the stream. */
const RECORDING_MS = 30_000;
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
		if (age > CACHE_MS || (total > CACHE_BYTES && age > IN_USE_MS)) rmSync(file, { force: true });
	}
}
const pick = (stats?: Stats) => ({ size: stats?.size ?? 0, changed: stats?.mtimeMs ?? 0 });

const waiting: (() => void)[] = [];
let running = 0;

/** Runs ffmpeg, a couple of jobs at a time. Urgent jobs go to the front of the line. */
async function ffmpeg(args: string[], urgent = false): Promise<{ stdout: Buffer; stderr: string; code: number | null }> {
	if (running >= MAX_JOBS) await new Promise<void>((go) => (urgent ? waiting.unshift(go) : waiting.push(go)));
	else running++;
	try {
		return await new Promise((resolve, reject) => {
			const child = spawn(FFMPEG, ["-nostdin", "-hide_banner", ...args], { windowsHide: true });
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
		const next = waiting.shift();
		if (next) next();
		else running--;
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
			const { code, stderr } = await ffmpeg(["-v", "error", "-y", ...args, partial], urgent);
			if (code !== 0 || !existsSync(partial)) throw new Error(`ffmpeg could not read the video. ${stderr.trim().split("\n").at(-1) ?? ""}`);
			renameSync(partial, file);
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
	return /^[0-9a-f]{32}\.mp4$/.test(name) && existsSync(file) ? touch(file) : null;
}

async function keyframeBefore(source: string, seconds: number): Promise<number> {
	if (seconds <= 0) return 0;
	const { stdout } = await ffmpeg(["-v", "error", "-ss", String(seconds), "-copyts", "-i", source, "-map", "0:v:0", "-c", "copy", "-frames:v", "1", "-f", "framecrc", "-"], true);
	const text = stdout.toString();
	const base = /#tb 0: (\d+)\/(\d+)/.exec(text);
	const packet = /^0,\s*-?\d+,\s*(-?\d+),/m.exec(text);
	if (!base || !packet) return 0;
	const { startsAt } = await inspect(source);
	return Math.max(0, (Number(packet[1]) * Number(base[1])) / Number(base[2]) - startsAt);
}

/** Cuts a full-quality clip exactly at the chosen times, with every audio track kept separate. */
export async function saveClip(source: string, start: number, end: number, folder: string, name: string): Promise<string> {
	const { length } = await inspect(source);
	if (length !== null && start >= length) throw new RangeError("That is past the end of the video.");
	mkdirSync(folder, { recursive: true });
	const partial = join(folder, `${name}.${randomUUID().slice(0, 8)}.partial.mp4`);
	try {
		const { code, stderr } = await ffmpeg([
			"-v", "error", "-y", "-ss", String(start), "-i", source, "-t", String(end - start),
			"-map", "0:v:0", "-map", "0:a?",
			"-c:v", "libx264", "-preset", "superfast", "-crf", "18", "-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", partial,
		], true);
		if (code !== 0) throw new Error(`ffmpeg could not cut the clip. ${stderr.trim().split("\n").at(-1) ?? ""}`);
		if (!(await inspect(partial)).length) throw new Error("There is no video at those times.");
		let file = join(folder, `${name}.mp4`);
		for (let copy = 2; existsSync(file); copy++) file = join(folder, `${name} (${copy}).mp4`);
		renameSync(partial, file);
		return file;
	} finally {
		rmSync(partial, { force: true });
	}
}

export const thumbnail = (source: string, at: number): Promise<string> =>
	cached(source, `thumbnail ${at}`, "jpg", ["-ss", String(at), "-i", source, "-frames:v", "1", "-vf", "scale=224:-2", "-update", "1"], false);

/** Loudness from 0 to 1, ten times a second, for drawing the waveform. */
export async function peaks(file: string): Promise<number[]> {
	const { stdout } = await ffmpeg(["-v", "error", "-i", file, "-map", "0:a:0?", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "-"], true);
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

type Info = { hasVideo: boolean; length: number | null; startsAt: number; playable: boolean; playableSound: boolean };
const inspected = new Map<string, Info>();

const seconds = ([, hours, minutes, rest]: string[]): number => Number(hours) * 3600 + Number(minutes) * 60 + Number(rest);

/** Finds the length of a recording that was cut off by reading it to the end, which can take a while. */
async function measure(source: string): Promise<number | null> {
	const { stderr } = await ffmpeg(["-i", source, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], true);
	const last = [...stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
	return last ? seconds(last) : null;
}

/** Reads the length and format. The length is null while OBS is still writing the file. */
async function inspect(source: string): Promise<Info> {
	const { size, mtimeMs } = statSync(source);
	const key = [source, size, mtimeMs].join("\0");
	let info = inspected.get(key);
	if (!info) {
		const { stderr } = await ffmpeg(["-i", source], true);
		const length = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
		const hasVideo = /Video: /.test(stderr);
		const stillRecording = Date.now() - mtimeMs < RECORDING_MS;
		info = {
			hasVideo,
			length: length ? seconds(length) : hasVideo && !stillRecording ? await measure(source) : null,
			startsAt: Number(/Duration:.*start: (-?[\d.]+)/.exec(stderr)?.[1] ?? 0),
			playable: /Video: (h264|av1|vp9)\b[^\n]*\byuv(j)?420p\b/.test(stderr),
			playableSound: /Audio: (aac|opus|mp3)\b/.test(stderr),
		};
		inspected.set(key, info);
	}
	return info;
}

export const hasVideo = async (source: string): Promise<boolean> => (await inspect(source)).hasVideo;

export const duration = async (source: string): Promise<number | null> => (await inspect(source)).length;
