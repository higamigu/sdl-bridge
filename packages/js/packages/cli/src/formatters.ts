import type {
  Diagnostic,
  ValidationReport,
} from "@sdl-bridge/core";

export type OutputFormat = "text" | "json" | "github";

export const OUTPUT_FORMATS: readonly OutputFormat[] = ["text", "json", "github"];

const DEFAULT_HINTS: Partial<Record<Diagnostic["code"], string>> = {
  INVALID_OPERATION: "Fix the reported operation against the local SDL.",
  SYNTAX_ERROR: "Fix the GraphQL syntax in the source document.",
  DUPLICATE_OPERATION: "Rename one of the duplicate operations.",
  DUPLICATE_FRAGMENT: "Rename one of the duplicate fragments.",
  DYNAMIC_INTERPOLATION:
    "Annotate the interpolation with `# sdl-bridge-ignore` if it is intentional.",
  CLIENT_DIRECTIVE_FIELD:
    "Declare client-only fields in validation.clientSchema or ignore this warning.",
};

function compareDiagnostics(left: Diagnostic, right: Diagnostic): number {
  return (
    (left.source ?? "").localeCompare(right.source ?? "") ||
    (left.file ?? "").localeCompare(right.file ?? "") ||
    (left.line ?? 0) - (right.line ?? 0) ||
    (left.column ?? 0) - (right.column ?? 0) ||
    left.code.localeCompare(right.code) ||
    left.message.localeCompare(right.message)
  );
}

function formatLocation(diagnostic: Diagnostic): string {
  const parts: string[] = [];
  if (diagnostic.file !== undefined) {
    parts.push(diagnostic.file);
  } else {
    parts.push("<unknown>");
  }
  if (diagnostic.line !== undefined) {
    parts.push(String(diagnostic.line));
    if (diagnostic.column !== undefined) {
      parts.push(String(diagnostic.column));
    }
  }
  return parts.join(":");
}

export function formatText(report: ValidationReport): string {
  const lines: string[] = [];
  const grouped = new Map<string, Diagnostic[]>();
  for (const diagnostic of [...report.diagnostics].sort(compareDiagnostics)) {
    const group = diagnostic.source ?? "(global)";
    const list = grouped.get(group) ?? [];
    list.push(diagnostic);
    grouped.set(group, list);
  }

  for (const source of [...grouped.keys()].sort((a, b) => a.localeCompare(b))) {
    lines.push(`[${source}]`);
    for (const diagnostic of grouped.get(source)!) {
      lines.push(
        `  ${formatLocation(diagnostic)}  ${diagnostic.severity}  ${diagnostic.code}  ${diagnostic.message}`,
      );
      const hint = diagnostic.hint ?? DEFAULT_HINTS[diagnostic.code];
      if (hint !== undefined) {
        lines.push(`    hint: ${hint}`);
      }
    }
  }

  const errors = report.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error",
  ).length;
  const warnings = report.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "warning",
  ).length;
  const sourceCount = Object.keys(report.sources).length;

  if (lines.length > 0) {
    lines.push("");
  }
  if (errors === 0 && warnings === 0) {
    lines.push(
      `sdl-bridge: all checks passed (${sourceCount} source${sourceCount === 1 ? "" : "s"})`,
    );
  } else {
    lines.push(
      `sdl-bridge: ${errors} error${errors === 1 ? "" : "s"}, ` +
        `${warnings} warning${warnings === 1 ? "" : "s"} ` +
        `(exit code ${report.exitCode})`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatJson(report: ValidationReport): string {
  return `${JSON.stringify(
    {
      ok: report.ok,
      exitCode: report.exitCode,
      sources: report.sources,
      diagnostics: report.diagnostics,
    },
    null,
    2,
  )}\n`;
}

function escapeData(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export function formatGithub(report: ValidationReport): string {
  const lines: string[] = [];
  for (const diagnostic of [...report.diagnostics].sort(compareDiagnostics)) {
    const properties: string[] = [];
    if (diagnostic.file !== undefined) {
      properties.push(`file=${escapeProperty(diagnostic.file)}`);
      if (diagnostic.line !== undefined) {
        properties.push(`line=${diagnostic.line}`);
        if (diagnostic.column !== undefined) {
          properties.push(`col=${diagnostic.column}`);
        }
      }
    }
    const level = diagnostic.severity === "warning" ? "warning" : "error";
    const prefix =
      properties.length === 0
        ? `::${level}::`
        : `::${level} ${properties.join(",")}::`;
    lines.push(`${prefix}${escapeData(diagnostic.message)}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Render a validation/check report in the requested CLI format. */
export function formatReport(
  report: ValidationReport,
  format: OutputFormat = "text",
): string {
  switch (format) {
    case "json":
      return formatJson(report);
    case "github":
      return formatGithub(report);
    case "text":
    default:
      return formatText(report);
  }
}
