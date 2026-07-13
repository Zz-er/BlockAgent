/** Invoke a diagnostic sink without allowing throws, rejection, or pending IO to block work. */
export function emitDiagnosticTrace(write: () => unknown | Promise<unknown>): void {
  void Promise.resolve().then(write).catch(() => undefined);
}
