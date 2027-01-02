// Finds moments in generated recordings, and uses what was found in Chrome. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";
import { loadHearing, RATE, REACH, recognize, SOUNDS, STRETCH } from "../app/hearing.ts";
import { findMoments, STRETCH_SECONDS, tighten } from "../app/moments.ts";
import { launchChrome, makeStream, mark, start, startReview, writeMarkers } from "./helpers.mjs";

/** What the network would hear in a steady game with some talking, except at some times in seconds. */
function heard(seconds, events = []) {
	const stretches = Math.round(seconds / STRETCH_SECONDS);
	const at = (kind, usual) => Array.from({ length: stretches }, (_, i) => {
		const middle = (i + 0.5) * STRETCH_SECONDS;
		return events.find((event) => event[kind] !== undefined && middle >= event.from && middle < event.to)?.[kind] ?? usual(i);
	});
	const level = Array.from({ length: seconds * 10 }, (_, i) => events.find((event) => event.level !== undefined && i / 10 >= event.from && i / 10 < event.to)?.level ?? -30 + (i % 3));
	return { laugh: at("laugh", () => 0.001), shout: at("shout", () => 0.001), speech: at("speech", (i) => (i % 5 ? 0.1 : 0.9)), level };
}

test("laughing and shouting are found, best first, and a loud game isn't", () => {
	const moments = findMoments(heard(1800, [
		{ from: 300, to: 304, laugh: 0.9 },
		{ from: 900, to: 908, laugh: 0.97, shout: 0.6 },
		{ from: 1200, to: 1206, level: -10, speech: 0 },
		{ from: 1500, to: 1505, level: -12, speech: 0.9 },
	]));
	assert.deepEqual(moments.map(({ at, reasons }) => [Math.round(at / 10) * 10, reasons[0]]), [[900, "Laughing"], [300, "Laughing"], [1500, "Got loud"]]);
	const [best] = moments;
	assert.ok(best.start < 892 && best.start > 880 && best.end > 908 && best.end < 915, `${best.start} to ${best.end}`);
});

test("a game that always sounds like shouting doesn't count as shouting", () => {
	assert.deepEqual(findMoments(heard(900, [{ from: 0, to: 900, shout: 0.4 }])), []);
	assert.deepEqual(findMoments(heard(0)), []);
});

test("a mic that is silent between sentences doesn't make every sentence loud", () => {
	const sentences = Array.from({ length: 30 }, (_, i) => ({ from: i * 30, to: i * 30 + 6, level: -25, speech: 0.9 }));
	const mic = heard(900, [...sentences, { from: 0, to: 900, level: -62, speech: 0 }]);
	assert.deepEqual(findMoments(mic), []);
});

test("chat points to what happened before it", () => {
	const usual = Array.from({ length: 30 }, (_, i) => ({ at: i * 60, weight: 1 }));
	const burst = Array.from({ length: 10 }, (_, i) => ({ at: 1015 + i, weight: 2 }));
	const [moment, ...others] = findMoments(heard(1800), [...usual, ...burst]);
	assert.deepEqual([moment.reasons, others], [["Chat reacted"], []]);
	assert.ok(moment.at > 990 && moment.at < 1012, `${moment.at} should be a little before the messages`);
	assert.deepEqual(findMoments(heard(1800), usual), []);
});

test("tightening keeps the reaction, cuts in a pause and never makes a clip longer", () => {
	const quiet = { from: 486.2, to: 486.8, level: -60 };
	const long = heard(1200, [{ from: 500, to: 504, laugh: 0.9 }, quiet]);
	const { start, end } = tighten(long, [], 400, 550);
	assert.ok(start >= quiet.from && start <= quiet.to, `${start} should be in the pause`);
	assert.ok(end > 504 && end < 510);
	assert.deepEqual(tighten(long, [], 495, 503), { start: 495, end: 503 });
	const dull = tighten(long, [], 100, 140);
	assert.ok(dull.start >= 100 && dull.start <= 102 && dull.end >= 138 && dull.end <= 140);
});

test("the network tells shouting from music and silence", async () => {
	await loadHearing();
	const samples = new Float32Array(3 * STRETCH + REACH);
	// A chord that is struck four times, then nothing, then a long "aah": a buzz, louder where a mouth lets it through.
	for (let i = 0; i < STRETCH; i++) {
		const t = i / RATE;
		for (const note of [262, 330, 392, 524, 660]) samples[i] += 0.08 * Math.exp(-6 * (t % 0.24)) * Math.sin(2 * Math.PI * note * t);
		const pitch = 300 + 20 * Math.sin(3 * t);
		for (let k = 1; k * pitch < 5000; k++) {
			const open = [950, 1500, 2900].reduce((sum, place) => sum + 1 / (1 + ((k * pitch - place) / 90) ** 2), 0);
			samples[2 * STRETCH + i] += (0.2 * open * Math.sin(2 * Math.PI * k * pitch * t)) / Math.sqrt(k);
		}
	}
	const [chord, silence, shout] = recognize(samples, [0, STRETCH, 2 * STRETCH]).map((sounds) => sounds[SOUNDS.indexOf("shouting")]);
	assert.ok(shout > 0.6 && chord < 0.1 && silence < 0.1, `${[shout, chord, silence]}`);
});

const folder = mkdtempSync(join(tmpdir(), "find-"));
const video = join(folder, "stream.mkv");
const clipFolder = join(folder, "clips");
let review;
let call;
let browser;
before(async () => {
	makeStream(video, 150);
	review = await startReview(folder);
	call = review.call;
	browser = await launchChrome();
});
after(async () => {
	await browser?.close();
	review?.stop();
});
const settings = (changes) => call("settings", "PUT", { clipFolder, openWhenFinished: true, find: "some", channel: "", short: {}, ...changes });
const listened = async (id) => {
	for (let i = 0; i < 300; i++) {
		const { body } = await call(`recordings/${id}/finding`);
		if (body.state !== "waiting" && body.state !== "listening") return body;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail("Still listening");
};
const moment = (at, score, reasons = ["Laughing"]) => ({ at, start: at - 10, end: at + 5, score, reasons });
/** Writes what was found, as if the recording had been listened to. */
const writeFound = (id, moments, seconds = 150) => {
	writeFileSync(join(folder, `${id}.found.json`), JSON.stringify([{ version: 1, size: statSync(video).size, seconds, moments }]));
	writeFileSync(join(folder, `${id}.heard-0.json`), JSON.stringify(heard(150, [{ from: 70, to: 73, laugh: 0.6 }])));
};

test("a recording is listened to once, with its chat", async () => {
	await settings();
	writeMarkers(folder, "chatty", [start(video)]);
	writeFileSync(join(folder, "chatty.chat"), Array.from({ length: 10 }, (_, i) => `${80_000 + i * 500} 2\n`).join(""));
	assert.equal((await call("recordings/chatty")).body.finding.state, "recording", "a file that just changed may still be recording");
	writeMarkers(folder, "chatty", [start(video), { type: "stop", at: "2026-01-31T20:03:00.000Z", path: video }]);
	assert.match((await call("recordings/chatty")).body.finding.state, /waiting|listening/);
	assert.deepEqual(await listened("chatty"), { state: "done" });
	const { clips } = (await call("recordings/chatty")).body;
	// The tones in the video can sound a little like something too, depending on the version of ffmpeg.
	assert.deepEqual(clips.map((c) => [c.labels, c.found[0]]), [[["Found"], "Chat reacted"]]);
	assert.ok(clips[0].start < 78 && clips[0].end <= 90);
	const { mtimeMs } = statSync(join(folder, "chatty.heard-0.json"));
	assert.deepEqual((await call("recordings/chatty/finding")).body, { state: "done" });
	assert.equal(statSync(join(folder, "chatty.heard-0.json")).mtimeMs, mtimeMs);
});

test("found moments come after marked ones, best first, and not twice", async () => {
	writeMarkers(folder, "order", [start(video), mark("Funny", 120), mark("Mark", 30)]);
	writeFound("order", [moment(70, 1), moment(115, 3), moment(90, 2)]);
	const names = async () => (await call("recordings/order")).body.clips.map((c) => c.id);
	assert.deepEqual(await names(), ["2", "1", "found-0-900", "found-0-700"]);

	// A decision stays, also when listening again finds it a little earlier or not at all.
	await call("recordings/order/clips/found-0-700", "PUT", { start: 60, end: 75, status: "saved", label: "Funny" });
	writeFound("order", [moment(72, 1)]);
	const { clips } = (await call("recordings/order")).body;
	assert.deepEqual(clips.slice(2).map((c) => [c.id, c.status, c.labels]), [["found-0-700", "saved", ["Funny"]]]);

	await settings({ find: "off" });
	assert.equal((await call("recordings/order")).body.finding.state, "off");
	writeFound("order", [moment(90, 2)]);
	assert.deepEqual(await names(), ["2", "1", "found-0-700"]);
	await settings();
});

test("the setting says how many moments are suggested", async () => {
	writeMarkers(folder, "amount", [start(video)]);
	writeFound("amount", Array.from({ length: 40 }, (_, i) => moment(20 + i * 50, 1 + i / 100)), 2 * 3600);
	const amounts = [];
	for (const find of ["few", "some", "many"]) {
		await settings({ find });
		amounts.push((await call("recordings/amount")).body.clips.length);
	}
	assert.deepEqual(amounts, [4, 10, 24]);
	assert.equal((await settings({ find: "lots" })).status, 400);
	await settings();
});

test("a channel can be given as its address, and nothing else gets through", async () => {
	assert.equal((await settings({ channel: "https://www.twitch.tv/Some_Name?x=1" })).body.channel, "some_name");
	assert.equal((await settings({ channel: "@Name" })).body.channel, "name");
	assert.equal((await settings({ channel: "a\r\nJOIN #b" })).status, 400);
	await settings();
});

test("undone marks are gone, and looking back covers the minutes before the press", async () => {
	const undo = { type: "undo", at: "2026-01-31T20:00:00.000Z" };
	writeMarkers(folder, "undo", [start(video), mark("Funny", 20), mark("Story", 21), undo, mark("Look back", 149), undo, undo, undo, mark("Look back", 149)]);
	const { clips } = (await call("recordings/undo")).body;
	assert.deepEqual(clips.filter((c) => !c.found).map((c) => [c.labels, c.start, Math.round(c.end)]), [[["Look back"], 0, 149]]);
});

test("any video can be added, once, without getting in the way of OBS's recordings", async () => {
	const other = join(folder, "other.mkv");
	copyFileSync(video, other);
	const { body } = await call("recordings", "POST", { path: `"${other}"` });
	assert.match(body.id, /-added$/);
	assert.equal((await call("recordings", "POST", { path: other })).body.id, body.id);
	assert.equal(readdirSync(folder).filter((name) => name.endsWith("-added.jsonl")).length, 1);
	assert.equal((await call("recordings", "POST", { path: join(folder, "gone.mkv") })).status, 400);
	assert.equal((await call(`recordings/${body.id}`)).body.parts[0].found, true);
});

test("clips are joined in order, and seconds that overlap come once", async () => {
	writeMarkers(folder, "join", [start(video), mark("Funny", 100), mark("Big play", 30)]);
	writeFound("join", [moment(69, 1)]);
	const save = (id, from, to) => call(`recordings/join/clips/${id}`, "PUT", { start: from, end: to, status: "saved" });
	await save("1", 62, 75);
	await save("2", 20, 31);
	await save("found-0-690", 54, 65);
	const { body: found } = await call("recordings/join/clips/found-0-690/save", "POST", { start: 54, end: 65 });
	assert.match(basename(found.file), / Laughing 0-00-54\.mp4$/, "a moment nobody marked is named by why it was suggested");
	const { body } = await call("recordings/join/joined", "POST", { clips: ["1", "2", "found-0-690"] });
	assert.deepEqual(body.chapters, [{ at: 0, label: "Big play" }, { at: 11, label: "Laughing" }, { at: 22, label: "Funny" }]);
	assert.match(body.file, /Best moments\.mp4$/);
	const { streams, format } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", body.file]));
	assert.deepEqual(streams.map((s) => s.codec_type), ["video", "audio"]);
	assert.ok(Math.abs(format.duration - 32) < 0.3, format.duration);
	assert.equal((await call("recordings/join/joined", "POST", { clips: ["1"] })).status, 400);
});

// In the browser

async function open(id, work) {
	const page = await browser.newPage();
	await page.setViewport({ width: 1280, height: 900 });
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto(`${review.origin}/#${id}`);
	await page.waitForFunction(() => !document.getElementById("review").hidden && document.getElementById("loading").hidden);
	await new Promise((done) => setTimeout(done, 600));
	const text = (selector) => page.$eval(selector, (element) => element.textContent.trim());
	await work(page, text);
	await page.close();
	assert.deepEqual(errors, []);
}

test("a recording without marks opens on what was found, while the page is open", async () => {
	writeMarkers(folder, "later", [start(video), { type: "stop", at: "2026-01-31T20:03:00.000Z", path: video }]);
	writeFileSync(join(folder, "later.chat"), Array.from({ length: 10 }, (_, i) => `${80_000 + i * 500} 2\n`).join(""));
	await open("later", async (page, text) => {
		await page.waitForSelector("#clips .sc-clip[aria-current]");
		assert.equal(await text("#clips h2"), "Found for you, best first");
		assert.match(await text("#clips .sc-label"), /Chat reacted$/);
		assert.equal(await page.$eval("#finding", (element) => element.hidden), true);
	});
});

test("T tightens a clip, and T again goes back", async () => {
	writeMarkers(folder, "tight", [start(video), mark("Story", 100)]);
	writeFound("tight", []);
	await open("tight", async (page, text) => {
		const length = () => text("#length");
		const before = await length();
		await page.keyboard.press("t");
		await page.waitForFunction(() => document.getElementById("tighten").textContent.startsWith("Go back"));
		assert.ok(parseInt(await length()) < 30, await length());
		await page.keyboard.press("t");
		await page.waitForFunction((wanted) => document.getElementById("length").textContent === wanted, {}, before);
	});
});

test("all saved clips become Shorts in one go, once the layout is known", async () => {
	mkdirSync(clipFolder, { recursive: true });
	writeMarkers(folder, "batch", [start(video), mark("Funny", 20), mark("Big play", 70), mark("Mark", 120)]);
	writeFound("batch", []);
	await call("recordings/batch/clips/1", "PUT", { start: 15, end: 20, status: "saved" });
	await call("recordings/batch/clips/2", "PUT", { start: 65, end: 70, status: "saved" });
	await open("batch", async (page, text) => {
		await page.click("#all-shorts");
		await page.waitForSelector("#problem", { visible: true });
		assert.match(await text("#problem"), /^Make the first Short yourself/);
		// A title can be given here already, and the file is called that.
		const title = (await call("recordings/batch")).body.clips[0].id;
		await page.click("#clips .sc-clip");
		await page.keyboard.press("n");
		await page.keyboard.type('Wait: did he "see" that?');
		await page.keyboard.press("Enter");
		await page.waitForNetworkIdle();
		assert.equal((await call("recordings/batch")).body.clips.find((c) => c.id === title).short.title, 'Wait: did he "see" that?');
		assert.match(await text("#clips"), /Wait: did he/);
		await settings({ short: { facecam: { x: 20 / 640, y: 240 / 360, w: 160 / 640, h: 100 / 360 } } });
		await page.click("#all-shorts");
		await page.waitForFunction(() => document.getElementById("batch-close").textContent === "Done");
		assert.equal(await text("#batch-heading"), "2 Shorts exported");
		assert.deepEqual(await page.$$eval(".sc-clip-state", (all) => all.map((state) => state.textContent)), ["Saved, Short exported", "Saved, Short exported", "Not reviewed"]);
		assert.deepEqual(await page.$$eval("#open-folder, #upload", (all) => all.map((button) => button.hidden)), [false, false]);
		// A clip that changes afterwards needs a new Short.
		await call("recordings/batch/clips/2", "PUT", { start: 64, end: 70, status: "saved" });
		await page.reload();
		await page.waitForFunction(() => document.querySelectorAll("#clips .sc-clip").length === 3);
		assert.equal(await text("#all-shorts"), "Export 1 Short");
		assert.deepEqual(await page.$$eval(".sc-clip-state", (all) => all.map((state) => state.textContent)), ["Saved, Short exported", "Saved, changed since its Short", "Not reviewed"]);
	});
	const { clips } = (await call("recordings/batch")).body;
	assert.deepEqual(clips.map((c) => Boolean(c.short?.file && existsSync(c.short.file))), [true, true, false]);
	assert.equal(basename(clips[0].short.file), "Wait did he see that.mp4");
	assert.match(basename(clips[1].short.file), /^2026-.* Big play 0-01-10 Short\.mp4$/);
	const patch = (title) => call("recordings/batch/clips/1/short", "PATCH", { title });
	assert.equal((await patch("x".repeat(121))).status, 400);
	assert.equal((await patch("Other")).body.short.file, clips[0].short.file);
	await settings();
});
