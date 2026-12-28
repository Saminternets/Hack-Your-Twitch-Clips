// What a Short looks like. The preview and the export both use this, so they can't differ.

export const WIDTH = 1080;
export const HEIGHT = 1920;
/** The part YouTube and Instagram leave clear of their own buttons and text. */
export const CLEAR = { left: 162, right: 918, top: 288, bottom: 1248 };
const FACECAM_HEIGHT = 640;
const SIZE = 88;
const SMALLEST = 48;
const CENTER_SNAP = 24;

/** The largest part of a box with the wanted shape. `at` is where it sits in the spare room, from 0 to 1. */
function fill(box, source, width, height, at = 0.5) {
	const wanted = (width / height) * (source.height / source.width); // Width over height, in shares of the picture.
	if (box.w / box.h > wanted) {
		const w = box.h * wanted;
		return { x: box.x + (box.w - w) * at, y: box.y, w, h: box.h };
	}
	const h = box.w / wanted;
	return { x: box.x, y: box.y + (box.h - h) / 2, w: box.w, h };
}

/** The part of the facecam box that shows, because the box can have any shape. */
export const facecamPart = (facecam, source) => fill(facecam, source, WIDTH, FACECAM_HEIGHT);

/** Which parts of the picture to stack, from the top. */
export function pieces({ layout, gameX }, facecam, source) {
	const whole = { x: 0, y: 0, w: 1, h: 1 };
	const game = (height) => ({ box: fill(whole, source, WIDTH, height, gameX), height });
	if (layout !== "facecam" || !facecam) return [game(HEIGHT)];
	return [{ box: facecamPart(facecam, source), height: FACECAM_HEIGHT }, game(HEIGHT - FACECAM_HEIGHT)];
}

export function drawPicture(context, video, stack) {
	let top = 0;
	for (const { box, height } of stack) {
		const { videoWidth: w, videoHeight: h } = video;
		context.drawImage(video, box.x * w, box.y * h, box.w * w, box.h * h, 0, top, WIDTH, height);
		top += height;
	}
}

const STYLES = {
	plate: { fill: "#000000", line: 1.24, side: 0.28 },
	red: { fill: "#e5142b", line: 1.24, side: 0.28 },
	outline: { fill: null, line: 1.06, side: 0.1 },
};
const setFont = (context, size) => (context.font = `850 ${size}px "Anybody Wide", "Arial Black", sans-serif`);

/** Puts words on lines. Words that are too long for a line are only broken when nothing else is left. */
function wrap(context, text, width, breakWords = false) {
	const fits = (part) => context.measureText(part).width <= width;
	const pieces = (word) => {
		if (!breakWords || fits(word)) return [word];
		const parts = [""];
		for (const letter of word) {
			if (parts.at(-1) && !fits(parts.at(-1) + letter)) parts.push("");
			parts[parts.length - 1] += letter;
		}
		return parts;
	};
	return text.split("\n").flatMap((paragraph) => {
		const lines = [];
		for (const word of paragraph.trim().split(/\s+/).flatMap(pieces)) {
			const longer = lines.length ? `${lines.at(-1)} ${word}` : word;
			if (lines.length && fits(longer)) lines[lines.length - 1] = longer;
			else lines.push(word);
		}
		return lines;
	});
}

/** Breaks a text into lines and finds where it goes, always inside the clear area. */
export function placeText(context, { text: written, style, x, y }) {
	const { line, side } = STYLES[style];
	const wanted = Math.max(2, written.trim().split("\n").length);
	let size = SIZE;
	let lines;
	let widest;
	for (; ; size -= 4) {
		setFont(context, size);
		const room = CLEAR.right - CLEAR.left - 2 * side * size;
		lines = wrap(context, written.trim(), room, size <= SMALLEST);
		widest = Math.max(...lines.map((text) => context.measureText(text).width));
		if (size <= SMALLEST || (lines.length <= wanted && widest <= room)) {
			// Make the lines about equally long, without adding any.
			for (let narrower = room; narrower > 100; narrower -= 10) {
				const balanced = wrap(context, written.trim(), narrower);
				if (balanced.length > lines.length || Math.max(...balanced.map((text) => context.measureText(text).width)) > narrower) break;
				lines = balanced;
			}
			widest = Math.max(...lines.map((text) => context.measureText(text).width));
			break;
		}
	}
	const width = widest + 2 * side * size;
	const height = lines.length * line * size;
	const within = (value, low, high) => (low > high ? (low + high) / 2 : Math.min(high, Math.max(low, value)));
	const snapped = Math.abs(x - WIDTH / 2) < CENTER_SNAP ? WIDTH / 2 : x;
	return {
		size, lines, width, height,
		x: within(snapped, CLEAR.left + width / 2, CLEAR.right - width / 2),
		y: within(y, CLEAR.top + height / 2, CLEAR.bottom - height / 2),
	};
}

export function drawText(context, item) {
	const { size, lines, height, x, y } = placeText(context, item);
	const { fill: plate, line, side } = STYLES[item.style];
	setFont(context, size);
	context.textAlign = "center";
	context.textBaseline = "alphabetic";
	context.lineJoin = "round";
	lines.forEach((text, i) => {
		const top = y - height / 2 + i * line * size;
		const baseline = top + (line / 2 + 0.35) * size;
		if (plate) {
			const width = context.measureText(text).width + 2 * side * size;
			context.fillStyle = plate;
			context.fillRect(x - width / 2, top, width, Math.ceil(line * size));
		} else {
			context.strokeStyle = "#000000";
			context.lineWidth = 0.2 * size;
			context.strokeText(text, x, baseline);
		}
	});
	// Letters go on last, so no plate or outline covers the line above.
	context.fillStyle = "#ffffff";
	lines.forEach((text, i) => context.fillText(text, x, y - height / 2 + i * line * size + (line / 2 + 0.35) * size));
}

/** Texts as an image to lay over the exported video. */
export function textImage(items) {
	const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
	const context = canvas.getContext("2d");
	for (const item of items) drawText(context, item);
	return canvas.convertToBlob({ type: "image/png" });
}
