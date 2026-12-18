import { LIMITS, type AttemptRow, type SignalRow, type Watch } from "./steward.ts";

export interface History { watch: Watch; attempts: AttemptRow[]; signals: SignalRow[] }
export interface Guard {
  pause: "in_row" | "in_hour" | null;
  pushesInRow: number;
  blocked(key: string, newestComment?: number): "limit" | "explained" | "reverted" | null;
  limitPosted(key: string): boolean;
  /** The newest person comment of the thread is answered by a push or an explanation, at any time. */
  handled(key: string, newestComment: number): boolean;
}

// Compare as times: PostgREST writes "+00:00", GitHub and JS write "Z".
const time = (s: string) => Date.parse(s);
/** A time that does not parse counts as later, so a broken row blocks and does not open the guard. */
const after = (s: string, from: number) => !(time(s) <= from);
/** A merge that solves a conflict is a push in a row, but not an attempt. */
export const isAttempt = (a: AttemptRow): boolean => a.result === "failed" || (a.result === "pushed" && a.kind !== "conflict");

export function guard(h: History, now: Date): Guard {
  const fixAt = time(h.watch.fix_at);
  const start = Math.max(time(h.watch.person_at), fixAt);
  const since = (rows: AttemptRow[], from: number) => rows.filter((a) => after(a.created_at, from));
  const counted = since(h.attempts, start);
  const pushRuns = (rows: AttemptRow[]) => new Set(rows.filter((a) => a.result === "pushed").map((a) => a.run_id)).size;

  const pushesInRow = pushRuns(counted);
  const hourAgo = now.getTime() - 60 * 60 * 1000;
  const lastHour = since(since(h.attempts, fixAt), hourAgo);
  const inHour = pushRuns(lastHour);
  const pause = pushesInRow >= LIMITS.inRow ? "in_row" : inHour >= LIMITS.inHour ? "in_hour" : null;

  return {
    pause,
    pushesInRow,
    blocked(key, newestComment) {
      const mine = h.attempts.filter((a) => a.key === key);
      const commits = new Set(mine.map((a) => a.commit_sha).filter(Boolean));
      if (h.signals.some((s) => s.kind === "reverted" && after(s.at, fixAt) && commits.has(s.commit_sha))) return "reverted";
      // Comment IDs only grow, so a row from before the newest person comment drops out of the counts, not out of the reverted check.
      const rows = since(mine, start).filter((a) => newestComment === undefined || (a.comment_id ?? 0) >= newestComment);
      if (rows.filter(isAttempt).length >= LIMITS.attempts) return "limit";
      return rows.some((a) => a.result === "explained") ? "explained" : null;
    },
    handled: (key, newestComment) =>
      h.attempts.some((a) => a.key === key && (a.result === "pushed" || a.result === "explained") && (a.comment_id ?? 0) >= newestComment),
    // A push by a person does not end the pause of the hour, so it must not bring its comment again.
    limitPosted: (key) => (key === "pause:in_hour" ? lastHour : counted).some((a) => a.key === key && a.result === "limit"),
  };
}
