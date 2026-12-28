// factory seed: the build caches of one worktree for another one (src/seed.js).
import { register } from "../cli.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { repoRoot } from "../repo.js";
import { seed } from "../seed.js";

register("seed", {
  summary: "Give a new worktree a warm build start (copy-on-write copy of build caches)",
  usage: "factory seed <from-worktree> <to-worktree>",
  async run(ctx, { positionals: [from, to] }) {
    if (!from || !to || from === to) throw new FactoryError("usage: factory seed <from-worktree> <to-worktree>", 2);
    const config = await loadConfig(await repoRoot(ctx));
    const r = await seed(ctx, from, to, config.seed);
    const text = [...r.seeded.map((d) => `seeded ${d}`), ...r.skipped.map((s) => `${s.dir}: ${s.why}, cold build`)];
    return { data: r, text: text.join("\n") || "nothing to seed" };
  },
});
