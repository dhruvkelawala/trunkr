# trunkr

trunkr is an advisory AI code reviewer for trunk-based development. It reviews pull requests, pushes to `main`, local work before you push, and replayed snapshots of past pull requests. It never blocks a merge, and it runs in your own GitHub Actions and on your own machine.

Status: early development. Nothing here is ready to use yet. `docs/spec.md` describes what is being built.

## Development

trunkr needs [Bun](https://bun.sh) 1.4.

```sh
bun install
bun run test
bun run typecheck
```

## Security

See [SECURITY.md](SECURITY.md) for the trust model and how to report a vulnerability.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
