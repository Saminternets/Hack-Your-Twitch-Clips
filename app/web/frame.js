// What a Short looks like. The preview and the export both use this, so they can't differ.

export const WIDTH = 1080;
export const HEIGHT = 1920;
/** The part YouTube and Instagram leave clear of their own buttons and text. */
export const CLEAR = { left: 162, right: 918, top: 288, bottom: 1248 };
const SIZE = 88;
const SMALLEST = 48;
const CENTER_SNAP = 24;

/** A picture this close to filling its area does fill it, so no thin strip is left beside it. */
const NEARLY = 1.08;
/** The blurred backdrop is made at a tenth of the size. The export uses the same numbers. */
const BLUR = { shrink: 10, sigma: 6, margin: 18 };
const WHOLE = { x: 0, y: 0, w: 1, h: 1 };
const even = (pixels) => Math.round(pixels / 2) * 2;

/**
 * Fits a part of the picture in an area. At a zoom of 1 all of it shows, and closer than that its edges are cut off.
 * `x` and `y` say which edges, from 0 to 1. `rest` is where spare height goes: 0 puts the picture at the top, 1 at the bottom.
 */
function place(part, source, height, { zoom, x, y, rest }) {
	const [partWidth, partHeight] = [part.w * source.width, part.h * source.height];
	const fits = Math.min(WIDTH / partWidth, height / partHeight) * zoom;
	const fills = Math.max(WIDTH / partWidth, height / partHeight);
	const crop = (scale) => {
		const w = Math.min(1, WIDTH / (partWidth * scale)) * part.w;
		const h = Math.min(1, height / (partHeight * scale)) * part.h;
		return { x: part.x + (part.w - w) * x, y: part.y + (part.h - h) * y, w, h };
	};
	if (fits * NEARLY >= fills) return { box: crop(Math.max(fits, fills)), height };
	const size = { w: Math.min(WIDTH, even(partWidth * fits)), h: Math.min(height, even(partHeight * fits)) };
	return { box: crop(fits), height, place: { x: even((WIDTH - size.w) / 2), y: even((height - size.h) * rest), ...size }, behind: crop(fills) };
}

/** Makes a box larger around its middle, without leaving the picture. */
function widen(box, by) {
	const [w, h] = [Math.min(1, box.w * by), Math.min(1, box.h * by)];
	const within = (start, size, wider) => Math.min(1 - wider, Math.max(0, start + (size - wider) / 2));
	return { x: within(box.x, box.w, w), y: within(box.y, box.h, h), w, h };
}

/**
 * The whole pixels inside a box, without the outermost one. Video colors run over by a pixel,
 * and a hand-drawn box is easily a little too large, so a strip of game would show along the facecam's edge.
 */
function insideOf({ x, y, w, h }, { width, height }) {
	const slack = 0.01; // So a box that is already on whole pixels stays there.
	// At the edge of the recording there is nothing to keep out.
	const first = (start) => (start < 1 ? 0 : Math.ceil(start - slack) + 1);
	const last = (end, size) => (end > size - 1 ? size : Math.floor(end + slack) - 1);
	const [left, top, right, bottom] = [first(x * width), first(y * height), last((x + w) * width, width), last((y + h) * height, height)];
	return { x: left / width, y: top / height, w: (right - left) / width, h: (bottom - top) / height };
}

/** Which parts of the picture to stack, from the top, and how each sits in its area. */
export function pieces(design, facecam, source) {
	const game = (height, rest) => place(WHOLE, source, height, { zoom: design.gameZoom, x: design.gameX, y: design.gameY, rest });
	if (design.layout !== "facecam" || !facecam) return [game(HEIGHT, 0.5)];
	const height = even(HEIGHT * design.facecamSize);
	const zoom = design.facecamZoom;
	// Zooming out past the box shows what is around it, for a box that was drawn too tight.
	const camera = place(zoom < 1 ? widen(facecam, 1 / zoom) : insideOf(facecam, source), source, height, { zoom: Math.max(1, zoom), x: design.facecamX, y: design.facecamY, rest: 1 });
	// The two touch, so spare room ends up at the bottom, where the apps put their own text.
	return [camera, game(HEIGHT - height, 0)];
}

let small;
function drawBackdrop(context, video, box, top, height) {
	small ??= new OffscreenCanvas(1, 1).getContext("2d");
	const { shrink, sigma, margin } = BLUR;
	const [w, h] = [WIDTH / shrink, Math.round(height / shrink)];
	Object.assign(small.canvas, { width: w, height: h });
	small.filter = `blur(${sigma}px)`;
	const { videoWidth, videoHeight } = video;
	small.drawImage(video, box.x * videoWidth, box.y * videoHeight, box.w * videoWidth, box.h * videoHeight, -margin, -margin, w + 2 * margin, h + 2 * margin);
	context.drawImage(small.canvas, 0, top, WIDTH, height);
}

export function drawPicture(context, video, stack) {
	let top = 0;
	const { videoWidth, videoHeight } = video;
	for (const { box, height, behind, place: to = { x: 0, y: 0, w: WIDTH, h: height } } of stack) {
		if (behind) drawBackdrop(context, video, behind, top, height);
		context.drawImage(video, box.x * videoWidth, box.y * videoHeight, box.w * videoWidth, box.h * videoHeight, to.x, top + to.y, to.w, to.h);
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

/** Where the lit word is on each line. A word that was too long for one line is lit on all of its lines. */
function litParts(context, lines, lit) {
	let index = 0;
	let letters = 0;
	const words = lines.text.trim().split(/\s+/);
	return lines.broken.map((line) => {
		let before = "";
		let found = null;
		for (const part of line.split(" ")) {
			if (index === lit) found = { from: context.measureText(before).width, width: context.measureText(part).width };
			before += `${part} `;
			letters += part.length;
			if (letters >= words[index].length) [index, letters] = [index + 1, 0];
		}
		return found;
	});
}

/** Draws a text. `lit` is the number of the word that is being said, counted from 0, if any. */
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
	if (item.lit !== undefined) {
		setFont(context, size);
		// Red stands out from both other styles, but not from itself.
		context.fillStyle = item.style === "red" ? "#000000" : "#e5142b";
		litParts(context, { text: item.text, broken: lines }, item.lit).forEach((part, i) => {
			if (!part) return;
			const left = x - context.measureText(lines[i]).width / 2 + part.from;
			const [beside, tall] = [0.09 * size, 0.98 * size];
			context.fillRect(left - beside, y - height / 2 + (i + 0.5) * line * size - tall / 2, part.width + 2 * beside, tall);
		});
	}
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
