// The little TOML the factory writes for Codex (its role files, `-c` values, a trust table), by hand:
// the CLI has no runtime dependencies.

/** Named escapes of a TOML basic string; every other control character becomes \uXXXX. @type {Record<string, string>} */
const NAMED = { "\\": "\\\\", '"': '\\"', "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };

/**
 * `value` as a TOML basic string ("…"). The escapes used are also JSON's, so JSON.parse reads it back.
 * @param {string} value @returns {string}
 */
export function tomlString(value) {
  const body = value.replace(/[\\"\u0000-\u001f\u007f]/g,
    (c) => NAMED[c] ?? `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
  return `"${body}"`;
}
