export { readSymbolHierarchy, type SymbolHierarchyCache } from "./lifecycle/inherited-symbol.js";
export { checkSymbolExistsInUnobfuscatedRuntime } from "./lifecycle/runtime-check.js";
export { traceSymbolLifecycle } from "./lifecycle/trace.js";
export { diffClassSignatures } from "./lifecycle/diff.js";
export {
  resolveToObfuscatedMemberName,
  remapSignatureMembers
} from "./lifecycle/mapping-helpers.js";
