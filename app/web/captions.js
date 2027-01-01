// Turns words into short captions, a few words at a time.

const MAX_LETTERS = 24;
const MAX_WORDS = 5;
const SENTENCE_PART = /[.!?,;:]["']?$/;
/** The last word of a sentence may make a caption a little longer, so it isn't left on its own. */
const ROOM_TO_END = { letters: 8, words: 1 };
const PAUSE = 0.6;
/** Captions this close together follow each other without a gap, so they don't flicker. */
const CLOSE = 0.5;
const LINGER = 0.3;
const SHORTEST = 0.4;

export function toCaptions(words) {
	const captions = [];
	let last = null;
	for (const { start, end, text } of words) {
		const room = SENTENCE_PART.test(text) ? ROOM_TO_END : { letters: 0, words: 0 };
		const isFull = last && (last.text.length + 1 + text.length > MAX_LETTERS + room.letters || last.words >= MAX_WORDS + room.words);
		if (!last || isFull || start - last.end > PAUSE || SENTENCE_PART.test(last.text)) {
			last = { start, end, text, words: 1 };
			captions.push(last);
		} else {
			last.end = Math.max(last.end, end);
			last.text += ` ${text}`;
			last.words++;
		}
	}
	return captions.map(({ start, end, text }, i) => {
		const next = captions[i + 1]?.start ?? Infinity;
		const lasts = Math.max(end + LINGER, start + SHORTEST);
		return { start, end: next - end < CLOSE ? next : Math.min(lasts, next), text };
	});
}

/** Makes captions again around the ones that were corrected by hand, which stay as they are. */
export function remakeCaptions(words, captions) {
	const kept = captions.filter(({ edited }) => edited).sort((a, b) => a.start - b.start);
	const between = [{ start: -Infinity, end: -Infinity }, ...kept].map(({ end }, i) => {
		const until = kept[i]?.start ?? Infinity;
		const inside = words.filter((word) => (word.start + word.end) / 2 >= end && (word.start + word.end) / 2 < until);
		return toCaptions(inside).map((caption) => ({ ...caption, start: Math.max(end, caption.start), end: Math.min(until, caption.end) }));
	});
	return between.flatMap((made, i) => (kept[i] ? [...made, kept[i]] : made));
}

/** The caption at a moment in the clip, if there is one. */
export const captionAt = (captions, seconds) => captions.find(({ start, end, text }) => text.trim() && seconds >= start && seconds < end);
