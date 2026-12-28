// Runs the review page without Stream Deck: npm run review
import { join } from "node:path";
import { startServer } from "./server.ts";

const address = await startServer(join(import.meta.dirname, "web"), console.error);
console.log(`Review your clips at ${address}. Press Ctrl+C to stop.`);
