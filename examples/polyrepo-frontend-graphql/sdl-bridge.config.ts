import { defineConfig } from "@sdl-bridge/core";

const devUrl = process.env.SDL_BRIDGE_URL ?? "http://127.0.0.1:4099";

export default defineConfig({
  stalePolicy: "if-reachable",
  tamperCheck: true,
  sources: {
    core: {
      source: { type: "http", url: devUrl },
      ciSource: {
        type: "http",
        url:
          process.env.SDL_BRIDGE_CI_URL ??
          "https://artifacts.example.com/core/schema.graphql",
      },
      // Raw documents only: no tagged templates and no codegen dependency.
      documents: ["src/**/*.graphql", "src/**/*.gql"],
      outputs: {
        sdl: { path: "src/graphql/core.schema.graphql" },
      },
    },
  },
});
