import { $, address, api, clamp, element, explain, time } from "./common.js";
import { drawPicture, drawTitle, facecamPart, HEIGHT, pieces, placeTitle, titleImage, WIDTH } from "./frame.js";
import { decode, renderMix, startMix, talkingCurve } from "./mix.js";

const LONG_FOR_REELS = 60;
const SHORT_LIMIT = 180;
const MAX_DRIFT = 0.12;
const ROLES = { all: "Everything", mic: "Mic", game: "Game", music: "Music", off: "Not used" };
const DEFAULTS = {
	layout: "facecam",
	gameX: 0.5,
	style: "plate",
	titleSeconds: 5,
	// Music is off, because YouTube and Instagram can block a video for it.
	levels: { all: 100, mic: 100, game: 100, music: 0 },
	duck: 60,
};
/** What belongs to one clip. Everything else carries over to the next Short. */
const OWN = { title: "", x: WIDTH / 2, y: 760 };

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

const clipLength = () => clip.end - clip.start;
const position = () => video.currentTime - offset;
const at = (...parts) => address("recordings", recording.id, ...parts);
const minutes = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function showProblem(error) {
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
		const { file, ...own } = clip.short ?? {};
		design = { ...DEFAULTS, ...last, ...OWN, ...own };
		design.levels = { ...DEFAULTS.levels, ...design.levels };

		const { startsAt, found } = recording.parts[clip.part];
		$("name").textContent = `${clip.labels.join(", ")}, ${time(startsAt + (clip.presses[0] ?? clip.start))}`;
		if (!found) throw new Error("The recording has moved. Go back to the clips and choose where it is now.");
		if (file) $("exported").textContent = `Exported as ${file}`;
		$("editor").hidden = false;
		drawControls();
		await Promise.all([loadVideo(), loadSounds(), document.fonts.load('850 88px "Anybody Wide"')]);
		$("loading").hidden = true;
		$("play").disabled = $("export").disabled = false;
		draw();
		if (shared.facecam === null && design.layout === "facecam") chooseFacecam();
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
	const { title, x, y, ...last } = design;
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

function drawControls() {
	if ($("title").value !== design.title) $("title").value = design.title;
	$("title-seconds").value = String(design.titleSeconds);
	for (const button of $("styles").children) button.setAttribute("aria-pressed", String(button.dataset.style === design.style));
	for (const button of $("layouts").children) button.setAttribute("aria-pressed", String(button.dataset.layout === design.layout));
	$("move-facecam").hidden = design.layout !== "facecam";
	$("game-x").value = String(Math.round(design.gameX * 100));
	const side = Math.round(Math.abs(design.gameX - 0.5) * 200);
	slider($("game-x"), side ? `${side}% ${design.gameX < 0.5 ? "left" : "right"}` : "Center");

	const length = Math.round(clipLength());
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

function draw() {
	if (!video.videoWidth) return;
	drawPicture(context, video, stack());
	const hasTitle = Boolean(design.title.trim());
	const handle = $("title-handle");
	handle.hidden = !hasTitle;
	if (hasTitle) {
		const { x, y, width, height } = placeTitle(context, design);
		handle.style.left = `${(x / WIDTH) * 100}%`;
		handle.style.top = `${(y / HEIGHT) * 100}%`;
		handle.style.width = `${(width / WIDTH) * 100}%`;
		handle.style.height = `${(height / HEIGHT) * 100}%`;
		// While it is stopped, show the title even past its time, so it can be edited.
		if (video.paused || position() < titleSeconds()) drawTitle(context, design);
	}
	const seconds = clamp(position(), 0, clipLength());
	$("now").textContent = minutes(seconds);
	$("position").max = String(clipLength());
	$("position").value = String(seconds);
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
$("game-x").oninput = (event) => {
	design.gameX = event.target.value / 100;
	drawControls();
	draw();
};
$("game-x").onchange = store;

const handle = $("title-handle");
const moveTitle = (x, y) => {
	const placed = placeTitle(context, { ...design, x, y });
	Object.assign(design, { x: placed.x, y: placed.y });
	draw();
};
handle.addEventListener("pointerdown", (event) => {
	handle.setPointerCapture(event.pointerId);
	const box = $("frame").getBoundingClientRect();
	const from = placeTitle(context, design);
	const move = (e) => moveTitle(from.x + ((e.clientX - event.clientX) / box.width) * WIDTH, from.y + ((e.clientY - event.clientY) / box.height) * HEIGHT);
	$("clear-area").hidden = false;
	handle.addEventListener("pointermove", move);
	handle.addEventListener("lostpointercapture", () => {
		handle.removeEventListener("pointermove", move);
		$("clear-area").hidden = true;
		store();
	}, { once: true });
});
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
handle.addEventListener("keydown", (event) => {
	const arrow = ARROWS[event.key];
	if (!arrow) return;
	event.preventDefault();
	// Further than the distance at which it snaps to the center.
	const step = event.shiftKey ? 100 : 30;
	const { x, y } = placeTitle(context, design);
	moveTitle(x + arrow[0] * step, y + arrow[1] * step);
	store();
});
handle.addEventListener("focus", () => handle.matches(":focus-visible") && ($("clear-area").hidden = false));
handle.addEventListener("blur", () => ($("clear-area").hidden = true));

// Where the facecam is

let box;
function drawBox() {
	const place = (id, { x, y, w, h }) => Object.assign($(id).style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
	place("facecam-box", box);
	place("facecam-part", facecamPart(box, source()));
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
	shared.facecam = box;
	$("facecam").close();
	change({ layout: "facecam" });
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
	if (position() >= clipLength() - 0.1) await seek(0);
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
		if (position() >= clipLength()) video.pause();
		else if (mix && Math.abs(audio.currentTime - mix.startedAt - position()) > MAX_DRIFT) startSound();
		draw();
	}
	requestAnimationFrame(follow);
})();
$("play").onclick = togglePlay;
$("position").oninput = (event) => (video.currentTime = offset + Number(event.target.value));

// Export

async function exportShort() {
	if (exporting || $("export").disabled) return;
	exporting = true;
	$("export").disabled = true;
	$("problem").hidden = true;
	$("exported").textContent = "Exporting. You can go on editing, but keep this page open.";
	try {
		const chosen = structuredClone(design);
		const form = new FormData();
		form.set("pieces", JSON.stringify(stack()));
		if (chosen.title.trim()) {
			form.set("title", await titleImage(chosen));
			form.set("titleSeconds", String(chosen.titleSeconds || Math.ceil(clipLength()) + 1));
		}
		form.set("mix", await renderMix(tracks, talking, chosen.levels, chosen.duck, clipLength()));
		const { short } = await api(at("clips", clip.id, "short"), "POST", form);
		$("exported").textContent = `Exported as ${short.file}`;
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
