/** Repairs for quirks that more than one vendor's API description has. Each config says why it applies one. */

/**
 * Reads every `oneOf` as `anyOf`. Some descriptions write their alternatives as `oneOf` even where they overlap (an
 * empty list fits two list shapes; an error fits two error shapes that differ only in a description). JSON Schema's
 * `oneOf` fails an answer that fits more than one; the vendors' own SDKs take the first that fits. With `anyOf` the
 * answer must still fit at least one.
 */
export function oneOfAsAnyOf(node: any): any {
  if (Array.isArray(node)) return node.map(oneOfAsAnyOf);
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) out[k === "oneOf" && Array.isArray(v) && !("anyOf" in node) ? "anyOf" : k] = oneOfAsAnyOf(v);
  return out;
}
