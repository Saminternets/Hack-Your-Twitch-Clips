/** Seconds of video on each side of a clip. The server uses the same number to get the first clip ready. */
const MARGIN = 30;
const SHAPES = { Funny: "funny", "Big play": "play", Story: "story" };
const LABELS = ["Funny", "Big play", "Story", "Mark"];
const SHORT_LIMIT = 180;

const $ = (id) => document.getElementById(id);
const video = $("video");

let recording = null;
let clip = null;
/** The stretch of recording that is loaded: which file, from and to in seconds, and its waveform. */
let view = null;
let stopAtEnd = false;
let loadCount = 0;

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

function showProblem(error) {
	const text =
		error.code === "ffmpeg-missing"
			? "The clipper needs ffmpeg to read video. Open Terminal, run: winget install Gyan.FFmpeg, then restart Stream Deck."
			: error.message;
	$("problem").replaceChildren(element("div", {}, text));
	$("problem").hidden = false;
}
const clearProblem = () => ($("problem").hidden = true);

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
	recording = clip = view = null;
	video.removeAttribute("src");
	const recordings = await api("recordings");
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
	recording = await api(`recordings/${encodeURIComponent(id)}`);
	$("title").textContent = recordingName(recording.startedAt);
	$("all").hidden = $("review").hidden = false;
	$("list").hidden = true;
	const first = recording.clips.find((c) => c.status === "new") ?? recording.clips[0];
	if (first) await openClip(first);
	else await lookAt(0);
}

function draw() {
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

	const labels = [...new Set([...(clip?.labels ?? []), ...LABELS])];
	$("label").replaceChildren(...labels.map((label) => element("option", { textContent: label })));
	$("label").value = clip?.labels[0] ?? "Mark";
	$("skip").disabled = !clip?.id;
	$("skip").firstChild.data = clip?.status === "skipped" ? "Bring back " : "Skip ";
	$("save").firstChild.data = clip?.status === "saved" ? "Save again " : "Save clip ";
	$("save").disabled = Boolean(clip?.saving);
	if (clip?.file) $("saved-to").textContent = `Saved as ${clip.file}`;
	drawTrim();
}

function drawTrim() {
	if (!view || !clip) return;
	const percent = (seconds) => `${clamp(((seconds - view.from) / (view.to - view.from)) * 100, 0, 100)}%`;
	const offset = startOf(view.part);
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
		$(edge).textContent = time(offset + clip[edge]);
	}
	$("presses").replaceChildren(
		...clip.presses.filter((press) => press >= view.from && press <= view.to).map((press) => {
			const line = element("div", { className: "sc-trim-press" }, shape(clip.labels[0]));
			line.style.left = percent(press);
			return line;
		}),
	);
	const length = Math.round(clip.end - clip.start);
	$("length").textContent = length > SHORT_LIMIT ? `${length} seconds, over the 3 minute limit for Shorts` : count(length, "second");
}

function drawPlayhead() {
	if (!view) return;
	const seconds = view.from + video.currentTime;
	$("now").textContent = time(startOf(view.part) + seconds);
	$("playhead").style.left = `${clamp((video.currentTime / (view.to - view.from)) * 100, 0, 100)}%`;
	const here = $("here");
	if (here) here.style.left = `${clamp(((startOf(view.part) + seconds) / totalLength()) * 100, 0, 100)}%`;
}

/** Loads a stretch of the recording and goes to a time in it. */
async function loadStretch(part, from, to, goTo) {
	const load = ++loadCount;
	video.pause();
	$("loading").hidden = false;
	try {
		if (!recording.parts[part].found) return askForFile(part);
		const result = await api(`${at("parts", part, "preview")}?from=${from}&to=${to}`);
		if (load !== loadCount) return; // Something else was opened in the meantime.
		clearProblem();
		view = { ...result, part };
		video.src = result.video;
		await new Promise((ready, failed) => {
			video.onloadedmetadata = ready;
			video.onerror = () => failed(new Error("This part of the recording can't be played."));
		});
		if (load !== loadCount) return;
		video.currentTime = clamp(goTo - view.from, 0, view.to - view.from);
		$("loading").hidden = true;
		drawTrim();
		drawPlayhead();
	} catch (error) {
		if (load === loadCount) showProblem(error);
	}
}

async function openClip(next) {
	clip = next;
	stopAtEnd = true;
	draw();
	await loadStretch(clip.part, clip.start - MARGIN, clip.end + MARGIN, clip.start);
	const following = recording?.clips[recording.clips.indexOf(clip) + 1];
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
	draw();
	await loadStretch(part, clip.start - MARGIN, clip.end + MARGIN, seconds);
}

function askForFile(part) {
	$("loading").hidden = true;
	const input = element("input", { className: "sc-field", placeholder: "D:\\Recordings\\stream.mkv", spellcheck: false });
	input.setAttribute("aria-label", "Path to the recording");
	const form = element("form", {}, input, element("button", { className: "sc-btn", textContent: "Use this file" }));
	form.onsubmit = async (event) => {
		event.preventDefault();
		try {
			recording = await api(at("parts", part), "PUT", { path: input.value });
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

function replaceClip(updated) {
	const index = recording.clips.findIndex((c) => c.id === updated.id);
	if (index >= 0) recording.clips[index] = updated;
	else {
		recording.clips.push(updated);
		recording.clips.sort((a, b) => clipPosition(a) - clipPosition(b));
	}
	if (clip.id === updated.id) clip = updated;
}

async function store(changes) {
	Object.assign(clip, changes);
	if (!clip.id) return draw();
	const { id, start, end, status } = clip;
	try {
		replaceClip(await api(at("clips", id), "PUT", { start, end, status, ...(changes.labels && { label: changes.labels[0] }) }));
	} catch (error) {
		showProblem(error);
	}
	draw();
}

function moveEdge(edge, seconds) {
	const limit = view ? [view.from, view.to] : [0, Infinity];
	clip[edge] = edge === "start" ? clamp(seconds, limit[0], clip.end - 1) : clamp(seconds, clip.start + 1, limit[1]);
	drawTrim();
}

/** Moves an edge, loading more of the recording when it would go past what is loaded. */
async function nudge(edge, by) {
	const wanted = clamp(clip[edge] + by, 0, partLength(clip.part));
	if (wanted < view.from || wanted > view.to) {
		await loadStretch(clip.part, Math.min(view.from, wanted - MARGIN), Math.max(view.to, wanted + MARGIN), wanted);
	}
	moveEdge(edge, wanted);
	video.currentTime = (edge === "start" ? clip.start : Math.max(clip.start, clip.end - 2)) - view.from;
	await store({});
}

async function skip() {
	if (!clip?.id) return;
	const bringBack = clip.status === "skipped";
	await store({ status: bringBack ? "new" : "skipped" });
	if (!bringBack) await openNext();
}

/** Saves the clip while the next one opens, so there is nothing to wait for. */
async function save() {
	if (!clip || clip.saving) return;
	const saving = clip;
	const saveTo = recording;
	const { start, end, labels } = saving;
	saving.saving = true;
	draw();
	$("saved-to").textContent = "Saving the clip";
	try {
		if (!saving.id) {
			const added = await api(at("parts", saving.part, "clips"), "POST", { start, end, label: labels[0] });
			saving.id = added.id;
			replaceClip(saving);
		}
		const finished = api(at("clips", saving.id, "save"), "POST", { start, end });
		if (clip === saving) void openNext();
		const saved = await finished;
		if (recording !== saveTo) return;
		replaceClip(saved);
		draw();
		$("saved-to").textContent = `Saved as ${saved.file}`;
	} catch (error) {
		saving.saving = false;
		if (recording === saveTo) draw();
		$("saved-to").textContent = "";
		showProblem(error);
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
	await loadStretch(view.part, from - 5, from + 90, from);
	await video.play();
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
			void store({});
		}, { once: true });
	});
	handle.addEventListener("keydown", (event) => {
		const by = { ArrowLeft: -0.5, ArrowRight: 0.5 }[event.key];
		if (!by) return;
		event.preventDefault();
		void nudge(edge, by * (event.shiftKey ? 10 : 1));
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
	button.onclick = () => view && nudge(button.dataset.move, Number(button.dataset.by));
}
$("play").onclick = togglePlay;
$("skip").onclick = skip;
$("save").onclick = save;
$("label").onchange = (event) => store({ labels: [event.target.value] });

document.addEventListener("keydown", (event) => {
	if (!clip || isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
	const step = (by) => {
		const next = recording.clips[recording.clips.indexOf(clip) + by];
		if (next) void openClip(next);
	};
	const setHere = (edge) => {
		if (!view) return;
		moveEdge(edge, view.from + video.currentTime);
		void store({});
	};
	const actions = {
		" ": togglePlay,
		s: save,
		x: skip,
		i: () => setHere("start"),
		o: () => setHere("end"),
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
