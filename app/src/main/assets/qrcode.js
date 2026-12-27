/* Offline Vector QR Code Generator (Byte mode, ECC Level M, Versions 1-10) */
(function (global) {
  "use strict";

  // GF(256) tables with primitive polynomial 0x11d
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function rsCompute(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  // Version tables for ECC Level M: [totalCodewords, ecPerBlock, [[count, dataPerBlock], ...], alignmentCenters]
  const VERSIONS_M = {
    1:  [26,  10, [[1, 16]], []],
    2:  [44,  16, [[1, 28]], [6, 18]],
    3:  [70,  26, [[1, 44]], [6, 22]],
    4:  [100, 18, [[2, 32]], [6, 26]],
    5:  [134, 24, [[2, 43]], [6, 30]],
    6:  [172, 16, [[4, 27]], [6, 34]],
    7:  [196, 18, [[4, 31]], [6, 22, 38]],
    8:  [242, 22, [[2, 38], [2, 39]], [6, 24, 42]],
    9:  [292, 22, [[3, 36], [2, 37]], [6, 26, 46]],
    10: [346, 26, [[4, 43], [1, 44]], [6, 28, 50]],
  };

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") return Array.from(new TextEncoder().encode(str));
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const blocks = VERSIONS_M[v][2];
      let dataCap = 0;
      for (const [cnt, dp] of blocks) dataCap += cnt * dp;
      const ccBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + ccBits + byteLen * 8;
      if (neededBits <= dataCap * 8) return { version: v, dataCap };
    }
    throw new Error("QR payload too long (max ~213 bytes)");
  }

  function buildCodewords(bytes, version, dataCap) {
    const bits = [];
    function pushBits(val, len) {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);

    const maxBits = dataCap * 8;
    for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      data.push(v);
    }
    const pads = [0xec, 0x11];
    let p = 0;
    while (data.length < dataCap) data.push(pads[p++ & 1]);

    const [, ecPerBlock, blockSpecs] = VERSIONS_M[version];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (const [count, dp] of blockSpecs) {
      for (let b = 0; b < count; b++) {
        const slice = data.slice(offset, offset + dp);
        offset += dp;
        dataBlocks.push(slice);
        ecBlocks.push(rsCompute(slice, ecPerBlock));
      }
    }

    const out = [];
    const maxDataLen = Math.max(...dataBlocks.map(b => b.length));
    for (let i = 0; i < maxDataLen; i++) {
      for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (const blk of ecBlocks) out.push(blk[i]);
    }
    return out;
  }

  function makeMatrix(version, codewords) {
    const size = version * 4 + 17;
    const m = Array.from({ length: size }, () => new Int8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    function setMod(r, c, val, fn) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      m[r][c] = val ? 1 : 0;
      if (fn) isFunc[r][c] = 1;
    }

    function drawFinder(r, c) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const rr = r + dr, cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const dark = inOuter && (
            dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
          );
          setMod(rr, cc, dark, true);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setMod(6, i, i % 2 === 0, true);
      setMod(i, 6, i % 2 === 0, true);
    }

    // Alignment patterns
    const centers = VERSIONS_M[version][3];
    for (const r of centers) {
      for (const c of centers) {
        if (isFunc[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setMod(r + dr, c + dc, dark, true);
          }
        }
      }
    }

    // Reserve format info areas + dark module
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        isFunc[8][i] = 1;
        isFunc[i][8] = 1;
      }
    }
    for (let i = size - 8; i < size; i++) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
    setMod(size - 8, 8, true, true);

    // Version info for version >= 7
    if (version >= 7) {
      let rem = version;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const bits = (version << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const bit = ((bits >>> i) & 1) === 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setMod(a, b, bit, true);
        setMod(b, a, bit, true);
      }
    }

    // Place data bits in zigzag
    const allBits = [];
    for (const cw of codewords) {
      for (let i = 7; i >= 0; i--) allBits.push((cw >>> i) & 1);
    }
    let bitIdx = 0;
    let upward = true;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < size; step++) {
        const row = upward ? size - 1 - step : step;
        for (let k = 0; k < 2; k++) {
          const c = col - k;
          if (!isFunc[row][c]) {
            const b = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
            // Apply mask pattern 0: (row + col) % 2 === 0
            const masked = ((row + c) % 2 === 0) ? (b ^ 1) : b;
            m[row][c] = masked;
          }
        }
      }
      upward = !upward;
    }

    // Format info: ECC Level M = 00, Mask 0 = 000 -> data = 00000
    // BCH(15,5) for 0b00000 XOR 0x5412 = 0x5412
    const fmt = 0x5412;
    for (let i = 0; i <= 5; i++) m[8][i] = (fmt >>> (14 - i)) & 1;
    m[8][7] = (fmt >>> 8) & 1;
    m[8][8] = (fmt >>> 7) & 1;
    m[7][8] = (fmt >>> 6) & 1;
    for (let i = 0; i <= 5; i++) m[5 - i][8] = (fmt >>> (5 - i)) & 1;

    for (let i = 0; i < 8; i++) m[8][size - 1 - i] = (fmt >>> i) & 1;
    for (let i = 0; i < 7; i++) m[size - 1 - i][8] = (fmt >>> (14 - i)) & 1;

    return m;
  }

  function toSvg(text, opts) {
    const pad = (opts && opts.margin != null) ? opts.margin : 4;
    const fg = (opts && opts.fg) || "#000000";
    const bg = (opts && opts.bg) || "#ffffff";
    const bytes = utf8Bytes(String(text || ""));
    const { version, dataCap } = pickVersion(bytes.length);
    const codewords = buildCodewords(bytes, version, dataCap);
    const matrix = makeMatrix(version, codewords);
    const n = matrix.length;
    const total = n + pad * 2;
    let d = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (matrix[r][c]) d += `M${c + pad},${r + pad}h1v1h-1z`;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${d}" fill="${fg}"/></svg>`;
  }

  global.CarbonQR = { toSvg };
})(window);
