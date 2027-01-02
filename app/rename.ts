import { renameSync } from "node:fs";

const TRIES = 8;
const FIRST_WAIT_MS = 10;

/**
 * Gives a file its real name, replacing what was there. On Windows that fails for a moment
 * while a virus scanner or a sync program such as OneDrive has one of the two open.
 */
export function rename(from: string, to: string): void {
	for (let wait = FIRST_WAIT_MS, left = TRIES; ; wait *= 2, left--) {
		try {
			return renameSync(from, to);
		} catch (error) {
			if (left <= 1 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
		}
	}
}
