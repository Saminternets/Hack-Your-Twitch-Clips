import streamDeck from "@elgato/streamdeck";
import { MarkAction } from "./mark-action";
import { MarkerStore } from "./marker-store";
import { type ObsSettings, Recorder } from "./recorder";

const PLUGIN = "com.saminternets.stream-clipper";
const ACTIONS = { funny: "Funny", "big-play": "Big play", story: "Story", mark: "Mark" };

// Keep this at "info": "trace" would write the OBS password to the log.
streamDeck.logger.setLevel("info");
const log = (message: string) => void streamDeck.logger.info(message);

const recorder = new Recorder(new MarkerStore(), log);
for (const [id, label] of Object.entries(ACTIONS)) {
	streamDeck.actions.registerAction(new MarkAction(`${PLUGIN}.${id}`, label, recorder, log));
}

streamDeck.settings.onDidReceiveGlobalSettings<ObsSettings>((ev) => void recorder.configure(ev.settings));

await streamDeck.connect();
await recorder.configure(await streamDeck.settings.getGlobalSettings<ObsSettings>());
