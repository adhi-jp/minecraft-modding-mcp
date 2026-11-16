import { ResourceNotFoundError } from "@modelcontextprotocol/server";
import type { CallToolResult, ReadResourceResult, ServerContext } from "@modelcontextprotocol/server";
import { PROBLEM_DETAILS_READ_CACHE_FIELDS } from "./cache-policy.js";
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "./era-classifier.js";
import { buildSuggestedCall } from "./build-suggested-call.js";
import { ERROR_CODES, type ErrorCode } from "./errors.js";
import {
  type ExampleCall,
  type SuggestedCall,
  problemClassification,
  extractAllowlistedContext,
  extractDidYouMean,
  extractFieldErrorsFromDetails,
  extractNestedJarsField,
  toHints
} from "./error-mapping.js";
import { extractValidatedSuggestionAndExamples } from "./tool-guidance.js";
import { containsPlaceholder, finalizeNextActions } from "./tools/next-actions.js";
import { translateServiceSuggestedCall, translateToolNamesInText } from "./tools/translation.js";
import type { CatalogNextAction } from "./tools/types.js";

type ObjectResultOptions = {
  isError?: boolean;
};

export function objectResult<T extends Record<string, unknown>>(
  data: T,
  options: ObjectResultOptions = {}
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    ...(options.isError ? { isError: true } : {})
  };
}

export function textResource(uri: string, value: string): ReadResourceResult {
  return { contents: [{ uri, text: value }] };
}

export function objectResource(uri: string, data: Record<string, unknown>): ReadResourceResult {
  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify({
          result: data,
          meta: { uri }
        })
      }
    ]
  };
}

function isResourceNotFoundErrorCode(code: ErrorCode): boolean {
  return (
    code === ERROR_CODES.FILE_NOT_FOUND ||
    code === ERROR_CODES.SOURCE_NOT_FOUND ||
    code === ERROR_CODES.CLASS_NOT_FOUND ||
    code === ERROR_CODES.VERSION_NOT_FOUND ||
    code === ERROR_CODES.JAR_NOT_FOUND
  );
}

function statusForResourceErrorCode(code: ErrorCode): number {
  if (code === ERROR_CODES.INVALID_INPUT) {
    return 400;
  }
  if (isResourceNotFoundErrorCode(code)) {
    return 404;
  }
  if (
    code === ERROR_CODES.MAPPING_UNAVAILABLE ||
    code === ERROR_CODES.MAPPING_NOT_APPLIED ||
    code === ERROR_CODES.NAMESPACE_MISMATCH
  ) {
    return 422;
  }
  return 500;
}

/** Shallow plain-object check, mirroring era-classifier's canonical helper. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the request being handled carries the FULL shallow modern
 * (2026-07-28) era signal in its lifted `_meta` envelope: a string
 * protocol-version AND a plain-object clientCapabilities — the same shallow
 * modern-signal check era-classifier's `classifyEraSignal` applies at
 * supervisor admission (kept in lockstep; that module is the canonical
 * definition). The version key ALONE is not enough: a claim-shaped-INVALID
 * request (version present, capabilities missing/invalid) is
 * legacy-permissively forwarded on a legacy-locked connection, the SDK's
 * era-blind lift still surfaces the key at `ctx.mcpReq.envelope`, and the
 * reply is encoded by the LEGACY codec — which serializes handler-returned
 * fields verbatim. Shallow-VALID envelopes, by contrast, are answered by the
 * 2026 codec (the SDK rejects envelope-less modern requests -32602
 * pre-handler, and era-conflict admission keeps modern claims off legacy
 * connections). Reads only public context surface (`ctx.mcpReq.envelope`).
 */
function isModernEraRequest(ctx: Pick<ServerContext, "mcpReq"> | undefined): boolean {
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  return (
    typeof envelope?.[PROTOCOL_VERSION_META_KEY] === "string" &&
    isPlainObject(envelope[CLIENT_CAPABILITIES_META_KEY])
  );
}

type ResourceSuggestions = {
  suggestedCall?: SuggestedCall;
  exampleCalls?: Array<Omit<ExampleCall, "reason"> & { reason?: string }>;
};

/**
 * The executable catalog form of a follow-up call a service suggested under
 * an 8.x tool name, through the translation and validation a catalog tool
 * reply applies; `undefined` when it has none or is only a template.
 */
export function catalogSuggestedCall(call: SuggestedCall): SuggestedCall | undefined {
  const translated = translateServiceSuggestedCall(call);
  const [kept] = translated !== undefined ? finalizeNextActions([translated]) : [];
  if (kept === undefined || kept.template === true) return undefined;
  return buildSuggestedCall({ tool: kept.tool, params: kept.params }).suggestedCall;
}

/**
 * The suggestions of a resource error in catalog form, for a server that does
 * not serve the 8.x aliases: each goes through the translation and validation
 * a catalog tool reply applies to the same service suggestions, and one with
 * no catalog form is left out. A translated suggestion that is a template
 * (a `<...>` value to fill in) is not a call to run as given, so it joins the
 * example calls.
 */
function catalogSuggestions(suggestedCall?: SuggestedCall, exampleCalls?: ExampleCall[]): ResourceSuggestions {
  const primary = suggestedCall !== undefined ? translateServiceSuggestedCall(suggestedCall) : undefined;
  const examples = (exampleCalls ?? []).flatMap((example): CatalogNextAction[] => {
    const translated = translateServiceSuggestedCall(example);
    if (translated === undefined) return [];
    return [containsPlaceholder(translated.params) ? { ...translated, template: true } : translated];
  });
  const [kept] = primary !== undefined ? finalizeNextActions([primary]) : [];
  const keptExamples = finalizeNextActions(examples);
  if (kept?.template === true) keptExamples.unshift(kept);
  const asExample = ({ tool, params, reason }: CatalogNextAction) => ({ tool, params, ...(reason !== undefined ? { reason } : {}) });
  return {
    ...(kept !== undefined && kept.template !== true ? buildSuggestedCall({ tool: kept.tool, params: kept.params }) : {}),
    ...(keptExamples.length > 0 ? { exampleCalls: keptExamples.map(asExample) } : {})
  };
}

export type ErrorResourceOptions = {
  /**
   * The server does not serve the 8.x aliases, so 8.x tool names the shared
   * services write into the error become catalog names.
   */
  catalogToolsOnly?: boolean;
};

export function errorResource(
  uri: string,
  error: string | { message: string; code?: ErrorCode; details?: unknown },
  ctx?: Pick<ServerContext, "mcpReq">,
  options: ErrorResourceOptions = {}
): ReadResourceResult {
  const isStr = typeof error === "string";
  const catalogText = (text: string): string => (options.catalogToolsOnly ? translateToolNamesInText(text) : text);
  const detail = catalogText(isStr ? error : error.message);
  const code = isStr ? ERROR_CODES.INVALID_INPUT : error.code ?? ERROR_CODES.INTERNAL;
  if (!isStr && isModernEraRequest(ctx) && isResourceNotFoundErrorCode(code)) {
    throw new ResourceNotFoundError(uri, detail);
  }
  // Resource reads carry the same AppError as the equivalent tool call, so they
  // get the same recovery metadata. Classifiers are always present; the rest is
  // extracted from the AppError details (reusing the tool-error helpers as-is so
  // the suggestedCall is validated through the single buildSuggestedCall gate).
  const details = isStr ? undefined : error.details;
  const hints = toHints(details)?.map(catalogText);
  const validatedSuggestions = extractValidatedSuggestionAndExamples(details);
  const { suggestedCall, exampleCalls }: ResourceSuggestions = options.catalogToolsOnly
    ? catalogSuggestions(validatedSuggestions.suggestedCall, validatedSuggestions.exampleCalls)
    : validatedSuggestions;
  const fieldErrors = extractFieldErrorsFromDetails(details)?.map((fieldError) => ({
    ...fieldError,
    message: catalogText(fieldError.message)
  }));
  const context = extractAllowlistedContext(details);
  const didYouMean = extractDidYouMean(details);
  // The field-returning form, so a SHORTENED inventory says so here too. The
  // inventory-only view would publish a trimmed list indistinguishable from a
  // complete one, and a caller reading it would conclude the class is bundled
  // in none of the inner jars.
  const nestedJarsField = extractNestedJarsField(details);
  return {
    // ProblemDetails-read cache override (adopted policy): STRUCTURAL
    // identification — this constructor IS the error-resource path, so the
    // override never re-infers from serialized text. Emitted as
    // handler-returned result fields (SDK precedence rank 1, beating the
    // resource's configured class-row hint) and gated to modern-era requests
    // because the 2025 codec serializes handler-returned fields verbatim —
    // legacy replies must stay byte-identical to the frozen golden surfaces.
    ...(isModernEraRequest(ctx) ? PROBLEM_DETAILS_READ_CACHE_FIELDS : {}),
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify({
          error: {
            // Keep the generic resource type/title (asserted by tests and
            // intentionally distinct from the per-code tool ProblemDetails) so
            // the two access paths stay distinguishable.
            type: "https://minecraft-modding-mcp.dev/problems/resource",
            title: "Resource read failed",
            detail,
            status: statusForResourceErrorCode(code),
            code,
            instance: uri,
            // Shared with the tool path via the one classification builder, so
            // a throw site that classified itself (e.g. a tool-resolved
            // artifact with no binary jar) is not silently re-labelled
            // caller-fixable just because the caller used a resource URI.
            ...problemClassification(code, details),
            ...(fieldErrors ? { fieldErrors } : {}),
            ...(hints ? { hints } : {}),
            ...(suggestedCall ? { suggestedCall } : {}),
            ...(exampleCalls ? { exampleCalls } : {}),
            ...(didYouMean ? { didYouMean } : {}),
            ...nestedJarsField,
            ...(context ? { context } : {})
          },
          meta: { uri }
        })
      }
    ]
  };
}
