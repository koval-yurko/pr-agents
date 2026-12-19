import { matchGlob } from "./glob.ts";
import type { Policy } from "./policy.ts";

// The account policy as one repo sees it: org: items of this repo become plain paths, the rest drop out.
export function localizeAccount(policy: Policy, repoName: string): Policy {
  const rules = policy.rules.flatMap((r) => {
    const paths = r.paths.flatMap((p) => {
      const neg = p.startsWith("!") ? "!" : "";
      const m = /^org:([^/]+)\/(.*)$/.exec(p.slice(neg.length));
      return m && matchGlob(repoName, m[1]) ? [neg + m[2]] : [];
    });
    return paths.some((p) => !p.startsWith("!")) ? [{ ...r, paths }] : [];
  });
  return { ...policy, rules };
}
