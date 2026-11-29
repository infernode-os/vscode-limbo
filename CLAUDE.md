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
- `syntaxes/limbo.tmLanguage.json` follows the native compiler's lexer
  (`limbo/lex.c` in InferNode: `keywords[]`, `lexnum`, `escchar`). When the
  lexer changes, change the grammar and move `INFERNODE_REF` in
  `.github/workflows/ci.yml`.
- No npm dependencies in the extension. A new one is put to the user.
- Test: `INFERNODE=/path/to/infernode npm test`, with that tree's native
  `limbo` built (`./makemk.sh`, then `mk install` in lib9 libbio libmath
  libmp libsec limbo).
- Branding: made by the InferNode project, with Inferno® and Limbo
  credited as in the README's Notices (InferNode's NOTICE and `wm/about`).
- Release: bump `version` in package.json and CHANGELOG.md, then tag
  `v<version>`.
