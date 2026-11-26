/**
 * Things that happen in Linear without your app asking: a teammate creates an issue or comments. Each is a real
 * GraphQL call to the fake as that teammate, so records change and your webhooks arrive as they would.
 */
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { internalCall, plural, quote } from "../kit.js";

let router: FakeApp | null = null;

const snapshot = (lk: Lk<any>) => (lk.state as any).emulate?.snapshot?.collections as Record<string, { items: any[] }> | undefined;
const teams = (lk: Lk<any>): string[] => (snapshot(lk)?.["linear.teams"]?.items ?? []).map((t) => t.key as string);
const teammates = (lk: Lk<any>): Array<{ name: string; email: string }> => (snapshot(lk)?.["linear.users"]?.items ?? []).filter((u) => !u.app && u.email !== "admin@linear.local");

const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook has been created with webhookCreate and no address is set in Webhooks.");

async function gql(lk: Lk<any>, as: string, query: string, variables: Record<string, unknown>) {
  const r = await internalCall(router!, lk, "POST", "/graphql", { as, json: { query, variables } });
  if (r.json?.errors?.length) throw new Error(r.json.errors[0].message);
  return { data: r.json.data, sent: r.sent };
}

export const linearTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "issue-created",
      label: "A teammate creates an issue",
      hint: (lk) => `Linear \u00b7 team ${teams(lk)[0] ?? "ENG"}`,
      async run(lk, params) {
        const who = params.by ? teammates(lk).find((u) => u.email === params.by || u.name === params.by) : teammates(lk)[0];
        const by = who?.email ?? "dev@linear.local";
        const team = params.team || teams(lk)[0] || "ENG";
        const title = params.title || "Fix local checkout test";
        const { data, sent } = await gql(lk, by, "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title } } }", { input: { teamId: team, title } });
        return { message: `${who?.name ?? by} created Linear issue ${data.issueCreate.issue.identifier} ${quote(title)}.${sentTo(sent)}` };
      },
    },
    {
      id: "comment-created",
      label: "A teammate comments on an issue",
      hint: (lk) => `Linear \u00b7 team ${teams(lk)[0] ?? "ENG"}`,
      async run(lk, params) {
        const who = teammates(lk)[0];
        const by = who?.email ?? "dev@linear.local";
        const issue = params.issue || `${teams(lk)[0] ?? "ENG"}-1`;
        const { sent } = await gql(lk, by, "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }", { input: { issueId: issue, body: params.body || "Any update on this?" } });
        return { message: `${who?.name ?? by} commented on Linear issue ${issue}.${sentTo(sent)}` };
      },
    },
  ] satisfies Trigger<any>[],
};
