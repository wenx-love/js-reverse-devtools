import { h as hexBytes, b as base64Bytes, u as utf8Bytes, a as utf8Text$1, e as evpBytesToKey, c as blockCipher, d as decryptMode, f as concatBytes, g as aesGcmDecrypt, r as rc4, i as gunzip, z as zlibInflate, j as hexOf, m as md5, s as sha256, k as unpad, K as KEY_SIZES, l as aesSbox } from "./__vite-browser-external-M86nX74u.js";
const SAMPLE = 64;
function longText(s) {
  let sample = "";
  for (let i = 0; i < SAMPLE && s.length > 0; i++) sample += s[Math.floor(i * (s.length - 1) / (SAMPLE - 1))];
  return { n: s.length, sample };
}
const sameLong = (a, b) => a.n === b.n && a.sample === b.sample;
const WASM_LOW = 1024;
const SIZE_MAX = 1 << 20;
const sizeAfter = (nums, i) => {
  const n = nums[i + 1];
  return typeof n === "number" && n > 0 && n < SIZE_MAX ? n : 0;
};
const hex = (b) => b.map((x) => x.toString(16).padStart(2, "0")).join("");
function utf8(b) {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(b));
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s) ? null : s;
  } catch {
    return null;
  }
}
function chunkText(x, rust = false) {
  if (!x) return null;
  const sized = x.n >= (rust ? 1 : 2) && x.n <= x.b.length ? utf8(x.b.slice(0, x.n)) : null;
  if (rust) return sized;
  const toZero = x.start && x.zero >= 2 ? utf8(x.b.slice(0, x.zero)) : null;
  return sized !== null && (toZero === null || x.n === x.zero || x.n >= 8 && x.n < x.zero) ? sized : toZero;
}
const chunkHex = (x) => x.n >= 8 && x.n <= x.b.length ? hex(x.b.slice(0, x.n)) : null;
function chunkIn(x, rust = false) {
  const s = chunkText(x, rust);
  if (s !== null) return { s };
  const h = x && (rust || x.n < WASM_LOW) ? chunkHex(x) : null;
  return h !== null ? { h } : null;
}
const chunkMark = (x) => x.b.slice(0, Math.min(64, x.n || (x.zero > 0 ? x.zero : 64)));
const changed = (x, was) => !was || was.some((v, i) => x.b[i] !== v);
function outTries(vals, results, e) {
  const num = (v) => v?.type === "i32" && /^-?\d+$/.test(v.text) ? Number(v.text) >>> 0 : null, v0 = num(vals[0]), v1 = num(vals[1]);
  if (results > 1) return v0 !== null && v0 >= WASM_LOW && v1 ? [{ how: "multi", at: v0, n: v1 }] : [];
  if (vals[0]?.type === "i64" && /^-?\d+$/.test(vals[0].text)) {
    const x = BigInt.asUintN(64, BigInt(vals[0].text)), at = Number(x >> 32n), n = Number(x & 0xffffffffn);
    return at >= WASM_LOW && n > 0 && n < SIZE_MAX ? [{ how: "packed", at, n }] : [];
  }
  const out = [], first = e.nums[0];
  if (v0 !== null && v0 >= WASM_LOW) out.push({ how: "ptr", at: v0 });
  if (e.rust) {
    if (!results && typeof first === "number" && first >= WASM_LOW) out.push({ how: "pair", arg: 0, at: first, pair: true });
    return out;
  }
  for (const i of e.marks.keys()) out.push({ how: "arg", arg: i, at: e.nums[i], n: v0 && v0 < SIZE_MAX ? v0 : sizeAfter(e.nums, i) });
  return out;
}
function outOf(tries, got, marks) {
  for (const [k, t] of tries.entries()) {
    const x = got[k];
    if (!x) continue;
    const base = { how: t.how, ...t.arg !== void 0 ? { arg: t.arg } : {}, at: x.at };
    if (t.how === "ptr") {
      const s2 = chunkText(x);
      if (s2 !== null) return { ...base, n: x.zero, s: s2 };
      continue;
    }
    if (t.how === "arg") {
      if (!changed(x, marks.get(t.arg))) continue;
      const s2 = chunkText(x), h2 = s2 === null && x.n ? chunkHex(x) : null;
      if (s2 !== null && s2.length >= 8) return { ...base, n: x.n && new TextEncoder().encode(s2).length === x.n ? x.n : x.zero, s: s2 };
      if (h2 !== null) return { ...base, n: x.n, h: h2 };
      continue;
    }
    const s = chunkText(x, true), h = s === null ? chunkHex(x) : null;
    if (s !== null) return { ...base, n: x.n, s };
    if (h !== null) return { ...base, n: x.n, h };
  }
  return null;
}
function wasmModuleName(url) {
  if (/^data:/i.test(url)) return "内嵌的 WASM 模块";
  if (!/^https?:/i.test(url)) return "WASM 模块";
  const tail = url.split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? "";
  try {
    return tail ? decodeURIComponent(tail) : "WASM 模块";
  } catch {
    return tail;
  }
}
function wasmFrameUrl(url) {
  if (!/^data:/i.test(url) || url.length <= 120) return url;
  let h = 2166136261;
  for (let i = 0; i < url.length; i++) {
    h ^= url.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return "data:（内嵌的 WASM 模块，" + url.length + " 个字符，" + (h >>> 0).toString(16) + "）";
}
function wasmBytesKey(bytes) {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return "bytes:" + bytes.length + ":" + (h >>> 0).toString(16);
}
function wasmPauseAt(params) {
  const top = params?.callFrames?.[0];
  if (!isWasmFrame(top)) return null;
  const loc = top.location ?? {};
  return String(loc.scriptId ?? "") + ":" + Number(loc.columnNumber ?? -1);
}
const noHits = (params) => !(Array.isArray(params?.hitBreakpoints) && params.hitBreakpoints.length > 0);
class WasmLeftovers {
  at = /* @__PURE__ */ new Map();
  temp = /* @__PURE__ */ new Set();
  add(scriptId, cols) {
    let s = this.at.get(scriptId);
    if (!s) {
      s = /* @__PURE__ */ new Set();
      this.at.set(scriptId, s);
    }
    for (const c of cols) s.add(c);
  }
  /** 不再算留下的（记录又在这一处下好了自己的断点） */
  drop(scriptId, col) {
    const s = this.at.get(scriptId);
    if (!s) return;
    s.delete(col);
    if (!s.size) this.at.delete(scriptId);
  }
  get size() {
    let n = 0;
    for (const s of this.at.values()) n += s.size;
    return n;
  }
  has(scriptId) {
    return this.at.has(scriptId);
  }
  /** 停在留下的某一处（没有命中本会话的断点，或命中的只是清的时候临时下的） */
  matches(params) {
    const at = wasmPauseAt(params);
    if (!at) return false;
    const hits = Array.isArray(params?.hitBreakpoints) ? params.hitBreakpoints.map(String) : [];
    if (!hits.every((h) => this.temp.has(h))) return false;
    const i = at.lastIndexOf(":");
    return this.at.get(at.slice(0, i))?.has(Number(at.slice(i + 1))) ?? false;
  }
  /** 调试器重新报上了这个脚本：每一处再下一个、再撤掉（撤完才从记着的里去掉，清的过程中停下也认得） */
  async sweep(send, scriptId) {
    const cols = this.at.get(scriptId);
    if (!cols) return;
    for (const col of [...cols]) {
      let id = "";
      try {
        const r = await send("Debugger.setBreakpoint", { location: { scriptId, lineNumber: 0, columnNumber: col } });
        id = String(r?.breakpointId ?? "");
        if (id) {
          this.temp.add(id);
          await send("Debugger.removeBreakpoint", { breakpointId: id });
        }
      } catch {
      }
      if (id) this.temp.delete(id);
      this.drop(scriptId, col);
    }
  }
  clear() {
    this.at.clear();
    this.temp.clear();
  }
}
const PAGE_ORIGIN = "(() => { try { return globalThis.top.performance.timeOrigin } catch { return null } })()";
const onlyIn = (origin) => '(() => { try { const t = globalThis.top.performance.timeOrigin; return typeof t !== "number" || t === ' + origin + " } catch { return true } })()";
async function pageOrigin(send) {
  const r = await send("Runtime.evaluate", { expression: PAGE_ORIGIN, returnByValue: true, silent: true }).catch(() => null);
  return typeof r?.result?.value === "number" && r.result.value > 0 ? r.result.value : null;
}
const isWasmFrame = (f) => Array.isArray(f?.scopeChain) && f.scopeChain.some((s) => s?.type === "wasm-expression-stack");
async function valueOf(send, o) {
  if (!o) return null;
  if (o.type === "number") return { type: "f64", text: String(o.unserializableValue ?? o.value) };
  if (o.type === "bigint") return { type: "i64", text: String(o.unserializableValue ?? o.description ?? "").replace(/n$/, "") };
  if (o.subtype !== "wasmvalue" || !o.objectId) return null;
  const pr = await send("Runtime.getProperties", { objectId: o.objectId, ownProperties: true });
  const list = Array.isArray(pr?.result) ? pr.result : [];
  const type = String(list.find((x) => x?.name === "type")?.value?.value ?? o.description ?? "");
  const v = list.find((x) => x?.name === "value")?.value;
  if (!v) return null;
  if (v.type === "number") return { type, text: String(v.unserializableValue ?? v.value) };
  if (v.type === "bigint") return { type, text: String(v.unserializableValue ?? v.description ?? "").replace(/n$/, "") };
  if (v.type === "string") return { type, text: String(v.value) };
  return { type, text: String(v.description ?? v.type) };
}
async function scopeProps(send, frame, type) {
  const s = (frame?.scopeChain ?? []).find((x) => x?.type === type);
  if (!s?.object?.objectId) return null;
  const pr = await send("Runtime.getProperties", { objectId: s.object.objectId, ownProperties: true });
  return Array.isArray(pr?.result) ? pr.result : null;
}
async function wasmParams(send, frame, n) {
  if (n <= 0) return [];
  const list = await scopeProps(send, frame, "local");
  if (!list) return [];
  return Promise.all(list.slice(0, n).map((x) => valueOf(send, x?.value).catch(() => null)));
}
async function wasmStackTop(send, frame, n) {
  if (n <= 0) return [];
  const list = await scopeProps(send, frame, "wasm-expression-stack");
  const st = list?.find((x) => x?.name === "stack")?.value;
  if (!st?.objectId) return [];
  const pr = await send("Runtime.getProperties", { objectId: st.objectId, ownProperties: true });
  const items = (Array.isArray(pr?.result) ? pr.result : []).filter((x) => /^\d+$/.test(String(x?.name))).sort((a, b) => Number(a.name) - Number(b.name));
  return Promise.all(items.slice(Math.max(0, items.length - n)).map((x) => valueOf(send, x?.value).catch(() => null)));
}
async function wasmMemory(send, frame) {
  const list = await scopeProps(send, frame, "module");
  const mems = list?.find((x) => x?.name === "memories")?.value;
  if (!mems?.objectId) return null;
  const pr = await send("Runtime.getProperties", { objectId: mems.objectId, ownProperties: true });
  const first = (Array.isArray(pr?.result) ? pr.result : []).find((x) => x?.value?.objectId && x.value.className === "Memory");
  return first?.value?.objectId ?? null;
}
const CHUNKS = `function (list, cap) {
  var b = new Uint8Array(this.buffer), z = b.length, out = [], u32 = function (p) { return (b[p] | b[p + 1] << 8 | b[p + 2] << 16 | b[p + 3] << 24) >>> 0; };
  for (var i = 0; i < list.length; i++) {
    var p = list[i][0], n = list[i][1], a = [], zero = -1;
    out[i] = null;
    if (list[i][2]) { if (!(p >= 8 && p + 8 <= z)) continue; n = u32(p + 4); p = u32(p); if (!n || p + n > z) continue; }
    if (!(p >= 1024 && p < z)) continue;
    if (p + n > z) n = 0;
    for (var j = 0, e = Math.min(cap, z - p); j < e; j++) { var v = b[p + j]; if (v === 0 && zero < 0) zero = j; else if (v < 9 && !n && zero < 0) zero = -2; if (zero !== -1 && j >= n && j >= 64) break; a[j] = v; }
    out[i] = { at: p, n: n, b: a, zero: zero < 0 ? -1 : zero, start: b[p - 1] === 0 || p % 4 === 0 };
  }
  return out;
}`;
const CAP = 65536;
async function chunksAt(send, memory, spots, cap) {
  const r = await send("Runtime.callFunctionOn", { objectId: memory, functionDeclaration: CHUNKS, arguments: [{ value: spots.map((x) => [x.at, x.n ?? 0, x.pair ? 1 : 0]) }, { value: cap }], returnByValue: true, silent: true, throwOnSideEffect: true });
  return !r?.exceptionDetails && Array.isArray(r?.result?.value) ? r.result.value : [];
}
const isRust = (m) => m.funcs.some((f) => /^__wbindgen_/.test(f.name));
async function wasmInputs(send, frame, vals, rust, memory) {
  const nums = vals.map((v) => v?.type === "i32" && /^-?\d+$/.test(v.text) ? Number(v.text) >>> 0 : null), e = { nums, ins: nums.map(() => null), marks: /* @__PURE__ */ new Map(), raw: /* @__PURE__ */ new Map(), rust };
  const which = nums.flatMap((p, i) => p !== null && p >= WASM_LOW ? [i] : []), mem = which.length ? await (memory ?? wasmMemory(send, frame)) : null;
  if (!mem) return e;
  const got = await chunksAt(send, mem, which.map((i) => ({ at: nums[i], n: sizeAfter(nums, i) })), CAP);
  which.forEach((i, k) => {
    const x = got[k];
    if (x) {
      e.ins[i] = chunkIn(x, rust);
      e.marks.set(i, chunkMark(x));
      e.raw.set(i, x.b.slice(0, 256));
    }
  });
  return e;
}
async function wasmOutput(send, frame, vals, results, e, memory) {
  const tries = outTries(vals, results, e), mem = tries.length ? await (memory ?? wasmMemory(send, frame)) : null;
  return mem ? outOf(tries, await chunksAt(send, mem, tries, CAP), e.marks) : null;
}
const NO_RESULT = "没有返回值，或者返回的是 JS 对象";
const mayGive = (f, rust, signer) => f.results.length > 0 || (rust ? f.params[0] === "i32" : f.params.length >= 2 && signer.test(f.name));
function wasmBreakpoints(m, keep) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const f of m.funcs) {
    if (seen.has(f.index) || !keep(f)) continue;
    seen.add(f.index);
    const exits = f.exits.filter((x) => x !== f.entry);
    out.push({ f, at: f.entry, role: exits.length === f.exits.length ? "entry" : "both" });
    for (const x of exits) out.push({ f, at: x, role: "exit" });
  }
  return out;
}
const WASM_RUNTIME = /^(?:_?_?wbindgen|__wbg_|__externref|stack(?:Save|Restore|Alloc)$|_?initialize$|__wasm_call_ctors$|_?malloc$|_?free$|_?realloc$|_?calloc$|_?emscripten_|__errno_location$|_?fflush$|setThrew$|dynCall_|__getTypeName$|__embind_|_start$|__cxa_|__funcs_on_exit$|__stdio_exit$|__set_stack_limits$|run$|resume$|getsp$)/;
const CTX_STEP = 2 ** 32;
const TAG = /^w(\d+)!/;
const tagOf = (n) => n ? "w" + n + "!" : "";
const targetNo = (id) => {
  if (typeof id === "number") return id >= CTX_STEP ? Math.floor(id / CTX_STEP) : 0;
  const m = typeof id === "string" ? TAG.exec(id) : null;
  return m ? Number(m[1]) : 0;
};
const isObj = (x) => !!x && typeof x === "object";
class Tagger {
  constructor(n) {
    this.n = n;
    this.tag = tagOf(n);
  }
  tag;
  id(o, key) {
    const v = o[key];
    if (typeof v === "string" && v && !TAG.test(v)) o[key] = this.tag + v;
  }
  ctx(o, key) {
    const v = o[key];
    if (typeof v === "number" && v < CTX_STEP) o[key] = v + this.n * CTX_STEP;
  }
  loc = (l) => {
    if (isObj(l)) this.id(l, "scriptId");
  };
  /** RemoteObject。value 是页面里的数据，不看；只有 [[FunctionLocation]] 那种的 value 是脚本位置 */
  remote = (o) => {
    if (!isObj(o)) return;
    this.id(o, "objectId");
    if (isObj(o.deepSerializedValue)) this.id(o.deepSerializedValue, "objectId");
    if (o.subtype === "internal#location") this.loc(o.value);
  };
  stack = (s) => {
    for (let at = s, depth = 0; isObj(at) && depth < 64; at = at.parent, depth++) {
      if (Array.isArray(at.callFrames)) at.callFrames.forEach(this.loc);
      if (isObj(at.parentId)) this.id(at.parentId, "id");
    }
  };
  error = (e) => {
    if (isObj(e)) {
      this.id(e, "scriptId");
      this.remote(e.exception);
      this.stack(e.stackTrace);
      this.ctx(e, "executionContextId");
    }
  };
  prop = (p) => {
    if (isObj(p)) for (const k of ["value", "get", "set", "symbol"]) this.remote(p[k]);
  };
  frame = (f) => {
    if (!isObj(f)) return;
    this.id(f, "callFrameId");
    this.loc(f.location);
    this.loc(f.functionLocation);
    this.remote(f.this);
    this.remote(f.returnValue);
    if (Array.isArray(f.scopeChain)) {
      for (const s of f.scopeChain) if (isObj(s)) {
        this.remote(s.object);
        this.loc(s.startLocation);
        this.loc(s.endLocation);
      }
    }
  };
  result(method, r) {
    if (!isObj(r) || !/^(?:Debugger|Runtime|DOMDebugger)\./.test(method)) return r;
    for (const k of ["breakpointId", "scriptId", "streamId"]) this.id(r, k);
    if (Array.isArray(r.callFrames)) r.callFrames.forEach(this.frame);
    if (Array.isArray(r.listeners)) {
      for (const l of r.listeners) if (isObj(l)) {
        this.id(l, "scriptId");
        this.remote(l.handler);
        this.remote(l.originalHandler);
      }
    }
    this.stack(r.asyncStackTrace);
    if (isObj(r.asyncStackTraceId)) this.id(r.asyncStackTraceId, "id");
    this.loc(r.actualLocation);
    if (Array.isArray(r.locations)) r.locations.forEach(this.loc);
    this.error(r.exceptionDetails);
    if (method === "Runtime.getProperties") for (const k of ["result", "internalProperties", "privateProperties"]) {
      if (Array.isArray(r[k])) r[k].forEach(this.prop);
    }
    else this.remote(r.result);
    this.remote(r.objects);
    this.stack(r.stackTrace);
    return r;
  }
  event(method, p) {
    if (!isObj(p)) return p;
    if (method === "Debugger.scriptParsed" || method === "Debugger.scriptFailedToParse") {
      this.id(p, "scriptId");
      this.ctx(p, "executionContextId");
      this.stack(p.stackTrace);
    } else if (method === "Debugger.paused") {
      if (Array.isArray(p.callFrames)) p.callFrames.forEach(this.frame);
      if (Array.isArray(p.hitBreakpoints)) p.hitBreakpoints = p.hitBreakpoints.map((x) => TAG.test(String(x)) ? x : this.tag + String(x));
      this.remote(p.data);
      this.loc(p.data);
      this.stack(p.asyncStackTrace);
      if (isObj(p.asyncStackTraceId)) this.id(p.asyncStackTraceId, "id");
      if (isObj(p.asyncCallStackTraceId)) this.id(p.asyncCallStackTraceId, "id");
    } else if (method === "Debugger.breakpointResolved") {
      this.id(p, "breakpointId");
      this.loc(p.location);
    } else if (method === "Runtime.exceptionThrown") this.error(p.exceptionDetails);
    else if (method === "Runtime.consoleAPICalled") {
      if (Array.isArray(p.args)) p.args.forEach(this.remote);
      this.stack(p.stackTrace);
      this.ctx(p, "executionContextId");
    } else if (method === "Runtime.inspectRequested") {
      this.remote(p.object);
      this.ctx(p, "executionContextId");
    } else if (method === "Runtime.bindingCalled") this.ctx(p, "executionContextId");
    else if (method === "Runtime.executionContextCreated") {
      if (isObj(p.context)) this.ctx(p.context, "id");
    } else if (method === "Runtime.executionContextDestroyed") this.ctx(p, "executionContextId");
    else if (method.startsWith("Network.")) {
      if (isObj(p.initiator)) {
        this.stack(p.initiator.stack);
        this.id(p.initiator, "scriptId");
      }
    }
    return p;
  }
}
function untag(params) {
  let n;
  const see = (id) => {
    const at = targetNo(id);
    if (n !== void 0 && n !== at) throw new Error("编号属于不同的 Worker / iframe");
    n = at;
    return typeof id === "number" ? id - at * CTX_STEP : id.replace(TAG, "");
  };
  const out = { ...params };
  for (const k of ["scriptId", "callFrameId", "objectId", "breakpointId", "promiseObjectId", "prototypeObjectId", "functionObjectId", "streamId"]) if (typeof out[k] === "string" && out[k]) out[k] = see(out[k]);
  for (const k of ["contextId", "executionContextId"]) if (typeof out[k] === "number") out[k] = see(out[k]);
  for (const k of ["location", "start", "end", "targetLocation"]) if (isObj(out[k]) && typeof out[k].scriptId === "string") out[k] = { ...out[k], scriptId: see(out[k].scriptId) };
  if (isObj(out.stackTraceId) && typeof out.stackTraceId.id === "string") out.stackTraceId = { ...out.stackTraceId, id: see(out.stackTraceId.id) };
  if (Array.isArray(out.arguments)) out.arguments = out.arguments.map((a) => isObj(a) && typeof a.objectId === "string" ? { ...a, objectId: see(a.objectId) } : a);
  return { n, params: out };
}
function targetKey(type, url) {
  const u = url.split(/[?#]/)[0];
  return type + " " + (u.startsWith("blob:") ? u.replace(/\/[0-9a-f-]{30,}$/i, "") : u);
}
const plainId = (id) => String(id ?? "").replace(TAG, "").replace(/~\d+$/, "");
function valueLifecycle(cur, prev) {
  const n = cur.length;
  const distinct = new Set(cur).size;
  const loads = prev.filter((p) => p.length > 0);
  const base = { n, distinct, prevLoads: loads.length };
  if (n >= 2 && distinct === n) {
    return { kind: "per-request", ...base, prevPerRequest: loads.filter((p) => p.length >= 2 && new Set(p).size === p.length).length };
  }
  if (distinct > 1) return { kind: "mixed", ...base };
  if (n === 0) return { kind: "single", ...base };
  const v = cur[0];
  const steady = loads.filter((p) => new Set(p).size === 1);
  if (!steady.length) return { kind: n >= 2 ? "per-load-unknown" : "single", ...base };
  const same = steady.filter((p) => p[0] === v).length;
  if (same === steady.length) return { kind: "constant", ...base, prevLoads: steady.length, prevSame: same };
  const steadyWithin = n >= 2 || steady.some((p) => p.length >= 2);
  return { kind: steadyWithin ? "per-load" : "differs-from-prev", ...base, prevLoads: steady.length, prevSame: same };
}
const STEADY_REQUESTS = 3;
function neverChanged(v, cur, prev, requests) {
  return requests >= STEADY_REQUESTS && cur.every((x) => x === v) && prev.every((p) => p.every((x) => x === v));
}
const SHARED_MAX_LEN = 2048;
function sharedBlock(values, minLen = 12) {
  const uniq = [...new Set(values)].filter((v) => v.length > 0);
  if (uniq.length < 2 || uniq.some((v) => v.length > SHARED_MAX_LEN)) return null;
  const first = uniq[0];
  const shortest = uniq.reduce((a, b) => b.length < a.length ? b : a);
  const floor = Math.max(minLen, Math.ceil(shortest.length / 6));
  if (shortest.length < floor) return null;
  const others = uniq.filter((v) => v !== shortest);
  const common = (L) => {
    for (let i = 0; i + L <= shortest.length; i++) {
      const s = shortest.slice(i, i + L);
      if (others.every((v) => v.includes(s))) return s;
    }
    return null;
  };
  let lo = floor, hi = shortest.length;
  let best = common(lo);
  if (!best) return null;
  while (lo < hi) {
    const mid = lo + hi + 1 >> 1;
    const got = common(mid);
    if (got) {
      best = got;
      lo = mid;
    } else hi = mid - 1;
  }
  const start = first.indexOf(best);
  return { text: best, start, end: start + best.length, of: first.length };
}
function msTimestampNear(value, at) {
  if (!/^1\d{12}$/.test(value)) return null;
  const d = Number(value) - at;
  return Math.abs(d) < 864e5 ? d : null;
}
function msTimestampParam(url, at) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  let hit = null;
  u.searchParams.forEach((value, name) => {
    const d = hit ? null : msTimestampNear(value, at);
    if (d !== null) hit = { name, value, delta: d };
  });
  return hit;
}
function setCookieExpiry(line, now) {
  const attrs = line.split(";").slice(1).map((s) => s.trim());
  for (const a of attrs) {
    const m = /^max-age\s*=\s*(-?\d+)$/i.exec(a);
    if (m) return now + Number(m[1]) * 1e3;
  }
  for (const a of attrs) {
    const m = /^expires\s*=\s*(.+)$/i.exec(a);
    if (m) {
      const t = Date.parse(m[1]);
      if (Number.isFinite(t)) return t;
    }
  }
  return null;
}
function expiryText(until, from) {
  const d = new Date(until);
  const day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const ms = until - from;
  if (ms <= 0) return "到 " + day + "（已过期，用来删掉它）";
  const days = ms / 864e5;
  const span = days >= 365 * 1.5 ? "约 " + Math.round(days / 365) + " 年" : days >= 60 ? "约 " + Math.round(days / 30) + " 个月" : days >= 2 ? "约 " + Math.round(days) + " 天" : ms >= 72e5 ? "约 " + Math.round(ms / 36e5) + " 小时" : "约 " + Math.max(1, Math.round(ms / 6e4)) + " 分钟";
  return "到 " + day + "（" + span + "）";
}
const HELD_RUN_MS = 3e3;
function heldBefore(spans, t, run = HELD_RUN_MS) {
  let held = 0, ran = 0, cur = t;
  for (let k = spans.length - 2; k >= 0; k -= 2) {
    const a = spans[k];
    if (!(a < cur)) continue;
    const b = Math.min(spans[k + 1], cur);
    ran += cur - b;
    if (ran >= run) break;
    held += b - a;
    cur = a;
  }
  return held;
}
const STOPS_BACK_MS = 2e4;
const STOPS_MAX = 2e3;
function stopsBefore(spans, t, back = STOPS_BACK_MS, max = STOPS_MAX) {
  const rev = [];
  for (let k = spans.length - 2; k >= 0 && rev.length < max * 2; k -= 2) {
    const a = spans[k];
    if (!(a < t)) continue;
    const b = Math.min(spans[k + 1], t);
    if (b <= t - back) break;
    rev.push(b - t, Math.max(a, t - back) - t);
  }
  return rev.reverse();
}
function heldPulled(d, held) {
  if (!d.length) return [];
  const lo = Math.min(...d);
  return d.map((x, i) => {
    const h = held[i];
    return typeof h === "number" && h > 0 ? Math.max(x - h, lo) : x;
  });
}
const isWs = (c) => c === 32 || c === 10 || c === 9 || c === 12;
const SLASH = 47, GT = 62;
const RAW_TEXT = /* @__PURE__ */ new Set(["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "textarea", "title"]);
const NAMED_REFS = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const LEGACY_REFS = /* @__PURE__ */ new Set(["amp", "lt", "gt", "quot", "nbsp"]);
const C1_REMAP = {
  128: 8364,
  130: 8218,
  131: 402,
  132: 8222,
  133: 8230,
  134: 8224,
  135: 8225,
  136: 710,
  137: 8240,
  138: 352,
  139: 8249,
  140: 338,
  142: 381,
  145: 8216,
  146: 8217,
  147: 8220,
  148: 8221,
  149: 8226,
  150: 8211,
  151: 8212,
  152: 732,
  153: 8482,
  154: 353,
  155: 8250,
  156: 339,
  158: 382,
  159: 376
};
function decodeAttr(s) {
  return s.replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z][a-zA-Z0-9]*)(;?))/g, (m, hex3, dec, name, semi, at, str) => {
    if (hex3 !== void 0 || dec !== void 0) {
      let cp = hex3 !== void 0 ? parseInt(hex3, 16) : parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp === 0 || cp > 1114111 || cp >= 55296 && cp <= 57343) return "�";
      cp = C1_REMAP[cp] ?? cp;
      return String.fromCodePoint(cp);
    }
    if (semi && NAMED_REFS[name] !== void 0) return NAMED_REFS[name];
    if (!semi && LEGACY_REFS.has(name) && str[at + m.length] !== "=") return NAMED_REFS[name];
    return m;
  });
}
function htmlTags(input) {
  const html = input.replace(/\r\n?/g, "\n");
  const n = html.length;
  const out = [];
  let i = 0;
  let dash = -2, bang = -2;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    const c1 = html[lt + 1] ?? "";
    if (html.startsWith("<!--", lt)) {
      const a = lt + 4;
      if (html[a] === ">") {
        i = a + 1;
        continue;
      }
      if (html.startsWith("->", a)) {
        i = a + 2;
        continue;
      }
      if (dash !== -1 && dash < a) dash = html.indexOf("-->", a);
      if (bang !== -1 && bang < a) bang = html.indexOf("--!>", a);
      if (dash < 0 && bang < 0) break;
      i = bang < 0 || dash >= 0 && dash < bang ? dash + 3 : bang + 4;
      continue;
    }
    if (c1 === "!" || c1 === "?" || c1 === "/") {
      const gt = html.indexOf(">", lt + 2);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(c1)) {
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    for (let c; j < n && !isWs(c = html.charCodeAt(j)) && c !== SLASH && c !== GT; ) j++;
    const name = html.slice(lt + 1, j).toLowerCase();
    const attrs = {};
    for (; ; ) {
      for (let c; j < n && (isWs(c = html.charCodeAt(j)) || c === SLASH); ) j++;
      if (j >= n || html[j] === ">") break;
      let k = j + 1;
      for (let c; k < n && !isWs(c = html.charCodeAt(k)) && c !== SLASH && c !== GT && c !== 61; ) k++;
      const an = html.slice(j, k).toLowerCase();
      j = k;
      while (j < n && isWs(html.charCodeAt(j))) j++;
      let av = "";
      if (html[j] === "=") {
        j++;
        while (j < n && isWs(html.charCodeAt(j))) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const e = html.indexOf(q, j + 1);
          av = html.slice(j + 1, e < 0 ? n : e);
          j = e < 0 ? n : e + 1;
        } else {
          let e = j;
          for (let c; e < n && !isWs(c = html.charCodeAt(e)) && c !== GT; ) e++;
          av = html.slice(j, e);
          j = e;
        }
      }
      if (!(an in attrs)) attrs[an] = decodeAttr(av);
    }
    if (j >= n) break;
    j++;
    const tag = { name, attrs };
    out.push(tag);
    if (name === "plaintext") break;
    if (RAW_TEXT.has(name)) {
      const re = new RegExp("</" + name + "(?=[\\t\\n\\f />])", "gi");
      re.lastIndex = j;
      const m = re.exec(html);
      if (name === "script") tag.text = html.slice(j, m ? m.index : n);
      if (!m) break;
      const gt = html.indexOf(">", m.index);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    i = j;
  }
  return out;
}
function rmScriptSrcs(html, base) {
  return rmSrcsOf(htmlTags(html), base);
}
function rmSrcsOf(tags, base) {
  const out = [];
  let docBase = base;
  let based = false;
  for (const t of tags) {
    if (t.name === "base" && !based && t.attrs.href !== void 0) {
      based = true;
      try {
        docBase = new URL(t.attrs.href.trim(), base).href;
      } catch {
      }
      continue;
    }
    if (t.name !== "script" || t.attrs.r !== "m" || !t.attrs.src) continue;
    let url = t.attrs.src.trim();
    try {
      url = new URL(url, docBase).href;
    } catch {
    }
    if (!out.includes(url)) out.push(url);
  }
  return out;
}
const noHash = (u) => {
  const i = u.indexOf("#");
  return i < 0 ? u : u.slice(0, i);
};
const RM_ATTR = /[\s"'/]r\s*=\s*["']?m["'\s/>]/i;
function riverPage(html, base) {
  if (!RM_ATTR.test(html)) return null;
  const tags = htmlTags(html);
  const mark = tags.some((t) => t.name === "script" && t.attrs.src === void 0 && (t.attrs.r === "m" || /\$(?:_ts|_ss)\b/.test(t.text ?? "")) || t.name === "meta" && t.attrs.r === "m");
  if (!mark) return null;
  const srcs = rmSrcsOf(tags, base);
  return srcs.length ? srcs : null;
}
function binaryString(b) {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
function utf8Text(b) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return null;
  }
}
const TEXT_TYPE = /^(text\/|application\/(json|xml)\b|[^;]*\+(json|xml)\b)/i;
function multipartParts(body, contentType) {
  const bin = binaryString(body);
  const b = /;\s*boundary=(?:"([^"]+)"|([^\s;,]+))/i.exec(contentType);
  const boundary = b?.[1] ?? b?.[2] ?? /^--([^\r\n]{1,200})\r\n/.exec(bin)?.[1];
  if (!boundary) return null;
  const mark = "--" + boundary;
  let at = bin.startsWith(mark) ? 0 : bin.indexOf("\r\n" + mark) + 2;
  if (at === 1) return null;
  const out = [];
  while (at >= 0 && !bin.startsWith("--", at + mark.length) && out.length < 1e3) {
    const head = bin.indexOf("\r\n", at + mark.length), blank = head < 0 ? -1 : bin.indexOf("\r\n\r\n", head);
    if (blank < 0) break;
    const next = bin.indexOf("\r\n" + mark, blank + 4), end = next < 0 ? bin.length : next;
    const headers = new TextDecoder().decode(body.subarray(head, blank));
    const where = /^content-disposition:(.*)$/im.exec(headers)?.[1] ?? "";
    const n = /;\s*name=(?:"([^"]*)"|([^\s;]+))/i.exec(where), f = /;\s*filename\*?=(?:"([^"]*)"|([^\s;]+))/i.exec(where);
    const content = body.subarray(blank + 4, end);
    const isText = !f || (f[1] ?? f[2]) === "blob" && TEXT_TYPE.test(/^content-type:\s*(.*)$/im.exec(headers)?.[1] ?? "");
    const text = isText ? utf8Text(content) : null;
    if (n) out.push({ name: (n[1] ?? n[2]).replace(/%(22|0D|0A)/gi, (_m, x) => String.fromCharCode(parseInt(x, 16))), ...text !== null ? { text } : {}, length: content.length, file: !!f });
    at = next < 0 ? -1 : next + 2;
  }
  return out.length ? out : null;
}
function textFieldsJson(parts) {
  const m = /* @__PURE__ */ new Map();
  for (const p of parts) if (p.text !== void 0) m.set(p.name, [...m.get(p.name) ?? [], p.text]);
  return "{" + [...m].map(([k, v]) => JSON.stringify(k) + ":" + JSON.stringify(v.length > 1 ? v : v[0])).join(",") + "}";
}
function mediaType(v) {
  const t = String(v ?? "").split(/[;,]/)[0].trim().toLowerCase();
  return /^[\w!#$&^.+-]{1,100}\/[\w!#$&^.+-]{1,100}$/.test(t) ? t : void 0;
}
function paramNamesOf(q) {
  const out = [];
  q.forEach((_v, k) => {
    if (!out.includes(k)) out.push(k);
  });
  return out;
}
function bodyNamesOf(body, contentType) {
  if (!body) return [];
  const parts = mediaType(contentType) === "multipart/form-data" ? multipartParts(new TextEncoder().encode(body), contentType) : null;
  if (parts) return [...new Set(parts.map((p) => p.name))].slice(0, 50);
  const t = body.trim();
  if (t.startsWith("{")) {
    try {
      const o = JSON.parse(t);
      return o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).slice(0, 50) : [];
    } catch {
      return [];
    }
  }
  if (/x-www-form-urlencoded/i.test(contentType) || /^[\w.%\-[\]]+=[^\s]*$/.test(t)) {
    try {
      return paramNamesOf(new URLSearchParams(t)).slice(0, 50);
    } catch {
      return [];
    }
  }
  return [];
}
function observedRequest(r) {
  let u;
  try {
    u = new URL(r.url);
  } catch {
    return null;
  }
  if (!/^(https?|wss?):$/.test(u.protocol)) return null;
  const ct = r.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
  const bodyNames = bodyNamesOf(r.body, ct), contentType = mediaType(ct);
  return {
    method: r.method || "GET",
    type: r.type || "Other",
    host: u.host,
    path: u.pathname.replace(/;[^/]*/g, ""),
    ...contentType ? { contentType } : {},
    paramNames: paramNamesOf(u.searchParams).slice(0, 50),
    headerNames: r.headers.map((h) => h.name).slice(0, 50),
    ...bodyNames.length ? { bodyNames } : {}
  };
}
const SAMPLE_MAX = 10;
const SAMPLE_BODY_MAX = 16 * 1024;
const SAMPLE_RESPONSE_MAX = 1024 * 1024;
const SAMPLES_MAX_BYTES = 4 * 1024 * 1024;
const enc = new TextEncoder();
function cutUtf8(s, max) {
  if (s.length * 3 <= max) return { text: s, cut: false };
  const { read } = enc.encodeInto(s, new Uint8Array(max));
  return read < s.length ? { text: s.slice(0, read), cut: true } : { text: s, cut: false };
}
const HEADERS_MAX = 100;
const HEADER_VALUE_MAX = 16 * 1024;
function secretHeaders(list) {
  const out = [];
  for (const h of Array.isArray(list) ? list : []) {
    if (!h || typeof h.name !== "string" || typeof h.value !== "string") continue;
    const name = h.name.trim();
    if (!name || name.startsWith(":") || h.value.length > HEADER_VALUE_MAX) continue;
    out.push({ name, value: h.value });
    if (out.length >= HEADERS_MAX) break;
  }
  return out;
}
const isJsonType = (type) => /[/+](x-)?json$/.test(mediaType(type) ?? "");
function parses(s) {
  try {
    JSON.parse(s.replace(/^\ufeff/, ""));
    return true;
  } catch {
    return false;
  }
}
function bodyOf(x) {
  if (x.body === void 0) return { bodyTruncated: true };
  if (!x.body?.length) return {};
  const bytes = x.body, ct = x.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
  const parts = mediaType(ct) === "multipart/form-data" ? multipartParts(bytes, ct) : null;
  const text = parts ? textFieldsJson(parts) : utf8Text(bytes);
  if (text === null) return { bodyTruncated: true };
  const files = (parts ?? []).filter((p) => p.text === void 0);
  const empty = files.filter((p) => !p.length).length, missing = x.sentLength === void 0 || x.sentLength < bytes.length ? null : x.sentLength - bytes.length;
  const length = (n) => n || (missing === null ? void 0 : !missing ? 0 : empty === 1 ? missing : void 0);
  const c = cutUtf8(text, SAMPLE_BODY_MAX);
  return {
    body: c.text,
    ...c.cut ? { bodyTruncated: true } : {},
    ...files.length ? { binaryFields: files.map((p) => {
      const n = length(p.length);
      return { name: p.name, ...n !== void 0 ? { length: n } : {} };
    }) } : {}
  };
}
function sampleOf(x) {
  if (x.type !== "XHR" && x.type !== "Fetch") return null;
  const o = observedRequest({ method: x.method, type: x.type, url: x.url, headers: x.headers, body: null });
  if (!o || !x.response.trim() || !(isJsonType(x.responseType) || parses(x.response))) return null;
  const sent = secretHeaders(x.sent?.length ? x.sent : x.headers).filter((h) => h.name.toLowerCase() !== "cookie");
  const r = cutUtf8(x.response, SAMPLE_RESPONSE_MAX), type = mediaType(x.responseType), q = cutUtf8(new URL(x.url).search.slice(1), SAMPLE_BODY_MAX);
  return {
    id: x.id,
    order: x.order,
    host: o.host,
    method: o.method,
    path: o.path,
    paramNames: o.paramNames,
    ...q.text ? { query: q.text } : {},
    ...q.cut ? { queryTruncated: true } : {},
    ...o.contentType ? { contentType: o.contentType } : {},
    ...bodyOf(x),
    status: x.status,
    ...type ? { responseContentType: type } : {},
    response: r.text,
    ...r.cut ? { responseTruncated: true } : {},
    ...sent.length ? { headers: sent } : {}
  };
}
function without(query, names) {
  const named = (p) => {
    const n = p.split("=")[0];
    try {
      return names.includes(decodeURIComponent(n));
    } catch {
      return names.includes(n);
    }
  };
  return names.length ? query.split("&").filter((p) => !named(p)).join("&") : query;
}
function plain(s, added, opened) {
  const query = without(String(s.query ?? ""), added), names = new Set(added.map((x) => x.toLowerCase()));
  const headers = secretHeaders(s.headers).filter((h) => !names.has(h.name.toLowerCase()));
  return {
    method: String(s.method),
    path: String(s.path),
    paramNames: (s.paramNames ?? []).map(String),
    ...query ? { query } : {},
    ...s.queryTruncated ? { queryTruncated: true } : {},
    ...s.contentType ? { contentType: String(s.contentType) } : {},
    ...s.body !== void 0 ? { body: String(s.body) } : {},
    ...s.bodyTruncated ? { bodyTruncated: true } : {},
    ...s.binaryFields?.length ? { binaryFields: s.binaryFields } : {},
    status: Number(s.status),
    ...s.responseContentType ? { responseContentType: String(s.responseContentType) } : {},
    response: String(s.response),
    ...s.responseTruncated ? { responseTruncated: true } : {},
    ...headers.length ? { headers } : {},
    ...opened ? { opened: true } : {}
  };
}
const sizeOf = (s) => enc.encode((s.query ?? "") + (s.body ?? "")).length + enc.encode(s.response).length + (s.headers ?? []).reduce((n, h) => n + h.name.length + h.value.length, 0);
const notWhole = (s) => !!(s.queryTruncated || s.bodyTruncated || s.responseTruncated);
function fieldsOf(s, added) {
  const out = /* @__PURE__ */ new Map();
  const put = (k, v) => {
    out.set(k, out.has(k) ? out.get(k) + "\n" + v : v);
  };
  const form = (text, tag) => {
    for (const p of text.split("&")) if (p) {
      const i = p.indexOf("=");
      put(tag + (i < 0 ? p : p.slice(0, i)), i < 0 ? "" : p.slice(i + 1));
    }
  };
  form(without(String(s.query ?? ""), added), "?");
  const body = s.body ?? "";
  if (!body) return out;
  let json;
  try {
    json = JSON.parse(body);
  } catch {
  }
  if (json && typeof json === "object" && !Array.isArray(json)) for (const [k, v] of Object.entries(json)) put(k, JSON.stringify(v));
  else if (json === void 0 && s.contentType === "application/x-www-form-urlencoded") form(body, "");
  else put("(正文)", body);
  return out;
}
function partnerOf(s, list, added) {
  const mine = fieldsOf(s, added);
  let best = null;
  for (const x of list) {
    if (x === s || x.id === s.id || x.host !== s.host || x.method !== s.method || x.path !== s.path) continue;
    const f = fieldsOf(x, added), names = /* @__PURE__ */ new Set([...mine.keys(), ...f.keys()]);
    let diff = 0, renamed = 0;
    for (const n of names) {
      if (!mine.has(n) || !f.has(n)) renamed++;
      else if (mine.get(n) !== f.get(n)) diff++;
    }
    const rank = [diff || renamed ? 0 : 1, renamed, diff, Math.abs(x.order - s.order), x.order];
    const i = best ? rank.findIndex((n, k) => n !== best.rank[k]) : 0;
    if (!best || i >= 0 && rank[i] < best.rank[i]) best = { x, rank };
  }
  return best?.x ?? null;
}
function pickSamples(list, clicked, opened, added = []) {
  const sorted = [...list].sort((a, b) => a.order - b.order), all = [];
  const want = opened ?? (clicked ? sorted.find((s) => s.path === clicked.path && s.host === clicked.host) : void 0);
  for (const s of sorted) {
    if (s.path !== want?.path) {
      if (!all.some((x) => x.path === s.path)) all.push(s);
    } else if (s.host === want.host && !all.includes(want)) all.push(want);
  }
  if (want && !all.includes(want)) all.push(want);
  const kept = [];
  let room = SAMPLE_MAX - (want ? 1 : 0), left = SAMPLES_MAX_BYTES - (want ? sizeOf(want) : 0);
  let stopped = null;
  for (const s of all) {
    const size2 = s === want || stopped ? 0 : sizeOf(s);
    if (s !== want) {
      if (stopped) continue;
      if (!room || size2 > left) {
        stopped = { front: kept.length, by: room ? "bytes" : "count" };
        continue;
      }
      room--;
      left -= size2;
    }
    kept.push(s);
  }
  const more = /* @__PURE__ */ new Map();
  let dropped = 0;
  for (const s of want && kept.includes(want) ? [want, ...kept.filter((x) => x !== want)] : kept) {
    const x = partnerOf(s, sorted, added);
    if (!x) continue;
    const size2 = sizeOf(x);
    if (size2 > left) {
      dropped++;
      continue;
    }
    left -= size2;
    more.set(s, x);
  }
  const samples = [...kept, ...kept.flatMap((s) => more.get(s) ?? [])].map((s) => plain(s, added, !!opened && s.id === opened.id));
  return { samples, first: kept.length, total: all.length, stopped, dropped, clicked: want?.id ?? null };
}
function parseSetCookie(v) {
  const semi = v.indexOf(";");
  const pair = semi < 0 ? v : v.slice(0, semi);
  const rest = semi < 0 ? "" : v.slice(semi);
  const eq = pair.indexOf("=");
  const c = eq < 0 ? { name: "", value: pair.trim(), rest } : { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), rest };
  return c.name || c.value ? c : null;
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function cookieDate(s) {
  const tokens = s.split(/[\x09\x20-\x2F\x3B-\x40\x5B-\x60\x7B-\x7E]+/).filter(Boolean);
  let time = null;
  let day = null, month = null, year = null;
  for (const tok of tokens) {
    let m;
    if (!time && (m = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\D[\s\S]*)?$/.exec(tok))) {
      time = [+m[1], +m[2], +m[3]];
      continue;
    }
    if (day === null && (m = /^(\d{1,2})(?:\D[\s\S]*)?$/.exec(tok))) {
      day = +m[1];
      continue;
    }
    const mon = MONTHS.indexOf(tok.slice(0, 3).toLowerCase());
    if (month === null && mon >= 0) {
      month = mon;
      continue;
    }
    if (year === null && (m = /^(\d{2,4})(?:\D[\s\S]*)?$/.exec(tok))) {
      year = +m[1];
      continue;
    }
  }
  if (year !== null && year >= 70 && year <= 99) year += 1900;
  else if (year !== null && year <= 69) year += 2e3;
  if (!time || day === null || month === null || year === null) return null;
  if (day < 1 || day > 31 || year < 1601 || time[0] > 23 || time[1] > 59 || time[2] > 59) return null;
  const t = Date.UTC(year, month, day, time[0], time[1], time[2]);
  return new Date(t).getUTCDate() === day ? t : null;
}
function defaultPath(url) {
  let p;
  try {
    p = new URL(url).pathname;
  } catch {
    return "/";
  }
  if (!p.startsWith("/")) return "/";
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}
function setCookieAttrs(rest) {
  const out = { maxAge: null, expires: null, path: null, domain: null };
  for (const part of rest.split(";")) {
    const eq = part.indexOf("=");
    const k = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    const v = eq < 0 ? "" : part.slice(eq + 1).trim();
    if (k === "max-age" && /^-?\d+$/.test(v)) out.maxAge = Number(v);
    else if (k === "expires") {
      const t = cookieDate(v);
      if (t !== null) out.expires = t;
    } else if (k === "path") out.path = v.startsWith("/") ? v : null;
    else if (k === "domain" && v) out.domain = v.toLowerCase().replace(/^\./, "");
  }
  return out;
}
function isDeletion(c, now) {
  const a = setCookieAttrs(c.rest);
  if (a.maxAge !== null) return a.maxAge <= 0;
  return a.expires !== null && a.expires <= now;
}
function isBinaryString(s) {
  if (s.length < 4) return false;
  let ctl = 0, nul = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) return false;
    if (c === 0) nul++;
    if (c < 32 && c !== 9 && c !== 10 && c !== 13 || c >= 127 && c < 160) ctl++;
  }
  return nul > 0 || ctl * 20 >= s.length;
}
function latin1Bytes(s) {
  const o = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i) & 255;
  return o;
}
function bytesString(b) {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, Array.from(b.subarray(i, i + 8192)));
  return s;
}
function base64ToBytes(b64) {
  let bin;
  try {
    bin = atob(b64.replace(/\s+/g, ""));
  } catch {
    return null;
  }
  return latin1Bytes(bin);
}
const hex2 = (b) => (b < 16 ? "0" : "") + b.toString(16);
function hexOfBytes(b) {
  let s = "";
  for (let i = 0; i < b.length; i++) s += hex2(b[i]);
  return s;
}
function hexDump(b, max = 4096) {
  const rows = [];
  const n = Math.min(b.length, max);
  for (let i = 0; i < n; i += 16) rows.push(Array.from(b.subarray(i, Math.min(i + 16, n)), hex2).join(" "));
  if (b.length > n) rows.push("…（其余 " + (b.length - n) + " 个字节没有显示）");
  return rows.join("\n");
}
function knownBinaryFormat(b, mime = "") {
  const at = (sig, off = 0) => b.length >= off + sig.length && sig.every((x, i) => b[off + i] === x);
  const ascii = (s, off = 0) => at(Array.from(s, (c) => c.charCodeAt(0)), off);
  const m = mime.toLowerCase();
  if (at([137, 80, 78, 71, 13, 10, 26, 10])) return "PNG 图片";
  if (at([255, 216, 255])) return "JPEG 图片";
  if (ascii("GIF87a") || ascii("GIF89a")) return "GIF 图片";
  if (ascii("RIFF") && ascii("WEBP", 8)) return "WebP 图片";
  if (ascii("RIFF") && ascii("WAVE", 8)) return "WAV 音频";
  if (ascii("ftyp", 4)) return "MP4 一类的媒体文件（" + String.fromCharCode(...b.subarray(8, 12)).replace(/[^\x20-\x7e]/g, "?") + "）";
  if (ascii("%PDF-")) return "PDF 文件";
  if (at([80, 75, 3, 4]) || at([80, 75, 5, 6])) return "ZIP 压缩包（xlsx、docx 这类文件也是）";
  if (at([31, 139, 8])) return "gzip 压缩数据";
  if (at([55, 122, 188, 175, 39, 28])) return "7z 压缩包";
  if (ascii("Rar!\x07")) return "RAR 压缩包";
  if (ascii("wOFF")) return "WOFF 字体";
  if (ascii("wOF2")) return "WOFF2 字体";
  if (ascii("OTTO")) return "OpenType 字体";
  if (ascii("ID3")) return "MP3 音频";
  if (ascii("OggS")) return "Ogg 音视频";
  if (ascii("fLaC")) return "FLAC 音频";
  if (at([26, 69, 223, 163])) return "WebM / MKV 视频";
  if (at([0, 97, 115, 109])) return "WebAssembly 模块";
  if (ascii("SQLite format 3\0")) return "SQLite 数据库";
  if (at([0, 0, 1, 0]) && /icon/.test(m)) return "ICO 图标";
  if (at([0, 1, 0, 0, 0]) && /font/.test(m)) return "TrueType 字体";
  const ct = m.split(";")[0].trim();
  if (/^(image|audio|video|font)\//.test(ct)) return ct + " 文件（按 Content-Type 认的）";
  if (/^application\/(pdf|zip|x-zip-compressed|x-7z-compressed|x-rar-compressed|gzip|x-gzip|wasm|msword|vnd\.ms-|vnd\.openxmlformats|x-font|font-)/.test(ct)) return ct + " 文件（按 Content-Type 认的）";
  if (/protobuf|grpc|x-protobuf|msgpack|cbor|thrift|avro/.test(ct)) return ct + " 数据（按 Content-Type 认的序列化格式）";
  return null;
}
function utf8TextOf(b) {
  let s;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return null;
  }
  let ctl = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) ctl++;
  }
  return ctl * 50 <= s.length ? s : null;
}
function legacyTextOf(b, mime) {
  if (!/javascript|json|html|css|xml|^text\//i.test(mime)) return null;
  const fine = (s2, bad) => (s2.match(bad) ?? []).length * 50 <= s2.length;
  try {
    const s2 = new TextDecoder("gb18030", { fatal: true }).decode(b);
    if (fine(s2, /[\x00-\x08\x0b\x0c\x0e-\x1f\ue000-\uf8ff]/g)) return s2;
  } catch {
  }
  const s = new TextDecoder("utf-8").decode(b);
  return fine(s, /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/g) ? s : null;
}
function readableHead(b) {
  let n = 0;
  while (n < b.length && n < 40 && b[n] >= 32 && b[n] < 127) n++;
  return n;
}
function binaryFacts(b) {
  const n = readableHead(b);
  const head = n >= 4 ? "，开头 " + n + " 个字节是可读的 " + JSON.stringify(String.fromCharCode(...b.subarray(0, n))) + "（格式的标记），后面的看不出规律" : "";
  const blocks = n >= 4 ? "" : b.length % 16 === 0 ? "（16 的整数倍）" : b.length % 8 === 0 ? "（8 的整数倍，不是 16 的整数倍）" : "";
  return "二进制，" + b.length + " 个字节" + blocks + head;
}
function bytesArgCode(form, bytesVar) {
  return "(function(a){var u=new Uint8Array(a.length);for(var i=0;i<a.length;i++)u[i]=a[i];return u.buffer})(" + bytesVar + ")";
}
const KEY_LENS = /* @__PURE__ */ new Set([8, 12, 16, 24, 32]);
function digitPairText(text) {
  if (text.length < 2 || text.length % 2 !== 0 || !/^[0-9]+$/.test(text)) return null;
  let out = "";
  for (let i = 0; i < text.length; i += 2) {
    const c = Number(text.slice(i, i + 2));
    if (c < 32 || c > 126) return null;
    out += String.fromCharCode(c);
  }
  return out;
}
function keyMaterial(sources) {
  const out = [];
  const seen = /* @__PURE__ */ new Map();
  const add = (bytes, how, source) => {
    if (!KEY_LENS.has(bytes.length)) return;
    const k = hexOf(bytes);
    const had = seen.get(k);
    if (had && source.at !== void 0) had.inScript = true;
    if (had) {
      if (source.near && !had.source.near) {
        had.source = source;
        had.how = how;
      }
      return;
    }
    const m = { bytes, how, source, ...source.at !== void 0 ? { inScript: true } : {} };
    seen.set(k, m);
    out.push(m);
  };
  for (const s of sources) {
    if (s.bytes) add(Uint8Array.from(s.bytes), "字节", s);
    if (typeof s.text !== "string" || s.text.length < 8 || s.text.length > 128) continue;
    add(utf8Bytes(s.text), "UTF-8 文本", s);
    const h = hexBytes(s.text);
    if (h) add(h, "十六进制", s);
    const dp = digitPairText(s.text);
    if (dp) add(utf8Bytes(dp), "UTF-8 文本", { ...s, from: s.from + "（每两位数字是一个字符码）", text: dp, derived: true });
    const b = s.text.length >= 11 && /[A-Za-z]/.test(s.text) ? base64Bytes(s.text) : null;
    if (b) {
      add(b, "Base64", s);
      const t = utf8Text$1(b);
      if (t && t.length >= 8 && t.length <= 256 && t.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(t)) {
        const inner = hexBytes(t);
        if (inner) add(inner, "十六进制", { ...s, from: s.from + " 的 Base64 解码结果（十六进制）", text: t, derived: true });
      }
      const dp2 = t ? digitPairText(t) : null;
      if (dp2) add(utf8Bytes(dp2), "UTF-8 文本", { ...s, from: s.from + " 的 Base64 解码结果（每两位数字是一个字符码）", text: dp2, derived: true });
    }
  }
  let derived = 0;
  for (const s of sources) {
    if (!s.near || typeof s.text !== "string" || s.text.length < 1 || s.text.length > 128 || s.derived || ++derived > 240) continue;
    const as = (text, what) => add(utf8Bytes(text), "UTF-8 文本", { ...s, from: what, text, derived: true });
    const raw = utf8Bytes(s.text);
    for (const n of [8, 16, 24, 32]) if (raw.length > n && s.text.length > n) as(s.text.slice(0, n), s.from + " 的前 " + n + " 个字符");
    const m = hexOf(md5(raw));
    as(m, "MD5(" + s.from + ") 的十六进制");
    as(m.toUpperCase(), "MD5(" + s.from + ") 的十六进制（大写）");
    as(m.slice(0, 16), "MD5(" + s.from + ") 十六进制的前 16 个字符");
    as(m.slice(8, 24), "MD5(" + s.from + ") 十六进制的中间 16 个字符");
    as(m.slice(0, 16).toUpperCase(), "MD5(" + s.from + ") 十六进制（大写）的前 16 个字符");
    add(hexBytes(m), "字节", { ...s, from: "MD5(" + s.from + ") 的 16 个字节", derived: true });
    const h = sha256(raw);
    add(h, "字节", { ...s, from: "SHA-256(" + s.from + ") 的 32 个字节", derived: true });
    as(hexOf(h).slice(0, 32), "SHA-256(" + s.from + ") 十六进制的前 32 个字符");
    as(hexOf(h).slice(0, 16), "SHA-256(" + s.from + ") 十六进制的前 16 个字符");
  }
  return out.sort((a, b) => Number(!!b.source.near) - Number(!!a.source.near));
}
function readableText(b) {
  const t = utf8Text$1(b);
  if (t === null || t.length < 2) return null;
  const s = t.trim();
  if (s[0] === "{" || s[0] === "[") {
    try {
      JSON.parse(s);
      return t;
    } catch {
    }
  }
  let ok = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 32 && c !== 127 && c !== 65533 || c === 9 || c === 10 || c === 13) ok++;
  }
  return t.length >= 4 && ok / t.length >= 0.98 ? t : null;
}
function textStart(b, mid = false) {
  let i = 0;
  if (mid) while (i < 3 && i < b.length && (b[i] & 192) === 128) i++;
  while (i < b.length) {
    const c = b[i];
    if (c < 128) {
      if (c < 32 ? c !== 9 && c !== 10 && c !== 13 : c === 127) return false;
      i++;
      continue;
    }
    const n = c >= 240 && c <= 244 ? 3 : c >= 224 ? 2 : c >= 194 ? 1 : -1;
    if (n < 0 || c > 244) return false;
    for (let k = 1; k <= n; k++) {
      if (i + k >= b.length) return true;
      if ((b[i + k] & 192) !== 128) return false;
    }
    i += n + 1;
  }
  return b.length > 0;
}
function headLooksPlain(b, bs, last, mid = false) {
  if (compression(concatBytes(b, new Uint8Array(4)))) return true;
  if (!last) return textStart(b, mid);
  const n = b[b.length - 1];
  if (n >= 1 && n <= bs && n <= b.length) {
    const body = b.subarray(0, b.length - n);
    if (body.length === 0 || textStart(body, mid)) return true;
  }
  let z = b.length;
  while (z > 0 && b[z - 1] === 0) z--;
  return z > 0 && textStart(b.subarray(0, z), mid);
}
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
function isJson$1(text) {
  const s = text.trim();
  if (s[0] !== "{" && s[0] !== "[") return false;
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}
function compression(b) {
  if (b.length >= 10 && b[0] === 31 && b[1] === 139 && b[2] === 8) return "gzip";
  if (b.length >= 6 && b[0] === 120 && (b[0] << 8 | b[1]) % 31 === 0 && [1, 94, 156, 218].includes(b[1])) return "zlib";
  return null;
}
function knownIn(text, known, within = Infinity) {
  if (!text || !known) return null;
  let best = null;
  const room = Math.log2(Math.max(1, Math.min(text.length, within))), offsetOf = (i) => utf8Bytes(text.slice(0, i)).length;
  const add = (bits, what) => {
    if (bits > 0 && (!best || bits > best.bits)) best = { bits, what };
  };
  for (const v of known.values) {
    const i = text.indexOf(v.value), n = i < 0 ? 0 : Math.min(utf8Bytes(v.value).length, within - offsetOf(i));
    if (n >= 3) add(n * (8 - TEXT_BITS) - room - Math.log2(known.values.length), "「" + v.name + "」的值");
  }
  if (known.at) for (let i = 0; i + 10 <= text.length && i < 4096; i++) {
    if (!/\d/.test(text[i])) continue;
    const ms = /^\d{13}/.test(text.slice(i, i + 13)) && Math.abs(Number(text.slice(i, i + 13)) - known.at) < 12e4 ? 13 : /^\d{10}/.test(text.slice(i, i + 10)) && Math.abs(Number(text.slice(i, i + 10)) * 1e3 - known.at) < 12e4 ? 10 : 0;
    const n = ms ? Math.min(ms, within - offsetOf(i)) : 0;
    if (n >= 3) add(n * (8 - TEXT_BITS) - Math.log2(1 + (ms === 13 ? 24e4 : 240) / 10 ** (ms - n)) - room, "发请求时的时间戳");
  }
  return best;
}
const ALGOS = ["AES", "SM4", "3DES", "DES"];
const PADDINGS = ["PKCS7", "ANSI X.923", "ISO 10126", "Zero", "None"];
function inflated(u) {
  const kind = compression(u);
  if (!kind) return null;
  const r = kind === "gzip" ? gunzip(u) : zlibInflate(u);
  return r && r.end === u.length ? { kind, out: r.out } : null;
}
function finish(out, bs, paddings = PADDINGS) {
  for (const padding of paddings) {
    if (padding === "Zero" && out[out.length - 1] !== 0) continue;
    const u = unpad(out, bs, padding);
    if (!u || u.length === 0) continue;
    if (compression(u)) {
      const z = inflated(u);
      if (z) return { plain: u, text: utf8Text$1(z.out), padding, compressed: z.kind, inflated: z.out };
      continue;
    }
    const text = readableText(u);
    if (text !== null) return { plain: u, text, padding };
  }
  return null;
}
const TEXT_BITS = 1.3;
function evidenceBits(f, total, bs) {
  const pad = f.padding === "None" ? 0 : f.padding === "ISO 10126" ? Math.log2(256 / bs) : 8 * (total - f.plain.length);
  if (f.compressed) return pad + 48;
  if (f.text === null) return pad;
  return pad + f.plain.length * TEXT_BITS + (f.text.trim().length >= 4 && isJson$1(f.text) ? 16 : 0);
}
const plainOf = (f) => ({ plain: f.plain, text: f.text, ...f.compressed ? { compressed: f.compressed, inflated: f.inflated } : {} });
function searchCipher(value, sources, opts = {}) {
  const t0 = Date.now();
  const maxMs = opts.maxMs ?? 4e3;
  const box = opts.sbox, algos = box ? ["AES"] : ALGOS;
  const mats = keyMaterial(sources);
  const passes = [];
  {
    const seen = /* @__PURE__ */ new Set();
    for (const s of [...sources].sort((a, b) => Number(!!b.near) - Number(!!a.near))) if (typeof s.text === "string" && s.text.length >= 1 && s.text.length <= 256 && !seen.has(s.text)) {
      seen.add(s.text);
      passes.push(s);
    }
  }
  const inputs = [];
  if (isBinaryString(value)) {
    if (value.length >= 8) inputs.push({ bytes: latin1Bytes(value), input: "二进制" });
  } else {
    const v = value.trim();
    const hx = hexBytes(v);
    if (hx && hx.length >= 8) inputs.push({ bytes: hx, input: "十六进制" });
    const b64 = base64Bytes(v);
    if (b64 && b64.length >= 8 && !(hx && /^[0-9a-f]+$|^[0-9A-F]+$/.test(v))) inputs.push({ bytes: b64, input: "Base64" });
  }
  const stats = { inputs: inputs.map((i) => i.input), keys: mats.length, passphrases: passes.length, tried: 0, ms: 0, timedOut: false };
  const howOf = (b, t) => t === void 0 ? "字节" : sameBytes(b, utf8Bytes(t)) ? "UTF-8 文本" : sameBytes(b, hexBytes(t) ?? new Uint8Array(0)) ? "十六进制" : sameBytes(b, base64Bytes(t) ?? new Uint8Array(0)) ? "Base64" : "字节";
  const declaredIvs = [];
  for (const s of sources) {
    if (!s.declared || !s.bytes) continue;
    const b = Uint8Array.from(s.bytes);
    declaredIvs.push({ bytes: b, how: howOf(b, typeof s.text === "string" ? s.text : void 0), source: s, call: s.declared });
  }
  const keyIs = (k, kb) => !!k && k.length === kb.length && k.every((x, i) => x === kb[i]);
  const declaredFor = (algo, bs, kb) => {
    const cbc = (d) => (!d.alg || d.alg === algo) && (!d.mode || d.mode === "CBC");
    const usable = declaredIvs.filter((x) => x.bytes.length === bs && cbc(x.call));
    const own = usable.filter((x) => keyIs(x.call.key, kb));
    if (!own.length) return null;
    if (declaredIvs.some((x) => x.call.open.some((o) => cbc(o) && (!o.key || keyIs(o.key, kb))))) return null;
    const all = [];
    const mine = [...own, ...usable.filter((y) => !y.call.key)];
    for (const x of mine) if (!all.some((y) => sameBytes(y.bytes, x.bytes))) all.push(x);
    const maybe = mine.find((x) => x.source.maybe);
    return { own, all, ...maybe ? { maybe } : {} };
  };
  const done = (found) => {
    stats.ms = Date.now() - t0;
    let hit = found && box ? { ...found, sbox: box } : found;
    const iv = hit?.iv;
    if (hit && iv && !hit.ivDeclared && !hit.ivLikely) {
      const h = hit;
      const same = declaredIvs.filter((x) => sameBytes(x.bytes, iv.bytes));
      const mine = same.find((x) => (!x.call.alg || x.call.alg === h.algo) && (!x.call.mode || x.call.mode === h.mode) && (!x.call.key || keyIs(x.call.key, h.key.bytes)));
      if (mine) hit = { ...h, iv: mine };
      else if (same.length) hit = { ...h, iv: { ...iv, source: { ...iv.source, from: iv.source.from + "（与 " + same[0].call.call + " 写明的 iv 相同）" } } };
    }
    return { hit, stats };
  };
  const brokenJson = (text) => {
    const s = text.trim();
    return (/^[[{]/.test(s) || /[\]}]$/.test(s)) && !isJson$1(s);
  };
  const cache = /* @__PURE__ */ new Map();
  const cipherOf = (algo, m) => {
    if (!KEY_SIZES[algo].includes(m.bytes.length)) return null;
    const k = algo + hexOf(m.bytes);
    let c = cache.get(k);
    if (!c) {
      c = blockCipher(algo, m.bytes, box);
      cache.set(k, c);
    }
    return c;
  };
  const late = () => {
    if (Date.now() - t0 > maxMs) {
      stats.timedOut = true;
      return true;
    }
    return false;
  };
  let partial = null;
  const enough = (bits) => bits >= 27 + (box ? 3 : 0) + Math.log2(Math.max(1, stats.tried));
  const seenIn = (f) => knownIn(f.text, opts.known);
  const noted = (f) => {
    const k = seenIn(f);
    return k && k.bits >= 20 ? { known: k.what } : {};
  };
  const nearIvs = mats.filter((x) => x.source.near && !x.source.derived).slice(0, 64);
  const plainCands = [];
  for (const s of sources) {
    if (plainCands.length >= 4096) break;
    const b = typeof s.text === "string" ? s.text.length <= 1 << 20 ? utf8Bytes(s.text) : null : s.bytes && s.bytes.length <= 1 << 20 ? Uint8Array.from(s.bytes) : null;
    if (b && b.length > 8 && !s.derived) plainCands.push({ bytes: b, from: s.from });
  }
  let n2 = 0;
  for (const { bytes: B, input } of inputs) {
    const base = { input, inputBytes: B.length };
    if (!box && B.length >= 24 && utf8Text$1(B.subarray(0, 8)) === "Salted__") {
      const salt = B.subarray(8, 16), data = B.subarray(16);
      for (const p of passes) {
        for (const [algo, kl, il] of [["AES", 32, 16], ["3DES", 24, 8], ["DES", 8, 8]]) {
          if (data.length % il !== 0 || data.length === 0) continue;
          const d = evpBytesToKey(utf8Bytes(p.text), salt, kl, il);
          const c = blockCipher(algo, d.key);
          for (const mode of ["CBC", "ECB"]) {
            stats.tried++;
            const out = decryptMode(c, mode, data, mode === "CBC" ? d.iv : null);
            const f = finish(out, il, ["PKCS7"]);
            if (f && enough(evidenceBits(f, out.length, il) + (seenIn(f)?.bits ?? 0))) return done({ ...base, algo, keyBits: kl * 8, mode, padding: f.padding, key: { bytes: utf8Bytes(p.text), how: "UTF-8 文本", source: p }, derived: { key: d.key, iv: d.iv, salt }, iv: null, ...plainOf(f), ...noted(f) });
          }
        }
        if (late()) break;
      }
    }
    for (const m of mats) {
      if ((++n2 & 63) === 0 && late()) break;
      for (const algo of algos) {
        const c = cipherOf(algo, m);
        if (!c) continue;
        const bs = c.blockSize;
        if (B.length % bs !== 0 || B.length < bs) continue;
        stats.tried++;
        const d1 = new Uint8Array(bs);
        c.decryptBlock(B, 0, d1, 0);
        const hitBase = { ...base, algo, keyBits: m.bytes.length * 8, key: m };
        if (headLooksPlain(d1, bs, B.length === bs)) {
          const f2 = finish(decryptMode(c, "ECB", B, null), bs);
          if (f2 && enough(evidenceBits(f2, B.length, bs) + (seenIn(f2)?.bits ?? 0))) return done({ ...hitBase, mode: "ECB", padding: f2.padding, iv: null, ...plainOf(f2), ...noted(f2) });
        }
        const ivsOf = () => [
          ...mats.filter((x) => x.bytes.length === bs).map((x) => ({ iv: x.bytes, m: x })),
          { iv: new Uint8Array(bs), m: null, rule: "zero" },
          ...m.bytes.length >= bs ? [{ iv: m.bytes.subarray(0, bs), m: null, rule: "key" }] : []
        ];
        const xor = (iv) => {
          const o = new Uint8Array(bs);
          for (let i = 0; i < bs; i++) o[i] = d1[i] ^ iv[i];
          return o;
        };
        if (B.length === bs) {
          const one = ivsOf(), byPad = [];
          for (const x of one) {
            const f2 = finish(xor(x.iv), bs);
            const k = f2 && seenIn(f2);
            if (f2 && (k || f2.padding === "PKCS7" && (f2.compressed || f2.text !== null && isJson$1(f2.text))) && enough(evidenceBits(f2, bs, bs) + (k?.bits ?? 0) - Math.log2(one.length))) {
              const rule = x.rule ?? (x.m && sameBytes(x.m.bytes, m.bytes.subarray(0, bs)) ? "key" : void 0);
              return done({ ...hitBase, mode: "CBC", padding: f2.padding, iv: rule ? null : x.m, ...rule ? { ivRule: rule } : {}, ...plainOf(f2), ...noted(f2) });
            }
            if (f2 && f2.padding === "PKCS7" && f2.text !== null && enough(evidenceBits(f2, bs, bs) - Math.log2(one.length)) && !byPad.some((y) => sameBytes(y.f.plain, f2.plain))) byPad.push({ x, f: f2 });
          }
          if (byPad.length === 1) {
            const { x, f: f2 } = byPad[0], rule = x.rule ?? (x.m && sameBytes(x.m.bytes, m.bytes.subarray(0, bs)) ? "key" : void 0);
            return done({ ...hitBase, mode: "CBC", padding: f2.padding, iv: rule ? null : x.m, ...rule ? { ivRule: rule } : { ivLikely: true, ivWhy: "密文只有一个分组，候选里只有用它解出来填充合法、也读得通" }, ...plainOf(f2) });
          }
          continue;
        }
        const p2 = new Uint8Array(bs);
        c.decryptBlock(B, bs, p2, 0);
        for (let i = 0; i < bs; i++) p2[i] ^= B[i];
        if (!headLooksPlain(p2, bs, B.length === 2 * bs, true)) {
          const zIvs = [
            ...nearIvs.filter((y) => y.bytes.length === bs).map((y) => ({ iv: y.bytes, m: y })),
            { iv: new Uint8Array(bs), m: null, rule: "zero" },
            ...m.bytes.length >= bs ? [{ iv: m.bytes.subarray(0, bs), m: null, rule: "key" }] : []
          ];
          for (const x of zIvs) {
            const p1 = xor(x.iv);
            if (!compression(concatBytes(p1, new Uint8Array(4)))) continue;
            const f2 = finish(concatBytes(p1, decryptMode(c, "CBC", B, new Uint8Array(bs)).subarray(bs)), bs);
            if (!f2?.compressed || !enough(evidenceBits(f2, B.length, bs) - Math.log2(zIvs.length))) continue;
            const rule = x.rule ?? (x.m && sameBytes(x.m.bytes, m.bytes.subarray(0, bs)) ? "key" : void 0);
            return done({ ...hitBase, mode: "CBC", padding: f2.padding, iv: rule ? null : x.m, ...rule ? { ivRule: rule } : {}, ...plainOf(f2) });
          }
          continue;
        }
        const rest = decryptMode(c, "CBC", B, new Uint8Array(bs)).subarray(bs);
        const ivs = ivsOf();
        const fits = [];
        for (const x of ivs) {
          const p1 = xor(x.iv);
          if (!headLooksPlain(p1, bs, false)) continue;
          const f2 = finish(concatBytes(p1, rest), bs);
          if (!f2) continue;
          const json = f2.text !== null && isJson$1(f2.text);
          fits.push({ x, f: f2, json });
          if (json || f2.compressed) break;
        }
        const exact = (() => {
          const fr = finish(rest, bs);
          if (!fr || fr.compressed) return null;
          const padBits = evidenceBits({ ...fr, text: null }, rest.length, bs);
          if (!enough(padBits + 8 * fr.plain.length - Math.log2(Math.max(1, plainCands.length)))) return null;
          for (const s of plainCands) {
            if (s.bytes.length !== bs + fr.plain.length || !sameBytes(s.bytes.subarray(bs), fr.plain)) continue;
            const f2 = finish(concatBytes(s.bytes.subarray(0, bs), rest), bs);
            if (!f2 || f2.plain.length !== s.bytes.length) continue;
            const ivb = xor(s.bytes.subarray(0, bs));
            const known = ivs.find((y) => sameBytes(y.iv, ivb));
            if (known) return { x: known, f: f2 };
            const t = readableText(ivb);
            return { x: { iv: ivb, m: { bytes: ivb, how: t !== null ? "UTF-8 文本" : "字节", source: { from: "由明文和密文算出（明文是" + s.from + "，从第二个分组起与解出来的一字不差；IV = 第一个分组解密的结果 ⊕ 明文的第一个分组）", ...t !== null ? { text: t } : {}, near: true } } }, f: f2 };
          }
          return null;
        })();
        const told = fits.find((y) => (knownIn(y.f.text, opts.known, bs)?.bits ?? 0) >= 20 + Math.log2(ivs.length)) ?? null;
        const fit = fits.find((y) => y.json || y.f.compressed) ?? told ?? (fits.length === 1 ? fits[0] : null);
        const sure = exact ?? (fit && enough(evidenceBits(fit.f, B.length, bs) + (seenIn(fit.f)?.bits ?? 0) - Math.min(bs * TEXT_BITS, Math.log2(ivs.length))) ? fit : null);
        const strict = !!sure && (sure === exact || !!fit?.json || !!sure.f.compressed || sure === told);
        const hitOf = (s, sureIv) => {
          const rule = s.x.rule ?? (s.x.m && sameBytes(s.x.m.bytes, m.bytes.subarray(0, bs)) ? "key" : void 0);
          return { ...hitBase, mode: "CBC", padding: s.f.padding, iv: rule ? null : s.x.m, ...rule ? { ivRule: rule } : {}, ...sureIv ? {} : { ivLikely: true }, ...plainOf(s.f), ...noted(s.f) };
        };
        if (sure && strict) return done(hitOf(sure, true));
        const dec = declaredFor(algo, bs, m.bytes);
        if (dec) {
          const ok = [];
          for (const x of dec.all) {
            const p1 = xor(x.bytes);
            if (!headLooksPlain(p1, bs, false)) continue;
            const f2 = finish(concatBytes(p1, rest), bs);
            if (f2 && (f2.compressed || f2.text !== null && !brokenJson(f2.text))) ok.push({ x, f: f2 });
          }
          if (ok.length === 1 && dec.own.includes(ok[0].x) && enough(evidenceBits(ok[0].f, B.length, bs) + (seenIn(ok[0].f)?.bits ?? 0) - Math.log2(dec.all.length))) {
            const x = ok[0].x;
            const why = x.source.maybe ?? (dec.maybe ? "用这把密钥的另一处调用 " + dec.maybe.call.call + " 写明的 iv " + dec.maybe.source.maybe : void 0);
            return done({ ...hitBase, mode: "CBC", padding: ok[0].f.padding, iv: x, ...why ? { ivLikely: true, ivWhy: why } : { ivDeclared: true }, ...plainOf(ok[0].f) });
          }
        }
        if (sure) return done(hitOf(sure, false));
        const f = finish(rest, bs);
        if (f && (f.text !== null || f.compressed) && enough(evidenceBits(f, rest.length, bs) + (seenIn(f)?.bits ?? 0))) {
          const whole = !!f.compressed || isJson$1(f.text);
          const h = { ...hitBase, mode: "CBC", padding: f.padding, iv: null, ...plainOf(f), ...whole ? { ivRule: "prefix" } : { ivUnknown: true } };
          if (whole) return done(h);
          partial ??= h;
        }
      }
    }
    if (partial) continue;
    for (const m of box ? [] : mats) {
      const c = cipherOf("AES", m);
      if (!c || B.length < 16 + 12 + 1) continue;
      const tries = [
        { iv: B.subarray(0, 12), data: B.subarray(12), m: null, rule: "prefix" },
        ...m.source.near ? nearIvs.filter((x) => x.bytes.length === 12 || x.bytes.length === 16).map((x) => ({ iv: x.bytes, data: B, m: x })) : [],
        ...m.source.near ? [{ iv: B.subarray(0, 16), data: B.subarray(16), m: null, rule: "prefix" }] : []
      ];
      for (const x of tries) {
        stats.tried++;
        if (x.iv.length === 12) {
          const ctr = new Uint8Array(16);
          ctr.set(x.iv);
          ctr[15] = 2;
          const head = decryptMode(c, "CTR", x.data.subarray(0, Math.min(32, x.data.length - 16)), ctr);
          if (!headLooksPlain(head, 16, false)) continue;
        }
        const out = aesGcmDecrypt(m.bytes, x.iv, x.data);
        if (!out) continue;
        const z = inflated(out);
        return done({ ...base, algo: "AES", keyBits: m.bytes.length * 8, mode: "GCM", padding: null, key: m, iv: x.m, ...x.rule ? { ivRule: x.rule } : {}, plain: out, text: utf8Text$1(z ? z.out : out), ...z ? { compressed: z.kind, inflated: z.out } : {} });
      }
      if (late()) break;
    }
    const nearMats = mats.filter((x) => x.source.near);
    outer: for (const m of nearMats) {
      for (const algo of algos) {
        const c = cipherOf(algo, m);
        if (!c) continue;
        const bs = c.blockSize;
        const ivs = [
          ...nearIvs.filter((x) => x.bytes.length === bs).map((x) => ({ iv: x.bytes, data: B, m: x })),
          { iv: new Uint8Array(bs), data: B, m: null, rule: "zero" },
          ...m.bytes.length >= bs ? [{ iv: m.bytes.subarray(0, bs), data: B, m: null, rule: "key" }] : [],
          ...B.length > bs ? [{ iv: B.subarray(0, bs), data: B.subarray(bs), m: null, rule: "prefix" }] : []
        ];
        for (const x of ivs) for (const mode of ["CTR", "CFB", "OFB"]) {
          stats.tried++;
          const head = decryptMode(c, mode, x.data, x.iv, Math.min(x.data.length, 2 * bs));
          if (!headLooksPlain(head, bs, x.data.length <= 2 * bs)) continue;
          const out = decryptMode(c, mode, x.data, x.iv);
          const f = finish(out, bs, x.data.length % bs === 0 ? ["PKCS7", "None"] : ["None"]);
          if (f && enough(evidenceBits(f, out.length, bs) + (seenIn(f)?.bits ?? 0))) return done({ ...base, algo, keyBits: m.bytes.length * 8, mode, padding: f.padding, key: m, iv: x.m, ...x.rule ? { ivRule: x.rule } : {}, ...plainOf(f), ...noted(f) });
        }
        if (late()) break outer;
      }
    }
    for (const p of box ? [] : passes) {
      const key = utf8Bytes(p.text);
      if (key.length < 4 || key.length > 256) continue;
      stats.tried++;
      if (!textStart(rc4(key, B.subarray(0, Math.min(B.length, 48))))) continue;
      const text = readableText(rc4(key, B));
      const k = knownIn(text, opts.known);
      if (text !== null && (B.length >= 16 || k) && enough(B.length * TEXT_BITS + (k?.bits ?? 0) + (text.trim().length >= 4 && isJson$1(text) ? 16 : 0))) return done({ ...base, algo: "RC4", keyBits: key.length * 8, mode: null, padding: null, key: { bytes: key, how: "UTF-8 文本", source: p }, iv: null, plain: utf8Bytes(text), text });
      if (late()) break;
    }
  }
  return done(partial);
}
function encodingFacts(value) {
  const v = value.trim();
  const hx = hexBytes(v);
  const b = hx ?? base64Bytes(v);
  if (!b || b.length === 0) return v.length + " 个字符，不是十六进制也不是 Base64";
  const enc2 = hx ? "十六进制" : /[-_]/.test(v) ? "Base64（URL 写法）" : "Base64";
  const salted = b.length >= 16 && utf8Text$1(b.subarray(0, 8)) === "Salted__";
  return v.length + " 个字符，" + enc2 + "，解码后 " + b.length + " 字节" + (salted ? '，开头是 "Salted__"（CryptoJS 用字符串当密钥时的格式）' : b.length % 16 === 0 ? "（16 的整数倍）" : b.length % 8 === 0 ? "（8 的整数倍，不是 16 的整数倍）" : "（不是 8 的整数倍：不是不带 IV 的分组密文）");
}
function decodeOnly(value) {
  const steps = [];
  let v = value.trim();
  for (let depth = 0; depth < 3; depth++) {
    const hx = hexBytes(v);
    const b = hx ?? base64Bytes(v);
    if (!b || b.length < 12) return null;
    steps.push(hx ? "十六进制解码" : "Base64 解码");
    const z = inflated(b);
    if (z) steps.push(z.kind + " 解压（校验和对得上）");
    const text = readableText(z ? z.out : b);
    if (text === null) return null;
    const t = text.trim();
    if (t.length >= 16 && !/^[[{]/.test(t) && (hexBytes(t) || /^[A-Za-z0-9+/_-]+=*$/.test(t) && base64Bytes(t))) {
      v = t;
      continue;
    }
    return { steps, text };
  }
  return null;
}
function bytesLabel(b) {
  const t = utf8Text$1(b);
  const printable = t !== null && /^[\x20-\x7e]+$/.test(t);
  return printable ? JSON.stringify(t) + "（十六进制 " + hexOf(b) + "）" : "十六进制 " + hexOf(b);
}
function cipherName(h) {
  return (h.sbox ? "改过 S 盒的 " : "") + (h.algo === "AES" ? "AES-" + h.keyBits : h.algo) + (h.mode ? "-" + h.mode : "");
}
function describeHit(h) {
  const bs = h.algo === "AES" || h.algo === "SM4" ? 16 : 8;
  const out = [];
  out.push("密文：" + h.input + (h.input === "二进制" ? "，" : "，解码后 ") + h.inputBytes + " 字节" + (h.derived ? '；开头是 "Salted__" 加 8 字节的盐（CryptoJS 把密钥写成字符串时的格式，与 openssl enc 相同）' : ""));
  if (h.derived) {
    out.push("口令：" + JSON.stringify(h.key.source.text ?? "") + "——" + h.key.source.from);
    out.push("密钥和 IV 是从口令和盐派生的（EVP_BytesToKey，MD5，1 轮）：密钥 " + hexOf(h.derived.key) + (h.mode === "CBC" ? "，IV " + hexOf(h.derived.iv) : "") + "，盐 " + hexOf(h.derived.salt));
  } else {
    out.push("密钥：" + h.key.bytes.length + " 字节，" + bytesLabel(h.key.bytes) + (h.key.how === "十六进制" || h.key.how === "Base64" ? "，代码里写成 " + h.key.how + " " + JSON.stringify(h.key.source.text ?? "") : "") + "——" + h.key.source.from);
  }
  if (h.mode && h.mode !== "ECB" && !h.derived) {
    if (h.iv) out.push("IV：" + h.iv.bytes.length + " 字节，" + bytesLabel(h.iv.bytes) + "——" + h.iv.source.from + (!h.ivLikely ? "" : h.ivWhy ? "。可能是这个：" + h.ivWhy + "（不是它的话，明文只有开头的 " + bs + " 个字节不对）" : "。明文不是 JSON，开头的 " + bs + " 个字节没法严格核对（候选里只有这一个读得通）；其余部分与 IV 无关，是确定的"));
    else if (h.ivRule === "zero") out.push("IV：" + bs + " 个 0 字节");
    else if (h.ivRule === "key") out.push("IV：与密钥" + (h.key.bytes.length === bs ? "相同" : "的前 " + bs + " 个字节相同"));
    else if (h.ivRule === "prefix") out.push("IV：带在密文开头（前 " + (h.mode === "GCM" ? h.inputBytes - h.plain.length - 16 : bs) + " 个字节），后面才是密文" + (h.mode === "GCM" ? "，最后 16 个字节是认证标签" : ""));
    else if (h.ivUnknown) out.push("IV：没找到。CBC 从第二个分组起与 IV 无关，所以下面的明文少开头的 " + bs + " 个字节");
  }
  if (h.sbox) {
    const std = aesSbox();
    out.push("S 盒：脚本里写的 256 个数里有 " + h.sbox.filter((v, i) => v !== std[i]).length + " 个和标准的不同，标准库解不开");
  }
  if (h.padding) out.push("填充：" + (h.padding === "None" ? h.mode === "CTR" || h.mode === "CFB" || h.mode === "OFB" ? "不填充（" + h.mode + " 模式不需要填充：明文多长，密文就多长）" : "不填充（明文长度正好是分组的整数倍）" : h.padding === "Zero" ? "末尾补 0" : h.padding));
  out.push("依据：用上面的密钥在本地按" + (h.sbox ? "" : "标准 ") + cipherName(h) + " 解这段密文，" + (h.mode === "GCM" ? "认证标签对得上" : (h.padding && h.padding !== "None" && h.padding !== "Zero" ? "填充合法、" : "") + (h.compressed ? "解出来是 " + h.compressed + " 压缩数据，解压成功、校验和（" + (h.compressed === "gzip" ? "CRC-32" : "Adler-32") + "）对得上" : "解出来整段是读得通的文本")) + "——密钥、模式、填充有一样不对都得不到这个结果" + (h.known ? "；明文里有" + (h.known.startsWith("「") ? "这个请求的" : "") + h.known : "") + (h.ivDeclared || h.ivWhy ? "；IV 是调用里写明的那个，开头的分组用它解出来也读得通" : ""));
  return out;
}
const PAGE_SECRETS_FN = `function(value){
  var out = [];
  function bytes(a){ var o = []; for (var i = 0; i < a.length; i++) { var x = a[i]; if (typeof x !== 'number' || x < 0 || x > 255 || x % 1) return null; o.push(x); } return o; }
  function take(v, path, depth){
    if (out.length >= 80) return;
    var t = typeof v;
    if (t === 'string') { if (v.length >= 1 && v.length <= 512) out.push({ p: path, s: v }); return; }
    if (t !== 'object' || v === null) return;
    if (typeof v.sigBytes === 'number' && v.words && typeof v.words.length === 'number' && v.sigBytes <= 64 && v.sigBytes >= 0) {
      var w = [];
      for (var i = 0; i < v.sigBytes; i++) w.push((v.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 255);
      out.push({ p: path, b: w, w: 1 });
      return;
    }
    if (typeof v.length === 'number' && typeof v !== 'function' && (v.length === 8 || v.length === 12 || v.length === 16 || v.length === 24 || v.length === 32) && typeof v[0] === 'number') {
      var b = bytes(v);
      if (b) { out.push({ p: path, b: b }); return; }
    }
    if (typeof v.byteLength === 'number' && typeof v.length !== 'number' && typeof v.slice === 'function' && v.byteLength <= 64) {
      try { var u = new Uint8Array(v), bb = bytes(u); if (bb && bb.length) out.push({ p: path, b: bb }); } catch (e) {}
      return;
    }
    if (depth >= 2) return;
    var keys = Object.keys(v);
    for (var k = 0; k < keys.length && k < 40; k++) {
      var d = Object.getOwnPropertyDescriptor(v, keys[k]);
      if (d && 'value' in d) take(d.value, path + (path ? '.' : '') + keys[k], depth + 1);
    }
  }
  take(value, '', 0);
  return out;
}`;
function sourcesFromPage(found, what) {
  if (!Array.isArray(found)) return [];
  const out = [];
  for (const it of found) {
    if (!it || typeof it !== "object") continue;
    const from = what + (typeof it.p === "string" && it.p ? " 的 " + it.p : "") + (it.w ? "（CryptoJS 的 WordArray）" : "");
    if (typeof it.s === "string") out.push({ from, text: it.s, near: true });
    else if (Array.isArray(it.b) && it.b.every((x) => typeof x === "number")) out.push({ from, bytes: it.b, near: true });
  }
  return out;
}
function responseIsJson(body, mimeType) {
  if (typeof body === "string") {
    const t = body.replace(/^\uFEFF/, "").trim();
    if (!/^[[{]/.test(t)) return false;
    try {
      const v = JSON.parse(t);
      return v !== null && typeof v === "object";
    } catch {
      return false;
    }
  }
  return /\bjson\b|\+json/i.test(mimeType ?? "");
}
function copyHeaders(sent, known) {
  const by = /* @__PURE__ */ new Map();
  for (const h of sent ?? []) if (!by.has(h.name.toLowerCase())) by.set(h.name.toLowerCase(), { name: h.name, value: h.value });
  for (const h of known ?? []) {
    const k = h.name.toLowerCase();
    const had = by.get(k);
    by.set(k, had ? { name: h.name, value: had.value } : { name: h.name, value: h.value });
  }
  return [...by.values()].filter((h) => h.name && !h.name.startsWith(":") && h.name.toLowerCase() !== "cookie");
}
function pyStr(s, q = '"') {
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += "\\" + q;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "	") out += "\\t";
    else if (c < 32 || c === 127) out += "\\x" + c.toString(16).padStart(2, "0");
    else if (c >= 55296 && c <= 57343) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + q;
}
function pyBytes(s) {
  let out = "b'";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) & 255;
    if (c === 92) out += "\\\\";
    else if (c === 39) out += "\\'";
    else if (c === 10) out += "\\n";
    else if (c === 13) out += "\\r";
    else if (c === 9) out += "\\t";
    else if (c >= 32 && c < 127) out += String.fromCharCode(c);
    else out += "\\x" + c.toString(16).padStart(2, "0");
  }
  return out + "'";
}
const NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STR = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
function pyJsonStr(s, ascii) {
  let out = '"';
  for (let k = 0; k < s.length; k++) {
    const ch = s[k], c = s.charCodeAt(k);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "	") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c < 32 || ascii && c > 126) out += "\\u" + c.toString(16).padStart(4, "0");
    else if (c >= 55296 && c <= 56319 && k + 1 < s.length && s.charCodeAt(k + 1) >= 56320 && s.charCodeAt(k + 1) <= 57343) {
      out += ch + s[k + 1];
      k++;
    } else if (c >= 55296 && c <= 57343) return null;
    else out += ch;
  }
  return out + '"';
}
function pyFloat(x) {
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const sign = x < 0 ? "-" : "";
  const m = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(Math.abs(x).toExponential());
  if (!m) return String(x);
  const digits = m[1] + (m[2] ?? "");
  const decpt = Number(m[3]) + 1;
  if (decpt <= -4 || decpt > 16) {
    const e = decpt - 1;
    return sign + digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
  }
  if (decpt <= 0) return sign + "0." + "0".repeat(-decpt) + digits;
  if (decpt >= digits.length) return sign + digits + "0".repeat(decpt - digits.length) + ".0";
  return sign + digits.slice(0, decpt) + "." + digits.slice(decpt);
}
function jsonPy(text) {
  let i = 0;
  let compactOk = true, asciiOk = true;
  const ws = () => {
    while (i < text.length && (text[i] === " " || text[i] === "	" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const bad = () => {
    throw new SyntaxError("json");
  };
  const str = () => {
    STR.lastIndex = i;
    const m = STR.exec(text);
    if (!m) return bad();
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const strV = (s) => {
    const c = pyJsonStr(s, false);
    if (c === null) compactOk = false;
    return { lit: pyStr(s), c: c ?? "", a: pyJsonStr(s, true) };
  };
  const value = (ind, depth) => {
    if (depth > 200) bad();
    ws();
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const obj = ch === "{", close = obj ? "}" : "]";
      i++;
      ws();
      if (text[i] === close) {
        i++;
        const e = obj ? "{}" : "[]";
        return { lit: e, c: e, a: e };
      }
      const lits = [], cs = [], as = [];
      const keys = /* @__PURE__ */ new Set();
      for (; ; ) {
        ws();
        let k = null;
        if (obj) {
          if (text[i] !== '"') bad();
          const name = str();
          if (keys.has(name)) compactOk = asciiOk = false;
          keys.add(name);
          k = strV(name);
          ws();
          if (text[i] !== ":") bad();
          i++;
        }
        const v = value(ind + "    ", depth + 1);
        lits.push(ind + "    " + (k ? k.lit + ": " : "") + v.lit);
        cs.push((k ? k.c + ":" : "") + v.c);
        as.push((k ? k.a + ": " : "") + v.a);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === close) {
          i++;
          break;
        }
        bad();
      }
      const open = obj ? "{" : "[";
      return { lit: open + "\n" + lits.join(",\n") + "\n" + ind + close, c: open + cs.join(",") + close, a: open + as.join(", ") + close };
    }
    if (ch === '"') return strV(str());
    if (text.startsWith("true", i)) {
      i += 4;
      return { lit: "True", c: "true", a: "true" };
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return { lit: "False", c: "false", a: "false" };
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return { lit: "None", c: "null", a: "null" };
    }
    NUM.lastIndex = i;
    const m = NUM.exec(text);
    if (!m) return bad();
    i += m[0].length;
    const py = /[.eE]/.test(m[0]) ? pyFloat(Number(m[0])) : BigInt(m[0]).toString();
    return { lit: m[0], c: py, a: py };
  };
  try {
    const out = value("", 0);
    ws();
    if (i !== text.length) return null;
    return { literal: out.lit, compact: compactOk ? out.c : null, ascii: asciiOk ? out.a : null };
  } catch {
    return null;
  }
}
function quotePlus(s) {
  try {
    return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, "+");
  } catch {
    return null;
  }
}
function splitForm(q) {
  if (!q) return null;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const part of q.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) return null;
    let k, v;
    try {
      k = decodeURIComponent(part.slice(0, eq).replace(/\+/g, " "));
      v = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " "));
    } catch {
      return null;
    }
    if (seen.has(k)) return null;
    seen.add(k);
    out.push([k, v]);
  }
  const again = out.map(([k, v]) => {
    const a = quotePlus(k), b = quotePlus(v);
    return a === null || b === null ? null : a + "=" + b;
  });
  return again.every((x) => x !== null) && again.join("&") === q ? out : null;
}
function pyDictExpr(items, more = []) {
  if (!items.length && !more.length) return "{}";
  const lines = items.map(([k, v]) => "    " + pyStr(k) + ": " + v);
  const body = lines.join(",\n") + (lines.length && more.length ? "," : "") + (more.length ? (lines.length ? "\n" : "") + more.map((m) => "    " + m).join("\n") : "");
  return "{\n" + body + "\n}";
}
function pyDict(items, more = []) {
  return pyDictExpr(items.map(([k, v]) => [k, pyStr(v)]), more);
}
function wellFormed(s) {
  return s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "�");
}
const CP1252 = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
const CP1252_BYTE = new Map(Array.from(CP1252, (c, i) => [c.charCodeAt(0), 128 + i]));
function headerBytes(v) {
  const out = [];
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (c <= 255) out.push(c);
    else if (CP1252_BYTE.has(c)) out.push(CP1252_BYTE.get(c));
    else for (const b of new TextEncoder().encode(ch)) out.push(b);
  }
  return out;
}
const latin1 = (bytes) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
};
const utf8Of = (bytes) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
};
function headerValueBytes(v) {
  const b = headerBytes(v.replace(/^[ \t]+|[ \t]+$/g, ""));
  return b.some((x) => x === 0 || x === 10 || x === 13) ? null : b;
}
function pyHeaderValue(bytes) {
  if (bytes[0] === 11 || bytes[0] === 12) return null;
  const s = latin1(bytes);
  const ascii = bytes.every((b) => b < 128);
  if (ascii && !(bytes[0] >= 28 && bytes[0] <= 31)) return pyStr(s);
  const u8 = ascii ? null : utf8Of(bytes);
  return u8 !== null ? pyStr(u8) + '.encode("utf-8")' : pyBytes(s);
}
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
function urlRewrite(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^#]*)/i.exec(url);
  if (!m) return null;
  const target = m[1].endsWith("?") && m[1].indexOf("?") === m[1].length - 1 ? m[1].slice(0, -1) : m[1];
  const bad = /%(?![0-9A-Fa-f]{2})|%[0-9A-Fa-f]{2}|[^A-Za-z0-9\-._~!$&'()*+,;=:@/?%]/g;
  for (let x = bad.exec(target); x; x = bad.exec(target)) {
    const t = x[0];
    if (t === "%") return target.slice(x.index, x.index + 6) + " 会发成 %25" + target.slice(x.index + 1, x.index + 6);
    if (t.startsWith("%")) {
      const c = String.fromCharCode(parseInt(t.slice(1), 16));
      if (/[A-Za-z0-9\-._~]/.test(c)) return t + " 会发成 " + c;
      if (t !== t.toUpperCase()) return t + " 会发成 " + t.toUpperCase();
      continue;
    }
    return t + " 会发成 " + Array.from(new TextEncoder().encode(t), (b) => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");
  }
  if (/(^|\/)\.\.?(\/|\?|$)/.test(target.split("?")[0])) return "路径里的 . 和 .. 会被去掉";
  return null;
}
function urlLost(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^#]*)/i.exec(url);
  if (!m) return null;
  const target = m[1];
  const notes = [];
  if (target.startsWith("//")) notes.push("路径开头的 // 会发成一个 /");
  if (target.endsWith("?") && target.indexOf("?") === target.length - 1) notes.push("结尾单独的 ? 会被去掉");
  return notes.length ? notes.join("，") : null;
}
function asciiUrl(url) {
  return url.replace(/[^\x21-\x7e]/gu, (ch) => Array.from(new TextEncoder().encode(wellFormed(ch)), (b) => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join(""));
}
const PY_SKIP = /* @__PURE__ */ new Set(["cookie", "host", "content-length", "accept-encoding"]);
const byName = (a, b) => {
  const x = a.name.toLowerCase(), y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};
function pythonCode(r) {
  const L = [];
  const args = [];
  let useJson = false;
  const hs = [];
  for (const h of [...r.headers].sort(byName)) {
    if (h.name.startsWith(":") || PY_SKIP.has(h.name.toLowerCase())) continue;
    const okName = HEADER_NAME.test(h.name);
    const b = okName ? headerValueBytes(h.value) : null;
    const v = b ? pyHeaderValue(b) : null;
    if (v !== null) hs.push([h.name, v]);
    else L.push("# 请求头 " + pyStr(h.name) + (!okName ? " 的名字不合规矩" : b ? " 的值开头是 \\v 或 \\f" : " 的值里有换行或 NUL") + "，requests 发不了，没写");
  }
  const noValue = r.cookiesWithoutValue ?? [];
  const names = r.cookies.map((c) => c.name);
  const dup = new Set(names).size < names.length;
  const nameless = names.includes("");
  const wide = r.cookies.some((c) => /[^\x20-\x7e]/.test(c.name + c.value));
  const asLine = dup || nameless || wide;
  if (asLine) {
    const line = wellFormed(r.cookies.map((c) => c.name === "" ? c.value : c.name + "=" + c.value).join("; "));
    hs.push(["Cookie", /[^\x00-\x7f]/.test(line) ? pyStr(line) + '.encode("utf-8")' : pyStr(line)]);
    hs.sort((a, b) => byName({ name: a[0] }, { name: b[0] }));
    L.push("# Cookie 照浏览器发的那一行写成请求头：" + (dup ? "有同名的，写成字典会只剩一个" : nameless ? "有没有名字的，写成字典会多出一个 =" : "值里有 ASCII 以外的字符，写成字典 requests 会发错"));
    if (noValue.length) L.push("# Cookie 里还有 HttpOnly 的 " + noValue.join("、") + "，这次没取到值（先点「连接」再复制，或者从浏览器里抄）");
  }
  if (hs.length) {
    L.push("headers = " + pyDictExpr(hs));
    args.push("headers=headers");
  }
  if (!asLine && (r.cookies.length || noValue.length)) {
    const notes = noValue.map((n) => "# " + pyStr(n) + ': "",  # HttpOnly 的 Cookie，这次没取到值（先点「连接」再复制，或者从浏览器里抄）');
    L.push("cookies = " + pyDict(r.cookies.map((c) => [c.name, c.value]), notes));
    args.push("cookies=cookies");
  }
  const noHash2 = asciiUrl(r.url.split("#")[0]);
  const rewrite = urlRewrite(noHash2);
  const lost = urlLost(noHash2);
  const qi = noHash2.indexOf("?");
  const params = rewrite === null && qi >= 0 ? splitForm(noHash2.slice(qi + 1)) : null;
  const url = params ? noHash2.slice(0, qi) : noHash2;
  if (params) {
    L.push("params = " + pyDict(params));
    args.push("params=params");
  }
  const method = r.method.toUpperCase();
  const sends = method !== "GET" && method !== "HEAD";
  const body = r.body === void 0 || r.binary ? r.body : wellFormed(r.body);
  if (r.truncated && sends && (body === void 0 || body === "")) L.push("# 这个请求带着正文，面板没有记下（太大）：下面没有写 data");
  if (body !== void 0 && body !== "" && sends) {
    if (r.truncated) L.push("# 正文太长，面板只存了前一部分：下面的 data 不完整");
    const ct = (r.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "").toLowerCase();
    const json = !r.binary && /json/.test(ct) ? jsonPy(body) : null;
    const form = !r.binary && json === null && /x-www-form-urlencoded/.test(ct) ? splitForm(body) : null;
    if (r.binary) {
      L.push("data = " + pyBytes(body));
      args.push("data=data");
    } else if (json && json.compact === body) {
      L.push("data = " + json.literal);
      L.push('data = json.dumps(data, ensure_ascii=False, separators=(",", ":"))');
      args.push('data=data.encode("utf-8")');
      useJson = true;
    } else if (json && json.ascii === body) {
      L.push("data = " + json.literal);
      args.push("json=data");
    } else if (form) {
      L.push("data = " + pyDict(form));
      args.push("data=data");
    } else {
      if (json) L.push("# 正文照原样发：写成字典再用 json.dumps 转回去和原来的不一样（空格、转义、数字的写法）");
      L.push("data = " + pyStr(body));
      args.push(/[^\x00-\x7f]/.test(body) ? 'data=data.encode("utf-8")' : "data=data");
    }
  }
  if (lost) L.push("# 这个地址 requests 发不出原样：" + lost);
  if (r.stream) args.push("stream=True");
  if (rewrite === null) {
    const simple = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"].includes(method);
    const call = simple ? "requests." + method.toLowerCase() + "(" + pyStr(url, "'") : "requests.request(" + pyStr(method, "'") + ", " + pyStr(url, "'");
    L.push("response = " + call + (args.length ? ", " + args.join(", ") : "") + ")");
  } else {
    L.push("url = " + pyStr(url, "'"));
    L.push("# requests 发之前会改写这个地址（" + rewrite + "），和浏览器发的不一样：先照常准备好请求，再把地址换回原样，并让 urllib3 不再转义");
    L.push("urllib3.util.url._encode_invalid_chars = lambda component, *args, **kwargs: component");
    L.push("session = requests.Session()");
    L.push("prepared = session.prepare_request(requests.Request(" + pyStr(method, "'") + ", url" + (args.some((a) => a !== "stream=True") ? ", " + args.filter((a) => a !== "stream=True").join(", ") : "") + "))");
    L.push("prepared.url = url");
    L.push("response = session.send(prepared" + (r.stream ? ", stream=True" : "") + ")");
  }
  if (r.stream) L.push("", "# 事件流（SSE）：连接一直开着，来一行读一行。chunk_size=1：不等攒够一块", "for line in response.iter_lines(chunk_size=1):", "    if line:", '        print(line.decode("utf-8"))', "");
  else if (r.responseJson === void 0) L.push("", "#如果返回的是JSON格式的", "print(response.json())", "# 如果返回的不是JSON格式的", "print(response.text)", "");
  else L.push("", r.responseJson ? "print(response.json())" : "print(response.text)", "");
  return [...useJson ? ["import json", ""] : [], "import requests", ...rewrite === null ? [] : ["import urllib3.util.url"], "", "", ...L].join("\n");
}
const FETCH_SKIP = /* @__PURE__ */ new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "origin",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
  "user-agent"
]);
const jsByteStr = (s) => JSON.stringify(s).replace(/[\u007f-ÿ]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
function fetchCode(r) {
  const method = r.method.toUpperCase();
  const url = r.url.split("#")[0];
  const notes = [];
  const headers = [];
  for (const h of [...r.headers].sort(byName)) {
    const name = h.name.toLowerCase();
    if (name.startsWith(":") || name.startsWith("sec-") || name.startsWith("proxy-") || FETCH_SKIP.has(name)) continue;
    const b = HEADER_NAME.test(name) ? headerValueBytes(h.value) : null;
    if (b) headers.push({ name, value: latin1(b) });
    else notes.push("// 请求头 " + JSON.stringify(name) + (HEADER_NAME.test(name) ? " 的值里有换行或 NUL" : " 的名字不合规矩") + "，fetch 发不了，没写");
  }
  const referrer = r.headers.find((h) => h.name.toLowerCase() === "referer")?.value;
  const hasBody = r.body !== void 0 && r.body !== "" && method !== "GET" && method !== "HEAD";
  const body = !hasBody ? "null" : r.binary ? "new Uint8Array([" + Array.from(r.body, (c) => c.charCodeAt(0) & 255).join(", ") + "])" : JSON.stringify(r.body);
  const L = [...notes];
  if (hasBody && r.truncated) L.push("// 正文太长，面板只存了前一部分：下面的 body 不完整");
  else if (r.truncated && method !== "GET" && method !== "HEAD") L.push("// 这个请求带着正文，面板没有记下（太大）：下面的 body 是 null");
  L.push("fetch(" + JSON.stringify(url) + ", {");
  L.push(headers.length ? '  "headers": {\n' + headers.map((h) => "    " + JSON.stringify(h.name) + ": " + jsByteStr(h.value)).join(",\n") + "\n  }," : '  "headers": {},');
  if (referrer) L.push('  "referrer": ' + JSON.stringify(referrer) + ",");
  L.push('  "body": ' + body + ",");
  L.push('  "method": ' + JSON.stringify(method) + ",");
  L.push('  "mode": "cors",');
  L.push('  "credentials": "include"');
  if (r.stream) L.push("}).then(async (res) => {", "  // 事件流（SSE）：连接一直开着，来一段读一段", "  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();", "  for (;;) {", "    const { done, value } = await reader.read();", "    if (done) break;", "    console.log(value);", "  }", "});");
  else L.push(r.responseJson ? "}).then((res) => res.json()).then((data) => console.log(data));" : "}).then((res) => res.text()).then((text) => console.log(text));");
  return L.join("\n") + "\n";
}
const MESSAGE_CHARS_MAX = 1e6;
const PER_SOCKET = 500;
const TOTAL_CHARS = 8e6;
class MessageStore {
  constructor(per = PER_SOCKET, max = TOTAL_CHARS) {
    this.per = per;
    this.max = max;
  }
  by = /* @__PURE__ */ new Map();
  total = 0;
  /** 每个连接一共来过几条（留着的只是最近的） */
  seen = /* @__PURE__ */ new Map();
  add(m) {
    let l = this.by.get(m.conn);
    if (!l) this.by.set(m.conn, l = []);
    l.push(m);
    this.total += m.data.length;
    const n = this.seen.get(m.conn) ?? { sent: 0, received: 0 };
    n[m.dir]++;
    this.seen.set(m.conn, n);
    if (l.length > this.per) this.total -= l.shift().data.length;
    while (this.total > this.max) {
      let big = null, most = 0;
      for (const x of this.by.values()) {
        if (x.length < 2) continue;
        let n2 = 0;
        for (const y of x) n2 += y.data.length;
        if (n2 > most) {
          most = n2;
          big = x;
        }
      }
      if (!big) break;
      this.total -= big.shift().data.length;
    }
  }
  list(conn) {
    return this.by.get(conn) ?? [];
  }
  count(conn) {
    return this.seen.get(conn) ?? { sent: 0, received: 0 };
  }
  drop(conn) {
    for (const m of this.by.get(conn) ?? []) this.total -= m.data.length;
    this.by.delete(conn);
    this.seen.delete(conn);
  }
  keep(has) {
    for (const k of [...this.by.keys()]) if (!has(k)) this.drop(k);
  }
  clear() {
    this.by.clear();
    this.seen.clear();
    this.total = 0;
  }
  chars() {
    return this.total;
  }
}
const isJson = (s) => {
  try {
    const v = JSON.parse(s);
    return v !== null && typeof v === "object";
  } catch {
    return false;
  }
};
const TAIL = /[\u0000\u001e\s]*$/;
function jsonIn(s) {
  const tail = TAIL.exec(s)[0], end = s.length - tail.length, last = s[end - 1];
  if (last !== "}" && last !== "]") return null;
  const open = last === "}" ? "{" : "[";
  for (let k = 0, i = s.indexOf(open); k < 6 && i >= 0 && i <= 2e3; k++, i = s.indexOf(open, i + 1)) {
    const body = s.slice(i, end);
    if (isJson(body)) return { head: s.slice(0, i), body, tail };
  }
  return null;
}
const textParts = (s) => {
  const j = jsonIn(s);
  return j ? { ...j, kind: "json" } : { head: "", body: s, tail: "", kind: "text" };
};
const HEAD_MAX = 256, HEAD_TRIES = 24;
const strictUtf8 = (b) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return null;
  }
};
function messageParts(m) {
  if (!m.binary) return m.truncated ? { head: "", body: m.data, tail: "", kind: "text" } : textParts(m.data);
  let b = base64ToBytes(m.data);
  if (!b) return { head: "", body: "", tail: "", kind: "binary" };
  let packed;
  if (!m.truncated && b.length > 10) {
    const z = inflated(b);
    if (z) {
      b = z.out;
      packed = z.kind;
    }
  }
  const with2 = (p) => packed ? { ...p, packed } : p;
  const text = utf8TextOf(b);
  if (text !== null) return with2(m.truncated ? { head: "", body: text, tail: "", kind: "text" } : textParts(text));
  let last = b.length - 1;
  while (last > 0 && (b[last] <= 32 || b[last] === 127)) last--;
  const close = b[last], open = close === 125 ? 123 : close === 93 ? 91 : -1;
  for (let i = 0, tries = 0; i < Math.min(b.length, HEAD_MAX) && tries < HEAD_TRIES && open >= 0 && !m.truncated; i++) {
    if (b[i] !== open) continue;
    const next = b[i + 1];
    if (open === 123 ? !(next === 34 || next === 125 || next <= 32) : !(next <= 32 || /["\[\]{\-0-9tfn]/.test(String.fromCharCode(next)))) continue;
    tries++;
    const rest = strictUtf8(b.subarray(i));
    if (rest === null) continue;
    const j = jsonIn(rest);
    if (j && !j.head) return with2({ head: bytesString(b.subarray(0, i)), body: j.body, tail: j.tail, kind: "json" });
  }
  return with2({ head: "", body: bytesString(b), tail: "", kind: "binary" });
}
function cipherStart(body, others, seen = []) {
  const n = body.length;
  if (n < 17) return { at: 0, sure: false };
  let hex3 = null;
  for (const h of seen) {
    if (h.length < 32 || h.length >= n * 2) continue;
    hex3 ??= hexOfBytes(latin1Bytes(body));
    if (hex3.endsWith(h.toLowerCase())) return { at: n - h.length / 2, sure: true };
  }
  const k = n % 16;
  if (k < 2) return { at: 0, sure: false };
  const same = others.filter((o) => o !== body && o.length % 16 === k);
  if (!same.length) return { at: 0, sure: false };
  let fixed = 0;
  for (let i = 0; i < k; i++) if (same.every((o) => o[i] === body[i])) fixed++;
  return fixed * 2 >= k && fixed >= 2 ? { at: k, sure: false } : { at: 0, sure: false };
}
const TOPIC = /^(?:type|t|cmd|command|op|opcode|event|evt|action|act|method|kind|api|path|route|channel|topic|service|msg_?type|msg_?id|cmd_?id|code)$/i;
function messageShape(p) {
  if (p.kind === "binary") return "binary";
  if (p.kind === "text") {
    const s = p.body.trim();
    if (s.length >= 16 && /^(?:[0-9a-f]{2})+$/i.test(s)) return "text:hex";
    if (s.length >= 16 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return "text:base64";
    return s.length <= 16 ? "text:" + s : "text";
  }
  let v;
  try {
    v = JSON.parse(p.body);
  } catch {
    return "text";
  }
  const topic = (x) => typeof x === "string" && x.length <= 60 ? x : typeof x === "number" && Number.isInteger(x) && Math.abs(x) < 1e6 ? String(x) : null;
  const of = (x, depth) => {
    if (Array.isArray(x)) return "[" + x.slice(0, 4).map((y, i) => i === 0 && typeof y === "string" && y.length <= 60 ? JSON.stringify(y) : of(y, depth + 1)).join(",") + "]";
    if (!x || typeof x !== "object") return typeof x;
    if (depth > 1) return "{}";
    return "{" + Object.entries(x).map(([k, y]) => {
      const tp = TOPIC.test(k) ? topic(y) : null;
      return k + (tp !== null ? "=" + tp : y && typeof y === "object" && !Array.isArray(y) ? of(y, depth + 1) : "");
    }).sort().join(",") + "}";
  };
  return "json:" + (p.head.length <= 20 ? p.head.replace(/\d{2,}(?=$)/, "#") : "") + of(v, 0);
}
function messagePreview(m, max = 300) {
  if (!m.binary) return m.data.slice(0, max);
  const b = base64ToBytes(m.data.slice(0, 256)) ?? new Uint8Array(0);
  return Array.from(b.subarray(0, 48), (x) => (x < 16 ? "0" : "") + x.toString(16)).join(" ") + (m.size > 48 ? " …" : "");
}
class SseParser {
  rest = "";
  data = [];
  event = "";
  id = "";
  first = true;
  dec = new TextDecoder("utf-8", { ignoreBOM: true });
  push(bytes) {
    let s = this.rest + this.dec.decode(bytes, { stream: true });
    if (this.first && s.length) {
      this.first = false;
      if (s[0] === "\uFEFF") s = s.slice(1);
    }
    const out = [];
    let at = 0;
    for (; ; ) {
      const m = /\r\n|\n|\r/g;
      m.lastIndex = at;
      const e = m.exec(s);
      if (!e || e[0] === "\r" && e.index === s.length - 1) break;
      this.line(s.slice(at, e.index), out);
      at = e.index + e[0].length;
    }
    this.rest = s.slice(at);
    if (this.rest.length > MESSAGE_CHARS_MAX * 4) this.rest = "";
    return out;
  }
  line(l, out) {
    if (l === "") {
      if (this.data.length) out.push({ event: this.event || "message", id: this.id, data: this.data.join("\n") });
      this.data = [];
      this.event = "";
      return;
    }
    if (l[0] === ":") return;
    const c = l.indexOf(":"), k = c < 0 ? l : l.slice(0, c);
    let v = c < 0 ? "" : l.slice(c + 1);
    if (v[0] === " ") v = v.slice(1);
    if (k === "data") this.data.push(v);
    else if (k === "event") this.event = v;
    else if (k === "id" && !v.includes("\0")) this.id = v;
  }
}
const HANDSHAKE = /* @__PURE__ */ new Set(["host", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "origin", "user-agent", "cookie", "accept-encoding", "content-length"]);
function socketPython(o) {
  const L = [];
  let json = false;
  const head = (n) => o.headers.find((h) => h.name.toLowerCase() === n)?.value ?? "";
  const more = o.headers.filter((h) => !HANDSHAKE.has(h.name.toLowerCase()) && !/[\r\n\0]/.test(h.value)).map((h) => [h.name, h.value]);
  if (o.cookies.length) more.push(["Cookie", o.cookies.map((c) => c.name === "" ? c.value : c.name + "=" + c.value).join("; ")]);
  const args = [pyStr(o.url.split("#")[0])];
  if (head("origin")) args.push("origin=" + pyStr(head("origin")));
  if (head("user-agent")) args.push("user_agent_header=" + pyStr(head("user-agent")));
  const protocols = head("sec-websocket-protocol").split(",").map((x) => x.trim()).filter(Boolean);
  if (protocols.length) args.push("subprotocols=[" + protocols.map((x) => pyStr(x)).join(", ") + "]");
  if (more.length) args.push("additional_headers=headers");
  if (more.length) L.push("headers = {", more.map(([k, v]) => "    " + pyStr(k) + ": " + pyStr(v)).join(",\n"), "}", "", "");
  L.push("async def main():");
  L.push("    # max_size=None：不限制收到的消息多大");
  L.push("    async with websockets.connect(", ...args.map((a) => "        " + a + ","), "        max_size=None,", "    ) as ws:");
  o.sends.forEach((m, i) => {
    const name = o.sends.length > 1 ? "message" + (i + 1) : "message";
    if (m.truncated) L.push("        # 这一条太长，面板只留了前一部分：下面的不完整");
    if (m.binary) L.push("        " + name + " = " + pyBytes(bytesString(base64ToBytes(m.data) ?? new Uint8Array(0))));
    else {
      const text = wellFormed(m.data), p = m.truncated ? null : jsonIn(text), py = p ? jsonPy(p.body) : null;
      if (p && py && py.compact === p.body) {
        json = true;
        const lit = "json.dumps(" + py.literal.split("\n").join("\n        ") + ', ensure_ascii=False, separators=(",", ":"))';
        L.push("        " + name + " = " + (p.head ? pyStr(p.head) + " + " : "") + lit + (p.tail ? " + " + pyStr(p.tail) : ""));
      } else L.push("        " + name + " = " + pyStr(text));
    }
    L.push("        await ws.send(" + name + ")");
  });
  L.push("        async for received in ws:", "            print(received)", "", "", "asyncio.run(main())", "");
  return ["import asyncio", ...json ? ["import json"] : [], "", '# pip install "websockets>=14"', "import websockets", "", "", ...L].join("\n");
}
const FN_SOURCE_MAX = 2e5;
const PREVIEW_SRC = 'var D=2000;function P(v,d){var t=typeof v;if(t==="string")return v.length>D?["s",v.slice(0,D),v.length]:["s",v];if(t==="number")return["n",String(v)];if(t==="boolean")return["b",v];if(t==="undefined")return["u"];if(v===null)return["z"];if(t==="bigint")return["g",String(v)];if(t==="symbol")return["y"];if(t==="function")return["f",String(v.name)];if(Array.isArray(v)){if(d)return["a",v.length];var o=[],n=Math.min(v.length,64);for(var i=0;i<n;i++)o.push(P(v[i],1));return["a",v.length,o];}if(ArrayBuffer.isView(v)&&typeof v.length==="number"){var q=[],m=Math.min(v.length,512);for(var j=0;j<m;j++)q.push(v[j]);return["t",Object.prototype.toString.call(v),v.length,q];}return["o",Object.prototype.toString.call(v)];}function T(f){try{return P(f())}catch(e){return["x",String(e&&e.message||e).slice(0,120)]}}function L(f){try{var A=f(),o=[],n=Math.min(A.length,32);for(var i=0;i<n;i++)o.push(P(A[i]));return o}catch(e){return[["x",String(e&&e.message||e).slice(0,120)]]}}';
const thunk = (expr) => "function(){return (" + expr + ")}";
function readerExpression(parts) {
  const recv = parts.receiver === null ? '["u"]' : "T(" + thunk(parts.receiver) + ")";
  const args = parts.spread !== null ? "L(" + thunk(parts.spread) + ")" : parts.args === null ? '[["x","参数里有 ... 展开，不读"]]' : "[" + parts.args.map((a) => a === "" ? '["x","这个参数含时间或随机数，重新求值会变，不读"]' : "T(" + thunk(a) + ")").join(",") + "]";
  const pc = parts.pc ? ",pc:T(" + thunk(parts.pc) + ")" : "";
  return "(function(){" + PREVIEW_SRC + "return JSON.stringify({r:" + recv + ",a:" + args + pc + "})})()";
}
const ENTRY_READER = "(function(){" + PREVIEW_SRC + "var a=arguments;return JSON.stringify({r:T(function(){return this}),a:L(function(){return a})})}).call(this)";
function resultExpression(expr) {
  return "(function(){" + PREVIEW_SRC + "return JSON.stringify(T(" + thunk(expr) + "))})()";
}
function dispatchExpression(vm) {
  const s = vm.stack, k = vm.stackAt;
  const top = k ? "T(" + thunk(k.top) + "),T(" + thunk(k.second) + "),T(" + thunk(k.depth) + ")" : s ? "T(" + thunk(s + "[" + s + ".length-1]") + "),T(" + thunk(s + "[" + s + ".length-2]") + "),T(" + thunk(s + ".length") + ")" : '["u"],["u"],["u"]';
  return "(function(){" + PREVIEW_SRC + "return JSON.stringify([T(" + thunk(vm.pc) + "),T(" + thunk(vm.opcode) + ")," + top + "])})()";
}
function rangeCondition(pc, from, to) {
  const parts = [];
  if (from !== null) parts.push("(" + pc + ")>=" + from);
  if (to !== null) parts.push("(" + pc + ")<=" + to);
  return parts.length ? parts.join("&&") : void 0;
}
const isSpot = (m) => m.kind !== "enter" && m.kind !== "exit";
const GROUP = "ob-recover-finish";
const PLACES = 4;
const EXITS = 24;
const MAX_CHARS = 4e6;
const AWAIT_MS = 6e5;
const message = (e) => String(e?.message ?? e);
const callersOf = (frames, from) => frames.slice(from).map((f) => (f.scriptId ?? f.location.scriptId) + ":" + f.location.lineNumber + ":" + f.location.columnNumber).join(" ");
const samePlace = (a, b) => a.lineNumber === b.lineNumber && a.columnNumber === b.columnNumber;
async function readJsonOf(send, json, o) {
  const within = (text) => text.length <= MAX_CHARS ? { json: text } : { unreadable: "结果太大（" + text.length + " 个字符）" };
  if (!o || o.type === "undefined") return { json: "undefined" };
  if (o.type === "string" || o.type === "boolean" || o.subtype === "null") return within(JSON.stringify(o.value ?? null));
  if (o.type === "number") return { json: typeof o.value === "number" ? JSON.stringify(o.value) : "null" };
  if (o.type !== "object" || !o.objectId) return { unreadable: "结果不是纯数据（函数、类实例或页面对象）" };
  const r = await send("Runtime.callFunctionOn", { objectId: o.objectId, functionDeclaration: json, returnByValue: true, silent: true, throwOnSideEffect: true });
  if (r?.exceptionDetails || typeof r?.result?.value !== "string") return { unreadable: "结果不是纯数据（函数、类实例或页面对象）" };
  return within(r.result.value);
}
async function readText(send, callFrameId, expression) {
  const r = await send("Debugger.evaluateOnCallFrame", { callFrameId, expression, silent: true, throwOnSideEffect: true, returnByValue: true });
  if (r?.exceptionDetails) return null;
  return r?.result?.type === "string" ? String(r.result.value) : r?.result?.type === "undefined" ? "undefined" : null;
}
class CallFinisher {
  constructor(send, hooks) {
    this.send = send;
    this.hooks = hooks;
  }
  job = null;
  /** 现在停着的是第几次（自己在读的那一次）；页面继续了、换了就不是了 */
  reading = 0;
  active() {
    return this.job !== null;
  }
  /** 下好断点、让页面继续。samePause：还停在点「复现代码」时的那一次 */
  async start(spec, samePause) {
    await this.cancel();
    const job = { spec, marks: /* @__PURE__ */ new Map(), timer: null, ended: false, heldOnce: false, waiting: false, called: !spec.call, verified: !spec.call, enterAt: null, own: /* @__PURE__ */ new Map(), old: null };
    this.job = job;
    const fail = async (reason) => {
      await this.close(job);
      return { ok: false, reason };
    };
    const GONE = { ok: false, reason: "已经取消了" };
    const placesIn = async (r, type) => {
      for (const x of [r, ...r.or ?? []]) {
        let places = [];
        try {
          places = (await this.send("Debugger.getPossibleBreakpoints", { start: { scriptId: spec.scriptId, ...x.start }, end: { scriptId: spec.scriptId, ...x.end }, restrictToFunction: true }))?.locations ?? [];
        } catch {
        }
        if (type) places = places.filter((p) => p.type === type);
        if (places.length) return places;
      }
      return [];
    };
    const put = async (p, mark) => {
      if (job.ended) return "no";
      try {
        const b = await this.send("Debugger.setBreakpoint", { location: { scriptId: spec.scriptId, lineNumber: p.lineNumber, columnNumber: p.columnNumber } });
        if (job.ended) {
          await this.send("Debugger.removeBreakpoint", { breakpointId: b.breakpointId }).catch(() => void 0);
          return "no";
        }
        job.marks.set(String(b.breakpointId), mark);
        return "set";
      } catch (e) {
        return /already exists/.test(message(e)) ? "taken" : "no";
      }
    };
    const c = spec.call;
    if (c) {
      const p = (await placesIn(c.enter, "call"))[0];
      if (!p) return fail("这次调用的位置放不下断点");
      if (samePlace(p, c.stopped)) job.called = job.verified = true;
      else {
        job.enterAt = { lineNumber: p.lineNumber, columnNumber: p.columnNumber };
        if (await put(p, { kind: "enter" }) === "no") return fail("这次调用的位置放不下断点");
      }
    }
    let taken = false, main = 0;
    for (const s of spec.spots) {
      for (const p of (await placesIn(s, s.kind === "return" ? "return" : void 0)).slice(0, PLACES)) {
        const r = await put(p, s);
        if (r === "set") {
          if (s.kind !== "thrown") main++;
          break;
        }
        if (r === "taken") taken = true;
      }
      if (job.ended) return GONE;
    }
    if (!main) return fail(taken ? "这一句后面正在记录加密调用，放不下断点：先停止记录再点" : "这一句走完以后先到的地方放不下断点");
    if (!job.called) for (const x of c.exits.slice(0, EXITS)) for (const p of (await placesIn(x, "return")).slice(-1)) await put(p, { kind: "exit" });
    await this.remember(job, spec.frame).catch(() => void 0);
    if (!samePause()) return fail("暂停已经变了，请重新选中");
    if (job.ended) return GONE;
    this.arm(job, spec.timeoutMs);
    job.waiting = true;
    try {
      await this.hooks.resume();
    } catch (e) {
      return fail("没能让页面继续运行：" + message(e));
    }
    return { ok: true };
  }
  /** 这次停是不是这里等的。是的话先拿着（返回 true），读完自己交出去 */
  onPaused(params) {
    const job = this.job;
    if (!job?.waiting || job.ended) return false;
    const at = params?.callFrames?.[0]?.location;
    const spot = !job.called && job.enterAt && at?.scriptId === job.spec.scriptId && samePlace(at, job.enterAt) ? { kind: "enter" } : (params?.hitBreakpoints ?? []).map((h) => job.marks.get(String(h))).find((s) => s);
    if (!spot) return false;
    const stop = ++this.reading;
    void this.atStop(job, params, spot, stop).catch(() => {
      if (stop === this.reading) this.handBack(job, params);
    });
    return true;
  }
  /** 页面继续了（不是这里放行的：用户在 DevTools 里按的） */
  onResumed() {
    this.reading++;
  }
  reset(reason) {
    const job = this.job;
    this.reading++;
    if (job && !job.ended) this.finish(job, { status: "gone", reason });
  }
  /** 不等了（对话框关了、又点了别的函数）。正在读的那次停照常交回去 */
  async cancel(id) {
    const job = this.job;
    if (!job || id !== void 0 && job.spec.id !== id) return;
    await this.close(job);
  }
  // ── 停下以后 ──
  async atStop(job, params, spot, stop) {
    const over = () => stop !== this.reading;
    const frame = params?.callFrames?.[0];
    const c = job.spec.call;
    if (!job.called && c) {
      const stay = async (status) => {
        await this.unmark(job);
        if (over()) return;
        this.finish(job, { status, paused: true });
        this.deliver(job, params);
      };
      if (spot.kind === "enter") {
        let other = false, all = true;
        for (const i of job.spec.inputs) {
          const now = await this.text(frame.callFrameId, i.expr);
          if (over()) return;
          if (now === null) all = false;
          else if (now !== i.want) {
            other = true;
            break;
          }
        }
        if (job.ended) {
          this.handBack(job, params);
          return;
        }
        if (other && c.alone) return stay("changed");
        if (!other) {
          job.called = true;
          job.verified = all;
          await this.remember(job, frame.callFrameId);
          if (over()) return;
          await this.unmark(job, (m) => !isSpot(m));
          if (over()) return;
        }
      } else if (spot.kind === "exit" || !c.loop) {
        const who2 = c.alone ? null : await this.whose(job, frame.callFrameId);
        if (over()) return;
        if (job.ended) {
          this.handBack(job, params);
          return;
        }
        if (!who2 || who2.mine && !who2.other) return stay("skipped");
      }
      await this.letGo(job, params);
      return;
    }
    if (!isSpot(spot)) {
      await this.letGo(job, params);
      return;
    }
    const straight = job.spec.resumed && !spot.via && (params.callFrames?.length ?? 1) > 1 && (spot.kind === "next" || spot.kind === "return" || callersOf(params.callFrames, 1) !== job.spec.callers);
    const who = await this.whose(job, frame.callFrameId);
    if (over()) return;
    if (job.ended) {
      this.handBack(job, params);
      return;
    }
    if (who.other || straight) {
      await this.letGo(job, params);
      return;
    }
    const sure = !job.spec.loose && job.verified && (job.spec.direct || !!spot.via && who.same);
    const r = await this.result(job, frame, spot);
    if (over()) return;
    if (job.ended) {
      this.handBack(job, params);
      return;
    }
    if ("pending" in r) {
      const { pending } = r;
      await this.unmark(job);
      if (over()) return;
      await this.letGo(job, params);
      void this.whenSettled(job, pending, sure);
      return;
    }
    const outcome = "json" in r ? { status: "value", json: r.json, sure, paused: true } : "threw" in r ? { status: "threw", text: r.threw, sure, paused: true } : { status: "unreadable", reason: r.unreadable, paused: true };
    await this.unmark(job);
    if (over()) return;
    this.finish(job, outcome);
    this.deliver(job, params);
  }
  async result(job, frame, spot) {
    const { read, item } = job.spec;
    if (spot.kind === "thrown") return { threw: (spot.param && await this.text(frame.callFrameId, "String(" + spot.param + " && " + spot.param + ".message || " + spot.param + ")") || "").slice(0, 300) };
    let o;
    if (read === null) {
      o = frame.returnValue;
      if (o?.objectId && item !== void 0) o = (await this.send("Runtime.getProperties", { objectId: o.objectId, ownProperties: true }))?.result?.find((p) => p.name === String(item))?.value;
      if (!o) return { unreadable: "没有读到这一句返回的" };
    } else {
      o = await this.value(frame.callFrameId, read);
      if (!o) return { unreadable: "存它的变量这时读不到" };
      if (!spot.via && (spot.kind === "finally" && o.type === "undefined" || await this.unchanged(job, o))) return { unreadable: (spot.kind === "finally" ? "这次调用可能抛了异常：" : "") + "存它的变量里还是原来的值" };
    }
    const r = await this.settled(job, o);
    if ("json" in r) {
      for (const e of job.spec.instead) if (await this.text(frame.callFrameId, e) === r.json) return { unreadable: "读到的和代码里写的备用值一样：它这次的结果可能是空的" };
    }
    return r;
  }
  /** 一个值写成 JSON 文字；是 Promise 的，取它完成后的 */
  async settled(job, o) {
    if (o?.subtype !== "promise") return this.data(job, o);
    const ip = (await this.send("Runtime.getProperties", { objectId: o.objectId, ownProperties: true }))?.internalProperties ?? [];
    const of = (name) => ip.find((p) => p.name === name)?.value;
    const state = of("[[PromiseState]]")?.value;
    if (state === "fulfilled") return this.data(job, of("[[PromiseResult]]"));
    if (state === "rejected") return { threw: this.errorText(of("[[PromiseResult]]")) };
    const kept = await this.send("Runtime.callFunctionOn", { objectId: o.objectId, functionDeclaration: "function () { return this; }", objectGroup: GROUP, silent: true, throwOnSideEffect: true });
    return kept?.result?.objectId ? { pending: kept.result.objectId } : { unreadable: "没有读到这一句返回的" };
  }
  async whenSettled(job, objectId, sure) {
    let outcome;
    try {
      const r = await this.send("Runtime.awaitPromise", { promiseObjectId: objectId }, AWAIT_MS);
      if (job.ended) return;
      if (r?.exceptionDetails) outcome = { status: "threw", text: this.errorText(r.exceptionDetails.exception ?? r.result), sure, paused: false };
      else {
        const d = await this.data(job, r?.result);
        outcome = "json" in d ? { status: "value", json: d.json, sure, paused: false } : { status: "unreadable", reason: d.unreadable, paused: false };
      }
    } catch (e) {
      outcome = { status: "unreadable", reason: message(e).slice(0, 160), paused: false };
    }
    if (!job.ended) this.finish(job, outcome);
  }
  data(job, o) {
    return readJsonOf(this.send, job.spec.json, o);
  }
  errorText(o) {
    return String((o?.type === "object" ? o.description : o?.value) ?? o?.description ?? "").split("\n")[0].slice(0, 300);
  }
  /** 调用以前先读一遍：参数用到的变量（走完以后拿它认是不是这一次）；没有走完这一句也到得了那里的，还有存它的变量 */
  async remember(job, callFrameId) {
    for (const { name } of job.spec.own) {
      const v = await this.value(callFrameId, name);
      if (v) job.own.set(name, v);
      else job.own.delete(name);
    }
    if (job.spec.read !== null && job.spec.spots.some((s) => !s.via && s.kind !== "thrown")) job.old = await this.value(callFrameId, job.spec.read);
  }
  /** other：一定是另一次；mine：每次执行各有一份的变量有一样的；same：参数用到的都一样，又都不是对象（对象里面的别处也能改） */
  async whose(job, callFrameId) {
    let mine = false, same = job.spec.proof;
    for (const { name, local } of job.spec.own) {
      const was = job.own.get(name), now = was && await this.value(callFrameId, name);
      if (!now) {
        same = false;
        continue;
      }
      if (!await this.equal(was, now)) return { other: true, mine, same: false };
      mine ||= local;
      if (now.objectId) same = false;
    }
    return { other: false, mine, same };
  }
  /** 还是同一个：文字、数字比值，对象看是不是同一个 */
  async equal(a, b) {
    if (a.type !== b.type || !a.objectId !== !b.objectId) return false;
    if (!a.objectId) return a.value === b.value && a.unserializableValue === b.unserializableValue;
    const r = await this.send("Runtime.callFunctionOn", { objectId: b.objectId, functionDeclaration: 'function (o) { "use strict"; return this === o; }', arguments: [{ objectId: a.objectId }], returnByValue: true, silent: true, throwOnSideEffect: true });
    return r?.result?.value === true;
  }
  async unchanged(job, now) {
    if (!job.old) return false;
    if (await this.equal(job.old, now)) return true;
    if (!job.spec.read.startsWith("({")) return false;
    const a = await this.data(job, job.old), b = await this.data(job, now);
    return "json" in a && "json" in b && a.json === b.json;
  }
  /** 在停着的帧里读一个值（对象留在自己这一组里，页面继续以后还在）；读不到 null */
  async value(callFrameId, expression) {
    const r = await this.send("Debugger.evaluateOnCallFrame", { callFrameId, expression, objectGroup: GROUP, silent: true, throwOnSideEffect: true });
    return r?.exceptionDetails ? null : r?.result ?? null;
  }
  text(callFrameId, expression) {
    return readText(this.send, callFrameId, expression);
  }
  // ── 放行、交回、收尾 ──
  rest(job, params) {
    return { ...params, hitBreakpoints: (params?.hitBreakpoints ?? []).filter((h) => !job.marks.has(String(h))) };
  }
  /** 交回正常流程：记录器、手动断点、面板照常处理，看不到这里的断点 */
  deliver(job, params) {
    const p = this.rest(job, params);
    this.reading++;
    this.hooks.deliver(p);
  }
  /** 不等了、出错了：页面不能停在没人知道的地方 */
  handBack(job, params) {
    this.deliver(job, params);
  }
  /** 不是这一次、或者不用再停着：别的断点也停在这里的交给它们，没有的继续运行 */
  async letGo(job, params) {
    const p = this.rest(job, params);
    this.reading++;
    if (p.hitBreakpoints.length) this.hooks.deliver(p);
    else await this.hooks.quiet(params?.obStop).catch(() => void 0);
  }
  arm(job, ms) {
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (job.ended) return;
      if (this.hooks.held()) {
        job.heldOnce = true;
        this.arm(job, 1e3);
        return;
      }
      if (job.heldOnce) {
        job.heldOnce = false;
        this.arm(job, job.spec.timeoutMs);
        return;
      }
      this.finish(job, { status: "timeout", called: job.called });
      void this.unmark(job);
    }, ms);
  }
  finish(job, outcome) {
    if (job.ended) return;
    this.end(job);
    this.hooks.emit({ kind: "call-finished", id: job.spec.id, outcome });
    void this.send("Runtime.releaseObjectGroup", { objectGroup: GROUP }).catch(() => void 0);
  }
  end(job) {
    job.ended = true;
    if (job.timer) clearTimeout(job.timer);
    if (this.job === job) this.job = null;
  }
  async close(job) {
    if (!job.ended) {
      this.end(job);
      void this.send("Runtime.releaseObjectGroup", { objectGroup: GROUP }).catch(() => void 0);
    }
    await this.unmark(job);
  }
  /** 撤掉断点。编号留着：正在读的那次停交回去时要认得哪几个是这里的 */
  async unmark(job, which = () => true) {
    await Promise.all([...job.marks].filter(([, m]) => which(m)).map(([breakpointId]) => this.send("Debugger.removeBreakpoint", { breakpointId }).catch(() => void 0)));
  }
}
function nativeName(description) {
  const m = /^function ([^()]*)\(\) \{ \[native code\] \}$/.exec(description ?? "");
  return m ? m[1].trim() : null;
}
const MAX_EXPORTS = 256;
const MAX_SCAN_BODY = 2e6;
function valType(b) {
  switch (b) {
    case 127:
      return "i32";
    case 126:
      return "i64";
    case 125:
      return "f32";
    case 124:
      return "f64";
    case 123:
      return "v128";
    case 112:
      return "funcref";
    case 111:
      return "externref";
    default:
      return "0x" + b.toString(16);
  }
}
class R {
  constructor(b, p = 0, end = b.length) {
    this.b = b;
    this.p = p;
    this.end = end;
  }
  byte() {
    if (this.p >= this.end) throw new Error("字节不够（位置 " + this.p + "）");
    return this.b[this.p++];
  }
  u32() {
    let result = 0, shift = 0;
    for (let i = 0; i < 5; i++) {
      const x = this.byte();
      result += (x & 127) * 2 ** shift;
      if ((x & 128) === 0) return result;
      shift += 7;
    }
    throw new Error("LEB128 太长");
  }
  /** 有符号 LEB128（i32、i64 常量） */
  sleb(bits) {
    let result = 0n, shift = 0n, x = 0;
    for (let i = 0; i < Math.ceil(bits / 7); i++) {
      x = this.byte();
      result |= BigInt(x & 127) << shift;
      shift += 7n;
      if ((x & 128) === 0) {
        if (x & 64) result -= 1n << shift;
        return BigInt.asIntN(bits, result);
      }
    }
    throw new Error("LEB128 太长");
  }
  skipLeb() {
    for (let i = 0; i < 10; i++) if ((this.byte() & 128) === 0) return;
    throw new Error("LEB128 太长");
  }
  vec() {
    const n = this.u32();
    if (n > 1e6) throw new Error("向量太长：" + n);
    return n;
  }
  name() {
    const n = this.vec();
    if (this.p + n > this.end) throw new Error("名字越界");
    const s = new TextDecoder("utf-8", { fatal: false }).decode(this.b.subarray(this.p, this.p + n));
    this.p += n;
    return s;
  }
  limits() {
    const flag = this.byte(), min = this.u32();
    return { min, max: flag & 1 ? this.u32() : null };
  }
  /** 内存读写的立即数：返回偏移 */
  memArg() {
    const align = this.u32();
    if (align & 64) this.u32();
    return this.u32();
  }
  /** 跳过这条指令的立即数 */
  skip(op) {
    skipImmediates(this, op);
  }
  /** 常量表达式的值：一条常量指令的，写成 JS 的写法；别的（读页面给的全局变量……）null */
  constValue() {
    const from = this.p, op = this.byte();
    let v = null;
    if (op === 65) v = String(this.sleb(32));
    else if (op === 66) v = this.sleb(64) + "n";
    else if (op === 67 || op === 68) {
      const d = new DataView(this.b.buffer, this.b.byteOffset + this.p, 8 - (op === 67 ? 4 : 0));
      v = String(op === 67 ? d.getFloat32(0, true) : d.getFloat64(0, true));
      this.p += op === 67 ? 4 : 8;
    }
    if (v !== null && this.b[this.p] === 11) {
      this.p++;
      return v;
    }
    this.p = from;
    this.skipConstExpr();
    return null;
  }
  skipConstExpr() {
    for (let guard = 0; guard < 64; guard++) {
      const op = this.byte();
      if (op === 11) return;
      if (op === 65 || op === 66 || op === 35 || op === 210) this.skipLeb();
      else if (op === 67) this.p += 4;
      else if (op === 68) this.p += 8;
      else if (op === 208) this.skipLeb();
      else if (op === 253) {
        this.u32();
        this.p += 16;
      }
    }
    throw new Error("常量表达式太长");
  }
}
function skipBlockType(r) {
  const x = r.b[r.p];
  if (x === 99 || x === 100) {
    r.p++;
    r.skipLeb();
    return;
  }
  if (x >= 64 && x <= 127) {
    r.p++;
    return;
  }
  r.skipLeb();
}
function skipMemArg(r) {
  const align = r.u32();
  if (align & 64) r.u32();
  r.skipLeb();
}
function skipImmediates(r, op) {
  if (op >= 69 && op <= 196 || op === 0 || op === 1 || op === 5 || op === 11 || op === 15 || op === 26 || op === 27 || op === 209 || op === 211 || op === 213 || op === 10 || op === 25) return;
  switch (op) {
    case 2:
    case 3:
    case 4:
    case 6:
      skipBlockType(r);
      return;
    case 7:
    case 8:
    case 9:
    case 24:
    case 12:
    case 13:
    case 16:
    case 18:
    case 20:
    case 21:
    case 32:
    case 33:
    case 34:
    case 35:
    case 36:
    case 37:
    case 38:
    case 210:
    case 212:
    case 214:
      r.u32();
      return;
    case 14: {
      const n = r.vec();
      for (let i = 0; i <= n; i++) r.u32();
      return;
    }
    case 17:
    case 19:
      r.u32();
      r.u32();
      return;
    case 28: {
      const n = r.vec();
      for (let i = 0; i < n; i++) {
        const t = r.byte();
        if (t === 99 || t === 100) r.skipLeb();
      }
      return;
    }
    case 63:
    case 64:
      r.u32();
      return;
    case 65:
    case 66:
      r.skipLeb();
      return;
    case 67:
      r.p += 4;
      return;
    case 68:
      r.p += 8;
      return;
    case 208:
      r.skipLeb();
      return;
    case 252: {
      const sub = r.u32();
      if (sub <= 7) return;
      if (sub === 8) {
        r.u32();
        r.u32();
        return;
      }
      if (sub === 9 || sub === 13 || sub === 15 || sub === 16 || sub === 17) {
        r.u32();
        return;
      }
      if (sub === 10 || sub === 12 || sub === 14) {
        r.u32();
        r.u32();
        return;
      }
      if (sub === 11) {
        r.u32();
        return;
      }
      throw new Error("不认识的指令 0xfc " + sub);
    }
    case 253: {
      const sub = r.u32();
      if (sub <= 11 || sub === 92 || sub === 93) {
        skipMemArg(r);
        return;
      }
      if (sub === 12 || sub === 13) {
        r.p += 16;
        return;
      }
      if (sub >= 21 && sub <= 34) {
        r.p += 1;
        return;
      }
      if (sub >= 84 && sub <= 91) {
        skipMemArg(r);
        r.p += 1;
        return;
      }
      return;
    }
    case 254: {
      const sub = r.u32();
      if (sub === 3) {
        r.p += 1;
        return;
      }
      skipMemArg(r);
      return;
    }
    default:
      if (op >= 40 && op <= 62) {
        skipMemArg(r);
        return;
      }
      throw new Error("不认识的指令 0x" + op.toString(16));
  }
}
function scanExits(b, entry, end) {
  const last = end - 1;
  if (end - entry > MAX_SCAN_BODY) return { exits: [last], partial: true };
  const r = new R(b, entry, end);
  const exits = [];
  let depth = 0;
  try {
    while (r.p < end) {
      const at = r.p;
      const op = r.byte();
      if (op === 11) {
        if (depth === 0) {
          exits.push(at);
          return { exits, partial: at !== last };
        }
        depth--;
        continue;
      }
      if (op === 24) {
        depth--;
        r.u32();
        continue;
      }
      if (op === 2 || op === 3 || op === 4 || op === 6) depth++;
      if (op === 31) {
        depth++;
        skipBlockType(r);
        const n = r.vec();
        for (let i = 0; i < n; i++) {
          const k = r.byte();
          if (k < 2) r.u32();
          r.u32();
        }
        continue;
      }
      if (op === 15) exits.push(at);
      skipImmediates(r, op);
    }
  } catch {
  }
  return { exits: [last], partial: true };
}
const readModule = (bytes) => parseModule(bytes);
function parseModule(b) {
  if (b.length < 8 || b[0] !== 0 || b[1] !== 97 || b[2] !== 115 || b[3] !== 109) throw new Error("不是 WASM 模块（开头不是 \\0asm）");
  const out = { types: [], funcType: [], imported: 0, exports: [], bodies: [], importNames: [], data: [], elems: [], elemAt: [], importList: [], memory: null, globals: [], start: null, tables: [] };
  const r = new R(b, 8);
  while (r.p < b.length) {
    const id = r.byte();
    const size2 = r.u32();
    const start = r.p;
    const end = start + size2;
    if (end > b.length) throw new Error("段越界");
    const s = new R(b, start, end);
    if (id === 1) {
      const n = s.vec();
      for (let i = 0; i < n; i++) {
        const form = s.byte();
        if (form !== 96) {
          out.types.push({ params: [], results: [] });
          break;
        }
        const params = Array.from({ length: s.vec() }, () => valType(s.byte()));
        const results = Array.from({ length: s.vec() }, () => valType(s.byte()));
        out.types.push({ params, results });
      }
    } else if (id === 2) {
      const n = s.vec();
      for (let i = 0; i < n; i++) {
        const from = s.name(), nm = s.name();
        const k = s.byte();
        if (k === 0) {
          out.funcType.push(s.u32());
          out.imported++;
          out.importNames.push(nm);
          out.importList.push({ module: from, name: nm });
        } else if (k === 1) {
          const type = valType(s.byte());
          out.tables.push({ type, min: s.limits().min });
        } else if (k === 2) out.memory ??= s.limits();
        else if (k === 3) {
          out.globals.push({ type: valType(s.byte()), value: null });
          s.byte();
        } else if (k === 4) {
          s.byte();
          s.u32();
        } else throw new Error("不认识的导入种类 " + k);
      }
    } else if (id === 3) {
      const n = s.vec();
      for (let i = 0; i < n; i++) out.funcType.push(s.u32());
    } else if (id === 4) {
      try {
        const n = s.vec();
        for (let i = 0; i < n; i++) {
          const type = valType(s.byte());
          if (type !== "funcref" && type !== "externref") break;
          out.tables.push({ type, min: s.limits().min });
        }
      } catch {
      }
    } else if (id === 5) {
      if (s.vec()) out.memory ??= s.limits();
    } else if (id === 6) {
      const n = s.vec();
      for (let i = 0; i < n; i++) {
        const type = valType(s.byte());
        s.byte();
        out.globals.push({ type, value: s.constValue() });
      }
    } else if (id === 8) {
      out.start = s.u32();
    } else if (id === 7) {
      const n = s.vec();
      for (let i = 0; i < n; i++) {
        const name = s.name();
        const k = s.byte();
        const index = s.u32();
        if (k === 0 && out.exports.length < MAX_EXPORTS) out.exports.push({ name, index });
      }
    } else if (id === 9) {
      try {
        const n = s.vec();
        for (let i = 0; i < n; i++) {
          const flag = s.u32(), passive = (flag & 1) === 1, exprs = (flag & 4) === 4;
          if (!passive && flag & 2) s.u32();
          const base = passive ? null : s.constValue();
          if (passive || flag & 2) s.byte();
          const cnt = s.vec(), put = (k, f) => {
            out.elems.push(f);
            if (base !== null) out.elemAt.push({ at: Number(base) + k, f });
          };
          for (let k = 0; k < cnt; k++) {
            if (!exprs) {
              put(k, s.u32());
              continue;
            }
            if (s.b[s.p] === 210) {
              const save = s.p;
              s.p++;
              put(k, s.u32());
              s.p = save;
            }
            s.skipConstExpr();
          }
        }
      } catch {
      }
    } else if (id === 10) {
      const n = s.vec();
      for (let i = 0; i < n; i++) {
        const sz = s.u32();
        const bodyStart = s.p;
        const bodyEnd = bodyStart + sz;
        const locals = [];
        const groups = s.vec();
        for (let g = 0; g < groups; g++) {
          const cnt = s.u32();
          const t = valType(s.byte());
          for (let k = 0; k < cnt && locals.length < 5e4; k++) locals.push(t);
        }
        out.bodies.push({ start: bodyStart, entry: s.p, end: bodyEnd, locals });
        s.p = bodyEnd;
      }
    } else if (id === 11) {
      const n = s.vec();
      for (let i = 0; i < n; i++) {
        const flag = s.u32();
        let address = null;
        if (flag === 0 || flag === 2) {
          if (flag === 2) s.u32();
          if (s.b[s.p] === 65) {
            const save = s.p;
            s.p++;
            const v = Number(s.sleb(32));
            if (s.b[s.p] === 11) {
              s.p++;
              address = v >>> 0;
            } else {
              s.p = save;
              s.skipConstExpr();
            }
          } else s.skipConstExpr();
        } else if (flag !== 1) break;
        const len = s.u32();
        if (s.p + len > end) break;
        out.data.push({ start: s.p, end: s.p + len, address });
        s.p += len;
      }
    }
    r.p = end;
  }
  return out;
}
function exportedFunctions(bytes) {
  const m = parseModule(bytes);
  const out = [];
  for (const e of m.exports) {
    const body = m.bodies[e.index - m.imported];
    if (!body) continue;
    const t = m.types[m.funcType[e.index]] ?? { params: [], results: [] };
    const { exits, partial } = scanExits(bytes, body.entry, body.end);
    out.push({ name: e.name, index: e.index, params: t.params, results: t.results, entry: body.entry, exits, end: body.end, ...partial ? { partial: true } : {} });
  }
  return out;
}
function wasmCallGraph(bytes) {
  const m = parseModule(bytes);
  const callees = [];
  const open = [];
  for (const body of m.bodies) {
    const out = /* @__PURE__ */ new Set();
    let o = false;
    if (body.end - body.entry > MAX_SCAN_BODY) o = true;
    else {
      const r = new R(bytes, body.entry, body.end);
      try {
        while (r.p < body.end) {
          const op = r.byte();
          if (op === 16 || op === 18) {
            out.add(r.u32());
            continue;
          }
          if (op === 17 || op === 19 || op === 20 || op === 21) o = true;
          if (op === 31) {
            skipBlockType(r);
            const n = r.vec();
            for (let i = 0; i < n; i++) {
              const k = r.byte();
              if (k < 2) r.u32();
              r.u32();
            }
            continue;
          }
          skipImmediates(r, op);
        }
      } catch {
        o = true;
      }
    }
    callees.push([...out]);
    open.push(o);
  }
  return { imported: m.imported, importNames: m.importNames, exports: m.exports, callees, open };
}
function scanModule(bytes) {
  const m = parseModule(bytes), sig = (i) => JSON.stringify(m.types[i] ?? i), byType = /* @__PURE__ */ new Map();
  for (const f of new Set(m.elems)) {
    const k = sig(m.funcType[f]), l = byType.get(k);
    if (l) l.push(f);
    else byType.set(k, [f]);
  }
  const bodies = m.bodies.map((body) => {
    const f = { consts: /* @__PURE__ */ new Set(), consts64: /* @__PURE__ */ new Set(), offsets: /* @__PURE__ */ new Set(), xors: /* @__PURE__ */ new Set(), open: false }, calls = /* @__PURE__ */ new Set(), maybe = /* @__PURE__ */ new Set();
    if (body.end - body.entry > MAX_SCAN_BODY) return { ...f, calls: [], maybe: [], open: true };
    const r = new R(bytes, body.entry, body.end);
    let near = null, last = null;
    try {
      while (r.p < body.end) {
        const op = r.byte();
        last = near;
        near = null;
        if (op === 16 || op === 18) calls.add(r.u32());
        else if (op === 17 || op === 19) {
          f.open = true;
          const l = byType.get(sig(r.u32())) ?? [];
          r.u32();
          if (l.length <= 16) for (const x of l) maybe.add(x);
        } else if (op === 65) {
          near = Number(r.sleb(32)) >>> 0;
          f.consts.add(near);
        } else if (op === 66) {
          const v = BigInt.asUintN(64, r.sleb(64));
          near = Number(v & 0xffffffffn);
          f.consts64.add(v);
        } else if (op === 253 && bytes[r.p] === 12) {
          r.p++;
          const v = bytes.subarray(r.p, r.p + 16);
          if (v.every((x) => x === v[0])) {
            near = v[0] * 16843009 >>> 0;
            f.consts.add(near);
          }
          r.p += 16;
        } else if (op >= 40 && op <= 62) {
          const align = r.u32();
          if (align & 64) r.u32();
          f.offsets.add(r.u32());
        } else if (op === 31) {
          skipBlockType(r);
          const n = r.vec();
          for (let i = 0; i < n; i++) {
            const k = r.byte();
            if (k < 2) r.u32();
            r.u32();
          }
        } else {
          if ((op === 115 || op === 133 || op === 253 && bytes[r.p] === 81) && last !== null) f.xors.add(last);
          if (op === 20 || op === 21) f.open = true;
          skipImmediates(r, op);
        }
      }
    } catch {
      f.open = true;
    }
    return { ...f, calls: [...calls], maybe: [...maybe] };
  });
  return { imported: m.imported, exports: m.exports, bodies, data: m.data };
}
function reachedImports(g, from) {
  const imports = /* @__PURE__ */ new Set();
  if (from < g.imported) {
    imports.add(from);
    return { imports, open: false };
  }
  const seen = /* @__PURE__ */ new Set([from]);
  const todo = [from];
  let open = false;
  while (todo.length) {
    const f = todo.pop();
    const i = f - g.imported;
    if (g.open[i]) open = true;
    for (const c of g.callees[i] ?? []) {
      if (c < g.imported) {
        imports.add(c);
        continue;
      }
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(c);
    }
  }
  return { imports, open };
}
function dataHasText(bytes, text, caseless) {
  if (!text || /[^\x20-\x7e]/.test(text)) return false;
  const m = parseModule(bytes);
  const low = (c) => caseless && c >= 65 && c <= 90 ? c + 32 : c;
  const want = Array.from(caseless ? text.toLowerCase() : text, (c) => c.charCodeAt(0));
  for (const d of m.data) {
    for (let i = d.start; i + want.length <= d.end; i++) {
      if (low(bytes[i]) !== want[0]) continue;
      let k = 1;
      while (k < want.length && low(bytes[i + k]) === want[k]) k++;
      if (k === want.length) return true;
    }
  }
  return false;
}
function wasmStringTokens(bytes) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (s) => {
    if (s.length < 3 || s.length > 80 || seen.has(s) || /[^\x20-\x7e]/.test(s)) return;
    seen.add(s);
    out.push(s);
  };
  let mod;
  try {
    mod = parseModule(bytes);
  } catch {
    return out;
  }
  const scan = (run) => {
    for (const mt of run.matchAll(/%[sdvq](?:[-_.:/]%[sdvq])+/g)) add(mt[0]);
    for (const mt of run.matchAll(/[A-Za-z0-9][A-Za-z0-9.-]{2,60}\.[A-Za-z]{2,10}/g)) {
      const raw = mt[0];
      const cleaned = raw.replace(/^[0-9a-f]+/, "");
      const forms = cleaned !== raw && cleaned.length >= 4 ? [raw, cleaned] : [raw];
      for (const form of forms) {
        add(form);
        const host = form.split(".")[0];
        if (host.length >= 3 && /^[a-z][a-z0-9_-]*$/i.test(host)) add(host);
      }
    }
  };
  for (const d of mod.data) {
    let run = "";
    const flush = () => {
      if (run.length >= 4) scan(run);
      run = "";
    };
    for (let i = d.start; i < d.end; i++) {
      const c = bytes[i];
      if (c >= 32 && c <= 126) run += String.fromCharCode(c);
      else flush();
    }
    flush();
  }
  return out.slice(0, 160);
}
const BIN32 = {
  106: "add",
  107: "sub",
  108: "mul",
  109: "div_s",
  110: "div_u",
  111: "rem_s",
  112: "rem_u",
  113: "and",
  114: "or",
  115: "xor",
  116: "shl",
  117: "shr_s",
  118: "shr_u",
  119: "rotl",
  120: "rotr"
};
const CMP = ["eq", "ne", "lt_s", "lt_u", "gt_s", "gt_u", "le_s", "le_u", "ge_s", "ge_u"];
const MAX_NODES = 200;
function size(e) {
  switch (e.k) {
    case "param":
    case "const":
      return 1;
    case "un":
      return 1 + size(e.a);
    case "bin":
      return 1 + size(e.a) + size(e.b);
    case "sel":
      return 1 + size(e.c) + size(e.a) + size(e.b);
  }
}
function functionExpr(bytes, f) {
  if (f.results.length !== 1 || f.results[0] !== "i32" && f.results[0] !== "i64") return { why: f.results.length ? "返回的不是整数" : "没有返回值" };
  if (f.params.some((p) => p !== "i32" && p !== "i64")) return { why: "参数里有不是整数的" };
  const m = parseModule(bytes);
  const body = m.bodies[f.index - m.imported];
  if (!body) return { why: "没有函数体" };
  if (body.end - body.entry > 4096) return { why: "函数体太长" };
  if (body.locals.some((t) => t !== "i32" && t !== "i64")) return { why: "局部变量里有不是整数的" };
  const types = [...f.params, ...body.locals];
  const env = types.map((t, i) => i < f.params.length ? { k: "param", i, t } : { k: "const", v: 0n, t });
  const stack = [];
  const r = new R(bytes, body.entry, body.end);
  const pop = () => {
    const x = stack.pop();
    if (!x) throw new Error("栈空了");
    return x;
  };
  const push = (e) => {
    if (size(e) > MAX_NODES) throw new Error("算式太长");
    stack.push(e);
  };
  try {
    while (r.p < body.end) {
      const op = r.byte();
      if (op === 11 || op === 15) {
        if (op === 11 && r.p !== body.end) return { why: "有分支或循环" };
        const res = pop();
        return { expr: res };
      }
      if (op === 1) continue;
      if (op === 26) {
        pop();
        continue;
      }
      if (op === 27) {
        const c = pop();
        const b = pop();
        const a = pop();
        push({ k: "sel", c, a, b, t: a.t });
        continue;
      }
      if (op === 32) {
        const i = r.u32();
        const e = env[i];
        if (!e) return { why: "读了不存在的局部变量" };
        push(e);
        continue;
      }
      if (op === 33 || op === 34) {
        const i = r.u32();
        if (i >= env.length) return { why: "写了不存在的局部变量" };
        const v = pop();
        env[i] = v;
        if (op === 34) push(v);
        continue;
      }
      if (op === 65) {
        push({ k: "const", v: r.sleb(32), t: "i32" });
        continue;
      }
      if (op === 66) {
        push({ k: "const", v: r.sleb(64), t: "i64" });
        continue;
      }
      if (op === 69 || op === 80) {
        push({ k: "un", op: "eqz", a: pop(), t: "i32" });
        continue;
      }
      if (op >= 70 && op <= 79) {
        const b = pop();
        const a = pop();
        push({ k: "bin", op: CMP[op - 70], a, b, t: "i32" });
        continue;
      }
      if (op >= 81 && op <= 90) {
        const b = pop();
        const a = pop();
        push({ k: "bin", op: CMP[op - 81], a, b, t: "i32" });
        continue;
      }
      if (op >= 103 && op <= 105) {
        push({ k: "un", op: ["clz", "ctz", "popcnt"][op - 103], a: pop(), t: "i32" });
        continue;
      }
      if (op >= 106 && op <= 120) {
        const b = pop();
        const a = pop();
        push({ k: "bin", op: BIN32[op], a, b, t: "i32" });
        continue;
      }
      if (op >= 121 && op <= 123) {
        push({ k: "un", op: ["clz", "ctz", "popcnt"][op - 121], a: pop(), t: "i64" });
        continue;
      }
      if (op >= 124 && op <= 138) {
        const b = pop();
        const a = pop();
        push({ k: "bin", op: BIN32[op - 124 + 106], a, b, t: "i64" });
        continue;
      }
      if (op === 167) {
        push({ k: "un", op: "wrap", a: pop(), t: "i32" });
        continue;
      }
      if (op === 172 || op === 173) {
        push({ k: "un", op: op === 172 ? "extend_s" : "extend_u", a: pop(), t: "i64" });
        continue;
      }
      if (op >= 192 && op <= 196) {
        const a = pop();
        push({ k: "un", op: ["extend8_s", "extend16_s", "extend8_s", "extend16_s", "extend32_s"][op - 192], a, t: op <= 193 ? "i32" : "i64" });
        continue;
      }
      if (op === 2 || op === 3 || op === 4 || op === 5 || op === 12 || op === 13 || op === 14) return { why: "有分支或循环" };
      if (op === 16 || op === 17 || op === 18 || op === 19 || op === 20 || op === 21) return { why: "调用了别的函数" };
      if (op >= 40 && op <= 64 || op === 252) return { why: "读写内存" };
      if (op === 35 || op === 36) return { why: "用了全局变量" };
      if (op >= 67 && op <= 68 || op >= 91 && op <= 102 || op >= 139 && op <= 191) return { why: "有浮点运算" };
      return { why: "有不认识的指令 0x" + op.toString(16) };
    }
  } catch (e) {
    return { why: String(e?.message ?? e) };
  }
  return { why: "函数体没有结束" };
}
const bitsOf = (t) => t === "i32" ? 32 : 64;
const wrapTo = (t, v) => BigInt.asIntN(bitsOf(t), v);
const unsigned = (t, v) => BigInt.asUintN(bitsOf(t), v);
function evalExpr(e, args) {
  switch (e.k) {
    case "param":
      return wrapTo(e.t, args[e.i] ?? 0n);
    case "const":
      return wrapTo(e.t, e.v);
    case "sel":
      return evalExpr(e.c, args) !== 0n ? evalExpr(e.a, args) : evalExpr(e.b, args);
    case "un": {
      const a = evalExpr(e.a, args);
      const at = e.a.t;
      const n = bitsOf(at);
      switch (e.op) {
        case "eqz":
          return a === 0n ? 1n : 0n;
        case "clz": {
          const u = unsigned(at, a);
          let k = 0;
          for (let i = n - 1; i >= 0 && !(u >> BigInt(i) & 1n); i--) k++;
          return BigInt(k);
        }
        case "ctz": {
          const u = unsigned(at, a);
          let k = 0;
          for (let i = 0; i < n && !(u >> BigInt(i) & 1n); i++) k++;
          return BigInt(k);
        }
        case "popcnt": {
          let u = unsigned(at, a), k = 0n;
          while (u) {
            k += u & 1n;
            u >>= 1n;
          }
          return k;
        }
        case "wrap":
          return BigInt.asIntN(32, a);
        case "extend_s":
          return BigInt.asIntN(32, a);
        case "extend_u":
          return BigInt.asUintN(32, a);
        case "extend8_s":
          return wrapTo(e.t, BigInt.asIntN(8, a));
        case "extend16_s":
          return wrapTo(e.t, BigInt.asIntN(16, a));
        case "extend32_s":
          return wrapTo(e.t, BigInt.asIntN(32, a));
      }
      throw new Error("不认识的运算 " + e.op);
    }
    case "bin": {
      const a = evalExpr(e.a, args), b = evalExpr(e.b, args);
      const t = e.a.t;
      const n = bitsOf(t);
      const sh = BigInt(Number(unsigned(t, b) % BigInt(n)));
      const ua = unsigned(t, a), ub = unsigned(t, b);
      switch (e.op) {
        case "add":
          return wrapTo(t, a + b);
        case "sub":
          return wrapTo(t, a - b);
        case "mul":
          return wrapTo(t, a * b);
        case "div_s":
          if (b === 0n) throw new Error("除以 0");
          if (a === -(1n << BigInt(n - 1)) && b === -1n) throw new Error("除法溢出");
          return wrapTo(t, a / b);
        case "div_u":
          if (b === 0n) throw new Error("除以 0");
          return wrapTo(t, ua / ub);
        case "rem_s":
          if (b === 0n) throw new Error("除以 0");
          return wrapTo(t, a % b);
        case "rem_u":
          if (b === 0n) throw new Error("除以 0");
          return wrapTo(t, ua % ub);
        case "and":
          return wrapTo(t, a & b);
        case "or":
          return wrapTo(t, a | b);
        case "xor":
          return wrapTo(t, a ^ b);
        case "shl":
          return wrapTo(t, a << sh);
        case "shr_s":
          return wrapTo(t, a >> sh);
        case "shr_u":
          return wrapTo(t, ua >> sh);
        case "rotl":
          return wrapTo(t, ua << sh | ua >> (BigInt(n) - sh) % BigInt(n));
        case "rotr":
          return wrapTo(t, ua >> sh | ua << (BigInt(n) - sh) % BigInt(n));
        case "eq":
          return a === b ? 1n : 0n;
        case "ne":
          return a !== b ? 1n : 0n;
        case "lt_s":
          return a < b ? 1n : 0n;
        case "lt_u":
          return ua < ub ? 1n : 0n;
        case "gt_s":
          return a > b ? 1n : 0n;
        case "gt_u":
          return ua > ub ? 1n : 0n;
        case "le_s":
          return a <= b ? 1n : 0n;
        case "le_u":
          return ua <= ub ? 1n : 0n;
        case "ge_s":
          return a >= b ? 1n : 0n;
        case "ge_u":
          return ua >= ub ? 1n : 0n;
      }
      throw new Error("不认识的运算 " + e.op);
    }
  }
}
const SYM = {
  add: ["+", 9],
  sub: ["-", 9],
  mul: ["*", 10],
  div_s: ["/", 10],
  div_u: ["/", 10],
  rem_s: ["%", 10],
  rem_u: ["%", 10],
  and: ["&", 5],
  or: ["|", 3],
  xor: ["^", 4],
  shl: ["<<", 8],
  shr_s: [">>", 8],
  shr_u: [">>>", 8],
  eq: ["==", 6],
  ne: ["!=", 6],
  lt_s: ["<", 7],
  lt_u: ["<", 7],
  gt_s: [">", 7],
  gt_u: [">", 7],
  le_s: ["<=", 7],
  le_u: ["<=", 7],
  ge_s: [">=", 7],
  ge_u: [">=", 7]
};
const UNSIGNED = /* @__PURE__ */ new Set(["div_u", "rem_u", "lt_u", "gt_u", "le_u", "ge_u"]);
function exprText(e, names) {
  const notes = /* @__PURE__ */ new Set();
  const go = (x, outer, right) => {
    switch (x.k) {
      case "param":
        return names[x.i] ?? "参数 " + (x.i + 1);
      case "const":
        return String(x.v);
      case "sel":
        return wrapIf("(" + go(x.c, 0, false) + " ? " + go(x.a, 0, false) + " : " + go(x.b, 0, false) + ")", false);
      case "un": {
        if (x.op === "eqz") return wrapIf(go(x.a, 6, false) + " == 0", 6 < outer || right && 6 === outer);
        if (x.op === "wrap") {
          notes.add("wrap32：只留低 32 位");
          return "wrap32(" + go(x.a, 0, false) + ")";
        }
        if (x.op === "extend_s" || x.op === "extend_u") {
          if (x.op === "extend_u") notes.add("当作无符号数");
          return go(x.a, outer, right);
        }
        notes.add(x.op + "：WASM 的同名运算");
        return x.op + "(" + go(x.a, 0, false) + ")";
      }
      case "bin": {
        if (x.op === "rotl" || x.op === "rotr") {
          notes.add(x.op + "：循环" + (x.op === "rotl" ? "左" : "右") + "移");
          return x.op + "(" + go(x.a, 0, false) + ", " + go(x.b, 0, false) + ")";
        }
        const [sym, prec] = SYM[x.op];
        if (x.op === "div_s" || x.op === "div_u") notes.add("/ 是整数除法，舍去小数部分");
        if (UNSIGNED.has(x.op)) notes.add("按无符号数算");
        return wrapIf(go(x.a, prec, false) + " " + sym + " " + go(x.b, prec, true), prec < outer || right && prec === outer);
      }
    }
  };
  const wrapIf = (s, yes) => yes ? "(" + s + ")" : s;
  const text = go(e, 0, false);
  if (hasArith(e)) notes.add("按 " + (e.t === "i64" ? 64 : 32) + " 位整数算，超出时回绕");
  return { text, notes: [...notes] };
}
function hasArith(e) {
  if (e.k === "bin") return ["add", "sub", "mul", "shl"].includes(e.op) || hasArith(e.a) || hasArith(e.b);
  if (e.k === "un") return hasArith(e.a);
  if (e.k === "sel") return hasArith(e.a) || hasArith(e.b);
  return false;
}
function exprJs(e, names) {
  if (uses64(e)) return null;
  const exact = (x) => {
    switch (x.k) {
      case "param":
        return names[x.i];
      case "const":
        return String(x.v);
      case "sel":
        return "(" + truthy(x.c) + " ? " + exact(x.a) + " : " + exact(x.b) + ")";
      case "un":
        if (x.op === "eqz") return "+(" + p(exact(x.a)) + " === 0)";
        if (x.op === "clz") return "Math.clz32(" + exact(x.a) + ")";
        if (x.op === "ctz") return "(" + p(exact(x.a)) + " === 0 ? 32 : 31 - Math.clz32(" + p(exact(x.a)) + " & -" + p(exact(x.a)) + "))";
        if (x.op === "popcnt") return "popcnt32(" + exact(x.a) + ")";
        if (x.op === "extend8_s") return "(" + p(exact(x.a)) + " << 24 >> 24)";
        if (x.op === "extend16_s") return "(" + p(exact(x.a)) + " << 16 >> 16)";
        return "null";
      case "bin": {
        if (x.op === "add" || x.op === "sub") return "(" + sum(x) + ") | 0";
        const a = p(exact(x.a)), b = p(exact(x.b));
        const ua = "(" + a + " >>> 0)", ub = "(" + b + " >>> 0)";
        switch (x.op) {
          case "mul":
            return "Math.imul(" + exact(x.a) + ", " + exact(x.b) + ")";
          case "div_s":
            return "(" + a + " / " + b + " | 0)";
          case "div_u":
            return "(" + ua + " / " + ub + " | 0)";
          case "rem_s":
            return "(" + a + " % " + b + " | 0)";
          case "rem_u":
            return "(" + ua + " % " + ub + " | 0)";
          case "and":
            return "(" + a + " & " + b + ")";
          case "or":
            return "(" + a + " | " + b + ")";
          case "xor":
            return "(" + a + " ^ " + b + ")";
          case "shl":
            return "(" + a + " << " + b + ")";
          case "shr_s":
            return "(" + a + " >> " + b + ")";
          case "shr_u":
            return "(" + a + " >>> " + b + " | 0)";
          case "rotl":
            return "(" + a + " << (" + b + " & 31) | " + a + " >>> (32 - (" + b + " & 31)))";
          case "rotr":
            return "(" + a + " >>> (" + b + " & 31) | " + a + " << (32 - (" + b + " & 31)))";
          case "eq":
            return "+(" + a + " === " + b + ")";
          case "ne":
            return "+(" + a + " !== " + b + ")";
          case "lt_s":
            return "+(" + a + " < " + b + ")";
          case "gt_s":
            return "+(" + a + " > " + b + ")";
          case "le_s":
            return "+(" + a + " <= " + b + ")";
          case "ge_s":
            return "+(" + a + " >= " + b + ")";
          case "lt_u":
            return "+(" + ua + " < " + ub + ")";
          case "gt_u":
            return "+(" + ua + " > " + ub + ")";
          case "le_u":
            return "+(" + ua + " <= " + ub + ")";
          case "ge_u":
            return "+(" + ua + " >= " + ub + ")";
        }
        return "null";
      }
    }
  };
  const sum = (x) => {
    if (x.k === "bin" && (x.op === "add" || x.op === "sub")) {
      const right = x.b.k === "bin" && (x.b.op === "add" || x.b.op === "sub") ? "(" + sum(x.b) + ")" : term(x.b);
      return sum(x.a) + " " + (x.op === "add" ? "+" : "-") + " " + right;
    }
    return term(x);
  };
  const term = (x) => x.k === "param" ? names[x.i] : x.k === "const" ? x.v < 0n ? "(" + x.v + ")" : String(x.v) : p(exact(x));
  const truthy = (x) => p(exact(x)) + " !== 0";
  const p = (s) => /^[\w$.]+$/.test(s) || /^\(.*\)$/.test(s) && balanced(s.slice(1, -1)) ? s : "(" + s + ")";
  const code = exact(e);
  if (code.includes("null")) return null;
  return code;
}
function functionJs(name, e, names) {
  const body = exprJs(e, names);
  if (body === null) return null;
  const fn = /^[A-Za-z_$][\w$]*$/.test(name) ? name : "wasmExport";
  const used = names.filter((_, i) => mentions(e, i));
  return "function " + fn + "(" + names.join(", ") + ") {\n" + (used.length ? "  " + used.map((n) => n + " |= 0;").join(" ") + "\n" : "") + (body.includes("popcnt32(") ? "  const popcnt32 = (x) => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };\n" : "") + "  return " + body + ";\n}";
}
function mentions(e, i) {
  switch (e.k) {
    case "param":
      return e.i === i;
    case "const":
      return false;
    case "un":
      return mentions(e.a, i);
    case "bin":
      return mentions(e.a, i) || mentions(e.b, i);
    case "sel":
      return mentions(e.c, i) || mentions(e.a, i) || mentions(e.b, i);
  }
}
function balanced(s) {
  let d = 0;
  for (const ch of s) {
    if (ch === "(") d++;
    else if (ch === ")") {
      d--;
      if (d < 0) return false;
    }
  }
  return d === 0;
}
function uses64(e) {
  if (e.t === "i64") return true;
  if (e.k === "un") return e.a.t === "i64" || uses64(e.a);
  if (e.k === "bin") return e.a.t === "i64" || uses64(e.a) || uses64(e.b);
  if (e.k === "sel") return uses64(e.c) || uses64(e.a) || uses64(e.b);
  return false;
}
export {
  rangeCondition as $,
  base64ToBytes as A,
  untag as B,
  heldBefore as C,
  stopsBefore as D,
  setCookieExpiry as E,
  targetKey as F,
  Tagger as G,
  FN_SOURCE_MAX as H,
  ENTRY_READER as I,
  resultExpression as J,
  readerExpression as K,
  samePlace as L,
  MESSAGE_CHARS_MAX as M,
  NO_RESULT as N,
  readText as O,
  readJsonOf as P,
  callersOf as Q,
  nativeName as R,
  SseParser as S,
  TOTAL_CHARS as T,
  CallFinisher as U,
  exportedFunctions as V,
  WasmLeftovers as W,
  wasmBytesKey as X,
  msTimestampNear as Y,
  isBinaryString as Z,
  dispatchExpression as _,
  WASM_RUNTIME as a,
  scanModule as a0,
  readModule as a1,
  R as a2,
  skipBlockType as a3,
  decodeOnly as a4,
  knownBinaryFormat as a5,
  latin1Bytes as a6,
  binaryFacts as a7,
  reachedImports as a8,
  heldPulled as a9,
  secretHeaders as aA,
  pickSamples as aB,
  notWhole as aC,
  defaultPath as aD,
  setCookieAttrs as aE,
  isDeletion as aF,
  SAMPLE_MAX as aG,
  msTimestampParam as aH,
  utf8Text as aI,
  sourcesFromPage as aJ,
  encodingFacts as aK,
  PAGE_SECRETS_FN as aL,
  utf8TextOf as aM,
  legacyTextOf as aN,
  hexDump as aO,
  functionExpr as aP,
  evalExpr as aQ,
  exprText as aR,
  functionJs as aS,
  messagePreview as aT,
  searchCipher as aa,
  keyMaterial as ab,
  cipherName as ac,
  responseIsJson as ad,
  copyHeaders as ae,
  bytesArgCode as af,
  bytesString as ag,
  describeHit as ah,
  plainId as ai,
  wasmStringTokens as aj,
  MessageStore as ak,
  messageShape as al,
  messageParts as am,
  cipherStart as an,
  expiryText as ao,
  valueLifecycle as ap,
  sharedBlock as aq,
  neverChanged as ar,
  dataHasText as as,
  wasmCallGraph as at,
  hexOfBytes as au,
  socketPython as av,
  pythonCode as aw,
  fetchCode as ax,
  rmScriptSrcs as ay,
  htmlTags as az,
  wasmFrameUrl as b,
  wasmModuleName as c,
  wasmPauseAt as d,
  isWasmFrame as e,
  wasmMemory as f,
  wasmParams as g,
  wasmInputs as h,
  isRust as i,
  wasmStackTop as j,
  wasmOutput as k,
  longText as l,
  mayGive as m,
  noHits as n,
  onlyIn as o,
  pageOrigin as p,
  targetNo as q,
  isJsonType as r,
  sameLong as s,
  tagOf as t,
  sampleOf as u,
  observedRequest as v,
  wasmBreakpoints as w,
  noHash as x,
  riverPage as y,
  parseSetCookie as z
};
