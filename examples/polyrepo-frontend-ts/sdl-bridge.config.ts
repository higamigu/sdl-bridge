import { defineConfig } from "@sdl-bridge/core";

// Point this at the backend's `sdl-bridge serve` while developing. The server
// defaults to 127.0.0.1:4099 and never needs to be reachable in production.
const devUrl = process.env.SDL_BRIDGE_URL ?? "http://127.0.0.1:4099";

// CI resolves `ciSource` instead of the localhost dev URL when `--ci` is passed.
const ciUrl =
  process.env.SDL_BRIDGE_CI_URL ??
  "https://artifacts.example.com/core/schema.graphql";
const ciToken = process.env.CI_TOKEN;

export default defineConfig({
  stalePolicy: "if-reachable",
  tamperCheck: true,
  sources: {
    core: {
      source: { type: "http", url: devUrl },
      ciSource: {
        type: "http",
        url: ciUrl,
        ...(ciToken
          ? { headers: { Authorization: `Bearer ${ciToken}` } }
          : {}),
      },
      // The validator and codegen consume the same document globs.
      documents: ["src/**/*.ts", "src/**/*.mts", "src/**/*.vue"],
      outputs: {
        // Committed in polyrepos so builds, Docker images, and git bisect work
        // without the backend running.
        sdl: { path: "src/graphql/core.schema.graphql" },
        codegen: {
          generates: {
            "src/graphql/core.generated.ts": {
              plugins: ["typescript", "typescript-operations"],
            },
          },
        },
      },
    },
  },
});
