// Turns what was heard in a recording into moments worth a look, best first.

/** Seconds that each value in `laugh` and the others stands for, and each value in `level`. */
export const STRETCH_SECONDS = 0.96;
export const LEVEL_SECONDS = 0.1;

/** What was heard, over the whole video file. */
export type Heard = {
	/** How sure the network is, from 0 to 1, for every stretch. */
	laugh: number[];
	shout: number[];
	speech: number[];
	/** Loudness in decibels, for every step. */
	level: number[];
};
/** A chat message: when it came, in seconds into the video, and how much of a reaction it was. */
export type ChatMessage = { at: number; weight: number };
export type Reason = "Laughing" | "Shouting" | "Got loud" | "Chat reacted";
export type Moment = { at: number; start: number; end: number; score: number; reasons: Reason[] };

/** What is usual is measured over this many seconds on each side, so a noisy game doesn't count as one long moment. */
const USUAL_SECONDS = 150;
/** Louder than usual by this many decibels is as good as it gets. */
const LOUD = 15;
const LOUD_FROM = 5;
/** Between words a mic is silent. What is this much quieter than the loud parts says nothing about how loud talking usually is. */
const QUIET = 25;
/** Loudness alone says little, since games are loud too. It says more while someone is talking. */
const LOUD_SHARE = 0.1;
const LOUD_SHARE_TALKING = 0.8;
/** How sure the network has to be for it to count, and how much surer counts in full. Measured in odds, as being 99% sure is a lot more than 90%. */
const HEARD_FROM = 0.1;
const MUCH_SURER = 5;
/** Reactions within about this many seconds belong together. */
const TOGETHER = 6;
/** A reaction that lasts is better than a short one. This is how much the seconds around count. */
const AROUND = 1.1;
/** Chat answers this many seconds after something happens: the stream's delay, then typing. */
const CHAT_DELAY = { from: 4, to: 28 };
/** This much more chat than usual counts in full. */
const MUCH_CHAT = 8;
const CHAT_SHARE = 1.2;
const SOUND_SHARE = 0.2;
/** A second reason is only given when it is at least this strong. */
const ALSO = 0.4;
/** Moments closer than this are the same one. */
const APART = 40;
const LOWEST_SCORE = 0.4;
/** More than anyone would look through. */
const MOST_PER_HOUR = 20;

/** Seconds kept before the first reaction, since what it is about comes first, and after the last. */
const LEAD_IN = 12;
const LEAD_OUT = 2.5;
const SHORTEST = 15;
const LONGEST = 58;
/** A start or end can move this far to fall in a pause. */
const PAUSE_WITHIN = 2;

/** Finds the moments in one video file. */
export function findMoments(heard: Heard, chat: ChatMessage[] = []): Moment[] {
	const signals = measure(heard, chat);
	const { total } = signals;
	const most = Math.ceil((total.length * STRETCH_SECONDS * MOST_PER_HOUR) / 3600);
	const best = total.map((score, i) => ({ score, i })).filter(({ score }) => score >= LOWEST_SCORE).sort((a, b) => b.score - a.score);
	const chosen: Moment[] = [];
	for (const { score, i } of best) {
		if (chosen.length >= most) break;
		const at = (i + 0.5) * STRETCH_SECONDS;
		if (chosen.some((other) => Math.abs(other.at - at) < APART)) continue;
		chosen.push({ at, ...trim(signals, heard.level, i), score: Math.round(score * 100) / 100, reasons: reasonsFor(signals, i) });
	}
	return chosen;
}

/** Suggests a tighter start and end for a clip: around its strongest reaction, and cut in pauses. */
export function tighten(heard: Heard, chat: ChatMessage[], start: number, end: number): { start: number; end: number } {
	const signals = measure(heard, chat);
	const from = Math.max(0, Math.floor(start / STRETCH_SECONDS));
	const to = Math.min(signals.total.length, Math.ceil(end / STRETCH_SECONDS));
	let strongest = from;
	for (let i = from; i < to; i++) if (signals.total[i]! > signals.total[strongest]!) strongest = i;
	// Without any reaction there is nothing to aim for, so only the ends move into pauses.
	if ((signals.total[strongest] ?? 0) < LOWEST_SCORE / 2) {
		const ends = { start: quietest(heard.level, start, start, start + PAUSE_WITHIN), end: Math.min(end, quietest(heard.level, end, end - PAUSE_WITHIN, end)) };
		return ends.end - ends.start >= 1 ? ends : { start, end };
	}
	const tight = trim(signals, heard.level, strongest);
	return { start: Math.max(start, tight.start), end: Math.min(end, tight.end) };
}

type Signals = { laugh: number[]; shout: number[]; loud: number[]; chat: number[]; now: number[]; total: number[] };

function measure({ laugh, shout, speech, level }: Heard, chat: ChatMessage[]): Signals {
	const steps = STRETCH_SECONDS / LEVEL_SECONDS;
	// The loud end of a stretch, so a single shout in it still counts.
	const levels = laugh.map((_, i) => {
		const part = level.slice(Math.floor(i * steps), Math.floor((i + 1) * steps)).sort((a, b) => b - a);
		return part[Math.floor(part.length / 5)] ?? -90;
	});
	const aboveUsual = (values: number[], lowest = -Infinity) => {
		const usual = rollingMedian(values, Math.round(USUAL_SECONDS / STRETCH_SECONDS), lowest);
		return values.map((value, i) => value - usual[i]!);
	};
	const clear = (values: number[]) => aboveUsual(values).map((value) => Math.max(0, value));
	const odds = (share: number) => Math.log((share + 1e-4) / (1.0001 - share));
	const sure = (share: number) => Math.max(0, (odds(share) - odds(HEARD_FROM)) / MUCH_SURER);
	const laughing = clear(laugh.map(sure));
	const shouting = clear(shout.map(sure));
	const audible = (levels.toSorted((a, b) => b - a)[Math.floor(levels.length / 20)] ?? 0) - QUIET;
	const loud = aboveUsual(levels, audible).map((above, i) => {
		const share = LOUD_SHARE + (LOUD_SHARE_TALKING - LOUD_SHARE) * speech[i]!;
		return Math.min(1, Math.max(0, (above - LOUD_FROM) / (LOUD - LOUD_FROM))) * share;
	});
	const chatting = chatAbout(chat, laugh.length);
	const now = laughing.map((value, i) => value + shouting[i]! + loud[i]!);
	const reach = Math.round(TOGETHER / STRETCH_SECONDS);
	const total = now.map((value, i) => {
		let around = 0;
		for (let d = 1; d <= reach; d++) around += ((now[i - d] ?? 0) + (now[i + d] ?? 0)) * (1 - d / (reach + 1));
		return (value + around * AROUND) * SOUND_SHARE + chatting[i]! * CHAT_SHARE;
	});
	return { laugh: laughing, shout: shouting, loud, chat: chatting, now, total };
}

/** How much more chat than usual came in the time it takes to react to each stretch. */
function chatAbout(chat: ChatMessage[], length: number): number[] {
	if (!chat.length) return new Array<number>(length).fill(0);
	const perStretch = new Array<number>(length + 1).fill(0);
	for (const { at, weight } of chat) {
		const i = Math.floor(at / STRETCH_SECONDS);
		if (i >= 0 && i < length) perStretch[i]! += weight;
	}
	const before = [0];
	for (const weight of perStretch) before.push(before.at(-1)! + weight);
	const usual = before.at(-1)! / length;
	const [from, to] = [CHAT_DELAY.from, CHAT_DELAY.to].map((seconds) => Math.round(seconds / STRETCH_SECONDS)) as [number, number];
	return Array.from({ length }, (_, i) => {
		const [a, b] = [Math.min(length, i + from), Math.min(length, i + to)];
		return Math.min(1, Math.max(0, before[b]! - before[a]! - usual * (to - from) * 1.5) / MUCH_CHAT);
	});
}

function reasonsFor({ laugh, shout, loud, chat }: Signals, i: number): Reason[] {
	const reach = Math.round(TOGETHER / STRETCH_SECONDS);
	const most = (values: number[]) => Math.max(...values.slice(Math.max(0, i - reach), i + reach + 1));
	const strengths: [Reason, number][] = [
		["Laughing", most(laugh)],
		["Shouting", most(shout)],
		["Chat reacted", chat[i]!],
		["Got loud", most(loud) * 0.6],
	];
	strengths.sort((a, b) => b[1] - a[1]);
	return strengths.filter(([, strength], rank) => rank === 0 || strength > ALSO).map(([reason]) => reason);
}

/** Takes in every reaction around the strongest one, with room before it, and cuts in pauses. */
function trim({ now }: Signals, level: number[], strongest: number): { start: number; end: number } {
	const middle = (strongest + 0.5) * STRETCH_SECONDS;
	const enough = Math.max(0.15, now[strongest]! * 0.3);
	const reach = Math.round(TOGETHER / STRETCH_SECONDS);
	const lastReaction = (direction: 1 | -1) => {
		let last = strongest;
		for (let i = strongest; Math.abs(i - last) <= reach && Math.abs(i - strongest) * STRETCH_SECONDS < LONGEST / 2; i += direction) {
			if ((now[i] ?? 0) >= enough) last = i;
		}
		return last;
	};
	const length = level.length * LEVEL_SECONDS;
	const wantedStart = Math.max(0, lastReaction(-1) * STRETCH_SECONDS - LEAD_IN);
	const wantedEnd = Math.min(length, Math.max((lastReaction(1) + 1) * STRETCH_SECONDS + LEAD_OUT, wantedStart + SHORTEST));
	const start = wantedStart > 0 ? quietest(level, wantedStart, wantedStart - PAUSE_WITHIN, Math.min(middle, wantedStart + PAUSE_WITHIN)) : 0;
	const end = wantedEnd < length ? quietest(level, wantedEnd, Math.max(middle, wantedEnd - 1), wantedEnd + PAUSE_WITHIN) : length;
	return { start: round(start), end: round(Math.min(end, start + LONGEST)) };
}

/** The quietest place between two times, preferring ones close to the wanted time. */
function quietest(level: number[], wanted: number, from: number, to: number): number {
	let best = wanted;
	let lowest = Infinity;
	for (let i = Math.max(1, Math.ceil(from / LEVEL_SECONDS)); i * LEVEL_SECONDS <= to && i < level.length - 1; i++) {
		const loudness = (level[i - 1]! + level[i]! + level[i + 1]!) / 3 + Math.abs(i * LEVEL_SECONDS - wanted) * 2;
		if (loudness < lowest) [lowest, best] = [loudness, (i + 0.5) * LEVEL_SECONDS];
	}
	return best;
}

const round = (seconds: number) => Math.round(seconds * 10) / 10;

/** The middle of the values around each place that aren't too low. Worked out for every tenth place, since it changes slowly. */
function rollingMedian(values: number[], reach: number, lowest: number): number[] {
	const every = 10;
	const some = Array.from({ length: Math.ceil(values.length / every) }, (_, i) => {
		const sorted = values.slice(Math.max(0, i * every - reach), i * every + reach + 1).filter((value) => value >= lowest).sort((a, b) => a - b);
		return sorted[Math.floor(sorted.length / 2)] ?? lowest;
	});
	return values.map((_, i) => some[Math.floor(i / every)]!);
}
