'use strict';
// The debugger: the Debug Adapter Protocol on one side, debugfs(4) on the
// other. A launch builds the program with the tree's mk, starts an emu
// of its own with debugging allowed (-D) and the interpreter (-c0),
// serving debugfs under a random name on a loopback port, and drives a
// session through its files over 9P (ninep.js). No VS Code API here:
// test/dap.test.js runs it under plain node against a real emu.

const cp = require('child_process');
const crypto = require('crypto');
const net = require('net');
const path = require('path');
const fs = require('fs');
const limbo = require('./limbo');
const { Client, OREAD, ORDWR } = require('./ninep');

function freePort() {
	return new Promise((resolve, reject) => {
		const s = net.createServer();
		s.unref();
		s.on('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const p = s.address().port;
			s.close(() => resolve(p));
		});
	});
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

// An argument as Inferno's sh and str->unquoted read it.
function quote(a) {
	return /^[^\s'{}()<>|&;^=$`#"]+$/.test(a) ? a : "'" + a.replace(/'/g, "''") + "'";
}

function unescape(s) {
	return s.replace(/\\([tn\\])/g, (m, c) => (c === 't' ? '\t' : c === 'n' ? '\n' : '\\'));
}

const SCOPES = { locals: 'Locals', args: 'Arguments', module: 'Module' };

class Session {
	// send(message) gives the client a response or event.
	constructor(send) {
		this.send = send;
		this.seq = 1;
		this.bps = new Map();		// inferno file -> Map(line -> id)
		this.nextbp = 1;
		this.refs = new Map();		// variablesReference -> {pid, frame, path}
		this.nextref = 1;
		this.frames = new Map();	// frame id -> {pid, k}
		this.nextframe = 1;
		this.done = false;
		this.verified = new Map();	// bp id -> line it was set at, or 0
		this.bpopts = new Map();	// bp id -> {condition, hitCondition, logMessage, hits}
		this.broken = new Map();	// pid -> the exception it broke with
	}

	event(event, body) {
		this.send({ seq: this.seq++, type: 'event', event, body });
	}

	respond(req, body, err) {
		const r = { seq: this.seq++, type: 'response', request_seq: req.seq, command: req.command, success: !err };
		if (err)
			r.message = String(err.message || err);
		else if (body !== undefined)
			r.body = body;
		this.send(r);
	}

	output(text, category = 'console') {
		this.event('output', { category, output: text });
	}

	// One request from the client.
	async handle(req) {
		const f = this['do_' + req.command];
		if (!f) {
			this.respond(req, undefined, 'not supported: ' + req.command);
			return;
		}
		try {
			const body = await f.call(this, req.arguments || {}, req);
			if (body !== false)
				this.respond(req, body);
		} catch (e) {
			this.respond(req, undefined, e);
		}
	}

	do_initialize() {
		return {
			supportsConfigurationDoneRequest: true,
			supportsTerminateRequest: true,
			supportsEvaluateForHovers: true,
			supportsConditionalBreakpoints: true,
			supportsHitConditionalBreakpoints: true,
			supportsLogPoints: true,
			supportsExceptionInfoRequest: true,
			supportsSingleThreadExecutionRequests: false,
		};
	}

	// The tree, the emulator and the build: what a launch and an attach share.
	setup(a, program) {
		this.root = a.root || (program ? limbo.findRoot(program, '', process.env) : null);
		if (!this.root)
			throw new Error('no Inferno root (a directory holding module/sys.m)' + (program ? ' above ' + program : '') + '; set limbo.root');
		const emu = limbo.findEmu(this.root, a.emu || '');
		if (!emu)
			throw new Error('no emulator built in ' + this.root + ' (emu/<host>/o.emu); build it, or set limbo.emu.path');
		this.board = a.board || '';
		if (this.board && !/^[A-Za-z0-9.:_*-]+![A-Za-z0-9.:_*\[\]-]+!\w+$/.test(this.board))
			throw new Error('board: a dial string, as tcp!host!17020 (svc(8)\'s svc/debug serves one)');
		return emu;
	}

	async do_launch(a, req) {
		this.program = path.resolve(a.program);
		const emu = this.setup(a, this.program);
		this.stopOnEntry = !!a.stopOnEntry;
		this.args = a.args || [];
		const compiler = a.compiler || limbo.findCompiler(this.root, '');

		// build, as the tree does
		const plan = limbo.buildPlan(this.program, this.root, compiler);
		if (!plan)
			throw new Error('nothing knows how ' + path.basename(this.program) + ' is built (no mkfile beside it)');
		this.output(plan.cwd + ': ' + plan.label + '\n');
		const b = await limbo.build(plan, (t) => this.output(t));
		if (b.status !== 0)
			throw new Error('build failed' + (b.diags.length ? ': ' + b.diags[0].file + ':' + b.diags[0].line + ': ' + b.diags[0].message : ''));
		this.dis = limbo.disPath(this.program, fs.readFileSync(this.program, 'utf8'));
		if (!this.dis)
			throw new Error('cannot tell where ' + path.basename(this.program) + ' is installed (no PATH constant, no DISBIN)');

		await this.serve(a, emu);
		this.startpath = this.dis;
		if (this.board) {
			// the module goes to the board, its symbols beside it, as debugfs finds them
			const dis = path.join(this.root, this.dis);
			const sbl = [dis.replace(/\.dis$/, '.sbl'), this.program.replace(/\.b$/, '.sbl')]
				.filter((f) => fs.existsSync(f))
				.sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
			const name = path.basename(this.dis, '.dis');
			await this.c.writeFile(this.top + 'up', name + '.dis', fs.readFileSync(dis));
			if (sbl)
				await this.c.writeFile(this.top + 'up', name + '.sbl', fs.readFileSync(sbl));
			this.startpath = '/mnt/debug/up/' + name + '.dis';
			this.output('put ' + this.dis + ' on ' + this.board + ' as ' + this.startpath + '\n');
		}
		await this.session();
		this.output('debugging ' + this.startpath + (this.board ? ' on ' + this.board : ' in ' + emu + ' -D -c0') + '\n');
		this.respond(req);
		this.event('initialized');
		return false;
	}

	// Debug Progs already running on a board: by pid, or every one
	// running a module (its name, as prog(3)'s status gives it: Httpd).
	async do_attach(a, req) {
		const emu = this.setup(a, a.program ? path.resolve(a.program) : null);
		if (!this.board)
			throw new Error('attach is to a board: set board, the dial string its svc/debug serves');
		await this.serve(a, emu);
		await this.session();
		const want = [].concat(a.pid === undefined || a.pid === '' ? [] : a.pid).map((x) => parseInt(x, 10));
		const pids = [];
		for (const n of await this.c.readDir(this.top + 'prog')) {
			const st = (await this.c.readFile(this.top + 'prog/' + n + '/status').catch(() => '')).trim().split(/\s+/);
			const pid = parseInt(st[0], 10);
			const mod = (st[6] || '').replace(/\[.*$/, '');
			if (want.length ? want.includes(pid) : (a.module && mod === a.module))
				pids.push(pid);
		}
		if (pids.length === 0)
			throw new Error('nothing to attach to on ' + this.board + ': ' + (want.length ? 'no Prog ' + want.join(', ') : a.module ? 'no Prog runs ' + a.module : 'name a pid or a module'));
		for (const pid of pids)
			await this.ctlw('attach ' + pid);
		this.attached = pids;
		this.output('attached to ' + pids.join(', ') + ' on ' + this.board + '\n');
		this.respond(req);
		this.event('initialized');
		return false;
	}

	// An emu of the session's own, serving debugfs on the loopback under a
	// random name: a debugfs of its own (-D -c0), or, for a board, the
	// board's svc/debug mounted in it with listen's keys (or -A) and passed
	// on, in a memfs directory that can be walked through and not listed.
	async serve(a, emu) {
		const secret = crypto.randomBytes(16).toString('hex');
		const port = await freePort();
		const listen = "listen -A 'tcp!127.0.0.1!" + port + "' {export /mnt/debug}";
		let script, eargs;
		if (this.board) {
			const auth = a.boardAuth === false ? '-A ' : a.key ? '-k ' + quote(a.key) + ' ' : '';
			script = "load std; bind -a '#I' /net; memfs /mnt/debug; mkdir /mnt/debug/" + secret +
				'; chmod 111 /mnt/debug; if {mount ' + auth + quote(this.board) + ' /mnt/debug/' + secret +
				'} {' + listen + "} {echo cannot mount the debugger of the board >[1=2]; exit}";
			eargs = limbo.debugEmuArgs(a.emuArgs).concat(['-r' + this.root, '/dis/sh.dis', '-c', script]);
			this.top = secret + '/';
			this.base = secret + '/debug/';
		} else {
			if (!fs.existsSync(path.join(this.root, 'dis', 'debugfs.dis')))
				throw new Error('this tree has no debugfs(4) (dis/debugfs.dis): debugging needs an InferNode with it and emu -D; update the tree and build it');
			script = "bind -a '#I' /net; debugfs -s " + secret + '; ' + listen;
			eargs = ['-D', '-c0'].concat(limbo.debugEmuArgs(a.emuArgs), ['-r' + this.root, '/dis/sh.dis', '-c', script]);
			this.top = secret + '/';
			this.base = secret + '/';
		}
		let said = '';
		this.emu = cp.spawn(emu, eargs, { cwd: this.root, env: Object.assign({}, process.env, { ROOT: this.root }), stdio: ['pipe', 'pipe', 'pipe'] });
		// emu's console is its stdout, where Inferno's errors go too
		this.emu.stdout.on('data', (d) => {
			said += String(d);
			this.output(String(d), 'stdout');
		});
		this.emu.stderr.on('data', (d) => {
			const t = String(d).replace(/^(fs: fsqid: top-bit dev: |sdl3_preinit: ).*\n/mg, '');
			said += t;
			if (t)
				this.output(t, 'stderr');
		});
		this.emu.on('exit', () => this.end());
		this.emu.on('error', (e) => { this.output('emu: ' + e.message + '\n', 'stderr'); this.end(); });

		// connect, waiting for it to listen
		let c;
		for (let i = 0; i < 100 && !this.done; i++) {
			try {
				c = await Client.connect(port);
				break;
			} catch (e) {
				await sleep(100);
			}
		}
		if (!c) {
			// what emu said may still be on its way when it has exited
			const emuproc = this.emu;
			if (emuproc.stdout && !emuproc.stdout.readableEnded)
				await new Promise((r) => { emuproc.stdout.once('end', r); setTimeout(r, 1000); });
		}
		if (!c)
			throw new Error((this.board ? 'could not reach the debugger on ' + this.board : 'emu did not serve debugfs on port ' + port) +
				(said.trim() ? ': ' + said.trim().split('\n').slice(-2).join('; ') : ''));
		this.c = c;
		await c.version();
		await c.attach();
	}

	// A debugfs session: its files, open.
	async session() {
		const c = this.c;
		const clone = await c.walk(c.root, this.base + 'clone');
		await c.open(clone, OREAD);
		this.clone = clone;
		const n = (await c.read(clone, 0, 32)).toString().trim();
		const d = this.base + n + '/';
		this.dir = d;
		this.ctl = await this.openfile(d + 'ctl', ORDWR);
		this.ev = await this.openfile(d + 'event', OREAD);
		this.stk = await this.openfile(d + 'stack', ORDWR);
		this.vars = await this.openfile(d + 'vars', ORDWR);
	}

	async openfile(p, mode) {
		const fid = await this.c.walk(this.c.root, p);
		await this.c.open(fid, mode);
		return fid;
	}

	async ctlw(cmd) {
		await this.c.write(this.ctl, 0, cmd);
	}

	// A query written to stack or vars, and its answer's lines. The
	// client asks for several at once (VS Code asks for a stack as it
	// shows a stop, as a watch or hover does), and a query and its
	// answer share the file: they take turns.
	query(fid, q) {
		const run = async () => {
			await this.c.write(fid, 0, q);
			const t = await this.c.readAll(fid);
			return t.split('\n').filter((l) => l !== '');
		};
		const p = (this.qturn || Promise.resolve()).then(run, run);
		this.qturn = p.catch(() => {});
		return p;
	}

	// A source name from debugfs as a host file: below the root, or the
	// host's own path for a module compiled from outside it (srcName)
	hostpath(f) {
		if (f.startsWith('/n/local/') && process.platform !== 'win32')
			return f.slice('/n/local'.length);
		const in_ = path.join(this.root, f);
		if (process.platform !== 'win32' && !fs.existsSync(in_) && fs.existsSync(f))
			return f;
		return in_;
	}

	async do_setBreakpoints(a) {
		const src = a.source && a.source.path;
		const want = (a.breakpoints || (a.lines || []).map((line) => ({ line }))).map((b) => b.line);
		const file = src ? limbo.srcName(src, this.root) : null;
		if (!file || !this.c)
			return { breakpoints: want.map((line) => ({ verified: false, line, message: 'not under ' + this.root })) };
		const have = this.bps.get(file) || new Map();
		const now = new Map();
		for (const [line, id] of have)
			if (!want.includes(line))
				await this.ctlw('bpt del ' + file + ' ' + line).catch(() => {});
		for (const line of want) {
			if (!have.has(line))
				await this.ctlw('bpt add ' + file + ' ' + line);
			now.set(line, have.get(line) || this.nextbp++);
		}
		for (const b of a.breakpoints || []) {
			const id = now.get(b.line);
			const old = this.bpopts.get(id);
			this.bpopts.set(id, {
				condition: b.condition || '', hitCondition: b.hitCondition || '', logMessage: b.logMessage || '',
				hits: old && old.hitCondition === (b.hitCondition || '') ? old.hits : 0,
			});
		}
		this.bps.set(file, now);
		const set = await this.bptlines();
		return {
			breakpoints: want.map((line) => {
				const at = set.get(file + ' ' + line);
				const id = now.get(line);
				this.verified.set(id, at || 0);
				return at ? { id, verified: true, line: at } : { id, verified: false, line, message: 'its module is not loaded yet' };
			}),
		};
	}

	// "file line" -> the line it was set at, or 0 while pending.
	async bptlines() {
		const m = new Map();
		const t = await this.c.readAll(this.ctl);
		for (const l of t.split('\n')) {
			const w = l.split(' ');
			if (w[0] === 'bpt' && w.length === 4)
				m.set(w[1] + ' ' + w[2], w[3] === 'pending' ? 0 : parseInt(w[3], 10));
		}
		return m;
	}

	// Breakpoints set since they were asked for (their module loaded).
	async refreshbps() {
		const set = await this.bptlines();
		for (const [file, lines] of this.bps)
			for (const [line, id] of lines) {
				const at = set.get(file + ' ' + line) || 0;
				if (at && at !== this.verified.get(id)) {
					this.verified.set(id, at);
					this.event('breakpoint', { reason: 'changed', breakpoint: { id, verified: true, line: at } });
				}
			}
	}

	do_setExceptionBreakpoints() {
		return {};
	}

	async do_configurationDone() {
		if (this.attached) {
			this.main = this.attached[0];
			for (const pid of this.attached)
				this.event('thread', { reason: 'started', threadId: pid });
		} else
			await this.ctlw(['start', this.startpath].concat(this.args).map(quote).join(' '));
		this.events();
		return {};
	}

	async events() {
		while (!this.done) {
			let line;
			try {
				line = (await this.c.read(this.ev, 0, 1024)).toString().trim();
			} catch (e) {
				break;
			}
			if (line)
				await this.onevent(line).catch((e) => this.output('debugfs: ' + e.message + '\n', 'stderr'));
		}
		this.end();
	}

	async onevent(line) {
		const w = line.split(' ');
		const pid = parseInt(w[1], 10);
		switch (w[0]) {
		case 'stopped': {
			const why = w[2];
			if (why === 'entry' && this.main === undefined) {
				this.main = pid;
				this.event('thread', { reason: 'started', threadId: pid });
				if (!this.stopOnEntry) {
					await this.ctlw('cont');
					return;
				}
			}
			this.forget();
			await this.refreshbps().catch(() => {});
			if (why === 'breakpoint' && !(await this.shouldstop(pid))) {
				// a condition not met, a hit count not reached, or a logpoint:
				// every Prog stopped with this one, and goes on with it
				this.forget();
				await this.ctlw('cont');
				return;
			}
			this.event('stopped', { reason: why === 'entry' ? 'entry' : why, threadId: pid, allThreadsStopped: true });
			break;
		}
		case 'new':
			this.event('thread', { reason: 'started', threadId: pid });
			break;
		case 'broken': {
			const msg = w.slice(2).join(' ');
			this.output(pid + ': broken: ' + msg + '\n', 'stderr');
			// debugfs holds a Prog that broke where it broke, to be looked
			// at (procs says broken); one from before that let it go
			// (procs says exited), and then there is nothing to show
			const procs = await this.c.readFile(this.dir + 'procs').catch(() => '');
			if (procs.split('\n').some((l) => l.startsWith(pid + ' broken'))) {
				this.broken.set(pid, msg);
				this.forget();
				this.event('stopped', {
					reason: 'exception', description: 'broken: ' + msg, text: msg,
					threadId: pid, allThreadsStopped: true,
				});
				break;
			}
			this.ended(pid, 1);
			break;
		}
		case 'exited':
			this.ended(pid, this.broken.has(pid) ? 1 : 0);
			break;
		}
	}

	ended(pid, code) {
		this.event('thread', { reason: 'exited', threadId: pid });
		if (pid === this.main) {
			this.event('exited', { exitCode: code });
			this.end();
		}
	}

	do_exceptionInfo(a) {
		const msg = this.broken.get(a.threadId);
		if (msg === undefined)
			throw new Error('thread ' + a.threadId + ' has not broken');
		return { exceptionId: 'broken', description: msg, breakMode: 'unhandled' };
	}

	// References and frames are good only while stopped.
	forget() {
		this.refs.clear();
		this.frames.clear();
	}

	// The breakpoint a Prog stopped at, from its innermost frame.
	async stoppedat(pid) {
		const lines = await this.query(this.stk, String(pid)).catch(() => []);
		if (!lines.length)
			return null;
		const [, , file, line] = lines[0].split('\t');
		const at = parseInt(line, 10);
		const bps = this.bps.get(file);
		if (!bps)
			return null;
		for (const [, id] of bps)
			if (this.verified.get(id) === at)
				return id;
		return null;
	}

	// Whether a stop at a breakpoint is shown: its hit condition reached
	// and its condition true. A logpoint prints and is never shown.
	async shouldstop(pid) {
		const id = await this.stoppedat(pid);
		const o = id && this.bpopts.get(id);
		if (!o)
			return true;
		try {
			if (o.condition && !truthy(await this.eval(pid, 0, o.condition)))
				return false;
		} catch (e) {
			this.output('breakpoint condition ' + JSON.stringify(o.condition) + ': ' + e.message + '\n', 'stderr');
			return true;
		}
		o.hits++;
		if (o.hitCondition && !hitmet(o.hitCondition, o.hits))
			return false;
		if (o.logMessage) {
			this.output(await this.interpolate(pid, o.logMessage) + '\n', 'console');
			return false;
		}
		return true;
	}

	async interpolate(pid, msg) {
		let out = '';
		let i = 0;
		for (const m of msg.matchAll(/\{([^{}]+)\}/g)) {
			out += msg.slice(i, m.index);
			try {
				out += display((await this.lookup(pid, 0, m[1].trim())).value);
			} catch (e) {
				out += '<' + e.message + '>';
			}
			i = m.index + m[0].length;
		}
		return out + msg.slice(i);
	}

	// The variable a path names in a frame: a name among the frame's
	// locals, then its arguments, then the module's globals; then fields
	// (.x), list cells (.hd, .tl) and elements ([2]).
	async lookup(pid, k, expr) {
		const parts = [];
		const re = /^\s*([A-Za-z_][A-Za-z0-9_]*)|^\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)|^\s*\[\s*([0-9]+)\s*\]/;
		let rest = expr;
		while (rest.trim() !== '') {
			const m = re.exec(rest);
			if (!m || (parts.length === 0 && !m[1]) || (parts.length > 0 && m[1]))
				throw new Error('not a variable: ' + expr);
			parts.push(m[1] || m[2] || m[3]);
			rest = rest.slice(m[0].length);
		}
		if (!parts.length)
			throw new Error('nothing to look at');
		const groups = await this.query(this.vars, pid + ' ' + k);
		const order = ['locals', 'args', 'module'];
		let found = null;
		for (const g of order) {
			const gl = groups.find((l) => l.split('\t')[1] === g);
			if (!gl)
				continue;
			const path = [parseInt(gl.split('\t')[0], 10)];
			const kids = await this.query(this.vars, [pid, k].concat(path).join(' '));
			const hit = kids.map((l) => l.split('\t')).find((w) => w[1] === parts[0]);
			if (hit) {
				found = { path: path.concat(parseInt(hit[0], 10)), w: hit };
				break;
			}
		}
		if (!found)
			throw new Error(parts[0] + ' is not in scope');
		for (const name of parts.slice(1)) {
			if (found.w[3] !== '1')
				throw new Error(found.w[1] + ' has no ' + name);
			const kids = await this.query(this.vars, [pid, k].concat(found.path).join(' '));
			const hit = kids.map((l) => l.split('\t')).find((w) => w[1] === name);
			if (!hit)
				throw new Error(found.w[1] + ' has no ' + name);
			found = { path: found.path.concat(parseInt(hit[0], 10)), w: hit };
		}
		const w = found.w;
		return { name: w[1], type: unescape(w[2]), more: w[3] === '1', value: unescape(w.slice(4).join('\t')), path: found.path };
	}

	// A condition: a path, or a path compared with a literal.
	async eval(pid, k, expr) {
		const m = /^(.*?)\s*(==|!=|<=|>=|<|>)\s*(.+)$/.exec(expr);
		if (!m)
			return (await this.lookup(pid, k, expr)).value;
		const left = display((await this.lookup(pid, k, m[1])).value);
		let right = m[3].trim();
		if (/^".*"$/.test(right))
			right = right.slice(1, -1);
		const ln = Number(left), rn = Number(right);
		const num = left !== '' && right !== '' && !isNaN(ln) && !isNaN(rn);
		const a = num ? ln : left, b = num ? rn : right;
		switch (m[2]) {
		case '==': return a === b ? 1 : 0;
		case '!=': return a !== b ? 1 : 0;
		case '<': return a < b ? 1 : 0;
		case '<=': return a <= b ? 1 : 0;
		case '>': return a > b ? 1 : 0;
		case '>=': return a >= b ? 1 : 0;
		}
		return 0;
	}

	async do_evaluate(a) {
		const f = a.frameId !== undefined ? this.frames.get(a.frameId) : null;
		if (!f)
			throw new Error('not stopped');
		const v = await this.lookup(f.pid, f.k, a.expression);
		return {
			result: v.value, type: v.type,
			variablesReference: v.more ? this.ref(f.pid, f.k, v.path) : 0,
		};
	}

	async do_threads() {
		const t = await this.c.readFile(this.dir + 'procs');
		const threads = [];
		for (const l of t.split('\n')) {
			const w = l.split(' ');
			if (w.length < 2 || w[1] === 'exited')
				continue;
			const fn = w[3] && w[3] !== '-' ? w[3] : w[1];
			threads.push({ id: parseInt(w[0], 10), name: w[0] + (parseInt(w[0], 10) === this.main ? ' init' : ' ' + fn) });
		}
		return { threads };
	}

	async do_stackTrace(a) {
		const pid = a.threadId;
		let lines;
		try {
			lines = await this.query(this.stk, String(pid));
		} catch (e) {
			return { stackFrames: [], totalFrames: 0 };
		}
		const stackFrames = lines.map((l) => {
			const [k, fn, file, line, col, mod] = l.split('\t');
			const id = this.nextframe++;
			this.frames.set(id, { pid, k: parseInt(k, 10) });
			const f = { id, name: fn, line: parseInt(line, 10) || 0, column: (parseInt(col, 10) || 0) + 1 };
			if (file && file !== '?')
				f.source = { name: path.basename(file), path: this.hostpath(file) };
			else
				f.presentationHint = 'subtle';
			f.moduleId = mod;
			return f;
		});
		const start = a.startFrame || 0;
		const n = a.levels || stackFrames.length;
		return { stackFrames: stackFrames.slice(start, start + n), totalFrames: stackFrames.length };
	}

	ref(pid, k, p) {
		const r = this.nextref++;
		this.refs.set(r, { pid, k, path: p });
		return r;
	}

	async do_scopes(a) {
		const f = this.frames.get(a.frameId);
		if (!f)
			return { scopes: [] };
		const kids = await this.query(this.vars, f.pid + ' ' + f.k);
		return {
			scopes: kids.map((l) => {
				const [i, name] = l.split('\t');
				return { name: SCOPES[name] || name, variablesReference: this.ref(f.pid, f.k, [parseInt(i, 10)]), expensive: name === 'module' };
			}),
		};
	}

	async do_variables(a) {
		const r = this.refs.get(a.variablesReference);
		if (!r)
			return { variables: [] };
		const kids = await this.query(this.vars, [r.pid, r.k].concat(r.path).join(' '));
		return {
			variables: kids.map((l) => {
				const w = l.split('\t');
				const [i, name, type, more] = w;
				const value = unescape(w.slice(4).join('\t'));
				return {
					name, type: unescape(type), value,
					variablesReference: more === '1' ? this.ref(r.pid, r.k, r.path.concat(parseInt(i, 10))) : 0,
				};
			}),
		};
	}

	async do_continue() {
		this.forget();
		await this.ctlw('cont');
		return { allThreadsContinued: true };
	}

	async do_next(a) {
		this.forget();
		await this.ctlw('next ' + a.threadId);
		return {};
	}

	async do_stepIn(a) {
		this.forget();
		await this.ctlw('step ' + a.threadId);
		return {};
	}

	async do_stepOut(a) {
		this.forget();
		await this.ctlw('out ' + a.threadId);
		return {};
	}

	async do_pause() {
		await this.ctlw('stop');
		return {};
	}

	async do_disconnect() {
		await this.stop();
		return {};
	}

	async do_terminate() {
		await this.stop();
		return {};
	}

	async stop() {
		if (this.c && !this.c.closed)
			await this.ctlw('kill').catch(() => {});
		this.end();
	}

	end() {
		if (this.done)
			return;
		this.done = true;
		if (this.c)
			this.c.close();
		if (this.emu && this.emu.exitCode === null)
			this.emu.kill();
		this.event('terminated');
	}

	dispose() {
		this.end();
	}
}

// A value as a person reads it: a string without debug(2)'s length.
function display(v) {
	const m = /^\[\d+\] "(.*)"$/s.exec(v);
	return m ? m[1] : v;
}

function truthy(v) {
	v = display(String(v)).trim();
	return !(v === '' || v === '0' || v === 'nil' || v === '0.0');
}

// VS Code's hit conditions: "5" or ">= 5" (from the fifth hit), "== 5",
// "> 5", "% 5" (every fifth).
function hitmet(cond, n) {
	const m = /^\s*(>=|<=|==|>|<|%)?\s*(\d+)\s*$/.exec(cond);
	if (!m)
		return true;
	const k = parseInt(m[2], 10);
	switch (m[1] || '>=') {
	case '>=': return n >= k;
	case '<=': return n <= k;
	case '==': return n === k;
	case '>': return n > k;
	case '<': return n < k;
	case '%': return k > 0 && n % k === 0;
	}
	return true;
}

module.exports = { Session, quote, display, truthy, hitmet };
