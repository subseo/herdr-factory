/** @type {import("./stack.js").Stack} */
export default {
  name: "go",
  manifests: ["go.mod"],
  ownFiles: ["go.mod", "go.sum"],
  coversNested: async () => true,
  found: async (_dir, { cd }) => ({
    setup: null,
    gate: [`${cd}go vet ./...`, `${cd}test -z "$(gofmt -l .)"`],
    test: `${cd}go test ./...`,
    e2e: null,
  }),
};
