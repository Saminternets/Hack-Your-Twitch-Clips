// Runs the built plugin against a stand-in Stream Deck app and a stand-in OBS.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { WebSocketServer } from "ws";
import { makeStream } from "./helpers.mjs";

const PLUGIN_DIR = resolve("com.saminternets.stream-clipper.sdPlugin");
const UUID = "com.saminternets.stream-clipper";
const PASSWORD = "secret";
/** How often the plugin checks its connection to OBS. */
const CHECK_MS = 5000;
const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const listen = (port = 0) =>
	new Promise((done) => {
		const server = new WebSocketServer({ host: "127.0.0.1", port }, () => done(server));
	});
const stop = (server) =>
	new Promise((done) => {
		for (const client of server.clients) client.terminate();
		server.close(done);
	});
const until = async (check, what) => {
	for (let i = 0; i < 400; i++) {
		const value = check();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.fail(`Timed out waiting for ${what}`);
};
const sha = (text) => createHash("sha256").update(text).digest("base64");

async function startObs({ port, active = true, duration = 0, chapters = true, path = "D:/Recordings/one.mp4" } = {}) {
	const state = { active, duration, path, paused: false, delay: 0, chapters: [], identified: 0, silent: false };
	const server = await listen(port);
	const sockets = new Set();
	server.on("connection", (socket) => {
		if (state.silent) return;
		sockets.add(socket);
		const send = (op, d) => socket.send(JSON.stringify({ op, d }));
		send(0, { obsWebSocketVersion: "5.6.0", rpcVersion: 1, authentication: { challenge: "c", salt: "s" } });
		socket.on("message", async (raw) => {
			if (state.frozen) return;
			const { op, d } = JSON.parse(raw);
			if (op === 1) {
				if (d.authentication !== sha(sha(`${PASSWORD}s`) + "c")) return socket.close(4009, "Authentication failed.");
				state.identified++;
				send(2, { negotiatedRpcVersion: 1 });
			}
			if (op !== 6) return;
			const reply = (responseData, result = true) =>
				send(7, {
					requestType: d.requestType,
					requestId: d.requestId,
					requestStatus: { result, code: result ? 100 : 702 },
					responseData,
				});
			if (d.requestType === "GetRecordStatus") {
				const sentAt = Date.now();
				if (state.delay) await new Promise((r) => setTimeout(r, state.delay));
				const waited = state.delay ? Date.now() - sentAt : 0;
				reply({ outputActive: state.active, outputPaused: state.paused, outputDuration: state.duration + waited });
			}
			if (d.requestType === "GetOutputList") {
				reply({ outputs: [{ outputName: "adv_file_output", outputActive: state.active }] });
			}
			if (d.requestType === "GetOutputSettings") reply({ outputSettings: { path: state.path } });
			if (d.requestType === "GetRecordDirectory") reply({ recordDirectory: "D:\\Recordings" });
			if (d.requestType === "CreateRecordChapter") {
				if (chapters) state.chapters.push(d.requestData.chapterName);
				reply(undefined, chapters);
			}
		});
	});
	state.port = server.address().port;
	state.emit = (eventType, eventData) => {
		for (const client of server.clients) {
			client.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: 64, eventData } }));
		}
	};
	/** Stops answering and listening, but leaves the connections open. */
	state.freeze = () => {
		state.frozen = true;
		server.close();
	};
	/** Cuts the connection while OBS keeps running. */
	state.drop = () => {
		for (const client of server.clients) client.terminate();
	};
	state.stop = () => (state.frozen ? sockets.forEach((socket) => socket.terminate()) : stop(server));
	cleanups.push(state.stop);
	return state;
}

async function startPlugin(obsPort, directory = mkdtempSync(join(tmpdir(), "clipper-")), password = PASSWORD, environment = {}) {
	const server = await listen();
	const sent = [];
	let socket;
	server.on("connection", (s) => {
		socket = s;
		s.on("message", (raw) => {
			const message = JSON.parse(raw);
			sent.push(message);
			if (message.event === "getGlobalSettings") {
				const settings = { port: String(obsPort), password };
				s.send(JSON.stringify({ event: "didReceiveGlobalSettings", id: message.id, payload: { settings } }));
			}
		});
	});
	const info = {
		application: { font: "", language: "en", platform: "windows", platformVersion: "11", version: "7.1.0" },
		colors: {},
		devicePixelRatio: 1,
		devices: [{ id: "deck", name: "Deck", size: { columns: 5, rows: 3 }, type: 0 }],
		plugin: { uuid: UUID, version: "0.1.0.0" },
	};
	const child = spawn(
		process.execPath,
		["bin/plugin.js", "-port", server.address().port, "-pluginUUID", UUID, "-registerEvent", "registerPlugin", "-info", JSON.stringify(info)],
		{ cwd: PLUGIN_DIR, env: { ...process.env, STREAM_CLIPPER_DIR: directory, PORT: String(20_000 + Math.floor(Math.random() * 20_000)), ...environment }, stdio: "inherit" },
	);
	const kill = async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill();
			await new Promise((r) => child.once("exit", r));
		}
		await stop(server);
	};
	cleanups.push(kill);
	await until(() => sent.some((m) => m.event === "getGlobalSettings"), "the plugin to start");

	return {
		directory,
		sent,
		kill,
		child,
		closeApp: () => stop(server),
		/** Sends the OBS port and password again, as the app does. */
		sendSettings: () =>
			socket.send(JSON.stringify({ event: "didReceiveGlobalSettings", payload: { settings: { port: String(obsPort), password } } })),
		unplug(...actions) {
			socket.send(JSON.stringify({ event: "deviceDidDisconnect", device: "deck" }));
			for (const action of actions) {
				socket.send(JSON.stringify({
					event: "willDisappear", action: `${UUID}.${action}`, context: `key-${action}`, device: "deck",
					payload: { settings: {}, coordinates: { column: 0, row: 0 }, controller: "Keypad", isInMultiAction: false, state: 0, resources: {} },
				}));
			}
		},
		plugIn: () =>
			socket.send(JSON.stringify({ event: "deviceDidConnect", device: "deck", deviceInfo: { name: "Deck", size: { columns: 4, rows: 2 }, type: 9 } })),
		entries: () =>
			(existsSync(directory) ? readdirSync(directory) : [])
				.filter((name) => name.endsWith(".jsonl"))
				.sort()
				.map((name) => readFileSync(join(directory, name), "utf8").trim().split("\n").map((line) => JSON.parse(line))),
		/** Puts a button on the deck. */
		show: (action, state = 0) =>
			socket.send(JSON.stringify({
				event: "willAppear", action: `${UUID}.${action}`, context: `key-${action}`, device: "deck",
				payload: { settings: {}, coordinates: { column: 0, row: 0 }, controller: "Keypad", isInMultiAction: false, state, resources: {} },
			})),
		/** Presses a key without waiting for it. */
		tap(action) {
			const key = { action: `${UUID}.${action}`, context: `key-${action}`, device: "deck" };
			const payload = { settings: {}, coordinates: { column: 0, row: 0 }, controller: "Keypad", isInMultiAction: false, state: 0, resources: {} };
			socket.send(JSON.stringify({ event: "willAppear", ...key, payload }));
			socket.send(JSON.stringify({ event: "keyDown", ...key, payload }));
		},
		async press(action, settings = {}) {
			const key = { action: `${UUID}.${action}`, context: `key-${action}`, device: "deck" };
			const payload = { settings, coordinates: { column: 0, row: 0 }, controller: "Keypad", isInMultiAction: false, state: 0, resources: {} };
			socket.send(JSON.stringify({ event: "willAppear", ...key, payload }));
			const from = sent.length;
			socket.send(JSON.stringify({ event: "keyDown", ...key, payload }));
			const titles = () => sent.slice(from).filter((m) => m.event === "setTitle").map((m) => m.payload.title);
			const shown = () => sent.slice(from).find((m) => (m.event === "setState" && m.payload.state === 1) || (m.event === "setImage" && m.payload.image?.includes("not-saved")));
			const { event } = await until(shown, "the key to flip");
			const title = titles().find((t) => t && t !== "Saving");
			return { ok: event === "setState", title, waiting: titles().includes("Saving") };
		},
	};
}

const connected = (obs, times = 1) => until(() => obs.identified >= times, "OBS to connect");

test("each button saves its label and recording time", async () => {
	const obs = await startObs({ duration: 754_321 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");

	assert.deepEqual(await plugin.press("funny"), { ok: true, title: "12:34", waiting: false });
	obs.duration = 3_723_500;
	assert.deepEqual(await plugin.press("big-play"), { ok: true, title: "1:02:03", waiting: false });
	await plugin.press("story");
	await plugin.press("mark", { label: "Boss fight" });

	const [entries] = plugin.entries();
	assert.equal(entries[0].type, "start");
	assert.equal(entries[0].recordDirectory, "D:\\Recordings");
	assert.equal(entries[0].path, "D:/Recordings/one.mp4");
	const marks = entries.slice(1);
	assert.deepEqual(marks.map((e) => e.label), ["Funny", "Big play", "Story", "Boss fight"]);
	for (const [i, ms] of [754_321, 3_723_500, 3_723_500, 3_723_500].entries()) {
		assert.ok(Math.abs(marks[i].ms - ms) < 250, `${marks[i].ms} should be close to ${ms}`);
	}
	await until(() => obs.chapters.length === 4, "chapters");
	assert.deepEqual(obs.chapters, ["Funny", "Big play", "Story", "Boss fight"]);
	await until(() => plugin.sent.some((m) => m.event === "setState" && m.context === "key-mark" && m.payload.state === 0), "the key to flip back");
});

test("stopping a recording saves where the video is, and the next one gets its own file", async () => {
	const obs = await startObs({ duration: 5000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	await plugin.press("funny");
	obs.emit("RecordFileChanged", { newOutputPath: "D:\\Recordings\\part2.mp4" });
	await until(() => plugin.entries()[0].some((e) => e.type === "file"), "the split file");
	obs.active = false;
	obs.emit("RecordStateChanged", { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPED", outputPath: "D:\\Recordings\\one.mp4" });
	await until(() => plugin.entries()[0].at(-1).type === "stop", "the recording to end");
	assert.equal(plugin.entries()[0].at(-1).path, "D:\\Recordings\\one.mp4");

	obs.active = true;
	obs.duration = 0;
	obs.emit("RecordStateChanged", { outputActive: true, outputState: "OBS_WEBSOCKET_OUTPUT_STARTED", outputPath: null });
	await until(() => plugin.entries().length === 2, "a second file");
});

test("a press shows a problem when OBS is closed, the password is wrong, or nothing is recording", async () => {
	const obs = await startObs({ active: false });
	const plugin = await startPlugin(obs.port);
	await connected(obs);
	await until(() => plugin.sent.length, "the plugin");
	await new Promise((r) => setTimeout(r, 200));
	assert.deepEqual(await plugin.press("funny"), { ok: false, title: "Not\nrecording", waiting: false });
	assert.equal(plugin.entries().length, 0);

	const locked = await startPlugin(obs.port, undefined, "wrong");
	assert.deepEqual(await locked.press("funny"), { ok: false, title: "No OBS", waiting: false });
	await obs.stop();
	await new Promise((r) => setTimeout(r, 200));
	assert.deepEqual(await plugin.press("funny"), { ok: false, title: "No OBS", waiting: false });
});

test("marks survive a plugin restart and still save when OBS can't write chapters", async () => {
	const obs = await startObs({ duration: 60_000, chapters: false });
	const first = await startPlugin(obs.port);
	await until(() => first.entries().length, "the marker file");
	assert.equal((await first.press("funny")).ok, true);
	await first.kill();

	const second = await startPlugin(obs.port, first.directory);
	await connected(obs, 2);
	await new Promise((r) => setTimeout(r, 200));
	assert.equal((await second.press("story")).ok, true);
	assert.deepEqual(second.entries().map((file) => file.map((e) => e.type)), [["start", "mark", "mark"]]);
});

test("a recording that began after an unfinished one gets its own file", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clipper-"));
	const at = new Date(Date.now() - 3_600_000).toISOString();
	writeFileSync(join(directory, `${at.replace(/[:.]/g, "-")}.jsonl`), `${JSON.stringify({ type: "start", at, recordDirectory: null })}\n`);
	const obs = await startObs({ duration: 10_000 });
	const plugin = await startPlugin(obs.port, directory);
	await until(() => plugin.entries().length === 2, "a separate file");
});

test("the plugin reconnects after OBS restarts", async () => {
	const obs = await startObs({ duration: 1000 });
	const plugin = await startPlugin(obs.port);
	await connected(obs);
	await obs.stop();
	const again = await startObs({ port: obs.port, duration: 2000 });
	await connected(again);
	await new Promise((r) => setTimeout(r, 200));
	assert.equal((await plugin.press("funny")).ok, true);
});

test("a recording the plugin sees begin keeps its first file name through a split", async () => {
	const obs = await startObs({ active: false });
	const plugin = await startPlugin(obs.port);
	await connected(obs);
	await new Promise((r) => setTimeout(r, 200));
	obs.active = true;
	obs.emit("RecordStateChanged", { outputActive: true, outputState: "OBS_WEBSOCKET_OUTPUT_STARTED", outputPath: "D:/Recordings/first.mp4" });
	await until(() => plugin.entries().length, "the marker file");
	obs.emit("RecordFileChanged", { newOutputPath: "D:/Recordings/second.mp4" });
	await until(() => plugin.entries()[0].length === 2, "the split file");
	assert.deepEqual(plugin.entries()[0].map((e) => e.path), ["D:/Recordings/first.mp4", "D:/Recordings/second.mp4"]);
});

test("a press while the recording is paused shows it and saves nothing", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	obs.paused = true;
	assert.deepEqual(await plugin.press("funny"), { ok: false, title: "Paused", waiting: false });
	assert.equal(plugin.entries()[0].length, 1);
});

test("restarting the plugin after a long pause carries on with the same file", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clipper-"));
	const at = new Date(Date.now() - 50 * 60_000).toISOString();
	const start = { type: "start", at, recordDirectory: null, path: "D:\\Recordings\\one.mp4" };
	writeFileSync(join(directory, `${at.replace(/[:.]/g, "-")}.jsonl`), `${JSON.stringify(start)}\n`);
	const obs = await startObs({ duration: 20 * 60_000 });
	const plugin = await startPlugin(obs.port, directory);
	await connected(obs);
	await new Promise((r) => setTimeout(r, 200));
	assert.equal((await plugin.press("funny")).ok, true);
	assert.deepEqual(plugin.entries().map((file) => file.length), [2]);
});

test("a slow answer from OBS still saves the time of the press, and no answer shows a problem", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	obs.delay = 2000;
	const slow = await plugin.press("funny");
	assert.deepEqual([slow.ok, slow.waiting], [true, true]);
	const { ms } = plugin.entries()[0].at(-1);
	assert.ok(Math.abs(ms - 60_000) < 250, `${ms} should be close to 60000`);

	obs.delay = 7000;
	assert.deepEqual(await plugin.press("story"), { ok: false, title: "No reply", waiting: true });
	assert.equal(plugin.entries()[0].length, 2);
});

test("ending a recording opens it in the review page", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	await plugin.press("funny");
	obs.emit("RecordStateChanged", { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPED", outputPath: "D:/Recordings/one.mp4" });
	const { payload } = await until(() => plugin.sent.find((m) => m.event === "openUrl"), "the page to open");
	const { origin, hash } = new URL(payload.url);
	const page = await fetch(origin);
	assert.match(await page.text(), /Stream Clipper/);
	const recording = await (await fetch(`${origin}/api/recordings/${hash.slice(1)}`)).json();
	assert.equal(recording.finished, true);
	assert.deepEqual(recording.clips.map((c) => c.labels), [["Funny"]]);
});

test("a failed press right after a good one shows the problem", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	await plugin.press("funny");
	obs.paused = true;
	const from = plugin.sent.length;
	const pressed = Date.now();
	assert.equal((await plugin.press("funny")).title, "Paused");
	// The key still shows the saved face, which would hide the problem until both were cleared.
	const isFace = (state) => (m) => m.event === "setState" && m.payload.state === state;
	await until(() => plugin.sent.slice(from).some(isFace(0)), "the key to switch");
	const messages = plugin.sent.slice(from);
	const cleared = messages.findIndex((m) => m.event === "setImage" && !m.payload.image);
	assert.ok(cleared === -1 || messages.findIndex(isFace(0)) < cleared);
	assert.ok(Date.now() - pressed < 1000, "The problem should show at once");
});

test("the keys are dim unless OBS is recording", async () => {
	const obs = await startObs({ active: false });
	const plugin = await startPlugin(obs.port);
	await connected(obs);
	plugin.show("funny");
	const face = () => plugin.sent.findLast((m) => m.event === "setImage" && m.context === "key-funny")?.payload.image ?? "bright";
	const DIM = "imgs/actions/funny-off";
	await until(() => face() === DIM, "a dim key before recording");
	assert.ok(existsSync(join(PLUGIN_DIR, `${DIM}.png`)));
	const change = (outputState, active, paused = false) => {
		Object.assign(obs, { active, paused });
		obs.emit("RecordStateChanged", { outputActive: active, outputState: `OBS_WEBSOCKET_OUTPUT_${outputState}`, outputPath: "D:/Recordings/one.mp4" });
	};
	change("STARTED", true);
	await until(() => face() === "bright", "a bright key while recording");
	change("PAUSED", true, true);
	await until(() => face() === DIM, "a dim key while paused");
	change("RESUMED", true);
	await until(() => face() === "bright", "a bright key after the pause");
	change("STOPPED", false);
	await until(() => face() === DIM, "a dim key after recording");

	assert.equal((await plugin.press("funny")).title, "Not\nrecording");
	await until(() => face() === DIM, "the key to go dim again after the problem");

	change("STARTED", true);
	await until(() => face() === "bright", "a bright key in the next recording");
	await obs.stop();
	await until(() => face() === DIM, "a dim key once OBS closes");
});

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test("the plugin stops when the app is gone, and the next one carries on with the recording", async () => {
	const obs = await startObs({ duration: 60_000 });
	const first = await startPlugin(obs.port);
	await until(() => first.entries().length, "the marker file");
	assert.equal((await first.press("funny")).ok, true);
	await first.closeApp();
	await until(() => first.child.exitCode !== null, "the plugin to stop");

	const second = await startPlugin(obs.port, first.directory);
	await connected(obs, 2);
	await wait(200);
	assert.equal((await second.press("story")).ok, true);
	assert.deepEqual(second.entries().map((file) => file.map((e) => e.type)), [["start", "mark", "mark"]]);
});

test("a recording that ended while the app restarted still opens, but an old one doesn't", async () => {
	for (const minutes of [0, 60]) {
		const directory = mkdtempSync(join(tmpdir(), "clipper-"));
		const path = join(mkdtempSync(join(tmpdir(), "video-")), "one.mkv");
		const ended = new Date(Date.now() - minutes * 60_000);
		writeFileSync(path, "");
		utimesSync(path, ended, ended);
		const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
		const id = at.replace(/[:.]/g, "-");
		const lines = [{ type: "start", at, recordDirectory: null, path }, { type: "mark", at, label: "Funny", ms: 1000 }];
		writeFileSync(join(directory, `${id}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
		const obs = await startObs({ active: false });
		const plugin = await startPlugin(obs.port, directory);
		await connected(obs);
		const opened = () => plugin.sent.find((m) => m.event === "openUrl");
		if (minutes) {
			await wait(1000);
			assert.equal(opened(), undefined);
		} else {
			assert.ok((await until(opened, "the page to open")).payload.url.endsWith(`#${id}`));
			assert.equal(plugin.entries().flat().at(-1).type, "stop");
		}
	}
});

test("a key that dropped out in the middle of a press comes back ready", async () => {
	const plugin = await startPlugin((await startObs()).port);
	plugin.show("funny", 1);
	await until(() => plugin.sent.some((m) => m.event === "setState" && m.context === "key-funny" && m.payload.state === 0), "the key to be ready");
});

// Unplugging the Stream Deck and plugging it back in

const face = (plugin) => plugin.sent.findLast((m) => m.event === "setImage" && m.context === "key-funny")?.payload.image ?? "bright";

test("the connection to OBS and the recording carry on while the Stream Deck is unplugged", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	plugin.plugIn();
	assert.equal((await plugin.press("funny")).ok, true);
	for (let i = 0; i < 3; i++) {
		plugin.unplug("funny");
		plugin.plugIn();
		plugin.sendSettings();
		assert.equal((await plugin.press("funny")).ok, true);
	}
	assert.equal(obs.identified, 1, "Nothing should have to connect to OBS again");
	assert.deepEqual(plugin.entries().map((file) => file.map((e) => e.type)), [["start", "mark", "mark", "mark", "mark"]]);
});

test("keys show whether OBS is recording after the Stream Deck returns, even if the app doesn't announce them", async () => {
	const obs = await startObs({ active: false });
	const plugin = await startPlugin(obs.port);
	await connected(obs);
	plugin.show("funny");
	await until(() => face(plugin) !== "bright", "a dim key");
	plugin.unplug();
	await wait(100);
	const from = plugin.sent.length;
	plugin.plugIn();
	await until(() => plugin.sent.slice(from).some((m) => m.event === "setImage" && m.payload.image), "the key to be drawn again");
	obs.active = true; // Without the event, as if it was missed.
	plugin.unplug();
	plugin.plugIn();
	await until(() => face(plugin) === "bright", "a bright key");
});

test("plugging the Stream Deck back in connects to OBS at once if that connection was lost too", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	plugin.unplug();
	obs.drop();
	await wait(300);
	const from = Date.now();
	plugin.plugIn();
	await connected(obs, 2);
	assert.ok(Date.now() - from < 1000, "It should not wait for the next try");
});

test("a press connects to OBS first if the connection was lost, and still saves", async () => {
	const obs = await startObs({ duration: 60_000 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	obs.drop();
	await wait(300);
	assert.equal((await plugin.press("funny")).ok, true);
	assert.equal(obs.identified, 2);
	assert.deepEqual(plugin.entries().map((file) => file.map((e) => e.type)), [["start", "mark"]]);
});

test("the plugin gives up on a connection that OBS never answers, and tries again", async () => {
	const obs = await startObs({ duration: 60_000 });
	obs.silent = true;
	const plugin = await startPlugin(obs.port);
	await wait(1000);
	obs.silent = false;
	await until(() => plugin.entries().length, "the marker file");
	assert.equal((await plugin.press("funny")).ok, true);
});

/** OBS crashes but stays behind frozen, with its connections open, and a new OBS takes over the port. */
async function freezeAndReplace(obs, options) {
	obs.freeze();
	return startObs({ port: obs.port, ...options });
}

test("a press reaches the new OBS when a crashed one is still connected", async () => {
	const old = await startObs({ duration: 60_000, path: "D:/Recordings/old.mp4" });
	const plugin = await startPlugin(old.port);
	await until(() => plugin.entries().length, "the marker file");
	const obs = await freezeAndReplace(old, { duration: 5000, path: "D:/Recordings/new.mp4" });
	const { ok } = await plugin.press("funny");
	assert.equal(ok, true);
	assert.equal(obs.identified, 1);
	const file = plugin.entries().find(([start]) => start.path === "D:/Recordings/new.mp4");
	assert.deepEqual(file.map((e) => e.type), ["start", "mark"]);
});

test("the plugin finds the new OBS by itself when a crashed one is still connected", async () => {
	const old = await startObs({ active: false });
	const plugin = await startPlugin(old.port);
	await connected(old);
	plugin.show("funny");
	await until(() => face(plugin) !== "bright", "a dim key");
	const obs = await freezeAndReplace(old, { duration: 5000 });
	const from = Date.now();
	await until(() => face(plugin) === "bright", "the key to show the new OBS is recording");
	assert.ok(Date.now() - from < CHECK_MS + 6500);
	assert.equal(obs.identified, 1);
	assert.equal((await plugin.press("funny")).ok, true);
});

test("undo takes back the newest mark that is left, and looking back saves a mark", async () => {
	const obs = await startObs({ duration: 65_600 });
	const plugin = await startPlugin(obs.port);
	await until(() => plugin.entries().length, "the marker file");
	const undo = async () => {
		const from = plugin.sent.length;
		plugin.tap("undo");
		return until(() => plugin.sent.slice(from).find((m) => m.event === "setTitle" && m.context === "key-undo" && m.payload.title), "the undo key").then((m) => m.payload.title);
	};
	assert.equal(await undo(), "Nothing\nto undo");
	await plugin.press("funny");
	assert.deepEqual(await plugin.press("look-back"), { ok: true, title: "1:05", waiting: false });
	assert.equal(await undo(), "Removed\n1:05");
	assert.equal(await undo(), "Removed\n1:05");
	assert.equal(await undo(), "Nothing\nto undo");
	assert.deepEqual(plugin.entries()[0].map((e) => e.label ?? e.type), ["start", "Funny", "Look back", "undo", "undo"]);
});

test("chat is noted while recording, without words, names, bots or commands", async () => {
	const twitch = await listen();
	cleanups.push(() => stop(twitch));
	const said = [];
	let chat;
	twitch.on("connection", (socket) => {
		chat = socket;
		socket.on("message", (raw) => said.push(String(raw)));
	});
	const directory = mkdtempSync(join(tmpdir(), "clipper-"));
	writeFileSync(join(directory, "settings.json"), JSON.stringify({ channel: "streamer" }));
	const obs = await startObs({ active: false, duration: 60_000 });
	const plugin = await startPlugin(obs.port, directory, PASSWORD, { TWITCH_CHAT_URL: `ws://127.0.0.1:${twitch.address().port}` });
	await connected(obs);
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(chat, undefined, "chat doesn't matter before the recording begins");

	obs.active = true;
	obs.emit("RecordStateChanged", { outputActive: true, outputState: "OBS_WEBSOCKET_OUTPUT_STARTED", outputPath: null });
	await until(() => said.includes("JOIN #streamer"), "the plugin to join the chat");
	assert.match(said[0], /^NICK justinfan\d+$/);
	const message = (name, text) => `:${name}!${name}@${name}.tmi.twitch.tv PRIVMSG #streamer :${text}\r\n`;
	chat.send("PING :tmi.twitch.tv\r\n");
	chat.send(message("ann", "hello there") + message("ben", "LMAO") + message("cat", "clip that!!") + message("ben", "again") + message("nightbot", "clip") + message("streamer", "lol") + message("dan", "!clip"));
	await until(() => said.includes("PONG :tmi.twitch.tv"), "an answer to the ping");
	const [name] = await until(() => { const names = readdirSync(directory).filter((n) => n.endsWith(".chat")); return names.length && names; }, "the chat file");
	const lines = await until(() => { const all = readFileSync(join(directory, name), "utf8").trim().split("\n"); return all.length >= 3 && all; }, "three messages");
	assert.deepEqual(lines.map((line) => line.split(" ")[1]), ["1", "2", "4"]);
	assert.ok(lines.every((line) => Math.abs(Number(line.split(" ")[0]) - 60_000) < 3000), String(lines));

	const closed = new Promise((done) => chat.once("close", done));
	obs.active = false;
	obs.emit("RecordStateChanged", { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPED", outputPath: null });
	await closed;
});

test("a mark still works after a video was added by hand", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clipper-"));
	const obs = await startObs({ duration: 65_000 });
	const first = await startPlugin(obs.port, directory);
	await until(() => first.entries().length, "the marker file");
	writeFileSync(join(directory, "2999-01-01T00-00-00-000Z-added.jsonl"), `${JSON.stringify({ type: "start", at: "2999-01-01T00:00:00.000Z", recordDirectory: null, path: "x" })}\n`);
	await first.kill();
	const second = await startPlugin(obs.port, directory);
	await connected(obs, 2);
	await second.press("funny");
	assert.equal(second.entries().length, 2);
	assert.equal(second.entries()[0].at(-1).label, "Funny");
});

test("the installed plugin listens to a recording when it ends", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clipper-"));
	const path = join(directory, "stream.mkv");
	makeStream(path, 10);
	const obs = await startObs({ duration: 10_000, path });
	const plugin = await startPlugin(obs.port, directory);
	await until(() => plugin.entries().length, "the marker file");
	obs.active = false;
	obs.emit("RecordStateChanged", { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPED", outputPath: path });
	const name = await until(() => readdirSync(directory).find((n) => n.endsWith(".found.json")), "the recording to be listened to");
	const [{ seconds }] = JSON.parse(readFileSync(join(directory, name), "utf8"));
	assert.ok(Math.abs(seconds - 10) < 1, `${seconds} seconds were heard`);
});
