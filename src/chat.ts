// Notices when a Twitch channel's chat reacts. Anyone can read chat, so this needs no sign-in.
// Only the time of a message and how much of a reaction it was are kept, never its words or who wrote it.
import WebSocket from "ws";

const ADDRESS = process.env.TWITCH_CHAT_URL ?? "wss://irc-ws.chat.twitch.tv:443";
const RETRY_MS = 15_000;
/** Twitch sends a ping about every 5 minutes. Without any message for longer, the connection is gone. */
const SILENT_MS = 6 * 60_000;
/** Someone who writes many messages in a row counts once in this time. */
const SAME_PERSON_MS = 4000;
const BOTS = new Set(["nightbot", "streamelements", "streamlabs", "moobot", "fossabot", "wizebot", "sery_bot", "soundalerts", "pokemoncommunitygame"]);
/** Asking for a clip is the clearest sign there is. */
const CLIP_IT = /\bclip(s|ped|pable)?\b/i;
const REACTION = /\b(l+o+l+|l+m+f*a+o+|ro+f+l+|(ha|he|ja){2,}h?|kekw?|o?mega?lul|lul+|icant|pog\w*|hype|omg|wtf|gg|ez|insane|holy|no way|let'?s go+|what+|w+|sheesh)\b|[😂🤣💀😭🔥]/iu;

/** How much of a reaction a message is. */
export function weigh(text: string): number {
	if (text.startsWith("!")) return 0; // A command for a bot
	return CLIP_IT.test(text) ? 4 : REACTION.test(text) ? 2 : 1;
}

export class Chat {
	private channel = "";
	private socket: WebSocket | null = null;
	private timer: NodeJS.Timeout | undefined;
	private readonly lastFrom = new Map<string, number>();

	constructor(
		private readonly onMessage: (weight: number) => void,
		private readonly log: (message: string) => void,
	) {}

	/** Listens to a channel instead of the one before, or to none. */
	follow(channel: string): void {
		if (channel === this.channel) return;
		this.channel = channel;
		this.lastFrom.clear();
		this.connect();
	}

	private connect(): void {
		clearTimeout(this.timer);
		const old = this.socket;
		this.socket = null;
		old?.close();
		if (!this.channel) return;

		const { channel } = this;
		const socket = new WebSocket(ADDRESS);
		this.socket = socket;
		const again = () => {
			if (socket !== this.socket) return;
			this.log("Lost the connection to Twitch chat");
			this.socket = null;
			clearTimeout(this.timer);
			this.timer = setTimeout(() => this.connect(), RETRY_MS);
		};
		const expectMore = () => {
			clearTimeout(this.timer);
			this.timer = setTimeout(() => {
				again();
				socket.close();
			}, SILENT_MS);
		};
		expectMore();
		socket.onopen = () => {
			// Twitch lets names like this one read chat without an account.
			socket.send(`NICK justinfan${Math.floor(10_000 + Math.random() * 80_000)}`);
			socket.send(`JOIN #${channel}`);
		};
		socket.onclose = socket.onerror = again;
		socket.onmessage = ({ data }) => {
			if (socket !== this.socket) return;
			expectMore();
			for (const line of String(data).split("\r\n")) this.read(line, socket);
		};
	}

	private read(line: string, socket: WebSocket): void {
		if (line.startsWith("PING")) return socket.send(line.replace("PING", "PONG"));
		if (/^:\S+ 366 /.test(line)) return this.log("Listening to Twitch chat");
		const [, name, text] = /^:(\w+)!\S+ PRIVMSG #\w+ :(.*)$/.exec(line) ?? [];
		if (!name || !text || BOTS.has(name) || name === this.channel) return;
		const weight = weigh(text);
		const now = performance.now();
		if (!weight || now - (this.lastFrom.get(name) ?? -Infinity) < SAME_PERSON_MS) return;
		this.lastFrom.set(name, now);
		try {
			this.onMessage(weight);
		} catch (error) {
			this.log(`Could not note a chat message: ${error instanceof Error ? error.message : error}`);
		}
	}
}
