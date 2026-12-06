# Battle simulation performance analysis

**Takeaway:** most of the battle loop's time goes to *finding* event handlers, not running them. On every event the engine asks every status, volatile, ability, item and condition in play whether it has a handler. About 3,000 property lookups happen per turn, and 99.8% of them find nothing. Each of those misses is a megamorphic property access, the slowest kind of lookup in V8. The Node layer around the engine (streams, promises, JSON requests, GC, startup) adds about 15% end to end. That is real but secondary. `Battle#getCallback` now negative-caches handler lookups, which makes battles 15–31% faster (1.18–1.45×) and leaves battle logs byte-identical. Handler discovery still takes about 38% of the remaining time, so more can be gained.

The profiling numbers below were measured before the `getCallback` fix; the section on the fix gives before-and-after figures. All numbers are from Node 22.23 on a 4-vCPU Linux container, with random-battle formats and the `RandomPlayerAI` used by `tools/simulate`. Timings vary about ±10% from run to run in this environment, so comparisons use medians of several runs taken in the same session. Every engine variant was checked to play identical battles: the same total turn count over the same seeded battles, and for the source fix, identical battle logs across all random formats.

## Reproducing

```sh
node build
node tools/perf/harness.js raw    gen9randombattle 300          # engine only
node tools/perf/harness.js json   gen9randombattle 300          # + JSON request serialization
node tools/perf/harness.js stream gen9randombattle 300          # full BattleStream/Runner stack
node tools/perf/harness.js raw    gen9randombattle 300 pregen   # exclude team generation
tools/perf/trials.sh base 3 -- tools/perf/harness.js raw gen9randombattle 150 pregen
node --cpu-prof --cpu-prof-dir=prof tools/perf/harness.js raw gen9randombattle 300 pregen
node tools/perf/analyze.js prof/*.cpuprofile
PS_DIST=.old-dist node tools/perf/harness.js raw gen9randombattle 150 pregen   # benchmark another build
node tools/perf/verify-logs.js > after.txt                                      # behaviour check; diff against a base build
```

The harness plays the same seeded battles through each mode, deriving seeds exactly as `sim/tools/runner.ts` does, so the modes differ only in transport. For A/B comparisons, copy a base build's `dist/` to a gitignored directory such as `.old-dist` (it must sit inside the repo to resolve `node_modules`), point `PS_DIST` at it, and alternate runs between builds.

## A turn costs about 1 ms, and the engine accounts for about 85% of it

| Format | ms / battle | ms / turn |
|---|---:|---:|
| gen9randombattle | 43.5 | 0.97 |
| gen9randomdoublesbattle | 60.9 | 2.78 |
| gen4randombattle | 40.4 | 0.89 |
| gen1randombattle | 16.1 | 0.33 |

These are engine-only runs (`raw`, teams pre-generated). Doubles turns cost about three times as much as singles because twice as many Pokémon are active, and every event scans each of them. Gen 1 is cheap because it has no abilities or items to scan.

Running 300 identical gen9 battles through each transport layer separates the engine from the plumbing:

| Mode | Steady-state ms / battle | vs. raw |
|---|---:|---:|
| raw (direct `Battle` calls) | 52.0 | — |
| json (+ request `JSON.stringify`/`parse`) | 54.6 | +5% |
| stream (`BattleStream` + player streams + async AI) | 60.4 | +16% |

Team generation costs about 1.6 ms per team, or about 6% of a random battle. JIT warm-up matters only for the first ~10 battles (about 90 ms each instead of 50), and startup takes about 330 ms before the first battle can begin (250 ms of that is `Dex.includeData()`). All of this matters for short CLI runs and fades over long ones.

The engine is where effort pays off. Bypassing streams saves at most ~15%.

## Handler discovery dominates the engine profile

A CPU profile of 300 engine-only gen9 battles:

| Function | Self time | Notes |
|---|---:|---|
| `Battle#getCallback` | 23.2% | a single `effect[callbackName]` read |
| `Battle#findEventHandlers` | 13.2% | builds the candidate list for every event |
| `Utils.deepClone` | 6.6% | almost all from `Dex#getActiveMove` cloning a ~48-key Move per use |
| `Battle#findPokemonEventHandlers` | 5.1% | |
| `{abilities,items,conditions}.getByID` | 4.6% | re-resolving volatiles and slot conditions on every scan |
| `Battle#runEvent` | 4.3% | |
| GC | 3.3% | |

Inclusive time tells the same story: `runEvent` accounts for 53% of runtime, and `findEventHandlers` for 47%, most of which is search rather than handler execution.

Instrumenting one gen9 run (100 battles, 4,483 turns) explains why. Each turn fires about 125 `runEvent` calls and 35 `singleEvent` calls, and these make **about 3,050 `getCallback` calls, of which 0.21% find a handler**: roughly five useful handlers per turn. The busiest events are cheap queries that fire constantly: `ModifyBoost` (16 per turn), `Update` (15), `ModifySpe` (13), `Type` (13). Each one probes `on<Event>`, `onAlly<Event>`, `onAny<Event>`, `onFoe<Event>` and `onSource<Event>` on every effect attached to every active Pokémon, side and field.

The reason a miss costs so much is a V8 detail. Each Dex effect is a frozen object with its own property set, so each has a distinct hidden class. The property name is built at runtime (`` `on${eventName}` ``), so the lookup site sees hundreds of shapes and dozens of names. It goes megamorphic and overflows V8's lookup caches. A miss is the worst case, because V8 must confirm that the name is absent from the object and from every prototype in its chain (`Ability` → `BasicEffect` → `Object`).

## Negative-caching handler lookups: 15–31% faster with identical battles

The fix lives in `Battle#getCallback` (`sim/battle.ts`). Dex effects are frozen, so the set of `on*` names each one defines, own or inherited, cannot change. The engine computes that set once per effect, keeps it in a `WeakMap`, and returns `undefined` without touching the effect when the name is absent. Effects that are not frozen skip the cache and are looked up directly as before. `onSwitchIn` lookups on Pokémon always take the full path, because they can fall back to `onStart` or `onAfterEntryHazard`.

Benchmarked against the base commit's build, alternating builds, with three runs each (engine only, teams pre-generated, 150 battles):

| Format | Before (ms / battle) | After | Change | Speedup |
|---|---:|---:|---:|---:|
| gen9randombattle | 43.9 | 33.7 | −23% | 1.30× |
| gen9randomdoublesbattle | 58.4 | 42.0 | −28% | 1.39× |
| gen4randombattle | 37.8 | 26.0 | −31% | 1.45× |
| gen1randombattle | 16.3 | 13.8 | −15% | 1.18× |

Through the full stream stack (`tools/simulate`'s path), gen9 random battles went from 54–58 to 44–46 ms. Gen 1 gains least because it has no abilities or items to scan.

Behaviour is unchanged. `verify-logs.js` plays 10 seeded battles in each of 48 random formats, and its log hashes match the base build for all 46 deterministic formats. The other two, Random Roulette and Super Staff Bros Ultimate, use unseeded randomness and differ between runs even on the same build. All 2,832 simulator and random-battle tests pass.

After this change, handler discovery is still the largest cost: `getCallback`, the cache lookup, `findEventHandlers`, `findPokemonEventHandlers` and `getByID` together come to about 38% of the profile. Three further steps follow. The resolved effect could be stored on volatile state instead of being re-resolved with `getByID` on every scan. The handler-name set could be attached when the Dex freezes an effect, which would save the `WeakMap` lookup. Handlers could be indexed per event, or per Pokémon with the index invalidated when its status, volatiles, ability or item change; that would remove most of the search. I estimate another 1.3–1.5× from these, but I have not measured it.

## The Node layer is a minor tax; the JS execution model is the main one

The Node layer costs little:

- **Streams and promises** take about 1–2% of a full-stack profile (`lib/streams` 0.7%, `battle-stream` plumbing about 1%, Node internals 1.4%). The async design is not the bottleneck.
- **JSON requests** take about 6%. Every request carries the full side state, which is stringified in `Side#emitRequest` (2.2%) and parsed in `BattlePlayer#receiveLine` (3.5%). Bulk simulations that drive `Battle` directly avoid this.
- **GC** takes about 3% in both raw and stream modes. Over 150 battles there were 206 scavenges of about 1 ms each and a single mark-compact. Enlarging the young generation (`--max-semi-space-size=64`) made no measurable difference.
- **Startup** takes about 330 ms per process, mostly loading Dex data.

The cost that matters comes from how V8 executes the engine's code:

| V8 configuration | ms / battle | vs. default |
|---|---:|---:|
| default (Ignition + Sparkplug + Maglev + TurboFan) | 49.4 | 1.0× |
| `--no-maglev` | 47.8 | ≈ same |
| `--no-turbofan` | 86.7 | 1.8× |
| `--no-turbofan --no-maglev` (baseline JIT only) | 83.5 | 1.7× |
| `--jitless` (interpreter only) | 107.1 | 2.2× |

Running with the whole JIT disabled is only 2.2× slower. Hot, monomorphic JS code usually slows by much more than that without the JIT. A small gap means most of the time is spent in paths the optimizing compiler cannot speed up, mainly megamorphic property lookups that fall back to generic lookup code. That fits the profile. The engine's design (string-named handlers looked up dynamically on many differently shaped objects) is flexible but defeats V8's inline caches. Fixing the lookup pattern is worth more than any runtime flag.

Two leads came up empty. Replacing `Utils.deepClone` with a tighter loop gave no measurable gain (45.8 vs. 46.8 ms, within noise): the cost lies in copying a 48-key object for every move used, not in the loop. Avoiding it would take a copy-on-write `ActiveMove` design, which is worth up to about 7%. I did not compare Node versions; testing Node 24 is a reasonable follow-up.

## Scaling across cores is the cheapest throughput gain

The simulator is single-threaded, so throughput scales only through more processes or workers:

| Processes | Total battles / s | Speedup |
|---:|---:|---:|
| 1 | 17.8 | 1.0× |
| 2 | 37.6 | 2.1× |
| 4 | 54.4 | 3.1× |

Scaling is linear up to 2 processes. At 4, each process slows from about 53 to 72 ms per battle, which suggests the 4 vCPUs share physical cores. Each process loads its own Dex: about 330 ms of startup and roughly 100–200 MB of heap. `tools/simulate` still lists `--parallel` as a TODO.

## What to do, in order of return on effort

1. **Keep going on handler lookup.** The negative cache is in (1.18–1.45×). Storing resolved effects on volatile state is the next easy step, and per-Pokémon handler indexing is the larger structural prize.
2. **For bulk simulation, run one process per physical core.** This is about 2× on this machine and needs no engine changes.
3. **Drive `Battle` directly for bulk runs** if the protocol is not needed. This saves 10–15%, mostly by skipping request JSON.
4. **Consider a copy-on-write `ActiveMove`.** It is worth up to about 7%, but it needs a careful design because handlers mutate move data.
5. **Leave GC and V8 flags alone.** Neither moves the needle.
