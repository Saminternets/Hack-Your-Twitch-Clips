// Used by both pages.

export const $ = (id) => document.getElementById(id);
export const element = (tag, props = {}, ...children) => {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children);
	return node;
};
export const time = (seconds) => {
	const s = Math.max(0, Math.floor(seconds));
	const pad = (n) => String(n).padStart(2, "0");
	return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
export const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export async function api(path, method = "GET", data) {
	const response = await fetch(`/api/${path}`, {
		method,
		body: data instanceof FormData ? data : data && JSON.stringify(data),
		keepalive: method === "PUT", // So a change still arrives when it is made while leaving the page.
	}).catch(() => {
		throw new Error("The clipper isn't running. Check that Stream Deck is open, then reload this page.");
	});
	const result = await response.json();
	if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code });
	return result;
}

/** The address of something in the API, such as recordings/a/clips/1. */
export const address = (...parts) => parts.map(encodeURIComponent).join("/");

export const explain = (error) =>
	error.code === "ffmpeg-missing"
		? "The clipper needs ffmpeg to read video. Open Terminal, run: winget install Gyan.FFmpeg, then restart Stream Deck."
		: error.message;
