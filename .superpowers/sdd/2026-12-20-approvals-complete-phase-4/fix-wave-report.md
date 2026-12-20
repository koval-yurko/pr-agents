# Fix wave: final review of phase 4
- collect.ts: kept review DISMISSED on a commit other than the head is automatic (state.review = null, reviewDismissed false); on the head it is a person's dismissal.
- collect.ts: approve comment matches /^@pr-agents\s+approve\s*$/i on the untrimmed body; unused APPROVE constant removed.
- README Approvals section reworded as asked.
- RED: new dismissal test (true !== false) and leading-whitespace test (extra 'dan') failed before the code change. GREEN: collect.test.ts 61 pass.
- npm test: 1522 pass, 0 fail. npm run typecheck: clean.
