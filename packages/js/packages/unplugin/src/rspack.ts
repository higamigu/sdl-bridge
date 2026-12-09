import sdlBridge from "./index.js";

/** Rspack plugin factory for sdl-bridge. */
export const rspack = sdlBridge.rspack;
export { sdlBridge };
export default rspack;
export type {
  SdlBridgePluginOptions,
  SdlBridgeValidationIssue,
  SdlBridgeValidationResult,
  SdlBridgeValidateHook,
} from "./index.js";
