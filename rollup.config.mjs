import { cpSync, rmSync } from "node:fs";
import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

const PLUGIN = "com.saminternets.stream-clipper.sdPlugin";

export default {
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
