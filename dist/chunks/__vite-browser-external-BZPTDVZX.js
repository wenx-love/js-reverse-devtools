const encoder = new TextEncoder();
const utf8Bytes = (s) => encoder.encode(s);
function validUtf8(b) {
  const n = b.length;
  let i = 0;
  while (i < n) {
    const c = b[i];
    if (c < 128) {
      i++;
      continue;
    }
    let need, lo = 128, hi = 191;
    if (c >= 194 && c <= 223) need = 1;
    else if (c >= 224 && c <= 239) {
      need = 2;
      if (c === 224) lo = 160;
      else if (c === 237) hi = 159;
    } else if (c >= 240 && c <= 244) {
      need = 3;
      if (c === 240) lo = 144;
      else if (c === 244) hi = 143;
    } else return false;
    if (i + need >= n) return false;
    const c1 = b[i + 1];
    if (c1 < lo || c1 > hi) return false;
    for (let k = 2; k <= need; k++) {
      const ck = b[i + k];
      if (ck < 128 || ck > 191) return false;
    }
    i += need + 1;
  }
  return true;
}
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
function utf8Text(b) {
  if (!validUtf8(b)) return null;
  try {
    return utf8Fatal.decode(b);
  } catch {
    return null;
  }
}
function utf16leBytes(s) {
  const o = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    o[2 * i] = c & 255;
    o[2 * i + 1] = c >>> 8;
  }
  return o;
}
function hexOf(b) {
  let s = "";
  for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16);
  return s;
}
function hexBytes(h) {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_REV = (() => {
  const m = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) m[B64.charCodeAt(i)] = i;
  m[45] = 62;
  m[95] = 63;
  return m;
})();
function base64Bytes(s) {
  const body = s.replace(/=+$/, "");
  if (s.length - body.length > 2 || body.length % 4 === 1 || !/^[A-Za-z0-9+/_-]*$/.test(body)) return null;
  const out = new Uint8Array(Math.floor(body.length * 3 / 4));
  let acc = 0, n = 0, o = 0;
  for (let i = 0; i < body.length; i++) {
    acc = acc << 6 | B64_REV[body.charCodeAt(i)];
    n += 6;
    if (n >= 8) {
      n -= 8;
      out[o++] = acc >>> n & 255;
    }
  }
  return out;
}
function base64Canonical(s) {
  const b = base64Bytes(s);
  if (!b) return null;
  const std = s.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  return base64Of(b).replace(/=+$/, "") === std ? b : null;
}
function base64Of(b) {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const x = b[i] << 16 | (b[i + 1] ?? 0) << 8 | (b[i + 2] ?? 0);
    s += B64[x >>> 18] + B64[x >>> 12 & 63] + (i + 1 < b.length ? B64[x >>> 6 & 63] : "=") + (i + 2 < b.length ? B64[x & 63] : "=");
  }
  return s;
}
function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const lazy = (make) => {
  let v;
  return () => v ??= make();
};
const PRIMES = lazy(() => {
  const out = [];
  for (let n = 2; out.length < 80; n++) if (out.every((p) => n % p !== 0)) out.push(n);
  return out;
});
function iroot(x, k) {
  let r = BigInt(Math.floor(Number(x) ** (1 / Number(k))));
  if (r < 1n) r = 1n;
  r += (r >> 40n) + 2n;
  for (; ; ) {
    const next = ((k - 1n) * r + x / r ** (k - 1n)) / k;
    if (next >= r) break;
    r = next;
  }
  while ((r + 1n) ** k <= x) r++;
  while (r ** k > x) r--;
  return r;
}
const fracRoot = (p, k, bits) => iroot(BigInt(p) << BigInt(bits) * k, k) & (1n << BigInt(bits)) - 1n;
const MD5_INIT = [1732584193, 4023233417, 2562383102, 271733878];
const MD5_T = lazy(() => Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0));
const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SHA1_INIT = [1732584193, 4023233417, 2562383102, 271733878, 3285377520];
const SHA1_K = [1518500249, 1859775393, 2400959708, 3395469782];
const SHA256_INIT = lazy(() => PRIMES().slice(0, 8).map((p) => Number(fracRoot(p, 2n, 32))));
const SHA256_K = lazy(() => PRIMES().slice(0, 64).map((p) => Number(fracRoot(p, 3n, 32))));
const SHA224_INIT = lazy(() => PRIMES().slice(8, 16).map((p) => Number(fracRoot(p, 2n, 64) & 0xffffffffn)));
const SHA512_INIT = lazy(() => PRIMES().slice(0, 8).map((p) => fracRoot(p, 2n, 64)));
const SHA384_INIT = lazy(() => PRIMES().slice(8, 16).map((p) => fracRoot(p, 2n, 64)));
const SHA512_K = lazy(() => PRIMES().slice(0, 80).map((p) => fracRoot(p, 3n, 64)));
const SM3_IV = [1937774191, 1226093241, 388252375, 3666478592, 2842636476, 372324522, 3817729613, 2969243214];
const SM3_T = [2043430169, 2055708042];
const CRC32_TABLE = lazy(() => Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (3988292384 ^ c >>> 1) >>> 0 : c >>> 1;
  return c >>> 0;
}));
const rotl = (x, n) => (x << n | x >>> 32 - n) >>> 0;
const rotr = (x, n) => (x >>> n | x << 32 - n) >>> 0;
function pad64(m, little) {
  const total = (m.length + 8 >> 6) + 1 << 6;
  const buf = new Uint8Array(total);
  buf.set(m);
  buf[m.length] = 128;
  const dv = new DataView(buf.buffer);
  const lo = m.length << 3 >>> 0, hi = Math.floor(m.length / 536870912);
  if (little) {
    dv.setUint32(total - 8, lo, true);
    dv.setUint32(total - 4, hi, true);
  } else {
    dv.setUint32(total - 8, hi, false);
    dv.setUint32(total - 4, lo, false);
  }
  return dv;
}
function wordsOut(words, little) {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  words.forEach((w, i) => dv.setUint32(i * 4, w >>> 0, little));
  return out;
}
function md5(m, v = {}) {
  const K = v.t ?? MD5_T(), S = v.shifts ?? MD5_SHIFTS;
  const h = (v.init ?? MD5_INIT).slice(0, 4);
  const dv = pad64(m, true);
  const M = new Array(16);
  for (let off = 0; off < dv.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let [a, b, c, d] = h;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) {
        f = b & c | ~b & d;
        g = i;
      } else if (i < 32) {
        f = d & b | ~d & c;
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = 7 * i % 16;
      }
      const x = f + a + K[i] + M[g] >>> 0;
      a = d;
      d = c;
      c = b;
      b = b + rotl(x, S[(i >> 4) * 4 + i % 4]) >>> 0;
    }
    h[0] = h[0] + a >>> 0;
    h[1] = h[1] + b >>> 0;
    h[2] = h[2] + c >>> 0;
    h[3] = h[3] + d >>> 0;
  }
  return wordsOut(h, true);
}
function sha1(m, v = {}) {
  const K = v.k ?? SHA1_K;
  const h = (v.init ?? SHA1_INIT).slice(0, 5);
  const dv = pad64(m, false);
  const w = new Array(80);
  for (let off = 0; off < dv.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? b & c | ~b & d : i < 40 ? b ^ c ^ d : i < 60 ? b & c | b & d | c & d : b ^ c ^ d;
      const x = rotl(a, 5) + f + e + K[Math.floor(i / 20)] + w[i] >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = x;
    }
    h[0] = h[0] + a >>> 0;
    h[1] = h[1] + b >>> 0;
    h[2] = h[2] + c >>> 0;
    h[3] = h[3] + d >>> 0;
    h[4] = h[4] + e >>> 0;
  }
  return wordsOut(h, false);
}
function sha256Words(m, init, K) {
  const h = init.slice(0, 8);
  const dv = pad64(m, false);
  const w = new Array(64);
  for (let off = 0; off < dv.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ w[i - 15] >>> 3;
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ w[i - 2] >>> 10;
      w[i] = w[i - 16] + s0 + w[i - 7] + s1 >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + (e & f ^ ~e & g) + K[i] + w[i] >>> 0;
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + (a & b ^ a & c ^ b & c) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = d + t1 >>> 0;
      d = c;
      c = b;
      b = a;
      a = t1 + t2 >>> 0;
    }
    const s = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = h[i] + s[i] >>> 0;
  }
  return h;
}
const sha256 = (m, v = {}) => wordsOut(sha256Words(m, v.init ?? SHA256_INIT(), v.k ?? SHA256_K()), false);
const sha224 = (m) => wordsOut(sha256Words(m, SHA224_INIT(), SHA256_K()).slice(0, 7), false);
const M64 = (1n << 64n) - 1n;
const rotr64 = (x, n) => (x >> n | x << 64n - n) & M64;
function sha512Words(m, init) {
  const K = SHA512_K();
  const h = init.slice();
  const total = (m.length + 16 >> 7) + 1 << 7;
  const buf = new Uint8Array(total);
  buf.set(m);
  buf[m.length] = 128;
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(total - 8, BigInt(m.length) * 8n, false);
  const w = new Array(80);
  for (let off = 0; off < total; off += 128) {
    for (let i = 0; i < 16; i++) w[i] = dv.getBigUint64(off + i * 8, false);
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(w[i - 15], 1n) ^ rotr64(w[i - 15], 8n) ^ w[i - 15] >> 7n;
      const s1 = rotr64(w[i - 2], 19n) ^ rotr64(w[i - 2], 61n) ^ w[i - 2] >> 6n;
      w[i] = w[i - 16] + s0 + w[i - 7] + s1 & M64;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 80; i++) {
      const t1 = hh + (rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n)) + (e & f ^ ~e & M64 & g) + K[i] + w[i] & M64;
      const t2 = (rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n)) + (a & b ^ a & c ^ b & c) & M64;
      hh = g;
      g = f;
      f = e;
      e = d + t1 & M64;
      d = c;
      c = b;
      b = a;
      a = t1 + t2 & M64;
    }
    const s = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = h[i] + s[i] & M64;
  }
  return h;
}
function words64Out(words) {
  const out = new Uint8Array(words.length * 8);
  const dv = new DataView(out.buffer);
  words.forEach((w, i) => dv.setBigUint64(i * 8, w, false));
  return out;
}
const sha512 = (m) => words64Out(sha512Words(m, SHA512_INIT()));
const sha384 = (m) => words64Out(sha512Words(m, SHA384_INIT()).slice(0, 6));
function sm3(m, v = {}) {
  const T = v.t ?? SM3_T;
  const h = (v.iv ?? SM3_IV).slice(0, 8);
  const dv = pad64(m, false);
  const w = new Array(68), w1 = new Array(64);
  const p0 = (x) => (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
  const p1 = (x) => (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;
  for (let off = 0; off < dv.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 68; i++) w[i] = (p1(w[i - 16] ^ w[i - 9] ^ rotl(w[i - 3], 15)) ^ rotl(w[i - 13], 7) ^ w[i - 6]) >>> 0;
    for (let i = 0; i < 64; i++) w1[i] = (w[i] ^ w[i + 4]) >>> 0;
    let [a, b, c, d, e, f, g, hh] = h;
    for (let j = 0; j < 64; j++) {
      const a12 = rotl(a, 12);
      const ss1 = rotl(a12 + e + rotl(T[j < 16 ? 0 : 1], j % 32) >>> 0, 7);
      const ss2 = (ss1 ^ a12) >>> 0;
      const ff = j < 16 ? a ^ b ^ c : a & b | a & c | b & c;
      const gg = j < 16 ? e ^ f ^ g : e & f | ~e & g;
      const tt1 = ff + d + ss2 + w1[j] >>> 0;
      const tt2 = gg + hh + ss1 + w[j] >>> 0;
      d = c;
      c = rotl(b, 9);
      b = a;
      a = tt1;
      hh = g;
      g = rotl(f, 19);
      f = e;
      e = p0(tt2);
    }
    const s = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = (h[i] ^ s[i]) >>> 0;
  }
  return wordsOut(h, false);
}
function crc32(m) {
  const T = CRC32_TABLE();
  let c = 4294967295;
  for (let i = 0; i < m.length; i++) c = (T[(c ^ m[i]) & 255] ^ c >>> 8) >>> 0;
  return wordsOut([(c ^ 4294967295) >>> 0], false);
}
const KECCAK = lazy(() => {
  const rot = new Array(25).fill(0), to = new Array(25).fill(0);
  for (let n = 0, x = 1, y = 0; n < 24; n++) {
    rot[x + 5 * y] = (n + 1) * (n + 2) / 2 % 64;
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) to[x + 5 * y] = y + 5 * ((2 * x + 3 * y) % 5);
  const rc = new Int32Array(48);
  for (let i = 0, r = 1; i < 24; i++) for (let j = 0; j < 7; j++) {
    r = (r << 1 ^ (r >> 7) * 113) & 255;
    if (r & 2) {
      const at = (1 << j) - 1;
      rc[2 * i + (at >> 5)] ^= 1 << (at & 31);
    }
  }
  return { rot, to, rc };
});
function keccak(m, size, pad) {
  const { rot, to, rc } = KECCAK(), rate = 200 - 2 * size;
  const buf = new Uint8Array((Math.floor(m.length / rate) + 1) * rate);
  buf.set(m);
  buf[m.length] = pad;
  buf[buf.length - 1] |= 128;
  const dv = new DataView(buf.buffer), s = new Int32Array(50), b = new Int32Array(50), c = new Int32Array(10);
  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < rate / 4; i++) s[i] ^= dv.getInt32(off + 4 * i, true);
    for (let round = 0; round < 24; round++) {
      for (let i = 0; i < 10; i++) c[i] = s[i] ^ s[i + 10] ^ s[i + 20] ^ s[i + 30] ^ s[i + 40];
      for (let x = 0; x < 5; x++) {
        const l = c[2 * ((x + 1) % 5)], h = c[2 * ((x + 1) % 5) + 1], p = 2 * ((x + 4) % 5);
        const dl = c[p] ^ (l << 1 | h >>> 31), dh = c[p + 1] ^ (h << 1 | l >>> 31);
        for (let i = 2 * x; i < 50; i += 10) {
          s[i] ^= dl;
          s[i + 1] ^= dh;
        }
      }
      for (let i = 0; i < 25; i++) {
        const n = rot[i] & 31, sw = rot[i] >> 5, l = s[2 * i + sw], h = s[2 * i + 1 - sw], o = 2 * to[i];
        b[o] = n ? l << n | h >>> 32 - n : l;
        b[o + 1] = n ? h << n | l >>> 32 - n : h;
      }
      for (let y = 0; y < 50; y += 10) for (let i = 0; i < 10; i++) s[y + i] = b[y + i] ^ ~b[y + (i + 2) % 10] & b[y + (i + 4) % 10];
      s[0] ^= rc[2 * round];
      s[1] ^= rc[2 * round + 1];
    }
  }
  return wordsOut(Array.from(s.subarray(0, size / 4)), true);
}
const RMD = lazy(() => {
  const rho = [7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8];
  const by = ["befc5879bdef6798", "cdbf6997cfbd7877", "dfeb7768dedc5569", "ebce8655fcfe9986", "fcdd9586ebcb8655"].map((x) => [...x].map((d) => parseInt(d, 16)));
  const line = (first) => {
    const w = [];
    let r = first;
    for (let j = 0; j < 5; j++) {
      w.push(...r);
      r = r.map((i) => rho[i]);
    }
    return { w, s: w.map((i, n) => by[n >> 4][i]) };
  };
  return { left: line(Array.from({ length: 16 }, (_, i) => i)), right: line(Array.from({ length: 16 }, (_, i) => (9 * i + 5) % 16)) };
});
const RMD_K = [[0, 1518500249, 1859775393, 2400959708, 2840853838], [1352829926, 1548603684, 1836072691, 2053994217, 0]];
function ripemd160(m) {
  const { left, right } = RMD(), dv = pad64(m, true);
  const F = (j, x, y, z) => j === 0 ? x ^ y ^ z : j === 1 ? x & y | ~x & z : j === 2 ? (x | ~y) ^ z : j === 3 ? x & z | y & ~z : x ^ (y | ~z);
  let h = SHA1_INIT.slice();
  for (let off = 0; off < dv.byteLength; off += 64) {
    const run = (t, other) => {
      let [a, b, c, d, e] = h;
      for (let i = 0; i < 80; i++) {
        const j = i >> 4, x = rotl(a + F(other ? 4 - j : j, b, c, d) + dv.getUint32(off + 4 * t.w[i], true) + RMD_K[other ? 1 : 0][j] >>> 0, t.s[i]) + e >>> 0;
        a = e;
        e = d;
        d = rotl(c, 10);
        c = b;
        b = x;
      }
      return [a, b, c, d, e];
    };
    const l = run(left, false), r = run(right, true);
    h = h.map((_, i) => h[(i + 1) % 5] + l[(i + 2) % 5] + r[(i + 3) % 5] >>> 0);
  }
  return wordsOut(h, true);
}
const DIGESTS = {
  MD5: { fn: md5, size: 16, block: 64 },
  "SHA-1": { fn: sha1, size: 20, block: 64 },
  "SHA-224": { fn: sha224, size: 28, block: 64 },
  "SHA-256": { fn: sha256, size: 32, block: 64 },
  "SHA-384": { fn: sha384, size: 48, block: 128 },
  "SHA-512": { fn: sha512, size: 64, block: 128 },
  SM3: { fn: sm3, size: 32, block: 64 },
  CRC32: { fn: crc32, size: 4, block: 0 },
  // 2026-12-25：少见的几种。CryptoJS.SHA3 算的是 Keccak-512
  "SHA3-256": { fn: (m) => keccak(m, 32, 6), size: 32, block: 136 },
  "SHA3-512": { fn: (m) => keccak(m, 64, 6), size: 64, block: 72 },
  "Keccak-256": { fn: (m) => keccak(m, 32, 1), size: 32, block: 136 },
  "Keccak-512": { fn: (m) => keccak(m, 64, 1), size: 64, block: 72 },
  "RIPEMD-160": { fn: ripemd160, size: 20, block: 64 }
};
const SWAPPABLE = ["MD5", "SHA-1", "SHA-256", "SM3"];
const isMd5Shifts = (x) => Array.isArray(x) && x.length === 16 && x.every((v) => Number.isInteger(v) && v >= 1 && v <= 31) && x.some((v, i) => v !== MD5_SHIFTS[i]);
const initOf = (alg) => alg === "MD5" ? MD5_INIT : alg === "SHA-1" ? SHA1_INIT : alg === "SHA-256" ? SHA256_INIT() : alg === "SM3" ? SM3_IV : [];
function swappedDigest(alg, swaps, shifts) {
  if (!SWAPPABLE.includes(alg) || shifts && alg !== "MD5") return null;
  const map = new Map(swaps.map((s) => [s.from >>> 0, s.to >>> 0]));
  const sw = (a) => a.map((v2) => map.get(v2 >>> 0) ?? v2);
  if (alg === "MD5") {
    const v2 = { t: sw(MD5_T()), init: sw(MD5_INIT), ...shifts ? { shifts } : {} };
    return (m) => md5(m, v2);
  }
  if (alg === "SHA-1") {
    const v2 = { init: sw(SHA1_INIT), k: sw(SHA1_K) };
    return (m) => sha1(m, v2);
  }
  if (alg === "SHA-256") {
    const v2 = { init: sw(SHA256_INIT()), k: sw(SHA256_K()) };
    return (m) => sha256(m, v2);
  }
  const v = { iv: sw(SM3_IV), t: sw(SM3_T) };
  return (m) => sm3(m, v);
}
function hmac(algo, key, msg) {
  const d = DIGESTS[algo];
  if (!d.block) throw new Error("HMAC 不能用 " + algo);
  const k = new Uint8Array(d.block);
  k.set(key.length > d.block ? d.fn(key) : key);
  const ipad = k.map((x) => x ^ 54), opad = k.map((x) => x ^ 92);
  return d.fn(concatBytes(opad, d.fn(concatBytes(ipad, msg))));
}
const AES_TABLES = lazy(() => {
  const mul = (a, b) => {
    let r = 0;
    for (let i = 0; i < 8; i++) {
      if (b & 1) r ^= a;
      const hi = a & 128;
      a = a << 1 & 255;
      if (hi) a ^= 27;
      b >>= 1;
    }
    return r;
  };
  const inv = (a) => {
    if (a === 0) return 0;
    for (let b = 1; b < 256; b++) if (mul(a, b) === 1) return b;
    return 0;
  };
  const rot = (x, s) => (x << s | x >> 8 - s) & 255;
  const sbox = new Uint8Array(256), inverse = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const b = inv(i);
    sbox[i] = b ^ rot(b, 1) ^ rot(b, 2) ^ rot(b, 3) ^ rot(b, 4) ^ 99;
    inverse[sbox[i]] = i;
  }
  const table = (k) => Uint8Array.from({ length: 256 }, (_, i) => mul(i, k));
  return { sbox, inverse, m2: table(2), m3: table(3), m9: table(9), m11: table(11), m13: table(13), m14: table(14) };
});
const aesSbox = () => AES_TABLES().sbox;
const isSbox = (b) => b.length === 256 && new Set(Array.from(b)).size === 256 && Array.from(b).every((v) => Number.isInteger(v) && v >= 0 && v <= 255);
function aes(key, box) {
  const T = AES_TABLES(), { m2, m3, m9, m11, m13, m14 } = T, sbox = box ?? T.sbox;
  let inverse = T.inverse;
  if (box) {
    inverse = new Uint8Array(256);
    box.forEach((v, i) => {
      inverse[v] = i;
    });
  }
  const nk = key.length / 4, nr = nk + 6;
  const rk = new Uint8Array(16 * (nr + 1));
  rk.set(key);
  let rcon = 1;
  for (let i = nk; i < 4 * (nr + 1); i++) {
    let t0 = rk[4 * i - 4], t1 = rk[4 * i - 3], t2 = rk[4 * i - 2], t3 = rk[4 * i - 1];
    if (i % nk === 0) {
      const x = t0;
      t0 = sbox[t1] ^ rcon;
      t1 = sbox[t2];
      t2 = sbox[t3];
      t3 = sbox[x];
      rcon = m2[rcon];
    } else if (nk > 6 && i % nk === 4) {
      t0 = sbox[t0];
      t1 = sbox[t1];
      t2 = sbox[t2];
      t3 = sbox[t3];
    }
    rk[4 * i] = rk[4 * (i - nk)] ^ t0;
    rk[4 * i + 1] = rk[4 * (i - nk) + 1] ^ t1;
    rk[4 * i + 2] = rk[4 * (i - nk) + 2] ^ t2;
    rk[4 * i + 3] = rk[4 * (i - nk) + 3] ^ t3;
  }
  const s = new Uint8Array(16), t = new Uint8Array(16);
  const add = (round) => {
    for (let i = 0; i < 16; i++) s[i] ^= rk[round * 16 + i];
  };
  return {
    blockSize: 16,
    encryptBlock(src, so, dst, d) {
      for (let i = 0; i < 16; i++) s[i] = src[so + i];
      add(0);
      for (let round = 1; round <= nr; round++) {
        for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[4 * c + r] = sbox[s[4 * ((c + r) % 4) + r]];
        if (round < nr) {
          for (let c = 0; c < 4; c++) {
            const a0 = t[4 * c], a1 = t[4 * c + 1], a2 = t[4 * c + 2], a3 = t[4 * c + 3];
            s[4 * c] = m2[a0] ^ m3[a1] ^ a2 ^ a3;
            s[4 * c + 1] = a0 ^ m2[a1] ^ m3[a2] ^ a3;
            s[4 * c + 2] = a0 ^ a1 ^ m2[a2] ^ m3[a3];
            s[4 * c + 3] = m3[a0] ^ a1 ^ a2 ^ m2[a3];
          }
        } else s.set(t);
        add(round);
      }
      for (let i = 0; i < 16; i++) dst[d + i] = s[i];
    },
    decryptBlock(src, so, dst, d) {
      for (let i = 0; i < 16; i++) s[i] = src[so + i];
      add(nr);
      for (let round = nr - 1; round >= 0; round--) {
        for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[4 * c + r] = inverse[s[4 * ((c - r + 4) % 4) + r]];
        s.set(t);
        add(round);
        if (round > 0) {
          for (let c = 0; c < 4; c++) {
            const a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3];
            s[4 * c] = m14[a0] ^ m11[a1] ^ m13[a2] ^ m9[a3];
            s[4 * c + 1] = m9[a0] ^ m14[a1] ^ m11[a2] ^ m13[a3];
            s[4 * c + 2] = m13[a0] ^ m9[a1] ^ m14[a2] ^ m11[a3];
            s[4 * c + 3] = m11[a0] ^ m13[a1] ^ m9[a2] ^ m14[a3];
          }
        }
      }
      for (let i = 0; i < 16; i++) dst[d + i] = s[i];
    }
  };
}
const DES_IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const DES_FP = (() => {
  const o = new Array(64);
  DES_IP.forEach((v, i) => {
    o[v - 1] = i + 1;
  });
  return o;
})();
const DES_P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const DES_PC1 = [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4];
const DES_PC2 = [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const DES_S = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11]
];
function pick28(src, table, from) {
  let v = 0;
  for (let i = from; i < from + 28; i++) {
    const p = table[i] - 1;
    v = v << 1 | src[p >> 3] >> 7 - (p & 7) & 1;
  }
  return v;
}
const DES_SP = lazy(() => DES_S.map((box, j) => Uint32Array.from({ length: 64 }, (_, v) => {
  const pre = box[(v >> 4 & 2 | v & 1) * 16 + (v >> 1 & 15)] << 28 - 4 * j >>> 0;
  let out = 0;
  for (let i = 0; i < 32; i++) if (pre >>> 32 - DES_P[i] & 1) out |= 1 << 31 - i;
  return out >>> 0;
})));
function des(key) {
  const SP = DES_SP();
  let c = pick28(key, DES_PC1, 0), d = pick28(key, DES_PC1, 28);
  const sub = new Uint8Array(128);
  for (let n = 0; n < 16; n++) {
    const sh = DES_SHIFTS[n];
    c = (c << sh | c >>> 28 - sh) & 268435455;
    d = (d << sh | d >>> 28 - sh) & 268435455;
    for (let j = 0, i = 0; j < 8; j++) {
      let v = 0;
      for (const end = i + 6; i < end; i++) {
        const p = DES_PC2[i];
        v = v << 1 | (p <= 28 ? c >>> 28 - p : d >>> 56 - p) & 1;
      }
      sub[n * 8 + j] = v;
    }
  }
  const crypt = (src, so, dst, o, dec) => {
    let l = src[so] << 24 | src[so + 1] << 16 | src[so + 2] << 8 | src[so + 3];
    let r = src[so + 4] << 24 | src[so + 5] << 16 | src[so + 6] << 8 | src[so + 7];
    let t = (l >>> 4 ^ r) & 252645135;
    r ^= t;
    l ^= t << 4;
    t = (l >>> 16 ^ r) & 65535;
    r ^= t;
    l ^= t << 16;
    t = (r >>> 2 ^ l) & 858993459;
    l ^= t;
    r ^= t << 2;
    t = (r >>> 8 ^ l) & 16711935;
    l ^= t;
    r ^= t << 8;
    t = (l >>> 1 ^ r) & 1431655765;
    r ^= t;
    l ^= t << 1;
    for (let i = 0; i < 16; i++) {
      const k = (dec ? 15 - i : i) * 8;
      let f = 0;
      for (let j = 0; j < 8; j++) f |= SP[j][rotl(r, (4 * j + 5) % 32) & 63 ^ sub[k + j]];
      const nr = l ^ f;
      l = r;
      r = nr;
    }
    t = l;
    l = r;
    r = t;
    t = (l >>> 1 ^ r) & 1431655765;
    r ^= t;
    l ^= t << 1;
    t = (r >>> 8 ^ l) & 16711935;
    l ^= t;
    r ^= t << 8;
    t = (r >>> 2 ^ l) & 858993459;
    l ^= t;
    r ^= t << 2;
    t = (l >>> 16 ^ r) & 65535;
    r ^= t;
    l ^= t << 16;
    t = (l >>> 4 ^ r) & 252645135;
    r ^= t;
    l ^= t << 4;
    for (let i = 0; i < 4; i++) {
      dst[o + i] = l >>> 24 - 8 * i;
      dst[o + 4 + i] = r >>> 24 - 8 * i;
    }
  };
  return { blockSize: 8, encryptBlock: (s, so, t, o) => crypt(s, so, t, o, false), decryptBlock: (s, so, t, o) => crypt(s, so, t, o, true) };
}
function tripleDes(key) {
  const k1 = des(key.subarray(0, 8)), k2 = des(key.subarray(8, 16)), k3 = des(key.length >= 24 ? key.subarray(16, 24) : key.subarray(0, 8));
  const a = new Uint8Array(8), b = new Uint8Array(8);
  return {
    blockSize: 8,
    encryptBlock(src, so, dst, d) {
      k1.encryptBlock(src, so, a, 0);
      k2.decryptBlock(a, 0, b, 0);
      k3.encryptBlock(b, 0, dst, d);
    },
    decryptBlock(src, so, dst, d) {
      k3.decryptBlock(src, so, a, 0);
      k2.encryptBlock(a, 0, b, 0);
      k1.decryptBlock(b, 0, dst, d);
    }
  };
}
const SM4_SBOX = hexBytes(
  "d690e9fecce13db716b614c228fb2c052b679a762abe04c3aa441326498606999c4250f491ef987a33540b43edcfac62e4b31ca9c908e89580df94fa758f3fa64707a7fcf37317ba83593c19e6854fa8686b81b27164da8bf8eb0f4b70569d351e240e5e6358d1a225227c3b01217887d40046579fd327524c3602e7a0c4c89eeabf8ad240c738b5a3f7f2cef96115a1e0ae5da49b341a55ad933230f58cb1e31df6e22e8266ca60c02923ab0d534e6fd5db3745defd8e2f03ff6a726d6c5b518d1baf92bbddbc7f11d95c411f105ad80ac13188a5cd7bbd2d74d012b8e5b4b08969974a0c96777e65b9f109c56ec68418f07dec3adc4d2079ee5f3ed7cb3948"
);
const SM4_FK = [2746333894, 1453994832, 1736282519, 2993693404];
const SM4_CK = Array.from({ length: 32 }, (_, i) => [0, 1, 2, 3].reduce((w, j) => (w << 8 | (4 * i + j) * 7 & 255) >>> 0, 0));
function sm4(key) {
  const tau = (x) => (SM4_SBOX[x >>> 24] << 24 | SM4_SBOX[x >>> 16 & 255] << 16 | SM4_SBOX[x >>> 8 & 255] << 8 | SM4_SBOX[x & 255]) >>> 0;
  const dv = new DataView(key.buffer, key.byteOffset, 16);
  const k = [0, 1, 2, 3].map((i) => (dv.getUint32(i * 4, false) ^ SM4_FK[i]) >>> 0);
  const rk = new Array(32);
  for (let i = 0; i < 32; i++) {
    const b = tau((k[i + 1] ^ k[i + 2] ^ k[i + 3] ^ SM4_CK[i]) >>> 0);
    k[i + 4] = rk[i] = (k[i] ^ b ^ rotl(b, 13) ^ rotl(b, 23)) >>> 0;
  }
  const crypt = (src, so, dst, o, dec) => {
    const sv = new DataView(src.buffer, src.byteOffset + so, 16);
    const x = [0, 1, 2, 3].map((i) => sv.getUint32(i * 4, false));
    for (let i = 0; i < 32; i++) {
      const b = tau((x[i + 1] ^ x[i + 2] ^ x[i + 3] ^ rk[dec ? 31 - i : i]) >>> 0);
      x[i + 4] = (x[i] ^ b ^ rotl(b, 2) ^ rotl(b, 10) ^ rotl(b, 18) ^ rotl(b, 24)) >>> 0;
    }
    const ov = new DataView(dst.buffer, dst.byteOffset + o, 16);
    for (let i = 0; i < 4; i++) ov.setUint32(i * 4, x[35 - i], false);
  };
  return { blockSize: 16, encryptBlock: (s, so, t, o) => crypt(s, so, t, o, false), decryptBlock: (s, so, t, o) => crypt(s, so, t, o, true) };
}
const DES_TABLES = { ip: DES_IP, fp: DES_FP, p: DES_P, pc1: DES_PC1, pc2: DES_PC2, s: DES_S };
const KEY_SIZES = { AES: [16, 24, 32], DES: [8], "3DES": [16, 24], SM4: [16] };
function blockCipher(algo, key, box) {
  if (!KEY_SIZES[algo].includes(key.length) || box && (algo !== "AES" || !isSbox(box))) return null;
  return algo === "AES" ? aes(key, box) : algo === "DES" ? des(key) : algo === "3DES" ? tripleDes(key) : sm4(key);
}
function decryptMode(c, mode, data, iv, only = data.length) {
  const bs = c.blockSize;
  if (mode !== "ECB" && (!iv || iv.length !== bs)) return null;
  const n = Math.min(data.length, Math.ceil(only / bs) * bs);
  if ((mode === "ECB" || mode === "CBC") && (data.length % bs !== 0 || data.length === 0)) return null;
  const out = new Uint8Array(n);
  const tmp = new Uint8Array(bs);
  if (mode === "ECB") {
    for (let o = 0; o < n; o += bs) c.decryptBlock(data, o, out, o);
    return out;
  }
  if (mode === "CBC") {
    for (let o = 0; o < n; o += bs) {
      c.decryptBlock(data, o, out, o);
      for (let i = 0; i < bs; i++) out[o + i] ^= o === 0 ? iv[i] : data[o - bs + i];
    }
    return out;
  }
  const feed = Uint8Array.from(iv);
  for (let o = 0; o < n; o += bs) {
    c.encryptBlock(feed, 0, tmp, 0);
    for (let i = 0; i < bs && o + i < n; i++) out[o + i] = data[o + i] ^ tmp[i];
    if (mode === "CFB") {
      for (let i = 0; i < bs; i++) feed[i] = data[o + i] ?? 0;
    } else if (mode === "OFB") feed.set(tmp);
    else {
      for (let i = bs - 1; i >= 0; i--) {
        feed[i] = feed[i] + 1 & 255;
        if (feed[i] !== 0) break;
      }
    }
  }
  return out;
}
function encryptMode(c, mode, data, iv) {
  const bs = c.blockSize;
  if (mode !== "ECB" && (!iv || iv.length !== bs)) return null;
  if ((mode === "ECB" || mode === "CBC") && (data.length % bs !== 0 || data.length === 0)) return null;
  if (mode === "OFB" || mode === "CTR") return decryptMode(c, mode, data, iv);
  const out = new Uint8Array(data.length), feed = Uint8Array.from(iv ?? new Uint8Array(bs)), tmp = new Uint8Array(bs);
  for (let o = 0; o < data.length; o += bs) {
    if (mode === "CFB") {
      c.encryptBlock(feed, 0, tmp, 0);
      for (let i = 0; i < bs && o + i < data.length; i++) out[o + i] = feed[i] = data[o + i] ^ tmp[i];
      continue;
    }
    for (let i = 0; i < bs; i++) tmp[i] = mode === "CBC" ? data[o + i] ^ feed[i] : data[o + i];
    c.encryptBlock(tmp, 0, out, o);
    if (mode === "CBC") feed.set(out.subarray(o, o + bs));
  }
  return out;
}
function addPad(b, blockSize, padding) {
  const n = blockSize - b.length % blockSize;
  if (padding === "None" || padding === "Zero" && n === blockSize) return b;
  const out = new Uint8Array(b.length + n);
  out.set(b);
  if (padding === "PKCS7") out.fill(n, b.length);
  if (padding === "ANSI X.923") out[out.length - 1] = n;
  return out;
}
function unpad(b, blockSize, padding) {
  if (padding === "None") return b;
  if (padding === "Zero") {
    let n2 = b.length;
    while (n2 > 0 && b[n2 - 1] === 0) n2--;
    return b.length - n2 < blockSize ? b.subarray(0, n2) : null;
  }
  if (b.length === 0) return null;
  const n = b[b.length - 1];
  if (n < 1 || n > blockSize || n > b.length) return null;
  if (padding === "PKCS7") {
    for (let i = b.length - n; i < b.length; i++) if (b[i] !== n) return null;
  }
  if (padding === "ANSI X.923") {
    for (let i = b.length - n; i < b.length - 1; i++) if (b[i] !== 0) return null;
  }
  return b.subarray(0, b.length - n);
}
function rc4(key, data) {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = j + s[i] + key[i % key.length] & 255;
    const x = s[i];
    s[i] = s[j];
    s[j] = x;
  }
  const out = new Uint8Array(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = i + 1 & 255;
    j = j + s[i] & 255;
    const x = s[i];
    s[i] = s[j];
    s[j] = x;
    out[n] = data[n] ^ s[s[i] + s[j] & 255];
  }
  return out;
}
function evpBytesToKey(pass, salt, keyLen, ivLen) {
  let all = new Uint8Array(0), prev = new Uint8Array(0);
  while (all.length < keyLen + ivLen) {
    prev = md5(concatBytes(prev, pass, salt));
    all = concatBytes(all, prev);
  }
  return { key: all.subarray(0, keyLen), iv: all.subarray(keyLen, keyLen + ivLen) };
}
const GHASH_REDUCE = lazy(() => Uint32Array.from({ length: 16 }, (_, rem) => {
  let hi = 0, lo = rem;
  for (let i = 0; i < 4; i++) {
    const out = lo & 1;
    lo = lo >>> 1 | (hi & 1) << 31;
    hi = hi >>> 1 ^ (out ? 3774873600 : 0);
  }
  return hi >>> 0;
}));
function aesGcmDecrypt(key, iv, data, aad = new Uint8Array(0)) {
  const c = blockCipher("AES", key);
  if (!c || data.length < 16 || iv.length === 0) return null;
  const h = new Uint8Array(16);
  c.encryptBlock(new Uint8Array(16), 0, h, 0);
  const word = (b, i) => (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0;
  const half = (v) => Uint32Array.of(v[0] >>> 1 ^ (v[3] & 1 ? 3774873600 : 0), v[1] >>> 1 | v[0] << 31, v[2] >>> 1 | v[1] << 31, v[3] >>> 1 | v[2] << 31);
  const M = Array.from({ length: 16 }, () => new Uint32Array(4));
  M[8] = Uint32Array.of(word(h, 0), word(h, 4), word(h, 8), word(h, 12));
  for (let i = 4; i > 0; i >>= 1) M[i] = half(M[i * 2]);
  for (let i = 2; i < 16; i *= 2) for (let j = 1; j < i; j++) M[i + j] = M[i].map((x, k) => x ^ M[j][k]);
  const ghash = (...parts) => {
    let a = 0, b = 0, e = 0, f = 0;
    const block = new Uint8Array(16), reduce = GHASH_REDUCE();
    for (const p of parts) for (let o = 0; o < p.length; o += 16) {
      let s = p, at = o;
      if (p.length - o < 16) {
        block.fill(0);
        block.set(p.subarray(o));
        s = block;
        at = 0;
      }
      a ^= word(s, at);
      b ^= word(s, at + 4);
      e ^= word(s, at + 8);
      f ^= word(s, at + 12);
      let z0 = 0, z1 = 0, z2 = 0, z3 = 0;
      for (let n = 31; n >= 0; n--) {
        const rem = z3 & 15;
        z3 = z3 >>> 4 | z2 << 28;
        z2 = z2 >>> 4 | z1 << 28;
        z1 = z1 >>> 4 | z0 << 28;
        z0 = z0 >>> 4 ^ reduce[rem];
        const m = M[(n < 8 ? a : n < 16 ? b : n < 24 ? e : f) >>> 28 - 4 * (n & 7) & 15];
        z0 ^= m[0];
        z1 ^= m[1];
        z2 ^= m[2];
        z3 ^= m[3];
      }
      a = z0;
      b = z1;
      e = z2;
      f = z3;
    }
    const out = new Uint8Array(16), dv = new DataView(out.buffer);
    [a, b, e, f].forEach((x, i) => dv.setUint32(i * 4, x, false));
    return out;
  };
  const lens = (a, b) => {
    const o = new Uint8Array(16);
    const dv = new DataView(o.buffer);
    dv.setUint32(4, a * 8, false);
    dv.setUint32(12, b * 8, false);
    return o;
  };
  const ct = data.subarray(0, data.length - 16), tag = data.subarray(data.length - 16);
  let j0;
  if (iv.length === 12) {
    j0 = new Uint8Array(16);
    j0.set(iv);
    j0[15] = 1;
  } else j0 = ghash(iv, lens(0, iv.length));
  const want = ghash(aad, ct, lens(aad.length, ct.length));
  const e0 = new Uint8Array(16);
  c.encryptBlock(j0, 0, e0, 0);
  for (let i = 0; i < 16; i++) if ((want[i] ^ e0[i]) !== tag[i]) return null;
  const ctr = Uint8Array.from(j0);
  for (let i = 15; i >= 12; i--) {
    ctr[i] = ctr[i] + 1 & 255;
    if (ctr[i] !== 0) break;
  }
  return decryptMode(c, "CTR", ct, ctr);
}
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function huffman(lengths, n) {
  const count = new Uint16Array(16), symbol = new Uint16Array(n);
  for (let i = 0; i < n; i++) count[lengths[i]]++;
  let left = 1;
  for (let len = 1; len < 16; len++) {
    left = (left << 1) - count[len];
    if (left < 0) return null;
  }
  const offs = new Uint16Array(16);
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + count[len];
  for (let i = 0; i < n; i++) if (lengths[i] !== 0) symbol[offs[lengths[i]]++] = i;
  return { count, symbol };
}
const FIXED = lazy(() => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  return [huffman(l, 288), huffman(new Uint8Array(30).fill(5), 30)];
});
function inflateRaw(src, start = 0, max = 32 << 20) {
  let pos = start, bitbuf = 0, bitcnt = 0, n = 0;
  let out = new Uint8Array(Math.max(1024, Math.min(max, src.length * 4)));
  const bits = (need) => {
    let val = bitbuf;
    while (bitcnt < need) {
      if (pos >= src.length) return -1;
      val |= src[pos++] << bitcnt;
      bitcnt += 8;
    }
    bitbuf = val >>> need;
    bitcnt -= need;
    return val & (1 << need) - 1;
  };
  const decode = (h) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      const b = bits(1);
      if (b < 0) return -1;
      code |= b;
      const count = h.count[len];
      if (code - count < first) return h.symbol[index + (code - first)];
      index += count;
      first = first + count << 1;
      code <<= 1;
    }
    return -1;
  };
  const put = (b) => {
    if (n >= out.length) {
      if (out.length >= max) return false;
      const o = new Uint8Array(Math.min(max, out.length * 2));
      o.set(out);
      out = o;
    }
    out[n++] = b;
    return true;
  };
  const codes = (lc, dc) => {
    for (; ; ) {
      const sym = decode(lc);
      if (sym < 0) return false;
      if (sym < 256) {
        if (!put(sym)) return false;
        continue;
      }
      if (sym === 256) return true;
      if (sym - 257 >= 29) return false;
      const eb = bits(LEN_EXTRA[sym - 257]);
      const ds = eb < 0 ? -1 : decode(dc);
      if (ds < 0 || ds >= 30) return false;
      const db = bits(DIST_EXTRA[ds]);
      if (db < 0) return false;
      const dist = DIST_BASE[ds] + db;
      if (dist > n) return false;
      for (let len = LEN_BASE[sym - 257] + eb; len > 0; len--) if (!put(out[n - dist])) return false;
    }
  };
  for (; ; ) {
    const last = bits(1), type = bits(2);
    if (last < 0 || type < 0) return null;
    if (type === 0) {
      bitbuf = 0;
      bitcnt = 0;
      if (pos + 4 > src.length) return null;
      const len = src[pos] | src[pos + 1] << 8, nlen = src[pos + 2] | src[pos + 3] << 8;
      pos += 4;
      if ((len ^ 65535) !== nlen || pos + len > src.length) return null;
      for (let i = 0; i < len; i++) if (!put(src[pos++])) return null;
    } else if (type === 1) {
      const [l, d] = FIXED();
      if (!codes(l, d)) return null;
    } else if (type === 2) {
      const nl = bits(5), nd = bits(5), nc = bits(4);
      if (nl < 0 || nd < 0 || nc < 0 || nl + 257 > 286 || nd + 1 > 30) return null;
      const NL = nl + 257, ND = nd + 1;
      const cl = new Uint8Array(19);
      for (let i = 0; i < nc + 4; i++) {
        const b = bits(3);
        if (b < 0) return null;
        cl[CL_ORDER[i]] = b;
      }
      const clh = huffman(cl, 19);
      if (!clh) return null;
      const lengths = new Uint8Array(NL + ND);
      for (let i = 0; i < NL + ND; ) {
        const sym = decode(clh);
        if (sym < 0) return null;
        if (sym < 16) {
          lengths[i++] = sym;
          continue;
        }
        if (sym === 16 && i === 0) return null;
        const prev = sym === 16 ? lengths[i - 1] : 0;
        const b = bits(sym === 16 ? 2 : sym === 17 ? 3 : 7);
        if (b < 0) return null;
        let rep = (sym === 18 ? 11 : 3) + b;
        if (i + rep > NL + ND) return null;
        while (rep-- > 0) lengths[i++] = prev;
      }
      if (lengths[256] === 0) return null;
      const lc = huffman(lengths.subarray(0, NL), NL), dc = huffman(lengths.subarray(NL), ND);
      if (!lc || !dc || !codes(lc, dc)) return null;
    } else return null;
    if (last) break;
  }
  return { out: out.subarray(0, n), end: pos };
}
const le32 = (b, o) => (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0;
function gunzip(b) {
  if (b.length < 18 || b[0] !== 31 || b[1] !== 139 || b[2] !== 8) return null;
  const flg = b[3];
  let p = 10;
  if (flg & 4) {
    if (p + 2 > b.length) return null;
    p += 2 + (b[p] | b[p + 1] << 8);
  }
  for (const bit of [8, 16]) if (flg & bit) {
    while (p < b.length && b[p] !== 0) p++;
    p++;
  }
  if (flg & 2) p += 2;
  if (p >= b.length) return null;
  const r = inflateRaw(b, p);
  if (!r || r.end + 8 > b.length) return null;
  const crc = crc32(r.out);
  const want = le32(b, r.end);
  if ((crc[0] << 24 | crc[1] << 16 | crc[2] << 8 | crc[3]) >>> 0 !== want || le32(b, r.end + 4) !== r.out.length >>> 0) return null;
  return { out: r.out, end: r.end + 8 };
}
function zlibInflate(b) {
  if (b.length < 6 || (b[0] & 15) !== 8 || (b[0] << 8 | b[1]) % 31 !== 0 || (b[1] & 32) !== 0) return null;
  const r = inflateRaw(b, 2);
  if (!r || r.end + 4 > b.length) return null;
  let s1 = 1, s2 = 0;
  for (let i = 0; i < r.out.length; i++) {
    s1 = (s1 + r.out[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const want = (b[r.end] << 24 | b[r.end + 1] << 16 | b[r.end + 2] << 8 | b[r.end + 3]) >>> 0;
  return (s2 << 16 | s1) >>> 0 === want ? { out: r.out, end: r.end + 4 } : null;
}
const __viteBrowserExternal = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null
}, Symbol.toStringTag, { value: "Module" }));
export {
  DES_TABLES as A,
  utf16leBytes as B,
  isSbox as C,
  DIGESTS as D,
  encryptMode as E,
  addPad as F,
  isMd5Shifts as G,
  KEY_SIZES as K,
  MD5_SHIFTS as M,
  SWAPPABLE as S,
  __viteBrowserExternal as _,
  utf8Text as a,
  base64Bytes as b,
  blockCipher as c,
  decryptMode as d,
  evpBytesToKey as e,
  concatBytes as f,
  aesGcmDecrypt as g,
  hexBytes as h,
  gunzip as i,
  hexOf as j,
  unpad as k,
  aesSbox as l,
  md5 as m,
  sha1 as n,
  base64Of as o,
  base64Canonical as p,
  initOf as q,
  rc4 as r,
  sha256 as s,
  swappedDigest as t,
  utf8Bytes as u,
  hmac as v,
  sm3 as w,
  SM4_FK as x,
  SM4_SBOX as y,
  zlibInflate as z
};
