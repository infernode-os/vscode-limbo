# Changelog

## 0.1.1

- Named "Limbo Language (Inferno)" in the Marketplace, where "Limbo" alone is also themes'; it was "Limbo (InferNode)", which repeated the publisher.

## 0.1.0

- Debugging on a board: a launch with `board` builds here and debugs there; an `attach` takes Progs running there by pid or module. Through the board's `svc/debug`, mounted with your keys.
- An example, `examples/spiro.b`: a spirograph that draws itself, to run, change and debug.
- Debugging a file outside the tree: breakpoints and stack frames are named as the compiler names its source.
- A debugging session's emu takes `limbo.emu.args` (a window size, pool sizes), or a launch entry's `emuArgs`, less `-c` and `-r`.

- A crash (an uncaught exception) stops where it broke, with the error, its stack and variables; continue ends it.

- Hover and watch expressions, conditional breakpoints, hit counts and logpoints, all in the adapter.

- Debugging: breakpoints, stepping, the call stack, variables and threads, in an emu of the session's own (`-D -c0`) serving debugfs(4), driven over 9P. F5 on a `.b` file needs no launch.json.

- The Inferno shell: highlighting, scripts told from the host's by their `#!` line or their text, and Run in Inferno for a script.
- mk: highlighting for mkfiles, mkconfig and `mkfiles/`.

- Run in Inferno: build on the host, then run the module in the tree's emu, in an Inferno terminal in the editor; Open Inferno Terminal, and Inferno in the terminal panel's profiles.
- Build and Install runs `mk install` in the file's directory, the tree's own build; its errors go to Problems.

- Highlighting for Limbo sources (`.b`) and module interfaces (`.m`, taken by content).
- Errors and warnings from the native compiler as you type, on open and on save.
- A `$limbo` problem matcher.
- Snippets.
