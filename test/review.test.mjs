// Runs the review page's server on a short generated recording. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { makeVideo, mark, start as startAt, startReview, writeMarkers } from "./helpers.mjs";

const folder = mkdtempSync(join(tmpdir(), "review-"));
const video = join(folder, "stream.mkv");
const clipFolder = join(folder, "My clips");
const start = startAt(video);
const write = (id, entries) => writeMarkers(folder, id, entries);
const probe = (file) => execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file]).toString();
const close = (value, expected) => assert.ok(Math.abs(value - expected) < 0.1, `${value} should be close to ${expected}`);

let review;
let call;
after(() => review?.stop());
before(async () => {
	makeVideo(video, 100);
	review = await startReview(folder);
	call = review.call;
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
	close(preview.from, 0); // The preview begins on the keyframe before.
	close(preview.to, 70);
	assert.ok(Math.abs(preview.peaks.length - 700) <= 2);
	close((await call("recordings/save/parts/0/preview?from=25&to=70")).body.from, 20);
	assert.equal((await call("recordings/save/parts/0/preview?from=120&to=130")).status, 400);
	const range = await fetch(review.origin + preview.video, { headers: { range: "bytes=0-99" } });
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
	assert.equal((await fetch(`${review.origin}/..%2f..%2fpackage.json`)).status, 404);
	assert.equal((await call("recordings/a/clips/1", "PUT", { start: 9, end: 3, status: "new" })).status, 400);
});

test("a press made after a clip was decided on becomes a clip of its own", async () => {
	write("late", [start, mark("Funny", 40), mark("Funny", 45)]);
	const [clip] = (await call("recordings/late")).body.clips;
	await call(`recordings/late/clips/${clip.id}`, "PUT", { ...clip, status: "skipped" });
	write("late", [start, mark("Funny", 40), mark("Funny", 45), mark("Big play", 50)]);
	const { clips } = (await call("recordings/late")).body;
	assert.deepEqual(clips.map((c) => [c.labels, c.presses, c.status]), [
		[["Funny"], [40, 45], "skipped"],
		[["Big play"], [50], "new"],
	]);
});

test("a clip changed while it saves keeps the change and isn't marked as saved", async () => {
	write("changed", [start, mark("Funny", 40)]);
	const saving = call("recordings/changed/clips/1/save", "POST", { start: 10, end: 50 });
	await call("recordings/changed/clips/1", "PUT", { start: 10, end: 55, status: "new" });
	await saving;
	const [clip] = (await call("recordings/changed")).body.clips;
	assert.deepEqual([clip.end, clip.status, existsSync(clip.file)], [55, "new", true]);
});

test("a clip opens while others are still being saved", async () => {
	write("busy", [start, mark("Funny", 40)]);
	let done = 0;
	const saving = [0, 1, 2].map((i) => call("recordings/busy/clips/1/save", "POST", { start: i, end: 99 }).then(() => done++));
	assert.equal((await call("recordings/busy/parts/0/preview?from=41&to=63")).status, 200);
	assert.equal(done, 0, "the preview came before any save was finished");
	await Promise.all(saving);
});

test("the folder with the videos can be opened", { skip: process.platform !== "linux" }, async () => {
	const programs = join(folder, "programs");
	mkdirSync(programs);
	writeFileSync(join(programs, "xdg-open"), `#!/bin/sh\nprintf %s "$1" > "${join(programs, "opened")}"\n`, { mode: 0o755 });
	const other = await startReview(folder, undefined, { PATH: `${programs}:${process.env.PATH}` });
	try {
		assert.equal((await other.call("folder/shorts", "POST")).status, 404, "there are no Shorts yet");
		assert.equal((await other.call("folder/clips", "POST")).status, 200);
		for (let i = 0; i < 50 && !existsSync(join(programs, "opened")); i++) await new Promise((go) => setTimeout(go, 100));
		await new Promise((go) => setTimeout(go, 100));
		assert.equal(readFileSync(join(programs, "opened"), "utf8"), clipFolder);
	} finally {
		other.stop();
	}
});

test("clips stay inside the video, and nothing past its end is saved", async () => {
	write("end", [start, mark("Funny", 97), mark("Funny", 500)]);
	const { clips } = (await call("recordings/end")).body;
	close(clips[0].end, 100);
	const before = readdirSync(clipFolder).length;
	assert.equal((await call(`recordings/end/clips/${clips[1].id}/save`, "POST", { start: 470, end: 510 })).status, 400);
	assert.equal(readdirSync(clipFolder).length, before);
});

test("the whole of a recording that was cut off can be reached", async () => {
	// OBS writes the length when a recording ends. Blank it out, as if OBS had crashed first.
	const cutOff = join(folder, "cut-off.mkv");
	const bytes = readFileSync(video);
	const length = bytes.indexOf(Buffer.from([0x44, 0x89, 0x88]));
	bytes.set([0xec, 0x89], length);
	writeFileSync(cutOff, bytes.subarray(0, bytes.length * 0.95));
	assert.equal(JSON.parse(probe(cutOff)).format.duration, undefined);
	utimesSync(cutOff, new Date(0), new Date(0));
	write("crash", [startAt(cutOff)]);
	const { length: found } = (await call("recordings/crash")).body.parts[0];
	assert.ok(found > 85 && found < 100, `${found} should be close to 95`);
	close((await call("recordings/crash/parts/0/preview?from=75&to=95")).body.from, 70);
});

test("a folder or a file that isn't video can't stand in for a recording", async () => {
	write("wrong", [startAt("/gone.mkv")]);
	const text = join(folder, "notes.txt");
	writeFileSync(text, "Not a video");
	assert.equal((await call("recordings/wrong/parts/0", "PUT", { path: folder })).status, 400);
	assert.equal((await call("recordings/wrong/parts/0", "PUT", { path: text })).status, 400);
	assert.equal(existsSync(join(folder, "wrong.review.json")), false);
});

test("the next port is used when the first one is taken", async () => {
	const other = createServer();
	await new Promise((ready) => other.listen(0, "127.0.0.1", ready));
	const { port } = other.address();
	const second = await startReview(folder, port);
	assert.notEqual(second.origin, `http://127.0.0.1:${port}`);
	assert.equal((await second.call("settings")).status, 200);
	second.stop();
	other.close();
});

test("videos are closed when the browser drops a request", { skip: process.platform !== "linux" }, async () => {
	const { body } = await call("recordings/a/parts/0/preview?from=0&to=100");
	const openFiles = () => execFileSync("sh", ["-c", `ls -l /proc/${review.pid}/fd | grep -c "\\.mp4" || true`]).toString().trim();
	for (let i = 0; i < 10; i++) {
		const dropped = new AbortController();
		const response = await fetch(review.origin + body.video, { signal: dropped.signal });
		await response.body.getReader().read();
		dropped.abort();
	}
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(openFiles(), "0");
});
