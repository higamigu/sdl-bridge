import sdlBridge from "./index.js";

/** Vite plugin factory for sdl-bridge. */
export const vite = sdlBridge.vite;
export { sdlBridge };
export default vite;
export type {
  SdlBridgePluginOptions,
  SdlBridgeValidationIssue,
  SdlBridgeValidationResult,
  SdlBridgeValidateHook,
} from "./index.js";
