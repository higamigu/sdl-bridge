import sdlBridge from "./index.js";

/** Webpack plugin factory for sdl-bridge. */
export const webpack = sdlBridge.webpack;
export { sdlBridge };
export default webpack;
export type {
  SdlBridgePluginOptions,
  SdlBridgeValidationIssue,
  SdlBridgeValidationResult,
  SdlBridgeValidateHook,
} from "./index.js";
