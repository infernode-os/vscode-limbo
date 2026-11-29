'use strict';
// The debugger (src/dap.js) driven as VS Code drives it, against a real
// emu and debugfs(4) in an InferNode tree (INFERNODE) whose emu, native
// tools and debugfs are built; skipped without one. The program is the
// tree's tests/debug_target.b, whose lines are found by their MARKs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const limbo = require('../src/limbo');
const { Session, quote, display, truthy, hitmet } = require('../src/dap');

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
	let cursor = 0;	// where the next wait for a stop starts
	const wait = (pred, what, ms = 30000, from = 0, take = false) => new Promise((resolve, reject) => {
		let i = from;
		const timer = setTimeout(() => reject(new Error('waited ' + ms + ' ms for ' + what + '; had: ' +
			JSON.stringify(msgs.slice(-8).map((m) => (m.event || m.command) + (m.body && (m.body.reason || m.body.output) ? ":" + JSON.stringify(m.body.reason || m.body.output) + (m.body.threadId ? "@" + m.body.threadId : "") : ""))))), ms);
		const look = () => {
			for (; i < msgs.length; i++)
				if (pred(msgs[i])) {
					clearTimeout(timer);
					if (take)
						cursor = i + 1;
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
	// stops are taken in order (a wait for the next stop must not find the
	// last); other events are looked for among all that came
	const ev = (event, pred = () => true) => wait((m) => m.type === 'event' && m.event === event && pred(m.body || {}), event, 30000,
		event === 'stopped' ? cursor : 0, event === 'stopped');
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
	fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });	// a fresh clone has none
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

test('display, truthy, hitmet', () => {
	assert.strictEqual(display('[5] "hello"'), 'hello');
	assert.strictEqual(display('42'), '42');
	assert.ok(truthy('1') && truthy('[1] "x"') && truthy('@7f00'));
	assert.ok(!truthy('0') && !truthy('nil') && !truthy('[0] ""'));
	assert.ok(hitmet('3', 3) && hitmet('3', 4) && !hitmet('3', 2));
	assert.ok(hitmet('== 2', 2) && !hitmet('== 2', 3));
	assert.ok(hitmet('% 2', 4) && !hitmet('% 2', 3));
});

// One launch of debug_target.b with breakpoints set as given; the events after.
async function launch(bps, extra = {}) {
	const c = client();
	await c.req('initialize', {});
	const r = await c.req('launch', Object.assign({ program: TARGET, root: ROOT }, extra));
	assert.ok(r.success, r.message);
	await c.ev('initialized');
	await c.req('setBreakpoints', { source: { path: TARGET }, breakpoints: bps });
	await c.req('configurationDone', {});
	return c;
}

test('hover and watch: a name, a field, a global, one not in scope', { skip, timeout: 120000 }, async () => {
	const c = await launch([{ line: mark('sum') }]);
	try {
		const st = await c.ev('stopped', (b) => b.reason === 'breakpoint');
		const fr = (await c.req('stackTrace', { threadId: st.body.threadId })).body.stackFrames;
		let r = await c.req('evaluate', { expression: 'a', frameId: fr[0].id, context: 'hover' });
		assert.strictEqual(r.body.result, '42');
		r = await c.req('evaluate', { expression: 'p.y', frameId: fr[1].id, context: 'watch' });
		assert.strictEqual(r.body.result, '-4');
		r = await c.req('evaluate', { expression: 'p', frameId: fr[1].id, context: 'hover' });
		assert.ok(r.body.variablesReference > 0, 'an adt opens');
		r = await c.req('evaluate', { expression: 'l.tl.hd', frameId: fr[1].id, context: 'watch' });
		assert.strictEqual(r.body.result, '2');
		r = await c.req('evaluate', { expression: 'count', frameId: fr[0].id, context: 'watch' });
		assert.strictEqual(r.body.result, '7', 'a global, from any frame');
		r = await c.req('evaluate', { expression: 'nosuch', frameId: fr[0].id, context: 'hover' });
		assert.strictEqual(r.success, false);
		assert.match(r.message, /not in scope/);
	} finally {
		c.s.dispose();
	}
});

test('a condition that is false does not stop; one that is true does', { skip, timeout: 120000 }, async () => {
	let c = await launch([{ line: mark('sum'), condition: 'a == 41' }]);
	try {
		await c.ev('exited');
		assert.ok(!c.msgs.some((m) => m.event === 'stopped' && m.body.reason === 'breakpoint'), 'never stopped');
	} finally {
		c.s.dispose();
	}
	c = await launch([{ line: mark('sum'), condition: 'a >= 42' }]);
	try {
		await c.ev('stopped', (b) => b.reason === 'breakpoint');
	} finally {
		c.s.dispose();
	}
});

test('a logpoint prints and does not stop; a hit count stops on the hit asked', { skip, timeout: 120000 }, async () => {
	let c = await launch([{ line: mark('sum'), logMessage: 'sum of {a} and {b}' }]);
	try {
		await c.ev('output', (b) => b.output === 'sum of 42 and 1\n');
		await c.ev('exited');
		assert.ok(!c.msgs.some((m) => m.event === 'stopped' && m.body.reason === 'breakpoint'));
	} finally {
		c.s.dispose();
	}
	// sum is called once: a hit count of 2 is never reached
	c = await launch([{ line: mark('sum'), hitCondition: '2' }]);
	try {
		await c.ev('exited');
		assert.ok(!c.msgs.some((m) => m.event === 'stopped' && m.body.reason === 'breakpoint'));
	} finally {
		c.s.dispose();
	}
});

// debugfs holding a broken Prog where it broke is newer than debugfs
const holdsbroken = ready && /held where it broke/.test(fs.readFileSync(path.join(ROOT, 'man', '4', 'debugfs'), 'utf8'));

test('a crash stops where it broke, with why; continue ends it', { skip: skip || (holdsbroken ? false : 'debugfs here does not hold a broken Prog'), timeout: 120000 }, async () => {
	const c = await launch([], { args: ['die'] });
	try {
		const st = await c.ev('stopped', (b) => b.reason === 'exception');
		assert.match(st.body.text, /dereference of nil/);
		const pid = st.body.threadId;
		let r = await c.req('exceptionInfo', { threadId: pid });
		assert.strictEqual(r.body.exceptionId, 'broken');
		assert.match(r.body.description, /dereference of nil/);
		const fr = (await c.req('stackTrace', { threadId: pid })).body.stackFrames;
		assert.strictEqual(fr[0].name, 'init');
		assert.strictEqual(fr[0].line, mark('die'));
		r = await c.req('evaluate', { expression: 'p', frameId: fr[0].id, context: 'hover' });
		assert.strictEqual(r.body.result, 'nil', 'the nil it broke on');
		r = await c.req('evaluate', { expression: 'n', frameId: fr[0].id, context: 'hover' });
		assert.strictEqual(r.body.result, '42');
		r = await c.req('next', { threadId: pid });
		assert.strictEqual(r.success, false, 'a broken Prog is not stepped');
		await c.req('continue', { threadId: pid });
		const ex = await c.ev('exited');
		assert.strictEqual(ex.body.exitCode, 1);
		await c.ev('terminated');
	} finally {
		c.s.dispose();
	}
});

// A module compiled from outside the tree (an example opened from this
// repository, say): limbo records its host path, and breakpoints and
// stack frames are named by it.
test('debugging a module outside the tree', { skip, timeout: 120000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limbo-outside-'));
	const file = path.join(dir, 'outside.b');
	const disdir = path.join(ROOT, 'dis', 'vscode-limbo-test');
	fs.writeFileSync(file, [
		'implement Outside;',
		'include "sys.m";',
		'include "draw.m";',
		'Outside: module',
		'{',
		'	PATH: con "/dis/vscode-limbo-test/outside.dis";',
		'	init: fn(nil: ref Draw->Context, nil: list of string);',
		'};',
		'init(nil: ref Draw->Context, nil: list of string)',
		'{',
		'	n := 0;',
		'	for(i := 0; i < 5; i++)',
		'		n += i;	# line 13',
		'}',
		''].join('\n'));
	const c = client();
	try {
		await c.req('initialize', { adapterID: 'limbo', linesStartAt1: true, columnsStartAt1: true });
		let r = await c.req('launch', { program: file, root: ROOT });
		assert.ok(r.success, r.message);
		await c.ev('initialized');
		r = await c.req('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 13 }] });
		assert.ok(r.success, r.message);
		await c.req('configurationDone', {});
		const st = await c.ev('stopped', (b) => b.reason === 'breakpoint');
		r = await c.req('stackTrace', { threadId: st.body.threadId });
		assert.strictEqual(r.body.stackFrames[0].line, 13);
		assert.strictEqual(r.body.stackFrames[0].source.path, file);
		await c.req('setBreakpoints', { source: { path: file }, breakpoints: [] });
		await c.req('continue', { threadId: st.body.threadId });
		await c.ev('terminated');
	} finally {
		await c.req('disconnect', {}).catch(() => {});
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(disdir, { recursive: true, force: true });
	}
});

// A board: another emu, started -D -c0 with a Prog of its own that wakes
// each second, serving its debugger with svc/debug -A (InferNode's
// svc(8)). The session's own emu mounts it and passes it on.
const boardReady = ready && fs.existsSync(path.join(ROOT, 'dis', 'svc', 'debug'));
const boardSkip = boardReady ? false : (skip || 'this tree has no svc/debug (InferNode #1322)');

async function startBoard() {
	const net = require('net');
	const port = await new Promise((resolve) => {
		const s = net.createServer();
		s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
	});
	const addr = 'tcp!127.0.0.1!' + port;
	fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
	const pidfile = 'tmp/dap-board.' + port;
	const cp = require('child_process');
	const emu = cp.spawn(limbo.findEmu(ROOT, ''), ['-D', '-c0', '-r' + ROOT, '/dis/sh.dis', '-c',
		"load std; {while {} {sleep 1}} & echo $apid > /" + pidfile + "; svc/debug -A '" + addr + "'; sleep 600"],
		{ cwd: ROOT, stdio: 'ignore' });
	for (let i = 0; i < 100; i++) {
		const up = await new Promise((resolve) => {
			const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); });
			s.on('error', () => resolve(false));
		});
		if (up)
			break;
		await new Promise((r) => setTimeout(r, 100));
	}
	const loop = parseInt(fs.readFileSync(path.join(ROOT, pidfile), 'utf8'), 10);
	return { addr, loop, stop: () => { emu.kill(); fs.rmSync(path.join(ROOT, pidfile), { force: true }); } };
}

test('a board: a launch put on it, stopped at a breakpoint there', { skip: boardSkip, timeout: 120000 }, async () => {
	const b = await startBoard();
	const c = client();
	try {
		await c.req('initialize', { adapterID: 'limbo', linesStartAt1: true, columnsStartAt1: true });
		let r = await c.req('launch', { program: TARGET, root: ROOT, board: b.addr, boardAuth: false });
		assert.ok(r.success, r.message);
		await c.ev('initialized');
		assert.ok(c.msgs.some((m) => m.event === 'output' && /put \/dis\/tests\/debug_target\.dis on .* as \/mnt\/debug\/up\/debug_target\.dis/.test(m.body.output)));
		r = await c.req('setBreakpoints', { source: { path: TARGET }, breakpoints: [{ line: mark('sum') }] });
		assert.ok(r.success, r.message);
		await c.req('configurationDone', {});
		const st = await c.ev('stopped', (x) => x.reason === 'breakpoint');
		r = await c.req('stackTrace', { threadId: st.body.threadId });
		assert.strictEqual(r.body.stackFrames[0].name, 'sum');
		assert.strictEqual(r.body.stackFrames[0].line, mark('sum'));
		assert.strictEqual(r.body.stackFrames[0].source.path, TARGET);
		await c.req('setBreakpoints', { source: { path: TARGET }, breakpoints: [] });
		await c.req('continue', { threadId: st.body.threadId });
		await c.ev('terminated');
	} finally {
		c.s.dispose();
		b.stop();
	}
});

test('a board: attach to a Prog running there, by pid and by module', { skip: boardSkip, timeout: 120000 }, async () => {
	const b = await startBoard();
	try {
		for (const how of [{ pid: b.loop }, { module: 'Sh', pid: b.loop }]) {
			const c = client();
			try {
				await c.req('initialize', { adapterID: 'limbo', linesStartAt1: true, columnsStartAt1: true });
				let r = await c.req('attach', Object.assign({ root: ROOT, board: b.addr, boardAuth: false }, how));
				assert.ok(r.success, r.message);
				await c.ev('initialized');
				await c.req('configurationDone', {});
				const st = await c.ev('stopped', (x) => x.reason === 'pause');
				assert.strictEqual(st.body.threadId, b.loop);
				r = await c.req('threads');
				assert.ok(r.body.threads.some((t) => t.id === b.loop));
				r = await c.req('stackTrace', { threadId: b.loop });
				assert.ok(r.body.stackFrames.length > 0);
				assert.ok(/appl\/cmd\/sh\/sh\.b$/.test(r.body.stackFrames[0].source.path), r.body.stackFrames[0].source.path);
				assert.ok((await c.req('disconnect', {})).success);
			} finally {
				c.s.dispose();
			}
		}
		// let go, not killed: a third attach finds it
		const c = client();
		try {
			await c.req('initialize', {});
			const r = await c.req('attach', { root: ROOT, board: b.addr, boardAuth: false, pid: b.loop });
			assert.ok(r.success, 'the Prog was let go, still there: ' + r.message);
		} finally {
			c.s.dispose();
		}
	} finally {
		b.stop();
	}
});

test('a board that is not there: the launch says so', { skip: boardSkip, timeout: 60000 }, async () => {
	const c = client();
	await c.req('initialize', {});
	const r = await c.req('attach', { root: ROOT, board: 'tcp!127.0.0.1!1', boardAuth: false, pid: 1 });
	assert.strictEqual(r.success, false);
	assert.match(r.message, /could not reach the debugger on tcp!127\.0\.0\.1!1: .*can't dial/);
	c.s.dispose();
});

test('a board must be a dial string', { timeout: 10000 }, async () => {
	const c = client();
	await c.req('initialize', {});
	const r = await c.req('attach', { root: ROOT || '/', board: "x; rm -rf /", pid: 1 });
	assert.strictEqual(r.success, false);
	c.s.dispose();
});

// A board serving its debugger with keys (svc/debug -k), as one does by
// default: a session mounts it with the key it is given (mount -k); a
// key from a signer the board does not trust is refused, saying so.
test('a board with keys: a launch through the right key, refused with another', { skip: boardSkip, timeout: 180000 }, async () => {
	const cp = require('child_process');
	const net = require('net');
	const emu = limbo.findEmu(ROOT, '');
	const port = await new Promise((resolve) => {
		const s = net.createServer();
		s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
	});
	const keys = '/tmp/dap-keys.' + port;
	fs.mkdirSync(path.join(ROOT, keys), { recursive: true });
	cp.spawnSync(emu, ['-c1', '-r' + ROOT, '/dis/sh.dis', '-c',
		'load std; user=`{cat /dev/user}; ' +
		'auth/createsignerkey -f ' + keys + '/signer dap-signer; ' +
		"auth/mkauthinfo -k 'key=" + keys + "/signer' $user " + keys + '/default; ' +
		'auth/createsignerkey -f ' + keys + '/othersigner dap-other; ' +
		"auth/mkauthinfo -k 'key=" + keys + "/othersigner' $user " + keys + '/other'],
		{ cwd: ROOT, stdio: 'ignore', timeout: 60000 });
	assert.ok(fs.existsSync(path.join(ROOT, keys, 'default')) && fs.existsSync(path.join(ROOT, keys, 'other')), 'keys made');
	const addr = 'tcp!127.0.0.1!' + port;
	const board = cp.spawn(emu, ['-D', '-c0', '-r' + ROOT, '/dis/sh.dis', '-c',
		"load std; ndb/cs; svc/debug -k " + keys + "/default '" + addr + "'; sleep 600"], { cwd: ROOT, stdio: 'ignore' });
	try {
		for (let i = 0; i < 100; i++) {
			const up = await new Promise((resolve) => {
				const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); });
				s.on('error', () => resolve(false));
			});
			if (up)
				break;
			await new Promise((r) => setTimeout(r, 100));
		}
		// the right key first: a refused exchange holds a place at listen's
		// door until its deadline
		const c = client();
		try {
			await c.req('initialize', { adapterID: 'limbo', linesStartAt1: true });
			let r = await c.req('launch', { program: TARGET, root: ROOT, board: addr, key: keys + '/default' });
			assert.ok(r.success, r.message);
			await c.ev('initialized');
			r = await c.req('setBreakpoints', { source: { path: TARGET }, breakpoints: [{ line: mark('sum') }] });
			await c.req('configurationDone', {});
			const st = await c.ev('stopped', (x) => x.reason === 'breakpoint');
			r = await c.req('stackTrace', { threadId: st.body.threadId });
			assert.strictEqual(r.body.stackFrames[0].name, 'sum');
			await c.req('disconnect', {});
		} finally {
			c.s.dispose();
		}
		const d = client();
		try {
			await d.req('initialize', {});
			const r = await d.req('attach', { root: ROOT, board: addr, key: keys + '/other', pid: 1 });
			assert.strictEqual(r.success, false);
			assert.match(r.message, /could not reach the debugger on .*: .*(auth|refused|failed)/i);
		} finally {
			d.s.dispose();
		}
	} finally {
		board.kill();
		fs.rmSync(path.join(ROOT, keys), { recursive: true, force: true });
	}
});
