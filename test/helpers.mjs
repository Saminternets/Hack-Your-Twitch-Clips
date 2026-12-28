// Shared by the review page's tests: generated videos and a running server. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** Makes a video with two audio tracks and keyframes 10 seconds apart, as OBS can. */
export function makeVideo(file, seconds) {
	execFileSync("ffmpeg", [
		"-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30", "-f", "lavfi", "-i", "sine", "-f", "lavfi", "-i", "sine=f=900",
		"-map", "0", "-map", "1", "-map", "2", "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "300", file,
	]);
}

export const mark = (label, seconds) => ({ type: "mark", at: "2026-01-31T20:00:00.000Z", label, ms: seconds * 1000 });
export const start = (path) => ({ type: "start", at: "2026-01-31T20:00:00.000Z", recordDirectory: null, path });
export const writeMarkers = (folder, id, entries) =>
	writeFileSync(join(folder, `${id}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));

/** Starts the review page's server on a folder of marker files. */
export async function startReview(folder, port = 40_000 + Math.floor(Math.random() * 9000)) {
	const server = spawn(process.execPath, ["app/main.ts"], {
		env: { ...process.env, STREAM_CLIPPER_DIR: folder, PORT: String(port) },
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
