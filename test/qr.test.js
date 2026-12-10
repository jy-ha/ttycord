import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_VERSION,
  encodeQr,
  maskBit,
  pickVersion,
  renderQrTerminal,
  withQuietZone,
} from '../src/qr.js';

// Independent copy of the version/EC table, used only to take the encoder's
// output apart again. Keeping the test's table separate means a typo in the
// module cannot silently agree with itself.
const BLOCKS_M = [
  null,
  { ec: 10, groups: [[1, 16]] },
  { ec: 16, groups: [[1, 28]] },
  { ec: 26, groups: [[1, 44]] },
  { ec: 18, groups: [[2, 32]] },
  { ec: 24, groups: [[2, 43]] },
  { ec: 16, groups: [[4, 27]] },
  { ec: 18, groups: [[4, 31]] },
  { ec: 22, groups: [[2, 38], [2, 39]] },
  { ec: 22, groups: [[3, 36], [2, 37]] },
  { ec: 26, groups: [[4, 43], [1, 44]] },
];

const ALIGN = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

function mul(a, b) {
  let result = 0;
  let x = a;
  let y = b;
  while (y) {
    if (y & 1) result ^= x;
    y >>= 1;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  return result;
}

function alphaPower(k) {
  let value = 1;
  for (let i = 0; i < k; i += 1) value = mul(value, 2);
  return value;
}

/** Evaluate a codeword polynomial at alpha^k (highest degree first). */
function syndrome(codewords, k) {
  const x = alphaPower(k);
  let sum = 0;
  for (const byte of codewords) sum = mul(sum, x) ^ byte;
  return sum;
}

function functionMap(version) {
  const size = version * 4 + 17;
  const map = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (r, c) => {
    if (r >= 0 && c >= 0 && r < size && c < size) map[r][c] = true;
  };

  for (const [top, left] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) mark(top + r, left + c);
    }
  }

  for (let i = 0; i < size; i += 1) {
    mark(6, i);
    mark(i, 6);
  }

  const last = size - 7;
  for (const row of ALIGN[version]) {
    for (const col of ALIGN[version]) {
      if ((row === 6 && col === 6) || (row === 6 && col === last) || (row === last && col === 6)) {
        continue;
      }
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) mark(row + r, col + c);
      }
    }
  }

  // Format information, plus the fixed dark module.
  for (const row of [0, 1, 2, 3, 4, 5, 7, 8]) mark(row, 8);
  for (const col of [0, 1, 2, 3, 4, 5, 7, 8]) mark(8, col);
  for (let i = size - 8; i < size; i += 1) {
    mark(i, 8);
    mark(8, i);
  }

  if (version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        mark(i, size - 11 + j);
        mark(size - 11 + j, i);
      }
    }
  }

  return map;
}

function readCodewords(matrix, version, mask) {
  const size = matrix.length;
  const fn = functionMap(version);
  const bits = [];
  let row = size - 1;
  let direction = -1;

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (;;) {
      for (let c = 0; c < 2; c += 1) {
        const x = col - c;
        if (fn[row][x]) continue;
        let value = Boolean(matrix[row][x]);
        if (maskBit(mask, row, x)) value = !value;
        bits.push(value ? 1 : 0);
      }
      row += direction;
      if (row < 0 || row >= size) {
        row -= direction;
        direction = -direction;
        break;
      }
    }
  }

  const codewords = [];
  const { ec, groups } = BLOCKS_M[version];
  const blockCount = groups.reduce((sum, [count]) => sum + count, 0);
  const totalCodewords = groups.reduce((sum, [count, size]) => sum + count * size, 0) + ec * blockCount;
  // Versions 2–6 carry seven remainder bits after the last codeword.
  for (let i = 0; i < totalCodewords * 8; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] || 0);
    codewords.push(byte);
  }
  return codewords;
}

function deinterleave(codewords, version) {
  const { ec, groups } = BLOCKS_M[version];
  const sized = [];
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i += 1) sized.push({ size, data: [], ec: [] });
  }
  const maxData = Math.max(...groups.map(([, size]) => size));
  let at = 0;
  for (let i = 0; i < maxData; i += 1) {
    for (const block of sized) {
      if (i < block.size) {
        block.data.push(codewords[at]);
        at += 1;
      }
    }
  }
  for (let i = 0; i < ec; i += 1) {
    for (const block of sized) {
      block.ec.push(codewords[at]);
      at += 1;
    }
  }
  assert.equal(at, codewords.length, 'all codewords consumed');
  return sized;
}

function readFormat(matrix) {
  const size = matrix.length;
  let bits = 0;
  for (let i = 0; i < 15; i += 1) {
    let dark;
    if (i < 6) dark = matrix[i][8];
    else if (i < 8) dark = matrix[i + 1][8];
    else dark = matrix[size - 15 + i][8];
    if (dark) bits |= 1 << i;
  }
  return bits;
}

function bchRemainder(value, generator) {
  let v = value;
  const digits = (n) => {
    let d = 0;
    while (n) {
      d += 1;
      n >>>= 1;
    }
    return d;
  };
  while (digits(v) - digits(generator) >= 0) {
    v ^= generator << (digits(v) - digits(generator));
  }
  return v;
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

test('pickVersion uses the byte-mode capacity of each version', () => {
  assert.equal(pickVersion(1), 1);
  assert.equal(pickVersion(14), 1);
  assert.equal(pickVersion(15), 2);
  assert.equal(pickVersion(26), 2);
  assert.equal(pickVersion(27), 3);
  assert.equal(pickVersion(84), 5);
  assert.equal(pickVersion(85), 6);
  assert.equal(pickVersion(180), 9);
  assert.equal(pickVersion(213), 10);
  assert.throws(() => pickVersion(214), /does not fit/);
});

test('encodeQr returns a square matrix sized for the chosen version', () => {
  for (const length of [10, 30, 67, 100, 150, 200]) {
    const text = 'a'.repeat(length);
    const { version, size, modules } = encodeQr(text);
    assert.equal(size, version * 4 + 17);
    assert.ok(version <= MAX_VERSION);
    assert.equal(modules.length, size);
    for (const row of modules) {
      assert.equal(row.length, size);
      for (const cell of row) assert.equal(typeof cell, 'boolean');
    }
  }
});

test('finder patterns and timing lines are in place', () => {
  const { modules, size } = encodeQr('ttycord qr structure');
  const corners = [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ];
  for (const [top, left] of corners) {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const ring = r === 0 || r === 6 || c === 0 || c === 6;
        const centre = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        assert.equal(modules[top + r][left + c], ring || centre, `finder ${top},${left} ${r},${c}`);
      }
    }
    // Separator runs are light.
    for (let i = 0; i < 8; i += 1) {
      const r = top - 1;
      const c = left + i;
      if (r >= 0 && c >= 0 && c < size) assert.equal(modules[r][c], false);
      if (c === left - 1 && r >= 0) assert.equal(modules[r][c], false);
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(modules[6][i], i % 2 === 0, `timing row at ${i}`);
    assert.equal(modules[i][6], i % 2 === 0, `timing column at ${i}`);
  }
  assert.equal(modules[size - 8][8], true, 'dark module');
});

test('format information carries EC level M and a valid BCH remainder', () => {
  for (let mask = 0; mask < 8; mask += 1) {
    const { modules, mask: chosen } = encodeQr('x'.repeat(20));
    // Force a specific mask by rebuilding through the public API is not
    // possible, so verify every mask's encoding mathematically instead.
    const data = (0b00 << 3) | mask;
    const expected = ((data << 10) | bchRemainder(data << 10, 0x537)) ^ 0x5412;
    assert.equal(bchRemainder(expected ^ 0x5412, 0x537), 0);
    if (mask === chosen) assert.equal(readFormat(modules), expected);
  }
  // The well-known EC-M / mask-0 block.
  const data = 0;
  assert.equal(((data << 10) | bchRemainder(data << 10, 0x537)) ^ 0x5412, 0x5412);
});

test('every block is a valid Reed-Solomon codeword', () => {
  for (const length of [5, 20, 67, 120, 150, 200]) {
    const text = 'r'.repeat(length);
    const { version, modules, mask } = encodeQr(text);
    const codewords = readCodewords(modules, version, mask);
    const blocks = deinterleave(codewords, version);
    for (const block of blocks) {
      const full = [...block.data, ...block.ec];
      for (let k = 0; k < block.ec.length; k += 1) {
        assert.equal(syndrome(full, k), 0, `v${version} syndrome ${k}`);
      }
    }
  }
});

test('quiet zone and terminal renderer keep the module grid intact', () => {
  const { modules } = encodeQr('https://discord.com/ra/' + 'a'.repeat(43));
  const padded = withQuietZone(modules, 4);
  assert.equal(padded.length, modules.length + 8);
  for (let i = 0; i < padded.length; i += 1) {
    assert.equal(padded[i][0], false);
    assert.equal(padded[0][i], false);
    assert.equal(padded[padded.length - 1][i], false);
    assert.equal(padded[i][padded.length - 1], false);
  }

  const colored = renderQrTerminal(modules, { color: true });
  const coloredLines = colored.split('\n');
  assert.equal(coloredLines.length, Math.ceil(padded.length / 2));
  assert.match(coloredLines[0], /\x1b\[38;2;/);
  for (const line of coloredLines) {
    assert.equal(stripAnsi(line).length, padded.length);
  }

  const plain = renderQrTerminal(modules, { color: false });
  const plainLines = plain.split('\n');
  for (const line of plainLines) assert.equal([...line].length, padded.length);
  assert.equal(plain.includes('\x1b'), false);
});
