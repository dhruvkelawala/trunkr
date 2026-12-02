<!-- trunkr:summary -->
<!-- trunkr:state {"version":1,"head":"463e19f93f44e352e940eb1586d1bf5a08dfd3e9","base":"817ad2df0c89efe603c3de6ce5131c9c48018c4c","findings":[{"path":"app.ts","start_line":1,"end_line":1,"severity":"medium","category":"correctness","confidence":"high","title":"VERIFY-FINDING the limit goes negative","input":"any caller of limit","operation":"reads limit","consequence":"gets -1","key":"21254d796131","status":"open"}]} -->
# trunkr review

**Confidence 3/5** · 1 medium finding open. Tests not run.

- Reviewed: `463e19f93f44` against `817ad2df0c89`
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
