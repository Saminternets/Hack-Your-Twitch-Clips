import OBSWebSocket from "obs-websocket-js/json";
import type { MarkerStore } from "./marker-store.ts";

export type ObsSettings = { port?: string; password?: string };
export type MarkResult = { ok: true; ms: number } | { ok: false; reason: "no-obs" | "not-recording" | "paused" | "no-reply" };
type Log = (message: string) => void;

const RETRY_MS = 5000;
const REPLY_MS = 5000;
/** The names OBS gives its recording outputs in Simple and Advanced mode. */
const RECORD_OUTPUTS = ["simple_file_output", "adv_file_output"];

/** Follows OBS recordings and saves marks against the current recording time. */
export class Recorder {
	private readonly obs = new OBSWebSocket();
	private settings: ObsSettings = {};
	private connected = false;
	private ready = false;
	private retry: NodeJS.Timeout | undefined;
	private attempt = 0;

	/** Called when a press starts or stops being able to save a mark. */
	onReadyChanged: () => void = () => {};

	constructor(
		private readonly store: MarkerStore,
		private readonly log: Log,
		private readonly onFinished: (id: string) => unknown = () => {},
	) {
		this.obs.on("ConnectionClosed", () => {
			if (!this.connected) return;
			this.connected = false;
			this.setReady(false);
			this.store.detach();
			this.log("Lost the connection to OBS");
			this.scheduleRetry();
		});
		this.obs.on("RecordStateChanged", ({ outputState, outputPath }) => {
			if (outputState === "OBS_WEBSOCKET_OUTPUT_STARTED") {
				void this.attempted(() => this.sync(outputPath));
			}
			if (outputState === "OBS_WEBSOCKET_OUTPUT_RESUMED") void this.attempted(() => this.sync());
			if (outputState === "OBS_WEBSOCKET_OUTPUT_PAUSED") this.setReady(false);
			if (outputState === "OBS_WEBSOCKET_OUTPUT_STOPPED") {
				this.setReady(false);
				void this.attempted(() => {
					const id = this.store.close(outputPath ?? null);
					if (id) return this.onFinished(id);
				});
			}
		});
		this.obs.on("RecordFileChanged", ({ newOutputPath }) => {
			void this.attempted(async () => {
				const { ms } = await this.sync();
				if (this.store.isOpen) this.store.fileChanged(newOutputPath, ms);
			});
		});
	}

	/** Connects with new settings, replacing any existing connection. */
	async configure(settings: ObsSettings): Promise<void> {
		this.settings = settings;
		this.connected = false;
		this.setReady(false);
		this.store.detach();
		await this.connect();
	}

	/** Whether OBS is recording, so that a press would save a mark. */
	get isReady(): boolean {
		return this.ready;
	}

	private setReady(ready: boolean): void {
		if (ready === this.ready) return;
		this.ready = ready;
		this.onReadyChanged();
	}

	async mark(label: string): Promise<MarkResult> {
		if (!this.connected) return { ok: false, reason: "no-obs" };
		const pressedAt = performance.now();
		const status = await withTimeout(this.sync(), REPLY_MS);
		if (!status) return { ok: false, reason: "no-reply" };
		if (!status.active) return { ok: false, reason: "not-recording" };
		if (status.paused) return { ok: false, reason: "paused" };

		// OBS reports the time when it answers, so take off the wait since the press.
		const ms = Math.max(0, Math.round(status.ms - (status.answeredAt - pressedAt)));
		this.store.mark(label, ms);
		// Chapters are a bonus: OBS only writes them to its Hybrid MP4 and MOV formats.
		this.obs.call("CreateRecordChapter", { chapterName: label }).catch(() => {});
		return { ok: true, ms };
	}

	/** Reads the recording time and makes sure a marker file is open while recording. */
	private async sync(startedPath?: string | null) {
		const { outputActive, outputPaused, outputDuration } = await this.obs.call("GetRecordStatus");
		const status = {
			active: outputActive,
			paused: outputPaused,
			ms: Math.round(outputDuration),
			answeredAt: performance.now(),
		};
		this.setReady(outputActive && !outputPaused);
		if (outputActive && !this.store.isOpen) {
			const [directory, path] = await Promise.all([
				this.obs.call("GetRecordDirectory").then((r) => r.recordDirectory, () => null),
				startedPath || this.recordingPath(),
			]);
			if (!this.store.isOpen) this.store.open(outputDuration, directory, path);
		}
		return status;
	}

	/** Asks OBS which file it is writing, for when the plugin joins a recording part-way through. */
	private async recordingPath(): Promise<string | null> {
		try {
			const { outputs } = await this.obs.call("GetOutputList");
			const output = outputs.find((o) => o.outputActive && RECORD_OUTPUTS.includes(String(o.outputName)));
			if (!output) return null;
			const { outputSettings } = await this.obs.call("GetOutputSettings", { outputName: String(output.outputName) });
			return String(outputSettings.path || outputSettings.url || "") || null;
		} catch {
			return null;
		}
	}

	private async connect(): Promise<void> {
		clearTimeout(this.retry);
		const attempt = ++this.attempt;
		const { port, password } = this.settings;
		try {
			await this.obs.disconnect();
			await this.obs.connect(`ws://127.0.0.1:${port || "4455"}`, password || undefined);
			if (attempt !== this.attempt) return;
			this.connected = true;
			this.log("Connected to OBS");
			await this.attempted(() => this.sync());
		} catch (error) {
			if (attempt !== this.attempt) return;
			this.log(`Could not connect to OBS: ${error instanceof Error ? error.message : error}`);
			this.scheduleRetry();
		}
	}

	private scheduleRetry(): void {
		clearTimeout(this.retry);
		this.retry = setTimeout(() => void this.connect(), RETRY_MS);
	}

	private async attempted(work: () => unknown): Promise<void> {
		try {
			await work();
		} catch (error) {
			this.log(`Marker error: ${error instanceof Error ? error.message : error}`);
		}
	}
}

const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T | null> => {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<null>((done) => {
		timer = setTimeout(() => done(null), ms);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
};
