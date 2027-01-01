// Shared by the review page's tests: generated videos and a running server. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer";

/** Makes a video with two audio tracks and keyframes 10 seconds apart, as OBS can. */
export function makeVideo(file, seconds) {
	execFileSync("ffmpeg", [
		"-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30", "-f", "lavfi", "-i", "sine", "-f", "lavfi", "-i", "sine=f=900",
		"-map", "0", "-map", "1", "-map", "2", "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "300", file,
	]);
}

/** Makes a video with a red facecam at the bottom left of a blue game, and tracks for everything, mic and game. */
export function makeStream(file, seconds) {
	// The mic is a low tone from 5 to 10 seconds in every 20. The game is a steady high tone.
	const graph = [
		"[0][1]overlay=20:240[video]",
		"[2]volume='between(mod(t,20),5,10)':eval=frame,asplit[mic][mic2]",
		"[3]asplit[game][game2]",
		"[mic2][game2]amix=2[all]",
	];
	execFileSync("ffmpeg", [
		"-v", "error", "-y", "-f", "lavfi", "-i", "color=blue:s=640x360:r=30", "-f", "lavfi", "-i", "color=red:s=160x100:r=30",
		"-f", "lavfi", "-i", "sine=200:r=48000", "-f", "lavfi", "-i", "sine=3000:r=48000", "-filter_complex", graph.join(";"),
		"-map", "[video]", "-map", "[all]", "-map", "[mic]", "-map", "[game]", "-t", String(seconds),
		"-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "300", "-c:a", "aac", file,
	]);
}

export const launchChrome = () => puppeteer.launch({ args: process.env.CI || process.getuid?.() === 0 ? ["--no-sandbox"] : [] });

export const mark = (label, seconds) => ({ type: "mark", at: "2026-01-31T20:00:00.000Z", label, ms: seconds * 1000 });
export const start = (path) => ({ type: "start", at: "2026-01-31T20:00:00.000Z", recordDirectory: null, path });
export const writeMarkers = (folder, id, entries) =>
	writeFileSync(join(folder, `${id}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));

/** Starts the review page's server on a folder of marker files. */
export async function startReview(folder, port = 40_000 + Math.floor(Math.random() * 9000), environment = {}) {
	const server = spawn(process.execPath, ["app/main.ts"], {
		env: { ...process.env, STREAM_CLIPPER_DIR: folder, PORT: String(port), ...environment },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const [output] = await Promise.race([
		once(server.stdout, "data"),
		once(server, "exit").then(() => assert.fail("The server stopped")),
	]);
	const origin = /http:\/\/[\d.:]+\d/.exec(String(output))[0];
	const call = async (path, method = "GET", data, headers = { origin }) => {
		const response = await fetch(`${origin}/api/${path}`, { method, headers, body: data && JSON.stringify(data) });
		return { status: response.status, body: await response.json() };
	};
	return { origin, call, pid: server.pid, stop: () => server.kill() };
}
