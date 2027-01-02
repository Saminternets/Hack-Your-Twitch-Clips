// Makes Shorts in Chrome with Puppeteer, then checks the exported videos. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { launchChrome, makeStream, mark, start, startReview, writeMarkers } from "./helpers.mjs";

const folder = mkdtempSync(join(tmpdir(), "short-"));
const video = join(folder, "stream.mkv");
const clipFolder = join(folder, "clips");
const RED = [255, 0, 0];
const BLUE = [0, 0, 255];
const BLACK = [0, 0, 0];
let review;
let browser;
let page;
let id;
let errors;
let count = 0;

before(async () => {
	makeStream(video, 120);
	review = await startReview(folder);
	browser = await launchChrome();
});
after(async () => {
	await browser?.close();
	review?.stop();
});
beforeEach(async () => {
	id = `stream-${++count}`;
	writeMarkers(folder, id, [start(video), mark("Funny", 30), mark("Big play", 90)]);
	// Clips of 12 seconds, so exporting is quick. The mic talks 5 to 10 seconds into them.
	for (const [clip, from] of [["1", 20], ["2", 80]]) await review.call(`recordings/${id}/clips/${clip}`, "PUT", { start: from, end: from + 12, status: "new" });
	await review.call("settings", "PUT", { clipFolder, openWhenFinished: true, short: {} });
	page = await browser.newPage();
	await page.setViewport({ width: 1280, height: 900 });
	errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
});
afterEach(async () => {
	await page.close();
	assert.deepEqual(errors, []);
});

const text = (selector) => page.$eval(selector, (element) => element.textContent.trim());
const open = async (clip = "1") => {
	await page.goto(`${review.origin}/short.html#${id}/${clip}`);
	await page.waitForFunction(() => !document.getElementById("export").disabled);
};
const set = (short) => review.call("settings", "PUT", { short });
const FACECAM = { x: 20 / 640, y: 240 / 360, w: 160 / 640, h: 100 / 360 };
const chooseRole = (track, role) => page.select(`#track-list label:nth-child(${track}) select`, role);
const saved = async (clip = 0) => (await review.call(`recordings/${id}`)).body.clips[clip].short;
const exported = async () => {
	await page.keyboard.press("Escape");
	await page.click("#export");
	await page.waitForFunction(() => /^(Exported|Nothing)/.test(document.getElementById("exported").textContent));
	const file = (await text("#exported")).replace("Exported as ", "");
	assert.ok(existsSync(file), await text("#problem"));
	return file;
};
const isColor = ([r, g, b], [wantR, wantG, wantB]) => Math.max(Math.abs(r - wantR), Math.abs(g - wantG), Math.abs(b - wantB)) < 40;
/** The color of one pixel of an exported video. */
const pixel = (file, seconds, x, y) => [
	...execFileSync("ffmpeg", ["-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-f", "rawvideo", "-"]),
];
const previewPixel = (x, y) =>
	page.$eval("#picture", (canvas, px, py) => [...canvas.getContext("2d").getImageData((px * canvas.width) / 1080, (py * canvas.height) / 1920, 1, 1).data].slice(0, 3), x, y);
/** How loud one tone is in a stretch of a video, in decibels. */
const volume = (file, tone, from, to) => {
	const { stderr } = spawnSync("ffmpeg", ["-ss", String(from), "-to", String(to), "-i", file, "-af", `bandpass=f=${tone}:width_type=h:w=100,volumedetect`, "-f", "null", "-"]);
	return Number(/mean_volume: (-?[\d.]+)/.exec(stderr)[1]);
};
const MIC = 200;
const GAME = 3000;

test("a clip opens from the clip page, and going back returns to it", async () => {
	await page.goto(`${review.origin}/#${id}/2`);
	await page.waitForFunction(() => document.getElementById("loading").hidden);
	await new Promise((done) => setTimeout(done, 600));
	await page.keyboard.press("e");
	await page.waitForSelector("#facecam[open]");
	assert.equal(await text("#name"), "Big play, 0:01:30");
	await page.click("#no-facecam");
	await page.click("#back");
	await page.waitForFunction(() => document.getElementById("start")?.textContent === "0:01:20");
});

test("the exported video is vertical, looks like the preview and is as loud as YouTube plays", async () => {
	await open();
	// Draw a box around the facecam, which is asked for once.
	const frame = await (await page.$("#facecam-frame")).boundingBox();
	const point = (x, y) => [frame.x + x * frame.width, frame.y + y * frame.height];
	await page.mouse.move(...point(FACECAM.x, FACECAM.y));
	await page.mouse.down();
	await page.mouse.move(...point(FACECAM.x + FACECAM.w, FACECAM.y + FACECAM.h), { steps: 3 });
	await page.mouse.up();
	await page.click("#use-facecam");
	await page.type("#title", "He did not just do that");
	await page.keyboard.press("Tab");

	const file = await exported();
	assert.equal(basename(file), "He did not just do that.mp4"); // YouTube suggests this as the title.
	assert.equal(dirname(file), join(clipFolder, "Shorts"));
	const { streams, format } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file]));
	assert.deepEqual(streams.map((s) => s.codec_type), ["video", "audio"]);
	assert.deepEqual([streams[0].width, streams[0].height], [1080, 1920]);
	assert.ok(Math.abs(format.duration - 12) < 0.1);

	const { x, y } = await saved();
	const edge = [x - 200, Math.round(y) + 2]; // On the title's black plate, between its two lines.
	for (const [where, color] of [[[540, 100], RED], [[540, 1800], BLUE], [edge, BLACK]]) {
		const inPreview = await previewPixel(...where);
		const inFile = pixel(file, 2, ...where);
		assert.ok(isColor(inPreview, color) && isColor(inFile, color), `${where}: ${inPreview} in the preview, ${inFile} in the file`);
	}
	assert.ok(isColor(pixel(file, 6, ...edge), BLUE), "The title should be gone after 5 seconds");

	const { stderr } = spawnSync("ffmpeg", ["-i", file, "-af", "ebur128", "-f", "null", "-"]);
	const loudness = Number([...String(stderr).matchAll(/I:\s+(-?[\d.]+) LUFS/g)].at(-1)[1]);
	assert.ok(Math.abs(loudness + 14) < 1.5, `${loudness} should be close to -14`);
	assert.deepEqual(readdirSync(dirname(file)).length, 1);
});

test("mic and game have their own volume, and the game goes down while the mic talks", async () => {
	await set({ facecam: FACECAM, roles: [] });
	await open();
	assert.equal(await page.$$eval("#sound .label", (all) => all.map((label) => label.textContent).join()), "Volume");
	await chooseRole(2, "mic");
	await chooseRole(3, "game");
	// The first track has everything on it, so it has to stop playing.
	assert.equal(await page.$eval("#track-list select", (select) => select.value), "off");
	assert.equal(await page.$$eval("#sound .label", (all) => all.map((label) => label.textContent).join()), "Mic,Game,Lower the game while I talk");

	const lowered = await exported();
	const drop = volume(lowered, GAME, 1, 4) - volume(lowered, GAME, 6, 9);
	assert.ok(Math.abs(drop - 8) < 1.5, `60% lower is 8 dB, not ${drop}`);

	await page.$eval("#sound .sc-slider:nth-child(1) input", (input) => {
		input.value = "0";
		input.dispatchEvent(new Event("input"));
		input.dispatchEvent(new Event("change"));
	});
	const noMic = await exported();
	assert.ok(volume(lowered, MIC, 6, 9) - volume(noMic, MIC, 6, 9) > 30);
	assert.notEqual(noMic, lowered);
});

test("a mic's steady hiss doesn't count as talking", async () => {
	await open();
	const talking = await page.evaluate(async () => {
		const { talkingCurve } = await import("./mix.js");
		// Hiss at -38 dB, first alone and then with someone talking from 2 to 3 seconds.
		const share = (loudness) => {
			const mic = new AudioBuffer({ length: 6 * 48_000, sampleRate: 48_000 });
			const samples = mic.getChannelData(0);
			for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() * 2 - 1) * (i >= 96_000 && i < 144_000 ? loudness : 0.022);
			const curve = talkingCurve([mic]).getChannelData(0);
			return [curve[1 * 8000], curve[2.5 * 8000], curve[5 * 8000]];
		};
		return [share(0.022), share(0.3)];
	});
	assert.deepEqual(talking, [[0, 0, 0], [0, 1, 0]]);
});

test("a very long word stays inside the clear area", async () => {
	await set({ facecam: FACECAM });
	await open();
	await page.type("#title", "Nooooooooooooooooooooooooooooooooooooo");
	const [left, width] = await page.$eval("#title-handle", ({ style }) => [style.left, style.width].map(Number.parseFloat));
	assert.ok(left - width / 2 >= 15 && left + width / 2 <= 85, `${width}% wide around ${left}%`);
	// An ordinary long word gets smaller instead of being broken.
	const lines = await page.evaluate(async () => {
		const { placeText } = await import("./frame.js");
		return placeText(document.createElement("canvas").getContext("2d"), { text: "Unbelievable!", style: "plate", x: 540, y: 700 }).lines;
	});
	assert.deepEqual(lines, ["Unbelievable!"]);
});

test("the shortcuts work after moving a slider and after leaving the title", async () => {
	await set({ facecam: FACECAM });
	await open();
	await page.focus("#game-x");
	await page.keyboard.press("Space");
	await page.waitForFunction(() => document.getElementById("play").textContent === "Pause");
	await page.keyboard.press("Space");
	await page.click("#title");
	await page.keyboard.type("Hey");
	await page.keyboard.press("Escape");
	await page.keyboard.press("e");
	assert.equal(await page.$eval("#title", (field) => field.value), "Hey");
	await page.waitForFunction(() => /^Exported/.test(document.getElementById("exported").textContent));
});

const slide = (name, value) =>
	page.$eval(`#${name}`, (input, wanted) => {
		input.value = String(wanted);
		input.dispatchEvent(new Event("input"));
		input.dispatchEvent(new Event("change"));
	}, value);
const GREEN = [0, 255, 0];
const YELLOW = [255, 255, 0];
/** A 1280 x 720 stream like a real one: a 4:3 camera in the bottom right corner, red with a green right edge, and a yellow left edge on the game. */
const CAMERA = { x: 1048 / 1280, y: 546 / 720, w: 232 / 1280, h: 174 / 720 };
const openCamera = async (short = {}) => {
	const file = join(folder, "camera.mkv");
	if (!existsSync(file)) {
		const boxes = [[0, 0, 64, 720, "yellow"], [1048, 546, 232, 174, "red"], [1256, 546, 24, 174, "lime"]].map(([x, y, w, h, color]) => `drawbox=${x}:${y}:${w}:${h}:${color}:fill`);
		execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=blue:s=1280x720:r=30,format=rgb24,${boxes}`, "-f", "lavfi", "-i", "sine", "-t", "40", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
	}
	id = `camera-${++count}`;
	writeMarkers(folder, id, [start(file), mark("Funny", 20)]);
	await review.call(`recordings/${id}/clips/1`, "PUT", { start: 18, end: 21, status: "new" });
	await set({ facecam: CAMERA, ...short });
	await open();
};
/** Checks that the preview and the exported video have the same color everywhere on a grid. */
const looksTheSame = async () => {
	const inPreview = await page.$eval("#picture", (canvas) => {
		const { data, width } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
		return Array.from({ length: 32 * 18 }, (_, i) => {
			const start = ((Math.floor(i / 18) * 40 + 20) * width + (i % 18) * 40 + 20) * 4;
			return [...data.slice(start, start + 3)];
		});
	});
	const file = await exported();
	const inFile = execFileSync("ffmpeg", ["-v", "error", "-ss", "1", "-i", file, "-frames:v", "1", "-vf", "scale=720:1280:flags=area,format=rgb24", "-f", "rawvideo", "-"], { maxBuffer: 4_000_000 });
	const different = inPreview.flatMap((color, i) => {
		const [x, y] = [(i % 18) * 40 + 20, Math.floor(i / 18) * 40 + 20];
		const start = (y * 720 + x) * 3;
		const other = inFile.subarray(start, start + 3);
		return isColor(color, other) ? [] : [`${x},${y}: ${color} and ${[...other]}`];
	});
	assert.ok(different.length < 6, `${different.length} of 576 points differ: ${different.join("; ")}`); // Right on an edge, one pixel makes a difference.
};

test("all of a 4:3 facecam shows, and most of the game", async () => {
	await openCamera();
	// The facecam is 614 tall and 818 wide, in the middle. Its green right edge is not cut off.
	assert.ok(isColor(await previewPixel(150, 300), RED));
	assert.ok(isColor(await previewPixel(930, 300), GREEN));
	// At 140% the game is 850 tall, straight under the facecam.
	assert.ok(isColor(await previewPixel(540, 640), BLUE) && isColor(await previewPixel(540, 1400), BLUE));
	await looksTheSame();
});

test("the facecam and the game can each be made larger, smaller and zoomed, and the export follows", async () => {
	await openCamera();
	await slide("game-zoom", 100);
	assert.ok(isColor(await previewPixel(20, 900), YELLOW), "The whole game should show, up to its left edge");
	assert.equal(await page.$eval("#game-zoom", (input) => input.previousElementSibling.textContent), "Whole game");
	await slide("facecam-size", 55);
	assert.ok(isColor(await previewPixel(100, 900), RED), "The facecam should reach past the middle");
	await looksTheSame();

	await slide("facecam-zoom", 60);
	assert.ok(isColor(await previewPixel(540, 200), BLUE), "Zooming out past the box should show the game around it");
	await slide("facecam-zoom", 250);
	assert.ok(!isColor(await previewPixel(1070, 500), GREEN), "Zooming in should cut off the edge");
	await slide("game-zoom", 350);
	await slide("facecam-size", 15);
	await looksTheSame();

	await page.click('[data-layout="game"]');
	await slide("game-zoom", 100);
	await looksTheSame();
	await page.waitForNetworkIdle();
	assert.equal((await saved()).gameZoom, 1);
	await page.click('[data-layout="facecam"]');
	await page.click("#reset-sizes");
	await page.waitForNetworkIdle();
	const { facecamSize, facecamZoom, gameZoom } = await saved();
	assert.deepEqual([facecamSize, facecamZoom, gameZoom], [0.32, 1, 1.4]);
});

test("dragging a picture or using the arrow keys shows another part of it", async () => {
	await openCamera();
	await slide("facecam-zoom", 200);
	const drag = async (name, x, y) => {
		const box = await (await page.$(name)).boundingBox();
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width / 2 + x, box.y + box.height / 2 + y, { steps: 4 });
		await page.mouse.up();
		await page.waitForNetworkIdle();
	};
	await drag("#facecam-area", -800, 0);
	assert.ok(isColor(await previewPixel(1060, 300), GREEN), "The right edge of the facecam should have come in");
	assert.equal((await saved()).facecamX, 1);
	await drag("#game-area", 30, 0);
	const { gameX } = await saved();
	const scale = 1080 / (await (await page.$("#frame")).boundingBox()).width;
	assert.ok(Math.abs(gameX - (0.5 - (30 * scale) / (1080 * 0.4))) < 0.02, `The game should follow the pointer, but is at ${gameX}`);
	await drag("#game-area", 800, 0);
	assert.ok(isColor(await previewPixel(20, 900), YELLOW));
	await page.focus("#game-area");
	await page.keyboard.press("ArrowLeft");
	await page.waitForNetworkIdle();
	assert.ok((await saved()).gameX > 0);
	await looksTheSame();
});

test("a facecam box drawn slightly too large shows no strip of the game at its edges", async () => {
	// Up to a pixel too far on the left and top, as a hand-drawn box is.
	const facecam = { x: 1047.4 / 1280, y: 545.4 / 720, w: 232.6 / 1280, h: 174.6 / 720 };
	await openCamera({ facecam });
	const file = await exported();
	// The facecam starts 132 pixels from the left and right at the top.
	for (const [x, y] of [[134, 300], [540, 1], [540, 612]]) {
		const [inPreview, inFile] = [await previewPixel(x, y), pixel(file, 1, x, y)];
		assert.ok(isColor(inPreview, RED) && isColor(inFile, RED), `${x},${y}: ${inPreview} in the preview, ${inFile} in the file`);
	}
	// An odd pixel is as exact as an even one.
	await openCamera({ facecam: { ...facecam, x: 1049 / 1280, y: 547 / 720, w: 231 / 1280, h: 173 / 720 } });
	const other = await exported();
	assert.ok(isColor(pixel(other, 1, 540, 1), RED) && isColor(pixel(other, 1, 940, 300), GREEN));
});

test("a Short made before there were sizes opens with all of the facecam", async () => {
	await openCamera({ last: { layout: "facecam", gameX: 0.92 } });
	assert.ok(isColor(await previewPixel(930, 300), GREEN));
	assert.equal(await page.$eval("#game-x", (input) => input.value), "92");
});

test("drawing a new facecam box shows all of it again", async () => {
	await openCamera({ last: { facecamZoom: 2, facecamX: 0 } });
	await page.click("#move-facecam");
	await page.focus("#facecam-box");
	await page.keyboard.press("ArrowLeft");
	await page.click("#use-facecam");
	await page.waitForNetworkIdle();
	const { facecamZoom, facecamX } = await saved();
	assert.deepEqual([facecamZoom, facecamX], [1, 0.5]);
});

test("the sound plays in step with the picture", async () => {
	await set({ facecam: FACECAM, roles: ["off", "mic", "game"] });
	await page.evaluateOnNewDocument(() => {
		window.started = [];
		const original = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (when, offset) {
			window.started.push(offset - (document.getElementById("video").currentTime - window.clipOffset));
			return original.call(this, when, offset);
		};
	});
	await open();
	await page.evaluate(() => (window.clipOffset = document.getElementById("video").currentTime));
	await page.$eval("#position", (input) => {
		input.value = "7";
		input.dispatchEvent(new Event("input"));
	});
	await page.click("#play");
	await page.waitForFunction(() => window.started.length && document.getElementById("now").textContent === "0:08");
	assert.ok((await page.evaluate(() => window.started)).every((late) => Math.abs(late) < 0.1));
	await page.waitForFunction(() => document.getElementById("play").textContent === "Play");
	assert.equal(await text("#now"), "0:12");
});

test("the title can't be put where YouTube and Instagram cover it", async () => {
	await set({ facecam: FACECAM });
	await open();
	await page.type("#title", "Watch this");
	const box = await (await page.$("#title-handle")).boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + 600, box.y + 900, { steps: 4 });
	assert.equal(await page.$eval("#clear-area", (area) => area.hidden), false);
	await page.mouse.up();
	const inside = () =>
		page.evaluate(() => {
			const [title, clear] = ["title-handle", "clear-area"].map((name) => {
				const element = document.getElementById(name);
				element.hidden = false;
				return element.getBoundingClientRect();
			});
			return title.left >= clear.left - 1 && title.right <= clear.right + 1 && title.top >= clear.top - 1 && title.bottom <= clear.bottom + 1;
		});
	assert.equal(await inside(), true);
	const { y } = await saved();
	await page.keyboard.press("ArrowUp");
	assert.equal(await inside(), true);
	await page.waitForNetworkIdle();
	assert.equal((await saved()).y, y - 30);
});

test("the layout, style and sound carry over to the next Short, and the title doesn't", async () => {
	await set({ facecam: FACECAM });
	await open();
	await page.type("#title", "Only for this one");
	await page.click('[data-style="red"]');
	await page.click('[data-layout="game"]');
	await page.waitForNetworkIdle();
	await open("2");
	await page.reload();
	await page.waitForFunction(() => !document.getElementById("export").disabled);
	assert.equal(await page.$eval("#title", (field) => field.value), "");
	assert.deepEqual(await page.$$eval("[aria-pressed=true]", (all) => all.map((button) => button.textContent)), ["Red", "Game only"]);
	await page.goto("about:blank");
	await open("1");
	assert.equal(await page.$eval("#title", (field) => field.value), "Only for this one");
});

test("a Short can begin with its best moment, and then plays from the start", async () => {
	// The picture is green only while the mic talks, and white at the very start of the clip.
	const colored = join(folder, "colored.mkv");
	if (!existsSync(colored)) {
		execFileSync("ffmpeg", ["-v", "error", "-y", "-i", video, "-t", "40", "-map", "0", "-c:a", "copy", "-c:v", "libx264", "-preset", "ultrafast", "-vf",
			"drawbox=c=white:t=fill:enable='between(t,20,21)',drawbox=c=0x00ff00:t=fill:enable='between(t,25,30)',format=yuv420p", colored]);
	}
	writeFileSync(join(folder, `${id}.jsonl`), "");
	writeMarkers(folder, id, [start(colored), mark("Funny", 30)]);
	await review.call(`recordings/${id}/clips/1`, "PUT", { start: 20, end: 32, status: "new" });
	await set({ facecam: false, roles: ["off", "mic", "game"], last: { layout: "game", gameZoom: 3.5 } });
	await open();
	await page.type("#title", "Wow");
	await page.select("#title-seconds", "3");
	await page.select("#peek-seconds", "2");
	assert.match(await text("#peek-status"), /^Begins with 0:0[4-8] to 0:\d\d, the loudest part\.$/);
	assert.match(await text("#length"), /^14 seconds/);

	const file = await exported();
	const shown = (seconds) => {
		const [r, g, b] = pixel(file, seconds, 540, 100);
		return r > 200 && b > 200 ? "start" : g > 200 ? "moment" : "game";
	};
	assert.deepEqual([0.1, 1.8, 2.1, 2.8, 4, 7.5, 11.5, 13].map(shown), ["moment", "moment", "start", "start", "game", "moment", "moment", "game"]);
	assert.ok(volume(file, MIC, 0.2, 1.8) > volume(file, MIC, 2.5, 6.5) + 20);
	assert.ok(volume(file, MIC, 7.3, 11.7) > volume(file, MIC, 2.5, 6.5) + 20);
	const length = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]));
	assert.ok(Math.abs(length - 14) < 0.1, String(length));

	// The preview does the same: first the moment, then the start, and it stops at the end of the clip.
	const seen = await page.evaluate(async () => {
		const canvas = document.getElementById("picture");
		const seen = [];
		document.getElementById("play").click();
		const until = performance.now() + 5000;
		while (performance.now() < until) {
			await new Promise(requestAnimationFrame);
			const [r, g, b] = canvas.getContext("2d").getImageData(360, 60, 1, 1).data;
			const now = r > 200 && b > 200 ? "start" : g > 200 ? "moment" : "game";
			if (seen.at(-1) !== now) seen.push(now);
		}
		document.getElementById("play").click();
		return seen;
	});
	assert.deepEqual(seen.slice(-3), ["moment", "start", "game"]);

	// Another place can be chosen, and a clip that is too short begins as usual.
	await page.$eval("#position", (input) => {
		input.value = "9";
		input.dispatchEvent(new Event("input"));
	});
	await page.waitForFunction(() => document.getElementById("now").textContent === "0:09");
	await page.click("#peek-here");
	assert.equal(await text("#peek-status"), "Begins with 0:08 to 0:10, the place you chose.");
	await page.waitForNetworkIdle();
	assert.equal(Math.round((await saved()).peekAt), 29);
	await review.call(`recordings/${id}/clips/1`, "PUT", { start: 24, end: 29, status: "new" });
	await page.reload();
	await page.waitForFunction(() => !document.getElementById("export").disabled);
	assert.match(await text("#peek-status"), /too short/);
	assert.match(await text("#length"), /^5 seconds/);
});

test("the server only accepts a sensible layout", async () => {
	const send = async (pieces, mix = new Blob(["RIFF"]), peek) => {
		const form = new FormData();
		form.set("pieces", typeof pieces === "string" ? pieces : JSON.stringify(pieces));
		if (mix) form.set("mix", mix);
		if (peek) form.set("peek", peek);
		const response = await fetch(`${review.origin}/api/recordings/${id}/clips/1/short`, { method: "POST", headers: { origin: review.origin }, body: form });
		return response.status;
	};
	const whole = { x: 0, y: 0, w: 1, h: 1 };
	assert.equal(await send("nonsense"), 400);
	assert.equal(await send([]), 400);
	assert.equal(await send([null]), 400);
	assert.equal(await send([{ box: { ...whole, x: "0,movie=secret.mp4" }, height: 1920 }]), 400);
	assert.equal(await send([{ box: { ...whole, x: 0.5 }, height: 1920 }]), 400);
	assert.equal(await send([{ box: whole, height: 1000 }]), 400);
	const inset = (place, behind = whole) => send([{ box: whole, height: 1920, place, behind }]);
	assert.equal(await inset({ x: 0, y: 0, w: "2,movie=secret.mp4", h: 2 }), 400);
	assert.equal(await inset({ x: 2, y: 0, w: 1080, h: 608 }), 400);
	assert.equal(await inset({ x: 0, y: 1400, w: 1080, h: 608 }), 400);
	assert.equal(await inset({ x: 0, y: 0, w: 1079, h: 608 }), 400);
	assert.equal(await inset({ x: 0, y: 0, w: 1080, h: 608 }, null), 400);
	assert.equal(await send([{ box: whole, height: 1920 }], null), 400);
	for (const peek of ["{", "null", '{"from":"0,movie=secret.mp4","to":1}', '{"from":5,"to":4}', '{"from":11,"to":13}']) {
		assert.equal(await send([{ box: whole, height: 1920 }], undefined, peek), 400);
	}
	assert.equal((await review.call(`recordings/${id}/parts/0/sound?track=9`)).status, 404);
});
