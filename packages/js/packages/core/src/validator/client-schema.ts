import * as path from "node:path";
import type { ValidationConfig } from "../config.js";

export function isInlineClientSdl(value: string): boolean {
  const trimmed = value.trim();
  if (/[\r\n]/.test(trimmed)) {
    return true;
  }
  if (/\.(graphql|gql)$/i.test(trimmed)) {
    return false;
  }
  return /^(#|"|extend\s|(type|interface|union|enum|input|scalar|schema|directive)\s|schema\s*\{)/.test(
    trimmed,
  );
}

export function resolveClientSchemaPointer(
  validation: ValidationConfig | undefined,
  configDir: string,
): string | undefined {
  const configured = validation?.clientSchema;
  if (configured === undefined) {
    return undefined;
  }
  return isInlineClientSdl(configured)
    ? configured
    : path.resolve(configDir, configured);
}
