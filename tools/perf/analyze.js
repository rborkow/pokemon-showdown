/**
 * Summarize a V8 .cpuprofile (from `node --cpu-prof`) by self time per file,
 * self time per function, and inclusive time per function.
 *
 * Usage: node tools/perf/analyze.js <file.cpuprofile> [topN]
 */
'use strict';

const fs = require('fs');

const profile = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const topN = Number(process.argv[3] || 40);
const nodes = new Map(profile.nodes.map(node => [node.id, node]));
const parent = new Map();
for (const node of profile.nodes) {
	for (const child of node.children || []) parent.set(child, node.id);
}

function fileOf(callFrame) {
	const url = callFrame.url.replace(/^file:\/\//, '').replace(process.cwd() + '/', '');
	return url || `(${callFrame.functionName || 'native'})`;
}

const byFile = new Map();
const byFunction = new Map();
const inclusive = new Map();
let total = 0;
const add = (map, key, value) => map.set(key, (map.get(key) || 0) + value);

for (let i = 0; i < profile.samples.length; i++) {
	const delta = profile.timeDeltas[i] || 0;
	total += delta;
	const leaf = nodes.get(profile.samples[i]).callFrame;
	const file = fileOf(leaf);
	add(byFunction, `${leaf.functionName || '(anonymous)'}  ${file}:${leaf.lineNumber + 1}`, delta);
	add(byFile, file.replace(/^(dist\/data\/(mods\/[^/]+\/)?[^/]+).*/, '$1'), delta);

	// Inclusive time: count each function once per sample, even when recursive.
	const seen = new Set();
	for (let id = profile.samples[i]; id !== undefined; id = parent.get(id)) {
		const frame = nodes.get(id).callFrame;
		const key = `${frame.functionName || '(anonymous)'}  ${fileOf(frame)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		add(inclusive, key, delta);
	}
}

function print(map, title, count) {
	console.log(`\n== ${title} (total ${(total / 1000).toFixed(0)} ms)`);
	const rows = [...map].sort((a, b) => b[1] - a[1]).slice(0, count);
	for (const [key, time] of rows) {
		console.log(`${(100 * time / total).toFixed(1).padStart(5)}%  ${key}`);
	}
}

print(byFile, 'self time by file', 25);
print(byFunction, 'self time by function', topN);
print(inclusive, 'inclusive time by function', topN);
