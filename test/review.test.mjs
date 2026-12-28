// Runs the review page's server on a short generated recording. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const folder = mkdtempSync(join(tmpdir(), "review-"));
const video = join(folder, "stream.mkv");
const clipFolder = join(folder, "My clips");
const port = 40_000 + Math.floor(Math.random() * 9000);
const origin = `http://127.0.0.1:${port}`;

const write = (id, entries) => writeFileSync(join(folder, `${id}.jsonl`), entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
const mark = (label, seconds) => ({ type: "mark", at: "2026-01-31T20:00:00.000Z", label, ms: seconds * 1000 });
const start = { type: "start", at: "2026-01-31T20:00:00.000Z", recordDirectory: folder, path: video };
const call = async (path, method = "GET", data, headers = { origin }) => {
	const response = await fetch(`${origin}/api/${path}`, { method, headers, body: data && JSON.stringify(data) });
	return { status: response.status, body: await response.json() };
};
const probe = (file) => execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file]).toString();

let server;
after(() => server?.kill());
before(async () => {
	// Two audio tracks, and keyframes 10 seconds apart as OBS can make them.
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30", "-f", "lavfi", "-i", "sine", "-f", "lavfi", "-i", "sine=f=900", "-map", "0", "-map", "1", "-map", "2", "-t", "100", "-c:v", "libx264", "-preset", "ultrafast", "-g", "300", video]);
	server = spawn(process.execPath, ["app/main.ts"], {
		env: { ...process.env, STREAM_CLIPPER_DIR: folder, PORT: String(port) },
		stdio: ["ignore", "pipe", "inherit"],
	});
	await Promise.race([once(server.stdout, "data"), once(server, "exit").then(() => assert.fail("The server stopped"))]);
	await call("settings", "PUT", { clipFolder, openWhenFinished: true });
});

test("presses become rough clips, and ones that overlap are joined", async () => {
	write("a", [start, mark("Funny", 40), mark("Big play", 55), mark("Story", 1000), mark("Mark", 5000)]);
	const { body } = await call("recordings/a");
	assert.deepEqual(body.clips.map((c) => [c.labels, c.start, c.end]), [
		[["Funny", "Big play"], 10, 65],
		[["Story"], 910, 1010],
		[["Mark"], 4970, 5010],
	]);
	assert.equal(body.parts[0].length, 100);
});

test("a press after OBS split the recording points into the second file", async () => {
	write("split", [start, { type: "file", at: start.at, path: "second.mkv", ms: 60_000 }, mark("Funny", 100)]);
	const [clip] = (await call("recordings/split")).body.clips;
	assert.deepEqual([clip.part, clip.presses, clip.start], [1, [40], 10]);
});

test("nothing is saved until asked, then the clip is exact and keeps every audio track", async () => {
	write("save", [start, mark("Big play", 40)]);
	const { body: preview } = await call("recordings/save/parts/0/preview?from=5&to=70");
	const close = (value, expected) => assert.ok(Math.abs(value - expected) < 0.1, `${value} should be close to ${expected}`);
	close(preview.from, 0); // The preview begins on the keyframe before.
	close(preview.to, 70);
	assert.ok(Math.abs(preview.peaks.length - 700) <= 2);
	close((await call("recordings/save/parts/0/preview?from=25&to=70")).body.from, 20);
	assert.equal((await call("recordings/save/parts/0/preview?from=120&to=130")).status, 400);
	const range = await fetch(origin + preview.video, { headers: { range: "bytes=0-99" } });
	assert.deepEqual([range.status, (await range.arrayBuffer()).byteLength], [206, 100]);
	assert.deepEqual(readdirSync(clipFolder), []);

	const { body: clip } = await call("recordings/save/clips/1/save", "POST", { start: 33.5, end: 46 });
	assert.equal(clip.status, "saved");
	assert.match(clip.file, /2026-0[12]-\d\d Big play 0-00-40\.mp4$/);
	const { streams, format } = JSON.parse(probe(clip.file));
	assert.deepEqual(streams.map((s) => s.codec_type), ["video", "audio", "audio"]);
	close(format.duration, 12.5);

	await call("recordings/save/clips/1/save", "POST", { start: 33, end: 46 });
	assert.equal(readdirSync(clipFolder).length, 2, "saving again must not replace the first file");
});

test("a clip can be added where there was no press, and changes are remembered", async () => {
	write("add", [start]);
	const { body: added } = await call("recordings/add/parts/0/clips", "POST", { start: 10, end: 20 });
	await call(`recordings/add/clips/${added.id}`, "PUT", { start: 12, end: 20, status: "skipped", label: "Funny" });
	const [clip] = (await call("recordings/add")).body.clips;
	assert.deepEqual([clip.start, clip.status, clip.labels], [12, "skipped", ["Funny"]]);
});

test("a recording that moved can be pointed to again", async () => {
	write("moved", [{ ...start, path: "/gone/stream.mkv" }, mark("Funny", 40)]);
	assert.equal((await call("recordings/moved")).body.parts[0].found, false);
	assert.equal((await call("recordings/moved/parts/0/preview")).status, 404);
	assert.equal((await call("recordings/moved/parts/0", "PUT", { path: "/also/gone.mkv" })).status, 400);
	assert.equal((await call("recordings/moved/parts/0", "PUT", { path: `"${video}"` })).body.parts[0].found, true);
});

test("other websites and odd addresses are refused", async () => {
	const settings = { clipFolder: join(folder, "Elsewhere") };
	assert.equal((await call("settings", "PUT", settings, { origin: "https://example.com" })).status, 403);
	assert.equal((await call("settings", "PUT", settings, {})).status, 403);
	assert.equal(existsSync(settings.clipFolder), false);
	assert.equal((await call("recordings/..%2Fa")).status, 404);
	assert.equal((await fetch(`${origin}/..%2f..%2fpackage.json`)).status, 404);
	assert.equal((await call("recordings/a/clips/1", "PUT", { start: 9, end: 3, status: "new" })).status, 400);
});
