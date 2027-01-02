import OBSWebSocket from "obs-websocket-js/json";
import type { MarkerStore } from "./marker-store.ts";

export type ObsSettings = { port?: string; password?: string };
export type MarkResult = { ok: true; ms: number } | { ok: false; reason: "no-obs" | "not-recording" | "paused" | "no-reply" };
type Log = (message: string) => void;

const RETRY_MS = 5000;
const REPLY_MS = 5000;
/** How often to check that OBS still answers. */
const CHECK_MS = 5000;
/** How long a press waits for a lost connection to come back, and then for an answer. */
const RECONNECT_MS = 3000;
/** The names OBS gives its recording outputs in Simple and Advanced mode. */
const RECORD_OUTPUTS = ["simple_file_output", "adv_file_output"];

/** Follows OBS recordings and saves marks against the current recording time. */
export class Recorder {
	/** Every attempt to connect gets a new one, so that one that got stuck can't hold up the next. */
	private obs = new OBSWebSocket();
	private connecting: Promise<void> | null = null;
	private settings: ObsSettings = {};
	private connected = false;
	private ready = false;
	/** The recording time OBS gave last, and when that was. */
	private clock = { ms: 0, at: 0 };
	private retry: NodeJS.Timeout | undefined;
	private attempt = 0;
	private isFirstConnection = true;

	/** Called when a press starts or stops being able to save a mark. */
	onReadyChanged: () => void = () => {};

	constructor(
		private readonly store: MarkerStore,
		private readonly log: Log,
		private readonly onFinished: (id: string) => unknown = () => {},
	) {
		setInterval(() => this.connected && void this.check(), CHECK_MS).unref();
	}

	private follow(obs: OBSWebSocket): void {
		const isOld = () => obs !== this.obs;
		obs.on("ConnectionClosed", () => {
			if (isOld() || !this.connected) return;
			this.connected = false;
			this.setReady(false);
			this.store.detach();
			this.log("Lost the connection to OBS");
			this.scheduleRetry();
		});
		obs.on("RecordStateChanged", ({ outputState, outputPath }) => {
			if (isOld()) return;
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
		obs.on("RecordFileChanged", ({ newOutputPath }) => {
			if (isOld()) return;
			void this.attempted(async () => {
				const { ms } = await this.sync();
				if (this.store.isOpen) this.store.fileChanged(newOutputPath, ms);
			});
		});
	}

	/** Connects with new settings, replacing any existing connection. */
	async configure(settings: ObsSettings): Promise<void> {
		const isSame = settings.port === this.settings.port && settings.password === this.settings.password;
		if (isSame && this.connected) return; // Stream Deck can send the same settings again at any time.
		this.settings = settings;
		this.connected = false;
		this.setReady(false);
		this.store.detach();
		await this.connect();
	}

	/** Makes sure that OBS answers and that the keys match what it is doing. Connects again if not. */
	async check(): Promise<void> {
		if (!this.connected) await this.reconnect();
		if (this.connected) await this.ask(REPLY_MS);
	}

	/**
	 * Reads the recording time, or returns null and replaces the connection if OBS doesn't answer.
	 * An OBS that crashed can stay behind frozen, with its connection open, while a new OBS runs beside it.
	 */
	private async ask(ms: number) {
		const { obs } = this;
		const status = await withTimeout(this.sync().catch(() => null), ms);
		if (status || obs !== this.obs || !this.connected) return status;
		this.log("OBS stopped answering. Connecting again");
		this.connected = false;
		this.setReady(false);
		this.store.detach();
		void this.reconnect();
		return null;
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

	/** Takes back the newest mark. */
	undo(): { label: string; ms: number } | null {
		return this.store.undo();
	}

	/** Notes that chat reacted now. The time doesn't have to be exact, so OBS isn't asked. */
	chat(weight: number): void {
		if (this.ready) this.store.chat(weight, this.clock.ms + performance.now() - this.clock.at);
	}

	async mark(label: string): Promise<MarkResult> {
		const pressedAt = performance.now();
		if (!this.connected) await withTimeout(this.reconnect(), RECONNECT_MS);
		if (!this.connected) return { ok: false, reason: "no-obs" };
		let status = await this.ask(REPLY_MS);
		if (!status) {
			await withTimeout(this.reconnect(), RECONNECT_MS);
			if (this.connected) status = await this.ask(RECONNECT_MS);
		}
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
		const { obs } = this;
		const { outputActive, outputPaused, outputDuration } = await obs.call("GetRecordStatus");
		if (obs !== this.obs) throw new Error("The connection to OBS was replaced");
		const status = {
			active: outputActive,
			paused: outputPaused,
			ms: Math.round(outputDuration),
			answeredAt: performance.now(),
		};
		this.clock = { ms: status.ms, at: status.answeredAt };
		this.setReady(outputActive && !outputPaused);
		if (outputActive && !this.store.isOpen) {
			const [directory, path] = await Promise.all([
				obs.call("GetRecordDirectory").then((r) => r.recordDirectory, () => null),
				startedPath || this.recordingPath(),
			]);
			if (obs !== this.obs) throw new Error("The connection to OBS was replaced");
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

	private connect(): Promise<void> {
		const work = this.open().finally(() => {
			if (this.connecting === work) this.connecting = null;
		});
		this.connecting = work;
		return work;
	}

	/** Connects now instead of at the next try, unless that is under way. */
	private async reconnect(): Promise<void> {
		if (this.connecting) return this.connecting;
		if (!this.connected) await this.connect();
	}

	private async open(): Promise<void> {
		clearTimeout(this.retry);
		const attempt = ++this.attempt;
		const { port, password } = this.settings;
		try {
			const old = this.obs;
			this.obs = new OBSWebSocket();
			this.follow(this.obs);
			void old.disconnect().catch(() => {});
			const answer = await withTimeout(this.obs.connect(`ws://127.0.0.1:${port || "4455"}`, password || undefined), REPLY_MS);
			if (!answer) throw new Error("OBS did not answer");
			if (attempt !== this.attempt) return;
			this.connected = true;
			this.log("Connected to OBS");
			void this.attempted(async () => {
				const { active } = await this.sync();
				if (!this.isFirstConnection) return;
				this.isFirstConnection = false;
				// The recording may have ended while the Stream Deck app was restarting.
				const id = active ? null : this.store.closeMissed();
				if (id) await this.onFinished(id);
			});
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
