/**
 * Zero-dependency ISO/IEC 18004 QR Code (Byte mode, ECC Level M, Versions 1..10) SVG generator.
 * Pure local computation — zero network requests, zero third-party packages.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ISO/IEC 18004 Table 9 — ECC Level M, Versions 1..10
// Each entry: { ver, totalData, eccPerBlock, blocks: [[count, dataWords], ...], align, verBits }
const QR_SPECS_M = [
  { ver: 1, totalData: 16, eccPerBlock: 10, blocks: [[1, 16]], align: [], verBits: 0 },
  { ver: 2, totalData: 28, eccPerBlock: 16, blocks: [[1, 28]], align: [6, 18], verBits: 0 },
  { ver: 3, totalData: 44, eccPerBlock: 26, blocks: [[1, 44]], align: [6, 22], verBits: 0 },
  { ver: 4, totalData: 64, eccPerBlock: 18, blocks: [[2, 32]], align: [6, 26], verBits: 0 },
  { ver: 5, totalData: 86, eccPerBlock: 24, blocks: [[2, 43]], align: [6, 30], verBits: 0 },
  { ver: 6, totalData: 108, eccPerBlock: 16, blocks: [[4, 27]], align: [6, 34], verBits: 0 },
  { ver: 7, totalData: 124, eccPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38], verBits: 0x07c94 },
  { ver: 8, totalData: 154, eccPerBlock: 22, blocks: [[2, 38], [2, 39]], align: [6, 24, 42], verBits: 0x085bc },
  { ver: 9, totalData: 182, eccPerBlock: 22, blocks: [[3, 36], [2, 37]], align: [6, 26, 46], verBits: 0x09a99 },
  { ver: 10, totalData: 216, eccPerBlock: 26, blocks: [[4, 43], [1, 44]], align: [6, 28, 50], verBits: 0x0a4d3 },
];

function computeFormatBits(maskIdx) {
  // Level M = 00
  const data = (0b00 << 3) | (maskIdx & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function buildCodewords(bytes, spec) {
  const countBits = spec.ver <= 9 ? 8 : 16;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  // Byte mode indicator (0100) + byte length + payload
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const b of bytes) pushBits(b, 8);

  const capBits = spec.totalData * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let w = 0;
    for (let j = 0; j < 8; j += 1) w = (w << 1) | bits[i + j];
    dataWords.push(w);
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (dataWords.length < spec.totalData) {
    dataWords.push(pads[pi % 2]);
    pi += 1;
  }

  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (const [cnt, len] of spec.blocks) {
    for (let b = 0; b < cnt; b += 1) {
      const slice = dataWords.slice(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      eccBlocks.push(rsEncode(slice, spec.eccPerBlock));
    }
  }

  const out = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i += 1) {
    for (const ecc of eccBlocks) out.push(ecc[i]);
  }
  return out;
}

function createBaseMatrix(spec) {
  const size = spec.ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (top, left) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = top + r;
        const cc = left + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const dist = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(rr, cc, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const pos = spec.align;
  for (let i = 0; i < pos.length; i += 1) {
    for (let j = 0; j < pos.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) {
        continue;
      }
      const cr = pos[i];
      const cc = pos[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info for V7+
  if (spec.verBits) {
    for (let i = 0; i < 18; i += 1) {
      const bit = ((spec.verBits >> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunc };
}

function writeFormatInfo(modules, size, maskIdx) {
  const bits = computeFormatBits(maskIdx);
  for (let i = 0; i <= 5; i += 1) modules[8][i] = (bits >> (14 - i)) & 1;
  modules[8][7] = (bits >> 8) & 1;
  modules[8][8] = (bits >> 7) & 1;
  modules[7][8] = (bits >> 6) & 1;
  for (let i = 9; i < 15; i += 1) modules[14 - i][8] = (bits >> (14 - i)) & 1;

  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = (bits >> i) & 1;
  for (let i = 0; i < 7; i += 1) modules[size - 1 - i][8] = (bits >> (14 - i)) & 1;
}

function maskBit(maskIdx, r, c) {
  switch (maskIdx) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(modules, size) {
  let score = 0;
  // Rule 1: runs of >= 5 same color
  for (let r = 0; r < size; r += 1) {
    let run = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === modules[r][c - 1]) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        run = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let run = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === modules[r - 1][c]) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        run = 1;
      }
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) dark += modules[r][c];
  }
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const spec = QR_SPECS_M.find((s) => {
    const headerBytes = s.ver <= 9 ? 2 : 3; // 4-bit mode + 8/16-bit len rounded up
    return bytes.length + headerBytes <= s.totalData;
  });
  if (!spec) {
    throw new Error(`二维码内容过长（${bytes.length} 字节，超出 V10-M 容量）`);
  }

  const codewords = buildCodewords(bytes, spec);
  const { size, modules: base, isFunc } = createBaseMatrix(spec);

  // Place data bits in upward/downward zig-zag columns
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (isFunc[r][c]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        base[r][c] = dark;
      }
    }
  }

  // Pick lowest penalty mask 0..7
  let bestMask = 0;
  let bestScore = Infinity;
  let bestMatrix = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const cand = base.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunc[r][c] && maskBit(mask, r, c)) {
          cand[r][c] ^= 1;
        }
      }
    }
    writeFormatInfo(cand, size, mask);
    const s = penaltyScore(cand, size);
    if (s < bestScore) {
      bestScore = s;
      bestMask = mask;
      bestMatrix = cand;
    }
  }

  return { version: spec.ver, size, mask: bestMask, modules: bestMatrix };
}

export function renderQrSvg(text, options = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const quiet = Number.isInteger(options.quietZone) ? options.quietZone : 4;
  const dim = size + quiet * 2;
  const fg = options.fg || '#1b1a17';
  const bg = options.bg || '#ffffff';
  const pixelSize = Number(options.pixelSize) || 180;
  const paths = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" ` +
    `width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img" aria-label="手机取件二维码">` +
    `<rect width="${dim}" height="${dim}" fill="${bg}"/>` +
    `<path d="${paths.join('')}" fill="${fg}"/>` +
    `</svg>`
  );
}
