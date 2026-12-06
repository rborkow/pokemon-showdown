#!/bin/bash
# Run a harness command several times and print the median ms/battle.
# Usage: tools/perf/trials.sh <label> <trials> -- <node args...>
# Example: tools/perf/trials.sh base 3 -- tools/perf/harness.js raw gen9randombattle 150 pregen
label=$1; trials=$2; shift 3
for _ in $(seq "$trials"); do node "$@" | tail -1; done | node -e '
const rows = require("fs").readFileSync(0, "utf8").trim().split("\n").map(line => JSON.parse(line));
const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
const r = rows[0];
console.log(process.argv[1].padEnd(24), r.format.padEnd(26),
	"median ms/battle", median(rows.map(x => x.perBattleMs)).toFixed(2).padStart(7),
	" ms/turn", (median(rows.map(x => x.totalMs)) / r.turns).toFixed(3),
	" turns", r.turns, " runs", rows.map(x => x.perBattleMs.toFixed(1)).join(","));
' "$label"
