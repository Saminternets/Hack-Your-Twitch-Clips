// Listens to one video file in a process of its own, so that it can run at low priority
// and never holds up the Stream Deck buttons. finder.ts starts it.
import { spawn } from "node:child_process";
import { loadHearing, RATE, REACH, recognize, SOUNDS, STRETCH } from "./hearing.ts";
import { type Heard, LEVEL_SECONDS } from "./moments.ts";

export type Task = { ffmpeg: string; source: string; tracks: number[] };
export type Answer = { seconds: number } | { heard: Heard } | { error: string; missing?: boolean };

const BATCH = 16;
const LEVEL_STEP = LEVEL_SECONDS * RATE;
/** Quieter than this, in decibels, there is nothing to recognize. */
const SILENCE = -60;
const groups = {
	laugh: ["laughter", "giggle", "snicker", "belly laugh", "chuckle"],
	shout: ["shout", "bellow", "whoop", "yell", "scream", "gasp", "cheering"],
	speech: ["speech"],
} satisfies Record<string, (typeof SOUNDS)[number][]>;
const indexes = Object.entries(groups).map(([name, sounds]) => [name as keyof typeof groups, sounds.map((sound) => SOUNDS.indexOf(sound))] as const);

async function listenTo({ ffmpeg, source, tracks }: Task, onProgress: (seconds: number) => void): Promise<Heard> {
	await loadHearing();
	const heard: Heard = { laugh: [], shout: [], speech: [], level: [] };
	const channels = tracks.length;
	const inStep = tracks.map((track, i) => `[0:a:${track}]aresample=${RATE}:async=1:first_pts=0,aformat=sample_fmts=flt:channel_layouts=mono[t${i}]`);
	const graph = [...inStep, `${tracks.map((_, i) => `[t${i}]`).join("")}${channels > 1 ? `amerge=inputs=${channels}` : "anull"}[out]`].join(";");
	const child = spawn(ffmpeg, ["-nostdin", "-hide_banner", "-v", "error", "-vn", "-i", source, "-filter_complex", graph, "-map", "[out]", "-f", "f32le", "-"], {
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let problem = "";
	child.stderr.on("data", (text: Buffer) => (problem = (problem + text).slice(-2000)));
	const closed = new Promise<number | null>((done, failed) => {
		child.on("error", failed);
		child.on("close", done);
	});
	closed.catch(() => {});

	// Each track's samples, from the last stretch that isn't finished yet.
	const size = BATCH * STRETCH + REACH;
	const waiting = tracks.map(() => new Float32Array(size));
	let filled = 0;
	const hear = (stretches: number) => {
		const scores = waiting.map((samples) => {
			const starts = Array.from({ length: stretches }, (_, i) => i * STRETCH);
			const audible = starts.filter((from) => loudness(samples, from, STRETCH) > SILENCE);
			const results = audible.length ? recognize(samples, audible) : [];
			return starts.map((from) => results[audible.indexOf(from)]);
		});
		for (let i = 0; i < stretches; i++) {
			for (const [name, sounds] of indexes) {
				const most = Math.max(0, ...scores.flatMap((track) => (track[i] ? sounds.map((sound) => track[i]![sound]!) : [])));
				heard[name].push(Math.round(most * 1000) / 1000);
			}
		}
		// Loudness comes from the first track, which is the mic where there is one.
		const used = stretches * STRETCH;
		while ((heard.level.length + 1) * LEVEL_STEP <= heard.laugh.length * STRETCH) {
			const from = heard.level.length * LEVEL_STEP - (heard.laugh.length * STRETCH - used);
			heard.level.push(Math.round(from < 0 ? carried(from) : loudness(waiting[0]!, from, LEVEL_STEP)));
		}
		tail = waiting[0]!.slice(used - LEVEL_STEP, used);
		for (const samples of waiting) samples.copyWithin(0, used, filled);
		filled -= used;
		onProgress(heard.laugh.length * (STRETCH / RATE));
	};
	/** A step of loudness that began in the samples before these. */
	let tail = new Float32Array(LEVEL_STEP);
	const carried = (from: number) => {
		const joined = new Float32Array(LEVEL_STEP);
		joined.set(tail.subarray(LEVEL_STEP + from));
		joined.set(waiting[0]!.subarray(0, LEVEL_STEP + from), -from);
		return loudness(joined, 0, LEVEL_STEP);
	};

	let rest: Buffer = Buffer.alloc(0);
	for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
		const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
		const frame = 4 * channels;
		const frames = Math.floor(data.length / frame);
		const samples = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + frames * frame));
		for (let from = 0; from < frames; ) {
			const count = Math.min(size - filled, frames - from);
			waiting.forEach((track, channel) => {
				for (let i = 0; i < count; i++) track[filled + i] = samples[(from + i) * channels + channel]!;
			});
			from += count;
			filled += count;
			if (filled === size) hear(BATCH);
		}
		rest = data.subarray(frames * frame);
	}
	const code = await closed;
	// A recording that was cut off still has sound worth hearing up to there.
	if (code !== 0 && !heard.laugh.length) throw new Error(problem.trim().split("\n").at(-1) || "ffmpeg could not read the sound.");
	for (const samples of waiting) samples.fill(0, filled);
	const left = Math.min(BATCH, Math.ceil(filled / STRETCH));
	if (left) hear(left);
	return heard;
}

/** In decibels below the loudest there can be. */
function loudness(samples: Float32Array, from: number, count: number): number {
	let sum = 0;
	for (let i = from; i < from + count; i++) sum += samples[i]! ** 2;
	return Math.max(-90, 10 * Math.log10(sum / count + 1e-9));
}

const send = (answer: Answer, done = () => {}) => process.send?.(answer, undefined, undefined, done);
// Without the clipper there is nobody to tell.
process.on("disconnect", () => process.exit());
process.once("message", (task: Task) => {
	let told = 0;
	listenTo(task, (seconds) => {
		if (performance.now() - told < 500) return;
		told = performance.now();
		send({ seconds });
	}).then(
		(heard) => send({ heard }, () => process.exit()),
		(error: NodeJS.ErrnoException) => send({ error: error.message, missing: error.code === "ENOENT" }, () => process.exit()),
	);
});
