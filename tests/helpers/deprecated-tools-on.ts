/**
 * Side-effect import for test files that load the server module statically
 * and call 8.x tool names. The server registers those only with
 * `MCP_DEPRECATED_TOOLS=on` and reads the switch once, when it loads, so this
 * module is imported before `src/index.ts`.
 */
process.env.MCP_DEPRECATED_TOOLS = "on";

export {};
