# Limbo for VS Code

Support for Limbo®, the programming language of the Inferno® operating
system and of [InferNode](https://infernode.io), its 64-bit distribution.

**Made by the InferNode project ([infernode.io](https://infernode.io)).**
Its source is [infernode-os/vscode-limbo](https://github.com/infernode-os/vscode-limbo).
Report problems there.

## What it does

- **Highlighting** for `.b` sources and `.m` module interfaces, covering
  every keyword the native compiler knows, radix constants (`16rFF`),
  raw strings, and `\u`/`\U` escapes. Some languages share the `.m`
  suffix (Objective-C, MATLAB, Mathematica). A `.m` file is treated as
  Limbo only when its text is Limbo, i.e. it has `Name: module` or
  `implement Name;`.
- **Errors as you type.** The tree's own native `limbo` compiler checks
  the buffer, so errors show before you save. They land on the token or
  name they are about. An error in an included file shows up in that
  file and also at the `include` line that pulled it in. Checking never
  writes a `.dis` file where the runtime would load it.
- **Run in Inferno** (the ▶ button on a `.b` file). It builds on the
  host, then runs the module in the tree's own `emu`, in an **Inferno**
  terminal inside the editor: the `;` prompt with your login profile, as
  from `o.emu -c1 -r$ROOT sh -l`. The first run starts `emu`, and later
  runs reuse it, picking up the rebuilt module without a restart.
  **Run in Inferno with Arguments…** asks for the arguments, and
  **Open Inferno Terminal** (also under the terminal panel's **+**)
  opens one without running anything. Ctrl-C at the terminal exits
  `emu`.
- **Build and Install** runs `mk install` in the file's directory: the
  tree's own build, with its native tools on the host, as CLAUDE.md
  says. It compiles only what is stale and installs each `.dis` where
  the runtime loads it. Errors go to Problems. With no mkfile it uses
  `tools/compile-limbo.sh`.
- **A `$limbo` problem matcher** for your own tasks (`mk install`, for
  example).
- **Snippets** for a command module, `load`, `alt`, `spawn`, a list
  loop, an exception handler, and a unit test in the `testing.m` style.

## What it needs

An InferNode (or Inferno) tree with its native tools built, and for
running, its emulator and runtime (`./build-macos-sdl3.sh` or your
platform's build script, then `mk install` in `appl`):

```sh
./makemk.sh
export ROOT=$PWD PATH=$PWD/$(uname -s | sed s/Darwin/MacOSX/)/$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')/bin:$PATH
for d in lib9 libbio libmath libmp libsec limbo; do (cd $d && mk install); done
```

[QUICKSTART.md](https://github.com/infernode-os/infernode/blob/master/QUICKSTART.md)
covers the full build. The extension finds the tree as the nearest
directory above the file that holds `module/sys.m`, or through `$ROOT`
or `limbo.root`. It uses the compiler the tree built for this machine,
for example `MacOSX/arm64/bin/limbo` or `Linux/amd64/bin/limbo`.

## Settings

| Setting | Default | |
|---|---|---|
| `limbo.root` | | The Inferno root. Empty: `$ROOT`, then the nearest directory above the file with `module/sys.m`. |
| `limbo.compilerPath` | | The native compiler. Empty: the tree's own build for this host, then `limbo` on `PATH`. |
| `limbo.includePaths` | `[]` | More `include` directories. Searched after the file's own and before `module/`. |
| `limbo.check` | `onType` | `onType`, `onSave` or `off`. |
| `limbo.checkDelay` | `500` | Milliseconds after typing stops before a check. |
| `limbo.warnings` | `true` | Report warnings (`limbo -w`). |
| `limbo.emu.path` | | The emulator. Empty: the tree's own build (`emu/MacOSX/o.emu`, ...). |
| `limbo.emu.args` | `["-c1"]` | Emulator options before `-r<root> sh -l`. `-c0` interprets. |

## Coming next

Debugging through `/prog/n/dbgctl` (breakpoints, stepping and
variables in the editor) is planned. The parts that run inside InferNode will
live in [infernode-os/infernode](https://github.com/infernode-os/infernode);
the editor's side lives here.

## Developing

No npm dependencies. The tests run under plain node. The ones that check
against the real compiler need an InferNode tree with `limbo` built:

```sh
INFERNODE=/path/to/infernode npm test
```

To try the extension, open this folder in VS Code and press F5. CI
builds `limbo` from the InferNode commit pinned in
`.github/workflows/ci.yml`. When Limbo's lexer (`limbo/lex.c`) gains a
keyword or a literal form, update the grammar and move the pin.

## Notices

Inferno® Operating System, originally by Bell Labs (Lucent), then Vita
Nuova Holdings. InferNode is a fork of it by infernode-os.

Inferno and Limbo are registered trademarks of Vita Nuova Holdings
Limited in the USA and other countries. They are used here only to name
the language this extension supports. This extension is not made or
endorsed by Vita Nuova. InferNode™ and its logo are trademarks of Peter
Finn.

MIT licensed. See [LICENSE](LICENSE).
