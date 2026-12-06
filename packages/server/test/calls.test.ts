import { expect, test } from "vitest";
import { BUILTIN_APPS } from "../src/registry.js";
import { listCalls } from "./list-calls.js";

// The website's service pages print this list, so a fake that drops out of it, or a control route that leaks into it,
// should fail here first. (A hidden route that no longer exists makes listCalls throw.)
test("every fake lists the calls it answers", () => {
  const all = listCalls();
  expect(Object.keys(all)).toEqual(BUILTIN_APPS.map((a) => a.id));
  for (const [id, { calls }] of Object.entries(all)) {
    expect(calls.length, id).toBeGreaterThan(2);
    for (const c of calls) expect(`${id} ${c.method} ${c.path}`).not.toMatch(/ \/(__lookalyke|_emulate|_ai|_slack|_inspector)\b|\{/);
  }
  expect(all.stripe!.calls).toContainEqual({ method: "POST", path: "/v1/customers" });
  expect(all.github!.calls).toContainEqual({ method: "GET", path: "/repos/:owner/:repo/issues" });
  expect(all.openai!.calls).toContainEqual({ method: "POST", path: "/v1/chat/completions" });
  expect(all.okta!.notCovered).toMatch(/System Log/);
});
