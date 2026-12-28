/** A validator for assert.throws/rejects: message matches and the exit code is as given. */
/** @param {RegExp} pattern @param {number} [code] */
export const factoryError = (pattern, code) => (/** @type {any} */ e) =>
  pattern.test(e.message) && (code === undefined || e.code === code);
