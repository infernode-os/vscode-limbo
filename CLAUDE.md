# vscode-limbo

The VS Code extension for Limbo, from the InferNode project
(infernode.io). It began as `editors/vscode` in
[infernode-os/infernode](https://github.com/infernode-os/infernode); this
repository's history starts there.

- `src/limbo.js` holds everything that does not need VS Code: finding
  the tree and its compiler, running `limbo`, reading its errors.
  `test/limbo.test.js` tests it under plain node. Keep the VS Code API out
  of it.
- `src/extension.js` is the VS Code half.
- `src/dap.js` is the debugger: the Debug Adapter Protocol on one side,
  debugfs(4) on the other, run inside the extension host (no adapter
  process, no npm package). `src/ninep.js` is a 9P2000 client for it.
  Neither uses the VS Code API; `test/dap.test.js` drives a real emu
  (it needs the tree's `emu` and `debugfs` built, and an emu that takes
  `-D`; it skips otherwise). CI builds the pinned tree headless
  (`build-linux-amd64.sh headless`) and fails if emu or debugfs is
  missing, so there they run. The board tests also need the tree's
  `svc/debug` (svc(8)); they skip without it. A board session's emu
  is a relay: the board's export mounted (`mount -k`, or `-A`) in a
  memfs directory of mode 0111, under a random name, and exported on
  the loopback, so the rest of the adapter is the same either way.
- `syntaxes/limbo.tmLanguage.json` follows the native compiler's lexer
  (`limbo/lex.c` in InferNode: `keywords[]`, `lexnum`, `escchar`). When the
  lexer changes, change the grammar and move `INFERNODE_REF` in
  `.github/workflows/ci.yml`.
- `syntaxes/inferno-sh.tmLanguage.json` follows sh(1) and sh-std(1);
  `syntaxes/mk.tmLanguage.json` follows mk(1). mk recipes are not handed
  to another shell's grammar (they may be sh or rc, and a multi-line
  construct of one leaks across lines in the other).
- Which `.sh` is Inferno's is `looksLikeInfernoSh` in `src/limbo.js`;
  the test holds every script in the InferNode tree to its `#!` line.
- Before changing a grammar, run it over the tree with VS Code's own
  engine (`vscode-textmate` and `vscode-oniguruma`, outside this
  repository: they are not its dependencies) and check that no file
  ends inside an open region.
- No npm dependencies in the extension. A new one is put to the user.
- Test: `INFERNODE=/path/to/infernode npm test`, with that tree's native
  `limbo` built (`./makemk.sh`, then `mk install` in lib9 libbio libmath
  libmp libsec limbo).
- Branding: made by the InferNode project, with Inferno® and Limbo
  credited as in the README's Notices (InferNode's NOTICE and `wm/about`).
- Release: write the version's `## <version>` section in CHANGELOG.md
  and merge it; then Actions > Release > Run workflow with the version.
  It sets package.json's version, commits and tags `v<version>` on main,
  calls ci.yml on the tag, which tests and packages it, and publishes the
  package itself: to the Visual Studio Marketplace by trusted publishing
  (`vsce publish --oidc`; the Marketplace policy names `release.yml`, so
  publishing stays in that file) and to Open VSX (`OVSX_PAT`). "check"
  makes the Marketplace's token exchange and checks `OVSX_PAT`, releasing
  nothing. A tag pushed by hand is tested and packaged, not published. `canary.yml` tests against InferNode's
  master nightly and keeps an issue labelled `canary` open while that
  fails.
