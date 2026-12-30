# Agent guidance

## Testing with Docker

Run these commands from the repository root to use Node 22 without installing
Node on the host. They require Docker, the `node:22` image, and an existing
`node_modules` directory populated from the lockfile.

```sh
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -w /work node:22 npm test
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -w /work node:22 npm run build:lib
```

The build writes `dist-lib/`. If dependencies are missing, run `npm ci` in the
same container with network access before running these commands.

## Regressions

See [regressions.md](regressions.md) for regression tests and their limits.
