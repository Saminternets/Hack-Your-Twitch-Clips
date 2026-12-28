import { type KeyDownEvent, SingletonAction } from "@elgato/streamdeck";
import type { MarkResult, Recorder } from "./recorder";

type MarkSettings = { label?: string };

const SAVED_MS = 1000;
const PROBLEM_MS = 1500;
const SLOW_MS = 400;
const PROBLEMS = { "no-obs": "No OBS", "not-recording": "Not\nrecording", paused: "Paused", "no-reply": "No reply" };

/** The two key states in manifest.json. */
const READY = 0;
const FLIPPED = 1;
const NOT_SAVED_IMAGE = "imgs/actions/not-saved";

export const formatTime = (ms: number): string => {
	const total = Math.floor(ms / 1000);
	const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
	const pad = (n: number) => String(n).padStart(2, "0");
	return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

/** A key that marks the current recording time with a label. */
export class MarkAction extends SingletonAction<MarkSettings> {
	private readonly flashes = new Map<string, NodeJS.Timeout>();

	constructor(
		override readonly manifestId: string,
		private readonly defaultLabel: string,
		private readonly recorder: Recorder,
		private readonly log: (message: string) => void,
	) {
		super();
	}

	override async onKeyDown(ev: KeyDownEvent<MarkSettings>): Promise<void> {
		const label = ev.payload.settings.label?.trim() || this.defaultLabel;
		let result: MarkResult | undefined;
		clearTimeout(this.flashes.get(ev.action.id));
		const slow = setTimeout(() => void ev.action.setTitle("Saving", { state: READY }), SLOW_MS);
		try {
			result = await this.recorder.mark(label);
		} catch (error) {
			this.log(`Could not save a mark: ${error instanceof Error ? error.message : error}`);
		}
		clearTimeout(slow);

		// Flip the key long enough to read the saved time, or the problem, then flip it back.
		// Stream Deck's own check and alert would cover that text, so they aren't used.
		const saved = result?.ok === true;
		const title = !result ? "Error" : result.ok ? formatTime(result.ms) : PROBLEMS[result.reason];
		await ev.action.setImage(saved ? undefined : NOT_SAVED_IMAGE, { state: FLIPPED });
		await ev.action.setTitle(title, { state: FLIPPED });
		await ev.action.setState(FLIPPED);
		this.flashes.set(
			ev.action.id,
			setTimeout(() => {
				void ev.action.setState(READY);
				void ev.action.setTitle(undefined, { state: READY });
			}, saved ? SAVED_MS : PROBLEM_MS),
		);
	}
}
