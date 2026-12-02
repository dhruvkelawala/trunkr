This is a package manifest. Review what the change brings into the build and the running code.

- New dependencies: what the change needs from each and whether an existing dependency provides it; unmaintained or look-alike package names; install scripts.
- Version ranges widened, major upgrades without matching code changes, and a dependency moved between runtime and development sections.
- Scripts that fetch and run code, and changes to build, lint or test scripts that weaken a check.
- A manifest change without the matching lockfile change, or the reverse.

Known-vulnerability lookups belong to the dependency scanner. Report a vulnerability here only when the change makes it reachable and you can name the affected call.
