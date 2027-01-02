import { type ChildProcess, fork } from "node:child_process";
import { statSync } from "node:fs";
import { constants, setPriority } from "node:os";
import type { Answer, Task } from "./listener.ts";
import { FFMPEG, lengthAndTracks, RECORDING_MS } from "./media.ts";
import { findMoments, type Heard, STRETCH_SECONDS, tighten } from "./moments.ts";
import { BadRequest, load, readChat, readFound, readHeard, readSettings, saveFound, saveHeard } from "./recordings.ts";

// Looks for good moments in finished recordings, one at a time, in a process of its own.

/** Raised when better results are worth listening to a recording again. */
const VERSION = 2;

export type Finding =
	| { state: "off" | "recording" | "waiting" | "done" }
	| { state: "listening"; share: number }
	| { state: "failed"; error: string };

const busy = new Map<string, Finding>();
let queue = Promise.resolve();

/** Says how far the search in a recording is, and begins it if that hasn't happened. */
export function find(id: string): Finding {
	const now = busy.get(id);
	if (now) return now;
	if (readSettings().find === "off") return { state: "off" };
	const waiting = partsToHear(id);
	if (waiting === "recording") return { state: "recording" };
	if (!waiting.length) return { state: "done" };
	const begun: Finding = { state: "waiting" };
	busy.set(id, begun);
	queue = queue.then(async () => {
		try {
			for (const [turn, part] of waiting.entries()) {
				const share = (ofPart: number) => busy.set(id, { state: "listening", share: (turn + ofPart) / waiting.length });
				share(0);
				await hearPart(id, part, share);
			}
			busy.delete(id);
		} catch (error) {
			// Stays until the clipper restarts, so a file that can't be read isn't tried over and over.
			busy.set(id, { state: "failed", error: error instanceof Error ? error.message : String(error) });
		}
	});
	return begun;
}

/** The video files of a recording that were not listened to yet. */
function partsToHear(id: string): number[] | "recording" {
	const parts = load(id)?.parts ?? [];
	const found = readFound(id);
	const waiting = parts.flatMap(({ path, found: isThere }, part) => {
		if (!path || !isThere) return [];
		const { size, mtimeMs } = statSync(path);
		const done = found[part];
		return done?.version === VERSION && done.size === size ? [] : [{ part, mtimeMs }];
	});
	const isRecording = !load(id)?.finished && waiting.some(({ mtimeMs }) => Date.now() - mtimeMs < RECORDING_MS);
	return isRecording ? "recording" : waiting.map(({ part }) => part);
}

async function hearPart(id: string, part: number, onShare: (share: number) => void): Promise<void> {
	const source = load(id)?.parts[part]?.path;
	if (!source) return;
	const { size } = statSync(source);
	const { length, tracks } = await lengthAndTracks(source);
	const heard: Heard = tracks
		? await listen({ ffmpeg: FFMPEG, source, tracks: tracksToHear(tracks) }, (seconds) => onShare(length ? Math.min(1, seconds / length) : 0))
		: { laugh: [], shout: [], speech: [], level: [] };
	saveHeard(id, part, heard);
	saveFound(id, part, { version: VERSION, size, seconds: heard.laugh.length * STRETCH_SECONDS, moments: findMoments(heard, readChat(id, part)) });
}

/** The mic on its own is clearest, and the first track has everyone else, as OBS puts everything there. */
function tracksToHear(tracks: number): number[] {
	const { roles } = readSettings().short;
	const mic = Array.isArray(roles) ? roles.indexOf("mic") : -1;
	return mic > 0 && mic < tracks ? [mic, 0] : [0];
}

function listen(task: Task, onProgress: (seconds: number) => void): Promise<Heard> {
	return new Promise((done, failed) => {
		const isBuilt = !import.meta.url.endsWith(".ts");
		const child: ChildProcess = fork(new URL(isBuilt ? "./listener.cjs" : "./listener.ts", import.meta.url), { execArgv: [], stdio: "ignore", windowsHide: true });
		try {
			// Games and OBS go first. ffmpeg gets the same priority, because the listener starts it.
			if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
		} catch {
			// Then it runs like everything else.
		}
		child.on("message", (answer: Answer) => {
			if ("seconds" in answer) onProgress(answer.seconds);
			else if ("heard" in answer) done(answer.heard);
			else failed(new Error(answer.missing ? "ffmpeg is not installed." : answer.error));
		});
		child.on("error", failed);
		// This comes after every message, which "exit" may not.
		child.on("disconnect", () => failed(new Error("Listening to the recording stopped early.")));
		child.send(task);
	});
}

/** Suggests a tighter start and end for a clip. */
export function suggestTimes(id: string, part: number, { start, end }: { start: number; end: number }): { start: number; end: number } {
	const heard = readHeard(id, part);
	if (!heard) {
		const { state } = find(id);
		throw new BadRequest(
			state === "off" ? "Turn on finding moments in the settings first, so the clipper listens to the recording."
			: state === "waiting" || state === "listening" ? "The clipper is still listening to this recording. Try again when it is done."
			: "The clipper could not listen to this recording, so it has no better times.",
		);
	}
	return tighten(heard, readChat(id, part), start, end);
}
