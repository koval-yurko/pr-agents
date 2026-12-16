/**
 * The merged PRs that a PR reverts. The body and the messages are untrusted text: only anchored patterns read them, and nothing of them is logged.
 * shortcut: the commits are the newest of the head, also with commits of the base; an old revert there marks its PR again, which changes nothing.
 */
export async function revertedPrs(i: { body: string; commitMessages: string[]; repo: string; mergedShasToPr: (sha: string) => Promise<number | null> }): Promise<number[]> {
  const found = new Set<number>();
  const fromBody = /^\s*Reverts ([\w.-]+\/[\w.-]+)#(\d+)(?![\w-])/i.exec(i.body);
  if (fromBody && fromBody[1]!.toLowerCase() === i.repo.toLowerCase()) found.add(Number(fromBody[2]));
  const shas = new Set(i.commitMessages.flatMap((m) => [...m.matchAll(/^This reverts commit ([0-9a-f]{40})(?![0-9a-f])/gm)].map((x) => x[1]!)));
  for (const sha of shas) {
    const pr = await i.mergedShasToPr(sha);
    if (pr !== null) found.add(pr);
  }
  return [...found];
}
