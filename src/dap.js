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
			supportsSingleThreadExecutionRequests: false,
		};
	}

	async do_launch(a, req) {
		this.program = path.resolve(a.program);
		this.root = a.root || limbo.findRoot(this.program, '', process.env);
		if (!this.root)
			throw new Error('no Inferno root (a directory holding module/sys.m) above ' + this.program + '; set limbo.root');
		this.stopOnEntry = !!a.stopOnEntry;
		this.args = a.args || [];
		const compiler = a.compiler || limbo.findCompiler(this.root, '');
		const emu = limbo.findEmu(this.root, a.emu || '');
		if (!emu)
			throw new Error('no emulator built in ' + this.root + ' (emu/<host>/o.emu); build it, or set limbo.emu.path');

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

		// an emu of the session's own, serving debugfs on the loopback
		const secret = crypto.randomBytes(16).toString('hex');
		const port = await freePort();
		const script = "bind -a '#I' /net; debugfs -s " + secret +
			"; listen -A 'tcp!127.0.0.1!" + port + "' {export /mnt/debug}";
		const eargs = ['-D', '-c0', '-r' + this.root, '/dis/sh.dis', '-c', script];
		this.emu = cp.spawn(emu, eargs, { cwd: this.root, env: Object.assign({}, process.env, { ROOT: this.root }), stdio: ['pipe', 'pipe', 'pipe'] });
		this.emu.stdout.on('data', (d) => this.output(String(d), 'stdout'));
		this.emu.stderr.on('data', (d) => {
			const t = String(d).replace(/^fs: fsqid: top-bit dev: .*\n/m, '');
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
		if (!c)
			throw new Error('emu did not serve debugfs on port ' + port);
		this.c = c;
		await c.version();
		await c.attach();
		const clone = await c.walk(c.root, secret + '/clone');
		await c.open(clone, OREAD);
		this.clone = clone;
		const n = (await c.read(clone, 0, 32)).toString().trim();
		const d = secret + '/' + n + '/';
		this.dir = d;
		this.ctl = await this.openfile(d + 'ctl', ORDWR);
		this.ev = await this.openfile(d + 'event', OREAD);
		this.stk = await this.openfile(d + 'stack', ORDWR);
		this.vars = await this.openfile(d + 'vars', ORDWR);
		this.output('debugging ' + this.dis + ' in ' + emu + ' -D -c0\n');
		this.respond(req);
		this.event('initialized');
		return false;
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

	hostpath(f) {
		if (f.startsWith('/n/local/') && process.platform !== 'win32')
			return f.slice('/n/local'.length);
		return path.join(this.root, f);
	}

	async do_setBreakpoints(a) {
		const src = a.source && a.source.path;
		const want = (a.breakpoints || (a.lines || []).map((line) => ({ line }))).map((b) => b.line);
		const file = src ? limbo.infernoPath(src, this.root) : null;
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
		await this.ctlw(['start', this.dis].concat(this.args).map(quote).join(' '));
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
			this.event('stopped', { reason: why === 'entry' ? 'entry' : why, threadId: pid, allThreadsStopped: true });
			break;
		}
		case 'new':
			this.event('thread', { reason: 'started', threadId: pid });
			break;
		case 'exited':
		case 'broken':
			if (w[0] === 'broken')
				this.output(pid + ': broken: ' + w.slice(2).join(' ') + '\n', 'stderr');
			this.event('thread', { reason: 'exited', threadId: pid });
			if (pid === this.main) {
				this.event('exited', { exitCode: w[0] === 'broken' ? 1 : 0 });
				this.end();
			}
			break;
		}
	}

	// References and frames are good only while stopped.
	forget() {
		this.refs.clear();
		this.frames.clear();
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

module.exports = { Session, quote };
