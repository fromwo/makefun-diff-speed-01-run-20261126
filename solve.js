// Fast drop-in for makefun-diff 1.0.0.
//
// Written from scratch from the competition brief: for an input
// { old, new } (two texts) run() returns makefun-diff's patch of the
// input as one JSON string.
//
// Semantics (from the brief):
// - A text is cut into lines after every \n (the only separator; a \r is
//   part of its line). A last line with no \n is a line too. Two lines are
//   equal only when they are the same code units, newline or its absence
//   included.
// - The edit script keeps the common prefix of lines, then the common
//   suffix of the lines left. Between them runs Myers's greedy search from
//   the first lines: on each diagonal it keeps the path reaching furthest
//   into the old text; when a deletion and an insertion reach the same
//   point the deletion's path is kept; it never moves past either text's
//   end, prunes no edge diagonal, and follows every run of lines equal in
//   both as far as it goes. The first path to reach both ends is the
//   script.
// - The patch: a line `makefun-diff/1 old=N new=M hunks=H deleted=D
//   inserted=I`, then per hunk a line `@ os ol ns nl` (os one more than the
//   old lines before the hunk, ol the old lines it covers, ns and nl the
//   same in the new text) and one line per line it covers: `=` and the line
//   if kept, `-` if deleted, `+` if inserted. Each run of changes lists
//   its deletions before its insertions and shows up to 3 kept lines
//   before and after it; two runs at most 6 kept lines apart share a hunk.
//   A line that ends its text with no newline is written with one and
//   followed by a line `%`. Identical texts are the first line alone.
//
// Speed: lines are interned to small integers once per case (one Map, no
// cross-case caching), the search runs on Int32Arrays, and the trace keeps
// one snapshot per depth so backtracking is a straight walk. No
// dependencies, no I/O, no allocation that scales with the text beyond
// the trace (one Int32Array per depth, (D+1)^2 integers total).

const KEEP = 0;
const DEL = 1;
const INS = 2;

// Cut a text into lines, each keeping its trailing '\n' except possibly
// the last line. '' has no lines.
function splitLines(text) {
  if (text.length === 0) return [];
  const parts = text.split('\n');
  const endsWithNL = text.charCodeAt(text.length - 1) === 10;
  const count = endsWithNL ? parts.length - 1 : parts.length;
  const lines = new Array(count);
  for (let i = 0; i < count; i++) {
    lines[i] = i === count - 1 && !endsWithNL ? parts[i] : parts[i] + '\n';
  }
  return lines;
}

// Myers greedy search on the middle region oldIds[a0..a0+n),
// newIds[b0..b0+m). Returns the edit ops of the middle region as three
// parallel arrays (kinds, absolute old line index, absolute new line
// index), in forward order. kind 0 = keep, 1 = delete, 2 = insert.
function myersMiddle(oldIds, a0, n, newIds, b0, m) {
  // Zero-based views of the middle region: the snake then indexes a[x].
  const a = oldIds.subarray(a0, a0 + n);
  const b = newIds.subarray(b0, b0 + m);
  const max = n + m;
  const off = max;
  // Working V array, indexed by k + off. V[1] = 0 before depth 0.
  const v = new Int32Array(2 * max + 1);
  const trace = [];
  let foundD = -1;
  for (let d = 0; d <= max; d++) {
    // Snapshot this depth's V for k in [-d, d] (step 2), filled as the
    // search computes each diagonal: index k + d.
    const snap = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      const ki = k + off;
      let x;
      if (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) {
        x = v[ki + 1]; // insertion (down): deletion loses the tie
      } else {
        x = v[ki - 1] + 1; // deletion (right)
      }
      let y = x - k;
      // Snake: follow every run of equal lines as far as it goes.
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[ki] = x;
      snap[k + d] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    trace.push(snap);
    if (foundD !== -1) break;
  }
  const D = foundD;

  // Backtrack from (n, m) at depth D to (0, 0).
  const kinds = [];
  const aIdx = [];
  const bIdx = [];
  let x = n;
  let y = m;
  for (let d = D; d > 0; d--) {
    const vPrev = trace[d - 1];
    const op = d - 1; // offset of vPrev: index = k + (d - 1)
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && vPrev[k - 1 + op] < vPrev[k + 1 + op])) {
      prevK = k + 1; // came from an insertion
    } else {
      prevK = k - 1; // came from a deletion
    }
    const prevX = vPrev[prevK + op];
    const prevY = prevX - prevK;
    const isIns = prevK === k + 1;
    const sx = prevX + (isIns ? 0 : 1);
    const sy = prevY + (isIns ? 1 : 0);
    while (x > sx) {
      x--;
      y--;
      kinds.push(KEEP);
      aIdx.push(a0 + x);
      bIdx.push(b0 + y);
    }
    if (isIns) {
      y--;
      kinds.push(INS);
      aIdx.push(-1);
      bIdx.push(b0 + y);
    } else {
      x--;
      kinds.push(DEL);
      aIdx.push(a0 + x);
      bIdx.push(-1);
    }
  }
  // Depth 0: the remaining snake from (0, 0).
  while (x > 0) {
    x--;
    y--;
    kinds.push(KEEP);
    aIdx.push(a0 + x);
    bIdx.push(b0 + y);
  }
  kinds.reverse();
  aIdx.reverse();
  bIdx.reverse();
  return [kinds, aIdx, bIdx];
}

// Build the patch text for the full op lists.
function buildPatch(oldLines, newLines, kinds, aIdx, bIdx) {
  const N = oldLines.length;
  const M = newLines.length;
  const total = kinds.length;

  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < total; i++) {
    if (kinds[i] === DEL) deleted++;
    else if (kinds[i] === INS) inserted++;
  }

  // Change runs: maximal spans of non-keep ops. Two runs at most 6 kept
  // lines apart share a hunk; a hunk shows up to 3 kept lines before and
  // after its runs.
  const hunks = []; // [opStart, opEnd)
  let i = 0;
  while (i < total) {
    if (kinds[i] === KEEP) {
      i++;
      continue;
    }
    // First run of this hunk.
    let runStart = i;
    while (i < total && kinds[i] !== KEEP) i++;
    let runEnd = i;
    // Merge following runs while the kept gap between them is <= 6.
    for (;;) {
      let j = runEnd;
      while (j < total && kinds[j] === KEEP) j++;
      if (j >= total) break;
      if (j - runEnd > 6) break;
      while (j < total && kinds[j] !== KEEP) j++;
      runEnd = j;
    }
    const opStart = runStart - Math.min(3, Math.max(0, runStart - (hunks.length ? hunks[hunks.length - 1][1] : 0)));
    const opEnd = runEnd + Math.min(3, total - runEnd);
    hunks.push([opStart, opEnd]);
    i = runEnd;
  }

  const out = [];
  out.push(`makefun-diff/1 old=${N} new=${M} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`);

  // Emit one line of the patch. A line ending its text with no newline is
  // written with one and followed by a `%` line.
  function emit(prefix, line, noNL) {
    if (noNL) {
      out.push(prefix + line + '\n');
      out.push('%\n');
    } else {
      out.push(prefix + line);
    }
  }

  let oldPos = 0; // old lines consumed by ops before the current one
  let newPos = 0;
  let h = 0;
  let op = 0;
  while (h < hunks.length) {
    const [hs, he] = hunks[h];
    // Advance the counters to the hunk start.
    while (op < hs) {
      if (kinds[op] === KEEP) {
        oldPos++;
        newPos++;
      } else if (kinds[op] === DEL) {
        oldPos++;
      } else {
        newPos++;
      }
      op++;
    }
    // Count the hunk's coverage.
    let ol = 0;
    let nl = 0;
    for (let t = hs; t < he; t++) {
      if (kinds[t] === KEEP) {
        ol++;
        nl++;
      } else if (kinds[t] === DEL) {
        ol++;
      } else {
        nl++;
      }
    }
    out.push(`@ ${oldPos + 1} ${ol} ${newPos + 1} ${nl}\n`);
    // Emit the hunk's ops; within each change run, deletions first.
    while (op < he) {
      if (kinds[op] === KEEP) {
        const ai = aIdx[op];
        const line = oldLines[ai];
        const noNL = ai === N - 1 && line.charCodeAt(line.length - 1) !== 10;
        emit('=', line, noNL);
        oldPos++;
        newPos++;
        op++;
      } else {
        // One change run: emit its deletions, then its insertions.
        const runStart = op;
        while (op < he && kinds[op] !== KEEP) op++;
        for (let t = runStart; t < op; t++) {
          if (kinds[t] === DEL) {
            const ai = aIdx[t];
            const line = oldLines[ai];
            const noNL = ai === N - 1 && line.charCodeAt(line.length - 1) !== 10;
            emit('-', line, noNL);
            oldPos++;
          }
        }
        for (let t = runStart; t < op; t++) {
          if (kinds[t] === INS) {
            const bi = bIdx[t];
            const line = newLines[bi];
            const noNL = bi === M - 1 && line.charCodeAt(line.length - 1) !== 10;
            emit('+', line, noNL);
            newPos++;
          }
        }
      }
    }
    h++;
  }
  return out.join('');
}

function diffPatch(oldText, newText) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const N = oldLines.length;
  const M = newLines.length;

  // Intern lines to ids (one Map per case, nothing carried over).
  const ids = new Map();
  const oldIds = new Int32Array(N);
  const newIds = new Int32Array(M);
  for (let i = 0; i < N; i++) {
    const line = oldLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    oldIds[i] = id;
  }
  for (let j = 0; j < M; j++) {
    const line = newLines[j];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    newIds[j] = id;
  }

  // Common prefix, then common suffix of what is left.
  let a0 = 0;
  while (a0 < N && a0 < M && oldIds[a0] === newIds[a0]) a0++;
  let a1 = N;
  let b1 = M;
  while (a1 > a0 && b1 > a0 && oldIds[a1 - 1] === newIds[b1 - 1]) {
    a1--;
    b1--;
  }
  const n = a1 - a0;
  const m = b1 - a0;

  let kinds;
  let aIdx;
  let bIdx;
  if (n === 0 && m === 0) {
    kinds = [];
    aIdx = [];
    bIdx = [];
    for (let i = 0; i < a0; i++) {
      kinds.push(KEEP);
      aIdx.push(i);
      bIdx.push(i);
    }
    for (let j = 0; j < N - a1; j++) {
      kinds.push(KEEP);
      aIdx.push(a1 + j);
      bIdx.push(b1 + j);
    }
  } else if (n === 0) {
    // Only insertions in the middle.
    kinds = [];
    aIdx = [];
    bIdx = [];
    for (let i = 0; i < a0; i++) {
      kinds.push(KEEP);
      aIdx.push(i);
      bIdx.push(i);
    }
    for (let j = 0; j < m; j++) {
      kinds.push(INS);
      aIdx.push(-1);
      bIdx.push(a0 + j);
    }
    for (let j = 0; j < N - a1; j++) {
      kinds.push(KEEP);
      aIdx.push(a1 + j);
      bIdx.push(b1 + j);
    }
  } else if (m === 0) {
    // Only deletions in the middle.
    kinds = [];
    aIdx = [];
    bIdx = [];
    for (let i = 0; i < a0; i++) {
      kinds.push(KEEP);
      aIdx.push(i);
      bIdx.push(i);
    }
    for (let i = 0; i < n; i++) {
      kinds.push(DEL);
      aIdx.push(a0 + i);
      bIdx.push(-1);
    }
    for (let j = 0; j < N - a1; j++) {
      kinds.push(KEEP);
      aIdx.push(a1 + j);
      bIdx.push(b1 + j);
    }
  } else {
    const [mk, ma, mb] = myersMiddle(oldIds, a0, n, newIds, a0, m);
    // Prefix keeps.
    const pk = new Array(a0);
    const pa = new Array(a0);
    const pb = new Array(a0);
    for (let i = 0; i < a0; i++) {
      pk[i] = KEEP;
      pa[i] = i;
      pb[i] = i;
    }
    kinds = pk.concat(mk);
    aIdx = pa.concat(ma);
    bIdx = pb.concat(mb);
    // Suffix keeps.
    for (let j = 0; j < N - a1; j++) {
      kinds.push(KEEP);
      aIdx.push(a1 + j);
      bIdx.push(b1 + j);
    }
  }
  return buildPatch(oldLines, newLines, kinds, aIdx, bIdx);
}

export function run(input) {
  return JSON.stringify(diffPatch(input.old, input.new));
}
