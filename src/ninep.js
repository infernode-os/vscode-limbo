'use strict';
// A 9P2000 client, enough to use a file tree an InferNode exports: walk,
// open, read, write, clunk, with many requests in flight on one
// connection (a read of an event file waits while others go on). No
// authentication: it is for a tree exported on the loopback, where who
// may reach it is decided otherwise (debugfs(4)'s -s).

const net = require('net');

const T = {
	version: 100, attach: 104, error: 107, flush: 108, walk: 110,
	open: 112, create: 114, read: 116, write: 118, clunk: 120, stat: 124,
};
const NOTAG = 0xffff;
const NOFID = 0xffffffff;
const OREAD = 0, OWRITE = 1, ORDWR = 2, OTRUNC = 16;

class Writer {
	constructor() { this.parts = []; }
	u8(v) { const b = Buffer.alloc(1); b.writeUInt8(v); this.parts.push(b); return this; }
	u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this; }
	u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.parts.push(b); return this; }
	u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); this.parts.push(b); return this; }
	str(s) { const b = Buffer.from(s, 'utf8'); this.u16(b.length); this.parts.push(b); return this; }
	bytes(b) { this.parts.push(b); return this; }
	msg(type, tag) {
		const body = Buffer.concat(this.parts);
		const h = Buffer.alloc(7);
		h.writeUInt32LE(body.length + 7, 0);
		h.writeUInt8(type, 4);
		h.writeUInt16LE(tag, 5);
		return Buffer.concat([h, body]);
	}
}

class Reader {
	constructor(b) { this.b = b; this.o = 0; }
	u8() { return this.b.readUInt8(this.o++); }
	u16() { const v = this.b.readUInt16LE(this.o); this.o += 2; return v; }
	u32() { const v = this.b.readUInt32LE(this.o); this.o += 4; return v; }
	str() { const n = this.u16(); const s = this.b.toString('utf8', this.o, this.o + n); this.o += n; return s; }
	bytes(n) { const s = this.b.subarray(this.o, this.o + n); this.o += n; return s; }
}

class NinepError extends Error {}

class Client {
	constructor(socket) {
		this.sock = socket;
		this.msize = 8192;
		this.tags = new Map();	// tag -> {resolve, reject, type}
		this.nexttag = 1;
		this.nextfid = 1;
		this.buf = Buffer.alloc(0);
		this.closed = null;
		socket.on('data', (d) => this.input(d));
		const gone = (why) => {
			if (this.closed)
				return;
			this.closed = why || 'connection closed';
			for (const t of this.tags.values())
				t.reject(new NinepError(this.closed));
			this.tags.clear();
		};
		socket.on('close', () => gone());
		socket.on('error', (e) => gone(String(e.message || e)));
	}

	static connect(port, host = '127.0.0.1') {
		return new Promise((resolve, reject) => {
			const s = net.connect({ port, host }, () => {
				s.removeListener('error', reject);
				resolve(new Client(s));
			});
			s.once('error', reject);
		});
	}

	input(d) {
		this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
		while (this.buf.length >= 4) {
			const size = this.buf.readUInt32LE(0);
			if (this.buf.length < size)
				break;
			const m = this.buf.subarray(0, size);
			this.buf = this.buf.subarray(size);
			const type = m.readUInt8(4);
			const tag = m.readUInt16LE(5);
			const t = this.tags.get(tag);
			if (!t)
				continue;
			this.tags.delete(tag);
			const r = new Reader(m.subarray(7));
			if (type === T.error)
				t.reject(new NinepError(r.str()));
			else if (type !== t.type + 1)
				t.reject(new NinepError('9P: reply type ' + type + ' to ' + t.type));
			else
				t.resolve(r);
		}
	}

	rpc(type, w, tag) {
		if (this.closed)
			return Promise.reject(new NinepError(this.closed));
		if (tag === undefined) {
			do
				tag = this.nexttag = (this.nexttag % 0xfffe) + 1;
			while (this.tags.has(tag));
		}
		return new Promise((resolve, reject) => {
			this.tags.set(tag, { resolve, reject, type });
			this.sock.write(w.msg(type, tag));
		});
	}

	async version(msize = 65536) {
		const r = await this.rpc(T.version, new Writer().u32(msize).str('9P2000'), NOTAG);
		const m = r.u32();
		const v = r.str();
		if (v !== '9P2000')
			throw new NinepError('9P version ' + v);
		this.msize = Math.min(m, msize);
	}

	async attach(uname = 'none', aname = '') {
		const fid = this.nextfid++;
		await this.rpc(T.attach, new Writer().u32(fid).u32(NOFID).str(uname).str(aname));
		this.root = fid;
		return fid;
	}

	// A new fid for path (names separated by /), walked from fid.
	async walk(fid, path) {
		const names = path.split('/').filter((s) => s !== '' && s !== '.');
		const nfid = this.nextfid++;
		for (let i = 0; i === 0 || i < names.length; i += 16) {
			const part = names.slice(i, i + 16);
			const w = new Writer().u32(i === 0 ? fid : nfid).u32(nfid).u16(part.length);
			for (const n of part)
				w.str(n);
			const r = await this.rpc(T.walk, w);
			if (r.u16() !== part.length) {
				if (i > 0)
					await this.clunk(nfid).catch(() => {});
				throw new NinepError(path + ': file does not exist');
			}
		}
		return nfid;
	}

	async open(fid, mode) {
		const r = await this.rpc(T.open, new Writer().u32(fid).u8(mode));
		r.bytes(13);
		return r.u32();	// iounit
	}

	async read(fid, offset, count) {
		count = Math.min(count, this.msize - 24);
		const r = await this.rpc(T.read, new Writer().u32(fid).u64(offset).u32(count));
		const n = r.u32();
		return Buffer.from(r.bytes(n));
	}

	async write(fid, offset, data) {
		if (typeof data === 'string')
			data = Buffer.from(data, 'utf8');
		let done = 0;
		while (done < data.length || data.length === 0) {
			const part = data.subarray(done, done + this.msize - 24);
			const r = await this.rpc(T.write, new Writer().u32(fid).u64(offset + done).u32(part.length).bytes(part));
			const n = r.u32();
			if (data.length === 0)
				return 0;
			if (n <= 0)
				throw new NinepError('short write');
			done += n;
		}
		return done;
	}

	// A file made in the directory fid names, fid then open on it.
	async create(fid, name, perm, mode) {
		await this.rpc(T.create, new Writer().u32(fid).str(name).u32(perm).u8(mode));
	}

	// A directory's entries' names, by path from the root.
	async readDir(path) {
		const fid = await this.walk(this.root, path);
		try {
			await this.open(fid, OREAD);
			const names = [];
			let off = 0;
			for (;;) {
				const b = await this.read(fid, off, this.msize - 24);
				if (b.length === 0)
					break;
				off += b.length;
				for (let i = 0; i + 2 <= b.length;) {
					const size = b.readUInt16LE(i);
					const r = new Reader(b.subarray(i + 2, i + 2 + size));
					r.bytes(2 + 4 + 13 + 4 + 4 + 4 + 8);	// type dev qid mode atime mtime length
					names.push(r.str());
					i += 2 + size;
				}
			}
			return names;
		} finally {
			this.clunk(fid).catch(() => {});
		}
	}

	// A file's whole contents put at path (made, or truncated).
	async writeFile(dir, name, data) {
		let fid;
		try {
			fid = await this.walk(this.root, dir + '/' + name);
			await this.open(fid, OWRITE | OTRUNC);
		} catch (e) {
			if (fid !== undefined)
				await this.clunk(fid).catch(() => {});
			fid = await this.walk(this.root, dir);
			await this.create(fid, name, 0o644, OWRITE | OTRUNC);
		}
		try {
			await this.write(fid, 0, data);
		} finally {
			this.clunk(fid).catch(() => {});
		}
	}

	clunk(fid) {
		return this.rpc(T.clunk, new Writer().u32(fid));
	}

	// Everything from offset 0 to the end, as text.
	async readAll(fid) {
		const parts = [];
		let off = 0;
		for (;;) {
			const b = await this.read(fid, off, this.msize - 24);
			if (b.length === 0)
				break;
			parts.push(b);
			off += b.length;
		}
		return Buffer.concat(parts).toString('utf8');
	}

	// A file's whole text, by path from the root.
	async readFile(path) {
		const fid = await this.walk(this.root, path);
		try {
			await this.open(fid, OREAD);
			return await this.readAll(fid);
		} finally {
			this.clunk(fid).catch(() => {});
		}
	}

	close() {
		this.sock.destroy();
	}
}

module.exports = { Client, NinepError, OREAD, OWRITE, ORDWR, OTRUNC };
