import type { Level } from "./config.ts";
import { learnedId } from "./findings.ts";
import type { GitHub } from "./github.ts";
import { supportCount, type CandidateRule, type Store } from "./store.ts";

const SUPPORT = 3;
const IDLE_DAYS = 90;
const DAY_MS = 86_400_000;
const isHeading = (l: string) => /^#{1,6}\s/.test(l);

/** Adds the rule line to REVIEW.md. Only the inserted part is new: the rest of the text stays as it is. */
export function addLearnedRule(reviewMd: string | null, rule: Pick<CandidateRule, "id" | "kind" | "text">): string {
  const line = `- ${rule.text} <!-- pr-agents-rule:${rule.id.slice(0, 8)} -->`;
  const text = reviewMd ?? "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split("\n");
  const at = rule.kind === "skip"
    ? lines.findIndex((l) => /^##\s+Learned rules\s*$/.test(l))
    : lines.findIndex((l) => isHeading(l) && /always check/i.test(l));
  if (at < 0) {
    const base = text && !text.endsWith("\n") ? text + eol : text;
    return `${base}${base ? eol : ""}${rule.kind === "skip" ? "## Learned rules" : "## Always check"}${eol}${eol}${line}${eol}`;
  }
  let end = lines.findIndex((l, i) => i > at && isHeading(l));
  if (end < 0) end = lines.length;
  while (end > at + 1 && !lines[end - 1]!.trim()) end--;
  lines.splice(end, 0, end < lines.length && eol === "\r\n" ? `${line}\r` : line);
  return lines.join("\n");
}

/** Takes out the lines that end with the marker of the rule. null: no such line. */
export function removeLearnedRule(reviewMd: string, shortId: string): string | null {
  const lines = reviewMd.split("\n");
  const kept = lines.filter((l) => learnedId(l) !== shortId);
  return kept.length === lines.length ? null : kept.join("\n");
}

const cut = (t: string) => (t.length > 60 ? `${t.slice(0, 60)}…` : t);
const newest = (r: CandidateRule) => Math.max(...[r.last_matched_at, r.active_at].map((d) => (d ? Date.parse(d) : 0)));

/** One nightly pass: follows the open PR, or opens the next one. Never throws. */
export async function learnedRules(input: {
  repo: string;
  gh: Pick<GitHub, "defaultBranchFile" | "openFilePr" | "prOutcome">;
  store: Pick<Store, "candidateRules" | "updateCandidateRule">;
  now: Date;
  /** The Reviewer level and the branch protection decide which rules can match at all. */
  level: Level;
  rulesProtected: boolean;
}): Promise<void> {
  const { gh, store, now } = input;
  const at = now.toISOString();
  try {
    const rows = await store.candidateRules(input.repo);
    if (!rows) {
      console.warn("::warning::The learned rules did not run: Supabase did not answer.");
      return;
    }
    const pending = rows.find((r) => (r.status === "proposed" || r.status === "removing") && r.pr !== null);
    if (pending) {
      const outcome = await gh.prOutcome(pending.pr!);
      if (outcome === "open") return;
      const adding = pending.status === "proposed";
      const saved = await store.updateCandidateRule(pending.id, outcome === "merged"
        ? adding ? { status: "active", active_at: at, last_matched_at: at } : { status: "removed" }
        : adding ? { status: "rejected" } : { status: "active", last_matched_at: at });
      if (!saved) {
        console.warn(`::warning::The status of learned-rule PR #${pending.pr} was not saved.`);
        return;
      }
    }
    const byAge = (a: CandidateRule, b: CandidateRule) => a.created_at.localeCompare(b.created_at);
    const next = rows.filter((r) => r.status === "collecting" && supportCount(r) >= SUPPORT).sort(byAge)[0];
    if (next) {
      const prs = new Map(next.support.map((s) => [s.pr, s.url]));
      const body = `The rule below was seen in ${prs.size} different PRs:\n\n> \`${next.text}\`\n\n${[...prs].map(([pr, url]) => `- [#${pr}](${url})`).join("\n")}\n\nThe rule is active only after a person merges this PR.`;
      const id8 = next.id.slice(0, 8);
      const pr = await gh.openFilePr({
        branch: `pr-agents/learned-rule-${id8}`, path: "REVIEW.md", text: addLearnedRule(await gh.defaultBranchFile("REVIEW.md"), next),
        title: `Learned rule: ${cut(next.text)}`, body,
      });
      if (!await store.updateCandidateRule(next.id, { status: "proposed", pr })) console.warn(`::warning::The learned-rule PR #${pr} opened, but its status was not saved`);
      return;
    }
    const idle = rows.filter((r) => r.status === "active" && now.getTime() - newest(r) > IDLE_DAYS * DAY_MS).sort((a, b) => newest(a) - newest(b));
    // A rule that could not match gets no removal PR: its 90 days start again from today.
    const canMatch = (r: CandidateRule) => (r.kind === "skip" ? input.rulesProtected : input.level !== "quick");
    for (const r of idle.filter((r) => !canMatch(r))) await store.updateCandidateRule(r.id, { last_matched_at: at });
    for (const r of idle.filter(canMatch)) {
      const text = removeLearnedRule(await gh.defaultBranchFile("REVIEW.md") ?? "", r.id.slice(0, 8));
      if (text === null) {
        await store.updateCandidateRule(r.id, { status: "removed" });
        continue;
      }
      const pr = await gh.openFilePr({
        branch: `pr-agents/learned-rule-${r.id.slice(0, 8)}`, path: "REVIEW.md", text,
        title: `Remove the learned rule: ${cut(r.text)}`,
        body: `The rule below matched no finding in ${IDLE_DAYS} days:\n\n> \`${r.text}\`\n\nThe rule is removed only after a person merges this PR.`,
      });
      if (!await store.updateCandidateRule(r.id, { status: "removing", pr })) console.warn(`::warning::The learned-rule PR #${pr} opened, but its status was not saved`);
      return;
    }
  } catch (e) {
    console.warn(`::warning::The learned rules stopped: ${(e as Error).message}`);
  }
}
