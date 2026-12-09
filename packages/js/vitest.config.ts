import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

function source(relativePath: string): string {
  return fileURLToPath(new URL(relativePath, import.meta.url));
}

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "@sdl-bridge/unplugin/vite",
        replacement: source("./packages/unplugin/src/vite.ts"),
      },
      {
        find: "@sdl-bridge/unplugin/webpack",
        replacement: source("./packages/unplugin/src/webpack.ts"),
      },
      {
        find: "@sdl-bridge/unplugin/rspack",
        replacement: source("./packages/unplugin/src/rspack.ts"),
      },
      {
        find: "@sdl-bridge/unplugin/rollup",
        replacement: source("./packages/unplugin/src/rollup.ts"),
      },
      {
        find: "@sdl-bridge/unplugin",
        replacement: source("./packages/unplugin/src/index.ts"),
      },
      {
        find: "@sdl-bridge/core",
        replacement: source("./packages/core/src/index.ts"),
      },
    ],
  },
  test: {
    include: ["packages/*/tests/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    restoreMocks: true,
  },
});
