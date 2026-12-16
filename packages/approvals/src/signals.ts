/** The most reverted commits that one PR looks up. */
export const MAX_REVERTED_SHAS = 20;

/**
 * The merged PRs that a PR reverts. The body and the messages are untrusted text: only anchored patterns read them, and nothing of them is logged.
 * The commit messages are those of the PR itself, so the history of the base is not read.
 */
export async function revertedPrs(i: { body: string; commitMessages: string[]; repo: string; mergedShasToPr: (sha: string) => Promise<number | null> }): Promise<number[]> {
  const found = new Set<number>();
  const fromBody = /^\s*Reverts ([\w.-]+\/[\w.-]+)#(\d+)(?![\w-])/i.exec(i.body);
  if (fromBody && fromBody[1]!.toLowerCase() === i.repo.toLowerCase()) found.add(Number(fromBody[2]));
  const shas = new Set(i.commitMessages.flatMap((m) => [...m.matchAll(/^This reverts commit ([0-9a-f]{40})(?![0-9a-f])/gm)].map((x) => x[1]!)));
  // At most 20 lookups, so a PR full of revert lines cannot make many API calls.
  for (const sha of [...shas].slice(0, MAX_REVERTED_SHAS)) {
    const pr = await i.mergedShasToPr(sha);
    if (pr !== null) found.add(pr);
  }
  return [...found];
}
