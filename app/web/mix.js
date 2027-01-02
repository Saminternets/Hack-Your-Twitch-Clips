// What a Short sounds like. Playing and exporting build the same mix.

const RATE = 48_000;
/** How often the mic is checked for talking, and how the game's volume follows it. */
const STEP = 0.05;
const TALKING = 0.15;
const QUIETEST_TALK = 0.008;
/** Talking stands out this much from the steady hiss or hum of a mic. */
const ABOVE_NOISE = 2.5;
const HOLD = 0.4;
const FADE_DOWN = 0.1;
const FADE_UP = 0.5;
const CURVE_RATE = 8000;

/** Turns downloaded audio into samples. Works before the person has clicked anything. */
export const decode = (data) => new OfflineAudioContext(2, 1, RATE).decodeAudioData(data);

/** A curve that is 1 while someone is talking and 0 when not, with soft steps between. */
export function talkingCurve(mics) {
	const seconds = Math.max(...mics.map((mic) => mic.duration));
	const levels = Array.from({ length: Math.ceil(seconds / STEP) }, (_, i) => Math.max(...mics.map((mic) => loudness(mic, i))));
	const sorted = levels.toSorted((a, b) => a - b);
	const level = (share) => sorted[Math.floor(sorted.length * share)] ?? 0;
	const threshold = Math.max(QUIETEST_TALK, level(0.95) * TALKING, level(0.1) * ABOVE_NOISE);

	const curve = new AudioBuffer({ length: Math.max(1, Math.ceil(seconds * CURVE_RATE)), sampleRate: CURVE_RATE });
	const samples = curve.getChannelData(0);
	let value = 0;
	let quietFor = Infinity;
	for (let i = 0; i < samples.length; i++) {
		quietFor = levels[Math.floor(i / CURVE_RATE / STEP)] > threshold ? 0 : quietFor + 1 / CURVE_RATE;
		const step = 1 / CURVE_RATE;
		value = quietFor < HOLD ? Math.min(1, value + step / FADE_DOWN) : Math.max(0, value - step / FADE_UP);
		samples[i] = value;
	}
	return curve;
}
function loudness(buffer, index) {
	const samples = buffer.getChannelData(0);
	const from = Math.floor(index * STEP * buffer.sampleRate);
	const to = Math.min(samples.length, from + STEP * buffer.sampleRate);
	let sum = 0;
	for (let i = from; i < to; i++) sum += samples[i] ** 2;
	return Math.sqrt(sum / Math.max(1, to - from));
}

/**
 * Connects the tracks to an audio context and starts them.
 * Each track has a role: all, mic, game or music. The game and music go down while the mic is talking.
 */
export function startMix(context, tracks, talking, levels, duck, offset = 0) {
	const at = context.currentTime;
	const sources = [];
	const play = (buffer, to) => {
		const source = new AudioBufferSourceNode(context, { buffer });
		source.connect(to);
		source.start(at, Math.max(0, offset));
		sources.push(source);
	};
	const lowered = new GainNode(context);
	lowered.connect(context.destination);
	const by = new GainNode(context, { gain: -duck / 100 });
	by.connect(lowered.gain);
	if (talking) play(talking, by);

	const volumes = tracks.map(({ role, buffer }) => {
		const volume = new GainNode(context, { gain: levels[role] / 100 });
		volume.connect(role === "game" || role === "music" ? lowered : context.destination);
		play(buffer, volume);
		return { role, volume };
	});
	return {
		startedAt: at - offset,
		change(newLevels, newDuck) {
			by.gain.value = -newDuck / 100;
			for (const { role, volume } of volumes) volume.gain.value = newLevels[role] / 100;
		},
		stop: () => sources.forEach((source) => source.stop()),
	};
}

/** The middle of the loudest second, in seconds. */
export function loudestMoment(buffers) {
	const around = Math.round(0.5 / STEP);
	const length = Math.max(0, ...buffers.map((buffer) => Math.floor(buffer.duration / STEP)));
	const levels = Array.from({ length }, (_, i) => buffers.reduce((sum, buffer) => sum + loudness(buffer, i) ** 2, 0));
	let [best, highest] = [0, -1];
	for (let i = around; i < length - around; i++) {
		let sum = 0;
		for (let j = i - around; j < i + around; j++) sum += levels[j];
		if (sum > highest) [highest, best] = [sum, i * STEP];
	}
	return best;
}

/** The whole mix as a WAV file. With a stretch to begin with, that plays first and then everything from the start. */
export async function renderMix(tracks, talking, levels, duck, seconds, first) {
	const context = new OfflineAudioContext(2, Math.ceil(seconds * RATE), RATE);
	startMix(context, tracks, talking, levels, duck);
	const all = await context.startRendering();
	return wav(first ? beginWith(all, first) : all);
}

function beginWith(all, { from, to }) {
	const [start, length] = [Math.round(from * RATE), Math.round((to - from) * RATE)];
	const result = new AudioBuffer({ numberOfChannels: 2, length: length + all.length, sampleRate: RATE });
	const fade = 0.01 * RATE; // So the cuts don't click.
	for (const channel of [0, 1]) {
		const part = all.getChannelData(channel).slice(start, start + length);
		for (let i = 0; i < fade; i++) {
			part[i] *= i / fade;
			part[part.length - 1 - i] *= i / fade;
		}
		result.copyToChannel(part, channel);
		result.copyToChannel(all.getChannelData(channel), channel, length);
	}
	return result;
}

function wav(buffer) {
	const channels = [buffer.getChannelData(0), buffer.getChannelData(1)];
	let highest = 1;
	for (const channel of channels) for (const sample of channel) highest = Math.max(highest, Math.abs(sample));
	const size = buffer.length * 4;
	const view = new DataView(new ArrayBuffer(44 + size));
	const text = (at, value) => [...value].forEach((letter, i) => view.setUint8(at + i, letter.charCodeAt(0)));
	text(0, "RIFF");
	view.setUint32(4, 36 + size, true);
	text(8, "WAVEfmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // Plain samples
	view.setUint16(22, 2, true);
	view.setUint32(24, RATE, true);
	view.setUint32(28, RATE * 4, true);
	view.setUint16(32, 4, true);
	view.setUint16(34, 16, true);
	text(36, "data");
	view.setUint32(40, size, true);
	const samples = new Int16Array(view.buffer, 44);
	for (let i = 0; i < buffer.length; i++) {
		// Turned down as a whole if it is too loud, so nothing is distorted. The export evens out loudness.
		samples[i * 2] = (channels[0][i] / highest) * 32767;
		samples[i * 2 + 1] = (channels[1][i] / highest) * 32767;
	}
	return new Blob([view], { type: "audio/wav" });
}
