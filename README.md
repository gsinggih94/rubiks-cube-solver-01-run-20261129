# Build the best Rubik's Cube solver, 29 November 2026

![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)
![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/gsinggih94/rubiks-cube-solver-01-run-20261129/rank.svg)
![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/gsinggih94/rubiks-cube-solver-01-run-20261129/reward.svg)

Entry for the make.fun bounty
[Build the best Rubik's Cube solver, 29 November 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
($175 USDC, entries close 2026-12-02T12:00:00Z).

## What this entry is

One program, `main.ts`, that solves a set of ten scrambled 3×3×3 cubes in a
single run. Each instance is a 54-letter facelet string in Kociemba order
(`cube.txt`); the program writes a move string in the half-turn metric
(`solution.txt`) that solves it, as short as the search can find within a
fixed, deterministic work budget.

The solver is Herbert Kociemba's two-phase algorithm, implemented from
scratch in this repository:

- The six basic face turns are derived at start-up from a small 3D model of
  the cube (each facelet has a position and an outward normal; a clockwise
  turn is a −90° rotation about the face's outward axis). The cubie form of
  every move is read off the moved solved cube.
- Coordinates: corner twist, edge flip and the slice for phase 1; corner
  permutation, U/D edge permutation and the slice permutation (plus parity)
  for phase 2.
- Pruning tables are built at start-up by breadth-first search over the
  coordinate projections, so they are exact projection distances and the
  search heuristic is admissible.
- Search is iterative-deepening A* in both phases. Phase 1 is enumerated
  (many solutions at the minimal depth and two depths above it) and phase 2
  is tried briefly on each, keeping the shortest total. All budgets are
  counted in search nodes — the wall clock is never read — so two runs write
  byte-identical output.

On the kit's practice set the entry scores **666,433** (all ten instances
solved, lengths 16–21 moves, mean 19.4), against **564,967** for the house
baseline, make.fun's own two-phase 1.0.0. A run takes about 12 seconds for
the whole set on one CPU, inside the 60-second wall budget.

## Files

- `main.ts` — the whole solver; the entrypoint the grader runs.
- `LICENSE` — MIT licence.
- `.makefun/owner.json` — claim file naming the account wallet, proving this
  repository belongs to the entrant's make.fun account.

## How to run it

Node 22 or later, nothing to install:

```sh
# the way the grader runs it (reads /input, writes /output):
node main.ts

# the way the kit runs it locally on the practice set:
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads `/input/<id>/cube.txt` for `i001`…`i010` and writes
`/output/<id>/solution.txt` for each, creating the directories itself. The
whole repository is far below the 1 MiB size cap.

## License

MIT — see `LICENSE`.
