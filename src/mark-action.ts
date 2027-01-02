import { type KeyAction, type KeyDownEvent, SingletonAction, type WillAppearEvent } from "@elgato/streamdeck";
import type { MarkResult, Recorder } from "./recorder.ts";

type MarkSettings = { label?: string };

const SAVED_MS = 1000;
const PROBLEM_MS = 1500;
const SLOW_MS = 400;
const PROBLEMS = { "no-obs": "No OBS", "not-recording": "Not\nrecording", paused: "Paused", "no-reply": "No reply" };

/** The two key states in manifest.json. */
const READY = 0;
const SAVED = 1;
const NOT_SAVED_IMAGE = "imgs/actions/not-saved";

export const formatTime = (ms: number): string => {
	const total = Math.floor(ms / 1000);
	const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
	const pad = (n: number) => String(n).padStart(2, "0");
	return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

/** A key that marks the current recording time with a label. */
export class MarkAction extends SingletonAction<MarkSettings> {
	/** Keys busy with a press, each with the timer that will change it next. */
	private readonly flashes = new Map<string, NodeJS.Timeout>();

	constructor(
		override readonly manifestId: string,
		private readonly defaultLabel: string,
		private readonly recorder: Recorder,
		private readonly log: (message: string) => void,
	) {
		super();
	}

	override onWillAppear(ev: WillAppearEvent<MarkSettings>): void {
		if (!ev.action.isKey() || this.flashes.has(ev.action.id)) return;
		// A Stream Deck that dropped out in the middle of a press comes back still showing it.
		if ("state" in ev.payload && ev.payload.state === SAVED) void ev.action.setState(READY);
		this.showIdle(ev.action);
	}

	/** Redraws every key that isn't showing the result of a press. */
	refresh(): void {
		for (const action of this.actions) {
			if (action.isKey() && !this.flashes.has(action.id)) this.showIdle(action);
		}
	}

	/** A key is dim while a press would save nothing, and bright while OBS is recording. */
	private showIdle(action: KeyAction<MarkSettings>): void {
		const dim = `imgs/actions/${this.manifestId.split(".").at(-1)}-off`;
		void action.setImage(this.recorder.isReady ? undefined : dim, { state: READY });
	}

	override async onKeyDown(ev: KeyDownEvent<MarkSettings>): Promise<void> {
		const label = ev.payload.settings.label?.trim() || this.defaultLabel;
		let result: MarkResult | undefined;
		clearTimeout(this.flashes.get(ev.action.id));
		const slow = setTimeout(() => void ev.action.setTitle("Saving", { state: READY }), SLOW_MS);
		this.flashes.set(ev.action.id, slow);
		try {
			result = await this.recorder.mark(label);
		} catch (error) {
			this.log(`Could not save a mark: ${error instanceof Error ? error.message : error}`);
		}
		clearTimeout(slow);

		if (!result?.ok) this.log(`A press of ${label} saved nothing: ${result?.reason ?? "error"}`);

		// Flip the key long enough to read the saved time, or the problem, then flip it back.
		// Stream Deck's own check and alert would cover that text, so they aren't used.
		const { action } = ev;
		if (result?.ok) {
			await action.setTitle(formatTime(result.ms), { state: SAVED });
			await action.setState(SAVED);
		} else {
			await action.setTitle(result ? PROBLEMS[result.reason] : "Error", { state: READY });
			await action.setImage(NOT_SAVED_IMAGE, { state: READY });
			await action.setState(READY); // The key may still show the last press that worked.
		}
		const flipBack = () => {
			this.flashes.delete(action.id);
			void action.setState(READY);
			this.showIdle(action);
			void action.setTitle(undefined, { state: READY });
		};
		this.flashes.set(action.id, setTimeout(flipBack, result?.ok ? SAVED_MS : PROBLEM_MS));
	}
}

/** A key that takes back the newest mark, and shows which one that was. */
export class UndoAction extends SingletonAction {
	private flipBack: NodeJS.Timeout | undefined;

	constructor(
		override readonly manifestId: string,
		private readonly recorder: Recorder,
		private readonly log: (message: string) => void,
	) {
		super();
	}

	override async onKeyDown({ action }: KeyDownEvent): Promise<void> {
		clearTimeout(this.flipBack);
		let title = "Error";
		try {
			const undone = this.recorder.undo();
			title = undone ? `Removed\n${formatTime(undone.ms)}` : "Nothing\nto undo";
		} catch (error) {
			this.log(`Could not undo a mark: ${error instanceof Error ? error.message : error}`);
		}
		await action.setTitle(title);
		this.flipBack = setTimeout(() => void action.setTitle(undefined), PROBLEM_MS);
	}
}
