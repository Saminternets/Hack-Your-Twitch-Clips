// Makes captions in Chrome. A stand-in answers for Whisper, so no speech model is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { findSpeech, readWords, toRecordingTimes } from "../app/speech.ts";
import { captionAt, remakeCaptions, toCaptions, wordStarts } from "../app/web/captions.js";
import { launchChrome, makeStream, mark, start, startReview, writeMarkers } from "./helpers.mjs";

const line = (from, to, text) => `{"start":${from},"end":${to},"text":"${text}","language":"en"}\n`;

test("words are read from ffmpeg, with quotes and without sounds", () => {
	const output = line(0, 400, "He") + line(400, 700, 'said "no"') + line(700, 900, "[door") + line(900, 1000, "closes]") + line(1000, 1200, "(sigh)") + line(1300, 1500, 'it\\"s') + line(1500, 1600, "-") + "something else\n";
	assert.deepEqual(readWords(output), [
		{ start: 0, end: 0.4, text: "He" },
		{ start: 0.4, end: 0.7, text: 'said "no"' },
		{ start: 1.3, end: 1.5, text: 'it"s' },
	]);
});

test("only the speech is listened to, and words keep the time they were said", () => {
	// Quiet hiss, with someone talking from 4 to 5 and from 8 to 9 seconds.
	const talks = (seconds) => (seconds >= 4 && seconds < 5) || (seconds >= 8 && seconds < 9);
	const samples = Int16Array.from({ length: 12 * 16_000 }, (_, i) => Math.sin(i / 10) * (talks(i / 16_000) ? 9000 : 60));
	const spoken = findSpeech(samples, true);
	assert.deepEqual(spoken, [{ start: 190, end: 260 }, { start: 390, end: 460 }]); // Steps of 0.02 seconds, with 0.2 around.
	assert.deepEqual(findSpeech(new Int16Array(16_000), true), []);
	// Loud hiss alone isn't speech on a mic, but could be a game with speech in it on a shared track.
	const hiss = samples.map((_, i) => Math.sin(i / 10) * 600);
	assert.deepEqual(findSpeech(hiss, true), []);
	assert.equal(findSpeech(hiss, false).length, 1);

	// Heard as 1.4 seconds, a silence of 0.4, and 1.4 seconds.
	const words = [[0.2, 1.2, "Oh"], [1.5, 2.5, "no"], [3.4, 3.6, "you"]].map(([start, end, text]) => ({ start, end, text }));
	const times = toRecordingTimes(words, spoken).map(({ start, end, text }) => [start.toFixed(1), end.toFixed(1), text]);
	assert.deepEqual(times, [["4.0", "5.0", "Oh"], ["7.8", "8.5", "no"]]);
});

test("captions are short, and break at sentences and pauses", () => {
	const words = "No way. He just jumped off the roof and landed".split(" ").map((text, i) => ({ start: i * 0.3, end: i * 0.3 + 0.25, text }));
	const captions = toCaptions([...words, { start: 9, end: 9.1, text: "Wow" }]);
	assert.deepEqual(captions.map(({ text }) => text), ["No way.", "He just jumped off the", "roof and landed", "Wow"]);
	// One caption lasts until the next, but not through a pause.
	assert.equal(captions[0].end, captions[1].start);
	assert.ok(captions[2].end < 4);
	assert.equal(captionAt(captions, 5), undefined);
	assert.equal(captionAt(captions, 9.2).text, "Wow");
});

test("making captions again keeps the corrected ones", () => {
	const words = "one two three four five six".split(" ").map((text, i) => ({ start: i, end: i + 0.9, text }));
	const corrected = { start: 2, end: 4, text: "Three, four", edited: true };
	const captions = remakeCaptions(words, [{ start: 0, end: 2, text: "wrong" }, corrected]);
	assert.deepEqual(captions.map(({ start, end, text }) => [start, end, text]), [[0, 2, "one two"], [2, 4, "Three, four"], [4, 6.2, "five six"]]);
	assert.equal(captions[1], corrected);
});

test("each word of a caption keeps the time it was said, also after a correction", () => {
	const [caption] = toCaptions([{ start: 1, end: 1.3, text: "He" }, { start: 1.3, end: 2.3, text: "said so" }]);
	assert.deepEqual(wordStarts(caption).map((time) => time.toFixed(2)), ["1.00", "1.30", "1.97"]);
	assert.deepEqual(wordStarts({ ...caption, text: "She says so" }), wordStarts(caption));
	// With another number of words the times are spread out, still in order and inside the caption.
	const guessed = wordStarts({ ...caption, text: "Then she said it" });
	assert.equal(guessed.length, 4);
	assert.ok(guessed.every((time, i) => time >= (guessed[i - 1] ?? caption.start) && time < caption.end));
	// Captions from before the times were kept.
	assert.equal(wordStarts({ start: 4, end: 6, text: "one two" })[0], 4);
});

const folder = mkdtempSync(join(tmpdir(), "captions-"));
const markers = join(folder, "markers");
const video = join(folder, "stream.mkv");
const log = join(folder, "whisper.log");
let review;
let browser;
let page;
let models;
let answer = 200;

before(async () => {
	mkdirSync(markers);
	makeStream(video, 60);
	// The mic is heard 5 to 10 seconds into the clip, so listening begins at 4.8 seconds.
	// Answers like ffmpeg's Whisper filter, and passes everything else on to the real ffmpeg.
	const standIn = join(folder, "ffmpeg.mjs");
	const words = line(700, 1200, "Oh") + line(1200, 1700, "no.") + line(3700, 4200, "Nice") + line(4200, 4700, "jump");
	writeFileSync(standIn, `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.some((arg) => arg.startsWith("whisper="))) {
	appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, folder: process.cwd() }) + "\\n");
	process.stdout.write(${JSON.stringify(words)});
} else process.exitCode = spawnSync("ffmpeg", args, { stdio: "inherit" }).status;
`);
	chmodSync(standIn, 0o755);
	models = createServer((_, res) => res.writeHead(answer).end("A speech model"));
	await new Promise((ready) => models.listen(0, "127.0.0.1", ready));
	review = await startReview(markers, undefined, { FFMPEG_PATH: standIn, SPEECH_MODEL_URL: `http://127.0.0.1:${models.address().port}/model.bin` });
	browser = await launchChrome();
	writeMarkers(markers, "stream", [start(video), mark("Funny", 30)]);
	await review.call("recordings/stream/clips/1", "PUT", { start: 20, end: 32, status: "new" });
	await review.call("settings", "PUT", {
		clipFolder: join(folder, "clips"),
		openWhenFinished: true,
		short: { facecam: { x: 0, y: 0.6, w: 0.3, h: 0.4 }, roles: ["off", "mic", "game"], last: { captionStyle: "plate" } },
	});
	page = await browser.newPage();
	await page.setViewport({ width: 1280, height: 900 });
	page.on("pageerror", (error) => assert.fail(error));
	await page.goto(`${review.origin}/short.html#stream/1`);
	await page.waitForFunction(() => !document.getElementById("export").disabled);
});
after(async () => {
	await browser?.close();
	review?.stop();
	models?.close();
});

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const finished = () => page.waitForFunction(() => !document.getElementById("make-captions").disabled);
const lines = () => page.$$eval("#captions input", (all) => all.map((input) => input.value));

test("a failed download of the speech model says so, and can be tried again", async () => {
	answer = 500;
	await page.click("#make-captions");
	await page.waitForSelector("#problem", { visible: true });
	assert.match(await page.$eval("#problem", (element) => element.textContent), /could not be downloaded/);
	assert.equal((await review.call("speech")).body.ready, false);
	answer = 200;
});

test("captions come from the mic, can be corrected, and are in the exported video", async () => {
	await finished();
	await page.click("#make-captions");
	await page.waitForSelector("#captions input");
	await finished();
	assert.deepEqual(await lines(), ["Oh no.", "Nice jump"]);
	const [call] = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
	assert.ok(existsSync(join(call.folder, /model=([^:]+)/.exec(call.args.join(" "))[1])));

	await page.focus("#captions li:nth-child(2) input");
	await page.waitForFunction(() => document.getElementById("now").textContent === "0:08");
	await page.$eval("#captions li:nth-child(2) input", (input) => input.select());
	await page.keyboard.type("Big jump");
	await page.keyboard.press("Tab");
	await page.waitForNetworkIdle();
	const { short } = (await review.call("recordings/stream")).body.clips[0];
	assert.deepEqual(short.captions.map(({ start, text }) => [start.toFixed(1), text]), [["25.5", "Oh no."], ["28.5", "Big jump"]]);

	await page.click("#export");
	await page.waitForFunction(() => /^(Exported|Nothing)/.test(document.getElementById("exported").textContent));
	const file = (await page.$eval("#exported", (element) => element.textContent)).replace("Exported as ", "");
	// The black plate behind the caption covers this spot while it is on screen.
	const isPlate = (seconds) => {
		const [r, g, b] = execFileSync("ffmpeg", ["-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-vf", `format=rgb24,crop=1:1:540:${Math.round(short.captionY) - 50}`, "-f", "rawvideo", "-"]);
		return Math.max(r, g, b) < 60;
	};
	assert.deepEqual([1, 5.2, 5.8, 6.6, 7.5, 8.2, 8.8, 9.6, 11].map(isPlate), [false, false, true, true, false, false, true, true, false]);
});

test("the word that is being said is lit, in the preview and in the exported video", async () => {
	const at = async (seconds) => {
		await page.$eval("#position", (input, value) => {
			input.value = value;
			input.dispatchEvent(new Event("input"));
		}, String(seconds));
		await pause(300);
		// How much of each half of the caption is red.
		return page.evaluate(() => {
			const canvas = document.getElementById("picture");
			const handle = document.getElementById("caption-handle").getBoundingClientRect();
			const frame = canvas.getBoundingClientRect();
			const scale = canvas.width / frame.width;
			const count = (left) => {
				const { data } = canvas.getContext("2d").getImageData((left - frame.left) * scale, (handle.top - frame.top) * scale, (handle.width / 2) * scale, handle.height * scale);
				let red = 0;
				for (let i = 0; i < data.length; i += 4) if (data[i] > 190 && data[i + 1] < 60) red++;
				return red / (data.length / 4);
			};
			return [count(handle.left), count(handle.left + handle.width / 2)].map((share) => share > 0.15);
		});
	};
	assert.deepEqual(await at(8.7), [true, false]); // Big
	assert.deepEqual(await at(9.3), [false, true]); // jump
	await page.click("#light-words");
	assert.deepEqual(await at(8.7), [false, false]);
	await page.click("#light-words");
	await page.waitForNetworkIdle();

	const { short } = (await review.call("recordings/stream")).body.clips[0];
	const red = (seconds, x) => {
		const [r, g] = execFileSync("ffmpeg", ["-v", "error", "-ss", String(seconds), "-i", short.file, "-frames:v", "1", "-vf", `format=rgb24,crop=200:100:${x}:${Math.round(short.captionY) - 50},scale=1:1:flags=area`, "-f", "rawvideo", "-"]);
		return r > 90 && r > g + 40;
	};
	assert.deepEqual([red(8.7, 340), red(8.7, 560), red(9.3, 340), red(9.3, 560)], [true, false, false, true]);
});

test("moving the captions doesn't move the title", async () => {
	await page.type("#title", "Watch this");
	const top = (name) => page.$eval(`#${name}-handle`, (handle) => handle.style.top);
	const title = await top("title");
	const caption = await top("caption");
	await page.focus("#caption-handle");
	await page.keyboard.press("ArrowUp");
	assert.equal(await top("title"), title);
	assert.notEqual(await top("caption"), caption);
});

test("a correction survives making captions again after the clip became longer", async () => {
	await review.call("recordings/stream/clips/1", "PUT", { start: 20, end: 34, status: "new" });
	await page.reload();
	await page.waitForFunction(() => !document.getElementById("export").disabled);
	const status = () => page.$eval("#caption-status", (element) => element.textContent);
	assert.match(await status(), /longer than when these captions were made/);
	await page.click("#make-captions");
	await finished();
	assert.deepEqual(await lines(), ["Oh no.", "Big jump"]);
	assert.match(await status(), /^Check the words/);
});

test("once the speech model is there, a new clip gets captions by itself, and the export waits for them", async () => {
	writeMarkers(markers, "next", [start(video), mark("Funny", 30)]);
	await review.call("recordings/next/clips/1", "PUT", { start: 20, end: 32, status: "new" });
	const open = async () => {
		await page.goto("about:blank");
		await page.goto(`${review.origin}/short.html#next/1`);
		await page.waitForFunction(() => !document.getElementById("export").disabled);
	};
	await open();
	await page.click("#export");
	await page.waitForFunction(() => /^(Exported|Nothing)/.test(document.getElementById("exported").textContent));
	assert.deepEqual(await lines(), ["Oh no.", "Nice jump"]);

	// Not when it is turned off, which carries over to other clips.
	await page.click("#auto-captions");
	await page.waitForNetworkIdle();
	await review.call("recordings/next/clips/1/short", "PUT", {});
	await open();
	await pause(500);
	assert.deepEqual(await lines(), []);
});

test("an ffmpeg without Whisper gets a clear message", async () => {
	const old = await startReview(markers, undefined, { SPEECH_MODEL_URL: `http://127.0.0.1:${models.address().port}/model.bin` });
	const { status, body } = await old.call("recordings/stream/clips/1/captions", "POST", { track: 1, start: 20, end: 32 });
	old.stop();
	assert.equal(status, 500);
	assert.match(body.error, /winget upgrade Gyan\.FFmpeg/);
});
