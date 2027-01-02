import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as tf from "@tensorflow/tfjs-core";
import "@tensorflow/tfjs-backend-wasm";

// Recognizes sounds such as laughing and shouting with YAMNet, a small neural network by Google.
// It runs on this computer. tools/make-hearing-model.py made the file with its weights.

export const RATE = 16_000;
/** What the network says about a stretch this long, in samples. */
export const STRETCH = 0.96 * RATE;
/** Samples needed after a stretch, because the last window reaches past it. */
export const REACH = 240;
/** The sounds it knows here, in the order they are stored. */
export const SOUNDS = [
	"speech", "shout", "bellow", "whoop", "yell", "scream", "laughter", "giggle", "snicker", "belly laugh", "chuckle",
	"gasp", "clapping", "cheering", "applause", "music",
] as const;

const WINDOW = 400;
const HOP = 160;
const FRAMES = 96;
const FFT = 512;
const MELS = 64;
const LOWEST = 125;
const HIGHEST = 7500;
const LOG_OFFSET = 0.001;

/** The stride and output channels of each pair of layers after the first. */
const LAYERS = [[1, 64], [2, 128], [1, 128], [2, 256], [1, 256], [2, 512], [1, 512], [1, 512], [1, 512], [1, 512], [1, 512], [2, 1024], [1, 1024]] as const;

type Layer = { weights: tf.Tensor; bias: tf.Tensor };
let layers: Layer[] | null = null;

/** Gets the network ready. */
export async function loadHearing(): Promise<void> {
	if (layers) return;
	tf.env().set("WASM_HAS_MULTITHREAD_SUPPORT", false); // One thread is enough, and leaves the rest for games and OBS.
	if (!(await tf.setBackend("wasm"))) throw new Error("The sound recognition can't run on this computer.");
	await tf.ready();
	layers = readLayers(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "hearing", "yamnet.bin")));
}

function readLayers(file: Buffer): Layer[] {
	let at = 0;
	const floats = (count: number) => {
		const values = new Float32Array(file.buffer.slice(file.byteOffset + at, file.byteOffset + at + count * 4));
		at += count * 4;
		return values;
	};
	const layer = (shape: [number, number, number, number] | [number, number], channels: number): Layer => {
		const scale = floats(channels);
		const bias = tf.tensor1d(floats(channels));
		const count = shape.reduce((all, size) => all * size, 1);
		const weights = Float32Array.from({ length: count }, (_, i) => file.readInt8(at + i) * scale[i % channels]!);
		at += count;
		return { weights: tf.tensor(weights, shape), bias };
	};
	const all = [layer([3, 3, 1, 32], 32)];
	let channels = 32;
	for (const [, filters] of LAYERS) {
		all.push(layer([3, 3, channels, 1], channels), layer([1, 1, channels, filters], filters));
		channels = filters;
	}
	all.push(layer([channels, SOUNDS.length], SOUNDS.length));
	return all;
}

/**
 * Says how sure it is of every sound, from 0 to 1, for stretches that start at some samples.
 * Each stretch needs REACH more samples after it.
 */
export function recognize(samples: Float32Array, starts: number[]): Float32Array[] {
	const [first, ...rest] = layers!;
	const last = rest.pop()!;
	const scores = tf.tidy(() => {
		const input = new Float32Array(starts.length * FRAMES * MELS);
		starts.forEach((start, i) => input.set(spectrogram(samples, start), i * FRAMES * MELS));
		const activate = (x: tf.Tensor, bias: tf.Tensor) => tf.relu(tf.add(x, bias)) as tf.Tensor4D;
		let x = activate(tf.conv2d(tf.tensor4d(input, [starts.length, FRAMES, MELS, 1]), first!.weights as tf.Tensor4D, 2, "same"), first!.bias);
		LAYERS.forEach(([stride], i) => {
			const [depthwise, pointwise] = [rest[i * 2]!, rest[i * 2 + 1]!];
			x = activate(tf.depthwiseConv2d(x, depthwise.weights as tf.Tensor4D, stride, "same"), depthwise.bias);
			x = activate(tf.conv2d(x, pointwise.weights as tf.Tensor4D, 1, "same"), pointwise.bias);
		});
		const pooled = tf.mean(x, [1, 2]) as tf.Tensor2D;
		return tf.sigmoid(tf.add(tf.matMul(pooled, last.weights as tf.Tensor2D), last.bias)).dataSync() as Float32Array;
	});
	return starts.map((_, i) => scores.slice(i * SOUNDS.length, (i + 1) * SOUNDS.length));
}

// The spectrogram the network was trained on

const hann = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));
const melFilters = makeMelFilters();

/** For each mel band, the first frequency bin it uses and how much of every one from there. */
function makeMelFilters(): { from: number; shares: Float64Array }[] {
	const mel = (hertz: number) => 1127 * Math.log(1 + hertz / 700);
	const edges = Array.from({ length: MELS + 2 }, (_, i) => mel(LOWEST) + ((mel(HIGHEST) - mel(LOWEST)) * i) / (MELS + 1));
	return Array.from({ length: MELS }, (_, band) => {
		const [low, middle, high] = [edges[band]!, edges[band + 1]!, edges[band + 2]!];
		const shares = Array.from({ length: FFT / 2 + 1 }, (_, bin) => {
			const at = mel((bin * RATE) / FFT);
			return bin === 0 ? 0 : Math.max(0, Math.min((at - low) / (middle - low), (high - at) / (high - middle)));
		});
		const from = Math.max(0, shares.findIndex((share) => share > 0));
		return { from, shares: Float64Array.from(shares.slice(from, shares.findLastIndex((share) => share > 0) + 1)) };
	});
}

const real = new Float64Array(FFT);
const imaginary = new Float64Array(FFT);

function spectrogram(samples: Float32Array, start: number): Float32Array {
	const result = new Float32Array(FRAMES * MELS);
	const one = new Float64Array(FFT / 2 + 1);
	const two = new Float64Array(FFT / 2 + 1);
	// Sound has no imaginary part, so a second frame can go there and both come out of one transform.
	for (let frame = 0; frame < FRAMES; frame += 2) {
		const from = start + frame * HOP;
		for (let i = 0; i < WINDOW; i++) {
			real[i] = (samples[from + i] ?? 0) * hann[i]!;
			imaginary[i] = (samples[from + HOP + i] ?? 0) * hann[i]!;
		}
		real.fill(0, WINDOW);
		imaginary.fill(0, WINDOW);
		fft(real, imaginary);
		for (let bin = 0; bin <= FFT / 2; bin++) {
			const mirror = (FFT - bin) % FFT;
			const [r, i, mr, mi] = [real[bin]!, imaginary[bin]!, real[mirror]!, imaginary[mirror]!];
			one[bin] = Math.sqrt((r + mr) ** 2 + (i - mi) ** 2) / 2;
			two[bin] = Math.sqrt((i + mi) ** 2 + (r - mr) ** 2) / 2;
		}
		intoBands(one, result, frame * MELS);
		intoBands(two, result, (frame + 1) * MELS);
	}
	return result;
}

function intoBands(magnitude: Float64Array, result: Float32Array, at: number): void {
	for (let band = 0; band < MELS; band++) {
		const { from, shares } = melFilters[band]!;
		let sum = 0;
		for (let i = 0; i < shares.length; i++) sum += magnitude[from + i]! * shares[i]!;
		result[at + band] = Math.log(sum + LOG_OFFSET);
	}
}

const cosines = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos((-2 * Math.PI * i) / FFT));
const sines = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.sin((-2 * Math.PI * i) / FFT));

/** A fast Fourier transform in place, for FFT values. */
function fft(re: Float64Array, im: Float64Array): void {
	for (let i = 1, j = 0; i < FFT; i++) {
		let bit = FFT >> 1;
		for (; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if (i >= j) continue;
		const [r, m] = [re[i]!, im[i]!];
		re[i] = re[j]!;
		im[i] = im[j]!;
		re[j] = r;
		im[j] = m;
	}
	for (let half = 1; half < FFT; half *= 2) {
		const step = FFT / 2 / half;
		for (let i = 0; i < half; i++) {
			const cos = cosines[i * step]!;
			const sin = sines[i * step]!;
			for (let a = i; a < FFT; a += 2 * half) {
				const b = a + half;
				const r = re[b]! * cos - im[b]! * sin;
				const m = re[b]! * sin + im[b]! * cos;
				re[b] = re[a]! - r;
				im[b] = im[a]! - m;
				re[a] = re[a]! + r;
				im[a] = im[a]! + m;
			}
		}
	}
}
