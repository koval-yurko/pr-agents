import { z } from "zod";
import type { Level } from "../../core/src/config.ts";
import { type Category, categorySchema, newFindingSchema, type ReviewInput, type Severity, severitySchema } from "../../core/src/findings.ts";
import type { Runner } from "../../core/src/opencode.ts";
import { askJson, isLimit } from "./ask.ts";
import { data, ruleScope, type Shared, sharedPrompt } from "./prompt.ts";
import { alwaysChecks, learnedId } from "./rules.ts";

export interface Candidate {
  path: string; line: number; severity: Severity; category: Category;
  title: string; explanation: string; evidence: string; fix: string | null;
}
/** 0 is the most severe. */
export const severityRank = (c: { severity: Severity }): number => severitySchema.options.indexOf(c.severity);

export interface Lens { name: string; category: Category; focus: string; learned?: string[] }

const MAX_CANDIDATES = 10;
const MAX_ALWAYS_LENSES = 5;

const LENSES: Lens[] = [
  {
    name: "logic", category: "logic",
    focus: `Logic and edge cases: the code gives a wrong result or crashes.
- Take 1 normal input and the edge inputs (empty, 1 item, zero, negative, missing, very large), and follow each through the changed code line by line.
- Check conditions and their negation, the first and the last step of loops and ranges, the order of arguments, units, types and default values.
- Check the error paths: is an error lost, or does the code continue with a wrong value?
- Look at the removed lines: which case did the old code handle that the new code does not handle?
- Compare the code with its name, its documentation, its tests and the PR text: does it do what they say?`,
  },
  {
    name: "security", category: "security",
    focus: `Security: a person can do, read or change something that they must not.
- Follow each value that a user or another system controls, from the place where it enters to the place where it is used: queries, commands, file paths, URLs, HTML, templates, parsers.
- Check that each new or changed entry point still checks the login, the permission and the owner of the data.
- Check secrets and personal data in code, logs, errors and answers. Check how tokens, passwords and random values are made and compared.
- In the explanation, say who the attacker is, what they send and what they get. Without these 3 facts it is not a candidate. A value that only the team controls is not an attack.`,
  },
  {
    name: "concurrency", category: "concurrency",
    focus: `Concurrency and state: the code is correct alone, but wrong when 2 things happen at the same time, in another order, or again.
- Check async code: a missing wait, an error that nobody handles, work that continues after the function returned.
- Check each place that reads a value, decides, and then writes: what if another request or worker changes the value between these steps?
- Check state that requests, users or tests share: global variables, caches that keep an old value, objects that a caller changes later.
- Check locks, transactions and cleanup on each exit, also after an error. Check retries: what if the first try did the work?
- In the explanation, give the order of steps that goes wrong. First check that the code can really run at the same time: a step without a wait in a single-threaded runtime cannot be interrupted.`,
  },
  {
    name: "api", category: "api",
    focus: `API and contract changes: the PR changes one side of a contract, and the other side still expects the old one.
- List each contract that the diff changes: parameters, return values, errors, exported names, types, endpoints, events, config keys, environment variables, default values, database fields and file formats.
- For each one, search the whole repo for its users, also in files that the PR does not change, and read them. Is each user still correct?
- Check data that was saved in the old format, and clients that still use the old version of a public API.
- Check that new calls to existing functions and libraries follow their contract.
- Put the line of the changed contract in "line", and name the user that breaks in the evidence. When the PR updated all users, there is no bug.`,
  },
];

const RULES_LENS: Lens = {
  name: "rules", category: "rules",
  focus: `The rules of the repo in the blocks from CLAUDE.md and AGENTS.md.
- Go through these rules 1 by 1. For each rule that is about the code of the product, check the added and changed lines in its folder.
- Report a candidate only when the rule is explicit and a changed line clearly breaks it. Quote the rule and name its file in the evidence.
- Look at the code around the change first: the rule can have an exception, or another place can already do what the rule asks.
- These are not candidates: general advice, text that only describes the project, rules about how a person or an AI tool must work (commits, branches, commands), and old code that breaks a rule.`,
};

const MAX_LENSES: Record<Level, number> = { quick: 0, standard: MAX_ALWAYS_LENSES, deep: 8 };

export function lenses(rules: ReviewInput["rules"], level: Level): Lens[] {
  if (level === "quick") return LENSES.filter((l) => l.name === "logic" || l.name === "security");
  const name = (path: string) => path.split("/").pop();
  const all = rules.filter((r) => name(r.path) === "REVIEW.md")
    .flatMap((r) => alwaysChecks(r.text).map((check) => ({ id: learnedId(check), text: `- ${check} (${ruleScope(r.path)})` })));
  // Learned checks come first, so they get the own lenses.
  const checks = [...all.filter((c) => c.id), ...all.filter((c) => !c.id)];
  const split = MAX_LENSES[level] - 1;
  const groups = [...checks.slice(0, split).map((c) => [c]), ...(checks.length > split ? [checks.slice(split)] : [])];
  let plain = 0;
  return [
    ...LENSES,
    ...(rules.some((r) => name(r.path) !== "REVIEW.md") ? [RULES_LENS] : []),
    ...groups.map((group): Lens => ({
      name: group.length === 1 && group[0]!.id ? `learned-${group[0]!.id}` : `always-check-${++plain}`, category: "rules", learned: group.flatMap((c) => (c.id ? [c.id] : [])),
      focus: `Checks that the team always wants. For this task, a clear violation of a check counts, also when nothing else breaks.
${data("always_check", group.map((c) => c.text).join("\n"))}
- For each check, find the changed code that it is about, and read enough of the repo to decide. When no changed code is about it, there is no candidate.
- Report a candidate only when the changed code clearly does not pass. Quote the check in the evidence.`,
    })),
  ];
}

function finderPrompt(s: Shared, lens: Lens): string {
  return `${sharedPrompt(s)}

# Your task: find bugs with 1 focus

${lens.focus}

Other sessions look at the other topics, so stay with your focus.
${s.diff.mode === "incremental" ? `
This is a review after a push. Look first at the changed lines: are they correct, and do they break other code of the PR? Then look at the rest of the diff for important bugs only.
` : ""}
How to work:
1. Read the diff and find the places where your focus matters.
2. For each place, read the full function, its callers and its tests.
3. Make a candidate only when you can name a real situation (input, state or order of steps) and the wrong result that follows. For a rule or a check of the repo, name the changed line and how it breaks the rule.
4. Then try to show that you are wrong: does a caller, a type, a check or a test already prevent it? Drop the candidate when the answer is yes.

A later step checks each candidate again. So do not hide a bug that has a real situation only because you could not check 1 detail: say in the evidence what you did not check. But never report a suspicion without a situation or a broken rule. Do not add candidates to fill the list.

# Your answer

Your last message is only 1 JSON object, without other text:

{"candidates": [{"path": "...", "line": 1, "severity": "important", "category": "${lens.category}", "evidence": "...", "explanation": "...", "title": "...", "fix": "..."}]}

- path: exactly the path inside the quotes after "=== File:" in the diff. Only files in the diff.
- line: the number of 1 line in the new file, as the diff shows it. Use the line that causes the bug, if possible an added line. For removed code, use the nearest line that still exists.
- severity: ${severitySchema.options.join(", ")}.
- category: ${categorySchema.options.join(", ")}.
- evidence: what you read that proves it, with file names and lines. Calculate your example here, step by step.
- explanation: the situation and its wrong result, in 1 to 3 short sentences with simple words. Use only the final example, with the values from the evidence. Do not write about inputs that the code handles correctly.
- title: the same wrong result and when it happens, in 1 short sentence of at most 100 characters. Write it after the explanation. It names 1 result: when the code throws, do not say that it returns a value.
- fix: the smallest correction of this 1 problem, as a short text or code. null when you are not sure.

Each candidate names only 1 problem: 1 wrong result with 1 cause. Different inputs that give the same wrong result for the same cause are 1 problem. Write no side remarks: nothing about another result, another weakness or a possible improvement, also not in the fix. A person must be able to say "fixed" or "not fixed" for the whole text. When the other problem is a real bug by the rules above, make a separate candidate for it. When it is not, leave it out.

1 candidate for each bug, the most severe first, at most ${MAX_CANDIDATES}. With no bug, answer {"candidates": []}.`;
}

/** The answer of a finder. A broken candidate is dropped alone; a list with only broken ones is a wrong answer. */
function answerSchema(category: Category) {
  // The lengths are not checked here: a later step cuts the texts.
  const candidate = z.object({
    path: z.string(),
    // "13" and "13-15" are line 13.
    line: z.preprocess((v) => (typeof v === "string" ? Number(/\d+/.exec(v)?.[0]) : v), newFindingSchema.shape.line),
    severity: severitySchema, category: categorySchema.catch(category),
    title: z.string(), explanation: z.string(), evidence: z.string(), fix: z.string().nullable().default(null),
  });
  return z.object({
    candidates: z.array(z.unknown()).transform((items, ctx): Candidate[] => {
      const valid = items.flatMap((item) => candidate.safeParse(item).data ?? []);
      if (items.length && !valid.length) ctx.addIssue({ code: "custom", message: "no candidate is valid" });
      return valid;
    }),
  });
}

/** `failed` has the names of the lenses without an answer. Throws when no lens has one. */
export async function find(oc: Runner, s: Shared): Promise<{ candidates: Candidate[]; failed: string[]; matched: string[] }> {
  const all = lenses(s.input.rules, s.context.config.reviewer.level);
  const results = await Promise.allSettled(all.map((lens) =>
    askJson(oc, { name: `find:${lens.name}`, model: s.context.config.models["reviewer.find"], prompt: finderPrompt(s, lens) }, answerSchema(lens.category))));
  const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  if (errors.length === all.length) throw errors.find(isLimit) ?? errors[0];
  return {
    candidates: results.flatMap((r) => (r.status === "fulfilled"
      ? r.value.candidates.sort((a, b) => severityRank(a) - severityRank(b)).slice(0, MAX_CANDIDATES) : [])),
    failed: all.filter((_, i) => results[i]!.status === "rejected").map((lens) => lens.name),
    matched: all.flatMap((lens, i) => {
      const r = results[i]!;
      if (r.status !== "fulfilled" || !r.value.candidates.length) return [];
      // A grouped lens cannot tell which check hit, so keeping every learned rule in it is the safe side.
      return lens.name.startsWith("learned-") ? [lens.name.slice(8)] : lens.learned ?? [];
    }),
  };
}
