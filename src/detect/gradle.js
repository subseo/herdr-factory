import { join } from "node:path";
import { exists } from "../files.js";

/** @type {import("./stack.js").Stack} */
export default {
  name: "gradle",
  manifests: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
  ownFiles: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradlew", "gradle.properties"],
  coversNested: async () => true,
  async found(dir, { cd }) {
    const g = (await exists(join(dir, "gradlew"))) ? "./gradlew" : "gradle";
    return { setup: null, gate: [`${cd}${g} check -x test`], test: `${cd}${g} test`, e2e: null };
  },
};
