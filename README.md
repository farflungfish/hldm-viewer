# HLDM Viewer

Watch Half-Life Deathmatch HLTV recordings in the browser. The free camera lets you look around and move while the match plays. The viewer follows player and weapon poses from the demo and plays positional sound cues using files from your Half-Life installation.

## Run locally

Use Node.js 22.18 or later. Point the asset command at your Half-Life install and choose the recorded map. Bounce is the default.

```sh
npm ci
npm run assets -- --game "/path/to/Half-Life" --map bounce
npm run dev -- --host 127.0.0.1
```

Open the local URL printed by Vite and choose your recording. Select **Free camera** or press **3**, drag to look, and use **WASD** to move. **Q/E** move down and up. Press **1** to follow a player again.

The extractor writes local game content to the ignored directory `public/assets/`. Keep it out of public deployments unless you have redistribution rights. If a recording references a custom player skin missing from your installation, the viewer tries the stock player model. Sound coverage depends on what the server recorded and which samples are available.

## Embed

Run `npm run build:lib` and import the built ES module. Give the container a height and supply an asset URL with the layout produced by the extractor.

```js
import { createHldmViewer } from './dist-lib/cs-viewer.js'

const viewer = createHldmViewer('#replay', { assets: '/game-assets' })
await viewer.load('/recordings/match.dem')
```

To inspect a demo without graphics or game assets, run `npm run inspect -- /path/to/match.dem`.

## Release

Merging a Conventional Commit to `main` runs the **Release** workflow. `feat:` creates a minor release, `fix:` creates a patch release, and `BREAKING CHANGE:` creates a major release. The workflow tests and builds the library, then publishes a GitHub release with `cs-viewer.js` and its SHA-256 checksum file attached.

Forked from [cs-viewer](https://github.com/Elkhan-Isayev/cs-viewer). The upstream embedding API remains available. [Upstream documentation](docs/upstream-readme.md) · [MIT license](LICENSE)
