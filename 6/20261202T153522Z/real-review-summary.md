# trunkr review

- Reviewed: `01d7d3425522` against `b9e2ef621839`
- Engine: codex, model gpt-6.2-sol
- Coverage: 1 of 1 selected files reviewed (1 changed), complete
- Tokens, review: 43515 in (28160 cached), 1279 out (223 reasoning)
- Tokens, verify: 43416 in (28160 cached), 782 out (221 reasoning)
- Findings: 2 (1 dropped by verify)

## medium: Page 1 skips the first page of items

`src/pager.ts:3` · correctness · confidence high

- Input: pageOf(['a', 'b'], 1, 2)
- Operation: Multiplying the 1-based page number by the page size starts the slice at index 2.
- Consequence: The first page returns an empty array even though it contains two items.
- Suggestion: Restore the start offset to (page - 1) * size.

## medium: The exclusive slice end drops the last item from each full page

`src/pager.ts:4` · correctness · confidence high

- Input: pageOf(['a', 'b'], 1, 1)
- Operation: With a page size of 1, start + size - 1 equals start. Array.slice excludes the end index.
- Consequence: Every page with a size of 1 returns an empty array. Larger full pages lose their last item.
- Suggestion: Use start + size as the exclusive end index.

## Files

Selected (1):

- `src/pager.ts`
