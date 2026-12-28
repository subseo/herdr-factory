/** An expected failure: its message is for the user, its code is the exit code. */
export class FactoryError extends Error {
  /**
   * @param {string} message
   * @param {1|2|3} [code] 1 error, 2 wrong usage, 3 needs attention
   * @param {object} [data] extra fields for --json output
   */
  constructor(message, code = 1, data = {}) {
    super(message);
    this.name = "FactoryError";
    this.code = code;
    this.data = data;
  }
}

/**
 * A write the sandbox denied (EROFS, EACCES, EPERM: Codex's workspace-write sandbox) as exit 3 that
 * asks for a rerun with escalated permissions; null for any other error.
 * @param {unknown} e @param {string} path what the text names when the error has no path
 * @returns {FactoryError|null}
 */
export function sandboxDenied(e, path) {
  const err = /** @type {NodeJS.ErrnoException} */ (e);
  if (!err || !["EROFS", "EACCES", "EPERM"].includes(String(err.code))) return null;
  return new FactoryError(`${err.path ?? path} cannot be written in this sandbox (${err.code}): rerun it with escalated permissions`, 3);
}
