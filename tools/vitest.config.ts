// Run from server/ (which has the dependencies): `npm run test:tools`.
// tools/ has no node_modules of its own, so the MCP SDK is resolved to server/'s copy; the
// mapping is the SDK's own `exports` rule ("./*" -> "./dist/esm/*").
const sdk = new URL("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/", import.meta.url).pathname;

export default {
  resolve: {
    alias: [{ find: /^@modelcontextprotocol\/sdk\/(.*)$/, replacement: `${sdk}$1` }],
  },
  test: {
    include: ["tools/test/**/*.test.ts"],
    environment: "node",
    // Many of these tests start real scripts, git and node: about 1 s alone, more than vitest's 5 s
    // default on a loaded machine (the pre-push hook runs the suites side by side). A test that needs
    // longer, or tests a limit of its own, sets its own.
    testTimeout: 30_000,
  },
};
