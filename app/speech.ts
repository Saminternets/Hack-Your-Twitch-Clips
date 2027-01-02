import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { defaultDirectory } from "../src/markers.ts";
import { ffmpeg, sound } from "./media.ts";

/** Whisper for English, small enough to download once and good enough to need few corrections. */
const MODEL = {
	name: "ggml-small.en-q5_1.bin",
	url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin",
	sha1: "20f54878d608f94e4a8ee3ae56016571d47cba34",
};
/** Another model for whisper.cpp can be used instead, such as one for another language. */
const OTHER_MODEL = process.env.SPEECH_MODEL_URL;
const url = OTHER_MODEL ?? MODEL.url;
const name = OTHER_MODEL ? `other-${createHash("sha1").update(OTHER_MODEL).digest("hex").slice(0, 12)}.bin` : MODEL.name;
const folder = join(dirname(defaultDirectory()), "speech");
const file = join(folder, name);

const RATE = 16_000;
/** Speech is found by its loudness in steps this long, in samples. */
const STEP = RATE / 50;
const QUIETEST_SPEECH = 0.004;
/** Compared to the loud parts of the track. */
const SPEECH = 0.1;
/** Speech stands out this much from the steady hiss of a mic. */
const ABOVE_NOISE = 2.5;
/** Seconds of quiet that end a stretch, seconds kept around one, and seconds of silence put between two. */
const PAUSE = 0.6;
const AROUND = 0.2;
const BETWEEN = 0.4;

export type Word = { start: number; end: number; text: string };

let download: Promise<void> | null = null;
let received = 0;
let total = 0;

export const speechStatus = () => ({ ready: existsSync(file), downloading: download !== null, share: total ? received / total : 0 });

/** Downloads the speech model the first time. It is checked, and gets its name only when it is complete. */
function getModel(): Promise<void> {
	if (existsSync(file)) return Promise.resolve();
	download ??= (async () => {
		const partial = `${file}.partial`;
		try {
			received = total = 0;
			mkdirSync(folder, { recursive: true });
			const response = await fetch(url).catch(() => null);
			if (!response?.ok || !response.body) throw new Error("The speech model could not be downloaded. Check your internet connection and try again.");
			total = Number(response.headers.get("content-length"));
			const hash = createHash("sha1");
			await pipeline(
				response.body,
				async function* (chunks) {
					for await (const chunk of chunks) {
						received += chunk.length;
						hash.update(chunk);
						yield chunk;
					}
				},
				createWriteStream(partial),
			).catch(() => {
				throw new Error("The speech model's download stopped. Check your internet connection and disk space, then try again.");
			});
			if (!OTHER_MODEL && hash.digest("hex") !== MODEL.sha1) throw new Error("The speech model didn't download correctly. Try again.");
			renameSync(partial, file);
		} finally {
			rmSync(partial, { force: true });
			download = null;
		}
	})();
	return download;
}

/** Writes down what is said on one audio track, word by word. Times are in seconds into the recording. */
export async function listen(source: string, track: number, isMic: boolean, from: number, to: number): Promise<Word[]> {
	await getModel();
	const { stdout: samples } = await ffmpeg(["-v", "error", "-i", await sound(source, track, from, to), "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"], "now");
	const spoken = findSpeech(new Int16Array(samples.buffer, samples.byteOffset, Math.floor(samples.length / 2)), isMic);
	if (!spoken.length) return [];

	// In long silences Whisper invents words and gets the times wrong, so it only hears the speech.
	const silence = Buffer.alloc(BETWEEN * RATE * 2);
	const joined = Buffer.concat(spoken.flatMap(({ start, end }) => [samples.subarray(start * STEP * 2, end * STEP * 2), silence]));
	const heard = join(folder, `${randomUUID()}.pcm`);
	try {
		writeFileSync(heard, joined);
		const words = await transcribe(heard, joined.length / 2 / RATE);
		return toRecordingTimes(words, spoken).map(({ start, end, text }) => ({ start: from + start, end: from + end, text }));
	} finally {
		rmSync(heard, { force: true });
	}
}

/** A stretch of speech, in steps. */
type Stretch = { start: number; end: number };

/**
 * Finds where someone is talking, by how loud each step is. On a track that also has the game,
 * speech doesn't have to stand out, so only silence is left out.
 */
export function findSpeech(samples: Int16Array, isMic: boolean): Stretch[] {
	const levels = Array.from({ length: Math.floor(samples.length / STEP) }, (_, i) => {
		let sum = 0;
		for (let s = i * STEP; s < (i + 1) * STEP; s++) sum += (samples[s]! / 32768) ** 2;
		return Math.sqrt(sum / STEP);
	});
	const sorted = levels.toSorted((a, b) => a - b);
	const level = (share: number) => sorted[Math.floor(sorted.length * share)] ?? 0;
	const threshold = Math.max(QUIETEST_SPEECH, level(0.95) * SPEECH, isMic ? level(0.1) * ABOVE_NOISE : 0);
	const steps = (seconds: number) => Math.round((seconds * RATE) / STEP);

	const stretches: Stretch[] = [];
	levels.forEach((level, i) => {
		if (level <= threshold) return;
		const start = Math.max(0, i - steps(AROUND));
		const end = Math.min(levels.length, i + 1 + steps(AROUND));
		const last = stretches.at(-1);
		if (last && start - last.end < steps(PAUSE - 2 * AROUND)) last.end = end;
		else stretches.push({ start, end });
	});
	return stretches;
}

/** Moves words heard in the joined-up speech back to where they were said. */
export function toRecordingTimes(words: Word[], spoken: Stretch[]): Word[] {
	let from = 0;
	const parts = spoken.map(({ start, end }) => {
		const part = { from, to: from + ((end - start) * STEP) / RATE, saidAt: (start * STEP) / RATE };
		from = part.to + BETWEEN;
		return part;
	});
	return words.flatMap(({ start, end, text }) => {
		// A word that seems to begin in the silence between two stretches belongs to the second.
		const part = parts.find(({ to }) => (start + end) / 2 < to && start < to);
		if (!part) return [];
		const move = (seconds: number) => part.saidAt + Math.min(part.to, Math.max(part.from, seconds)) - part.from;
		return [{ start: move(start), end: move(end), text }];
	});
}

async function transcribe(heard: string, length: number): Promise<Word[]> {
	const filter = [
		// The model is named without its folder, because a Windows path would need three layers of escaping.
		`whisper=model=${name}`,
		OTHER_MODEL ? "language=auto" : "language=en",
		`queue=${Math.ceil(length) + 1}`, // Heard in one go, so no word is cut in two.
		"max_len=1", // Words on their own instead of sentences
		"format=json",
		"destination=-",
	].join(":");
	const { code, stdout, stderr } = await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", heard, "-af", filter, "-f", "null", "-"], "speech", folder);
	if (/No such filter: 'whisper'|Option 'max_len' not found|Option not found/.test(stderr)) {
		throw new Error("Captions need a newer ffmpeg. Open Terminal, run: winget upgrade Gyan.FFmpeg, then restart Stream Deck.");
	}
	if (code !== 0) throw new Error(`The captions could not be made. ${stderr.trim().split("\n").at(-1) ?? ""}`);
	return readWords(stdout.toString());
}

/** Reads ffmpeg's lines. Quotes in the text aren't escaped in every version, so this can't be read as JSON. */
export function readWords(output: string): Word[] {
	const words: Word[] = [];
	for (const line of output.split(/\r?\n/)) {
		const match = /^\{"start":(\d+),"end":(\d+),"text":"(.*)","language":"[^"]*"\}$/.exec(line);
		if (!match) continue;
		const text = match[3]!.replace(/\\(["\\/])/g, "$1").trim();
		if (text) words.push({ start: Number(match[1]) / 1000, end: Number(match[2]) / 1000, text });
	}
	return withoutNotes(words);
}

/** Leaves out sounds that aren't speech, such as [Music] or (door closes). */
function withoutNotes(words: Word[]): Word[] {
	let closing = "";
	return words.filter(({ text }) => {
		const opened = closing === "" ? ({ "[": "]", "(": ")", "♪": "♪" }[text[0]!] ?? "") : "";
		if (opened) closing = opened;
		const isNote = closing !== "";
		if (isNote && (opened ? text.slice(1) : text).includes(closing)) closing = "";
		return !isNote && /[\p{L}\p{N}]/u.test(text);
	});
}
