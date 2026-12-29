# vscode-ark

Standalone R language extension for VS Code, built on top of the local
`mengzhiya.vscode-supervisor` framework extension.

## R startup and data import

Set `ark.r.path` in workspace settings to prefer an R executable over the
previously used interpreter. An active console stays connected. Discovery
alone does not start R. With automatic startup enabled, opening an R file
or a project containing R files can start a console. Trusted workspaces
also discover R in `.pixi/envs` when a folder opens or joins the workspace.

Choose **Import Data** on a JSON, SAS7BDAT, or XPT file to generate R code.
The generated script uses `jsonlite` for JSON and `haven` for SAS files.
Install the corresponding package in the selected R environment before
running the script. These formats skip the DuckDB table preview.

## Development

To test a local RET build, run `cargo build --locked --release -p ret` in
`../r-environment-tools`. Set `ark.ret.path` in user settings to the absolute
path of `target/release/ret` (`ret.exe` on Windows) and reload the window.
This keeps the local build in use across bundled binary reinstalls.
Clear the setting to return to the bundled version.

When RET is available, Ark refreshes the R list on each discovery pass so
new installations in existing Conda environments appear on window reload.
RET reuses probe results from the extension's global storage under `ret-cache`.
Concurrent refreshes share one stream. The R selector waits for a complete
inventory before applying path preferences and removing duplicates. The Ark
log records the first notification, request duration and selector readiness.
A request that exceeds 60 seconds closes the connection. The next request
starts and configures a new server.

- Install dependencies with `npm install`.
- Format the repository with `npm run format`, or check formatting without writing files with `npm run format:check`.
  Formatting uses [Oxfmt](https://oxc.rs/docs/guide/usage/formatter.html) and covers the extension and `webview/`.
  It respects `.gitignore` and excludes generated protocol types, the copied Supervisor API, and generated grammars.
- Sync the supervisor public API types with `npm run sync:supervisor-api -- ../vscode-supervisor`.
- Check the RET protocol with `npm run verify:ret-protocol` and regenerate types with
  `npm run sync:ret-protocol`. Both use `../r-environment-tools` by default.
  Set `RET_REPO_PATH` to use another checkout.
- Build the R Monaco support bundle with `npm run build:webview`.
- Build the extension bundle with `npm run build`.
- Compile the test bundle with `npm run compile-tests`.
- Run the extension unit suite with `npm run test:unit:ext`.
  Linux headless runs use `xvfb-run` automatically when needed.

### Debugging with F5

Open `vscode-ark` as the VS Code workspace and choose one of these launch
configurations:

- `Run Ark + Supervisor` builds the Ark and Supervisor webview assets, starts
  both extension bundle watchers, and opens an Extension Development Host for
  manual testing.
- `Ark Extension Tests` performs the same split-extension preparation, compiles
  `out/test`, and runs the Mocha extension test entrypoint inside an Extension
  Development Host.

The pre-launch check verifies the copied Supervisor API and confirms that the
Ark, RET, and Kallichore binaries can execute on the current platform. Binary
downloads are deliberately kept out of the F5 path. If the check reports a
missing or incompatible binary, run `npm run install:binaries` in both
`vscode-ark` and `../vscode-supervisor`.

To update the bundled Ark kernel, run `npm run update:ark`. The command finds
the highest Ark release version (including prereleases), verifies the downloaded
asset, replaces `resources/ark/ark`, and updates the Ark version and all
supported-platform checksums in `package.json`.

Both repositories must have their dependencies installed. The default sibling
Supervisor checkout for F5 is `../vscode-supervisor`, matching the development
extension paths in `.vscode/launch.json`. The command-line test runner also
supports `SUPERVISOR_DEV_EXTENSION_PATH` when a different checkout layout is
required.

The child repo keeps the R language contributions, runtime wiring, syntax
assets, and bundled `ark` runtime resources. During local test runs it loads
`../vscode-supervisor` as a second development extension when that sibling repo
is present; otherwise the test runner falls back to the declared extension
dependency flow.

`webview/` now contains only the R-specific Monaco support bundle that
`vscode-supervisor` loads into its console and data explorer webviews. Running
`npm run build:webview` rebuilds `webview/dist/rMonacoSupport` locally.

## CI And Release

- `npm run install:binaries` installs the target-platform `ark` runtime into `resources/ark/`.
- `npm run update:ark` replaces the bundled Ark runtime with the highest available release version and records its checksums.
- `.github/workflows/ci.yml` verifies build/tests, packages target VSIX artifacts for branch pushes, and republishes them into a single `CI Pre-release` GitHub prerelease.
- The CI prerelease is recreated from the fixed `ci-latest` tag on each `main`/`master` push so it stays at the top of the Releases page and always carries the newest CI VSIX files.
- `.github/workflows/release.yml` builds tagged target VSIX artifacts, creates a GitHub Release, and publishes to marketplaces when `VSCE_PAT` and `OVSX_PAT` secrets are configured.
- Release runs can also be started manually with `workflow_dispatch`, while tagged pushes matching `v*` remain the default publish trigger.
- The repository should define `VSCE_PAT` for Visual Studio Marketplace publishing and `OVSX_PAT` for Open VSX publishing.
- The CI and release workflows check out the `dev` branch of `Mengzhiyaa/vscode-supervisor` into `.deps/vscode-supervisor` to verify the copied public API and run extension tests. Locally, `npm run verify:supervisor-api` reads `src/api.d.ts` from the current working tree of `../vscode-supervisor` by default.

## Packaging

- Create a VSIX with `npm run vsce:package`.
- Packaging uses `.vscodeignore` to keep compiled output and release metadata
  while excluding source and test artifacts.
