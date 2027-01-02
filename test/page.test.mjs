// Uses the review page in Chrome with Puppeteer, Google's browser testing library. Needs ffmpeg.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { launchChrome, makeVideo, mark, start, startReview, writeMarkers } from "./helpers.mjs";

const folder = mkdtempSync(join(tmpdir(), "page-"));
const video = join(folder, "stream.mkv");
let review;
let browser;
let page;
let clipFolder;
let errors;
let count = 0;

before(async () => {
	makeVideo(video, 400);
	review = await startReview(folder);
	browser = await launchChrome();
});
after(async () => {
	await browser?.close();
	review?.stop();
});

beforeEach(async () => {
	// Each test gets its own recording, clip folder and tab.
	const id = `stream-${++count}`;
	clipFolder = join(folder, `clips-${count}`);
	writeMarkers(folder, id, [start(video), mark("Funny", 60), mark("Big play", 200), mark("Mark", 300)]);
	await review.call("settings", "PUT", { clipFolder, openWhenFinished: true });
	page = await browser.newPage();
	await page.setViewport({ width: 1280, height: 900 });
	errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto(`${review.origin}/#${id}`);
	await shown("0:00:30");
});
afterEach(async () => {
	await page.close();
	assert.deepEqual(errors, []);
});

const text = (selector) => page.$eval(selector, (element) => element.textContent.trim());
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
/** Waits until a clip is loaded, and long enough that a key press is meant for it. */
const shown = async (startTime) => {
	await page.waitForFunction((time) => document.getElementById("loading").hidden && document.getElementById("start").textContent === time, {}, startTime);
	await pause(600);
};
const times = async () => [await text("#start"), await text("#end")];
const states = () => page.$$eval("#clips .sc-clip-state", (all) => all.map((state) => state.textContent));
const saved = (n) => page.waitForFunction((wanted) => document.querySelectorAll(".sc-clip.is-saved").length === wanted, {}, n);
const seek = (seconds) => page.$eval("#video", (element, to) => new Promise((done) => {
	element.addEventListener("seeked", done, { once: true });
	element.currentTime = to;
}), seconds);
/** Holds back answers to some requests until the returned function is called. */
const hold = async (matches) => {
	const held = [];
	let open = false;
	await page.setRequestInterception(true);
	page.on("request", (request) => (!open && matches(request.url()) ? held.push(request) : request.continue()));
	return () => {
		open = true;
		for (const request of held) request.continue().catch(() => {});
	};
};

test("the first moment is ready to play, and stops at the end of the clip", async () => {
	assert.deepEqual(await times(), ["0:00:30", "0:01:10"]);
	await seek(69);
	await page.keyboard.press("Space");
	await page.waitForFunction(() => document.getElementById("play").textContent === "Pause");
	await page.waitForFunction(() => document.getElementById("play").textContent === "Play");
	assert.equal(await text("#now"), "0:01:10");
});

test("S saves one clip and opens the next, and a second quick S does nothing", async () => {
	await page.keyboard.press("s");
	await page.keyboard.press("s");
	await shown("0:02:50");
	await saved(1);
	assert.deepEqual(await states(), ["Saved", "Not reviewed", "Not reviewed"]);
	assert.equal(readdirSync(clipFolder).length, 1);
});

test("the next clip plays by itself after one is saved or skipped", async () => {
	assert.equal(await page.$eval("#video", (video) => video.paused), true);
	for (const [key, next] of [["s", "0:02:50"], ["x", "0:04:30"]]) {
		await page.keyboard.press(key);
		await shown(next);
		await page.waitForFunction(() => !document.getElementById("video").paused);
	}
});

test("X skips one clip, and a second quick X does nothing", async () => {
	await page.keyboard.press("x");
	await page.keyboard.press("x");
	await shown("0:02:50");
	assert.deepEqual(await states(), ["Skipped", "Not reviewed", "Not reviewed"]);
});

test("S still saves right after a label is chosen", async () => {
	await page.focus("#label");
	await page.select("#label", "Big play");
	await page.keyboard.press("s");
	await saved(1);
	assert.match(readdirSync(clipFolder)[0], /Big play 0-01-00\.mp4$/);
});

test("quick clicks past the loaded footage all count, and only change that clip", async () => {
	for (let i = 0; i < 9; i++) await page.click('[data-move="end"][data-by="5"]');
	assert.deepEqual(await times(), ["0:00:30", "0:01:55"]);
	await page.keyboard.press("ArrowDown");
	await shown("0:02:50");
	assert.deepEqual(await times(), ["0:02:50", "0:03:30"]);
	await page.keyboard.press("ArrowUp");
	await shown("0:00:30");
	assert.deepEqual(await times(), ["0:00:30", "0:01:55"]);
});

test("a clip can't be trimmed against the footage of the one before", async () => {
	const release = await hold((url) => url.includes("/preview?"));
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("i");
	await page.keyboard.press("s");
	assert.deepEqual(await times(), ["0:02:50", "0:03:30"]);
	release();
	await shown("0:02:50");
	assert.deepEqual(await states(), ["Not reviewed", "Not reviewed", "Not reviewed"]);
});

test("I and O select a new stretch after watching past the clip", async () => {
	await seek(80);
	await page.keyboard.press("i");
	await seek(90);
	await page.keyboard.press("o");
	assert.deepEqual(await times(), ["0:01:20", "0:01:30"]);
});

test("a clip can be saved from a part with no mark", async () => {
	const strip = await (await page.$("#strip")).boundingBox();
	await page.mouse.click(strip.x + strip.width / 2 - 60, strip.y + 65);
	await page.waitForFunction(() => document.getElementById("skip").disabled);
	await page.waitForFunction(() => document.getElementById("loading").hidden);
	await pause(600);
	await page.keyboard.press("s");
	await saved(1);
	assert.equal((await states()).length, 4);
});

test("a failed save stays on screen after the next clip opens", async () => {
	rmSync(clipFolder, { recursive: true });
	writeFileSync(clipFolder, "A file where the folder should be");
	await page.keyboard.press("s");
	await shown("0:02:50");
	await page.waitForSelector("#save-problem", { visible: true });
	assert.match(await text("#save-problem"), /^Funny at 0:01:00 was not saved\./);
	assert.deepEqual(await states(), ["Not reviewed", "Not reviewed", "Not reviewed"]);
});

test("going back to the list stops the video, even while one is loading", async () => {
	await page.keyboard.press("Space");
	const release = await hold((url) => url.includes("/preview?"));
	await page.keyboard.press("ArrowDown");
	await page.click("#all");
	await page.waitForSelector(".recording");
	const answered = page.waitForResponse((response) => response.url().includes("/preview?"));
	release();
	await answered;
	await pause(500);
	assert.equal(await page.$eval("#video", (element) => element.paused && !element.src), true);
	assert.equal(await page.$eval("#problem", (element) => element.hidden), true);
});

test("Enter in the settings saves them", async () => {
	const chosen = join(folder, `chosen-${count}`);
	await page.click("#settings-button");
	await page.waitForSelector("#folder", { visible: true });
	await page.$eval("#folder", (element) => element.select());
	await page.type("#folder", chosen);
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => !document.getElementById("settings").open);
	assert.equal((await review.call("settings")).body.clipFolder, chosen);
	assert.ok(existsSync(chosen));
});
