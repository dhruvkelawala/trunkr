// Hidden-state markers in comments, issues and check runs. They are stored on
// GitHub, so they stay fixed even if the display name changes.
export const markers = {
  summary: "trunkr:summary",
  state: "trunkr:state",
  finding: "trunkr:finding",
} as const;
