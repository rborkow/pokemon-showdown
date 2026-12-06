/**
 * Battle-loop benchmark harness.
 *
 * Plays the same seeded random battles through three transport layers so the
 * engine cost can be separated from the JS/Node plumbing around it:
 *
 *   raw     Battle driven synchronously; the AI reads side.activeRequest directly.
 *   json    Battle driven synchronously, but requests go through
 *           JSON.stringify (Side#emitRequest) and JSON.parse, as on the wire.
 *   stream  The full stack used by tools/simulate: BattleStream, player
 *           streams, promises and RandomPlayerAI (sim/tools/runner.ts).
 *
 * All modes derive seeds exactly as Runner does, so they play identical
 * battles; the reported `turns` total must match between modes.
 *
 * Usage: node tools/perf/harness.js <raw|json|stream> <format> <n> [pregen]
 *   pregen  generate all teams before timing starts, to exclude team generation
 *
 * Requires a build (`node build`).
 */
'use strict';

const path = require('path');
// Set PS_DIST to benchmark another build, e.g. a copy of dist/ from the base commit.
const PS = path.resolve(process.env.PS_DIST || path.resolve(__dirname, '../../dist'), 'sim');
const { Battle } = require(PS + '/battle');
const { PRNG } = require(PS + '/prng');
const { Teams } = require(PS + '/teams');
const { Runner } = require(PS + '/tools/runner');
const { RandomPlayerAI } = require(PS + '/tools/random-player-ai');

let totalTurns = 0;
const originalWin = Battle.prototype.win;
Battle.prototype.win = function (...args) {
	const result = originalWin.apply(this, args);
	if (this.ended && !this.perfCounted) {
		this.perfCounted = true;
		totalTurns += this.turn;
	}
	return result;
};

class SyncAI extends RandomPlayerAI {
	constructor(seed) {
		super({ write() {}, [Symbol.asyncIterator]() {} }, { seed, move: 0.7, mega: 0.6 });
		this.last = null;
	}
	choose(choice) {
		this.last = choice;
	}
}

function newSeed(prng) {
	return [prng.random(65536), prng.random(65536), prng.random(65536), prng.random(65536)].join(',');
}

// Mirrors Runner's seed derivation so every mode plays the same battles.
function makeSpec(master) {
	const seed = master.getSeed();
	const p1seed = newSeed(master);
	const p2seed = newSeed(master);
	const ai1 = newSeed(master);
	const ai2 = newSeed(master);
	return {
		seed, ai1, ai2, p1seed, p2seed,
		p1: { name: 'Bot 1', seed: p1seed },
		p2: { name: 'Bot 2', seed: p2seed },
	};
}

function runSync(format, spec, useJson) {
	const requests = {};
	const send = useJson ? (type, data) => {
		if (type !== 'sideupdate') return;
		const nl = data.indexOf('\n');
		const rest = data.slice(nl + 1);
		if (rest.startsWith('|request|')) requests[data.slice(0, nl)] = JSON.parse(rest.slice(9));
	} : undefined;
	const battle = new Battle({ formatid: format, seed: spec.seed, send });
	battle.setPlayer('p1', spec.p1);
	battle.setPlayer('p2', spec.p2);
	const ais = { p1: new SyncAI(spec.ai1), p2: new SyncAI(spec.ai2) };
	let guard = 0;
	while (!battle.ended) {
		if (useJson) battle.sendUpdates();
		for (const side of battle.sides) {
			const request = useJson ? requests[side.id] : side.activeRequest;
			if (!request || request.wait || side.isChoiceDone()) continue;
			if (useJson) delete requests[side.id];
			ais[side.id].receiveRequest(request);
			battle.choose(side.id, ais[side.id].last);
			if (battle.ended) break;
		}
		if (++guard > 5000) throw new Error('battle made no progress');
	}
	if (useJson) battle.sendUpdates();
}

async function main() {
	const [mode, format, nStr, pregen] = process.argv.slice(2);
	if (!['raw', 'json', 'stream'].includes(mode) || !format || !nStr) {
		throw new Error('Usage: node tools/perf/harness.js <raw|json|stream> <format> <n> [pregen]');
	}
	const n = Number(nStr);
	const master = new PRNG([1, 2, 3, 4]);
	const specs = [];
	for (let i = 0; i < n; i++) specs.push(makeSpec(master));

	const teamStart = process.hrtime.bigint();
	if (pregen) {
		for (const spec of specs) {
			spec.p1 = { name: 'Bot 1', team: Teams.generate(format, { seed: spec.p1seed }) };
			spec.p2 = { name: 'Bot 2', team: Teams.generate(format, { seed: spec.p2seed }) };
		}
	}
	const teamGenMs = Number(process.hrtime.bigint() - teamStart) / 1e6;

	const start = process.hrtime.bigint();
	const latencies = [];
	for (const spec of specs) {
		const battleStart = process.hrtime.bigint();
		if (mode === 'stream') {
			// Note: Runner derives AI seeds differently when given a team, so
			// stream+pregen plays different battles from raw/json+pregen.
			const teams = pregen ? { p1options: { team: spec.p1.team }, p2options: { team: spec.p2.team } } : {};
			const runner = new Runner({ format, ...teams });
			runner.prng = new PRNG(spec.seed);
			await runner.run();
		} else {
			runSync(format, spec, mode === 'json');
		}
		latencies.push(Number(process.hrtime.bigint() - battleStart) / 1e6);
	}
	const totalMs = Number(process.hrtime.bigint() - start) / 1e6;
	const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
	console.log(JSON.stringify({
		mode, format, n, pregen: !!pregen,
		teamGenMs: +teamGenMs.toFixed(1),
		totalMs: +totalMs.toFixed(1),
		perBattleMs: +(totalMs / n).toFixed(3),
		first10Ms: +mean(latencies.slice(0, 10)).toFixed(2),
		steadyMs: +mean(latencies.slice(n >> 1)).toFixed(3),
		turns: totalTurns,
		battlesPerSec: +(n / totalMs * 1000).toFixed(1),
		heapMB: +(process.memoryUsage().heapUsed / 1e6).toFixed(1),
	}));
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
