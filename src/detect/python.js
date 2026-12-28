import { join } from "node:path";
import { readMaybe } from "./stack.js";
import { exists } from "../files.js";

/** @type {import("./stack.js").Stack} */
export default {
  name: "python",
  manifests: ["pyproject.toml"],
  ownFiles: ["pyproject.toml", "uv.lock"],
  coversNested: async () => true,
  async found(dir, { cd }) {
    const uv = await exists(join(dir, "uv.lock"));
    const ruff = /ruff/.test(await readMaybe(join(dir, "pyproject.toml")));
    const run = uv ? "uv run " : "";
    return {
      setup: uv ? `${cd}uv sync` : null,
      gate: ruff ? [`${cd}${run}ruff check`, `${cd}${run}ruff format --check`] : [],
      test: uv ? `${cd}uv run pytest` : `${cd}python -m pytest`,
      e2e: null,
    };
  },
};
