import { subscribe } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import { join } from "node:path";
import streamDeck, { type KeyDownEvent, SingletonAction } from "@elgato/streamdeck";
import { readSettings } from "../app/recordings.ts";
import { find } from "../app/finder.ts";
import { prepareFirstClip, startServer } from "../app/server.ts";
import { Chat } from "./chat.ts";
import { MarkAction, UndoAction } from "./mark-action.ts";
import { MarkerStore } from "./marker-store.ts";
import { LOOK_BACK } from "./markers.ts";
import { type ObsSettings, Recorder } from "./recorder.ts";

const PLUGIN = "com.saminternets.stream-clipper";
const ACTIONS = { funny: "Funny", "big-play": "Big play", story: "Story", mark: "Mark", "look-back": LOOK_BACK };

// Keep this at "info": "trace" would write the OBS password to the log.
streamDeck.logger.setLevel("info");
const log = (message: string) => void streamDeck.logger.info(message);

// Stop when the Stream Deck app is gone, even if it crashed. A plugin left behind would keep the review page's
// address and write to the same marker file as its replacement. The SDK doesn't say when its connection closes.
const appPort = Number(process.argv[process.argv.indexOf("-port") + 1]);
subscribe("net.client.socket", (message) => {
	const { socket } = message as { socket: Socket };
	socket.once("connect", () => {
		if (socket.remotePort === appPort) socket.once("close", () => process.exit());
	});
});

const reviewPage = await startServer(join(import.meta.dirname, "..", "app"), log, () => followChat());

/** Opens a finished recording ready to edit. Its video starts loading while the browser does. */
const review = async (id: string) => {
	try {
		find(id); // So the moments nobody marked are ready soon, also when the page doesn't open.
	} catch (error) {
		log(`Could not look for moments: ${error instanceof Error ? error.message : error}`);
	}
	if (!reviewPage || !readSettings().openWhenFinished) return;
	void prepareFirstClip(id).catch(() => {}); // The page shows the reason if this fails.
	await streamDeck.system.openUrl(`${reviewPage}/#${id}`);
};

/** A key that opens the latest recording. */
class ReviewAction extends SingletonAction {
	override readonly manifestId = `${PLUGIN}.review`;
	override onKeyDown = (ev: KeyDownEvent) =>
		reviewPage ? streamDeck.system.openUrl(`${reviewPage}/#latest`) : ev.action.showAlert();
}

const recorder = new Recorder(new MarkerStore(), log, review);
const chat = new Chat((weight) => recorder.chat(weight), log);
/** Chat only matters while OBS is recording. */
const followChat = () => {
	try {
		const { find, channel } = readSettings();
		chat.follow(recorder.isReady && find !== "off" ? channel : "");
	} catch (error) {
		// Marks matter more than chat, so a problem here must not reach them.
		log(`Could not follow the chat: ${error instanceof Error ? error.message : error}`);
	}
};

const markActions = Object.entries(ACTIONS).map(([id, label]) => new MarkAction(`${PLUGIN}.${id}`, label, recorder, log));
for (const action of markActions) streamDeck.actions.registerAction(action);
recorder.onReadyChanged = () => {
	followChat();
	for (const action of markActions) action.refresh();
};

streamDeck.actions.registerAction(new ReviewAction());
streamDeck.actions.registerAction(new UndoAction(`${PLUGIN}.undo`, recorder, log));

streamDeck.settings.onDidReceiveGlobalSettings<ObsSettings>((ev) => void recorder.configure(ev.settings));

streamDeck.devices.onDeviceDidDisconnect(() => log("Stream Deck disconnected"));
// Once a Stream Deck is plugged back in, its keys have to show what OBS is doing now.
streamDeck.devices.onDeviceDidConnect(async () => {
	log("Stream Deck connected");
	await recorder.check();
	for (const action of markActions) action.refresh();
});

await streamDeck.connect();
await recorder.configure(await streamDeck.settings.getGlobalSettings<ObsSettings>());
