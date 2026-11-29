'use strict';
// Limbo for VS Code, from the InferNode project (https://infernode.io).
// Checks each Limbo file with the native compiler as it is edited and
// saved; builds on the host with the tree's mk, and runs in the tree's
// emu, in a terminal of its own.

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const limbo = require('./limbo');
const dap = require('./dap');

let collection;
let output;
// For each checked document, the diagnostics it produced, by the file
// they belong to: a check of a.b can report errors in an included b.m.
const produced = new Map();   // source uri string -> Map(target uri string -> Diagnostic[])
const timers = new Map();
const running = new Map();    // source uri string -> generation
let warnedMissing = false;
let warnedRoot = false;

function config(uri) {
	return vscode.workspace.getConfiguration('limbo', uri);
}

function expand(p, uri) {
	if (!p)
		return p;
	const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
	return p.replace(/\$\{workspaceFolder\}/g, folder ? folder.uri.fsPath : '')
		.replace(/^~(?=$|[\\/])/, require('os').homedir());
}

function settings(doc) {
	const c = config(doc.uri);
	const root = limbo.findRoot(doc.fileName, expand(c.get('root'), doc.uri), process.env);
	return {
		root,
		compiler: limbo.findCompiler(root, expand(c.get('compilerPath'), doc.uri)),
		includes: (c.get('includePaths') || []).map((p) => expand(p, doc.uri)),
		warnings: c.get('warnings'),
	};
}

function isLimbo(doc) {
	return doc.languageId === 'limbo' && doc.uri.scheme === 'file';
}

// .m is Objective-C, MATLAB and Mathematica too; take a .m file only
// when its text is Limbo.
// .m is Objective-C, MATLAB and Mathematica too, and .sh holds the
// host's scripts as well as Inferno's: take a file only when its text
// says which it is.
async function sniff(doc) {
	if (doc.uri.scheme !== 'file' || doc.languageId === 'limbo' || doc.languageId === 'inferno-sh')
		return;
	const text = doc.getText();
	if (/\.[bm]$/.test(doc.fileName)) {
		if (limbo.looksLikeLimbo(text))
			await vscode.languages.setTextDocumentLanguage(doc, 'limbo');
		return;
	}
	const sh = doc.languageId === 'shellscript' || /\.(sh|rc)$/.test(doc.fileName);
	const plain = doc.languageId === 'plaintext' && !/\.[^\\/]*$/.test(path.basename(doc.fileName));
	if ((sh || plain) && limbo.looksLikeInfernoSh(text))
		await vscode.languages.setTextDocumentLanguage(doc, 'inferno-sh');
}

function publish(source, byTarget) {
	const key = source.toString();
	const before = produced.get(key);
	if (byTarget)
		produced.set(key, byTarget);
	else
		produced.delete(key);
	const targets = new Set([...(before ? before.keys() : []), ...(byTarget ? byTarget.keys() : [])]);
	for (const t of targets) {
		const all = [];
		for (const m of produced.values())
			if (m.has(t))
				all.push(...m.get(t));
		collection.set(vscode.Uri.parse(t), all);
	}
}

function lineRange(lines, n, message) {
	const i = Math.max(0, Math.min(n - 1, lines.length - 1));
	const text = lines[i] || '';
	const [a, b] = limbo.columns(message, text);
	return new vscode.Range(i, a, i, b);
}

function linesOf(file, doc) {
	if (doc && path.resolve(file) === path.resolve(doc.fileName))
		return doc.getText().split(/\r?\n/);
	const open = vscode.workspace.textDocuments.find((d) => path.resolve(d.fileName) === path.resolve(file));
	if (open)
		return open.getText().split(/\r?\n/);
	try {
		return fs.readFileSync(file, 'utf8').split(/\r?\n/);
	} catch (e) {
		return [];
	}
}

async function check(doc) {
	if (!isLimbo(doc))
		return;
	const key = doc.uri.toString();
	const gen = (running.get(key) || 0) + 1;
	running.set(key, gen);
	const s = settings(doc);
	if (!s.root && !warnedRoot && !config(doc.uri).get('root')) {
		warnedRoot = true;
		output.appendLine('No Inferno root found above ' + doc.fileName +
			' (a directory holding module/sys.m); system includes such as "sys.m" will not be found. Set limbo.root.');
	}
	const r = await limbo.check({
		file: doc.fileName, text: doc.getText(), compiler: s.compiler,
		root: s.root, includes: s.includes, warnings: s.warnings,
	});
	if (running.get(key) !== gen || doc.isClosed)
		return;
	if (r.missing) {
		publish(doc.uri, null);
		if (!warnedMissing) {
			warnedMissing = true;
			const pick = await vscode.window.showWarningMessage(
				'Limbo: no compiler found (' + s.compiler + '). Build InferNode\'s native tools, or set limbo.compilerPath.',
				'Open Settings', 'How to build');
			if (pick === 'Open Settings')
				vscode.commands.executeCommand('workbench.action.openSettings', 'limbo.compilerPath');
			else if (pick === 'How to build')
				vscode.env.openExternal(vscode.Uri.parse('https://github.com/infernode-os/infernode/blob/master/QUICKSTART.md'));
		}
		return;
	}
	for (const l of r.other)
		output.appendLine(l);
	if (r.killed)
		output.appendLine('limbo timed out on ' + doc.fileName);

	const byTarget = new Map();
	const add = (file, diag) => {
		const t = vscode.Uri.file(file).toString();
		if (!byTarget.has(t))
			byTarget.set(t, []);
		byTarget.get(t).push(diag);
	};
	const self = path.resolve(doc.fileName);
	for (const d of r.diags) {
		const sev = d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
		const where = new vscode.Diagnostic(lineRange(linesOf(d.file, doc), d.line, d.message), d.message, sev);
		where.source = 'limbo';
		add(d.file, where);
		if (path.resolve(d.file) !== self) {
			// An error in an included file: say so at the include in this one.
			const inc = d.chain.find((c) => path.resolve(c.file) === self);
			const line = inc ? inc.line : 1;
			const here = new vscode.Diagnostic(
				lineRange(linesOf(self, doc), line, ''),
				'in ' + path.basename(d.file) + ':' + d.line + ': ' + d.message, sev);
			here.source = 'limbo';
			here.relatedInformation = [new vscode.DiagnosticRelatedInformation(
				new vscode.Location(vscode.Uri.file(d.file), where.range), d.message)];
			add(self, here);
		}
	}
	if (!byTarget.has(doc.uri.toString()))
		byTarget.set(doc.uri.toString(), []);
	publish(doc.uri, byTarget);
	buildDiags.delete(doc.uri);
}

function schedule(doc, delay) {
	if (!isLimbo(doc))
		return;
	const key = doc.uri.toString();
	clearTimeout(timers.get(key));
	timers.set(key, setTimeout(() => {
		timers.delete(key);
		check(doc).catch((e) => output.appendLine(String(e && e.stack || e)));
	}, delay));
}

// Build: `mk install` in the file's directory (limbo.buildPlan), on
// the host, with the tree's native tools, never inside Inferno. Its
// output goes to a terminal of its own and its errors to Problems.
let buildDiags;

function buildTask(doc, s, then) {
	const plan = limbo.buildPlan(doc.fileName, s.root, s.compiler);
	if (!plan)
		return null;
	const write = new vscode.EventEmitter();
	const close = new vscode.EventEmitter();
	const exec = new vscode.CustomExecution(async () => ({
		onDidWrite: write.event,
		onDidClose: close.event,
		open: async () => {
			write.fire('\x1b[2m' + plan.cwd + ': ' + plan.label + '\x1b[0m\r\n');
			const r = await limbo.build(plan, (t) => write.fire(t.replace(/\r?\n/g, '\r\n')));
			buildDiags.clear();
			const by = new Map();
			for (const d of r.diags) {
				const sev = d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
				const diag = new vscode.Diagnostic(lineRange(linesOf(d.file), d.line, d.message), d.message, sev);
				diag.source = 'mk';
				if (!by.has(d.file))
					by.set(d.file, []);
				by.get(d.file).push(diag);
			}
			for (const [f, ds] of by)
				buildDiags.set(vscode.Uri.file(f), ds);
			if (r.error && r.error.code === 'ENOENT')
				write.fire('\r\n' + plan.command + ' not found: build the tree\'s native tools (./makemk.sh), or set limbo.compilerPath\r\n');
			const ok = r.status === 0;
			write.fire(ok ? '\x1b[32mdone\x1b[0m\r\n' : '\x1b[31mfailed (' + r.status + ')\x1b[0m\r\n');
			close.fire(r.status === -1 ? 1 : r.status);
			if (ok && then)
				then();
		},
		close: () => {},
	}));
	return new vscode.Task(
		{ type: 'limbo', command: 'install', file: path.relative(s.root, doc.fileName) },
		vscode.workspace.getWorkspaceFolder(doc.uri) || vscode.TaskScope.Workspace,
		plan.label + ' (' + path.basename(plan.cwd) + ')', 'limbo', exec);
}

async function activeLimbo() {
	const ed = vscode.window.activeTextEditor;
	if (!ed || !isLimbo(ed.document) || !/\.b$/.test(ed.document.fileName)) {
		vscode.window.showInformationMessage('Limbo: open a .b file first.');
		return null;
	}
	if (ed.document.isDirty)
		await ed.document.save();
	const s = settings(ed.document);
	if (!s.root) {
		vscode.window.showWarningMessage('Limbo: no Inferno root found above this file; set limbo.root.');
		return null;
	}
	return { doc: ed.document, s };
}

async function install(then) {
	const a = await activeLimbo();
	if (!a)
		return;
	const task = buildTask(a.doc, a.s, then && (() => then(a)));
	if (!task) {
		vscode.window.showWarningMessage('Limbo: no mkfile beside ' + path.basename(a.doc.fileName) + ' and no tools/compile-limbo.sh; nothing knows where it installs.');
		return;
	}
	vscode.tasks.executeTask(task);
}

// Inferno: the tree's emu in a terminal, `sh -l` at its console. Run
// builds the file on the host, then types its module's path there.
let inferno;

// With `first`, emu starts running it (`sh -l -c 'first; sh -i'`): text
// typed into a terminal while emu is still starting is lost.
function startInferno(root, first) {
	if (inferno && inferno.exitStatus === undefined)
		return inferno;
	const c = config();
	const emu = limbo.findEmu(root, expand(c.get('emu.path')));
	if (!emu) {
		vscode.window.showWarningMessage('Limbo: no emulator built in ' + root + ' (emu/<host>/o.emu); build it, or set limbo.emu.path.');
		return null;
	}
	const args = (c.get('emu.args') || []).concat(['-r' + root, 'sh', '-l']);
	if (first)
		args.push('-c', first + '; sh -i');
	output.appendLine('starting ' + emu + ' ' + args.join(' '));
	inferno = vscode.window.createTerminal({
		name: 'Inferno', shellPath: emu, shellArgs: args, cwd: root,
		env: { ROOT: root }, iconPath: new vscode.ThemeIcon('vm'),
	});
	return inferno;
}

// The root for the Inferno terminal: the active file's, else the
// setting or $ROOT, else a workspace folder that is one.
function guessRoot() {
	const ed = vscode.window.activeTextEditor;
	const r = ed && ed.document.uri.scheme === 'file' && limbo.findRoot(ed.document.fileName, expand(config(ed.document.uri).get('root'), ed.document.uri), process.env);
	if (r)
		return r;
	const s = limbo.findRoot(null, expand(config().get('root')), process.env);
	if (s)
		return s;
	for (const f of vscode.workspace.workspaceFolders || [])
		if (fs.existsSync(path.join(f.uri.fsPath, 'module', 'sys.m')))
			return f.uri.fsPath;
	return null;
}

async function openInferno() {
	const root = guessRoot();
	if (!root) {
		vscode.window.showWarningMessage('Limbo: no Inferno root; open a file in your InferNode tree, or set limbo.root.');
		return;
	}
	const t = startInferno(root);
	if (t)
		t.show();
}

// Type a command at the Inferno terminal, starting emu with it if
// there is none.
function runInInferno(root, cmd) {
	const live = inferno && inferno.exitStatus === undefined;
	const t = startInferno(root, live ? null : cmd);
	if (!t)
		return;
	t.show(true);
	if (live)
		t.sendText(cmd);
}

async function askArgs() {
	const args = await vscode.window.showInputBox({ prompt: 'Arguments', value: lastArgs, placeHolder: '-v file ...' });
	if (args !== undefined)
		lastArgs = args;
	return args;
}

async function run(withArgs) {
	const ed = vscode.window.activeTextEditor;
	if (ed && ed.document.languageId === 'inferno-sh')
		return runScript(ed.document, withArgs);
	let args = '';
	if (withArgs && (args = await askArgs()) === undefined)
		return;
	await install((a) => {
		const dis = limbo.disPath(a.doc.fileName, a.doc.getText());
		if (!dis) {
			vscode.window.showWarningMessage('Limbo: built, but cannot tell where ' + path.basename(a.doc.fileName) + ' is installed (no PATH constant, no DISBIN).');
			return;
		}
		runInInferno(a.s.root, args ? dis + ' ' + args : dis);
	});
}

// An Inferno shell script runs as `sh <its name in Inferno>`, in a shell
// of its own, so what it binds and defines does not stay in the terminal's.
async function runScript(doc, withArgs) {
	let args = '';
	if (withArgs && (args = await askArgs()) === undefined)
		return;
	if (doc.isDirty)
		await doc.save();
	const root = guessRoot();
	if (!root) {
		vscode.window.showWarningMessage('Limbo: no Inferno root; open your InferNode folder, or set limbo.root.');
		return;
	}
	const name = limbo.infernoPath(doc.fileName, root);
	if (!name) {
		vscode.window.showWarningMessage('Limbo: Inferno has no name for ' + doc.fileName + '; move it under ' + root + '.');
		return;
	}
	const q = (w) => /^[A-Za-z0-9_\/.,+-]+$/.test(w) ? w : "'" + w.replace(/'/g, "''") + "'";
	runInInferno(root, 'sh ' + q(name) + (args ? ' ' + args : ''));
}

let lastArgs = '';

// The debugger runs in the extension host: src/dap.js, with debugfs(4)
// in an emu of the session's own on the other side.
class InlineAdapter {
	constructor() {
		this.emitter = new vscode.EventEmitter();
		this.onDidSendMessage = this.emitter.event;
		this.session = new dap.Session((m) => this.emitter.fire(m));
	}
	handleMessage(m) {
		if (m.type === 'request')
			this.session.handle(m);
	}
	dispose() {
		this.session.dispose();
	}
}

const debugConfigs = {
	resolveDebugConfiguration(folder, config) {
		if (!config.type && !config.request && !config.name) {
			const ed = vscode.window.activeTextEditor;
			if (!ed || ed.document.languageId !== 'limbo')
				return config;
			config = { type: 'limbo', request: 'launch', name: 'Debug ' + path.basename(ed.document.fileName), program: '${file}' };
		}
		return config;
	},
	async resolveDebugConfigurationWithSubstitutedVariables(folder, dc) {
		if (dc.request === 'attach')
			return resolveAttach(folder, dc);
		if (!dc.program) {
			vscode.window.showWarningMessage('Limbo: no program to debug; open a .b file, or set program in launch.json.');
			return undefined;
		}
		const doc = vscode.workspace.textDocuments.find((d) => path.resolve(d.fileName) === path.resolve(dc.program));
		if (doc && doc.isDirty)
			await doc.save();
		const uri = vscode.Uri.file(dc.program);
		const c = config(uri);
		dc.root = dc.root || limbo.findRoot(dc.program, expand(c.get('root'), uri), process.env);
		if (!dc.root) {
			vscode.window.showWarningMessage('Limbo: no Inferno root above ' + dc.program + '; set limbo.root.');
			return undefined;
		}
		dc.compiler = limbo.findCompiler(dc.root, expand(c.get('compilerPath'), uri));
		dc.emu = expand(c.get('emu.path'), uri) || '';
		if (!Array.isArray(dc.emuArgs))
			dc.emuArgs = c.get('emu.args') || [];
		if (dc.board === undefined)
			dc.board = c.get('debug.board') || '';
		if (dc.board && dc.boardAuth === undefined)
			dc.boardAuth = c.get('debug.boardAuth') !== false;
		return dc;
	},
};

// An attach: to Progs on a board, by pid or by module, asked for if
// neither is named.
async function resolveAttach(folder, dc) {
	const c = config(folder && folder.uri);
	dc.root = dc.root || guessRoot();
	if (!dc.root) {
		vscode.window.showWarningMessage('Limbo: no Inferno root; open your InferNode folder, or set limbo.root.');
		return undefined;
	}
	dc.emu = expand(c.get('emu.path')) || '';
	if (!Array.isArray(dc.emuArgs))
		dc.emuArgs = c.get('emu.args') || [];
	dc.board = dc.board || c.get('debug.board') || '';
	if (!dc.board) {
		dc.board = await vscode.window.showInputBox({
			prompt: 'The board to attach to: the dial string its svc/debug serves',
			placeHolder: 'tcp!jetson!17020',
		});
		if (!dc.board)
			return undefined;
	}
	if (dc.boardAuth === undefined)
		dc.boardAuth = c.get('debug.boardAuth') !== false;
	if ((dc.pid === undefined || dc.pid === '') && !dc.module) {
		const w = await vscode.window.showInputBox({
			prompt: 'Attach to a Prog on ' + dc.board + ': its pid, or the module it runs (as prog(3) names it: Httpd)',
		});
		if (!w)
			return undefined;
		if (/^\d+$/.test(w.trim()))
			dc.pid = parseInt(w.trim(), 10);
		else
			dc.module = w.trim();
	}
	return dc;
}

function activate(context) {
	collection = vscode.languages.createDiagnosticCollection('limbo');
	output = vscode.window.createOutputChannel('Limbo');
	buildDiags = vscode.languages.createDiagnosticCollection('limbo-build');
	context.subscriptions.push(collection, output, buildDiags);

	const delay = () => config().get('checkDelay');
	context.subscriptions.push(
		vscode.workspace.onDidOpenTextDocument(async (doc) => {
			await sniff(doc);
			if (config(doc.uri).get('check') !== 'off')
				schedule(doc, 0);
		}),
		vscode.workspace.onDidChangeTextDocument((e) => {
			if (config(e.document.uri).get('check') === 'onType')
				schedule(e.document, delay());
		}),
		vscode.workspace.onDidSaveTextDocument((doc) => {
			if (config(doc.uri).get('check') !== 'off')
				schedule(doc, 0);
		}),
		vscode.workspace.onDidCloseTextDocument((doc) => {
			const key = doc.uri.toString();
			clearTimeout(timers.get(key));
			timers.delete(key);
			running.delete(key);
			publish(doc.uri, null);
		}),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('limbo')) {
				warnedMissing = false;
				vscode.workspace.textDocuments.forEach((d) => schedule(d, 0));
			}
		}),
		vscode.commands.registerCommand('limbo.check', () => {
			const ed = vscode.window.activeTextEditor;
			if (ed)
				schedule(ed.document, 0);
		}),
		vscode.commands.registerCommand('limbo.install', () => install(null)),
		vscode.commands.registerCommand('limbo.run', () => run(false)),
		vscode.commands.registerCommand('limbo.runWithArgs', () => run(true)),
		vscode.commands.registerCommand('limbo.openInferno', openInferno),
		vscode.debug.registerDebugAdapterDescriptorFactory('limbo', {
			createDebugAdapterDescriptor: () => new vscode.DebugAdapterInlineImplementation(new InlineAdapter()),
		}),
		vscode.debug.registerDebugConfigurationProvider('limbo', debugConfigs),
		vscode.commands.registerCommand('limbo.debug', () => {
			const ed = vscode.window.activeTextEditor;
			if (!ed || ed.document.languageId !== 'limbo')
				return;
			vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(ed.document.uri), {
				type: 'limbo', request: 'launch', name: 'Debug ' + path.basename(ed.document.fileName), program: ed.document.fileName,
			});
		}),
		vscode.window.registerTerminalProfileProvider('limbo.inferno', {
			provideTerminalProfile() {
				const root = guessRoot();
				const emu = root && limbo.findEmu(root, expand(config().get('emu.path')));
				if (!emu)
					throw new Error('no Inferno root with a built emu; set limbo.root or limbo.emu.path');
				return new vscode.TerminalProfile({
					name: 'Inferno', shellPath: emu, cwd: root, env: { ROOT: root },
					shellArgs: (config().get('emu.args') || []).concat(['-r' + root, 'sh', '-l']),
				});
			},
		}),
		vscode.window.onDidCloseTerminal((t) => {
			if (t === inferno)
				inferno = null;
		}),
		vscode.commands.registerCommand('limbo.showOutput', () => output.show()),
	);

	for (const doc of vscode.workspace.textDocuments) {
		sniff(doc).then(() => {
			if (config(doc.uri).get('check') !== 'off')
				schedule(doc, 0);
		});
	}
}

function deactivate() {
	for (const t of timers.values())
		clearTimeout(t);
}

module.exports = { activate, deactivate };
