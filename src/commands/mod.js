// factory mod install: the herdr panel that shows a repo's factory, shared by every repo.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "../cli.js";
import { FactoryError } from "../errors.js";
import { exists } from "../files.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */

const MOD_DIR = fileURLToPath(new URL("../../mod", import.meta.url));

/** @param {Ctx} ctx @returns {Promise<{path: string, checked: boolean, backup: string|null}>} */
export async function installMod(ctx) {
  const dest = join(ctx.home, ".config/herdr-app/mods/factory");
  await mkdir(dest, { recursive: true });
  let backup = null;
  const main = join(dest, "main.js");
  if ((await exists(main)) && !(await exists(`${main}.bak`)) &&
      (await readFile(main, "utf8")) !== (await readFile(join(MOD_DIR, "main.js"), "utf8"))) {
    await copyFile(main, `${main}.bak`);
    backup = `${main}.bak`;
  }
  await copyFile(join(MOD_DIR, "main.js"), main);
  await copyFile(join(MOD_DIR, "mod.json"), join(dest, "mod.json"));
  // jsconfig.json and gpui-kit.d.ts are herdr-app's: check writes them when missing and never
  // replaces an existing one, so the repo ships neither.
  const r = await ctx.run("herdr-app", ["check", dest]);
  if (r.code !== 0) throw new FactoryError(`herdr-app check failed: ${(r.stderr || r.stdout).trim()}`, 3);
  return { path: dest, checked: true, backup };
}

register("mod install", {
  summary: "Install the herdr panel that shows the factory (shared by every repo)",
  usage: "factory mod install",
  async run(ctx) {
    const r = await installMod(ctx);
    return { data: r, text: `panel installed in ${r.path}${r.backup ? ` (old main.js kept as ${r.backup})` : ""}` };
  },
});
