import { LIMITS, type AttemptRow, type SignalRow, type Watch } from "./steward.ts";

export interface History { watch: Watch; attempts: AttemptRow[]; signals: SignalRow[] }
export interface Guard {
  pause: "in_row" | "in_hour" | null;
  pushesInRow: number;
  blocked(key: string): "limit" | "explained" | "reverted" | null;
  limitPosted(key: string): boolean;
}

// Compare as times: PostgREST writes "+00:00", GitHub and JS write "Z".
const time = (s: string) => Date.parse(s);

export function guard(h: History, now: Date): Guard {
  const fixAt = time(h.watch.fix_at);
  const start = Math.max(time(h.watch.person_at), fixAt);
  const since = (rows: AttemptRow[], from: number) => rows.filter((a) => time(a.created_at) > from);
  const counted = since(h.attempts, start);
  const pushRuns = (rows: AttemptRow[]) => new Set(rows.filter((a) => a.result === "pushed").map((a) => a.run_id)).size;

  const pushesInRow = pushRuns(counted);
  const hourAgo = now.getTime() - 60 * 60 * 1000;
  const inHour = pushRuns(since(h.attempts, fixAt).filter((a) => time(a.created_at) > hourAgo));
  const pause = pushesInRow >= LIMITS.inRow ? "in_row" : inHour >= LIMITS.inHour ? "in_hour" : null;

  return {
    pause,
    pushesInRow,
    blocked(key) {
      const mine = h.attempts.filter((a) => a.key === key);
      const commits = new Set(mine.map((a) => a.commit_sha).filter(Boolean));
      if (h.signals.some((s) => s.kind === "reverted" && time(s.at) > fixAt && commits.has(s.commit_sha))) return "reverted";
      const rows = since(mine, start);
      // A merge that solves a conflict is a push in a row, but not an attempt.
      const attempts = rows.filter((a) => a.result === "failed" || (a.result === "pushed" && a.kind !== "conflict"));
      if (attempts.length >= LIMITS.attempts) return "limit";
      return rows.some((a) => a.result === "explained") ? "explained" : null;
    },
    limitPosted: (key) => since(h.attempts, start).some((a) => a.key === key && a.result === "limit"),
  };
}
