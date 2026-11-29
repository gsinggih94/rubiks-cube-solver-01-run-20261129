// Rubik's Cube solver for make.fun — "Build the best Rubik's Cube solver, 29 November 2026".
//
// Approach (written from scratch for this entry): Herbert Kociemba's two-phase
// algorithm, implemented here with my own code throughout.
//
//   * The six basic face turns are derived at start-up from a small 3D model of
//     the cube (each of the 54 facelets has a position and an outward normal; a
//     clockwise turn is a -90 degree rotation about the face's outward axis).
//     No move table is copied in: the cubie form of every move is read off
//     the moved solved cube.
//   * Coordinates: corner twist (3^7), edge flip (2^11) and the slice (C(12,4))
//     for phase 1; corner permutation (8!), U/D edge permutation (8!) and the
//     slice permutation (4!) plus parity for phase 2.
//   * Pruning tables are built at start-up by breadth-first search over the
//     coordinate projections (flip+slice, twist+slice, and the two phase-2
//     tables). They are exact distances in the projection, so admissible.
//   * Search is iterative-deepening A* in both phases, ordered by fixed move
//     lists, with deterministic node budgets only — the wall clock is never
//     read, so two runs write the same bytes.
//
// Input:  /input/<id>/cube.txt (54-letter Kociemba facelet string).
// Output: /output/<id>/solution.txt, moves separated by spaces, half-turn metric.
// (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories, as the kit does.)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// 3D facelet geometry: derive the six basic face turns from first principles.
// ---------------------------------------------------------------------------

// Faces in Kociemba order: U, R, F, D, L, B. Within a face, rows and columns
// are read as the face is seen from outside, U up for R, F, L and B, F at the
// bottom of U's picture and F at the top of D's. That fixes every facelet's
// 3D position (x right, y up, z towards F):
const FACELET_XYZ = (face: number, r: number, c: number): [number, number, number] => {
  switch (face) {
    case 0: return [c - 1, 1, r - 1];      // U
    case 1: return [1, 1 - r, 1 - c];      // R
    case 2: return [c - 1, 1 - r, 1];     // F
    case 3: return [c - 1, -1, 1 - r];    // D
    case 4: return [-1, 1 - r, c - 1];    // L
    default: return [1 - c, 1 - r, -1];    // B
  }
};

// A clockwise quarter turn, seen from outside the face, is a -90 degree
// rotation about the face's outward axis (right-hand rule).
type Vec = [number, number, number];
const ROTATE: ((v: Vec) => Vec)[] = [
  ([x, y, z]) => [-z, y, x],   // U: -90 deg about +y
  ([x, y, z]) => [x, z, -y],   // R: -90 deg about +x
  ([x, y, z]) => [y, -x, z],   // F: -90 deg about +z
  ([x, y, z]) => [z, y, -x],   // D: -90 deg about -y
  ([x, y, z]) => [x, -z, y],   // L: -90 deg about -x
  ([x, y, z]) => [-y, x, z],   // B: -90 deg about -z
];
const IN_LAYER: ((v: Vec) => boolean)[] = [
  ([, y]) => y === 1, ([x]) => x === 1, ([, , z]) => z === 1,
  ([, y]) => y === -1, ([x]) => x === -1, ([, , z]) => z === -1,
];

// A facelet slot is a (position, outward normal) pair: three slots share one
// corner position, so the position alone does not identify a slot. The normal
// of face f is its outward axis: U +y, R +x, F +z, D -y, L -x, B -z.
const FACE_NORMAL: Vec[] = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];

// Key of the facelet slot at a position with a normal.
const POS_TO_INDEX = new Map<string, number>();
for (let face = 0; face < 6; face++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const p = FACELET_XYZ(face, r, c);
      const n = FACE_NORMAL[face];
      POS_TO_INDEX.set([...p, ...n].join(','), face * 9 + r * 3 + c);
    }
  }
}

// perm[f][dest] = source: after a clockwise turn of face f, the sticker now at
// `dest` is the one that was at `source`. A turn rotates the position and the
// normal of every sticker in its layer together.
const FACELET_PERM: number[][] = [];
for (let f = 0; f < 6; f++) {
  const perm = new Array<number>(54);
  for (let i = 0; i < 54; i++) perm[i] = i;
  for (let i = 0; i < 54; i++) {
    const face = (i / 9) | 0;
    const p = FACELET_XYZ(face, ((i % 9) / 3) | 0, i % 3);
    if (!IN_LAYER[f](p)) continue;
    const dest = POS_TO_INDEX.get([...ROTATE[f](p), ...ROTATE[f](FACE_NORMAL[face])].join(',')) as number;
    perm[dest] = i;
  }
  FACELET_PERM.push(perm);
}

const SOLVED_FACELETS = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';
const applyFaceletPerm = (s: string, perm: number[]): string => {
  const out = new Array<string>(54);
  for (let i = 0; i < 54; i++) out[i] = s[perm[i]];
  return out.join('');
};

// ---------------------------------------------------------------------------
// Cubie model. Corners URF UFL ULB UBR DFR DLF DBL DRB; edges UR UF UL UB DR
// DF DL DB FR FL BL BR. A state says, per position, which cubie sits there and
// its orientation. The facelet tables below are Kociemba's published layout.
// ---------------------------------------------------------------------------
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

interface Cubie { cp: number[]; co: number[]; ep: number[]; eo: number[]; }

const solvedCubie = (): Cubie => ({
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
});

// Facelet string -> cubie state.
function parseFacelets(s: string): Cubie {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    const cols = [s[CORNER_FACELET[i][0]], s[CORNER_FACELET[i][1]], s[CORNER_FACELET[i][2]]].sort().join('');
    let c = -1;
    for (let k = 0; k < 8; k++) {
      if (CORNER_COLOR[k].split('').sort().join('') === cols) { c = k; break; }
    }
    if (c < 0) throw new Error('bad corner at position ' + i);
    cp[i] = c;
    // The colour on the U/D facelet tells the twist: CORNER_COLOR[c][k] there
    // means orientation (3 - k) mod 3.
    const k = CORNER_COLOR[c].indexOf(s[CORNER_FACELET[i][0]]);
    co[i] = (3 - k) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const cols = [s[EDGE_FACELET[i][0]], s[EDGE_FACELET[i][1]]].sort().join('');
    let e = -1;
    for (let k = 0; k < 12; k++) {
      if (EDGE_COLOR[k].split('').sort().join('') === cols) { e = k; break; }
    }
    if (e < 0) throw new Error('bad edge at position ' + i);
    ep[i] = e;
    eo[i] = s[EDGE_FACELET[i][0]] === EDGE_COLOR[e][0] ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

// Apply move-state `m` to state `s`: the cubie now at position `to` is the one
// `m` takes from position m.cp[to] / m.ep[to], with m's orientation change.
function applyCubie(s: Cubie, m: Cubie): Cubie {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = s.cp[from];
    co[to] = (s.co[from] + m.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = s.ep[from];
    eo[to] = (s.eo[from] + m.eo[to]) % 2;
  }
  return { cp, co, ep, eo };
}

function isSolved(s: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

// The 18 moves, indexed face * 3 + power (0 quarter, 1 half, 2 counter).
// Each basic turn is read off the moved solved cube, then composed.
const MOVES: Cubie[] = [];
for (let f = 0; f < 6; f++) {
  const base = parseFacelets(applyFaceletPerm(SOLVED_FACELETS, FACELET_PERM[f]));
  let cur = solvedCubie();
  for (let p = 0; p < 3; p++) {
    cur = applyCubie(cur, base);
    MOVES.push(cur);
  }
}
const MOVE_NAME = ['U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];
const FACE_OF = MOVES.map((_, m) => (m / 3) | 0);
// Opposite face of each face: U<->D, R<->L, F<->B.
const OPPOSITE = [3, 4, 5, 0, 1, 2];

// ---------------------------------------------------------------------------
// Coordinates and their move tables.
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 5; k++) {
    if (k < 0 || k > n) BINOM[n][k] = 0;
    else if (k === 0 || k === n) BINOM[n][k] = 1;
    else BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
  }
}

const twistOf = (co: number[]): number => {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
};
const coFromTwist = (t: number): number[] => {
  const co = new Array<number>(8).fill(0);
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = t % 3;
    t = (t / 3) | 0;
    sum += co[i];
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
};
const flipOf = (eo: number[]): number => {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
};
const eoFromFlip = (f: number): number[] => {
  const eo = new Array<number>(12).fill(0);
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = f % 2;
    f = (f / 2) | 0;
    sum += eo[i];
  }
  eo[11] = sum % 2;
  return eo;
};
// Slice: positions of the four middle-slice edges (8..11) among the twelve,
// ranked by their distance from the back (position 11), so the solved state
// — slice edges at positions 8..11 — has coordinate 0, as phase 1 requires.
const sliceOf = (ep: number[]): number => {
  const q: number[] = [];
  for (let i = 11; i >= 0; i--) if (ep[i] >= 8) q.push(11 - i);
  return BINOM[q[0]][1] + BINOM[q[1]][2] + BINOM[q[2]][3] + BINOM[q[3]][4];
};
const epFromSlice = (s: number): number[] => {
  const q: number[] = [];
  for (let k = 4; k >= 1; k--) {
    let n = k - 1;
    while (BINOM[n + 1][k] <= s) n++;
    q.push(n);
    s -= BINOM[n][k];
  }
  // q holds the back-distances largest first; the positions are 11 - q.
  const pos = q.map((v) => 11 - v).sort((a, b) => a - b);
  const ep = new Array<number>(12);
  let ud = 0;
  let sl = 8;
  for (let i = 0; i < 12; i++) {
    if (pos.includes(i)) ep[i] = sl++;
    else ep[i] = ud++;
  }
  return ep;
};
// Factorial (Lehmer) code of a permutation.
const permCoord = (p: number[]): number => {
  let c = 0;
  for (let i = 0; i < p.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) smaller++;
    c += smaller * FACT[p.length - 1 - i];
  }
  return c;
};
const permFromCoord = (c: number, n: number): number[] => {
  const avail = Array.from({ length: n }, (_, i) => i);
  const p = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (c / f) | 0;
    c %= f;
    p[i] = avail.splice(idx, 1)[0];
  }
  return p;
};
const parityOfPerm = (p: number[]): number => {
  let inv = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) inv++;
  }
  return inv % 2;
};
// Phase-2 coordinates: corner permutation, U/D edge permutation (positions
// 0..7 hold edges 0..7), slice permutation (positions 8..11 hold edges 8..11).
const cpCoordOf = (cp: number[]): number => permCoord(cp);
const epUDCoordOf = (ep: number[]): number => permCoord(ep.slice(0, 8));
const slicePermOf = (ep: number[]): number => permCoord(ep.slice(8, 12).map((v) => v - 8));

// Move tables: [coordinate * 18 + move]. Built by applying each move to a
// state carrying only that coordinate and reading the coordinate back. (The
// phase-2 tables epUDMove and slicePermMove are only meaningful for phase-2
// moves: a quarter turn of R, L, F or B carries slice edges into the U/D
// positions, where those coordinates are undefined. Phase-2 search applies
// phase-2 moves only, so it never reads the other entries.)
function buildMoveTables(): {
  twistMove: Uint16Array; flipMove: Uint16Array; sliceMove: Uint16Array;
  cpMove: Uint16Array; epUDMove: Uint16Array; slicePermMove: Uint16Array;
  parityMove: Uint8Array;
} {
  const twistMove = new Uint16Array(2187 * 18);
  const flipMove = new Uint16Array(2048 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const cpMove = new Uint16Array(40320 * 18);
  const epUDMove = new Uint16Array(40320 * 18);
  const slicePermMove = new Uint16Array(24 * 18);
  const parityMove = new Uint8Array(18);
  // A move sends the cubie at position m.cp[to] to position `to`, adding
  // m.co[to] to its twist (and likewise for edges). Composing the coordinate
  // arrays with the move's arrays gives the coordinate move tables directly.
  for (let m = 0; m < 18; m++) {
    const mv = MOVES[m];
    parityMove[m] = parityOfPerm(mv.cp);
    for (let t = 0; t < 2187; t++) {
      const co = coFromTwist(t);
      const nc = new Array<number>(8);
      for (let to = 0; to < 8; to++) nc[to] = (co[mv.cp[to]] + mv.co[to]) % 3;
      twistMove[t * 18 + m] = twistOf(nc);
    }
    for (let f = 0; f < 2048; f++) {
      const eo = eoFromFlip(f);
      const ne = new Array<number>(12);
      for (let to = 0; to < 12; to++) ne[to] = (eo[mv.ep[to]] + mv.eo[to]) % 2;
      flipMove[f * 18 + m] = flipOf(ne);
    }
    for (let sl = 0; sl < 495; sl++) {
      const ep = epFromSlice(sl);
      const ne = new Array<number>(12);
      for (let to = 0; to < 12; to++) ne[to] = ep[mv.ep[to]];
      sliceMove[sl * 18 + m] = sliceOf(ne);
    }
    for (let c = 0; c < 40320; c++) {
      const cp = permFromCoord(c, 8);
      const nc = new Array<number>(8);
      for (let to = 0; to < 8; to++) nc[to] = cp[mv.cp[to]];
      cpMove[c * 18 + m] = permCoord(nc);
    }
    for (let e = 0; e < 40320; e++) {
      const ep = [...permFromCoord(e, 8), 8, 9, 10, 11];
      const ne = new Array<number>(12);
      for (let to = 0; to < 12; to++) ne[to] = ep[mv.ep[to]];
      epUDMove[e * 18 + m] = permCoord(ne.slice(0, 8));
    }
    for (let sp = 0; sp < 24; sp++) {
      const ep = [0, 1, 2, 3, 4, 5, 6, 7, ...permFromCoord(sp, 4).map((v) => v + 8)];
      const ne = new Array<number>(12);
      for (let to = 0; to < 12; to++) ne[to] = ep[mv.ep[to]];
      slicePermMove[sp * 18 + m] = permCoord(ne.slice(8, 12).map((v) => v - 8));
    }
  }
  return { twistMove, flipMove, sliceMove, cpMove, epUDMove, slicePermMove, parityMove };
}

// ---------------------------------------------------------------------------
// Pruning tables (breadth-first search over coordinate projections).
// ---------------------------------------------------------------------------
function bfsPrune(size: number, moves: number[], next: (state: number, m: number) => number): Int8Array {
  const table = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur];
    for (const m of moves) {
      const ns = next(cur, m);
      if (table[ns] < 0) {
        table[ns] = d + 1;
        queue[tail++] = ns;
      }
    }
  }
  return table;
}

const ALL_MOVES = Array.from({ length: 18 }, (_, i) => i);
// Phase 2 uses only U, D quarter/half turns and R, L, F, B half turns.
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

interface Tables {
  twistMove: Uint16Array; flipMove: Uint16Array; sliceMove: Uint16Array;
  cpMove: Uint16Array; epUDMove: Uint16Array; slicePermMove: Uint16Array;
  parityMove: Uint8Array;
  flipSlicePrun: Int8Array; twistSlicePrun: Int8Array;
  cpSliceParityPrun: Int8Array; epSliceParityPrun: Int8Array;
}

function buildTables(): Tables {
  const mt = buildMoveTables();
  // flip+slice: index slice * 2048 + flip.
  const flipSlicePrun = bfsPrune(495 * 2048, ALL_MOVES, (state, m) => {
    const slice = (state / 2048) | 0;
    const flip = state % 2048;
    return mt.sliceMove[slice * 18 + m] * 2048 + mt.flipMove[flip * 18 + m];
  });
  // twist+slice: index slice * 2187 + twist.
  const twistSlicePrun = bfsPrune(495 * 2187, ALL_MOVES, (state, m) => {
    const slice = (state / 2187) | 0;
    const twist = state % 2187;
    return mt.sliceMove[slice * 18 + m] * 2187 + mt.twistMove[twist * 18 + m];
  });
  // Phase 2: index (slicePerm * 40320 + perm) * 2 + parity.
  const cpSliceParityPrun = bfsPrune(24 * 40320 * 2, PHASE2_MOVES, (state, m) => {
    const parity = state % 2;
    const rest = (state / 2) | 0;
    const cp = rest % 40320;
    const sp = (rest / 40320) | 0;
    return (mt.slicePermMove[sp * 18 + m] * 40320 + mt.cpMove[cp * 18 + m]) * 2 + (parity ^ mt.parityMove[m]);
  });
  const epSliceParityPrun = bfsPrune(24 * 40320 * 2, PHASE2_MOVES, (state, m) => {
    const parity = state % 2;
    const rest = (state / 2) | 0;
    const ep = rest % 40320;
    const sp = (rest / 40320) | 0;
    return (mt.slicePermMove[sp * 18 + m] * 40320 + mt.epUDMove[ep * 18 + m]) * 2 + (parity ^ mt.parityMove[m]);
  });
  return { ...mt, flipSlicePrun, twistSlicePrun, cpSliceParityPrun, epSliceParityPrun };
}

// ---------------------------------------------------------------------------
// Search: iterative-deepening A* in both phases. Deterministic node budgets
// only — the clock is never read, so two runs write identical bytes.
// ---------------------------------------------------------------------------
interface Budget { n: number; limit: number; aborted: boolean; }

// Enumerate phase-1 solutions of exactly `depth` moves (up to maxSolutions).
function enumPhase1(
  T: Tables, tw0: number, fl0: number, sl0: number, depth: number,
  maxSolutions: number, budget: Budget,
): number[][] {
  const sols: number[][] = [];
  const path: number[] = [];
  const dfs = (tw: number, fl: number, sl: number, d: number, prevFace: number): void => {
    if (budget.aborted || sols.length >= maxSolutions) return;
    if (++budget.n > budget.limit) { budget.aborted = true; return; }
    const rem = depth - d;
    const h = Math.max(T.flipSlicePrun[sl * 2048 + fl], T.twistSlicePrun[sl * 2187 + tw]);
    if (h > rem) return;
    if (rem === 0) {
      if (tw === 0 && fl === 0 && sl === 0) sols.push([...path]);
      return;
    }
    for (let m = 0; m < 18; m++) {
      const face = FACE_OF[m];
      if (face === prevFace) continue;
      if (prevFace >= 0 && face === OPPOSITE[prevFace] && face < prevFace) continue;
      path.push(m);
      dfs(T.twistMove[tw * 18 + m], T.flipMove[fl * 18 + m], T.sliceMove[sl * 18 + m], d + 1, face);
      path.pop();
      if (budget.aborted || sols.length >= maxSolutions) return;
    }
  };
  dfs(tw0, fl0, sl0, 0, -1);
  return sols;
}

// First phase-2 solution of exactly `depth` moves, or null.
function searchPhase2(
  T: Tables, cp0: number, ep0: number, sp0: number, par0: number,
  depth: number, budget: Budget,
): number[] | null {
  const path: number[] = [];
  let found: number[] | null = null;
  const dfs = (cp: number, ep: number, sp: number, par: number, d: number, prevFace: number): void => {
    if (budget.aborted || found !== null) return;
    if (++budget.n > budget.limit) { budget.aborted = true; return; }
    const rem = depth - d;
    const h = Math.max(
      T.cpSliceParityPrun[(sp * 40320 + cp) * 2 + par],
      T.epSliceParityPrun[(sp * 40320 + ep) * 2 + par],
    );
    if (h > rem) return;
    if (rem === 0) {
      if (cp === 0 && ep === 0 && sp === 0) found = [...path];
      return;
    }
    for (const m of PHASE2_MOVES) {
      const face = FACE_OF[m];
      if (face === prevFace) continue;
      if (prevFace >= 0 && face === OPPOSITE[prevFace] && face < prevFace) continue;
      path.push(m);
      dfs(
        T.cpMove[cp * 18 + m], T.epUDMove[ep * 18 + m],
        T.slicePermMove[sp * 18 + m], par ^ T.parityMove[m], d + 1, face,
      );
      path.pop();
      if (budget.aborted || found !== null) return;
    }
  };
  dfs(cp0, ep0, sp0, par0, 0, -1);
  return found;
}

// Deterministic per-cube work budgets (nodes, never wall time). Phase 2 is
// tried briefly on many phase-1 solutions: a solution whose phase 2 is short
// is found within a small budget, while a hard one is skipped, not chased.
const NODES_PER_CUBE = 300000000;
const PHASE1_SOLUTIONS = 12000;
const PHASE2_NODES_PER_ATTEMPT = 2000000;

function solveCube(T: Tables, facelets: string): number[] | null {
  const start = parseFacelets(facelets);
  if (isSolved(start)) return [];
  const tw = twistOf(start.co);
  const fl = flipOf(start.eo);
  const sl = sliceOf(start.ep);
  const h1 = Math.max(T.flipSlicePrun[sl * 2048 + fl], T.twistSlicePrun[sl * 2187 + tw]);
  const used = { n: 0 };
  let best: number[] | null = null;
  let bestLen = Infinity;
  // Phase-1 depth is unknown: h1 is only a lower bound, so climb from it until
  // phase-1 solutions appear (usually a few depths above h1), then try one
  // deeper phase-1 depth as well — it can shorten phase 2 by more than one.
  let foundD1 = -1;
  for (let d1 = h1; d1 <= 14 && d1 < bestLen && used.n < NODES_PER_CUBE; d1++) {
    if (foundD1 >= 0 && d1 > foundD1 + 2) break;
    const enumBudget: Budget = { n: 0, limit: NODES_PER_CUBE - used.n, aborted: false };
    const sols = enumPhase1(T, tw, fl, sl, d1, PHASE1_SOLUTIONS, enumBudget);
    used.n += enumBudget.n;
    if (sols.length === 0) continue;
    if (foundD1 < 0) foundD1 = d1;
    for (const s1 of sols) {
      if (d1 >= bestLen || used.n >= NODES_PER_CUBE) break;
      // Phase-2 coordinates (corner permutation, U/D edge permutation, slice
      // permutation) are only defined for states in G1, and a phase-1 move
      // carries slice edges out of the slice — so carry the phase-1 solution
      // through the full cubie state and read the coordinates off the result.
      let cube = start;
      for (const m of s1) cube = applyCubie(cube, MOVES[m]);
      const cp = cpCoordOf(cube.cp);
      const ep = epUDCoordOf(cube.ep);
      const sp = slicePermOf(cube.ep);
      const par = parityOfPerm(cube.cp);
      const limit = Math.min(bestLen - d1 - 1, 18);
      if (limit < 0) continue;
      const h2 = Math.max(
        T.cpSliceParityPrun[(sp * 40320 + cp) * 2 + par],
        T.epSliceParityPrun[(sp * 40320 + ep) * 2 + par],
      );
      if (h2 > limit) continue;
      // A short phase 2 is found within a small budget; a hard one is
      // abandoned so the budget reaches the other phase-1 solutions.
      const p2Budget: Budget = { n: 0, limit: PHASE2_NODES_PER_ATTEMPT, aborted: false };
      for (let d2 = h2; d2 <= limit; d2++) {
        const s2 = searchPhase2(T, cp, ep, sp, par, d2, p2Budget);
        if (s2 !== null) {
          best = [...s1, ...s2];
          bestLen = d1 + d2;
          break;
        }
        if (p2Budget.aborted) break;
      }
      used.n += p2Budget.n;
      if (bestLen <= 18) return best;
    }
    // A 19-move answer is good enough to stop after the extra phase-1 depths.
    if (best !== null && bestLen <= 19 && d1 >= foundD1 + 2) return best;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Main: solve every instance in one run.
// ---------------------------------------------------------------------------
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const T = buildTables();
for (const id of readdirSync(INPUT).sort()) {
  const facelets = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
  let moves: number[] | null = null;
  try {
    moves = solveCube(T, facelets);
  } catch {
    moves = null;
  }
  // Write the answer only if it verifiably solves this cube; otherwise an
  // empty (valid-format, zero-point) answer keeps the other cubes safe.
  let text = '\n';
  if (moves !== null) {
    const end = moves.reduce((s, m) => applyCubie(s, MOVES[m]), parseFacelets(facelets));
    if (isSolved(end)) text = moves.map((m) => MOVE_NAME[m]).join(' ') + '\n';
  }
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), text);
}
