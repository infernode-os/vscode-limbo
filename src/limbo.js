'use strict';
// The parts of the extension that do not need VS Code: finding the
// tree and its compiler, running the compiler, and reading what it says.
// test/limbo.test.js runs them under plain node.

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

// Directory names the build uses for the host ($SYSHOST/$OBJTYPE in mkconfig).
const HOSTDIR = {
	darwin: 'MacOSX', linux: 'Linux', win32: 'Nt', freebsd: 'FreeBSD',
	openbsd: 'OpenBSD', netbsd: 'NetBSD', sunos: 'Solaris',
};
const ARCHDIR = { x64: 'amd64', arm64: 'arm64', riscv64: 'riscv64', ia32: '386' };

function isRoot(dir) {
	return dir && fs.existsSync(path.join(dir, 'module', 'sys.m'));
}

// The Inferno root: the setting, else $ROOT, else the nearest directory
// above the file that holds module/sys.m.
function findRoot(file, setting, env) {
	if (setting)
		return isRoot(setting) ? path.resolve(setting) : null;
	if (env && env.ROOT && isRoot(env.ROOT))
		return path.resolve(env.ROOT);
	if (!file)
		return null;
	let dir = path.dirname(path.resolve(file));
	for (;;) {
		if (isRoot(dir))
			return dir;
		const up = path.dirname(dir);
		if (up === dir)
			return null;
		dir = up;
	}
}

// The native compiler: the setting, else the one the tree's build made
// for this host, else `limbo` on PATH. Never dis/limbo.dis (see CLAUDE.md).
function findCompiler(root, setting, platform, arch) {
	if (setting)
		return setting;
	platform = platform || process.platform;
	arch = arch || process.arch;
	const exe = platform === 'win32' ? 'limbo.exe' : 'limbo';
	if (root && HOSTDIR[platform] && ARCHDIR[arch]) {
		const p = path.join(root, HOSTDIR[platform], ARCHDIR[arch], 'bin', exe);
		if (fs.existsSync(p))
			return p;
	}
	return exe;
}

// Does this text look like Limbo? Used for .m files, which other
// languages claim too.
function looksLikeLimbo(text) {
	const head = text.slice(0, 8192);
	return /^\s*implement\s+[A-Za-z_]\w*\s*;/m.test(head) ||
		/^\s*[A-Za-z_]\w*\s*:\s*module\b/m.test(head);
}

// Is this an Inferno shell script? A #! line decides (/dis/sh, or any
// other interpreter for no). Without one, the tree has both kinds under
// .sh, so weigh what only rc-style sh writes (load std, braced blocks
// after if/for/fn, >[2], $#var) against what only a POSIX shell writes
// (then/fi/done/esac, $(...), [[ ]], ;;).
function looksLikeInfernoSh(text) {
	const first = /^#!\s*(\S+)/.exec(text);
	if (first)
		return /^\/dis\/sh(\.dis)?$/.test(first[1]);
	const head = text.slice(0, 16384);
	const count = (re) => (head.match(re) || []).length;
	const inferno = count(/^\s*load\s+std\b/gm) * 3 +
		count(/(?:^|[;{&|])\s*(?:if|while)\s*\{/gm) +
		count(/(?:^|[;{&|])\s*for\s+\w+\s+in\b[^\n]*\{/gm) +
		count(/(?:^|[;{&|])\s*(?:fn|subfn)\s+[\w.-]+\s*\{/gm) +
		count(/[<>]\[\d+(?:=\d*)?\]/g) +
		count(/\$#\w/g) +
		count(/\{\s*~\s/g);
	const posix = count(/(?:^|[;&|\s])(?:then|fi|done|esac|elif)\b/gm) * 2 +
		count(/\$\(/g) + count(/\[\[/g) + count(/;;/g) +
		count(/^\s*(?:function\s+)?[\w-]+\s*\(\)\s*\{/gm) * 2;
	return inferno > 0 && inferno > posix;
}

const LOCATION =/^(.+?):(\d+)(?: \[ [^\]]* \])?: /;
const CHAINED = /^([^\s:]+\.[bm]):(\d+)(?: \[ [^\]]* \])?: /;

// One line of the compiler's stderr: "file:line: message",
// "file:line: warning: message", or for an error in an included file
// "inc.m:3: main.b:2: message" (where, then the include that led there).
function parseLine(line) {
	const m = LOCATION.exec(line);
	if (!m)
		return null;
	const d = { file: m[1], line: parseInt(m[2], 10), chain: [], severity: 'error' };
	let rest = line.slice(m[0].length);
	let c;
	while ((c = CHAINED.exec(rest)) !== null) {
		d.chain.push({ file: c[1], line: parseInt(c[2], 10) });
		rest = rest.slice(c[0].length);
	}
	if (rest.startsWith('warning: ')) {
		d.severity = 'warning';
		rest = rest.slice('warning: '.length);
	}
	d.message = rest;
	return d;
}

function parseOutput(text) {
	const diags = [];
	const other = [];
	for (const line of text.split(/\r?\n/)) {
		if (line === '')
			continue;
		const d = parseLine(line);
		if (d)
			diags.push(d);
		else
			other.push(line);
	}
	return { diags, other };
}

// The columns a diagnostic should underline on its line: the token a
// syntax error was "near", else the first name it quotes, else the line
// without its indentation.
function columns(message, text) {
	let m = /^near ` (.*?) ` :/.exec(message);
	if (m && m[1] !== 'EOF') {
		const i = text.indexOf(m[1]);
		if (i >= 0)
			return [i, i + m[1].length];
	}
	const re = /'([^']+)'/g;
	while ((m = re.exec(message)) !== null) {
		const i = wordIndex(text, m[1]);
		if (i >= 0)
			return [i, i + m[1].length];
	}
	const start = text.length - text.trimStart().length;
	const end = text.trimEnd().length;
	return end > start ? [start, end] : [0, text.length];
}

function wordIndex(text, word) {
	const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const m = new RegExp('(^|[^A-Za-z0-9_])(' + esc + ')(?![A-Za-z0-9_])').exec(text);
	return m ? m.index + m[1].length : text.indexOf(word);
}

// Compile `text` as if it were `file`, without touching the file or
// writing a .dis anywhere the runtime looks. Resolves with the parsed
// diagnostics, each with `file` mapped back to a real path.
//
// A .m file is compiled through a wrapper that includes it. On its own
// it has no implementation module, and it may name modules its includer
// is expected to have included first, so "X is not declared" is not
// reported for it.
function check(opts) {
	const { file, text, compiler, root, includes = [], warnings = true, timeout = 20000 } = opts;
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'limbo-check-'));
	const base = path.basename(file);
	const src = path.join(tmp, base);
	fs.writeFileSync(src, text);
	const isModule = /\.m$/.test(base);
	let target = src;
	if (isModule) {
		target = path.join(tmp, 'LimboCheck_.b');
		fs.writeFileSync(target, 'implement LimboCheck_;\ninclude "' + src.replace(/\\/g, '/') + '";\nLimboCheck_: module {};\n');
	}
	const dir = path.dirname(path.resolve(file));
	const args = ['-e'];
	if (warnings)
		args.push('-w');
	args.push('-I' + dir);
	for (const inc of includes)
		args.push('-I' + inc);
	if (root)
		args.push('-I' + path.join(root, 'module'));
	args.push('-o', path.join(tmp, 'out.dis'), target);

	return new Promise((resolve) => {
		const child = cp.execFile(compiler, args, { cwd: dir, timeout, windowsHide: true },
			(err, stdout, stderr) => {
				fs.rmSync(tmp, { recursive: true, force: true });
				if (err && err.code === 'ENOENT') {
					resolve({ missing: true, diags: [], other: [] });
					return;
				}
				const out = parseOutput(String(stderr) + String(stdout));
				const searched = [dir, ...includes, ...(root ? [path.join(root, 'module')] : [])];
				const real = (f) => {
					if (f === src || f === target || path.basename(f) === base && path.dirname(f) === tmp)
						return path.resolve(file);
					if (path.isAbsolute(f))
						return f;
					for (const d of searched) {
						const p = path.join(d, f);
						if (fs.existsSync(p))
							return p;
					}
					return path.join(dir, f);
				};
				const diags = [];
				for (const d of out.diags) {
					d.file = real(d.file);
					d.chain = d.chain.map((c) => ({ file: real(c.file), line: c.line }))
						.filter((c) => !(isModule && c.file === real(target)));
					if (isModule && /\bis not declared$/.test(d.message))
						continue;
					diags.push(d);
				}
				resolve({
					diags, other: out.other,
					killed: Boolean(err && err.killed),
					status: err ? err.code : 0,
				});
			});
		child.on('error', () => {});
	});
}

// How to build and install the file's module where the runtime loads
// it: `mk install` in its directory, as the tree is built (CLAUDE.md).
// mkfiles/mkdis compiles only what is stale and copies each .dis to the
// mkfile's DISBIN. With no mkfile, tools/compile-limbo.sh, which reads
// the install path from the module's PATH constant. Null when neither.
function buildPlan(file, root, compiler, platform) {
	platform = platform || process.platform;
	const dir = path.dirname(path.resolve(file));
	const bin = path.isAbsolute(compiler) ? path.dirname(compiler) : null;
	const env = Object.assign({}, process.env, { ROOT: root });
	if (bin)
		env.PATH = bin + path.delimiter + (process.env.PATH || '');
	if (fs.existsSync(path.join(dir, 'mkfile'))) {
		const mk = bin ? path.join(bin, platform === 'win32' ? 'mk.exe' : 'mk') : 'mk';
		return { command: mk, args: ['install'], cwd: dir, env, label: 'mk install' };
	}
	const script = path.join(root, 'tools', 'compile-limbo.sh');
	if (platform !== 'win32' && fs.existsSync(script))
		return { command: 'bash', args: [script, path.relative(root, file)], cwd: root, env, label: 'compile-limbo.sh' };
	return null;
}

// The emulator options a debugging session takes from the user's: all
// but the JIT's (-c: debugging needs the interpreter), the root (-r: the
// session's) and -D, which it gives itself. -c and -r take their value
// attached or as the next argument.
function debugEmuArgs(args) {
	const out = [];
	if (!Array.isArray(args))
		return out;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (typeof a !== 'string' || a === '' || a === '-D')
			continue;
		if (a === '-c' || a === '-r') {
			i++;
			continue;
		}
		if (/^-[cr]./.test(a))
			continue;
		out.push(a);
	}
	return out;
}

// Run a plan, passing its output on as it comes. Resolves with its exit
// status, its whole output, and the compiler's diagnostics in it, each
// file resolved against the directory it ran in.
function build(plan, onData) {
	return new Promise((resolve) => {
		let out = '';
		let child;
		try {
			child = cp.spawn(plan.command, plan.args, { cwd: plan.cwd, env: plan.env, windowsHide: true });
		} catch (e) {
			resolve({ status: -1, output: String(e), diags: [], error: e });
			return;
		}
		const take = (b) => {
			const s = String(b);
			out += s;
			if (onData)
				onData(s);
		};
		child.stdout.on('data', take);
		child.stderr.on('data', take);
		child.on('error', (e) => {
			resolve({ status: -1, output: out + String(e), diags: [], error: e });
		});
		child.on('close', (code) => {
			const diags = parseOutput(out).diags.map((d) => {
				d.file = path.resolve(plan.cwd, d.file);
				d.chain = d.chain.map((c) => ({ file: path.resolve(plan.cwd, c.file), line: c.line }));
				return d;
			});
			resolve({ status: code, output: out, diags });
		});
	});
}

// The emulator the tree built for this host: emu/<host>/o.emu.
function findEmu(root, setting, platform) {
	if (setting)
		return setting;
	platform = platform || process.platform;
	if (!root || !HOSTDIR[platform])
		return null;
	const p = path.join(root, 'emu', HOSTDIR[platform], platform === 'win32' ? 'o.emu.exe' : 'o.emu');
	return fs.existsSync(p) ? p : null;
}

// Where, in the Inferno name space, the file's module is installed: its
// module's PATH constant ("/dis/acme.dis"), found in the file or a .m
// beside it; else the mkfile's DISBIN ($ROOT/dis/...) and the file's
// name. Null when neither says.
function disPath(file, text) {
	const impl = /^\s*implement\s+([A-Za-z_]\w*)\s*;/m.exec(text);
	const dir = path.dirname(path.resolve(file));
	if (impl) {
		const decl = new RegExp('(^|\\n)\\s*' + impl[1] + '\\s*:\\s*module\\s*\\{([\\s\\S]*?)\\n\\s*\\}');
		const texts = [text];
		try {
			for (const f of fs.readdirSync(dir))
				if (f.endsWith('.m'))
					texts.push(fs.readFileSync(path.join(dir, f), 'utf8'));
		} catch (e) { /* no directory to read */ }
		for (const t of texts) {
			const m = decl.exec(t);
			const p = m && /\bPATH\s*:\s*con\s*"([^"]+\.dis)"/.exec(m[2]);
			if (p && p[1].startsWith('/'))
				return p[1];
		}
	}
	try {
		const mk = fs.readFileSync(path.join(dir, 'mkfile'), 'utf8');
		const m = /^DISBIN\s*=\s*\$ROOT(\/\S*)?\s*$/m.exec(mk);
		if (m)
			return path.posix.join(m[1] || '/', path.basename(file).replace(/\.b$/, '.dis'));
	} catch (e) { /* no mkfile */ }
	return null;
}

// A host file's name inside Inferno: below the root it is the same path
// from /; elsewhere the login profile's /n/local, the host's root (on
// Windows, C:\ alone). Null when Inferno cannot name it.
function infernoPath(file, root, platform) {
	platform = platform || process.platform;
	const p = platform === 'win32' ? path.win32 : path.posix;
	const abs = p.resolve(file);
	const rel = root ? p.relative(p.resolve(root), abs) : '..';
	if (!rel.startsWith('..') && !p.isAbsolute(rel))
		return '/' + rel.split(p.sep).join('/');
	if (platform !== 'win32')
		return '/n/local' + abs;
	const m = /^[Cc]:\\(.*)$/.exec(abs);
	return m ? '/n/local/' + m[1].split('\\').join('/') : null;
}

// The name a module's .dis and .sbl give its source, which debugfs(4)
// matches breakpoints against: as limbo's srcpath() makes it, the cleaned
// path with the root taken off its front where it begins with it (as a
// string), else the whole host path. On Windows, as infernoPath.
function srcName(file, root, platform) {
	platform = platform || process.platform;
	if (platform === 'win32')
		return infernoPath(file, root, platform);
	const abs = path.posix.resolve(file);
	const r = root ? path.posix.resolve(root) : null;
	if (r && abs.startsWith(r))
		return abs.slice(r.length);
	return abs;
}

module.exports = {
	findRoot, findCompiler, looksLikeLimbo, looksLikeInfernoSh, parseLine, parseOutput, columns, check,
	buildPlan, build, debugEmuArgs, findEmu, disPath, infernoPath, srcName, HOSTDIR, ARCHDIR,
};
