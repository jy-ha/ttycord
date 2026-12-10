/**
 * A small QR Code encoder (byte mode, error correction level M).
 *
 * Discord's remote login hands out a short `https://discord.com/ra/<id>` URL
 * and expects it to be shown as a QR code. Pulling in a QR library would break
 * the zero-dependency rule, so this module implements just the subset the
 * login needs — versions 1 through 10, which is plenty for a 67-byte URL.
 *
 * The implementation follows ISO/IEC 18004: Reed-Solomon over GF(256) with the
 * 0x11D primitive, the eight data masks with their penalty scores, BCH format
 * and version blocks, and standard module placement. It is not a general QR
 * library: no kanji mode, no structured append, no automatic EC selection.
 */

const MODE_BYTE = 0b0100;

/**
 * Error-correction level M block layout per version, indexed by version.
 * `ec` is the number of Reed-Solomon codewords per block and `groups` lists
 * `[blockCount, dataCodewordsPerBlock]` pairs.
 */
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

/** Alignment-pattern centre coordinates per version (empty for version 1). */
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

const MAX_VERSION = 10;
const QUIET_ZONE = 4;

function versionInfo(version) {
  const info = BLOCKS_M[version];
  if (!info) throw new Error(`unsupported QR version: ${version}`);
  return info;
}

/** Data codewords available at this version (byte mode, EC level M). */
function dataCodewords(version) {
  return versionInfo(version).groups.reduce((sum, [count, size]) => sum + count * size, 0);
}

function byteCapacity(version) {
  const bits = dataCodewords(version) * 8;
  const countBits = version < 10 ? 8 : 16;
  return Math.max(0, Math.floor((bits - 4 - countBits) / 8));
}

/** Smallest version that fits `byteLength` bytes, or throw. */
export function pickVersion(byteLength, maxVersion = MAX_VERSION) {
  for (let version = 1; version <= maxVersion; version += 1) {
    if (byteCapacity(version) >= byteLength) return version;
  }
  throw new Error(
    `QR payload of ${byteLength} bytes does not fit in version ${maxVersion} (EC level M)`,
  );
}

// ---------------------------------------------------------------- GF(256)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGaloisField() {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** Generator polynomial for `degree` EC codewords, highest degree first. */
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const alpha = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], alpha);
    }
    poly = next;
  }
  return poly;
}

/** Reed-Solomon remainder for one block. */
function rsEncode(data, ecLength) {
  const generator = rsGenerator(ecLength);
  const remainder = new Array(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.shift();
    remainder.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecLength; i += 1) {
        remainder[i] ^= gfMul(generator[i + 1], factor);
      }
    }
  }
  return remainder;
}

// ----------------------------------------------------------- bit assembly
function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
}

function dataBytesFor(bytes, version) {
  const total = dataCodewords(version);
  const bits = [];
  pushBits(bits, MODE_BYTE, 4);
  pushBits(bits, bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) pushBits(bits, byte, 8);

  const capacity = total * 8;
  const terminator = Math.min(4, capacity - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    out.push(byte);
  }
  // Alternating pad codewords are part of the spec.
  const pads = [0xec, 0x11];
  for (let i = 0; out.length < total; i += 1) out.push(pads[i % 2]);
  if (out.length !== total) throw new Error('QR data length mismatch');
  return out;
}

/** Split data codewords into blocks, add EC, and interleave both halves. */
function codewordsFor(bytes, version) {
  const { ec, groups } = versionInfo(version);
  const data = dataBytesFor(bytes, version);
  const blocks = [];
  let offset = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i += 1) {
      const chunk = data.slice(offset, offset + size);
      offset += size;
      blocks.push({ data: chunk, ec: rsEncode(chunk, ec) });
    }
  }
  if (offset !== data.length) throw new Error('QR block split mismatch');

  const out = [];
  const maxData = Math.max(...blocks.map((block) => block.data.length));
  for (let i = 0; i < maxData; i += 1) {
    for (const block of blocks) {
      if (i < block.data.length) out.push(block.data[i]);
    }
  }
  for (let i = 0; i < ec; i += 1) {
    for (const block of blocks) out.push(block.ec[i]);
  }
  return out;
}

// --------------------------------------------------------------- matrices
function emptyMatrix(size) {
  return Array.from({ length: size }, () => new Array(size).fill(null));
}

function setFinder(matrix, top, left) {
  const size = matrix.length;
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const row = top + r;
      const col = left + c;
      if (row < 0 || col < 0 || row >= size || col >= size) continue;
      const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const dark =
        inside &&
        (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      matrix[row][col] = dark;
    }
  }
}

function setAlignment(matrix, centerRow, centerCol) {
  for (let r = -2; r <= 2; r += 1) {
    for (let c = -2; c <= 2; c += 1) {
      matrix[centerRow + r][centerCol + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
    }
  }
}

function bchDigit(value) {
  let digit = 0;
  let v = value;
  while (v !== 0) {
    digit += 1;
    v >>>= 1;
  }
  return digit;
}

function bchRemainder(value, generator) {
  let v = value;
  while (bchDigit(v) - bchDigit(generator) >= 0) {
    v ^= generator << (bchDigit(v) - bchDigit(generator));
  }
  return v;
}

/** 15-bit format block for EC level M (bits 00) and a mask pattern. */
function formatBits(mask) {
  const data = (0b00 << 3) | mask;
  const bits = ((data << 10) | bchRemainder(data << 10, 0x537)) ^ 0x5412;
  return bits;
}

/** 18-bit version block for version >= 7. */
function versionBits(version) {
  return (version << 12) | bchRemainder(version << 12, 0x1f25);
}

function placeFormat(matrix, mask) {
  const size = matrix.length;
  const bits = formatBits(mask);
  for (let i = 0; i < 15; i += 1) {
    const dark = ((bits >>> i) & 1) === 1;
    // Around the top-left finder, then down the left column.
    if (i < 6) matrix[i][8] = dark;
    else if (i < 8) matrix[i + 1][8] = dark;
    else matrix[size - 15 + i][8] = dark;
  }
  for (let i = 0; i < 15; i += 1) {
    const dark = ((bits >>> i) & 1) === 1;
    if (i < 8) matrix[8][size - i - 1] = dark;
    else if (i < 9) matrix[8][15 - i] = dark;
    else matrix[8][15 - i - 1] = dark;
  }
  // The module above the bottom-left finder is always dark.
  matrix[size - 8][8] = true;
}

function placeVersion(matrix, version) {
  if (version < 7) return;
  const size = matrix.length;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1;
    matrix[Math.floor(i / 3)][size - 11 + (i % 3)] = dark;
    matrix[size - 11 + (i % 3)][Math.floor(i / 3)] = dark;
  }
}

function placeFunctionPatterns(matrix, version) {
  const size = matrix.length;
  setFinder(matrix, 0, 0);
  setFinder(matrix, 0, size - 7);
  setFinder(matrix, size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    matrix[6][i] = dark;
    matrix[i][6] = dark;
  }

  const positions = ALIGN[version];
  const last = size - 7;
  for (const row of positions) {
    for (const col of positions) {
      if (
        (row === 6 && col === 6) ||
        (row === 6 && col === last) ||
        (row === last && col === 6)
      ) {
        continue;
      }
      setAlignment(matrix, row, col);
    }
  }
}

export function maskBit(mask, row, col) {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      throw new Error(`invalid QR mask: ${mask}`);
  }
}

function placeData(matrix, codewords, mask) {
  const size = matrix.length;
  let row = size - 1;
  let direction = -1;
  let bitIndex = 7;
  let byteIndex = 0;

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (;;) {
      for (let c = 0; c < 2; c += 1) {
        const x = col - c;
        if (matrix[row][x] !== null) continue;
        let dark = false;
        if (byteIndex < codewords.length) {
          dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1;
        }
        if (maskBit(mask, row, x)) dark = !dark;
        matrix[row][x] = dark;
        bitIndex -= 1;
        if (bitIndex === -1) {
          byteIndex += 1;
          bitIndex = 7;
        }
      }
      row += direction;
      if (row < 0 || row >= size) {
        row -= direction;
        direction = -direction;
        break;
      }
    }
  }
}

function penalty(matrix) {
  const size = matrix.length;
  let score = 0;

  // Rule 1: runs of five or more identical modules.
  const scoreLine = (get) => {
    let run = 1;
    for (let i = 1; i < size; i += 1) {
      if (get(i) === get(i - 1)) {
        run += 1;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  };
  for (let r = 0; r < size; r += 1) scoreLine((c) => matrix[r][c]);
  for (let c = 0; c < size; c += 1) scoreLine((r) => matrix[r][c]);

  // Rule 2: 2x2 blocks of one colour.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const value = matrix[r][c];
      if (
        value === matrix[r][c + 1] &&
        value === matrix[r + 1][c] &&
        value === matrix[r + 1][c + 1]
      ) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with four light modules beside them.
  const pattern = [true, false, true, true, true, false, true];
  const matches = (get, start, step) => {
    for (let i = 0; i < pattern.length; i += 1) {
      if (get(start + i * step) !== pattern[i]) return false;
    }
    return true;
  };
  const quiet = (get, start, step, length) => {
    for (let i = 0; i < length; i += 1) {
      const index = start + i * step;
      if (index < 0 || index >= size) return false;
      if (get(index)) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r += 1) {
    const get = (c) => matrix[r][c];
    for (let c = 0; c <= size - 7; c += 1) {
      if (!matches(get, c, 1)) continue;
      if (quiet(get, c - 4, 1, 4) || quiet(get, c + 7, 1, 4)) score += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    const get = (r) => matrix[r][c];
    for (let r = 0; r <= size - 7; r += 1) {
      if (!matches(get, r, 1)) continue;
      if (quiet(get, r - 4, 1, 4) || quiet(get, r + 7, 1, 4)) score += 40;
    }
  }

  // Rule 4: deviation from a 50/50 dark ratio.
  let dark = 0;
  for (const row of matrix) for (const cell of row) if (cell) dark += 1;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

function buildMatrix(version, codewords, mask) {
  const size = version * 4 + 17;
  const matrix = emptyMatrix(size);
  placeFunctionPatterns(matrix, version);
  placeFormat(matrix, mask);
  placeVersion(matrix, version);
  placeData(matrix, codewords, mask);
  return matrix;
}

/** Encode a UTF-8 string and return `{ version, size, mask, modules }`. */
export function encodeQr(text, { version = 0 } = {}) {
  const bytes = Buffer.from(String(text), 'utf8');
  const chosen = version || pickVersion(bytes.length);
  const codewords = codewordsFor(bytes, chosen);

  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const matrix = buildMatrix(chosen, codewords, mask);
    const score = penalty(matrix);
    if (!best || score < best.score) best = { mask, matrix, score };
  }

  return {
    version: chosen,
    size: best.matrix.length,
    mask: best.mask,
    modules: best.matrix,
  };
}

/** Copy a matrix into a larger grid with a light quiet zone. */
export function withQuietZone(modules, quietZone = QUIET_ZONE) {
  const size = modules.length;
  const total = size + quietZone * 2;
  const out = Array.from({ length: total }, () => new Array(total).fill(false));
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      out[r + quietZone][c + quietZone] = Boolean(modules[r][c]);
    }
  }
  return out;
}

/**
 * Render a matrix for a terminal.
 *
 * Two module rows share one character cell via U+2580 (upper half block), with
 * explicit black/white colours so the result does not depend on the user's
 * theme. `color: false` prints plain block characters instead, which keeps
 * piped output readable.
 */
export function renderQrTerminal(modules, { quietZone = QUIET_ZONE, color = true } = {}) {
  const grid = withQuietZone(modules, quietZone);
  const total = grid.length;
  const lines = [];
  for (let y = 0; y < total; y += 2) {
    let line = '';
    for (let x = 0; x < total; x += 1) {
      const top = grid[y][x];
      const bottom = y + 1 < total ? grid[y + 1][x] : false;
      if (color) {
        line += `\x1b[38;2;${top ? '0;0;0' : '255;255;255'}m`;
        line += `\x1b[48;2;${bottom ? '0;0;0' : '255;255;255'}m`;
        line += '▀';
      } else {
        line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
      }
    }
    lines.push(color ? `${line}\x1b[0m` : line);
  }
  return lines.join('\n');
}

export { MAX_VERSION, QUIET_ZONE };
