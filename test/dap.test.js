'use strict';
// The debugger (src/dap.js) driven as VS Code drives it, against a real
// emu and debugfs(4) in an InferNode tree (INFERNODE) whose emu, native
// tools and debugfs are built; skipped without one. The program is the
// tree's tests/debug_target.b, whose lines are found by their MARKs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const limbo = require('../src/limbo');
const { Session, quote } = require('../src/dap');

const ROOT = [process.env.INFERNODE, process.env.ROOT]
	.find((d) => d && fs.existsSync(path.join(d, 'module', 'sys.m')));
const TARGET = ROOT && path.join(ROOT, 'tests', 'debug_target.b');
const ready = ROOT && limbo.findEmu(ROOT, '') && path.isAbsolute(limbo.findCompiler(ROOT, '')) &&
	fs.existsSync(path.join(ROOT, 'dis', 'debugfs.dis')) && fs.existsSync(TARGET);
const skip = ready ? false : 'no InferNode tree with emu, limbo and debugfs built (set INFERNODE)';

function mark(name) {
	const lines = fs.readFileSync(TARGET, 'utf8').split('\n');
	const i = lines.findIndex((l) => new RegExp('MARK:' + name + '(\\s|$)').test(l));
	assert.ok(i >= 0, 'MARK:' + name);
	return i + 1;
}

// A client: requests answered by their responses, events waited for.
function client() {
	const msgs = [];
	let waiters = [];
	let seq = 1;
	const s = new Session((m) => {
		msgs.push(m);
		const w = waiters;
		waiters = [];
		for (const f of w)
			f();
	});
	const wait = (pred, what, ms = 30000) => new Promise((resolve, reject) => {
		let i = 0;
		const timer = setTimeout(() => reject(new Error('waited ' + ms + ' ms for ' + what + '; had: ' +
			JSON.stringify(msgs.slice(-8).map((m) => m.event || m.command)))), ms);
		const look = () => {
			for (; i < msgs.length; i++)
				if (pred(msgs[i])) {
					clearTimeout(timer);
					resolve(msgs[i++]);
					return;
				}
			waiters.push(look);
		};
		look();
	});
	const req = async (command, args) => {
		const r = { seq: seq++, type: 'request', command, arguments: args };
		const p = wait((m) => m.type === 'response' && m.request_seq === r.seq, command);
		s.handle(r);
		return p;
	};
	const ev = (event, pred = () => true) => wait((m) => m.type === 'event' && m.event === event && pred(m.body || {}), event);
	return { s, req, ev, msgs };
}

test('quote: as Inferno sh reads it', () => {
	assert.strictEqual(quote('/dis/x.dis'), '/dis/x.dis');
	assert.strictEqual(quote('a b'), "'a b'");
	assert.strictEqual(quote("it's"), "'it''s'");
	assert.strictEqual(quote('#x'), "'#x'");
});

test('debugging debug_target.b: breakpoint, stack, variables, steps, threads, exit', { skip, timeout: 120000 }, async () => {
	const c = client();
	try {
		let r = await c.req('initialize', { adapterID: 'limbo', linesStartAt1: true, columnsStartAt1: true });
		assert.ok(r.success && r.body.supportsConfigurationDoneRequest);
		r = await c.req('launch', { program: TARGET, root: ROOT, args: ['spawn'] });
		assert.ok(r.success, r.message);
		await c.ev('initialized');

		// before the program starts its module is not loaded: pending
		r = await c.req('setBreakpoints', { source: { path: TARGET }, breakpoints: [{ line: mark('sum') }, { line: mark('worker') }] });
		assert.ok(r.success, r.message);
		assert.strictEqual(r.body.breakpoints.length, 2);
		assert.strictEqual(r.body.breakpoints[0].verified, false);
		const ids = r.body.breakpoints.map((b) => b.id);
		assert.ok((await c.req('setExceptionBreakpoints', { filters: [] })).success);
		assert.ok((await c.req('configurationDone', {})).success);

		// stopped at sum's breakpoint; the breakpoints then verified
		let st = await c.ev('stopped', (b) => b.reason === 'breakpoint');
		const main = st.body.threadId;
		await c.ev('breakpoint', (b) => b.breakpoint.id === ids[0] && b.breakpoint.verified && b.breakpoint.line === mark('sum'));
		r = await c.req('threads');
		assert.ok(r.body.threads.some((t) => t.id === main), JSON.stringify(r.body));

		// asked for twice at once, as VS Code does: each answer whole
		const [r1, r2] = await Promise.all([c.req('stackTrace', { threadId: main }), c.req('stackTrace', { threadId: main })]);
		assert.strictEqual(r1.body.stackFrames.length, 2, JSON.stringify(r1.body.stackFrames.map((f) => f.name)));
		assert.strictEqual(r2.body.stackFrames.length, 2);
		r = await c.req('stackTrace', { threadId: main });
		const fr = r.body.stackFrames;
		assert.strictEqual(fr[0].name, 'sum');
		assert.strictEqual(fr[0].line, mark('sum'));
		assert.strictEqual(fr[0].source.path, TARGET);
		assert.strictEqual(fr[1].name, 'init');
		assert.strictEqual(fr[1].line, mark('call'));

		// init's locals
		r = await c.req('scopes', { frameId: fr[1].id });
		const names = r.body.scopes.map((s) => s.name);
		assert.deepStrictEqual(names, ['Locals', 'Arguments', 'Module']);
		r = await c.req('variables', { variablesReference: r.body.scopes[0].variablesReference });
		const v = Object.fromEntries(r.body.variables.map((x) => [x.name, x]));
		assert.strictEqual(v.n.value, '42');
		assert.strictEqual(v.n.type, 'int');
		assert.strictEqual(v.s.value, '[5] "hello"');
		assert.strictEqual(v.b.value, '1099511627776');
		assert.ok(v.p.variablesReference > 0, 'a ref adt can be opened');
		r = await c.req('variables', { variablesReference: v.p.variablesReference });
		const p = Object.fromEntries(r.body.variables.map((x) => [x.name, x.value]));
		assert.deepStrictEqual([p.x, p.y], ['3', '-4']);

		// sum's argument, stepping over a line
		r = await c.req('scopes', { frameId: fr[0].id });
		r = await c.req('variables', { variablesReference: r.body.scopes[1].variablesReference });
		assert.strictEqual(r.body.variables.find((x) => x.name === 'a').value, '42');
		assert.ok((await c.req('next', { threadId: main })).success);
		st = await c.ev('stopped', (b) => b.reason === 'step');
		r = await c.req('stackTrace', { threadId: main });
		assert.strictEqual(r.body.stackFrames[0].line, mark('sum') + 1);

		// out, then on to the spawned worker's breakpoint: a new thread
		assert.ok((await c.req('stepOut', { threadId: main })).success);
		await c.ev('stopped', (b) => b.reason === 'step' && b.threadId === main);
		assert.ok((await c.req('continue', { threadId: main })).success);
		const th = await c.ev('thread', (b) => b.reason === 'started' && b.threadId !== main);
		st = await c.ev('stopped', (b) => b.reason === 'breakpoint' && b.threadId === th.body.threadId);
		r = await c.req('stackTrace', { threadId: th.body.threadId });
		assert.strictEqual(r.body.stackFrames[0].name, 'worker');
		assert.strictEqual(r.body.stackFrames[0].line, mark('worker'));
		r = await c.req('threads');
		assert.ok(r.body.threads.length >= 2, JSON.stringify(r.body));

		// on to the end: the program's output, then exited and terminated
		await c.req('setBreakpoints', { source: { path: TARGET }, breakpoints: [] });
		assert.ok((await c.req('continue', { threadId: main })).success);
		await c.ev('output', (b) => b.category === 'stdout' && /42 hello 3 3 1099511627776 2.5 61 glo2/.test(b.output));
		const ex = await c.ev('exited');
		assert.strictEqual(ex.body.exitCode, 0);
		await c.ev('terminated');
	} finally {
		c.s.dispose();
	}
});

test('a build that fails fails the launch, saying where', { skip, timeout: 60000 }, async () => {
	const dir = fs.mkdtempSync(path.join(ROOT, 'tmp', 'dapfail-'));
	try {
		fs.writeFileSync(path.join(dir, 'mkfile'), '<$ROOT/mkconfig\nTARG=bad.dis\nSYSMODULES=sys.m draw.m\nMODULES=\nDISBIN=' + path.join(dir, 'out') + '\n<$ROOT/mkfiles/mkdis\n');
		const prog = path.join(dir, 'bad.b');
		fs.writeFileSync(prog, 'implement Bad;\ninclude "sys.m";\nBad: module { init: fn(); };\ninit() { x := ; }\n');
		const c = client();
		await c.req('initialize', {});
		const r = await c.req('launch', { program: prog, root: ROOT });
		assert.strictEqual(r.success, false);
		assert.match(r.message, /build failed.*bad\.b:4/);
		c.s.dispose();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('stopOnEntry stops before the first instruction; terminate ends it', { skip, timeout: 60000 }, async () => {
	const c = client();
	try {
		await c.req('initialize', {});
		assert.ok((await c.req('launch', { program: TARGET, root: ROOT, stopOnEntry: true })).success);
		await c.ev('initialized');
		await c.req('configurationDone', {});
		const st = await c.ev('stopped', (b) => b.reason === 'entry');
		const r = await c.req('stackTrace', { threadId: st.body.threadId });
		assert.strictEqual(r.body.stackFrames[0].name, 'init');
		assert.ok((await c.req('terminate', {})).success);
		await c.ev('terminated');
	} finally {
		c.s.dispose();
	}
});
