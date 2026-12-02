/** A predicate that is true when `path` matches any of `patterns`, compiled once. */
export function anyGlob(patterns: readonly string[], options: { ignoreCase?: boolean } = {}): (path: string) => boolean {
  const fold = (text: string) => (options.ignoreCase ? text.toLowerCase() : text);
  const globs = patterns.map((pattern) => new Bun.Glob(fold(pattern)));
  return (path) => {
    const subject = fold(path);
    return globs.some((glob) => glob.match(subject));
  };
}
