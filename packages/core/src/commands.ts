import { z } from "zod";

export const COMMAND_NAMES = [
  "approve", "stop", "fix", "review", "review always", "review once", "review stop",
  "rerun approvals", "resolve", "feedback", "ping",
] as const;

export const commandSchema = z.strictObject({
  name: z.enum(COMMAND_NAMES),
  agent: z.enum(["reviewer", "steward", "approvals"]),
  arg: z.string(),
});
export type Command = z.infer<typeof commandSchema>;

export const COMMAND_LIST: { name: Command["name"]; help: string }[] = [
  { name: "review", help: "review the whole PR" },
  { name: "review always", help: "review each push to this PR" },
  { name: "review once", help: "review this PR once" },
  { name: "review stop", help: "stop the reviews of each push" },
  { name: "fix", help: "start the Steward on this PR; add an instruction to steer it" },
  { name: "stop", help: "stop Steward on this PR" },
  { name: "approve", help: "approve this PR for the Approvals check" },
  { name: "rerun approvals", help: "check the approval policy again" },
  { name: "resolve", help: "resolve the open approval findings" },
  { name: "feedback", help: "send feedback about the agents; add your text" },
  { name: "ping", help: "test the set-up; add an agent name" },
];

const FILLER = new Set(["do", "make", "please", "a", "the"]);

const SYNONYMS = new Map<string, [Command["name"], Command["agent"]]>([
  ["review", ["review", "reviewer"]],
  ["re-review", ["review", "reviewer"]],
  ["rereview", ["review", "reviewer"]],
  ["check", ["review", "reviewer"]],
  ["look", ["review", "reviewer"]],
  ["review always", ["review always", "reviewer"]],
  ["review once", ["review once", "reviewer"]],
  ["review stop", ["review stop", "reviewer"]],
  ["rerun approvals", ["rerun approvals", "approvals"]],
  ["steward", ["fix", "steward"]],
  ["watch", ["fix", "steward"]],
]);

/** null: the comment is not for us. "unknown": it is for us, but only a suggestion may follow. */
export function parseComment(body: string): Command | { name: "unknown"; text: string } | null {
  const match = /^@pr-agents(?:\s+(.*))?$/i.exec(body.split(/\r?\n/, 1)[0]!.trimEnd());
  if (!match) return null;
  const text = (match[1] ?? "").trim();
  const lower = text.toLowerCase();

  // Layer 1: exact words. No synonym and no model decides these.
  if (lower === "approve") return { name: "approve", agent: "approvals", arg: "" };
  if (lower === "stop") return { name: "stop", agent: "steward", arg: "" };
  const withArg = /^(fix|feedback)(?:\s+(.*))?$/i.exec(text);
  if (withArg) {
    const name = withArg[1]!.toLowerCase() as "fix" | "feedback";
    return { name, agent: name === "fix" ? "steward" : "reviewer", arg: withArg[2] ?? "" };
  }
  const resolve = /^resolve(?:\s+(.*))?$/i.exec(text);
  if (resolve) return { name: "resolve", agent: "approvals", arg: resolve[1] ?? "" };
  const ping = /^ping(?:\s+(reviewer|steward|approvals))?$/.exec(lower);
  if (ping) return { name: "ping", agent: (ping[1] as Command["agent"]) ?? "reviewer", arg: "" };

  // Layer 2: the synonym table.
  const hit = SYNONYMS.get(lower.split(/\s+/).filter((w) => !FILLER.has(w)).join(" "));
  return hit ? { name: hit[0], agent: hit[1], arg: "" } : { name: "unknown", text };
}
