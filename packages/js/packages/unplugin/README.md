# `@sdl-bridge/unplugin`

Bundler plugins (Vite, Webpack, Rspack, Rollup) for [`sdl-bridge`](https://github.com/higamigu/sdl-bridge). Automatically starts the multi-source GraphQL SDL watcher during dev server sessions and optionally runs offline operation validation on production builds.

## Installation

```bash
pnpm add -D @sdl-bridge/unplugin @sdl-bridge/core
```

## Usage

### Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import sdlBridge from "@sdl-bridge/unplugin/vite";

export default defineConfig({
  plugins: [
    sdlBridge({
      watchInDev: true,
      validateOnBuild: false,
    }),
  ],
});
```

### Webpack / Rspack / Rollup

```ts
import sdlBridgeWebpack from "@sdl-bridge/unplugin/webpack";
import sdlBridgeRspack from "@sdl-bridge/unplugin/rspack";
import sdlBridgeRollup from "@sdl-bridge/unplugin/rollup";
```

## Options

| Option | Type | Default | Description |
|---|---|---|---|
| `configPath` | `string` | auto-discovered | Explicit path to `sdl-bridge.config.*` |
| `watchInDev` | `boolean` | `true` | Start `BridgeCoordinator` watcher during dev sessions and close cleanly on shutdown |
| `validateOnBuild` | `boolean` | `false` | Run offline GraphQL operation validation during production builds (never contacts dev servers) |
| `logLevel` | `"silent" \| "error" \| "warn" \| "info"` | `"info"` | Plugin log verbosity |

## Documentation & Source

https://github.com/higamigu/sdl-bridge

## License

MIT
