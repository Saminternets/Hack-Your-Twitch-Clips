import { cpSync, mkdirSync, rmSync } from "node:fs";
import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

const PLUGIN = "com.saminternets.stream-clipper.sdPlugin";

const plugin = {
	input: "src/plugin.ts",
	output: { file: `${PLUGIN}/bin/plugin.js`, format: "es" },
	plugins: [
		typescript(),
		nodeResolve({ browser: false, exportConditions: ["node"], preferBuiltins: true }),
		commonjs(),
		{
			name: "copy-review-page",
			writeBundle() {
				rmSync(`${PLUGIN}/app`, { recursive: true, force: true });
				cpSync("app/web", `${PLUGIN}/app`, { recursive: true });
			},
		},
		{
			name: "emit-module-package-file",
			generateBundle() {
				this.emitFile({ fileName: "package.json", source: '{ "type": "module" }', type: "asset" });
			},
		},
	],
};

/** The process that listens to recordings. CommonJS, because the sound recognition needs it. */
const listener = {
	input: "app/listener.ts",
	external: ["node-fetch"], // Only for downloading models, which this never does.
	output: { file: `${PLUGIN}/bin/listener.cjs`, format: "cjs", inlineDynamicImports: true },
	plugins: [
		typescript(),
		nodeResolve({ browser: false, exportConditions: ["node"], preferBuiltins: true }),
		commonjs({ ignoreDynamicRequires: true }),
		{
			name: "copy-hearing",
			writeBundle() {
				mkdirSync(`${PLUGIN}/bin/hearing`, { recursive: true });
				cpSync("app/hearing", `${PLUGIN}/bin/hearing`, { recursive: true });
				const wasm = "tfjs-backend-wasm-simd.wasm";
				cpSync(`node_modules/@tensorflow/tfjs-backend-wasm/dist/${wasm}`, `${PLUGIN}/bin/${wasm}`);
			},
		},
	],
};

export default [plugin, listener];
