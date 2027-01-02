import { $, address, api, clamp, count, element, explain, time } from "./common.js";

/** Seconds of video on each side of a clip. The server uses the same number to get the first clip ready. */
const MARGIN = 30;
const SHAPES = { Funny: "funny", "Big play": "play", Story: "story" };
const LABELS = ["Funny", "Big play", "Story", "Mark"];
const SHORT_LIMIT = 180;
/** A second S or X this soon after a clip appears was meant for the clip before it. */
const DOUBLE_PRESS_MS = 500;
const SLOW_LOAD_MS = 4000;
/** How often to ask how far the search for moments is. */
const FOLLOW_MS = 1000;
/** YouTube only shows chapters when there are this many, each at least this many seconds long. */
const CHAPTERS = { least: 3, seconds: 10 };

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

const shape = (label) => {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
	use.setAttribute("href", `#shape-${SHAPES[label] ?? "mark"}`);
	svg.setAttribute("class", "sc-shape");
	svg.setAttribute("aria-hidden", "true");
	svg.append(use);
	return svg;
};
/** Such as "Laughing, chat reacted". */
const sentence = (reasons) => reasons.map((reason, i) => (i ? reason[0].toLowerCase() + reason.slice(1) : reason)).join(", ");
/** A moment nobody marked is named by why it was suggested, until it gets a label. */
const nameOf = (c) => (c.labels[0] === "Found" && c.found?.length ? sentence(c.found) : c.labels.join(", "));
const describe = (c) => `${c.labels.join(", ")}${c.found?.length ? ` (${sentence(c.found)})` : ""}`;
const isTyping = (target) => target.closest("input, select, dialog");

const at = (...parts) => address("recordings", recording.id, ...parts);

function showProblem(error, where = "problem") {
	$(where).replaceChildren(element("div", {}, explain(error)));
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
/** Whether the clip has a Short that still matches it. */
function hasShort({ start, end, short }) {
	const { file, exported, title = "" } = short ?? {};
	return Boolean(file) && (!exported || (exported.start === start && exported.end === end && exported.title === title));
}
/** What the person chose comes first, in order. Found moments stay after that, best first. */
const inOrder = (a, b) => (a.found || b.found ? Number(Boolean(a.found)) - Number(Boolean(b.found)) : clipPosition(a) - clipPosition(b));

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
	$("recordings").replaceChildren(
		...recordings.map(({ id, startedAt, clips, reviewed }) =>
			element(
				"a",
				{ className: "recording", href: `#${id}` },
				element("span", { className: "label", textContent: recordingName(startedAt) }),
				element("span", { className: "sc-muted", textContent: clips ? `${reviewed} of ${count(clips, "clip")} reviewed` : "No marks" }),
			),
		),
	);
	if (!recordings.length) $("recordings").append(element("p", { textContent: "No recordings yet. Start recording in OBS and press a Stream Clipper button when something good happens." }));
}
$("add-video").onsubmit = async (event) => {
	event.preventDefault();
	$("add-problem").textContent = "";
	try {
		const { id } = await api("recordings", "POST", { path: $("video-path").value });
		$("video-path").value = "";
		location.hash = id;
	} catch (error) {
		$("add-problem").textContent = explain(error);
	}
};
const recordingName = (startedAt) =>
	startedAt ? new Date(startedAt).toLocaleString([], { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Recording";

// Review

async function showRecording(id, clipId) {
	const opening = ++openCount;
	closeVideo();
	recording = clip = null;
	$("list").hidden = $("review").hidden = true;
	$("title").textContent = "Opening the recording";
	$("progress").textContent = "";
	const slow = setTimeout(() => {
		$("progress").textContent = "A recording that OBS didn't finish has to be read to its end first. This happens once.";
	}, SLOW_LOAD_MS);
	const opened = await api(address("recordings", id)).finally(() => clearTimeout(slow));
	if (opening !== openCount) return;
	recording = opened;
	$("title").textContent = recordingName(recording.startedAt);
	$("all").hidden = $("review").hidden = false;
	$("list").hidden = true;
	const first = recording.clips.find((c) => c.id === clipId) ?? recording.clips.find((c) => c.status === "new") ?? recording.clips[0];
	void followFinding(opening);
	if (first) await openClip(first);
	else await lookAt(0);
}

/** Shows how far the search for moments is, and adds what it found to the list. */
async function followFinding(opening) {
	let { finding } = recording;
	const show = () => {
		const { state, share = 0, error } = finding;
		$("finding").hidden = state === "off" || state === "done";
		$("finding-bar").hidden = state !== "listening";
		$("finding-bar").firstElementChild.style.width = `${share * 100}%`;
		$("finding-text").textContent = {
			waiting: "Waiting to listen for more good moments",
			listening: "Listening for more good moments. You can already review.",
			recording: "The clipper looks for more good moments when the recording ends.",
			failed: `The clipper couldn't listen for more good moments. ${error}`,
		}[state] ?? "";
	};
	show();
	if (finding.state !== "waiting" && finding.state !== "listening") return;
	while (finding.state === "waiting" || finding.state === "listening") {
		await new Promise((done) => setTimeout(done, FOLLOW_MS));
		if (opening !== openCount) return;
		finding = await api(at("finding")).catch(() => finding);
		if (opening !== openCount) return;
		show();
	}
	if (finding.state !== "done") return;
	const { clips } = await api(address("recordings", recording.id));
	if (opening !== openCount) return;
	const wasEmpty = !recording.clips.length;
	const known = new Set(recording.clips.map((c) => c.id));
	recording.clips = [...recording.clips, ...clips.filter((c) => c.found && !known.has(c.id))].sort(inOrder);
	draw();
	// With nothing marked there was nothing to review until now.
	if (wasEmpty && recording.clips.length && !clip?.id && video.paused) await openClip(recording.clips[0]);
}

function draw() {
	if (!recording) return;
	const done = (status, some = recording.clips) => some.filter((c) => c.status === status).length;
	const found = done("new", recording.clips.filter((c) => c.found));
	$("progress").textContent = `${done("saved")} saved, ${done("skipped")} skipped, ${done("new") - found} to go${found ? `, ${found} found for you` : ""}`;
	const saved = recording.clips.filter((c) => c.status === "saved");
	const withoutShort = saved.filter((c) => !hasShort(c));
	$("finish").hidden = !withoutShort.length && saved.length < 2;
	$("all-shorts").hidden = !withoutShort.length;
	$("all-shorts").textContent = `Export ${count(withoutShort.length, "Short")}`;
	$("join").hidden = saved.length < 2;
	$("join").textContent = `Join ${count(saved.length, "clip")}`;
	const total = totalLength();
	$("total").textContent = time(total);

	$("strip").replaceChildren(
		...recording.clips.map((c) => {
			const button = element("button", { title: `${describe(c)} at ${time(clipPosition(c))}`, onclick: () => openClip(c) }, shape(c.labels[0]));
			button.classList.toggle("is-current", c.id === clip?.id);
			button.classList.toggle("is-skipped", c.status === "skipped");
			button.classList.toggle("is-found", Boolean(c.found));
			button.style.left = `${clamp((clipPosition(c) / total) * 100, 0, 100)}%`;
			return button;
		}),
		element("i", { id: "here" }),
	);

	$("clips").replaceChildren(
		...recording.clips.flatMap((c, i) => {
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
					element("span", { className: "sc-label" }, ...c.labels.map(shape), c.short?.title?.trim() || nameOf(c)),
					element("span", { className: "sc-clip-state", textContent: hasShort(c) ? `${state}, Short exported` : c.short?.file ? `${state}, changed since its Short` : state }),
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
			// A heading above the first of each kind, once there are found moments.
			const isFirst = Boolean(c.found) !== Boolean(recording.clips[i - 1]?.found) || i === 0;
			const heading = isFirst && recording.clips.some((other) => other.found) && element("li", {}, element("h2", { className: "heading", textContent: c.found ? "Found for you, best first" : "You marked" }));
			return [...(heading ? [heading] : []), element("li", {}, row)];
		}),
	);
	$("clips").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });

	const joined = clip?.labels.join(", ");
	const labels = [...new Set([...(joined ? [joined] : []), ...LABELS])];
	$("label").replaceChildren(...labels.map((label) => element("option", { textContent: label })));
	$("label").value = joined ?? "Mark";
	if (document.activeElement !== $("short-title")) $("short-title").value = clip?.short?.title ?? "";
	$("skip").disabled = !clip?.id;
	$("skip").firstChild.data = clip?.status === "skipped" ? "Bring back " : "Skip ";
	$("save").firstChild.data = clip?.status === "saved" ? "Save again " : "Save clip ";
	$("save").disabled = Boolean(clip?.saving);
	$("tighten").firstChild.data = isTightened() ? "Go back " : "Tighten ";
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
			recording.finding = updated.finding;
			recording.clips = updated.clips.map((c) => busy.get(c.id) ?? c);
			clip = recording.clips.find((c) => c.id === clip.id) ?? clip;
			clearProblem();
			draw();
			void followFinding(openCount);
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

/** Keeps what the clip's Short is called, without touching the rest of its design. */
function storeTitle(target, title) {
	target.short = { ...target.short, title };
	draw();
	if (!target.id) return; // Goes along when the clip is added.
	const path = at("clips", target.id, "short");
	storing = storing.then(() => api(path, "PATCH", { title }).catch(showSaveProblem));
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

/** The open clip's times before and after it was tightened, to go back to. */
let tightened = null;
const isTightened = () => tightened?.clip === clip && tightened.to.start === clip.start && tightened.to.end === clip.end;

/** Cuts a clip close to its strongest reaction, or goes back to how it was. */
async function tighten() {
	if (!clip || !view) return;
	const chosen = clip;
	const from = { start: clip.start, end: clip.end };
	try {
		if (isTightened()) {
			const before = tightened.from;
			tightened = null;
			store(before);
		} else {
			const to = await suggestTimes(chosen);
			if (clip !== chosen || clip.start !== from.start || clip.end !== from.end) return;
			clearProblem();
			if (from.end - from.start - (to.end - to.start) < 1) return void ($("saved-to").textContent = "This clip is already tight.");
			tightened = { clip, from, to };
			store(to);
		}
		if (view) video.currentTime = clamp(clip.start - view.from, 0, view.to - view.from);
	} catch (error) {
		showProblem(error);
	}
}
const suggestTimes = ({ part, start, end }) => api(at("parts", part, "tighten"), "POST", { start, end });

/** Whether S or X is meant for this clip: it can be seen, and has been for a moment. */
const isShown = () => !loading && performance.now() - readyAt > DOUBLE_PRESS_MS;

function skip() {
	if (!clip?.id || clip.saving || !isShown()) return;
	const bringBack = clip.status === "skipped";
	store({ status: bringBack ? "new" : "skipped" });
	if (!bringBack) void openNext();
}

/** Gives a stretch the person selected themselves a place in the list. */
async function addIfNew(added, to) {
	if (added.id) return;
	const { part, start, end, labels } = added;
	const { id } = await api(address("recordings", to.id, "parts", part, "clips"), "POST", { start, end, label: labels[0] });
	added.id = id;
	to.clips.push(added);
	if (added.short?.title) storeTitle(added, added.short.title);
	to.clips.sort(inOrder);
}

async function makeShort() {
	if (!clip || !view || !isShown()) return;
	const { id } = recording;
	const chosen = clip;
	try {
		await addIfNew(chosen, recording);
		await storing;
		location.href = `short.html#${address(id, chosen.id)}`;
	} catch (error) {
		showProblem(error);
	}
}

/** Saves the clip while the next one opens, so there is nothing to wait for. */
async function save() {
	if (!clip || clip.saving || !view || !isShown()) return;
	const saving = clip;
	const saveTo = recording;
	const { start, end, labels, lastLine } = saving;
	const name = `${labels.join(", ")} at ${time(clipPosition(saving))}`;
	saving.saving = true;
	draw();
	$("saved-to").textContent = "Saving the clip";
	try {
		await addIfNew(saving, saveTo);
		const path = address("recordings", saveTo.id, "clips", saving.id, "save");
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
	if (!next) return;
	await openClip(next);
	// Reviewing goes on without another key. The page may not do this before the first click or key in it.
	if (clip === next && view && !$("batch").open) await video.play().catch(() => {});
}

// Doing something with every saved clip

let stopBatch = () => {};
const share = (done, all) => ($("batch-bar").firstElementChild.style.width = `${(done / all) * 100}%`);
function openBatch(heading, text, close) {
	video.pause();
	$("batch-heading").textContent = heading;
	$("batch-text").textContent = text;
	$("batch-close").textContent = close;
	$("batch-problems").replaceChildren();
	$("batch-bar").hidden = $("batch-close").hidden = false;
	$("chapters").hidden = $("copy-chapters").hidden = $("open-folder").hidden = $("upload").hidden = true;
	share(0, 1);
	$("batch").showModal();
}
$("batch-close").onclick = () => $("batch").close();
$("batch").addEventListener("close", () => stopBatch());
// While clips are being joined there is nothing to stop.
$("batch").addEventListener("cancel", (event) => $("batch-close").hidden && event.preventDefault());

/** Makes a Short of one clip, in an editor that works by itself. Gives the file, or null when it was stopped. */
function makeShortAlone(id, c) {
	const editor = element("iframe", { id: "batch-editor", src: `short.html?alone#${address(id, c.id)}`, title: "Making a Short" });
	return new Promise((done, failed) => {
		const answer = ({ source, origin, data }) => {
			if (source !== editor.contentWindow || origin !== location.origin) return;
			if (data.step) $("batch-step").textContent = data.step;
			if (data.file) done(data.file);
			if (data.error) failed(new Error(data.error));
		};
		addEventListener("message", answer);
		stopBatch = () => done(null);
		document.body.append(editor);
	}).finally(() => editor.remove());
}

async function exportAll() {
	const from = recording;
	const clips = from.clips.filter((c) => c.status === "saved" && !hasShort(c));
	const { short } = await api("settings");
	if (!short.facecam && short.last?.layout !== "game") {
		return showProblem(new Error("Make the first Short yourself, so the clipper knows where your facecam is. Open a clip and press E. After that it can do the rest."));
	}
	clearProblem();
	openBatch(`Exporting ${count(clips.length, "Short")}`, "", "Stop");
	const made = [];
	let stopped = false;
	for (const [i, c] of clips.entries()) {
		const name = `${describe(c)} at ${time(clipPosition(c))}`;
		$("batch-text").replaceChildren(`${i + 1} of ${clips.length}: ${name}. `, element("span", { id: "batch-step", className: "sc-muted" }));
		share(i, clips.length);
		try {
			const file = await makeShortAlone(from.id, c);
			stopped = !file;
			if (stopped) break;
			c.short = { ...c.short, file, exported: { start: c.start, end: c.end, title: c.short?.title ?? "" } };
			made.push(file);
		} catch (error) {
			$("batch-problems").append(element("li", { textContent: `${name} was not exported. ${error.message}` }));
		}
	}
	stopBatch = () => {};
	if (recording === from) draw();
	if (stopped) return;
	share(1, 1);
	$("batch-heading").textContent = `${count(made.length, "Short")} exported`;
	$("batch-text").textContent = made.length ? `They are in ${made[0].replace(/[\\/][^\\/]*$/, "")}. Open a clip and press E to change one.` : "";
	$("batch-close").textContent = "Done";
	if (made.length) offerFolder("shorts");
}

/** Helps with what comes after exporting: finding the files and putting them on YouTube. */
function offerFolder(name) {
	$("open-folder").onclick = () => api(address("folder", name), "POST").catch((error) => ($("batch-text").textContent = explain(error)));
	$("open-folder").hidden = $("upload").hidden = false;
}

async function joinSaved() {
	const clips = recording.clips.filter((c) => c.status === "saved");
	openBatch(`Joining ${count(clips.length, "clip")}`, "They go into one video, in the order they happened. This can take a few minutes.", "");
	$("batch-bar").hidden = $("batch-close").hidden = true;
	try {
		await storing;
		const { file, chapters, seconds } = await api(at("joined"), "POST", { clips: clips.map((c) => c.id) });
		$("batch-heading").textContent = `${count(chapters.length, "clip")} joined`;
		$("batch-text").textContent = `Saved as ${file}`;
		offerFolder("clips");
		const fits = chapters.length >= CHAPTERS.least && chapters.every((chapter, i) => (chapters[i + 1]?.at ?? seconds) - chapter.at >= CHAPTERS.seconds);
		if (fits) {
			$("batch-text").textContent += ". Paste these lines in the video's description on YouTube to give it chapters. Better names get more clicks.";
			$("chapters").value = chapters.map((chapter) => `${time(chapter.at).replace(/^0:0?/, "")} ${chapter.label}`).join("\n");
			$("chapters").hidden = $("copy-chapters").hidden = false;
			$("copy-chapters").textContent = "Copy chapters";
		}
	} catch (error) {
		$("batch-heading").textContent = "The clips were not joined";
		$("batch-text").textContent = explain(error);
	}
	$("batch-close").textContent = "Done";
	$("batch-close").hidden = false;
}
$("all-shorts").onclick = () => exportAll().catch(showProblem);
$("join").onclick = joinSaved;
$("copy-chapters").onclick = async () => {
	await navigator.clipboard.writeText($("chapters").value);
	$("copy-chapters").textContent = "Copied";
};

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
$("short").onclick = makeShort;
$("tighten").onclick = tighten;
$("label").onchange = (event) => {
	store({ labels: [event.target.value] });
	event.target.blur(); // Otherwise the next key would pick another label, not save the clip.
};

$("short-title").onchange = (event) => clip && storeTitle(clip, event.target.value.trim());
$("short-title").onkeydown = (event) => {
	if (event.key === "Enter" || event.key === "Escape") event.target.blur(); // So the shortcuts work again.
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
		e: makeShort,
		t: tighten,
		n: () => $("short-title").select(),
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
		const { clipFolder, openWhenFinished, find, channel } = await api("settings");
		$("folder").value = clipFolder;
		$("open-when-finished").checked = openWhenFinished;
		$("find").value = find;
		$("channel").value = channel;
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
		const changed = { clipFolder: $("folder").value, openWhenFinished: $("open-when-finished").checked, find: $("find").value, channel: $("channel").value };
		const before = (await api("settings")).find;
		await api("settings", "PUT", changed);
		$("settings").close();
		// Another number of moments changes the list.
		if (recording && before !== changed.find) await showRecording(recording.id, clip?.id);
	} catch (error) {
		$("settings-problem").textContent = error.message;
	}
};

// The address says which recording is open

async function open() {
	clearProblem();
	clearProblem("save-problem");
	let [id = "", clipId] = location.hash.slice(1).split("/").map(decodeURIComponent);
	try {
		if (id === "latest") {
			id = (await api("recordings"))[0]?.id ?? "";
			history.replaceState(null, "", `#${id}`);
		}
		await (id ? showRecording(id, clipId) : showList());
	} catch (error) {
		showProblem(error);
	}
}
window.addEventListener("hashchange", open);
window.addEventListener("resize", drawTrim);
void open();
