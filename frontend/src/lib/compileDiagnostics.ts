/**
 * Structured compiler diagnostics (Rust builds).
 *
 * The backend returns `diagnostics` parsed from rustc's JSON primary spans, so
 * the editor never regex-parses compiler text. This module holds the latest
 * list (cleared by every compile that has none), maps it to Monaco marker
 * data for one workspace file, and lets the editor subscribe to changes.
 */

export interface CompileDiagnostic {
  /** Project-relative path, e.g. `src/bin/main.rs`. Null when the message has
   *  no span inside the project (a linker error, a registry crate). */
  file: string | null;
  line: number | null;
  col: number | null;
  end_line?: number | null;
  end_col?: number | null;
  /** rustc level: error | warning | note | help | failure-note */
  level: string;
  code?: string | null;
  message: string;
}

export interface DiagnosticMarker {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
  message: string;
  severity: number;
  code?: string;
  source: string;
}

/** monaco.MarkerSeverity values (kept numeric so this file needs no monaco import). */
export const MARKER_SEVERITY = { Hint: 1, Info: 2, Warning: 4, Error: 8 } as const;

export const DIAGNOSTIC_MARKER_OWNER = 'velxio-compile';

function severityFor(level: string): number {
  switch (level) {
    case 'error':
    case 'failure-note':
      return MARKER_SEVERITY.Error;
    case 'warning':
      return MARKER_SEVERITY.Warning;
    case 'help':
      return MARKER_SEVERITY.Hint;
    default:
      return MARKER_SEVERITY.Info;
  }
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** True when a diagnostic's path refers to the workspace file `fileName`. */
export function diagnosticMatchesFile(diagFile: string, fileName: string): boolean {
  const a = normPath(diagFile);
  const b = normPath(fileName);
  return a === b;
}

/** Marker data for the diagnostics that belong to `fileName`. */
export function diagnosticsToMarkers(
  diagnostics: readonly CompileDiagnostic[],
  fileName: string,
): DiagnosticMarker[] {
  const out: DiagnosticMarker[] = [];
  for (const d of diagnostics) {
    if (!d.file || !diagnosticMatchesFile(d.file, fileName)) continue;
    const line = Math.max(1, d.line || 1);
    const col = Math.max(1, d.col || 1);
    const endLine = Math.max(line, d.end_line || line);
    let endCol = d.end_col || col + 1;
    if (endLine === line && endCol <= col) endCol = col + 1;
    out.push({
      startLineNumber: line,
      startColumn: col,
      endLineNumber: endLine,
      endColumn: endCol,
      message: d.message,
      severity: severityFor(d.level),
      ...(d.code ? { code: d.code } : {}),
      source: 'rustc',
    });
  }
  return out;
}

const byGroup = new Map<string, readonly CompileDiagnostic[]>();
let version = 0;
const listeners = new Set<() => void>();

/**
 * Replace the diagnostics of one board's file group (an empty list clears
 * them). Keyed by group so two Rust boards that both have a `src/bin/main.rs`
 * do not show each other's markers.
 */
export function publishCompileDiagnostics(
  groupId: string,
  diagnostics: readonly CompileDiagnostic[] | null | undefined,
): void {
  const next = diagnostics ?? [];
  if (next.length === 0 && !byGroup.has(groupId)) return;
  if (next.length === 0) byGroup.delete(groupId);
  else byGroup.set(groupId, next);
  version += 1;
  listeners.forEach((l) => l());
}

export function getCompileDiagnostics(groupId: string): readonly CompileDiagnostic[] {
  return byGroup.get(groupId) ?? [];
}

export function getCompileDiagnosticsVersion(): number {
  return version;
}

export function subscribeCompileDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
