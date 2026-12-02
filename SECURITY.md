# Security

This is a stub. Each section will be filled in as the part it describes is built. `docs/spec.md` holds the full trust model in the meantime.

## Reporting a vulnerability

Report a vulnerability privately to the maintainer, @dhruvkelawala on GitHub. Don't open a public issue for it.

## Trust model

trunkr is advisory. It posts `COMMENT` reviews and neutral check runs, and its jobs always succeed.

### Who is trusted

Anyone who can push to a repository that runs trunkr is trusted, including coding agents that push on someone's behalf. GitHub runs the caller workflow from the pushed commit, and repository writers can read repository secrets, so trunkr does not claim to keep its credentials from writers.

### Forks and bots never reach a job that holds secrets

### Code under review runs only inside the Codex sandbox

### Review policy comes from the policy commit

## What each job can reach

## What trunkr does not protect

## Secrets in git history

## Planned: a protected control plane
