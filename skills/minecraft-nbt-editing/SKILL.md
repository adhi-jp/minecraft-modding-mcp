---
name: minecraft-nbt-editing
description: Inspect, edit, and re-encode Minecraft Java Edition NBT payloads (level.dat, playerdata, chunk data extracted from region files, test fixtures) with this MCP server's nbt-decode, nbt-patch, and nbt-encode tools. Inspection is a read-only decode. Back up files before editing and verify the round trip before writing. World save edits require exclusive access from backup through write. Use a region-aware tool to extract NBT from .mca region files.
---

# Minecraft NBT Editing

Edit Java Edition NBT as a typed JSON document and turn it back into bytes
once, at the end. The tools take and return the NBT bytes as base64 and work
offline.

## Safeguards

1. **Inspection writes nothing.** Reading or inspecting NBT is a decode only:
   no backup, no encode, no file write.
2. **Secure exclusive access and back up before editing.** For a world save,
   close the world in Minecraft or stop the server. Wait for the game or server
   to release the save. Keep exclusive access from before the backup through
   the final write, including when a region tool repacks an `.mca` file. Copy
   the original binary before editing and leave it untouched until the round
   trip matches.
3. **Stop on `.mca` region files.** The tools read raw NBT payloads and know
   nothing about the Anvil region container. Fed an `.mca` file, they either
   fail partway or read a region's internal frame as an NBT body and
   round-trip a corrupted payload. `nbt-decode` accepts only uncompressed or
   gzip bytes, so a region-aware tool must hand over the target chunk's NBT
   payload without the region framing, uncompressed or gzipped. Repacking the
   edited payload into the region, with the region's own compression and
   framing, is that tool's job. For an edit, back up the `.mca` before extracting
   the payload under exclusive access (Safeguard 2). With no region tool
   available, stop and say the input is unsupported.
4. **Stay in typed JSON.** Never edit the binary by hand. Keep the whole
   document `{ "rootName", "root" }` that `nbt-decode` returns: `nbt-encode`
   and `nbt-patch` reject a bare `{ "type", "value" }` node. The root is the
   payload's own root tag; Minecraft files usually have a compound root, which
   the patch paths below assume.
5. **Preserve `DataVersion`** during ordinary edits. A deliberate upgrade must
   migrate the data to the target format. Raising `DataVersion` alone can skip
   conversions the save still needs.
6. **Match the original compression** when re-encoding.
7. **Verify every edit by round trip** before the output replaces anything
   (Edit step 5).

## Inspect (Read-Only)

1. Identify the source: level.dat, playerdata, an extracted chunk payload, a
   datapack fixture, or a datagen artifact. Compression and expected fields
   differ per source; level.dat and playerdata are gzip.
2. Decode with `nbt-decode`: pass the file's bytes as base64 in `nbtBase64`
   (for example the output of `base64 -w0 <file>`). The default
   `compression: "auto"` gunzips bytes that start with the gzip header; pass
   `"gzip"` or `"none"` to fail fast when the format is known.
3. Report from `result.typedJson`, with `result.compressionDetected` and
   `result.inputBytes`. Stop here unless the task authorizes an edit.

## Edit

1. For a world save, secure exclusive access. Back up the target file, including
   the `.mca` when editing a chunk (Safeguards 2 and 3).
2. Decode as in Inspect; keep `result.typedJson` and note
   `result.compressionDetected`.
3. Change the document:
   - Small or structural changes: `nbt-patch` with RFC 6902 operations
     (`add`, `remove`, `replace`, `test`; no `move` or `copy`), applied in
     order. Put a `test` before each destructive operation so the patch fails
     if the document is not what you expect.
   - Broad changes: edit the typed JSON directly, following the node rules
     below.
   - For registry-shaped values (item, block, or biome feature IDs), check the
     same version's IDs with `registry-read`, passing `registry` and
     `withData: true` (without it the reply has only names and counts), before
     writing a non-trivial value; IDs get renamed between versions.
4. Encode once with `nbt-encode`, passing `compression` equal to
   `compressionDetected` (the default is `"none"`). The reply has `nbtBase64`,
   `outputBytes`, and `compressionApplied`.
5. Decode the new `nbtBase64` with `nbt-decode` and compare the entire returned
   `typedJson` with the document you encoded, including `rootName` and every
   tag's type and value. Require an exact match with no numeric tolerance.
   Stop before writing if anything differs.
6. Only after the round trip matches, write the verified bytes:
   - A standalone file (level.dat, playerdata, a fixture): decode the base64
     into a working copy (for example `base64 -d`) and replace the target file
     from it.
   - An extracted chunk payload: hand the verified bytes to the region tool to
     repack (Safeguard 3). Never write them over the `.mca` file itself.

## Typed JSON

Every node is `{ "type", "value" }`. The schema does not show these rules:

- `long` values and `longArray` elements are decimal strings, never JSON
  numbers.
- `float` and `double` non-finite values are the strings `"NaN"`,
  `"Infinity"`, and `"-Infinity"`.
- When preparing a patch or direct edit to a finite `float`, round the value
  to IEEE 754 binary32 first. For example, `Math.fround(0.1)` gives
  `0.10000000149011612`. Confirm the rounded value is the one you intend and
  use it in the edit. Reject an unintended overflow to infinity or underflow
  from a nonzero value to zero.
- `byte`, `short`, and `int` are integers within their width (`byte` is
  signed, -128 to 127); `byteArray` and `intArray` are number arrays.
- A `list` node also carries `elementType`, and every element's `type` must
  equal it; `"end"` is allowed only for an empty list.
- A `compound` value maps tag names to nodes.

```json
{
  "rootName": "",
  "root": {
    "type": "compound",
    "value": {
      "DataVersion": { "type": "int", "value": 3953 },
      "CustomLong": { "type": "long", "value": "9007199254740993" },
      "CustomList": {
        "type": "list",
        "elementType": "string",
        "value": [{ "type": "string", "value": "hello" }]
      }
    }
  }
}
```

Patch paths are JSON Pointers into the document:

- A tag node of a compound root: `/root/value/<tag>`; its payload:
  `/root/value/<tag>/value`. A typed node goes at a node's path and a bare
  payload at a `value` path, so replacing a long payload takes a decimal
  string.
- `""` addresses the whole document (`replace` with `path: ""` swaps it);
  `/rootName` and `/root` are valid too.
- Escape `/` in a tag name as `~1` and `~` as `~0`; `-` appends to a list's
  `value` array.

The reply of `nbt-patch` carries `typedJson`, `appliedOps`, `testOps`, and
`changed` (`false` when only `test` operations ran).

## Errors

- `ERR_NBT_INVALID_TYPED_JSON`: `error.fieldErrors[0].path` is the JSON
  Pointer of the offending node (`typedJson` for the whole document), and
  `error.hints` state the expected and received types. Fix that node once. If
  the document cannot be repaired from evidence, decode the source payload
  again; the `nbt-decode` call in `meta.nextActions` is a `template: true`
  entry whose `"<base64-encoded-nbt-payload>"` must be replaced with the real
  payload.
- `ERR_JSON_PATCH_CONFLICT`: a `test` failed, a path does not exist, or an
  operation would leave invalid typed NBT. The whole patch is rejected and no
  document is returned. Check `error.fieldErrors[0].path` for the JSON Pointer
  (`typedJson` for the document root) and its message for the zero-based
  operation index. Follow `error.hints` to fix the patch. Read the document
  again only if a `test` failed or a path does not exist.
- `ERR_JSON_PATCH_INVALID`: a malformed operation, such as a path without a
  leading `/` or a missing `value`. A path such as `patch.1` refers to the
  second operation.
- `ERR_NBT_PARSE_FAILED`: the bytes are not well-formed NBT, or
  `compression: "gzip"` was forced on bytes that are not gzip. Byte offsets
  in `error.fieldErrors` refer to the uncompressed stream. Retry once with
  `compression: "auto"` and keep the detected format for the re-encode. If it
  still fails, check that the input is a raw NBT payload, uncompressed or
  gzip, and not a region file or a payload in another compression.
- `ERR_INVALID_INPUT` on `nbtBase64`: the base64 is invalid.
- `ERR_LIMIT_EXCEEDED`: the payload exceeds the server's NBT limits
  (`MCP_MAX_NBT_INPUT_BYTES` for decoded input, default 4 MiB;
  `MCP_MAX_NBT_INFLATED_BYTES` after gunzip, default 16 MiB;
  `MCP_MAX_NBT_RESPONSE_BYTES` for a reply, default 8 MiB). Work on a smaller
  payload or ask the user to raise the limit in the server's environment.

## Fixtures

Check test fixtures in as typed JSON and encode them at build or test time
instead of committing binary NBT blobs.

## Common Misses

- Editing the raw NBT binary by hand instead of round-tripping through typed
  JSON
- Re-encoding without matching the source compression
- Dropping the `rootName` or `root` field of the document
- Running the tools directly on `.mca` region files
- Editing a world save while the game or server still has it open, or before
  taking a backup
- Changing `DataVersion` during an unrelated edit
- Hardcoding registry IDs that were renamed in the target version
- Writing a `long` as a JSON number
