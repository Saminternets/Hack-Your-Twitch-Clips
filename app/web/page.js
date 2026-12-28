/** Seconds of video on each side of a clip. The server uses the same number to get the first clip ready. */
const MARGIN = 30;
const SHAPES = { Funny: "funny", "Big play": "play", Story: "story" };
const LABELS = ["Funny", "Big play", "Story", "Mark"];
const SHORT_LIMIT = 180;
/** A second S or X this soon after a clip appears was meant for the clip before it. */
const DOUBLE_PRESS_MS = 500;
const SLOW_LOAD_MS = 4000;

const $ = (id) => document.getElementById(id);
const video = $("video");

let recording = null;
let clip = null;
/** The stretch of recording that can be played now: which file, from and to in seconds, and its waveform. */
let view = null;
/** The stretch being loaded, if any. */
let loading = null;
let readyAt = 0;
let stopAtEnd = false;
let loadCount = 0;
let openCount = 0;

// Small helpers

const element = (tag, props = {}, ...children) => {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children);
	return node;
};
const shape = (label) => {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
	use.setAttribute("href", `#shape-${SHAPES[label] ?? "mark"}`);
	svg.setAttribute("class", "sc-shape");
	svg.setAttribute("aria-hidden", "true");
	svg.append(use);
	return svg;
};
const time = (seconds) => {
	const s = Math.max(0, Math.floor(seconds));
	const pad = (n) => String(n).padStart(2, "0");
	return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const isTyping = (target) => target.closest("input, select, dialog");

async function api(path, method = "GET", data) {
	const response = await fetch(`/api/${path}`, { method, body: data && JSON.stringify(data) }).catch(() => {
		throw new Error("The clipper isn't running. Check that Stream Deck is open, then reload this page.");
	});
	const result = await response.json();
	if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code });
	return result;
}
const at = (...parts) => ["recordings", recording.id, ...parts].map(encodeURIComponent).join("/");

function showProblem(error, where = "problem") {
	const text =
		error.code === "ffmpeg-missing"
			? "The clipper needs ffmpeg to read video. Open Terminal, run: winget install Gyan.FFmpeg, then restart Stream Deck."
			: error.message;
	$(where).replaceChildren(element("div", {}, text));
	$(where).hidden = false;
}
// Problems with saving have their own place, so opening the next clip can't hide them.
const showSaveProblem = (error) => showProblem(error, "save-problem");
const clearProblem = (where = "problem") => ($(where).hidden = true);

// Where things are in the whole recording, which can be more than one file

const startOf = (part) => recording.parts[part].startsAt;
const partLength = (part) => {
	const next = recording.parts[part + 1];
	const furthest = Math.max(60, ...recording.clips.filter((c) => c.part === part).map((c) => c.end + MARGIN));
	return recording.parts[part].length ?? (next ? next.startsAt - startOf(part) : furthest);
};
const totalLength = () => startOf(recording.parts.length - 1) + partLength(recording.parts.length - 1);
const clipPosition = (c) => startOf(c.part) + (c.presses[0] ?? c.start);

// Recording list

async function showList() {
	const opening = ++openCount;
	closeVideo();
	recording = clip = null;
	const recordings = await api("recordings");
	if (opening !== openCount) return;
	$("title").textContent = "Your recordings";
	$("progress").textContent = "";
	$("all").hidden = $("review").hidden = true;
	$("list").hidden = false;
	$("list").replaceChildren(
		...recordings.map(({ id, startedAt, clips, reviewed }) =>
			element(
				"a",
				{ className: "recording", href: `#${id}` },
				element("span", { className: "label", textContent: recordingName(startedAt) }),
				element("span", { className: "sc-muted", textContent: clips ? `${reviewed} of ${count(clips, "clip")} reviewed` : "No marks" }),
			),
		),
	);
	if (!recordings.length) $("list").append(element("p", { textContent: "No recordings yet. Start recording in OBS and press a Stream Clipper button when something good happens." }));
}
const recordingName = (startedAt) =>
	startedAt ? new Date(startedAt).toLocaleString([], { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Recording";

// Review

async function showRecording(id) {
	const opening = ++openCount;
	closeVideo();
	recording = clip = null;
	$("list").hidden = $("review").hidden = true;
	$("title").textContent = "Opening the recording";
	const opened = await api(`recordings/${encodeURIComponent(id)}`);
	if (opening !== openCount) return;
	recording = opened;
	$("title").textContent = recordingName(recording.startedAt);
	$("all").hidden = $("review").hidden = false;
	$("list").hidden = true;
	const first = recording.clips.find((c) => c.status === "new") ?? recording.clips[0];
	if (first) await openClip(first);
	else await lookAt(0);
}

function draw() {
	if (!recording) return;
	const done = (status) => recording.clips.filter((c) => c.status === status).length;
	$("progress").textContent = `${done("saved")} saved, ${done("skipped")} skipped, ${done("new")} to go`;
	const total = totalLength();
	$("total").textContent = time(total);

	$("strip").replaceChildren(
		...recording.clips.map((c) => {
			const button = element("button", { title: `${c.labels.join(", ")} at ${time(clipPosition(c))}`, onclick: () => openClip(c) }, shape(c.labels[0]));
			button.classList.toggle("is-current", c.id === clip?.id);
			button.classList.toggle("is-skipped", c.status === "skipped");
			button.style.left = `${clamp((clipPosition(c) / total) * 100, 0, 100)}%`;
			return button;
		}),
		element("i", { id: "here" }),
	);

	$("clips").replaceChildren(
		...recording.clips.map((c) => {
			const state = c.saving ? "Saving" : { new: "Not reviewed", saved: "Saved", skipped: "Skipped" }[c.status];
			const thumb = element("img", { alt: "", loading: "lazy", src: `/api/${at("parts", c.part, "thumbnail")}?from=${c.presses[0] ?? c.start}` });
			thumb.onerror = () => (thumb.hidden = true);
			const row = element(
				"button",
				{ className: `sc-clip is-${c.status}`, onclick: () => openClip(c) },
				element("span", { className: "sc-clip-thumb" }, thumb),
				element(
					"span",
					{ className: "sc-clip-main" },
					element("span", { className: "sc-label" }, ...c.labels.map(shape), c.labels.join(", ")),
					element("span", { className: "sc-clip-state", textContent: state }),
				),
				element(
					"span",
					{ className: "sc-clip-times" },
					element("span", { className: "sc-time", textContent: time(clipPosition(c)) }),
					element("br"),
					element("span", { className: "small sc-muted", textContent: `${Math.round(c.end - c.start)} s` }),
				),
			);
			if (c.id === clip?.id) row.setAttribute("aria-current", "true");
			return element("li", {}, row);
		}),
	);
	$("clips").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });

	const joined = clip?.labels.join(", ");
	const labels = [...new Set([...(joined ? [joined] : []), ...LABELS])];
	$("label").replaceChildren(...labels.map((label) => element("option", { textContent: label })));
	$("label").value = joined ?? "Mark";
	$("skip").disabled = !clip?.id;
	$("skip").firstChild.data = clip?.status === "skipped" ? "Bring back " : "Skip ";
	$("save").firstChild.data = clip?.status === "saved" ? "Save again " : "Save clip ";
	$("save").disabled = Boolean(clip?.saving);
	if (clip?.file) $("saved-to").textContent = `Saved as ${clip.file}`;
	drawTrim();
}

function drawTrim() {
	if (!clip) return;
	const offset = startOf(clip.part);
	const length = Math.round(clip.end - clip.start);
	$("start").textContent = time(offset + clip.start);
	$("end").textContent = time(offset + clip.end);
	$("length").textContent = length > SHORT_LIMIT ? `${length} seconds, over the 3 minute limit for Shorts` : count(length, "second");
	if (!view) return;

	const percent = (seconds) => `${clamp(((seconds - view.from) / (view.to - view.from)) * 100, 0, 100)}%`;
	const width = view.peaks.length || 1;
	const wave = $("wave");
	wave.setAttribute("viewBox", `0 0 ${width} 100`);
	wave.innerHTML = view.peaks.map((peak, i) => `<rect x="${i + 0.2}" y="${50 - peak * 46}" width=".6" height="${Math.max(2, peak * 92)}"/>`).join("");

	const area = $("clip-area");
	const inside = wave.cloneNode(true);
	inside.removeAttribute("id");
	area.replaceChildren(inside);
	area.style.left = percent(clip.start);
	area.style.right = `calc(100% - ${percent(clip.end)})`;
	const track = $("track").clientWidth;
	inside.style.width = `${track}px`;
	inside.style.left = `${-((clip.start - view.from) / (view.to - view.from)) * track}px`;

	for (const edge of ["start", "end"]) {
		const handle = $(`handle-${edge}`);
		handle.style.left = percent(clip[edge]);
		handle.setAttribute("aria-valuemin", String(offset + view.from));
		handle.setAttribute("aria-valuemax", String(offset + view.to));
		handle.setAttribute("aria-valuenow", String(offset + clip[edge]));
		handle.setAttribute("aria-valuetext", time(offset + clip[edge]));
	}
	$("presses").replaceChildren(
		...clip.presses.filter((press) => press >= view.from && press <= view.to).map((press) => {
			const line = element("div", { className: "sc-trim-press" }, shape(clip.labels[0]));
			line.style.left = percent(press);
			return line;
		}),
	);
}

function drawPlayhead() {
	if (!view) return;
	const seconds = view.from + video.currentTime;
	$("now").textContent = time(startOf(view.part) + seconds);
	$("playhead").style.left = `${clamp((video.currentTime / (view.to - view.from)) * 100, 0, 100)}%`;
	const here = $("here");
	if (here) here.style.left = `${clamp(((startOf(view.part) + seconds) / totalLength()) * 100, 0, 100)}%`;
}

/** Stops the video and lets go of it, so nothing can be edited against the wrong footage. */
function closeVideo() {
	loadCount++;
	view = loading = null;
	video.pause();
	video.removeAttribute("src");
	video.load();
}

/** Loads a stretch of the recording and goes to a time in it. */
async function loadStretch(part, from, to, goTo) {
	closeVideo();
	const load = loadCount;
	if (!recording.parts[part].found) return askForFile(part);
	loading = { part, from, to };
	$("loading").textContent = "Loading this part of the recording";
	$("loading").hidden = false;
	const slow = setTimeout(() => {
		if (load === loadCount) $("loading").textContent = "Still loading. Some recording formats have to be converted first.";
	}, SLOW_LOAD_MS);
	try {
		const result = await api(`${at("parts", part, "preview")}?from=${from}&to=${to}`);
		if (load !== loadCount) return; // Something else was opened in the meantime.
		video.src = result.video;
		await new Promise((ready, failed) => {
			video.onloadedmetadata = ready;
			video.onerror = () => failed(new Error("This part of the recording can't be played."));
		});
		if (load !== loadCount) return;
		clearProblem();
		view = { ...result, part };
		loading = null;
		readyAt = performance.now();
		video.currentTime = clamp(goTo - view.from, 0, view.to - view.from);
		$("loading").hidden = true;
		drawTrim();
		drawPlayhead();
	} catch (error) {
		if (load !== loadCount) return;
		loading = null;
		$("loading").textContent = "This part of the recording could not be loaded";
		showProblem(error);
	} finally {
		clearTimeout(slow);
	}
}

async function openClip(next) {
	clip = next;
	stopAtEnd = true;
	const { part, start, end } = clip;
	const loaded = loadStretch(part, start - MARGIN, end + MARGIN, start);
	draw();
	await loaded;
	if (clip !== next || !view) return;
	const following = recording.clips[recording.clips.indexOf(clip) + 1];
	if (following && recording.parts[following.part].found) {
		// Get the next clip ready while this one is being watched.
		api(`${at("parts", following.part, "preview")}?from=${following.start - MARGIN}&to=${following.end + MARGIN}&later`).catch(() => {});
	}
}

/** Goes anywhere in the recording and selects a stretch there, which becomes a clip only if it is saved. */
async function lookAt(position) {
	const part = recording.parts.findLastIndex((p) => p.startsAt <= position);
	const seconds = position - startOf(part);
	const end = Math.min(partLength(part), seconds + 30);
	clip = { id: null, part, labels: ["Mark"], presses: [], start: Math.max(0, end - 30), end, status: "new" };
	stopAtEnd = false;
	const loaded = loadStretch(part, clip.start - MARGIN, clip.end + MARGIN, seconds);
	draw();
	await loaded;
}

function askForFile(part) {
	$("loading").hidden = true;
	const input = element("input", { className: "sc-field", placeholder: "D:\\Recordings\\stream.mkv", spellcheck: false });
	input.setAttribute("aria-label", "Path to the recording");
	const form = element("form", {}, input, element("button", { className: "sc-btn", textContent: "Use this file" }));
	form.onsubmit = async (event) => {
		event.preventDefault();
		try {
			const updated = await api(at("parts", part), "PUT", { path: input.value });
			const busy = new Map(recording.clips.filter((c) => c.saving).map((c) => [c.id, c]));
			recording.parts = updated.parts;
			recording.clips = updated.clips.map((c) => busy.get(c.id) ?? c);
			clip = recording.clips.find((c) => c.id === clip.id) ?? clip;
			clearProblem();
			draw();
			await loadStretch(part, clip.start - MARGIN, clip.end + MARGIN, clip.start);
		} catch (error) {
			message.textContent = error.message;
		}
	};
	const where = recording.parts[part].path;
	const message = element("span", {
		textContent: where ? `The recording isn't at ${where} any more. Paste where it is now to go on editing.` : "OBS didn't say where this recording was saved. Paste the path to the video to go on.",
	});
	$("problem").replaceChildren(element("div", {}, message, form));
	$("problem").hidden = false;
}

// Changing clips

let storing = Promise.resolve();

/** Changes the open clip and stores it. Changes are sent one at a time, so the newest is stored last. */
function store(changes) {
	Object.assign(clip, changes);
	draw();
	if (!clip.id) return;
	const target = clip;
	const path = at("clips", target.id);
	storing = storing.then(async () => {
		const { start, end, status, lastLine } = target;
		await api(path, "PUT", { start, end, status, lastLine, ...(changes.labels && { label: changes.labels[0] }) }).catch(showSaveProblem);
	});
}

function moveEdge(edge, seconds) {
	clip[edge] = edge === "start" ? clamp(seconds, view.from, clip.end - 1) : clamp(seconds, clip.start + 1, view.to);
	drawTrim();
}

/** Puts an edge at the playhead. If that is past the other edge, the whole clip moves there. */
function setEdgeHere(edge) {
	if (!view) return;
	const here = view.from + video.currentTime;
	const length = clip.end - clip.start;
	if (edge === "start" && here > clip.end - 1) clip.end = Math.min(view.to, here + length);
	if (edge === "end" && here < clip.start + 1) clip.start = Math.max(view.from, here - length);
	moveEdge(edge, here);
	store({});
}

/** Moves an edge by some seconds, loading more of the recording when it goes past what is loaded. */
function nudge(edge, by) {
	const furthest = partLength(clip.part);
	const wanted = clip[edge] + by;
	clip[edge] = edge === "start" ? clamp(wanted, 0, clip.end - 1) : clamp(wanted, clip.start + 1, Math.max(furthest, clip.end));
	store({});
	const goTo = edge === "start" ? clip.start : Math.max(clip.start, clip.end - 2);
	const have = view ?? loading;
	if (!have || clip.start < have.from || clip.end > have.to) {
		if (view || loading) void loadStretch(clip.part, clip.start - MARGIN, clip.end + MARGIN, goTo);
	} else if (view) video.currentTime = goTo - view.from;
}

/** Whether S or X is meant for this clip: it can be seen, and has been for a moment. */
const isShown = () => !loading && performance.now() - readyAt > DOUBLE_PRESS_MS;

function skip() {
	if (!clip?.id || clip.saving || !isShown()) return;
	const bringBack = clip.status === "skipped";
	store({ status: bringBack ? "new" : "skipped" });
	if (!bringBack) void openNext();
}

/** Saves the clip while the next one opens, so there is nothing to wait for. */
async function save() {
	if (!clip || clip.saving || !view || !isShown()) return;
	const saving = clip;
	const saveTo = recording;
	const { start, end, labels, part, lastLine } = saving;
	const name = `${labels.join(", ")} at ${time(clipPosition(saving))}`;
	saving.saving = true;
	draw();
	$("saved-to").textContent = "Saving the clip";
	try {
		if (!saving.id) {
			const added = await api(at("parts", part, "clips"), "POST", { start, end, label: labels[0] });
			saving.id = added.id;
			saveTo.clips.push(saving);
			if (recording === saveTo) recording.clips.sort((a, b) => clipPosition(a) - clipPosition(b));
		}
		const path = ["recordings", saveTo.id, "clips", saving.id, "save"].map(encodeURIComponent).join("/");
		if (clip === saving) void openNext();
		await storing;
		const { file } = await api(path, "POST", { start, end, lastLine });
		saving.file = file;
		// If the clip was changed while it was saving, it still has to be saved again.
		if (saving.start === start && saving.end === end) saving.status = "saved";
		if (recording === saveTo) $("saved-to").textContent = `Saved as ${file}`;
		clearProblem("save-problem");
	} catch (error) {
		if (recording === saveTo) $("saved-to").textContent = "";
		showSaveProblem(new Error(`${name} was not saved. ${error.message}`));
	} finally {
		saving.saving = false;
		if (recording === saveTo) draw();
	}
}

async function openNext() {
	const index = recording.clips.indexOf(clip);
	const next = [...recording.clips.slice(index + 1), ...recording.clips.slice(0, index)].find((c) => c.status === "new" && !c.saving);
	if (next) await openClip(next);
}

// Playing

async function togglePlay() {
	if (!view) return;
	if (!video.paused) return video.pause();
	const seconds = view.from + video.currentTime;
	if (stopAtEnd && (seconds >= clip.end - 0.1 || seconds < clip.start - 0.1)) video.currentTime = clip.start - view.from;
	await video.play();
}
video.addEventListener("play", () => ($("play").textContent = "Pause"));
video.addEventListener("pause", () => ($("play").textContent = "Play"));
video.addEventListener("ended", async () => {
	// While looking around, carry on into the next part of the recording.
	if (stopAtEnd || !view || view.to >= partLength(view.part) - 1) return;
	const from = view.to;
	const looking = clip;
	await loadStretch(view.part, from - 5, from + 90, from);
	if (view && clip === looking) await video.play();
});
(function follow() {
	if (view && !video.paused) {
		if (stopAtEnd && view.from + video.currentTime >= clip.end) video.pause();
		drawPlayhead();
	}
	requestAnimationFrame(follow);
})();
video.addEventListener("seeked", drawPlayhead);

// Mouse and keyboard

const secondsAt = (event) => {
	const box = $("track").getBoundingClientRect();
	return view.from + clamp((event.clientX - box.left) / box.width, 0, 1) * (view.to - view.from);
};
for (const edge of ["start", "end"]) {
	const handle = $(`handle-${edge}`);
	handle.addEventListener("pointerdown", (event) => {
		if (!view) return;
		event.stopPropagation();
		handle.setPointerCapture(event.pointerId);
		video.pause();
		const move = (e) => {
			moveEdge(edge, Math.round(secondsAt(e) * 10) / 10);
			video.currentTime = clip[edge] - view.from;
		};
		handle.addEventListener("pointermove", move);
		handle.addEventListener("lostpointercapture", () => {
			handle.removeEventListener("pointermove", move);
			store({});
		}, { once: true });
	});
	handle.addEventListener("keydown", (event) => {
		const by = { ArrowLeft: -0.5, ArrowRight: 0.5 }[event.key];
		if (!by) return;
		event.preventDefault();
		nudge(edge, by * (event.shiftKey ? 10 : 1));
	});
}
$("track").addEventListener("pointerdown", (event) => {
	if (view) video.currentTime = secondsAt(event) - view.from;
});
$("strip").addEventListener("click", (event) => {
	if (event.target !== $("strip")) return;
	const box = $("strip").getBoundingClientRect();
	void lookAt(clamp((event.clientX - box.left) / box.width, 0, 0.999) * totalLength());
});
for (const button of document.querySelectorAll("[data-move]")) {
	button.onclick = () => clip && nudge(button.dataset.move, Number(button.dataset.by));
}
$("play").onclick = togglePlay;
$("skip").onclick = skip;
$("save").onclick = save;
$("label").onchange = (event) => {
	store({ labels: [event.target.value] });
	event.target.blur(); // Otherwise the next key would pick another label, not save the clip.
};

document.addEventListener("keydown", (event) => {
	if (!clip || isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
	const step = (by) => {
		const next = recording.clips[recording.clips.indexOf(clip) + by];
		if (next) void openClip(next);
	};
	const actions = {
		" ": togglePlay,
		s: save,
		x: skip,
		i: () => setEdgeHere("start"),
		o: () => setEdgeHere("end"),
		ArrowUp: () => step(-1),
		ArrowDown: () => step(1),
	};
	const action = actions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
	if (!action) return;
	event.preventDefault();
	if (!event.repeat) void action();
});

// Settings

$("settings-button").onclick = async () => {
	try {
		const { clipFolder, openWhenFinished } = await api("settings");
		$("folder").value = clipFolder;
		$("open-when-finished").checked = openWhenFinished;
		$("settings-problem").textContent = "";
		$("settings").showModal();
	} catch (error) {
		showProblem(error);
	}
};
$("cancel-settings").onclick = () => $("settings").close();
$("save-settings").onclick = async (event) => {
	event.preventDefault();
	try {
		await api("settings", "PUT", { clipFolder: $("folder").value, openWhenFinished: $("open-when-finished").checked });
		$("settings").close();
	} catch (error) {
		$("settings-problem").textContent = error.message;
	}
};

// The address says which recording is open

async function open() {
	clearProblem();
	clearProblem("save-problem");
	let id = decodeURIComponent(location.hash.slice(1));
	try {
		if (id === "latest") {
			id = (await api("recordings"))[0]?.id ?? "";
			history.replaceState(null, "", `#${id}`);
		}
		await (id ? showRecording(id) : showList());
	} catch (error) {
		showProblem(error);
	}
}
window.addEventListener("hashchange", open);
window.addEventListener("resize", drawTrim);
void open();
