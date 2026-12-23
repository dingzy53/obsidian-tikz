import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		// The package has no runtime entry, only types.
		alias: { obsidian: fileURLToPath(new URL("./test/setup/obsidian.ts", import.meta.url)) },
	},
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		exclude: ["test/e2e/**", ".obsidian-cache/**", "node_modules/**"],
		setupFiles: ["test/setup/nodeApi.ts"],
		pool: "forks",
		testTimeout: 90_000,
	},
});
