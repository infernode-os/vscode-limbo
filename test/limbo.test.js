'use strict';
// npm test, or: INFERNODE=/path/to/infernode node --test test/*.test.js
// The tests that need an InferNode tree (INFERNODE, else ROOT) and its
// native limbo (built there, or named by LIMBO) are skipped without them.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const limbo = require('../src/limbo');

const ROOT = [process.env.INFERNODE, process.env.ROOT]
	.find((d) => d && fs.existsSync(path.join(d, 'module', 'sys.m')));
const noTree = ROOT ? false : 'no InferNode tree (set INFERNODE)';

test('parseLine: plain error', () => {
	const d = limbo.parseLine("bad.b:9: type clash in 'y' of type string = 'x' of type int");
	assert.deepStrictEqual(d, {
		file: 'bad.b', line: 9, chain: [], severity: 'error',
		message: "type clash in 'y' of type string = 'x' of type int",
	});
});

test('parseLine: warning', () => {
	const d = limbo.parseLine('/a/x.b:12: warning: result of expression not used');
	assert.strictEqual(d.severity, 'warning');
	assert.strictEqual(d.file, '/a/x.b');
	assert.strictEqual(d.line, 12);
	assert.strictEqual(d.message, 'result of expression not used');
});

test('parseLine: error in an included file', () => {
	const d = limbo.parseLine('/r/module/acmewin.m:9: w.b:2: Sys is not declared');
	assert.strictEqual(d.file, '/r/module/acmewin.m');
	assert.strictEqual(d.line, 9);
	assert.deepStrictEqual(d.chain, [{ file: 'w.b', line: 2 }]);
	assert.strictEqual(d.message, 'Sys is not declared');
});

test('parseLine: a Windows path', () => {
	const d = limbo.parseLine('C:\\src\\x.b:3: near ` ; ` : syntax error');
	assert.strictEqual(d.file, 'C:\\src\\x.b');
	assert.strictEqual(d.line, 3);
});

test('parseOutput keeps what it cannot read', () => {
	const r = limbo.parseOutput('x.b:1: oops\ntoo many errors, stopping\n');
	assert.strictEqual(r.diags.length, 1);
	assert.deepStrictEqual(r.other, ['too many errors, stopping']);
});

test('columns: the token a syntax error was near', () => {
	assert.deepStrictEqual(limbo.columns('near ` ; ` : syntax error', '\tz := ;'), [6, 7]);
});

test('columns: the first quoted name, as a word', () => {
	const text = "\tsys->prnt(\"prnt\\n\");";
	assert.deepStrictEqual(limbo.columns("'prnt' is not a member of 'sys' of type Sys", text), [6, 10]);
});

test('columns: the line without indentation', () => {
	assert.deepStrictEqual(limbo.columns('something', '\t\tx = 1;  '), [2, 8]);
});

test('looksLikeLimbo', () => {
	assert.ok(limbo.looksLikeLimbo('Sys: module\n{\n\tPATH: con "$Sys";\n};\n'));
	assert.ok(limbo.looksLikeLimbo('# comment\nimplement Foo;\n'));
	assert.ok(!limbo.looksLikeLimbo('#import <Foundation/Foundation.h>\n@interface Foo : NSObject\n@end\n'));
	assert.ok(!limbo.looksLikeLimbo('function y = f(x)\n  y = x + 1;\nend\n'));
});

test('findRoot finds the tree above a file', { skip: noTree }, () => {
	assert.strictEqual(limbo.findRoot(path.join(ROOT, 'appl', 'cmd', 'cat.b'), '', {}), ROOT);
	assert.strictEqual(limbo.findRoot('/nonexistent/x.b', '', {}), null);
	assert.strictEqual(limbo.findRoot('/nonexistent/x.b', '', { ROOT }), ROOT);
	assert.strictEqual(limbo.findRoot('/x.b', '/nonexistent', { ROOT }), null);
});

test('findCompiler names the host build, else limbo', () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'limbo-root-'));
	try {
		assert.strictEqual(limbo.findCompiler(tmp, '', 'linux', 'x64'), 'limbo');
		assert.strictEqual(limbo.findCompiler(tmp, '', 'win32', 'x64'), 'limbo.exe');
		const bin = path.join(tmp, 'MacOSX', 'arm64', 'bin');
		fs.mkdirSync(bin, { recursive: true });
		fs.writeFileSync(path.join(bin, 'limbo'), '');
		assert.strictEqual(limbo.findCompiler(tmp, '', 'darwin', 'arm64'), path.join(bin, 'limbo'));
		assert.strictEqual(limbo.findCompiler(tmp, '/opt/limbo', 'darwin', 'arm64'), '/opt/limbo');
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

// The real compiler.
const compiler = process.env.LIMBO || (ROOT ? limbo.findCompiler(ROOT, '') : 'limbo');
const haveCompiler = path.isAbsolute(compiler) && fs.existsSync(compiler);
const skip = noTree || (haveCompiler ? false : 'no native limbo built in ' + ROOT + ' (set LIMBO)');

function scratch() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'limbo-vscode-test-'));
}

const GOOD = `implement Hello;
include "sys.m";
	sys: Sys;
include "draw.m";
Hello: module { init: fn(nil: ref Draw->Context, nil: list of string); };
init(nil: ref Draw->Context, nil: list of string)
{
	sys = load Sys Sys->PATH;
	sys->print("hello\\n");
}
`;

test('check: a good file has nothing to say', { skip }, async () => {
	const dir = scratch();
	try {
		const file = path.join(dir, 'hello.b');
		const r = await limbo.check({ file, text: GOOD, compiler, root: ROOT });
		assert.deepStrictEqual(r.diags, []);
		assert.deepStrictEqual(fs.readdirSync(dir), [], 'nothing written beside the file');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('check: errors in the unsaved text, named by the real file', { skip }, async () => {
	const dir = scratch();
	try {
		const file = path.join(dir, 'hello.b');
		fs.writeFileSync(file, GOOD);
		const text = GOOD.replace('sys->print', 'sys->prnt').replace('sys = load', 'x: int = "s";\n\tsys = load');
		const r = await limbo.check({ file, text, compiler, root: ROOT });
		assert.strictEqual(r.diags.length, 2, JSON.stringify(r));
		assert.ok(r.diags.every((d) => d.file === file));
		assert.deepStrictEqual(r.diags.map((d) => d.line), [8, 10]);
		assert.match(r.diags[1].message, /'prnt' is not a member/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('check: an error in an included file, with the include that led there', { skip }, async () => {
	const dir = scratch();
	try {
		fs.writeFileSync(path.join(dir, 'm.m'), 'M: module {\n\tf: fn(): int\n};\n');
		const file = path.join(dir, 'y.b');
		const r = await limbo.check({ file, text: 'implement Y;\ninclude "m.m";\nY: module {};\n', compiler, root: ROOT });
		assert.strictEqual(r.diags.length, 1, JSON.stringify(r));
		assert.strictEqual(r.diags[0].file, path.join(dir, 'm.m'));
		assert.strictEqual(r.diags[0].line, 3);
		assert.deepStrictEqual(r.diags[0].chain, [{ file, line: 2 }]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('check: a module file alone, without its includer\'s modules', { skip }, async () => {
	const dir = scratch();
	try {
		const file = path.join(dir, 'w.m');
		const ok = 'W: module {\n\tPATH: con "/dis/w.dis";\n\tinit: fn(ctxt: ref Draw->Context, s: ref Sys->FD);\n};\n';
		let r = await limbo.check({ file, text: ok, compiler, root: ROOT });
		assert.deepStrictEqual(r.diags, [], 'Draw and Sys not declared is not reported');
		r = await limbo.check({ file, text: ok.replace('fn(ctxt', 'fn(: ctxt'), compiler, root: ROOT });
		assert.ok(r.diags.length >= 1, JSON.stringify(r));
		assert.ok(r.diags.every((d) => d.file === file && d.line === 3), JSON.stringify(r));
		assert.match(r.diags[0].message, /^near ` : ` : syntax error/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('check: every module interface in the tree is clean', { skip }, async () => {
	const dir = path.join(ROOT, 'module');
	const bad = [];
	for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.m') && f !== 'runt.m')) {
		const file = path.join(dir, f);
		const r = await limbo.check({ file, text: fs.readFileSync(file, 'utf8'), compiler, root: ROOT });
		if (r.diags.some((d) => d.severity === 'error'))
			bad.push(f + ': ' + r.diags[0].message);
	}
	assert.deepStrictEqual(bad, []);
});

test('check: no compiler is said, not thrown', async () => {
	const r = await limbo.check({ file: path.join(os.tmpdir(), 'x.b'), text: GOOD, compiler: '/nonexistent/limbo', root: ROOT });
	assert.strictEqual(r.missing, true);
});

// Building and running.

test('disPath: a PATH constant in a .m beside the file (acme)', { skip: noTree }, () => {
	const f = path.join(ROOT, 'appl', 'acme', 'acme.b');
	assert.strictEqual(limbo.disPath(f, fs.readFileSync(f, 'utf8')), '/dis/acme.dis');
});

test('disPath: the mkfile\'s DISBIN when the module has no PATH', { skip: noTree }, () => {
	const f = path.join(ROOT, 'appl', 'cmd', 'cat.b');
	assert.strictEqual(limbo.disPath(f, fs.readFileSync(f, 'utf8')), '/dis/cat.dis');
	const t = path.join(ROOT, 'tests', 'example_test.b');
	assert.strictEqual(limbo.disPath(t, fs.readFileSync(t, 'utf8')), '/dis/tests/example_test.dis');
});

test('disPath: a PATH in the file itself; nothing to go on', () => {
	const dir = scratch();
	try {
		const f = path.join(dir, 'w.b');
		assert.strictEqual(limbo.disPath(f, 'implement W;\nW: module\n{\n\tPATH: con "/dis/x/w.dis";\n};\n'), '/dis/x/w.dis');
		assert.strictEqual(limbo.disPath(f, 'implement W;\nW: module { init: fn(); };\n'), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('buildPlan: mk install beside a mkfile, else compile-limbo.sh', { skip: noTree }, () => {
	const p = limbo.buildPlan(path.join(ROOT, 'appl', 'acme', 'acme.b'), ROOT, '/x/bin/limbo', 'darwin');
	assert.strictEqual(p.command, '/x/bin/mk');
	assert.deepStrictEqual(p.args, ['install']);
	assert.strictEqual(p.cwd, path.join(ROOT, 'appl', 'acme'));
	assert.strictEqual(p.env.ROOT, ROOT);
	assert.ok(p.env.PATH.startsWith('/x/bin' + path.delimiter));
	const dir = scratch();
	try {
		const q = limbo.buildPlan(path.join(dir, 'y.b'), ROOT, 'limbo', 'linux');
		assert.strictEqual(q.command, 'bash');
		assert.strictEqual(q.args[0], path.join(ROOT, 'tools', 'compile-limbo.sh'));
		assert.strictEqual(limbo.buildPlan(path.join(dir, 'y.b'), dir, 'limbo', 'linux'), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('findEmu: the tree\'s emu for this host, or none', () => {
	const dir = scratch();
	try {
		assert.strictEqual(limbo.findEmu(dir, '', 'darwin'), null);
		fs.mkdirSync(path.join(dir, 'emu', 'MacOSX'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'emu', 'MacOSX', 'o.emu'), '');
		assert.strictEqual(limbo.findEmu(dir, '', 'darwin'), path.join(dir, 'emu', 'MacOSX', 'o.emu'));
		assert.strictEqual(limbo.findEmu(dir, '/opt/emu', 'darwin'), '/opt/emu');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// mk in a directory of its own, installing into it, with the tree's rules.
function mkdir(src) {
	const dir = scratch();
	fs.writeFileSync(path.join(dir, 'mkfile'), '<$ROOT/mkconfig\nTARG=hello.dis\nSYSMODULES=sys.m draw.m\nMODULES=\nDISBIN=' + path.join(dir, 'out') + '\n<$ROOT/mkfiles/mkdis\n');
	fs.writeFileSync(path.join(dir, 'hello.b'), src);
	return dir;
}

test('build: mk install with the tree\'s rules, installed and nothing to say', { skip }, async () => {
	const dir = mkdir(GOOD);
	try {
		const plan = limbo.buildPlan(path.join(dir, 'hello.b'), ROOT, compiler);
		let seen = '';
		const r = await limbo.build(plan, (t) => { seen += t; });
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(r.diags, []);
		assert.ok(fs.existsSync(path.join(dir, 'out', 'hello.dis')), r.output);
		assert.strictEqual(seen, r.output);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('build: mk\'s errors resolved to the file', { skip }, async () => {
	const dir = mkdir(GOOD.replace('sys->print', 'sys->prnt'));
	try {
		const r = await limbo.build(limbo.buildPlan(path.join(dir, 'hello.b'), ROOT, compiler));
		assert.notStrictEqual(r.status, 0);
		assert.strictEqual(r.diags.length, 1, r.output);
		assert.strictEqual(r.diags[0].file, path.join(dir, 'hello.b'));
		assert.strictEqual(r.diags[0].line, 9);
		assert.ok(!fs.existsSync(path.join(dir, 'out', 'hello.dis')));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// The Inferno shell and mk.

test('looksLikeInfernoSh: a #! line decides', () => {
	assert.ok(limbo.looksLikeInfernoSh('#!/dis/sh.dis\necho hi\n'));
	assert.ok(limbo.looksLikeInfernoSh('#!/dis/sh -n\nif {~ $x y} {echo}\n'));
	assert.ok(!limbo.looksLikeInfernoSh('#!/bin/sh\nload std\nif {~ $a b} {echo}\n'));
	assert.ok(!limbo.looksLikeInfernoSh('#!/usr/bin/env bash\necho\n'));
});

test('looksLikeInfernoSh: without one, by what each shell writes', () => {
	assert.ok(limbo.looksLikeInfernoSh('# srv\nload std\nfn srv {\n\tif {! ftest -f /net/cs} {ndb/cs}\n}\n'));
	assert.ok(limbo.looksLikeInfernoSh('for i in $list {\n\techo $i >[2] /dev/null\n}\n'));
	assert.ok(!limbo.looksLikeInfernoSh('# build\nif [ -x foo ]; then\n\techo $(uname)\nfi\n'));
	assert.ok(!limbo.looksLikeInfernoSh('# helper\nrun() {\n\tcase $1 in a) ;; esac\n}\n'));
	assert.ok(!limbo.looksLikeInfernoSh('just some words\n'));
});

test('looksLikeInfernoSh: every script in the tree as its #! says', { skip: noTree }, () => {
	const files = require('child_process').execSync('git ls-files "*.sh" lib/sh', { cwd: ROOT }).toString().trim().split('\n');
	const wrong = [];
	for (const f of files) {
		const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
		const sb = /^#!\s*(\S+)/.exec(text);
		if (sb && limbo.looksLikeInfernoSh(text) !== /^\/dis\/sh/.test(sb[1]))
			wrong.push(f);
	}
	assert.deepStrictEqual(wrong, []);
	const inferno = ['lib/sh/srv', 'lib/lucifer/boot.sh', 'tests/brick/tls_client.sh'];
	const host = ['tests/host/xenith_inside.sh', 'tests/host/lucibridge_approval_test.sh'];
	for (const f of inferno)
		assert.ok(limbo.looksLikeInfernoSh(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
	for (const f of host)
		assert.ok(!limbo.looksLikeInfernoSh(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
});

test('infernoPath: below the root from /, elsewhere through /n/local', () => {
	assert.strictEqual(limbo.infernoPath('/r/lib/sh/srv', '/r', 'linux'), '/lib/sh/srv');
	assert.strictEqual(limbo.infernoPath('/home/u/x.sh', '/r', 'darwin'), '/n/local/home/u/x.sh');
	assert.strictEqual(limbo.infernoPath('C:\\r\\tests\\a.sh', 'C:\\r', 'win32'), '/tests/a.sh');
	assert.strictEqual(limbo.infernoPath('C:\\Users\\u\\a.sh', 'C:\\r', 'win32'), '/n/local/Users/u/a.sh');
	assert.strictEqual(limbo.infernoPath('D:\\a.sh', 'C:\\r', 'win32'), null);
});

test('debugEmuArgs: the session keeps -D -c0 and its own root', () => {
	assert.deepStrictEqual(limbo.debugEmuArgs(['-c1', '-g800x600', '-pheap=64m']), ['-g800x600', '-pheap=64m']);
	assert.deepStrictEqual(limbo.debugEmuArgs(['-c', '1', '-r', '/x', '-D', '-C', 'x8r8g8b8']), ['-C', 'x8r8g8b8']);
	assert.deepStrictEqual(limbo.debugEmuArgs(['-r/elsewhere', '', 3, '-s']), ['-s']);
	assert.deepStrictEqual(limbo.debugEmuArgs(undefined), []);
});

test('srcName: the source name limbo records, which breakpoints are matched by', () => {
	assert.strictEqual(limbo.srcName('/t/inf/appl/cmd/cat.b', '/t/inf', 'linux'), '/appl/cmd/cat.b');
	assert.strictEqual(limbo.srcName('/home/u/ex/spiro.b', '/t/inf', 'linux'), '/home/u/ex/spiro.b');
	// limbo takes the root off as a string, as its srcpath() does
	assert.strictEqual(limbo.srcName('/t/inf2/x.b', '/t/inf', 'linux'), '2/x.b');
	assert.strictEqual(limbo.srcName('/t/inf/a/../b.b', '/t/inf/', 'linux'), '/b.b');
});

test('examples compile against the tree, warnings and all', { skip }, async () => {
	const dir = path.join(__dirname, '..', 'examples');
	for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.b'))) {
		const file = path.join(dir, f);
		const r = await limbo.check({ file, text: fs.readFileSync(file, 'utf8'), compiler, root: ROOT });
		assert.deepStrictEqual(r.diags, [], f);
	}
});
