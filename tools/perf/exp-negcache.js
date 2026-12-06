/**
 * Experiment (not a fix): negative-cache handler lookups in Battle#getCallback.
 *
 * Nearly every getCallback call misses (~99.8% in gen9randombattle), and each
 * miss is a megamorphic keyed property lookup on an effect object. Dex effects
 * are frozen, so the set of `on*` names each one defines can be computed once
 * and checked before the property lookup.
 *
 * Usage: node -r ./tools/perf/exp-negcache.js tools/perf/harness.js raw gen9randombattle 300 pregen
 */
'use strict';

const path = require('path');
const PS = path.resolve(__dirname, '../../dist/sim');
const { Battle } = require(PS + '/battle');
const { Pokemon } = require(PS + '/pokemon');

const handlerNames = new WeakMap();
function namesOf(effect) {
	let names = handlerNames.get(effect);
	if (names === undefined) {
		if (!Object.isFrozen(effect)) return null;
		names = new Set();
		for (let obj = effect; obj && obj !== Object.prototype; obj = Object.getPrototypeOf(obj)) {
			for (const key of Object.getOwnPropertyNames(obj)) {
				if (key.startsWith('on')) names.add(key);
			}
		}
		handlerNames.set(effect, names);
	}
	return names;
}

const originalGetCallback = Battle.prototype.getCallback;
Battle.prototype.getCallback = function (target, effect, callbackName) {
	const names = namesOf(effect);
	// onSwitchIn can fall back to onStart/onAfterEntryHazard, so always take the slow path for it.
	if (names !== null && !names.has(callbackName) &&
		!(callbackName === 'onSwitchIn' && target instanceof Pokemon)) {
		return undefined;
	}
	return originalGetCallback.call(this, target, effect, callbackName);
};
