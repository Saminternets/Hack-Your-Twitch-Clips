import { $, address, api, clamp, element, explain, time } from "./common.js";
import { captionAt, remakeCaptions, wordStarts } from "./captions.js";
import { drawPicture, drawText, HEIGHT, pieces, placeText, textImage, WIDTH } from "./frame.js";
import { decode, loudestMoment, renderMix, startMix, talkingCurve } from "./mix.js";

const LONG_FOR_REELS = 60;
const SHORT_LIMIT = 180;
const MAX_DRIFT = 0.12;
/** Seconds a clip has to grow before its captions are worth making again. */
const NOTICEABLE = 0.5;
const ROLES = { all: "Everything", mic: "Mic", game: "Game", music: "Music", off: "Not used" };
/** How large each picture is and which part of it shows. A zoom of 1 shows all of it. */
const SIZES = { facecamSize: 0.32, facecamZoom: 1, facecamX: 0.5, facecamY: 0.5, gameZoom: 1.4, gameX: 0.5, gameY: 0.5 };
const DEFAULTS = {
	layout: "facecam",
	...SIZES,
	style: "plate",
	titleSeconds: 5,
	captionStyle: "outline",
	autoCaptions: true,
	lightWords: true,
	peekSeconds: 0,
	captionX: WIDTH / 2,
	captionY: 1120,
	// Music is off, because YouTube and Instagram can block a video for it.
	levels: { all: 100, mic: 100, game: 100, music: 0 },
	duck: 60,
};
/** What belongs to one clip. Everything else carries over to the next Short. Caption times are in the recording. */
const OWN = { title: "", x: WIDTH / 2, y: 760, captions: [], captioned: null, peekAt: null };

const video = $("video");
const context = $("picture").getContext("2d");
context.scale($("picture").width / WIDTH, $("picture").height / HEIGHT);

let recording;
let clip;
let design;
/** Set once for every Short: the facecam's box, and what is on each audio track. */
let shared;
/** Where the clip starts in the loaded video. */
let offset = 0;
let sounds = [];
let mix = null;
let audio = null;
let exporting = false;
/** Ends when the captions that are being made are ready. An export waits for them. */
let captioning = Promise.resolve();

const clipLength = () => clip.end - clip.start;
const position = () => video.currentTime - offset;
const at = (...parts) => address("recordings", recording.id, ...parts);
/** A player can stop a hair before the time it was asked for, and that shouldn't show as a second less. */
const minutes = (time) => {
	const seconds = Math.floor(time + 0.001);
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** Whether the clip page opened this to export a Short with the usual design, without anyone looking. */
const isAlone = location.search === "?alone";
const tell = (message) => isAlone && parent.postMessage(message, location.origin);

function showProblem(error) {
	tell({ error: explain(error) });
	$("problem").textContent = explain(error);
	$("problem").hidden = false;
}

// Opening

async function open() {
	const [id = "", clipId = ""] = location.hash.slice(1).split("/").map(decodeURIComponent);
	try {
		const [opened, settings] = await Promise.all([api(address("recordings", id)), api("settings")]);
		recording = opened;
		clip = recording.clips.find((c) => c.id === clipId);
		if (!clip) throw new Error("That clip isn't in the list any more. Go back and choose another.");
		$("back").href = `/#${address(id, clipId)}`;
		const { last, ...rest } = settings.short;
		shared = { facecam: null, roles: [], ...rest };
		const { file, exported, ...own } = clip.short ?? {};
		design = { ...DEFAULTS, ...last, ...OWN, ...own };
		design.levels = { ...DEFAULTS.levels, ...design.levels };

		const { startsAt, found } = recording.parts[clip.part];
		$("name").textContent = `${clip.labels.join(", ")}, ${time(startsAt + (clip.presses[0] ?? clip.start))}`;
		if (!found) throw new Error("The recording has moved. Go back to the clips and choose where it is now.");
		if (file) $("exported").textContent = `Exported as ${file}`;
		$("editor").hidden = false;
		drawControls();
		drawCaptionList();
		await Promise.all([loadVideo(), loadSounds(), document.fonts.load('850 88px "Anybody Wide"')]);
		$("loading").hidden = true;
		$("play").disabled = $("export").disabled = false;
		draw();
		if (shared.facecam === null && design.layout === "facecam" && !isAlone) chooseFacecam();
		await captionsByItself();
		if (isAlone && $("problem").hidden) {
			tell({ step: "Making the video." });
			await exportShort();
		}
	} catch (error) {
		$("loading").textContent = "The clip could not be loaded";
		showProblem(error);
	}
}

async function loadVideo() {
	const view = await api(`${at("parts", clip.part, "preview")}?from=${clip.start}&to=${clip.end}`);
	offset = clip.start - view.from;
	video.src = view.video;
	await new Promise((ready, failed) => {
		video.onloadeddata = ready;
		video.onerror = () => failed(new Error("This clip can't be played."));
	});
	await seek(0);
}

/** Loads every track, so a role can be changed without waiting. */
async function loadSounds() {
	const { tracks } = recording.parts[clip.part];
	sounds = await Promise.all(
		Array.from({ length: tracks }, async (_, track) => {
			const response = await fetch(`/api/${at("parts", clip.part, "sound")}?track=${track}&from=${clip.start}&to=${clip.end}`);
			if (!response.ok) throw new Error((await response.json()).error);
			return decode(await response.arrayBuffer());
		}),
	);
	useRoles();
}

// Changing the design

/** Keeps the design for this clip, and as the starting point for the next one. */
function store() {
	const { title, x, y, captions, captioned, peekAt, ...last } = design;
	const failed = (error) => showProblem(error);
	api(at("clips", clip.id, "short"), "PUT", design).catch(failed);
	api("settings", "PUT", { short: { ...shared, last } }).catch(failed);
}

function change(changes) {
	Object.assign(design, changes);
	drawControls();
	draw();
	store();
}

const slider = (input, text, value) => {
	const label = input.closest(".sc-slider");
	label.style.setProperty("--v", `${((input.value - input.min) / (input.max - input.min)) * 100}%`);
	label.classList.toggle("is-off", value === 0);
	label.querySelector("output").textContent = text;
};

/** The sliders that set a share of something, and where each is kept in the design. */
const PERCENTAGES = { "facecam-size": "facecamSize", "facecam-zoom": "facecamZoom", "game-zoom": "gameZoom", "game-x": "gameX" };
const zoomText = (zoom, whole) => (zoom === 1 ? whole : `${Math.round(zoom * 100)}%${zoom < 1 ? ", past its box" : ""}`);

function drawControls() {
	if ($("title").value !== design.title) $("title").value = design.title;
	$("title-seconds").value = String(design.titleSeconds);
	for (const button of $("styles").children) button.setAttribute("aria-pressed", String(button.dataset.style === design.style));
	for (const button of $("layouts").children) button.setAttribute("aria-pressed", String(button.dataset.layout === design.layout));
	$("caption-style").value = design.captionStyle;
	$("auto-captions").checked = design.autoCaptions;
	$("light-words").checked = design.lightWords;
	drawPeek();
	const hasFacecam = design.layout === "facecam";
	for (const control of document.querySelectorAll(".for-facecam")) control.hidden = !hasFacecam;
	for (const [name, key] of Object.entries(PERCENTAGES)) $(name).value = String(Math.round(design[key] * 100));
	slider($("facecam-size"), `${$("facecam-size").value}% of the height`);
	slider($("facecam-zoom"), zoomText(design.facecamZoom, "Whole facecam"));
	slider($("game-zoom"), zoomText(design.gameZoom, "Whole game"));
	const side = Math.round(Math.abs(design.gameX - 0.5) * 200);
	slider($("game-x"), side ? `${side}% ${design.gameX < 0.5 ? "left" : "right"}` : "Center");

	const length = Math.round(clipLength() + peekLength());
	$("length").textContent =
		length > SHORT_LIMIT ? `${length} seconds long, over the 3 minute limit for Shorts. Go back to make it shorter.`
		: length > LONG_FOR_REELS ? `${length} seconds long. Clips under 60 seconds are easier to watch to the end.`
		: `${length} seconds long.`;
}

/** Works out what each track is. Until the person says so, only the first one plays, as OBS puts everything there. */
function rolesInUse() {
	const roles = sounds.map((_, track) => shared.roles[track] ?? (track === 0 && !shared.roles.length ? "all" : "off"));
	if (roles.length && roles.every((role) => role === "off")) roles[0] = "all";
	return roles;
}

let tracks = [];
let talking = null;
function useRoles() {
	const roles = rolesInUse();
	tracks = sounds.map((buffer, i) => ({ buffer, role: roles[i] })).filter(({ role }) => role !== "off");
	const mics = tracks.filter(({ role }) => role === "mic").map(({ buffer }) => buffer);
	const canLower = mics.length > 0 && tracks.some(({ role }) => role === "game" || role === "music");
	talking = canLower ? talkingCurve(mics) : null;
	// What you said is a better guess at the best moment than what the game did.
	loudest = loudestMoment(mics.length ? mics : tracks.map(({ buffer }) => buffer));
	drawControls();

	const makeSlider = (name, max, value, describe, set) => {
		const input = element("input", { type: "range", min: "0", max: String(max), step: "5", value: String(value) });
		const label = element("label", { className: "sc-slider" }, element("span", { className: "label", textContent: name }), element("output"), input);
		const show = () => slider(input, Number(input.value) ? describe(input.value) : "Off", Number(input.value));
		input.oninput = () => {
			set(Number(input.value));
			show();
			mix?.change(design.levels, design.duck);
		};
		input.onchange = store;
		show();
		return label;
	};
	const used = Object.keys(ROLES).filter((role) => tracks.some((track) => track.role === role));
	$("sound").replaceChildren(
		...used.map((role) =>
			makeSlider(role === "all" ? "Volume" : ROLES[role], 200, design.levels[role], (v) => `${v}%`, (v) => (design.levels = { ...design.levels, [role]: v })),
		),
		...(canLower ? [makeSlider("Lower the game while I talk", 100, design.duck, (v) => `by ${v}%`, (v) => (design.duck = v))] : []),
	);
	if (!sounds.length) $("sound").replaceChildren(element("p", { className: "sc-muted", textContent: "This recording has no sound." }));

	$("tracks").hidden = sounds.length < 2;
	if (sounds.length > 1 && !shared.roles.length) $("tracks").open = true;
	$("track-list").replaceChildren(
		...roles.map((role, track) => {
			const options = Object.entries(ROLES).map(([value, textContent]) => element("option", { value, textContent }));
			const select = element("select", { className: "sc-field" }, ...options);
			select.value = role;
			select.onchange = () => setRole(track, select.value);
			return element("label", {}, `Track ${track + 1}`, select);
		}),
	);
	if (!video.paused) startSound();
}

function setRole(track, role) {
	const roles = rolesInUse();
	roles[track] = role;
	// A track with everything on it would double whatever is also used on its own.
	if (role !== "off") roles.forEach((other, i) => {
		if (i !== track && (role === "all" || other === "all")) roles[i] = "off";
	});
	shared.roles = roles;
	useRoles();
	store();
}

// The picture

const source = () => ({ width: video.videoWidth, height: video.videoHeight });
const stack = () => pieces(design, shared.facecam, source());
const titleSeconds = () => design.titleSeconds || Infinity;

// The two texts, with where each one's place is kept in the design.
const TEXTS = {
	title: { x: "x", y: "y", text: () => design.title, style: () => design.style },
	caption: { x: "captionX", y: "captionY", text: (seconds) => captionAt(design.captions, clip.start + seconds)?.text ?? "", style: () => design.captionStyle, lit: litWord },
};
/** Which word of the caption is being said, as its number in the caption. */
function litWord(seconds) {
	const caption = design.lightWords && captionAt(design.captions, clip.start + seconds);
	return caption ? Math.max(0, wordStarts(caption).findLastIndex((start) => start <= clip.start + seconds)) : undefined;
}
const textItem = (name, seconds) => {
	const { x, y, text, style, lit } = TEXTS[name];
	return { text: text(seconds), style: style(), x: design[x], y: design[y], lit: lit?.(seconds) };
};
/** The texts on screen at a moment in the clip, which comes this long after the Short began. */
function textsAt(seconds, sinceStart) {
	const title = sinceStart < titleSeconds() ? [textItem("title", seconds)] : [];
	return [...title, textItem("caption", seconds)].filter(({ text }) => text.trim());
}

function draw() {
	if (!video.videoWidth) return;
	drawPicture(context, video, stack());
	drawAreas();
	const seconds = clamp(position(), 0, clipLength());
	for (const name of Object.keys(TEXTS)) {
		const item = textItem(name, seconds);
		const handle = $(`${name}-handle`);
		handle.hidden = !item.text.trim();
		if (handle.hidden) continue;
		const { x, y, width, height } = placeText(context, item);
		handle.style.left = `${(x / WIDTH) * 100}%`;
		handle.style.top = `${(y / HEIGHT) * 100}%`;
		handle.style.width = `${(width / WIDTH) * 100}%`;
		handle.style.height = `${(height / HEIGHT) * 100}%`;
		// While it is stopped, show the title even past its time, so it can be edited.
		if (name === "caption" || video.paused || sinceStart() < titleSeconds()) drawText(context, item);
	}
	const current = captionAt(design.captions, clip.start + seconds);
	[...$("captions").children].forEach((row) => row.classList.toggle("is-current", row.caption === current));
	$("now").textContent = minutes(peeking ? 0 : seconds);
	$("position").max = String(clipLength());
	$("position").value = String(peeking ? 0 : seconds);
}

$("title").oninput = () => {
	design.title = $("title").value;
	draw();
};
$("title").onchange = store;
$("title-seconds").onchange = (event) => change({ titleSeconds: Number(event.target.value) });
$("styles").onclick = ({ target }) => target.dataset.style && change({ style: target.dataset.style });
$("layouts").onclick = ({ target }) => {
	const { layout } = target.dataset;
	if (!layout) return;
	change({ layout });
	if (layout === "facecam" && !shared.facecam) chooseFacecam();
};
for (const [name, key] of Object.entries(PERCENTAGES)) {
	$(name).oninput = (event) => {
		design[key] = event.target.value / 100;
		drawControls();
		draw();
	};
	$(name).onchange = store;
}
$("reset-sizes").onclick = () => change(SIZES);

// Dragging a picture moves it within its area, as far as there is more of it to show.
const AREAS = { "facecam-area": { x: "facecamX", y: "facecamY" }, "game-area": { x: "gameX", y: "gameY" } };

/** The area each picture takes up, with how far it can move in pixels of the Short. */
function areas() {
	const stacked = stack();
	const names = stacked.length > 1 ? ["facecam-area", "game-area"] : ["game-area"];
	let top = 0;
	return Object.fromEntries(stacked.map(({ box, height, place = { w: WIDTH, h: height } }, i) => {
		// What is cut off is the whole picture at this zoom, less what shows.
		const isGame = names[i] === "game-area";
		const whole = isGame ? { w: 1, h: 1 } : { w: Math.max(box.w, shared.facecam.w), h: Math.max(box.h, shared.facecam.h) };
		const area = { top, height, spareX: place.w * (whole.w / box.w - 1), spareY: place.h * (whole.h / box.h - 1) };
		top += height;
		return [names[i], area];
	}));
}
function drawAreas() {
	const shown = areas();
	for (const name of Object.keys(AREAS)) {
		$(name).hidden = !shown[name];
		if (!shown[name]) continue;
		$(name).style.top = `${(shown[name].top / HEIGHT) * 100}%`;
		$(name).style.height = `${(shown[name].height / HEIGHT) * 100}%`;
	}
}
for (const [name, keys] of Object.entries(AREAS)) {
	const area = $(name);
	/** Moves the picture by a distance in the Short, from where it was. */
	const moveBy = (from, x, y) => {
		const { spareX, spareY } = areas()[name];
		if (spareX > 1) design[keys.x] = clamp(from.x - x / spareX, 0, 1);
		if (spareY > 1) design[keys.y] = clamp(from.y - y / spareY, 0, 1);
		drawControls();
		draw();
	};
	const current = () => ({ x: design[keys.x], y: design[keys.y] });
	area.addEventListener("pointerdown", (event) => {
		area.setPointerCapture(event.pointerId);
		const scale = WIDTH / $("frame").getBoundingClientRect().width;
		const from = current();
		const move = (e) => moveBy(from, (e.clientX - event.clientX) * scale, (e.clientY - event.clientY) * scale);
		area.addEventListener("pointermove", move);
		area.addEventListener("lostpointercapture", () => {
			area.removeEventListener("pointermove", move);
			store();
		}, { once: true });
	});
	area.addEventListener("keydown", (event) => {
		const arrow = ARROWS[event.key];
		if (!arrow) return;
		event.preventDefault();
		const step = event.shiftKey ? 100 : 30;
		moveBy(current(), arrow[0] * step, arrow[1] * step);
		store();
	});
}

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
for (const [name, keys] of Object.entries(TEXTS)) {
	const handle = $(`${name}-handle`);
	const place = () => placeText(context, textItem(name, position()));
	const moveTo = (x, y) => {
		design[keys.x] = x;
		design[keys.y] = y;
		const placed = place();
		design[keys.x] = placed.x;
		design[keys.y] = placed.y;
		draw();
	};
	handle.addEventListener("pointerdown", (event) => {
		video.pause(); // The caption would change while it is being dragged.
		handle.setPointerCapture(event.pointerId);
		const box = $("frame").getBoundingClientRect();
		const from = place();
		const move = (e) => moveTo(from.x + ((e.clientX - event.clientX) / box.width) * WIDTH, from.y + ((e.clientY - event.clientY) / box.height) * HEIGHT);
		$("clear-area").hidden = false;
		handle.addEventListener("pointermove", move);
		handle.addEventListener("lostpointercapture", () => {
			handle.removeEventListener("pointermove", move);
			$("clear-area").hidden = true;
			store();
		}, { once: true });
	});
	handle.addEventListener("keydown", (event) => {
		const arrow = ARROWS[event.key];
		if (!arrow) return;
		event.preventDefault();
		video.pause();
		// Further than the distance at which it snaps to the center.
		const step = event.shiftKey ? 100 : 30;
		const { x, y } = place();
		moveTo(x + arrow[0] * step, y + arrow[1] * step);
		store();
	});
	handle.addEventListener("focus", () => handle.matches(":focus-visible") && ($("clear-area").hidden = false));
	handle.addEventListener("blur", () => ($("clear-area").hidden = true));
}

// Captions

function drawCaptionList() {
	const inClip = design.captions.filter(({ start, end }) => end > clip.start && start < clip.end);
	const { start = 0, end = Infinity } = design.captioned ?? {};
	if (clip.start < start - NOTICEABLE || clip.end > end + NOTICEABLE) {
		$("caption-status").textContent = "The clip is longer than when these captions were made. Make them again to add the rest. Lines you corrected stay.";
	}
	$("make-captions").textContent = design.captions.length ? "Make them again" : "Make captions";
	$("captions").replaceChildren(
		...inClip.map((caption) => {
			const input = element("input", { className: "sc-field", value: caption.text, spellcheck: true });
			input.setAttribute("aria-label", `Caption at ${minutes(Math.max(0, caption.start - clip.start))}`);
			input.oninput = () => {
				caption.text = input.value;
				caption.edited = true;
				draw();
			};
			input.onchange = store;
			// Show the caption that is being corrected.
			input.onfocus = () => {
				video.pause();
				peeking = false;
				video.currentTime = offset + Math.max(0, caption.start - clip.start) + 0.01;
			};
			const row = element("li", {}, element("span", { className: "sc-time", textContent: minutes(Math.max(0, caption.start - clip.start)) }), input);
			return Object.assign(row, { caption });
		}),
	);
}

/** Follows the download of the speech model, which happens before the first captions. */
async function showSpeechStatus() {
	const { downloading, share } = await api("speech").catch(() => ({}));
	if (!$("make-captions").disabled) return;
	$("caption-status").textContent = downloading
		? `Downloading the speech model, ${Math.round(share * 100)}%. This happens once.`
		: "Listening to the clip. You can go on editing.";
}

async function makeCaptions() {
	if (!sounds.length) return ($("caption-status").textContent = "This recording has no sound.");
	const roles = rolesInUse();
	// The mic alone is easiest to understand. Without one, listen to what plays.
	const track = Math.max(0, roles.includes("mic") ? roles.indexOf("mic") : roles.findIndex((role) => role !== "off"));
	$("make-captions").disabled = true;
	$("problem").hidden = true;
	await showSpeechStatus();
	const following = setInterval(showSpeechStatus, 1000);
	try {
		const words = await api(at("clips", clip.id, "captions"), "POST", { track, isMic: roles[track] === "mic", start: clip.start, end: clip.end });
		design.captions = remakeCaptions(words, design.captions);
		design.captioned = { start: clip.start, end: clip.end };
		$("caption-status").textContent = design.captions.length ? "Check the words. Empty a line to leave it out." : "No speech was heard in this clip.";
		drawCaptionList();
		draw();
		store();
	} catch (error) {
		$("caption-status").textContent = "";
		showProblem(error);
	} finally {
		clearInterval(following);
		$("make-captions").disabled = false;
	}
}
/** Makes captions for a clip that has none yet. The first time is left to the person, since it is a large download. */
async function captionsByItself() {
	if (!design.autoCaptions || design.captioned || !sounds.length || !(await api("speech")).ready) return;
	tell({ step: "Writing the captions." });
	await startCaptions();
}
const startCaptions = () => (captioning = makeCaptions());
$("make-captions").onclick = startCaptions;
$("auto-captions").onchange = (event) => {
	change({ autoCaptions: event.target.checked });
	void captionsByItself().catch(showProblem);
};
$("caption-style").onchange = (event) => change({ captionStyle: event.target.value });

$("light-words").onchange = (event) => change({ lightWords: event.target.checked });

// Beginning with the best moment: a second or two of it plays first, and then the clip from its start.

/** Whether the preview is playing that now. */
let peeking = false;
let loudest = 0;
/** The moment to begin with, as a stretch of the clip. Nothing when it is turned off or the clip is too short for it. */
function peek() {
	const lasts = design.peekSeconds;
	if (!lasts || clipLength() < lasts * 3) return null;
	const middle = design.peekAt === null ? loudest : design.peekAt - clip.start;
	const from = clamp(middle - lasts / 2, 0, clipLength() - lasts);
	return { from, to: from + lasts };
}
/** Goes to the start of the clip if the preview was before it. */
function stopPeeking() {
	video.pause();
	if (peeking) video.currentTime = offset;
	peeking = false;
}
const peekLength = () => (peek() ? design.peekSeconds : 0);
/** How long the Short has been playing. */
const sinceStart = () => (peeking ? position() - peek().from : position() + peekLength());
function drawPeek() {
	$("peek-seconds").value = String(design.peekSeconds);
	const stretch = peek();
	$("peek-place").hidden = !design.peekSeconds;
	$("peek-loudest").hidden = design.peekAt === null;
	$("peek-status").textContent = !stretch
		? "This clip is too short to begin with a part of it."
		: `Begins with ${minutes(stretch.from)} to ${minutes(stretch.to)}, ${design.peekAt === null ? "the loudest part" : "the place you chose"}.`;
}
$("peek-seconds").onchange = (event) => {
	stopPeeking();
	change({ peekSeconds: Number(event.target.value) });
};
$("peek-here").onclick = () => {
	const peekAt = clip.start + clamp(position(), 0, clipLength());
	stopPeeking();
	change({ peekAt });
};
$("peek-loudest").onclick = () => {
	stopPeeking();
	change({ peekAt: null });
};

// Where the facecam is

let box;
function drawBox() {
	const { x, y, w, h } = box;
	Object.assign($("facecam-box").style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
}
function chooseFacecam() {
	video.pause();
	const frame = $("facecam-frame");
	frame.width = video.videoWidth;
	frame.height = video.videoHeight;
	frame.getContext("2d").drawImage(video, 0, 0);
	box = { ...(shared.facecam || { x: 0.02, y: 0.7, w: 0.22, h: 0.28 }) };
	drawBox();
	$("facecam").showModal();
}
const MIN_BOX = 0.04;
$("facecam-picture").addEventListener("pointerdown", (event) => {
	const area = $("facecam-picture");
	area.setPointerCapture(event.pointerId);
	const bounds = area.getBoundingClientRect();
	const point = (e) => [clamp((e.clientX - bounds.left) / bounds.width, 0, 1), clamp((e.clientY - bounds.top) / bounds.height, 0, 1)];
	const [startX, startY] = point(event);
	const move = (e) => {
		const [x, y] = point(e);
		const [w, h] = [Math.abs(x - startX), Math.abs(y - startY)];
		if (w < MIN_BOX || h < MIN_BOX) return; // A click alone doesn't lose the box there was.
		box = { x: Math.min(x, startX), y: Math.min(y, startY), w, h };
		drawBox();
	};
	area.addEventListener("pointermove", move);
	area.addEventListener("lostpointercapture", () => area.removeEventListener("pointermove", move), { once: true });
});
$("facecam-box").addEventListener("keydown", (event) => {
	const arrow = ARROWS[event.key];
	if (!arrow) return;
	event.preventDefault();
	const [x, y] = arrow.map((direction) => direction * 0.01);
	if (event.shiftKey) {
		box.w = clamp(box.w + x, MIN_BOX, 1 - box.x);
		box.h = clamp(box.h + y, MIN_BOX, 1 - box.y);
	} else {
		box.x = clamp(box.x + x, 0, 1 - box.w);
		box.y = clamp(box.y + y, 0, 1 - box.h);
	}
	drawBox();
});
$("move-facecam").onclick = chooseFacecam;
$("use-facecam").onclick = () => {
	const isSame = ["x", "y", "w", "h"].every((side) => shared.facecam?.[side] === box[side]);
	const { facecamZoom, facecamX, facecamY } = SIZES;
	shared.facecam = box;
	$("facecam").close();
	// Zooming was for the old box. A new one starts out showing all of it.
	change({ layout: "facecam", ...(!isSame && { facecamZoom, facecamX, facecamY }) });
};
$("no-facecam").onclick = () => {
	$("facecam").close();
	change({ layout: "game" });
};
// Closing it without an answer leaves nothing to put on top.
$("facecam").addEventListener("cancel", () => shared.facecam || change({ layout: "game" }));

// Playing. The video is silent, and the mix plays beside it.

const seek = (seconds) =>
	new Promise((done) => {
		video.addEventListener("seeked", done, { once: true });
		video.currentTime = offset + seconds;
	});

async function togglePlay() {
	if ($("play").disabled) return;
	if (!video.paused) return video.pause();
	audio ??= new AudioContext();
	await audio.resume();
	const isAtEnd = !peeking && position() >= clipLength() - 0.1;
	if (peek() && (isAtEnd || position() < 0.05)) {
		peeking = true;
		await seek(peek().from);
	} else if (isAtEnd) await seek(0);
	await video.play();
}
function startSound() {
	stopSound();
	if (audio) mix = startMix(audio, tracks, talking, design.levels, design.duck, position());
}
function stopSound() {
	mix?.stop();
	mix = null;
}
video.addEventListener("playing", startSound);
for (const event of ["pause", "waiting", "seeking"]) video.addEventListener(event, stopSound);
video.addEventListener("play", () => ($("play").textContent = "Pause"));
video.addEventListener("pause", () => {
	$("play").textContent = "Play";
	draw();
});
video.addEventListener("seeked", () => {
	draw();
	if (!video.paused) startSound();
});
(function follow() {
	if (!video.paused) {
		if (peeking && !video.seeking && position() >= peek().to) {
			peeking = false;
			video.currentTime = offset;
		} else if (position() >= clipLength()) video.pause();
		else if (mix && Math.abs(audio.currentTime - mix.startedAt - position()) > MAX_DRIFT) startSound();
		draw();
	}
	requestAnimationFrame(follow);
})();
$("play").onclick = togglePlay;
$("position").oninput = (event) => {
	peeking = false;
	video.currentTime = offset + Number(event.target.value);
};

// Export

/** The texts from start to end of the Short, as stretches in which nothing changes. */
function textTimeline() {
	const spoken = design.captions.flatMap((caption) => [caption.start, caption.end, ...(design.lightWords ? wordStarts(caption) : [])]).map((time) => time - clip.start);
	let before = 0;
	const parts = [peek(), { from: 0, to: clipLength() }].filter(Boolean);
	const stretches = parts.flatMap(({ from, to }) => {
		const begins = before - from;
		const changes = [titleSeconds() - begins, ...spoken].filter((seconds) => seconds > from && seconds < to).map((seconds) => Math.round(seconds * 1000) / 1000);
		const times = [...new Set([from, ...changes, to])].sort((a, b) => a - b);
		before += to - from;
		return times.slice(1).map((end, i) => {
			const middle = (times[i] + end) / 2;
			return { seconds: end - times[i], items: textsAt(middle, middle + begins) };
		});
	});
	return stretches.some(({ items }) => items.length) ? stretches.filter(({ seconds }) => seconds >= 0.001) : [];
}

async function exportShort() {
	if (exporting || $("export").disabled) return;
	exporting = true;
	$("export").disabled = true;
	$("problem").hidden = true;
	if ($("make-captions").disabled) $("exported").textContent = "Waiting for the captions, then exporting.";
	await captioning;
	$("exported").textContent = "Exporting. You can go on editing, but keep this page open.";
	try {
		const chosen = structuredClone(design);
		const form = new FormData();
		form.set("pieces", JSON.stringify(stack()));
		for (const { seconds, items } of textTimeline()) {
			form.append("text", await textImage(items));
			form.append("textSeconds", seconds.toFixed(3));
		}
		const first = peek();
		if (first) form.set("peek", JSON.stringify(first));
		form.set("mix", await renderMix(tracks, talking, chosen.levels, chosen.duck, clipLength(), first));
		const { short } = await api(at("clips", clip.id, "short"), "POST", form);
		$("exported").textContent = `Exported as ${short.file}`;
		tell({ file: short.file });
	} catch (error) {
		$("exported").textContent = "Nothing was exported.";
		showProblem(error);
	} finally {
		exporting = false;
		$("export").disabled = false;
	}
}
$("export").onclick = exportShort;
window.addEventListener("beforeunload", (event) => exporting && event.preventDefault());

document.addEventListener("keydown", (event) => {
	if (!clip || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
	if (event.target.closest("dialog")) return;
	if (event.target.closest("textarea, select, input:not([type=range])")) {
		if (event.key === "Escape") event.target.blur(); // So the shortcuts work again.
		return;
	}
	const isSpace = event.key === " " && !event.target.closest("button, summary, a");
	if (!isSpace && event.key.toLowerCase() !== "e") return;
	event.preventDefault();
	void (isSpace ? togglePlay() : exportShort());
});

window.addEventListener("hashchange", () => location.reload());
void open();
