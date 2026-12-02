# trunkr review

- Reviewed: `7e12255216d3` against `d6fa110bd157`
- Engine: saved report
- Coverage: 2 of 2 selected files reviewed (2 changed), complete
- Findings: 1 (0 dropped by verify)

## medium: VERIFY-FINDING the limit goes negative

`app.ts:1` · correctness · confidence high

- Input: any caller of limit
- Operation: reads limit
- Consequence: gets -1

## Files

Selected (2):

- `app.ts`
- `helper.ts`
