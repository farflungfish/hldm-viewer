# Regressions

The asset-free tests below run with `npm test` and in the Release workflow.
See [AGENTS.md](AGENTS.md) for Docker commands.

## Ladder trigger brushes

`scripts/scene.test.mjs` builds a synthetic BSP scene and checks that invisible
`func_ladder` trigger brushes are omitted while visible ladder and concrete
brushes remain. It runs as part of `npm test` and needs no game assets or GPU.
This is not a visual test; check an actual map in the viewer when the user's
game assets are available.

### Visual check in Chromium

Use your own licensed Half-Life installation and an HLTV recording for the map
being checked. The installation folder should contain `valve/` (and, for
Counter-Strike maps, `cstrike/`). Do not publish extracted game assets without
redistribution rights.

From the repository root, with Docker and the dependencies described in
[AGENTS.md](AGENTS.md), extract the relevant map and its assets. Replace the
host path and map name as needed:

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -v "/absolute/path/to/Half-Life:/game:ro" \
  -w /work node:22 npm run assets -- --game /game --map bounce
```

The extractor writes to `public/assets/`. Start the viewer, keeping this
terminal open:

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:5173:5173 -v "$PWD:/work" -w /work node:22 \
  npm run dev -- --host 0.0.0.0 --port 5173 --strictPort
```

Open `http://127.0.0.1:5173/` in Chromium on the host and use the file picker
to open the matching recording. Select **Free camera** or press **3**, drag to
look, and use **WASD** and **Q/E** to inspect ladders. For a screenshot, use
Chromium DevTools' command menu and select **Capture screenshot**. Stop the
server with Ctrl+C.

Chromium needs WebGL; a GPU is useful but software rendering may also work.
Check `chrome://gpu` for the active WebGL renderer. Chromium runs on the host,
so Docker does not need GPU passthrough.

For the optional asset and replay checks below, the repository also supplies
an `npm run sample` download of a Counter-Strike `de_inferno` recording.
Extract `de_inferno` from a licensed Counter-Strike installation using the
command above, then download the sample and run the checks:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work node:22 npm run sample
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$PWD:/work:ro" -w /work node:22 npm run check
```

The sample is saved as `public/demos/demo.dem`; it is not the Bounce capture.

## Live replay frames

`scripts/live.test.mjs` checks that the live decoder waits for a complete
network frame, stops at the archive directory, and rejects an invalid packet
length. It uses synthetic data and does not require game assets.

## Asset and replay checks

`npm run check` runs `scripts/check-assets.mjs` separately from `npm test`.
Depending on the assets available under `public/assets/` and
`public/demos/demo.dem`, it checks:

- Map and model geometry, double-sided rendering, animation and bone data.
- Camera direction, following an absent player, view pitch and orbit limits.
- Weapon bone attachment, aim blending, locomotion and player lighting.
- Sound ordering, sample availability, gunfire attribution and positioning.

These checks use specific extracted assets and, for replay checks, the sample
demo and its models. Missing asset directories or the demo cause sections to
be skipped; an "All checks passed" result alone does not mean they ran.

## Bounce capture checks

These scripts are not part of `npm test` or the Release workflow. They require
the specific local captures described in each script:

- `scripts/check-bounce.mjs`: player identity, animation, kill and sound.
- `scripts/check-bounce-effects.mjs`: projectile and weapon effects, models
  and sounds.

Run each with Node 22.18 or later, passing its matching recording as the first
argument. For example, using Docker:

```sh
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$PWD:/work:ro" -v /absolute/path/to/capture.dem:/capture.dem:ro \
  -w /work node:22 node --experimental-strip-types --no-warnings \
  scripts/check-bounce.mjs /capture.dem
```
