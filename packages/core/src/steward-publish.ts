import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunContext } from "./artifacts.ts";
import type { GitHub } from "./github.ts";
import { safeText } from "./review-render.ts";
import { optedOut } from "./route.ts";
import { checkBundle as realCheckBundle, type PushJob, pushHead as realPushHead, type Remote } from "./steward-git.ts";
import { guard } from "./steward-guard.ts";
import { renderCommentReply, renderExplained, renderInstructionReply, renderPushed, renderStatus, followsOf, withSkipped } from "./steward-render.ts";
import { type AttemptRow, InvalidResult, type Problem, type StewardPlan, type StewardResult, WATCH_LABEL, WORK_LABEL } from "./steward.ts";
import type { Store } from "./store.ts";

export type StewardPublishGitHub = Pick<GitHub, "pr" | "comment" | "removeLabel" | "upsertComment" | "rerunJob" | "replyToComment" | "resolveThread">;

export interface StewardPublishInput {
  context: RunContext; plan: StewardPlan;
  /** null: the run failed or its result is not valid. */
  result: StewardResult | null;
  cancelled: boolean; resultDir: string; runUrl: string;
  gh: StewardPublishGitHub; store: Pick<Store, "watch" | "history" | "saveAttempts" | "saveWatch">; remote: Remote; now?: () => Date;
  checkBundle?: typeof realCheckBundle; pushHead?: typeof realPushHead;
}

const log = (what: string, e: unknown) => console.warn(`::warning::${what} failed: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);

/** Always removes the working label. Returns "invalid_result" when the bundle was refused. */
export async function publishSteward(i: StewardPublishInput): Promise<{ status: "done" | "invalid_result"; githubError: unknown }> {
  const { context, plan, result, gh, store } = i;
  const { repo } = context;
  const { number, headSha } = context.pr;
  const now = i.now ?? (() => new Date());
  let status: "done" | "invalid_result" = "done";
  let githubError: unknown;
  let nowText = "the last run was cancelled";
  let saved: AttemptRow[] = [];
  const workDir = mkdtempSync(join(tmpdir(), "steward-publish-"));

  // The start of the run: a person who pushed during the run starts the counts after these rows.
  let createdAt = plan.startedAt;
  const row = (p: Problem, result: AttemptRow["result"], commit: string | null = null, text = ""): AttemptRow => ({
    repo, pr: number, run_id: context.runId, key: p.key, kind: p.kind, result, head_sha: headSha, commit_sha: commit, text, created_at: createdAt,
    ...(p.kind === "comment" && { comment_id: p.newestId }),
    ...(p.kind === "instruction" && { instruction_id: p.commentId }),
  });
  const read = async () => {
    const [watch, history] = await Promise.all([store.watch(repo, number), store.history(repo, number)]);
    return { watch: typeof watch === "object" ? watch : null, history };
  };

  try {
    if (!i.cancelled) nowText = await work();
  } catch (e) {
    githubError = e;
    nowText = "the last run failed";
  }

  async function work(): Promise<string> {
    const job: PushJob | null = result && {
      workDir, bundle: join(i.resultDir, "commits.bundle"), remote: i.remote, headRef: context.pr.headRef, headSha, baseRef: context.pr.baseRef, plan, result,
      workflows: context.config.steward.workflows,
    };
    let commits: ReturnType<typeof realCheckBundle> = [];
    let broken = !job;
    if (job?.result.problems.some((a) => a.answer === "fixed")) {
      try {
        commits = (i.checkBundle ?? realCheckBundle)(job);
      } catch (e) {
        log("The check of the bundle", e);
        if (e instanceof InvalidResult) {
          status = "invalid_result";
          broken = true;
        } else {
          // Not hostile: the head commit can be gone from the branch, or a fetch failed. The live state below decides.
          githubError = e;
        }
      }
    }

    // The live state: the stop, the label and a push by a person do not wait for this job.
    const pr = await gh.pr(number);
    const { watch, history } = await read();
    // A fix command during the run starts new counts, but this push comes after it, so it must count too.
    const fixAt = Date.parse(watch?.fix_at ?? "");
    if (fixAt >= Date.parse(plan.startedAt)) createdAt = new Date(fixAt + 1).toISOString();
    if (githubError && pr.headSha === headSha) broken = true;
    if (broken) {
      const rows = plan.problems.map((p) => row(p, "failed"));
      if (await store.saveAttempts(rows)) saved = rows;
      await gh.comment(number, `The Steward run failed. Nothing was pushed. See the [log](${i.runUrl}).`);
      return "the last run failed";
    }
    githubError = undefined;
    const live = pr.state === "open" && pr.headSha === headSha && pr.labels.includes(WATCH_LABEL) && !optedOut("steward", pr.body)
      && watch?.status === "watching" && history !== null && !guard({ watch, ...history }, now()).pause;

    const answers = new Map(result!.problems.map((a) => [a.key, a]));
    // The steering of the PR, or the one that an instruction of this run gave: it limits the later sessions of the run.
    const given = plan.problems.find((p) => p.kind === "instruction" && answers.get(p.key)?.answer === "steering");
    const steering = plan.steering ?? (given?.kind === "instruction" ? { id: given.commentId, text: given.text } : null);
    const commitOf = new Map(commits.map((c) => [c.key, c]));
    const rows: AttemptRow[] = [];
    const explained: Parameters<typeof renderExplained>[0] = [];
    const reruns: number[] = [];
    const replies: { p: Extract<Problem, { kind: "comment" | "instruction" }>; body: string | null; row: AttemptRow; fixed: boolean }[] = [];
    for (const p of plan.problems) {
      const a = answers.get(p.key);
      if (!a) continue;
      // Not an attempt and no comment: the row only lets the next plan leave this problem out.
      if (a.answer === "skipped" && steering && p.kind !== "instruction" && p.kind !== "conflict") {
        rows.push({ ...row(p, "skipped", null, a.text), instruction_id: steering.id });
        continue;
      }
      if (a.answer === "failed") rows.push(row(p, "failed", null, a.text));
      if (!["fixed", "not_ours", "cannot_fix", "flaky", "too_large", "no_change", "steering"].includes(a.answer)) continue;
      // Without the live state, nothing that writes to the PR counts.
      if (!live) {
        rows.push(row(p, "dropped", commitOf.get(p.key)?.sha ?? null));
      } else if (p.kind === "comment" || p.kind === "instruction") {
        // The answer goes to the thread or to the PR, not to the list of explained problems. A fix is answered after its push.
        const sha = commitOf.get(p.key)?.sha ?? "";
        const steers = p.kind === "instruction" && a.answer === "steering";
        const r = a.answer === "fixed" ? row(p, "pushed", sha, commitOf.get(p.key)!.subject) : row(p, steers ? "steering" : "explained", null, a.text);
        rows.push(r);
        const answer = a.answer === "fixed" ? { answer: "fixed" as const, sha, text: a.text }
          : { answer: a.answer as "too_large" | "no_change" | "cannot_fix", text: a.text };
        const body = p.kind === "comment" ? renderCommentReply(answer)
          : renderInstructionReply(p.text, steers ? { answer: "steering", text: a.text } : answer);
        replies.push({ p, row: r, fixed: a.answer === "fixed", body });
      } else if (a.answer === "fixed") {
        rows.push(row(p, "pushed", commitOf.get(p.key)!.sha, commitOf.get(p.key)!.subject));
      } else if (a.answer === "flaky" && p.kind === "check" && p.jobIds.length
        && !history!.attempts.some((h) => h.key === p.key && h.result === "flaky" && h.head_sha === headSha)) {
        rows.push(row(p, "flaky", null, a.text));
        reruns.push(...p.jobIds);
      } else {
        rows.push(row(p, "explained", null, a.text));
        // Only a check with Actions jobs was started again, so only there "flaky" means "failed again".
        const said = a.answer === "flaky" && !(p.kind === "check" && p.jobIds.length) ? "cannot_fix" : a.answer;
        explained.push({ label: p.label, answer: said as "not_ours" | "cannot_fix" | "flaky", text: a.text });
      }
    }
    // A run with work that has no push, no explanation and no flaky job counts, so it cannot repeat without a limit.
    if (!rows.some((r) => r.result !== "failed") && !rows.some((r) => r.key === plan.problems[0]!.key)) rows.unshift(row(plan.problems[0]!, "failed"));
    const pushed = rows.filter((r) => r.result === "pushed");
    // A pushed or explained comment row closes its thread for good. A fix is saved as failed until its push works,
    // so a lost save after a refused push brings the thread back.
    const threadFixes = pushed.filter((r) => r.kind === "comment");
    for (const r of threadFixes) r.result = "failed";
    if (!(await store.saveAttempts(rows))) return "nothing was pushed, because the store did not answer";
    saved = rows;
    if (!live) return "nothing was pushed, because the PR changed during my work";
    /** Saves the rows again. A failure is an error in the log: the rows in the store then differ from the answers. */
    const resave = async (what: string) => {
      const ok = await store.saveAttempts(rows).catch(() => false);
      if (!ok) console.warn(`::error::The save of the rows ${what} failed. The store keeps the rows of the first save.`);
      return ok;
    };

    let text = explained.length ? "waiting for a person" : reruns.length ? "waiting for the jobs that I started again" : "the last run pushed nothing";
    // A failed comment about the push is thrown after the thread replies, so those threads are still answered.
    let commentError: unknown;
    if (pushed.length) {
      let push: ReturnType<typeof realPushHead>;
      try {
        push = (i.pushHead ?? realPushHead)(job!, commits.at(-1)!.sha);
      } catch (e) {
        log("The push", e);
        push = { state: "refused", reason: "The push failed." };
      }
      if (push.state === "pushed") {
        for (const r of threadFixes) r.result = "pushed";
        // Without the save, the thread is planned again. A reply now would then be a second reply, so it waits for that run.
        if (threadFixes.length && !(await resave("after the push"))) for (const r of threadFixes) r.result = "failed";
        await gh.comment(number, renderPushed(commits.map((c) => ({ ...c, label: plan.problems.find((p) => p.key === c.key)!.label })))).catch((e) => (commentError = e));
        text = "waiting for the checks of my push";
      } else {
        for (const r of pushed) r.result = push.state === "moved" ? "dropped" : "failed";
        await resave("after the refused push");
        if (push.state === "refused") {
          await gh.comment(number, `GitHub refused my push. Nothing was pushed. The answer of GitHub:\n\n${safeText(push.reason)}`).catch((e) => (commentError = e));
          text = "GitHub refused my push";
        } else {
          text = "nothing was pushed, because a person pushed during my work";
        }
      }
    }
    // The rows are saved, so each step below is tried alone: one failure must not skip the other replies, the resolves or the reruns.
    try {
      if (explained.length) await gh.comment(number, renderExplained(explained));
    } finally {
      // A fix is answered and resolved only when its push worked, so a failed push is planned again.
      let unanswered = false;
      for (const { p, body, row: r, fixed } of replies) {
        if (fixed && r.result !== "pushed") continue;
        if (p.kind === "instruction") {
          await gh.comment(number, body!).catch((e) => log("The reply to the instruction", e));
          continue;
        }
        const replied = body ? await gh.replyToComment(number, p.commentId, body).then(() => true, (e) => (log("The reply in the thread", e), false)) : true;
        // An explained row closes the thread, so an answer that the person never got must be planned again.
        if (!replied && r.result === "explained") {
          r.result = "failed";
          unanswered = true;
        }
        if (fixed) await gh.resolveThread(p.threadId).catch((e) => log("The resolve of the thread", e));
      }
      if (unanswered) await resave("after a failed reply");
      for (const id of reruns) await gh.rerunJob(id);
    }
    if (commentError) throw commentError;
    return text;
  }

  rmSync(workDir, { recursive: true, force: true });
  await gh.removeLabel(number, WORK_LABEL).catch((e) => (githubError ??= e));
  try {
    const { watch, history } = await read();
    // A store that can read but not write would lose the ID, and each run would post a new comment.
    if (watch && history && await store.saveWatch(repo, number, { comment_id: watch.comment_id })) {
      // The rows of this run can be missing from a read that came too early.
      const { pushesInRow } = guard({ watch, attempts: [...history.attempts, ...saved], signals: history.signals }, now());
      // shortcut: the list of unwatched CI workflows is left out, the next collect writes it again. Upgrade when publish reads the checks.
      const labelOf = (key: string) => plan.problems.find((p) => p.key === key)!.label;
      const skipped = [...plan.skipped ?? [], ...saved.filter((r) => r.result === "skipped").map((r) => labelOf(r.key))];
      const instruction = plan.problems.find((p) => p.kind === "instruction" && saved.some((r) => r.key === p.key && r.result === "steering"));
      const ran = plan.steering ?? (instruction?.kind === "instruction" ? { id: instruction.commentId, text: instruction.text } : null);
      // A new `@pr-agents fix` during the run replaces the steering, so the old text must not show.
      const steering = ran && watch.instruction_id === ran.id ? ran.text : null;
      const body = renderStatus({
        now: watch.status === "watching" ? withSkipped(nowText, skipped) : "stopped", pushesInRow, unwatched: [],
        follows: followsOf({ stewardRules: plan.stewardRules ?? null, rules: plan.rules }),
        steering,
      });
      const id = await gh.upsertComment(number, watch.comment_id, body);
      if (id !== watch.comment_id) await store.saveWatch(repo, number, { comment_id: id });
    }
  } catch (e) {
    log("The status comment", e);
  }
  return { status, githubError };
}
