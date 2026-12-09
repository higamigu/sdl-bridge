import sdlBridge from "./index.js";

/** Rollup plugin factory for sdl-bridge. */
export const rollup = sdlBridge.rollup;
export { sdlBridge };
export default rollup;
export type {
  SdlBridgePluginOptions,
  SdlBridgeValidationIssue,
  SdlBridgeValidationResult,
  SdlBridgeValidateHook,
} from "./index.js";
