/**
 * Behaviour check for engine performance changes.
 *
 * Plays seeded random battles in every two-player random format and prints a
 * hash of each format's battle logs (timestamps stripped). Run it on builds
 * before and after a change and diff the output: any difference means the
 * change altered battle behaviour.
 *
 * A few formats (e.g. Random Roulette, Super Staff Bros) use unseeded
 * randomness and differ between runs even on the same build; run the base
 * build twice to see which.
 *
 * Usage: [PS_DIST=path/to/dist] node tools/perf/verify-logs.js [battlesPerFormat=10]
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const DIST = path.resolve(process.env.PS_DIST || path.resolve(__dirname, '../../dist'));
const { Dex } = require(DIST + '/sim');
const { Battle } = require(DIST + '/sim/battle');
const { PRNG } = require(DIST + '/sim/prng');
const { RandomPlayerAI } = require(DIST + '/sim/tools/random-player-ai');

class SyncAI extends RandomPlayerAI {
	constructor(seed) {
		super({ write() {}, [Symbol.asyncIterator]() {} }, { seed, move: 0.7, mega: 0.6 });
		this.last = null;
	}
	choose(choice) {
		this.last = choice;
	}
}

function playBattle(formatid, master) {
	const seed = () => [0, 0, 0, 0].map(() => master.random(65536)).join(',');
	const battle = new Battle({ formatid, seed: seed() });
	battle.setPlayer('p1', { name: 'A', seed: seed() });
	battle.setPlayer('p2', { name: 'B', seed: seed() });
	const ais = { p1: new SyncAI(seed()), p2: new SyncAI(seed()) };
	for (let guard = 0; !battle.ended && guard < 3000; guard++) {
		for (const side of battle.sides) {
			const request = side.activeRequest;
			if (!request || request.wait || side.isChoiceDone()) continue;
			ais[side.id].receiveRequest(request);
			battle.choose(side.id, ais[side.id].last);
			if (battle.ended) break;
		}
	}
	return battle.log.filter(line => !line.startsWith('|t:|')).join('\n');
}

const perFormat = Number(process.argv[2] || 10);
const formats = Dex.formats.all().filter(format => (
	format.effectType === 'Format' && format.playerCount === 2 && format.team?.startsWith('random')
));
const hashes = {};
for (const format of formats) {
	const hash = crypto.createHash('sha1');
	const master = new PRNG([7, 7, 7, 7]);
	for (let i = 0; i < perFormat; i++) {
		try {
			hash.update(playBattle(format.id, master));
		} catch (err) {
			hash.update(`error: ${err.message}`);
		}
	}
	hashes[format.id] = hash.digest('hex').slice(0, 12);
}
for (const [id, hash] of Object.entries(hashes)) console.log(`${hash}  ${id}`);
