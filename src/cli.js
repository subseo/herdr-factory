// The command register and the one entry point: parse argv, find the command, print its result.
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { takeBoardNotes } from "./board.js";
import { FactoryError } from "./errors.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {{code?: number, data: object, text: string}} CommandResult */
/**
 * @typedef {object} Command
 * @property {string} summary
 * @property {string} usage
 * @property {import("node:util").ParseArgsOptionsConfig} [options]
 * @property {(ctx: Ctx, args: {positionals: string[], values: Record<string, any>, json: boolean}) => Promise<CommandResult>} run
 *   values: parseArgs output, typed per command's options (any: each command casts what it reads)
 *   `json`: `--json` was given (main() strips it from the arguments).
 */

/** @type {Map<string, Command>} */
export const registry = new Map();

/** @param {string} name @param {Command} command */
export function register(name, command) { registry.set(name, command); }

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

register("version", {
  summary: "Print the version of this CLI",
  usage: "factory version",
  run: async () => ({ data: { version: VERSION }, text: VERSION }),
});

function help() {
  const width = Math.max(...[...registry.keys()].map((k) => k.length));
  // Commands the tests register are called "test-…" and "test …"; `test` itself is a real one.
  const lines = [...registry].filter(([name]) => !/^test[- ]/.test(name))
    .map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return `factory ${VERSION} – a multi-agent software factory on herdr\n\nUsage: factory <command> [--json]\n\n${lines.join("\n")}`;
}

/** @param {string[]} argv @param {Ctx} ctx @returns {Promise<number>} */
export async function main(argv, ctx) {
  // Flags count only before `--`: after it the words belong to a command (`factory live j -- node x --json`).
  const dd = argv.indexOf("--");
  const own = dd < 0 ? argv : argv.slice(0, dd);
  const json = own.includes("--json");
  const args = [...own.filter((a) => a !== "--json"), ...(dd < 0 ? [] : argv.slice(dd))];
  const flags = own.filter((a) => a !== "--json");
  const name = registry.has(`${args[0]} ${args[1]}`) ? `${args[0]} ${args[1]}` : args[0];
  const command = name ? registry.get(name) : undefined;
  if (!command || flags.includes("--help") || flags.includes("-h")) {
    // `factory design --help` or a bare `factory task`: the name is only the first word of two-word
    // commands. `factory status --help` also lists `status set`.
    const group = name ? [...registry].filter(([k]) => k.startsWith(`${name} `)) : [];
    const list = group.map(([, c]) => `  ${c.usage}\n      ${c.summary}`).join("\n");
    if (command) { ctx.out(`Usage: ${command.usage}\n\n${command.summary}${group.length ? `\n\nAlso:\n${list}` : ""}`); return 0; }
    if (group.length) {
      const text = `Commands of factory ${name}:\n\n${list}`;
      if (flags.includes("--help") || flags.includes("-h")) { ctx.out(text); return 0; }
      // `factory job foo`: say that `job foo` does not exist before the list.
      ctx.err(args[1] && !args[1].startsWith("-") ? `unknown command: ${name} ${args[1]}\n\n${text}` : text);
      return 2;
    }
    if (!name || name === "--help" || name === "-h") { ctx.out(help()); return 0; }
    ctx.err(`unknown command: ${name}\n\n${help()}`);
    return 2;
  }
  const rest = args.slice(name.split(" ").length);
  const sayRepairs = () => { for (const note of takeBoardNotes()) ctx.err(`warning: ${note}`); };
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: rest, options: command.options ?? {}, allowPositionals: true, strict: true });
    } catch (e) {
      throw new FactoryError(`${/** @type {Error} */ (e).message}\nUsage: ${command.usage}`, 2);
    }
    const result = await command.run(ctx, { positionals: parsed.positionals, values: parsed.values, json });
    sayRepairs();
    ctx.out(json ? JSON.stringify(result.data) : result.text);
    return result.code ?? 0;
  } catch (e) {
    sayRepairs();
    if (!(e instanceof FactoryError)) throw e;
    if (json) ctx.out(JSON.stringify({ error: e.message, ...e.data }));
    else ctx.err(e.message);
    return e.code;
  }
}
