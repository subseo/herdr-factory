import { join } from "node:path";
import { readMaybe } from "./stack.js";

/** @type {import("./stack.js").Stack} */
export default {
  name: "rust",
  manifests: ["Cargo.toml"],
  ownFiles: ["Cargo.toml", "Cargo.lock"],
  coversNested: async (dir) => /^\[workspace\]/m.test(await readMaybe(join(dir, "Cargo.toml"))),
  async found(dir, { rel, cd }) {
    const workspace = /^\[workspace\]/m.test(await readMaybe(join(dir, "Cargo.toml")));
    const target = rel ? `${rel}/target/debug` : "target/debug";
    return {
      setup: null,
      gate: [`${cd}cargo fmt --check`, `${cd}cargo clippy --workspace --all-targets -- -D warnings`],
      test: `${cd}cargo test${workspace ? " --workspace" : ""}`,
      e2e: null,
      seed: [{ dir: target, lock: `${target}/.cargo-lock` }],
    };
  },
};
