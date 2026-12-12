# B3 diagnosis — why snapshots come back empty on some SPAs

Measured 2026-12-12T15:21:21.472Z with `node scripts/b3-diagnose.mjs`.

Method: for each URL, the page reports its own counts twice — once with
`checkVisibility({checkOpacity, checkVisibilityCSS})` and once with only
`offsetWidth > 0 && offsetHeight > 0` — and the production walker is run at the
same four moments (t0, 500, 1500, 4000 ms). A hypothesis is only accepted if its
numbers separate.

## https://www.canva.com/

**Verdict: H1 + H3 + H4-depth** — see the numbers below

Page title at the end: `Canva: Visual Suite for Everyone`. Final URL: `https://www.canva.com/`.

| t | page nodes | interactive | visible (checkVisibility) | visible (offset box) | walker interactive | closed shadow skips | walker ms | deepest interactive | tree depth |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| t0 | 2261 | 476 | 92 | 154 | 431 | 0 | 7.5 | 31 | 32 |
| | | | | | | | | depth buckets: le10=6, 16-20=289, 11-15=13, 21-30=174, gt30=16 | |
| t500 | 2399 | 498 | 110 | 174 | 444 | 0 | 10.6 | 31 | 32 |
| | | | | | | | | depth buckets: le10=6, 16-20=289, 11-15=13, 21-30=174, gt30=16 | |
| t1500 | 2414 | 498 | 110 | 174 | 444 | 0 | 13.9 | 31 | 32 |
| | | | | | | | | depth buckets: le10=6, 16-20=289, 11-15=13, 21-30=174, gt30=16 | |
| t4000 | 2414 | 498 | 110 | 174 | 444 | 0 | 12.7 | 31 | 32 |
| | | | | | | | | depth buckets: le10=6, 16-20=289, 11-15=13, 21-30=174, gt30=16 | |

## https://platform.deepseek.com/

**Verdict: H3** — see the numbers below

Page title at the end: `DeepSeek Platform`. Final URL: `https://platform.deepseek.com/sign_in`.

| t | page nodes | interactive | visible (checkVisibility) | visible (offset box) | walker interactive | closed shadow skips | walker ms | deepest interactive | tree depth |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| t0 | 12 | 0 | 0 | 0 | 0 | 0 | 0.2 | 0 | 2 |
| | | | | | | | | depth buckets:  | |
| t500 | 139 | 21 | 16 | 14 | 15 | 0 | 0.9 | 14 | 16 |
| | | | | | | | | depth buckets: le10=10, 11-15=11 | |
| t1500 | 154 | 24 | 18 | 16 | 17 | 0 | 2 | 14 | 16 |
| | | | | | | | | depth buckets: le10=13, 11-15=11 | |
| t4000 | 154 | 24 | 18 | 16 | 17 | 0 | 1.6 | 14 | 16 |
| | | | | | | | | depth buckets: le10=13, 11-15=11 | |

### H4 — separated by an explicit test

Suspicion: the walker's own limits stop it before the nodes, so the page looks
empty when it is not. Test: the same walker, same page, twice — once with the old
depth limit of 15 and once with the limit effectively removed (200). If the two
differ, the limit is the cause and the page is innocent.

| URL | walker interactive @ depth 15 | @ depth 200 | page interactive (offset box) |
| --- | --- | --- | --- |
| https://www.canva.com/ | 45 | 444 | 498 |
| https://platform.deepseek.com/ | 17 | 17 | 24 |

H1 is **partly true and was fixed**: on canva.com `checkVisibility()` calls 64
interactive elements invisible while they have a real box on screen, so
visibility is now decided by layout first (`getBoundingClientRect`) and a
`checkVisibility` disagreement is recorded in diagnostics rather than trusted.

H2 is **not supported**: zero closed shadow roots were skipped on either site.

H3 is **true and not a bug**: deepseek.com genuinely renders its form late (12
nodes at t0, 154 at t1500). The product answer is the retry in
`snapshot-spa.spec.mjs`, not a walker change.

## Conclusion

Bug B3 had two causes, and neither was the one the plan suspected first:

1. **The walker's depth limit (H4).** 15 levels was below where canva.com keeps
   its interactive content. Same page, same code, limit 15 → 45 nodes; limit 200
   → 444. Raised to 40 in `extension/src/walker.js`.
2. **`checkVisibility()` lying about layout (H1).** It reports false for
   elements with a real, on-screen box. Visibility is now decided by
   `getBoundingClientRect`, with `checkVisibility` disagreements counted in
   diagnostics instead of trusted.

Late rendering (H3) is real but is a timing property of the page, not a bug in
the walker: snapshot at t0 and you get the pre-hydration DOM. The answer there is
retry, which `tests/e2e/snapshot-spa.spec.mjs` covers.

Closed shadow roots (H2) were not a factor on either site; the walker can read
them anyway through `chrome.dom.openOrClosedShadowRoot`, and counts what it
cannot reach.

## Reproduce

```sh
node scripts/b3-diagnose.mjs                       # the two sites from the plan
node scripts/b3-diagnose.mjs https://example.com   # any URL
```

