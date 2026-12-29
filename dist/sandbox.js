import { _ as _traverse, l as libExports, a as analyzeCallDeterminism, i as isStaticValue, t as traverse$3, r as rec, g as generate, b as traverseWhere, s as someNode, d as detectCryptoConstants, p as parseCode, f as freshScopes, w as walk$1, c as rotationTarget, e as generateCode, h as computeScriptHash, j as getScriptAst, k as findCallPathsAt, m as replacementParentProblem, n as literalTextOf, o as libExports$1, q as evalStringInfo, u as reflectiveIn, v as arrayTableReads, x as itemMayYield, y as memberName, z as isDirectEvalCall, A as trackScopes, B as annotateEvalStrings, C as attachEvalAnnotations, D as writtenGlobals, E as readsFreeGlobal, F as detectInterpreters, G as applySemanticNames, H as fieldValueText, I as addLineNote, J as findingNote, K as interpreterNote, L as handlerNote, M as handlerKindText, N as kindCounts, O as hashCandidates, S as STANDARD_VECTORS, P as generateCodeWithLineOrigins, Q as moveNotesToLineEndMapped, R as aliasPairKey, T as chunkStates } from "./chunks/hash-utils-DLcWt2_6.js";
import "./chunks/__vite-browser-external-BfNxeoo2.js";
const traverse$2 = typeof _traverse === "function" ? _traverse : _traverse.default;
function detectDecoders(ast, code) {
  const decoders = [];
  const stringArrays = /* @__PURE__ */ new Map();
  for (const node of ast.program.body) {
    if (libExports.isVariableDeclaration(node) && node.declarations.length === 1) {
      const decl = node.declarations[0];
      if (libExports.isIdentifier(decl.id) && libExports.isArrayExpression(decl.init) && decl.init.elements.length >= 5 && decl.init.elements.every((e) => libExports.isStringLiteral(e))) {
        stringArrays.set(decl.id.name, {
          node,
          elements: decl.init.elements.map((e) => e.value)
        });
      }
    }
    if (libExports.isFunctionDeclaration(node) && node.id && node.body.body.length >= 1) {
      const lastStmt = node.body.body[node.body.body.length - 1];
      if (libExports.isReturnStatement(lastStmt) && libExports.isArrayExpression(lastStmt.argument) && lastStmt.argument.elements.length >= 5 && lastStmt.argument.elements.every((e) => libExports.isStringLiteral(e))) {
        stringArrays.set(node.id.name, {
          node,
          elements: lastStmt.argument.elements.map((e) => e.value)
        });
      }
    }
  }
  if (stringArrays.size === 0) return decoders;
  for (const [arrayName, arrayInfo] of stringArrays) {
    let rotateNode = null;
    let decoderNode = null;
    let decoderName = null;
    for (const node of ast.program.body) {
      if (node === arrayInfo.node) continue;
      if (libExports.isExpressionStatement(node) && libExports.isCallExpression(node.expression) && libExports.isFunctionExpression(node.expression.callee)) {
        const src = code.slice(node.start, node.end);
        if (src.includes("push") && src.includes("shift") && src.includes(arrayName)) {
          rotateNode = node;
          continue;
        }
      }
      if (libExports.isFunctionDeclaration(node) && node.id) {
        const src = code.slice(node.start, node.end);
        if (src.includes(arrayName) && node.params.length >= 1) {
          decoderNode = node;
          decoderName = node.id.name;
          break;
        }
      }
      if (libExports.isVariableDeclaration(node) && node.declarations.length === 1 && libExports.isIdentifier(node.declarations[0].id) && libExports.isFunctionExpression(node.declarations[0].init)) {
        const src = code.slice(node.start, node.end);
        if (src.includes(arrayName) && node.declarations[0].init.params.length >= 1) {
          decoderNode = node;
          decoderName = node.declarations[0].id.name;
          break;
        }
      }
    }
    if (!decoderName || !decoderNode) continue;
    const snippets = [];
    snippets.push(code.slice(arrayInfo.node.start, arrayInfo.node.end));
    if (rotateNode) snippets.push(code.slice(rotateNode.start, rotateNode.end));
    snippets.push(code.slice(decoderNode.start, decoderNode.end));
    const decoderSrc = code.slice(decoderNode.start, decoderNode.end);
    let algorithm = "unknown";
    if (decoderSrc.includes("atob") || decoderSrc.includes("charAt")) {
      algorithm = decoderSrc.includes("% 256") || decoderSrc.includes("charCodeAt") ? "rc4" : "base64";
    } else if (!decoderSrc.includes("atob") && !decoderSrc.includes("escape")) {
      algorithm = "none";
    }
    decoders.push({
      name: decoderName,
      arrayName,
      arrayNode: arrayInfo.node,
      rotateNode,
      decoderNode,
      decoderSource: snippets.join("\n"),
      algorithm
    });
  }
  return decoders;
}
async function buildDecoderMappings(decoder, ast, code, options) {
  const mappings = {};
  if (!options.sandboxEval) return mappings;
  const calls2 = /* @__PURE__ */ new Map();
  traverse$2(ast, {
    CallExpression(path) {
      const callee = path.node.callee;
      if (!libExports.isIdentifier(callee) || callee.name !== decoder.name) return;
      const args = path.node.arguments;
      const staticArgs = [];
      let allStatic = true;
      for (const arg of args) {
        if (libExports.isNumericLiteral(arg)) {
          staticArgs.push(arg.value);
        } else if (libExports.isStringLiteral(arg)) {
          staticArgs.push(arg.value);
        } else if (libExports.isUnaryExpression(arg, { operator: "-" }) && libExports.isNumericLiteral(arg.argument)) {
          staticArgs.push(-arg.argument.value);
        } else {
          allStatic = false;
          break;
        }
      }
      if (!allStatic || staticArgs.length === 0) return;
      const callText = code.slice(path.node.start, path.node.end);
      calls2.set(callText, { args: staticArgs });
    }
  });
  if (calls2.size === 0) return mappings;
  const entries = [...calls2.entries()];
  const batchSize = 200;
  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize);
    const evalLines = batch.map(([, { args }], idx) => {
      const argsStr = args.map((a) => typeof a === "string" ? JSON.stringify(a) : String(a)).join(",");
      return `try{__r[${idx}]=${decoder.name}(${argsStr})}catch(e){__r[${idx}]=null}`;
    });
    const evalCode = decoder.decoderSource + `
var __r=[];
` + evalLines.join(";\n") + `;
__r`;
    try {
      const results = await options.sandboxEval(evalCode);
      if (!Array.isArray(results)) continue;
      for (let j = 0; j < batch.length && j < results.length; j++) {
        const [callText] = batch[j];
        const val = results[j];
        if (typeof val === "string") {
          mappings[callText] = {
            callText,
            value: val,
            type: "string",
            confidence: "confirmed",
            source: "sandbox-eval"
          };
        } else if (typeof val === "number") {
          mappings[callText] = {
            callText,
            value: val,
            type: "number",
            confidence: "confirmed",
            source: "sandbox-eval"
          };
        }
      }
    } catch {
    }
  }
  return mappings;
}
const traverse$1 = typeof _traverse === "function" ? _traverse : _traverse.default;
function transformCalls(ast, code, decoders, mappings) {
  const transforms = [];
  let resolved = 0;
  let skipped = 0;
  traverse$1(ast, {
    CallExpression(path) {
      const callee = path.node.callee;
      if (!libExports.isIdentifier(callee)) return;
      const callText = code.slice(path.node.start, path.node.end);
      const mapping = mappings[callText];
      const isDecoderCall = decoders.some((d) => d.name === callee.name);
      if (!isDecoderCall && !mapping) return;
      if (isDecoderCall) {
        const result = analyzeCallDeterminism(path, decoders);
        if (!result.deterministic) {
          skipped++;
          return;
        }
      } else if (!path.node.arguments.every((a) => isStaticValue(a))) {
        return;
      }
      if (!mapping) {
        skipped++;
        return;
      }
      let replacement;
      switch (mapping.type) {
        case "string":
          replacement = libExports.stringLiteral(mapping.value);
          break;
        case "number":
          replacement = libExports.numericLiteral(mapping.value);
          break;
        case "boolean":
          replacement = libExports.booleanLiteral(mapping.value);
          break;
        default:
          skipped++;
          return;
      }
      const loc = path.node.loc?.start;
      transforms.push({
        line: loc?.line ?? 0,
        column: loc?.column ?? 0,
        original: callText,
        replaced: mapping.type === "string" ? JSON.stringify(mapping.value) : String(mapping.value),
        source: mapping.source
      });
      path.replaceWith(replacement);
      resolved++;
    }
  });
  return { transforms, resolved, skipped };
}
const traverse = typeof _traverse === "function" ? _traverse : _traverse.default;
const RESERVED$2 = /* @__PURE__ */ new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield"
]);
const VALID_IDENT$1 = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
function transformComputedToStatic(ast) {
  const transforms = [];
  let count = 0;
  traverse(ast, {
    MemberExpression(path) {
      if (!path.node.computed) return;
      const prop = path.node.property;
      if (!libExports.isStringLiteral(prop)) return;
      if (!VALID_IDENT$1.test(prop.value)) return;
      if (RESERVED$2.has(prop.value)) return;
      const loc = path.node.loc?.start;
      transforms.push({
        line: loc?.line ?? 0,
        column: loc?.column ?? 0,
        original: `["${prop.value}"]`,
        replaced: `.${prop.value}`,
        source: "static-decoder"
      });
      path.node.computed = false;
      path.node.property = libExports.identifier(prop.value);
      count++;
    }
  });
  return { transforms, count };
}
function usesThis$1(node) {
  if (libExports.isThisExpression(node)) return true;
  for (const key of libExports.VISITOR_KEYS[node.type] || []) {
    const value = node[key];
    if (value === null || value === void 0) continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === "object" && usesThis$1(child)) return true;
      }
    } else if (value && typeof value === "object") {
      if (usesThis$1(value)) return true;
    }
  }
  return false;
}
function inlineProxyFunctions(ast) {
  const transforms = [];
  let count = 0;
  const proxies = /* @__PURE__ */ new Map();
  function analyzeProxy(name, params, body) {
    if (body.body.length !== 1) return;
    const stmt = body.body[0];
    if (!libExports.isReturnStatement(stmt) || !stmt.argument) return;
    if (!params.every((p) => libExports.isIdentifier(p))) return;
    const paramNames = params.map((p) => p.name);
    const ret = stmt.argument;
    const hasThis = usesThis$1(body);
    if (libExports.isBinaryExpression(ret) || libExports.isLogicalExpression(ret)) {
      if (libExports.isIdentifier(ret.left) && libExports.isIdentifier(ret.right) && paramNames.includes(ret.left.name) && paramNames.includes(ret.right.name)) {
        if (hasThis) return;
        proxies.set(name, {
          type: libExports.isBinaryExpression(ret) ? "binary" : "logical",
          operator: ret.operator,
          paramCount: paramNames.length
        });
      }
      return;
    }
    if (libExports.isIdentifier(ret) && paramNames.length === 1 && ret.name === paramNames[0]) {
      if (hasThis) return;
      proxies.set(name, { type: "identity", paramCount: 1 });
      return;
    }
    if (libExports.isUnaryExpression(ret) && paramNames.length === 1 && libExports.isIdentifier(ret.argument) && ret.argument.name === paramNames[0]) {
      if (hasThis) return;
      proxies.set(name, { type: "unary", operator: ret.operator, paramCount: 1 });
      return;
    }
    if (libExports.isCallExpression(ret) && libExports.isIdentifier(ret.callee) && paramNames.includes(ret.callee.name)) {
      if (hasThis) return;
      proxies.set(name, { type: "call", paramCount: paramNames.length, usesThis: false });
      return;
    }
    if (libExports.isCallExpression(ret) && libExports.isMemberExpression(ret.callee)) {
      const argsValid = ret.arguments.every(
        (a) => libExports.isIdentifier(a) && paramNames.includes(a.name)
      );
      if (!argsValid) return;
      if (hasThis) return;
      proxies.set(name, {
        type: "member-call",
        paramCount: paramNames.length,
        targetIsMethod: true
        // 标记目标是方法调用
      });
      return;
    }
  }
  traverse(ast, {
    VariableDeclarator(path) {
      if (!libExports.isIdentifier(path.node.id)) return;
      const init = path.node.init;
      if (!libExports.isFunctionExpression(init)) return;
      analyzeProxy(path.node.id.name, init.params, init.body);
    },
    FunctionDeclaration(path) {
      if (!path.node.id) return;
      analyzeProxy(path.node.id.name, path.node.params, path.node.body);
    }
  });
  if (proxies.size === 0) return { transforms, count };
  const inlinedNames = /* @__PURE__ */ new Set();
  traverse(ast, {
    CallExpression(path) {
      if (!libExports.isIdentifier(path.node.callee)) return;
      const fnName = path.node.callee.name;
      const info = proxies.get(fnName);
      if (!info) return;
      const args = path.node.arguments;
      if (args.some((a) => libExports.isSpreadElement(a))) return;
      const loc = path.node.loc?.start;
      if ((info.type === "binary" || info.type === "logical") && args.length >= 2) {
        const newNode = info.type === "binary" ? libExports.binaryExpression(info.operator, args[0], args[1]) : libExports.logicalExpression(info.operator, args[0], args[1]);
        transforms.push({
          line: loc?.line ?? 0,
          column: loc?.column ?? 0,
          original: `${fnName}(...)`,
          replaced: `... ${info.operator} ...`,
          source: "ast-transform"
        });
        path.replaceWith(newNode);
        inlinedNames.add(fnName);
        count++;
        return;
      }
      if (info.type === "identity" && args.length === 1) {
        transforms.push({
          line: loc?.line ?? 0,
          column: loc?.column ?? 0,
          original: `${fnName}(x)`,
          replaced: "x",
          source: "ast-transform"
        });
        path.replaceWith(args[0]);
        inlinedNames.add(fnName);
        count++;
        return;
      }
      if (info.type === "unary" && args.length === 1) {
        const newNode = libExports.unaryExpression(info.operator, args[0]);
        transforms.push({
          line: loc?.line ?? 0,
          column: loc?.column ?? 0,
          original: `${fnName}(x)`,
          replaced: `${info.operator}x`,
          source: "ast-transform"
        });
        path.replaceWith(newNode);
        inlinedNames.add(fnName);
        count++;
        return;
      }
      if (info.type === "call") {
        return;
      }
      if (info.type === "member-call") {
        return;
      }
    }
  });
  if (inlinedNames.size > 0) {
    const stillReferenced = /* @__PURE__ */ new Set();
    traverse(ast, {
      Identifier(path) {
        if (!inlinedNames.has(path.node.name)) return;
        if (path.parentPath.isFunctionDeclaration() && path.parentPath.node.id === path.node) return;
        if (path.parentPath.isVariableDeclarator() && path.parentPath.node.id === path.node) return;
        if (path.key === "key" || path.key === "property") return;
        stillReferenced.add(path.node.name);
      }
    });
    traverse(ast, {
      "FunctionDeclaration|VariableDeclarator"(path) {
        let fnName = null;
        if (path.isFunctionDeclaration() && path.node.id) {
          fnName = path.node.id.name;
        } else if (path.isVariableDeclarator() && libExports.isIdentifier(path.node.id)) {
          fnName = path.node.id.name;
        }
        if (!fnName || !inlinedNames.has(fnName)) return;
        if (stillReferenced.has(fnName)) return;
        transforms.push({
          line: path.node.loc?.start?.line ?? 0,
          column: path.node.loc?.start?.column ?? 0,
          original: `function ${fnName}`,
          replaced: "(removed dead proxy)",
          source: "ast-transform"
        });
        if (path.isFunctionDeclaration()) {
          path.remove();
        } else {
          const parent = path.parentPath;
          if (parent.isVariableDeclaration() && parent.node.declarations.length === 1) {
            parent.remove();
          } else {
            path.remove();
          }
        }
        count++;
      }
    });
  }
  return { transforms, count };
}
function inferObjectMappings(ast, manager) {
  const results = [];
  traverse(ast, {
    VariableDeclarator(path) {
      if (!libExports.isIdentifier(path.node.id)) return;
      if (!libExports.isObjectExpression(path.node.init)) return;
      if (path.node.init.properties.length !== 0) return;
      const objName = path.node.id.name;
      if (!/^_0x/.test(objName)) return;
      const binding = path.scope.getBinding(objName);
      if (!binding) return;
      const propMap = {};
      let parentObj = null;
      for (const refPath of binding.referencePaths) {
        const memberPath = refPath.parentPath;
        if (!memberPath || !memberPath.isMemberExpression()) continue;
        const assignPath = memberPath.parentPath;
        if (!assignPath || !assignPath.isAssignmentExpression({ operator: "=" })) continue;
        if (assignPath.node.left !== memberPath.node) continue;
        const prop = memberPath.node.property;
        let propName2 = null;
        if (libExports.isStringLiteral(prop)) {
          propName2 = prop.value;
        } else if (libExports.isIdentifier(prop) && !memberPath.node.computed) {
          propName2 = prop.name;
        }
        if (!propName2) continue;
        const right = assignPath.node.right;
        if (libExports.isMemberExpression(right)) {
          const obj = right.object;
          const rProp = right.property;
          let objStr = null;
          let propStr = null;
          if (libExports.isIdentifier(obj)) objStr = obj.name;
          if (libExports.isStringLiteral(rProp)) propStr = rProp.value;
          else if (libExports.isIdentifier(rProp) && !right.computed) propStr = rProp.name;
          if (objStr && propStr) {
            propMap[propName2] = `${objStr}.${propStr}`;
            if (!parentObj && isBuiltinObject(objStr)) {
              parentObj = objStr;
            }
          }
        }
      }
      if (Object.keys(propMap).length > 0) {
        const mapping = {
          obfuscatedName: objName,
          realName: parentObj || "unknown",
          confidence: parentObj ? "inferred" : "manual",
          properties: propMap
        };
        results.push(mapping);
        manager.setObject(objName, mapping);
      }
    }
  });
  return results;
}
const BUILTIN_OBJECTS = /* @__PURE__ */ new Set([
  "console",
  "window",
  "document",
  "navigator",
  "location",
  "history",
  "Math",
  "JSON",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Promise",
  "Map",
  "Set",
  "Symbol",
  "Proxy",
  "Reflect",
  "Error",
  "TypeError",
  "RangeError",
  "Uint8Array",
  "ArrayBuffer",
  "DataView",
  "TextEncoder",
  "TextDecoder",
  "XMLHttpRequest",
  "fetch",
  "FormData",
  "URL",
  "URLSearchParams",
  "localStorage",
  "sessionStorage",
  "crypto",
  "performance",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "atob",
  "btoa",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI"
]);
function isBuiltinObject(name) {
  return BUILTIN_OBJECTS.has(name);
}
function applyObjectMappings(ast, manager) {
  const transforms = [];
  let count = 0;
  const allMappings = manager.exportObjects();
  if (allMappings.length === 0) return { transforms, count };
  const objMap = /* @__PURE__ */ new Map();
  for (const m of allMappings) {
    if (m.confidence === "manual" && Object.keys(m.properties).length === 0) continue;
    objMap.set(m.obfuscatedName, m);
  }
  if (objMap.size === 0) return { transforms, count };
  traverse(ast, {
    MemberExpression(path) {
      const obj = path.node.object;
      if (!libExports.isIdentifier(obj)) return;
      const mapping = objMap.get(obj.name);
      if (!mapping) return;
      const binding = path.scope.getBinding(obj.name);
      if (!binding) return;
      if (binding.constantViolations.length > 0) return;
      const prop = path.node.property;
      let propName2 = null;
      if (libExports.isStringLiteral(prop) && path.node.computed) {
        propName2 = prop.value;
      } else if (libExports.isIdentifier(prop) && !path.node.computed) {
        propName2 = prop.name;
      }
      if (!propName2) return;
      const realValue = mapping.properties[propName2];
      if (!realValue) return;
      const dotIdx = realValue.indexOf(".");
      if (dotIdx === -1) return;
      const realObj = realValue.slice(0, dotIdx);
      const realProp = realValue.slice(dotIdx + 1);
      const parent = path.parentPath;
      if (parent && parent.isAssignmentExpression() && parent.node.left === path.node) {
        return;
      }
      const replacement = libExports.memberExpression(
        libExports.identifier(realObj),
        libExports.identifier(realProp),
        false
      );
      const loc = path.node.loc?.start;
      transforms.push({
        line: loc?.line ?? 0,
        column: loc?.column ?? 0,
        original: `${obj.name}.${propName2}`,
        replaced: realValue,
        source: "ast-transform"
      });
      path.replaceWith(replacement);
      count++;
    }
  });
  return { transforms, count };
}
function deadCodeRemoval(ast) {
  const transforms = [];
  let count = 0;
  traverse$3(ast, {
    IfStatement(path) {
      const evaluated = path.get("test").evaluate();
      if (!evaluated.confident) return;
      if (evaluated.value) {
        const consequent = path.node.consequent;
        const r = rec(path.node, "if(true){...}", "(consequent kept)");
        if (libExports.isBlockStatement(consequent)) {
          path.replaceWithMultiple(consequent.body);
        } else {
          path.replaceWith(consequent);
        }
        transforms.push(r);
        count++;
      } else {
        const r = path.node.alternate ? rec(path.node, "if(false){...}else{...}", "(alternate kept)") : rec(path.node, "if(false){...}", "(removed)");
        if (path.node.alternate) {
          const alt = path.node.alternate;
          if (libExports.isBlockStatement(alt)) {
            path.replaceWithMultiple(alt.body);
          } else {
            path.replaceWith(alt);
          }
        } else {
          path.remove();
        }
        transforms.push(r);
        count++;
      }
    },
    WhileStatement(path) {
      const evaluated = path.get("test").evaluate();
      if (evaluated.confident && !evaluated.value) {
        transforms.push(rec(path.node, "while(false){...}", "(removed)"));
        path.remove();
        count++;
      }
    },
    ConditionalExpression(path) {
      const testResult = path.get("test").evaluate();
      if (!testResult.confident) return;
      if (testResult.value) {
        transforms.push(rec(path.node, "cond ? A : B", "A (truthy)"));
        path.replaceWith(path.node.consequent);
      } else {
        transforms.push(rec(path.node, "cond ? A : B", "B (falsy)"));
        path.replaceWith(path.node.alternate);
      }
      count++;
    }
  });
  return { count, transforms };
}
function booleanRestore(ast) {
  const transforms = [];
  let count = 0;
  traverse$3(ast, {
    UnaryExpression(path) {
      if (path.node.operator !== "!") return;
      const arg = path.node.argument;
      if (libExports.isNumericLiteral(arg, { value: 0 })) {
        transforms.push(rec(path.node, "!0", "true"));
        path.replaceWith(libExports.booleanLiteral(true));
        count++;
        return;
      }
      if (libExports.isNumericLiteral(arg, { value: 1 })) {
        transforms.push(rec(path.node, "!1", "false"));
        path.replaceWith(libExports.booleanLiteral(false));
        count++;
        return;
      }
      if (libExports.isArrayExpression(arg) && arg.elements.length === 0) {
        transforms.push(rec(path.node, "![]", "false"));
        path.replaceWith(libExports.booleanLiteral(false));
        count++;
        return;
      }
      if (libExports.isStringLiteral(arg) && arg.value === "") {
        transforms.push(rec(path.node, '!""', "true"));
        path.replaceWith(libExports.booleanLiteral(true));
        count++;
        return;
      }
      if (libExports.isUnaryExpression(arg, { operator: "!" })) {
        const inner = arg.argument;
        if (libExports.isArrayExpression(inner) && inner.elements.length === 0) {
          transforms.push(rec(path.node, "!![]", "true"));
          path.replaceWith(libExports.booleanLiteral(true));
          count++;
          return;
        }
        if (libExports.isNumericLiteral(inner, { value: 0 })) {
          transforms.push(rec(path.node, "!!0", "false"));
          path.replaceWith(libExports.booleanLiteral(false));
          count++;
          return;
        }
        if (libExports.isNumericLiteral(inner, { value: 1 })) {
          transforms.push(rec(path.node, "!!1", "true"));
          path.replaceWith(libExports.booleanLiteral(true));
          count++;
          return;
        }
        if (libExports.isStringLiteral(inner) && inner.value === "") {
          transforms.push(rec(path.node, '!!""', "false"));
          path.replaceWith(libExports.booleanLiteral(false));
          count++;
          return;
        }
        if (libExports.isStringLiteral(inner) && inner.value !== "") {
          transforms.push(rec(path.node, '!!"..."', "true"));
          path.replaceWith(libExports.booleanLiteral(true));
          count++;
          return;
        }
      }
    }
  });
  return { count, transforms };
}
function at$1(n, from) {
  n.start = from.start;
  n.end = from.end;
  n.loc = from.loc;
  return n;
}
function constantFolding(ast) {
  const transforms = [];
  let count = 0;
  traverse$3(ast, {
    BinaryExpression(path) {
      const result = path.evaluate();
      if (!result.confident) return;
      const val = result.value;
      let before;
      try {
        before = generate(path.node, { compact: true }).code;
      } catch {
        before = "(expression)";
      }
      if (typeof val === "string") {
        transforms.push(rec(path.node, before, JSON.stringify(val)));
        path.replaceWith(at$1(libExports.stringLiteral(val), path.node));
        count++;
      } else if (typeof val === "number" && Number.isFinite(val)) {
        transforms.push(rec(path.node, before, String(val)));
        if (val < 0) {
          path.replaceWith(at$1(libExports.unaryExpression("-", at$1(libExports.numericLiteral(-val), path.node)), path.node));
        } else {
          path.replaceWith(at$1(libExports.numericLiteral(val), path.node));
        }
        count++;
      } else if (typeof val === "boolean") {
        transforms.push(rec(path.node, before, String(val)));
        path.replaceWith(at$1(libExports.booleanLiteral(val), path.node));
        count++;
      }
    }
  });
  return { count, transforms };
}
function hexNumericRestore(ast) {
  const transforms = [];
  let count = 0;
  traverse$3(ast, {
    NumericLiteral(path) {
      const extra = path.node.extra;
      if (extra?.raw && /^0[xXoObB]/.test(extra.raw)) {
        transforms.push(rec(path.node, extra.raw, String(path.node.value)));
        delete path.node.extra;
        count++;
      }
    }
  });
  return { count, transforms };
}
const WORDS = new Set("add aes all api arg arr asc b64 bin bit buf cat cbc cmd crc cut dec def del des doc ecb enc end err ext fix fmt fns get has hex hub img init ins int key len lib log low mac map max md5 min mix mod new now num obj off opt out pad pay pid pop put pwd raw rc4 ref reg req res rot rsa run sdk seq set sha sig sm2 sm3 sm4 sort str sub sum tag tea tmp top try uid url use utf val var vm web xhr xor zip".split(" "));
function saysNothing(name) {
  if (/(?:^|_)0x[0-9a-f]+$/i.test(name)) return true;
  const s = name.replace(/^[_$]+|[_$]+$/g, "");
  if (/^[oO0qQxX]+$/.test(s) || /^[iIlL1]+$/.test(s)) return true;
  return s.length <= 3 && !WORDS.has(s.toLowerCase());
}
const CORE = { MD5: "md5", "SHA-1": "sha1", "SHA-224": "sha256", "SHA-256": "sha256", "SHA-384": "sha512", "SHA-512": "sha512", SM3: "sm3" };
const BY_NAME = /^(?:hex|b64|str|rstr)?_?(hmac)?_?(md5|sha_?1|sha_?224|sha_?256|sha_?384|sha_?512|sm3|ripemd_?160)$/i;
const SHOWN = { md5: "MD5", sha1: "SHA-1", sha224: "SHA-224", sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512", sm3: "SM3", ripemd160: "RIPEMD-160" };
const cap$1 = (s) => s[0].toUpperCase() + s.slice(1);
function byName(name) {
  const m = name ? BY_NAME.exec(name) : null;
  if (!m) return null;
  const algo = m[2].toLowerCase().replace("_", "");
  return m[1] ? { base: "hmac" + cap$1(algo), text: "HMAC-" + SHOWN[algo], hmac: true } : { base: algo, text: SHOWN[algo] };
}
function coreOf(found, all) {
  const init = found.filter((f) => CORE[f.algo] && f.part.startsWith("初始值") && f.status !== "partial");
  const kinds = new Set(init.map((f) => CORE[f.algo]));
  if (kinds.size !== 1) return null;
  const algo = [...kinds][0], body = init[0].fn.body;
  const own = all.filter((f) => CORE[f.algo] === algo && (f.fn?.start === init[0].fn.start || body !== void 0 && f.usedIn?.includes(body)));
  const changed = own.some((f) => f.status === "modified" || f.startsWith !== void 0 || f.shifts !== void 0);
  return changed ? { base: algo + "Modified", text: "改过的 " + SHOWN[algo] } : { base: algo, text: SHOWN[algo] };
}
function nameDigestFunctions(ast, all, tools) {
  const known = /* @__PURE__ */ new Map();
  const todo = [];
  const learn = (b, d) => {
    if (!known.has(b)) {
      known.set(b, d);
      todo.push(b);
    }
  };
  const give = (b, name, fact) => {
    if (saysNothing(b.identifier.name)) tools.record(b, name, fact);
  };
  const byFn = /* @__PURE__ */ new Map();
  for (const f of all) if (f.fn && CORE[f.algo]) byFn.set(f.fn.start, [...byFn.get(f.fn.start) ?? [], f]);
  const cores = /* @__PURE__ */ new Map();
  for (const [start, fs] of byFn) {
    const d = coreOf(fs, all);
    if (d) cores.set(start, d);
  }
  if (cores.size) traverseWhere(ast, (n) => libExports.isFunction(n) && typeof n.start === "number" && cores.has(n.start), {
    Function(p) {
      const d = cores.get(p.node.start ?? -1), b = d && tools.bindingOf(p);
      if (!d || !b) return;
      const fact = "函数体里有 " + d.text.replace("改过的 ", "") + " 的初始值" + (d.base.endsWith("Modified") ? "，和标准的不一样（改过的）" : "");
      let state = false;
      p.traverse({ Function(q) {
        if (!q.isArrowFunctionExpression()) q.skip();
      }, ThisExpression(q) {
        if (q.parentPath?.isMemberExpression() && q.parentPath.parentPath?.isAssignmentExpression()) state = true;
      } });
      if (state) {
        give(b, cap$1(d.base) + "Hasher", fact);
        return;
      }
      learn(b, d);
      give(b, d.base.endsWith("Modified") ? d.base : d.base + "Hash", fact);
    }
  });
  const digestOf = (p) => {
    const n = p.node;
    if (!libExports.isCallExpression(n) && !libExports.isOptionalCallExpression(n)) return null;
    const b = libExports.isIdentifier(n.callee) ? p.scope.getBinding(n.callee.name) : void 0;
    return (b && known.get(b)) ?? (n.arguments.length && !libExports.isImport(n.callee) && !libExports.isSuper(n.callee) ? byName(tools.lastName(n.callee)) : null);
  };
  const seen = /* @__PURE__ */ new Set();
  const wrap = (call) => {
    const d = digestOf(call);
    if (!d || seen.has(call.node)) return;
    seen.add(call.node);
    const w = tools.returning(call);
    if (!w || known.has(w)) return;
    const fn = call.getFunctionParent();
    let inner = null, callback = false, built = !!d.hmac;
    for (const a of call.get("arguments")) {
      const look2 = (q) => {
        const n = q.node;
        if (libExports.isFunction(n)) return;
        if (libExports.isCallExpression(n) || libExports.isOptionalCallExpression(n)) {
          const name = libExports.isExpression(n.callee) ? tools.lastName(n.callee) : null, cb = libExports.isIdentifier(n.callee) ? q.scope.getBinding(n.callee.name) : void 0;
          inner ??= digestOf(q);
          if (cb?.kind === "param" && cb.scope === fn.scope) callback = true;
          else if (!name || !tools.converts(name)) built = true;
        } else if (libExports.isBinaryExpression(n, { operator: "+" }) || libExports.isTemplateLiteral(n) && n.expressions.length > 0 || libExports.isObjectExpression(n) || libExports.isArrayExpression(n)) built = true;
        for (const k of libExports.VISITOR_KEYS[n.type] ?? []) for (const c of [q.get(k)].flat()) if (c.node) look2(c);
      };
      look2(a);
    }
    const from = inner;
    learn(w, { base: d.base, text: d.text, hmac: d.hmac });
    if (from) give(w, d.base + "Of" + cap$1(from.base), "返回 " + d.text + " 的结果，消息先算过一次 " + from.text);
    else if (callback) give(w, d.base + "OfCallback", "返回 " + d.text + " 的结果，消息先交给传进来的函数处理");
    else if (built) give(w, d.base + "Sign", "拼好消息，返回它的 " + d.text + " 结果");
    else give(w, d.base + "Hash", "返回 " + d.text + " 的结果");
  };
  const named = [];
  traverseWhere(ast, (n) => (n.type === "CallExpression" || n.type === "OptionalCallExpression") && n.arguments.length > 0 && !!byName(tools.lastName(n.callee)), {
    "CallExpression|OptionalCallExpression"(p) {
      if (libExports.isExpression(p.node.callee) && byName(tools.lastName(p.node.callee))) named.push(p);
    }
  });
  const drain = () => {
    for (let k = 0; todo.length && k < 200; k++) {
      const b = todo.shift();
      for (const r of b.referencePaths) if (r.parentPath && (r.parentPath.isCallExpression() || r.parentPath.isOptionalCallExpression()) && r.key === "callee") wrap(r.parentPath);
    }
  };
  drain();
  for (const p of named) wrap(p);
  drain();
}
const CIPHERS$1 = /* @__PURE__ */ new Set(["AES", "DES", "TripleDES", "RC4", "Rabbit", "RabbitLegacy", "SM4"]);
const HASHES = /* @__PURE__ */ new Set(["MD5", "SHA1", "SHA224", "SHA256", "SHA384", "SHA512", "SHA3", "RIPEMD160"]);
const ENC_SUFFIX = { Utf8: "Text", Latin1: "Text", Utf16: "Text", Utf16LE: "Text", Hex: "Hex", Base64: "Base64", Base64url: "Base64url" };
const KEY_ZH = { publicKey: "公钥", privateKey: "私钥" };
const SUFFIX_ZH = { Pem: "（PEM 文本）", Der: "（DER 字节）", Jwk: "（JWK）", Hex: "（十六进制）" };
const sourceFact = (what, role, suffix) => what + " 解析前的" + KEY_ZH[role] + (SUFFIX_ZH[suffix] ?? "");
const KEY_PARTS = [["modulus", "模 n"], ["publicExponent", "公钥指数 e"], ["privateExponent", "私钥指数 d"], ["prime1", "素数 p"], ["prime2", "素数 q"], ["exponent1", "d mod (p-1)"], ["exponent2", "d mod (q-1)"], ["coefficient", "q 对 p 的逆元"]];
const CRYPT_METH = /* @__PURE__ */ new Set(["encrypt", "decrypt", "encryptLong", "decryptLong"]);
const OTHER_ALGO = /sm2|sm3|sm4|ecc|ecies|ecdsa|ecdh|eddsa|ed25519|x25519|secp|elgamal|paillier/i;
const CONVERT = /^(?:String|btoa|atob|escape|unescape|(?:en|de)codeURI(?:Component)?|fromCharCode|stringify|parse|(?:en|de)code(?:64|Utf8|Base64)|base64_?(?:en|de)code|linebrk)$|(?:2|to)_?(?:b64|base64|hex|str|string|utf_?8|text)$/i;
const SAME_VALUE = /* @__PURE__ */ new Set(["toString", "toUpperCase", "toLowerCase", "trim", "replace", "catch", "finally"]);
const otherAlgo = (made) => !!made && OTHER_ALGO.test(made[made.length - 1] ?? "");
function pathOf(n) {
  if (libExports.isIdentifier(n)) return n.name;
  if (libExports.isMemberExpression(n)) {
    const o = pathOf(n.object);
    const p = !n.computed && libExports.isIdentifier(n.property) ? n.property.name : libExports.isStringLiteral(n.property) ? n.property.value : null;
    return o && p ? o + "." + p : null;
  }
  return null;
}
function rootOf(n) {
  let x = n;
  while (libExports.isMemberExpression(x)) x = x.object;
  return libExports.isIdentifier(x) ? x : null;
}
function globalRoot(p, name) {
  const b = p.scope.getBinding(name);
  return !b || b.scope.path.isProgram();
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function isFixedBinding(b) {
  if (!b.constant || b.kind === "param" || b.scope.path.isProgram()) return false;
  const fn = b.scope.getFunctionParent()?.path;
  if (!fn) return false;
  const p = fn.parentPath;
  const iife = p?.isCallExpression() && p.node.callee === fn.node || p?.isMemberExpression() && p.node.object === fn.node && libExports.isIdentifier(p.node.property) && ["call", "apply"].includes(p.node.property.name) && p.parentPath?.isCallExpression() && p.parentPath.node.callee === p.node;
  if (!iife) return false;
  return !evalMayWrite(b.scope.block, b.identifier.name);
}
const evalScanCache = /* @__PURE__ */ new WeakMap();
function evalMayWrite(block, name) {
  let r = evalScanCache.get(block);
  if (!r) {
    const res = { unknown: false, written: /* @__PURE__ */ new Set() };
    libExports.traverseFast(block, (n) => {
      if (res.unknown) return;
      if (libExports.isWithStatement(n)) {
        res.unknown = true;
        return;
      }
      if (!libExports.isCallExpression(n) || !libExports.isIdentifier(n.callee, { name: "eval" })) return;
      if (n.arguments.length !== 1 || !libExports.isStringLiteral(n.arguments[0])) {
        res.unknown = true;
        return;
      }
      let inner;
      try {
        inner = parseCode(n.arguments[0].value);
      } catch {
        res.unknown = true;
        return;
      }
      traverse$3(inner, {
        Program(q) {
          for (const [k, ib] of Object.entries(q.scope.bindings)) if (ib.kind === "var" || ib.kind === "hoisted") res.written.add(k);
        },
        WithStatement() {
          res.unknown = true;
        },
        CallExpression(q) {
          if (libExports.isIdentifier(q.node.callee, { name: "eval" })) res.unknown = true;
        },
        "AssignmentExpression|UpdateExpression"(q) {
          const target = q.isAssignmentExpression() ? q.node.left : q.node.argument;
          for (const k of Object.keys(libExports.getBindingIdentifiers(target))) {
            const ib = q.scope.getBinding(k);
            if (!ib || ib.scope.path.isProgram()) res.written.add(k);
          }
          if (libExports.isMemberExpression(target) && libExports.isIdentifier(target.object) && /^(?:window|self|globalThis|top|parent|frames|this)$/.test(target.object.name)) {
            const p = target.property;
            if (!target.computed && libExports.isIdentifier(p)) res.written.add(p.name);
            else if (libExports.isStringLiteral(p)) res.written.add(p.value);
            else res.unknown = true;
          }
        }
      });
    });
    r = res;
    evalScanCache.set(block, r);
  }
  return r.unknown || r.written.has(name);
}
function apiRoleNames(ast, toOriginal, constants = detectCryptoConstants(ast)) {
  const got = /* @__PURE__ */ new Map();
  const record2 = (b, name, fact) => {
    let e = got.get(b);
    if (!e) {
      e = { names: /* @__PURE__ */ new Set(), facts: [] };
      got.set(b, e);
    }
    e.names.add(name);
    if (!e.facts.includes(fact)) e.facts.push(fact);
  };
  const definition = (b) => {
    if (b.path.isVariableDeclarator()) {
      const init = b.path.get("init");
      if (init.node && b.constantViolations.length === 0) return init;
      if (!init.node && b.constantViolations.length === 1) {
        const v = b.constantViolations[0];
        if (v.isAssignmentExpression({ operator: "=" })) return v.get("right");
      }
    }
    return null;
  };
  const namesOf = (p, n, depth = 0) => {
    const props = [];
    let x = n;
    while (libExports.isMemberExpression(x) || libExports.isOptionalMemberExpression(x)) {
      const k = !x.computed && libExports.isIdentifier(x.property) ? x.property.name : libExports.isStringLiteral(x.property) ? x.property.value : null;
      if (k === null) return null;
      props.unshift(k);
      x = x.object;
    }
    if (libExports.isThisExpression(x)) return ["this", ...props];
    if (!libExports.isIdentifier(x)) return props;
    const b = depth < 2 && props.length ? p.scope.getBinding(x.name) : void 0;
    const d = b ? definition(b) : null;
    const alias = d && (d.isMemberExpression() || d.isOptionalMemberExpression()) ? namesOf(d, d.node, depth + 1) : null;
    return [...alias ?? [x.name], ...props];
  };
  const endsWith = (ns, tail) => ns.length >= tail.length && tail.every((s, i) => ns[ns.length - tail.length + i] === s);
  const algName = (n) => {
    if (libExports.isStringLiteral(n)) return n.value;
    if (!libExports.isObjectExpression(n)) return null;
    for (const p of n.properties) if (libExports.isObjectProperty(p) && !p.computed && (libExports.isIdentifier(p.key, { name: "name" }) || libExports.isStringLiteral(p.key, { value: "name" })) && libExports.isStringLiteral(p.value)) return p.value.value;
    return null;
  };
  const importRole = (call) => {
    const [f, , alg, , use] = call.node.arguments;
    if (!libExports.isStringLiteral(f)) return null;
    if (f.value === "spki") return { role: "publicKey", suffix: "Der" };
    if (f.value === "pkcs8") return { role: "privateKey", suffix: "Der" };
    if (f.value !== "jwk" || !/^(RSA|EC)/i.test(algName(alg) ?? "") || !libExports.isArrayExpression(use)) return null;
    const us = use.elements.map((e) => libExports.isStringLiteral(e) ? e.value : "");
    const pub = us.some((u) => ["encrypt", "verify", "wrapKey"].includes(u));
    const pri = us.some((u) => ["decrypt", "sign", "unwrapKey", "deriveKey", "deriveBits"].includes(u));
    return pub === pri ? null : { role: pub ? "publicKey" : "privateKey", suffix: "Jwk" };
  };
  const keySource = (call) => {
    if (!call.isCallExpression()) return null;
    const ns = namesOf(call, call.node.callee);
    if (!ns) return null;
    if (endsWith(ns, ["KEYUTIL", "getKey"])) {
      const ht = call.node.arguments[2];
      if (libExports.isStringLiteral(ht)) return /prv$/.test(ht.value) ? { role: "privateKey", arg: 0, suffix: "Hex", what: "KEYUTIL.getKey" } : /pub$/.test(ht.value) ? { role: "publicKey", arg: 0, suffix: "Hex", what: "KEYUTIL.getKey" } : null;
      return { role: null, arg: 0, suffix: "Pem", what: "KEYUTIL.getKey" };
    }
    if (endsWith(ns, ["pki", "setRsaPublicKey"]) || endsWith(ns, ["pki", "rsa", "setPublicKey"])) return { role: "publicKey", arg: -1, suffix: "", what: "forge.pki." + ns.slice(ns.indexOf("pki") + 1).join(".") };
    if (endsWith(ns, ["pki", "setRsaPrivateKey"]) || endsWith(ns, ["pki", "rsa", "setPrivateKey"])) return { role: "privateKey", arg: -1, suffix: "", what: "forge.pki." + ns.slice(ns.indexOf("pki") + 1).join(".") };
    if (endsWith(ns, ["pki", "publicKeyFromPem"])) return { role: "publicKey", arg: 0, suffix: "Pem", what: "forge.pki.publicKeyFromPem" };
    if (endsWith(ns, ["pki", "privateKeyFromPem"])) return { role: "privateKey", arg: 0, suffix: "Pem", what: "forge.pki.privateKeyFromPem" };
    if (endsWith(ns, ["crypto", "subtle", "importKey"])) {
      const r = importRole(call);
      return r ? { role: r.role, arg: 1, suffix: r.suffix, what: "crypto.subtle.importKey" } : null;
    }
    return null;
  };
  const pemRole = (p, depth = 0) => {
    if (!p?.node || depth > 6) return null;
    const pieces = [];
    const lit = (n) => {
      if (libExports.isStringLiteral(n)) {
        pieces.push(n.value);
        return true;
      }
      if (libExports.isTemplateLiteral(n)) {
        for (const q of n.quasis) pieces.push(q.value.cooked ?? q.value.raw);
        return true;
      }
      if (libExports.isBinaryExpression(n, { operator: "+" })) {
        const a = lit(n.left), b = lit(n.right);
        return a || b;
      }
      return false;
    };
    if (lit(p.node)) {
      const m = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(pieces.join(String.fromCharCode(0)));
      if (!m) return null;
      return /(^| )PUBLIC KEY$/.test(m[1]) ? "publicKey" : /(^| )PRIVATE KEY$/.test(m[1]) ? "privateKey" : /CERTIFICATE$/.test(m[1]) ? "certificate" : "other";
    }
    if (p.isIdentifier()) {
      const b = p.scope.getBinding(p.node.name);
      const d = b ? definition(b) : null;
      return d ? pemRole(d, depth + 1) : null;
    }
    if (p.isAwaitExpression()) return pemRole(p.get("argument"), depth + 1);
    if (p.isCallExpression()) {
      const ks = keySource(p);
      return ks && ks.arg >= 0 ? pemRole(p.get("arguments." + ks.arg), depth + 1) : null;
    }
    return null;
  };
  const parsedKey = (p, depth = 0) => {
    if (!p?.node || depth > 6) return false;
    if (p.isIdentifier()) {
      const b = p.scope.getBinding(p.node.name);
      const d = b ? definition(b) : null;
      return !!d && parsedKey(d, depth + 1);
    }
    if (p.isAwaitExpression()) return parsedKey(p.get("argument"), depth + 1);
    return p.isCallExpression() && !!keySource(p);
  };
  const keyOk = (p, role, obj = false) => {
    const r = pemRole(p);
    return r === null || r === role || obj && role === "publicKey" && r === "certificate";
  };
  const give = (path, role, fact, depth = 0, seen = /* @__PURE__ */ new Set()) => {
    if (depth > 8 || !path.node) return;
    const keyRole = /^publicKey/.test(role) ? "publicKey" : /^privateKey/.test(role) ? "privateKey" : null;
    if (keyRole && role !== keyRole && !path.isCallExpression() && !path.isAwaitExpression()) {
      const r = pemRole(path);
      if (r === "certificate" && keyRole === "publicKey" && role.endsWith("Pem")) {
        give(path, "certificatePem", fact.replace("公钥（PEM 文本）", "证书（PEM 文本，里面带着公钥）"), depth + 1, seen);
        return;
      }
      if (r !== null && r !== keyRole) return;
    } else if (keyRole && !keyOk(path, keyRole, parsedKey(path))) return;
    if (path.isIdentifier()) {
      const b = path.scope.getBinding(path.node.name);
      if (!b || seen.has(b)) return;
      seen.add(b);
      const def = definition(b);
      if (def && def.isCallExpression() && pathOf(def.node.callee) === "CryptoJS.lib.CipherParams.create" && role === "ciphertext") {
        record2(b, "cipherParams", fact + "（由 CryptoJS.lib.CipherParams.create 包装的密文）");
        give(def, role, fact, depth + 1, seen);
        return;
      }
      let extra = "";
      if (/^(key|iv)/.test(role) && b.constant && b.kind !== "param" && !b.scope.path.isProgram()) {
        const useFn = path.getFunctionParent();
        const local = !!useFn && b.scope.getFunctionParent() === useFn.scope;
        if (!local && isFixedBinding(b)) extra = "；外层变量，从未重新赋值，固定不变";
        else if (def && def.isCallExpression()) {
          const a0 = def.node.arguments[0];
          const src = libExports.isIdentifier(a0) ? def.scope.getBinding(a0.name) : void 0;
          if (src && isFixedBinding(src) && src.scope.getFunctionParent() !== useFn.scope) extra = "；由固定不变的 " + a0.name + "（外层变量）转换而来，每次调用都一样";
        }
      }
      record2(b, role, fact + extra);
      if (def) give(def, role, fact, depth + 1, seen);
      return;
    }
    if (path.isAwaitExpression()) {
      give(path.get("argument"), role, fact, depth + 1, seen);
      return;
    }
    if (path.isCallExpression() && (role === "publicKey" || role === "privateKey")) {
      const ks = keySource(path);
      if (!ks || ks.arg < 0 || ks.role !== null && ks.role !== role) return;
      const a = path.get("arguments." + ks.arg);
      if (!a?.node) return;
      const ab = a.isIdentifier() ? a.scope.getBinding(a.node.name) : void 0;
      if (ks.suffix === "Pem" && (a.isObjectExpression() || ab && definition(ab)?.isObjectExpression())) return;
      give(a, role + ks.suffix, sourceFact(ks.what, role, ks.suffix), depth + 1, seen);
      return;
    }
    if (path.isCallExpression()) {
      const cp = pathOf(path.node.callee);
      const root = rootOf(path.node.callee);
      if (!cp || !root || root.name !== "CryptoJS" || !globalRoot(path, "CryptoJS")) return;
      const arg0 = path.get("arguments.0");
      let m = /^CryptoJS\.enc\.(\w+)\.parse$/.exec(cp);
      if (m && ENC_SUFFIX[m[1]]) {
        give(arg0, role + (ENC_SUFFIX[m[1]] === "Text" && /text$/i.test(role) ? "Str" : ENC_SUFFIX[m[1]]), fact + " 经 " + cp + " 转换前的" + (ENC_SUFFIX[m[1]] === "Text" ? "文本" : " " + m[1] + " 串"), depth + 1, seen);
        return;
      }
      m = /^CryptoJS\.enc\.(\w+)\.stringify$/.exec(cp);
      if (m && ENC_SUFFIX[m[1]]) {
        const suf = ENC_SUFFIX[m[1]];
        give(arg0, role.endsWith(suf) ? role.slice(0, -suf.length) : role, fact, depth + 1, seen);
        return;
      }
      if (cp === "CryptoJS.lib.CipherParams.create" && role === "ciphertext") {
        const obj = arg0;
        if (obj && obj.isObjectExpression()) {
          for (const prop of obj.get("properties")) {
            if (!prop.isObjectProperty()) continue;
            const k = libExports.isIdentifier(prop.node.key) ? prop.node.key.name : libExports.isStringLiteral(prop.node.key) ? prop.node.key.value : "";
            if (k === "ciphertext" || k === "iv" || k === "key" || k === "salt") give(prop.get("value"), k, fact.replace(/ 的[^的]*$/, "") + " 的" + (k === "ciphertext" ? "密文" : " " + k) + "（CipherParams 里的 " + k + "）", depth + 1, seen);
          }
        }
      }
    }
  };
  const resultTarget = (call) => {
    let c = call;
    const par = c.parentPath;
    if (par?.isMemberExpression() && par.node.object === c.node && libExports.isIdentifier(par.node.property, { name: "toString" }) && par.parentPath?.isCallExpression()) c = par.parentPath;
    const p = c.parentPath;
    if (p?.isVariableDeclarator() && p.node.init === c.node && libExports.isIdentifier(p.node.id)) return p.get("id");
    if (p?.isAssignmentExpression({ operator: "=" }) && p.node.right === c.node && libExports.isIdentifier(p.node.left)) return p.get("left");
    return null;
  };
  const giveResult = (call, name, fact) => {
    const tgt = resultTarget(call);
    if (!tgt) return;
    const b = tgt.scope.getBinding(tgt.node.name);
    if (b) record2(b, name, fact);
  };
  const nameFunction = (call, fname, fact) => {
    const b = returning(call);
    if (b) record2(b, fname, fact);
  };
  const bindingOf = (fn) => {
    const p = fn.parentPath;
    if (fn.isFunctionDeclaration() && fn.node.id) {
      const b = fn.scope.parent?.getBinding(fn.node.id.name);
      return b?.path.node === fn.node && b.constantViolations.length === 0 ? b : void 0;
    }
    if (p?.isVariableDeclarator() && libExports.isIdentifier(p.node.id)) {
      const b = p.scope.getBinding(p.node.id.name);
      return b && b.constantViolations.length === 0 ? b : void 0;
    }
    if (p?.isAssignmentExpression({ operator: "=" }) && libExports.isIdentifier(p.node.left)) {
      const b = p.scope.getBinding(p.node.left.name);
      if (b && definition(b)?.node === fn.node) return b;
    }
    return void 0;
  };
  const returning = (call, depth = 0) => {
    const fn = call.getFunctionParent();
    if (!fn || depth > 3) return void 0;
    const tgt = resultTarget(call);
    const result = tgt ? tgt.scope.getBinding(tgt.node.name) : void 0;
    const rets = returnsOf(fn);
    const kinds = rets.map((r) => valueKind(r, { call: call.node, given: new Set(result ? [result] : []), seen: /* @__PURE__ */ new Set() }));
    const body = fn.node.body;
    const last = libExports.isBlockStatement(body) ? body.body[body.body.length - 1] : null;
    const atEnd = libExports.isReturnStatement(last) && rets.some((r, i) => r.node === last.argument && kinds[i] === "result");
    if (!atEnd && together(kinds) !== "result") return void 0;
    const b = bindingOf(fn), p = fn.parentPath;
    if (b) return b;
    return p?.isCallExpression() && p.node.arguments[0] === fn.node && lastName2(p.node.callee) === "then" ? returning(p, depth + 1) : void 0;
  };
  function together(ks) {
    return ks.includes("other") ? "other" : ks.includes("result") ? "result" : "plain";
  }
  function returnsOf(fn) {
    const body = fn.get("body");
    if (!body.isBlockStatement()) return [body];
    const out2 = [];
    body.traverse({ Function(q) {
      q.skip();
    }, ReturnStatement(q) {
      if (q.node.argument) out2.push(q.get("argument"));
    } });
    return out2;
  }
  function lastName2(n) {
    if (libExports.isIdentifier(n)) return n.name;
    if (!libExports.isMemberExpression(n) && !libExports.isOptionalMemberExpression(n)) return null;
    return !n.computed && libExports.isIdentifier(n.property) ? n.property.name : libExports.isStringLiteral(n.property) ? n.property.value : null;
  }
  function valueKind(p, tr) {
    const n = p.node;
    if (!n) return "plain";
    if (n === tr.call) return "result";
    const at2 = (k) => valueKind(p.get(k), tr);
    if (libExports.isIdentifier(n)) {
      const b = p.scope.getBinding(n.name);
      if (!b) return "plain";
      if (tr.given.has(b)) return "result";
      if (tr.seen.has(b) || !b.path.isVariableDeclarator() || b.scope.getFunctionParent() !== p.scope.getFunctionParent()) return "plain";
      tr.seen.add(b);
      const from = [valueKind(b.path.get("init"), tr)];
      for (const v of b.constantViolations) from.push(v.isAssignmentExpression() && libExports.isIdentifier(v.node.left) ? valueKind(v.get("right"), tr) : "other");
      tr.seen.delete(b);
      return together(from);
    }
    if (libExports.isSequenceExpression(n)) return at2("expressions." + (n.expressions.length - 1));
    if (libExports.isAssignmentExpression(n)) return n.operator === "=" || n.operator === "+=" ? at2("right") : "other";
    if (libExports.isAwaitExpression(n) || libExports.isSpreadElement(n)) return at2("argument");
    if (libExports.isConditionalExpression(n)) return together([at2("consequent"), at2("alternate")]);
    if (libExports.isLogicalExpression(n)) return n.operator === "&&" ? at2("right") : together([at2("left"), at2("right")]);
    if (libExports.isBinaryExpression(n, { operator: "+" })) return together([at2("left"), at2("right")]);
    if (libExports.isTemplateLiteral(n)) return together(n.expressions.map((_, i) => at2("expressions." + i)));
    if (libExports.isMemberExpression(n) && lastName2(n) === "ciphertext") return at2("object");
    if (libExports.isNewExpression(n) && libExports.isIdentifier(n.callee, { name: "Uint8Array" })) return at2("arguments.0");
    if (libExports.isCallExpression(n) || libExports.isOptionalCallExpression(n)) {
      const name = lastName2(n.callee) ?? "";
      if (libExports.isMemberExpression(n.callee) || libExports.isOptionalMemberExpression(n.callee)) {
        const recv = () => at2("callee.object");
        if (SAME_VALUE.has(name) && recv() === "result") return "result";
        if (name === "apply" && CONVERT.test(lastName2(n.callee.object) ?? "")) return at2("arguments.1");
        if (name === "then") {
          const f = p.get("arguments.0"), param = f?.isFunction() ? f.get("params.0") : null;
          const pb = param?.isIdentifier() ? f.scope.getBinding(param.node.name) : void 0;
          if (!pb || recv() !== "result") return "other";
          return together(returnsOf(f).map((r) => valueKind(r, { ...tr, given: /* @__PURE__ */ new Set([...tr.given, pb]) })));
        }
      }
      return CONVERT.test(name) && n.arguments.length ? at2("arguments.0") : "other";
    }
    return someNode(n, (x) => x.type === "CallExpression" || x.type === "OptionalCallExpression" || x.type === "NewExpression" || x.type === "TaggedTemplateExpression") ? "other" : "plain";
  }
  const nameRsa = (call, enc, what) => nameFunction(call, enc ? "rsaEncrypt" : "rsaDecrypt", "函数体里用 " + what + " 做 RSA " + (enc ? "加密" : "解密") + "并返回它的结果");
  const jsencrypt = someNode(ast, (n) => n.type === "Identifier" && n.name === "JSEncrypt");
  traverseWhere(ast, (n) => n.type === "CallExpression" && libExports.isMemberExpression(n.callee) && (jsencrypt || rootOf(n.callee)?.name === "CryptoJS"), {
    CallExpression(q) {
      const cp = pathOf(q.node.callee);
      if (!cp) return;
      const root = rootOf(q.node.callee);
      if (!root) return;
      const args = q.get("arguments");
      if (root.name === "CryptoJS" && globalRoot(q, "CryptoJS")) {
        let m = /^CryptoJS\.(\w+)\.(encrypt|decrypt)$/.exec(cp);
        if (m && CIPHERS$1.has(m[1])) {
          const op = m[2];
          if (args[0]) give(args[0], op === "encrypt" ? "plaintext" : "ciphertext", cp + " 的" + (op === "encrypt" ? "明文" : "密文") + "（第 1 个参数）");
          if (args[1]) give(args[1], "key", cp + " 的 key（第 2 个参数）");
          const cfg = args[2];
          if (cfg && cfg.isObjectExpression()) {
            for (const prop of cfg.get("properties")) {
              if (prop.isObjectProperty() && (libExports.isIdentifier(prop.node.key, { name: "iv" }) || libExports.isStringLiteral(prop.node.key, { value: "iv" }))) give(prop.get("value"), "iv", cp + " 的 iv（配置 iv）");
            }
          }
          giveResult(q, op === "encrypt" ? "encrypted" : "decrypted", cp + " 的结果（" + (op === "encrypt" ? "密文" : "解密后的明文") + "）");
          nameFunction(q, m[1].toLowerCase() + cap(op), "函数体里调用 " + cp + " 并返回它的结果");
          return;
        }
        m = /^CryptoJS\.(Hmac)?(\w+)$/.exec(cp);
        if (m && HASHES.has(m[2])) {
          if (args[0]) give(args[0], "message", cp + " 的输入（第 1 个参数）");
          if (m[1] && args[1]) give(args[1], "hmacKey", cp + " 的密钥（第 2 个参数）");
          giveResult(q, m[1] ? "hmac" : m[2].toLowerCase() + "Hash", cp + " 的结果");
          return;
        }
        if (cp === "CryptoJS.PBKDF2") {
          if (args[0]) give(args[0], "password", cp + " 的口令（第 1 个参数）");
          if (args[1]) give(args[1], "salt", cp + " 的盐（第 2 个参数）");
          giveResult(q, "derivedKey", cp + " 的结果（派生出的密钥）");
        }
        return;
      }
      const callee = q.node.callee;
      if (libExports.isMemberExpression(callee) && libExports.isIdentifier(callee.object) && !callee.computed && libExports.isIdentifier(callee.property)) {
        const ib = q.scope.getBinding(callee.object.name);
        const def = ib ? definition(ib) : null;
        if (!def || !def.isNewExpression() || !libExports.isIdentifier(def.node.callee, { name: "JSEncrypt" }) || !globalRoot(def, "JSEncrypt")) return;
        const meth = callee.property.name;
        if (ib) record2(ib, "rsa", "new JSEncrypt() 的实例");
        if (meth === "setPublicKey" && args[0]) give(args[0], "publicKey", "JSEncrypt.setPublicKey 的公钥");
        if (meth === "setPrivateKey" && args[0]) give(args[0], "privateKey", "JSEncrypt.setPrivateKey 的私钥");
        if (CRYPT_METH.has(meth)) {
          const enc = meth.startsWith("encrypt"), what = "JSEncrypt." + meth;
          if (args[0]) give(args[0], enc ? "plaintext" : "ciphertext", what + " 的" + (enc ? "明文" : "密文"));
          giveResult(q, enc ? "encrypted" : "decrypted", what + " 的结果" + (enc ? "（RSA 密文）" : ""));
          nameRsa(q, enc, what);
        }
      }
    }
  });
  rsaRoles();
  function rsaRoles() {
    const giveTo = (call, name, fact) => {
      let tgt = resultTarget(call);
      const p = call.parentPath;
      if (!tgt && p?.isAwaitExpression()) {
        const pp = p.parentPath;
        if (pp?.isVariableDeclarator() && pp.node.init === p.node && libExports.isIdentifier(pp.node.id)) tgt = pp.get("id");
        else if (pp?.isAssignmentExpression({ operator: "=" }) && pp.node.right === p.node && libExports.isIdentifier(pp.node.left)) tgt = pp.get("left");
      } else if (!tgt && p?.isMemberExpression() && p.node.object === call.node && libExports.isIdentifier(p.node.property, { name: "then" }) && p.parentPath?.isCallExpression() && p.parentPath.node.callee === p.node) {
        const f = p.parentPath.get("arguments.0");
        const ps = f?.isFunction() ? f.get("params") : [];
        if (ps[0]?.isIdentifier()) tgt = ps[0];
      }
      if (!tgt) return;
      const b = tgt.scope.getBinding(tgt.node.name);
      if (b) record2(b, name, fact);
    };
    const parts = (args, n, what) => args.slice(0, n).forEach((a, i) => give(a, KEY_PARTS[i][0], what + " 的第 " + (i + 1) + " 个参数（" + KEY_PARTS[i][1] + "）"));
    const crypt = (u, what, rsa) => {
      const enc = u.meth.startsWith("encrypt");
      if (u.args[0]) give(u.args[0], enc ? "plaintext" : "ciphertext", what + "." + u.meth + " 的" + (enc ? "明文" : "密文"));
      giveTo(u.q, enc ? "encrypted" : "decrypted", what + "." + u.meth + " 的结果");
      if (rsa) nameRsa(u.q, enc, what + "." + u.meth);
    };
    const ids = /* @__PURE__ */ new Map();
    const idOf = (b) => {
      let id2 = ids.get(b);
      if (id2 === void 0) {
        id2 = ids.size;
        ids.set(b, id2);
      }
      return id2;
    };
    const ctorKey = (p, n) => {
      if (libExports.isIdentifier(n)) {
        const b = p.scope.getBinding(n.name);
        return b ? "c" + idOf(b) : "cg:" + n.name;
      }
      const ns = namesOf(p, n);
      return ns ? "cn:" + ns.join(".") : null;
    };
    const protoOf = (n) => libExports.isMemberExpression(n) && !n.computed && libExports.isIdentifier(n.property, { name: "prototype" }) ? n.object : null;
    const owners = /* @__PURE__ */ new Map();
    const thisOwner = (p) => {
      let fn = p.getFunctionParent();
      while (fn?.isArrowFunctionExpression()) fn = fn.getFunctionParent();
      let o = fn?.node ?? p.scope.getProgramParent().block;
      const fp = fn?.parentPath;
      const obj = fn?.isObjectMethod() ? fp : fn && fp?.isObjectProperty() && fp.parentPath?.isObjectExpression() ? fp.parentPath : null;
      if (fn?.isClassMethod() || fn?.isClassPrivateMethod()) o = fp.parentPath.node;
      else if (obj) {
        o = obj.node;
        const as = obj.parentPath;
        const x = as?.isAssignmentExpression({ operator: "=" }) && as.node.right === obj.node ? protoOf(as.node.left) : null;
        if (x) o = ctorKey(as, x) ?? o;
      } else if (fp?.isAssignmentExpression({ operator: "=" }) && fp.node.right === fn.node && libExports.isMemberExpression(fp.node.left)) {
        const x = protoOf(fp.node.left.object);
        if (x) o = ctorKey(fp, x) ?? o;
      } else if (fn?.isFunctionDeclaration() && fn.node.id) o = ctorKey(fp, fn.node.id) ?? o;
      else if (fn?.isFunctionExpression() && fp?.isVariableDeclarator() && libExports.isIdentifier(fp.node.id)) o = ctorKey(fp, fp.node.id) ?? o;
      let id2 = owners.get(o);
      if (id2 === void 0) {
        id2 = owners.size;
        owners.set(o, id2);
      }
      return id2;
    };
    const recvKey = (r) => {
      const ns = namesOf(r, r.node);
      if (!ns) return null;
      let x = r.node;
      while (libExports.isMemberExpression(x) || libExports.isOptionalMemberExpression(x)) x = x.object;
      if (libExports.isThisExpression(x)) return "this" + thisOwner(r) + "." + ns.slice(1).join(".");
      if (!libExports.isIdentifier(x)) return null;
      const b = r.scope.getBinding(x.name);
      if (!b) return "g:" + x.name + (ns.length > 1 ? "." + ns.slice(1).join(".") : "");
      const id2 = idOf(b);
      let rest = "";
      for (let y = r.node; libExports.isMemberExpression(y) || libExports.isOptionalMemberExpression(y); y = y.object) rest = "." + (libExports.isIdentifier(y.property) && !y.computed ? y.property.name : y.property.value) + rest;
      return "b" + id2 + rest;
    };
    const GROUP = /* @__PURE__ */ new Set([...CRYPT_METH, "setPublicKey", "setPrivateKey", "setPublic", "setPrivate", "setPrivateEx", "init", "sign", "verify", "signString", "verifyString"]);
    const SINGLE = /* @__PURE__ */ new Set(["getKeyPair", "encryptedString", "decryptedString", "getKey", "publicKeyFromPem", "privateKeyFromPem", "setRsaPublicKey", "setRsaPrivateKey", "setPublicKey", "setPrivateKey", "importKey", "encrypt", "decrypt", "sign", "verify"]);
    const lastProp = (n) => {
      const c = n.callee;
      if (!c || c.type !== "MemberExpression" && c.type !== "OptionalMemberExpression") return null;
      return !c.computed && c.property.type === "Identifier" ? c.property.name : c.property.type === "StringLiteral" ? c.property.value : null;
    };
    const groups = /* @__PURE__ */ new Map();
    const singles = [];
    const chained = [];
    const RSAJS_FN = /* @__PURE__ */ new Set(["encryptedString", "decryptedString"]);
    const rsaJs = [];
    const bareName = (n) => n.callee?.type === "Identifier" ? n.callee.name : null;
    traverseWhere(ast, (n) => n.type === "CallExpression" && (GROUP.has(lastProp(n) ?? "") || SINGLE.has(lastProp(n) ?? "") || RSAJS_FN.has(bareName(n) ?? "")) || n.type === "NewExpression" && (bareName(n) === "RSAKeyPair" || lastProp(n) === "RSAKeyPair"), {
      NewExpression(q) {
        if (bareName(q.node) === "RSAKeyPair" || lastProp(q.node) === "RSAKeyPair") rsaJs.push({ q, kind: "pair", args: q.get("arguments"), what: "new RSAKeyPair" });
      },
      CallExpression(q) {
        const bare2 = bareName(q.node);
        if (bare2 && RSAJS_FN.has(bare2)) {
          const b = q.scope.getBinding(bare2);
          if (!b || b.scope.path.isProgram() || b.path.isFunctionDeclaration() && b.path.node.params.length === 2) rsaJs.push({ q, kind: bare2, args: q.get("arguments"), what: bare2 });
          return;
        }
        const meth = lastProp(q.node);
        if (!meth) return;
        const args = q.get("arguments");
        if (GROUP.has(meth)) {
          const recv = q.get("callee.object");
          const k = recvKey(recv);
          if (!k && CRYPT_METH.has(meth) && recv.isCallExpression()) chained.push({ recv, u: { q, meth, args } });
          if (k) {
            let g = groups.get(k);
            if (!g) {
              g = { recv, uses: [] };
              groups.set(k, g);
            }
            g.uses.push({ q, meth, args });
          }
        }
        if (SINGLE.has(meth)) {
          const ns = namesOf(q, q.node.callee);
          if (ns && ns.length >= 2) singles.push({ q, meth, args, ns });
        }
      }
    });
    for (const s of singles) {
      const { q, args, ns } = s;
      const is = (...tail) => endsWith(ns, tail);
      const m = s.meth;
      const lib = is("RSAUtils", m) ? "RSAUtils." : "";
      if (m === "getKeyPair" && (lib || args.length >= 3 && libExports.isStringLiteral(args[1].node, { value: "" }))) rsaJs.push({ q, kind: "pair", args, what: lib + m });
      else if (RSAJS_FN.has(m) && (lib || args.length >= 2)) rsaJs.push({ q, kind: m, args, what: lib + m });
      else if (is("crypto", "Cipher", "encrypt") || is("crypto", "Cipher", "decrypt")) {
        const enc = m === "encrypt";
        const w = "KJUR.crypto.Cipher." + m;
        if (args[0]) give(args[0], enc ? "plaintext" : "ciphertext", w + " 的" + (enc ? "明文" : "密文") + "（第 1 个参数）");
        if (args[1]) give(args[1], enc ? "publicKey" : "privateKey", w + " 的" + (enc ? "公钥" : "私钥") + "（第 2 个参数）");
        giveTo(q, enc ? "encrypted" : "decrypted", w + " 的结果");
        const alg = q.node.arguments[2];
        if (!libExports.isStringLiteral(alg) || /^RSA/i.test(alg.value)) nameRsa(q, enc, w);
      } else if (is("pki", "publicKeyFromPem") || is("pki", "privateKeyFromPem")) {
        const role = m === "publicKeyFromPem" ? "publicKey" : "privateKey";
        if (!keyOk(args[0], role)) continue;
        giveTo(q, role, "forge.pki." + m + " 解析出的" + KEY_ZH[role]);
        if (args[0]) give(args[0], role + "Pem", sourceFact("forge.pki." + m, role, "Pem"));
      } else if (is("pki", "setRsaPublicKey") || is("pki", "rsa", "setPublicKey")) {
        giveTo(q, "publicKey", "forge.pki." + ns.slice(ns.indexOf("pki") + 1).join(".") + " 建出的公钥");
        parts(args, 2, "forge.pki." + ns.slice(ns.indexOf("pki") + 1).join("."));
      } else if (is("pki", "setRsaPrivateKey") || is("pki", "rsa", "setPrivateKey")) {
        giveTo(q, "privateKey", "forge.pki." + ns.slice(ns.indexOf("pki") + 1).join(".") + " 建出的私钥");
        parts(args, 8, "forge.pki." + ns.slice(ns.indexOf("pki") + 1).join("."));
      } else if (is("crypto", "subtle", "importKey")) {
        const r = importRole(q);
        if (!r) continue;
        const fmt = q.node.arguments[0].value;
        giveTo(q, r.role, "crypto.subtle.importKey 导入的" + KEY_ZH[r.role] + "（格式 " + fmt + "）");
        if (args[1]) give(args[1], r.role + r.suffix, sourceFact("crypto.subtle.importKey", r.role, r.suffix));
      } else if (is("crypto", "subtle", m)) {
        const alg = algName(q.node.arguments[0]) ?? "";
        const w = "crypto.subtle." + m + "（" + alg + "）";
        if ((m === "encrypt" || m === "decrypt") && /^RSA-OAEP$/i.test(alg)) {
          const enc = m === "encrypt";
          if (args[1]) give(args[1], enc ? "publicKey" : "privateKey", w + " 的" + (enc ? "公钥" : "私钥") + "（第 2 个参数）");
          if (args[2]) give(args[2], enc ? "plaintext" : "ciphertext", w + " 的" + (enc ? "明文" : "密文") + "（第 3 个参数）");
          giveTo(q, enc ? "encrypted" : "decrypted", w + " 的结果");
          nameRsa(q, enc, w);
        } else if ((m === "sign" || m === "verify") && /^(RSASSA-PKCS1-v1_5|RSA-PSS|ECDSA)$/i.test(alg)) {
          if (m === "sign") {
            if (args[1]) give(args[1], "privateKey", w + " 的私钥（第 2 个参数）");
            if (args[2]) give(args[2], "message", w + " 签名的数据（第 3 个参数）");
            giveTo(q, "signature", w + " 的结果（签名）");
          } else {
            if (args[1]) give(args[1], "publicKey", w + " 的公钥（第 2 个参数）");
            if (args[2]) give(args[2], "signature", w + " 的签名（第 3 个参数）");
            if (args[3]) give(args[3], "message", w + " 验签的数据（第 4 个参数）");
          }
        }
      }
    }
    for (const x of rsaJs) {
      const { q, args, what } = x;
      if (x.kind === "pair") {
        const pubOnly = libExports.isStringLiteral(args[1]?.node, { value: "" });
        if (args[0]) give(args[0], "publicExponent", what + " 的第 1 个参数（加密指数 e）");
        if (args[1] && !pubOnly) give(args[1], "privateExponent", what + " 的第 2 个参数（解密指数 d）");
        if (args[2]) give(args[2], "modulus", what + " 的第 3 个参数（模 n）");
        if (pubOnly) giveTo(q, "publicKey", what + " 建出的公钥（解密指数是空的）");
      } else {
        const enc = x.kind === "encryptedString";
        if (args[0]) give(args[0], enc ? "publicKey" : "privateKey", what + " 的第 1 个参数（" + (enc ? "公钥" : "私钥") + "）");
        if (args[1]) give(args[1], enc ? "plaintext" : "ciphertext", what + " 的第 2 个参数（" + (enc ? "明文" : "密文") + "）");
        giveTo(q, enc ? "encrypted" : "decrypted", what + " 的结果");
        nameRsa(q, enc, what);
      }
    }
    for (const { recv, u } of chained) {
      const ks = keySource(recv), role = u.meth.startsWith("encrypt") ? "publicKey" : "privateKey";
      if (!ks || ks.role !== null && ks.role !== role || !keyOk(recv, role, true)) continue;
      give(recv, role, ks.what + " 解析出的" + KEY_ZH[role]);
      crypt(u, KEY_ZH[role] + "对象", true);
    }
    for (const { recv, uses } of groups.values()) {
      const ms = new Set(uses.map((u) => u.meth));
      const rb = recv.isIdentifier() ? recv.scope.getBinding(recv.node.name) : void 0;
      let def = rb ? definition(rb) : null;
      if (def?.isAwaitExpression()) def = def.get("argument");
      const made = def?.isNewExpression() ? namesOf(def, def.node.callee) ?? [] : null;
      if (made && made.length === 1 && made[0] === "JSEncrypt" && globalRoot(def, "JSEncrypt")) continue;
      if ((ms.has("setPublicKey") || ms.has("setPrivateKey")) && [...CRYPT_METH].some((x) => ms.has(x))) {
        const why = "（同一个实例上设了密钥又加解密，JSEncrypt 的用法）";
        for (const u of uses) {
          if ((u.meth === "setPublicKey" || u.meth === "setPrivateKey") && u.args[0]) give(u.args[0], u.meth === "setPublicKey" ? "publicKey" : "privateKey", u.meth + " 的" + (u.meth === "setPublicKey" ? "公钥" : "私钥") + why);
          if (CRYPT_METH.has(u.meth)) crypt(u, "JSEncrypt", !!made && !otherAlgo(made));
        }
        if (rb && made && !otherAlgo(made)) record2(rb, "rsa", "new 出来的实例" + why);
        continue;
      }
      if (made && made[made.length - 1] === "RSAKey" || made && !otherAlgo(made) && uses.some((u) => u.meth === "setPublic" && u.args.length === 2) && ms.has("encrypt")) {
        for (const u of uses) {
          if (u.meth === "setPublic") parts(u.args, 2, "RSAKey.setPublic");
          if (u.meth === "setPrivate") parts(u.args, 3, "RSAKey.setPrivate");
          if (u.meth === "setPrivateEx") parts(u.args, 8, "RSAKey.setPrivateEx");
          if (u.meth === "encrypt" || u.meth === "decrypt") crypt(u, "RSAKey", true);
        }
        if (rb && made) record2(rb, "rsa", made[made.length - 1] === "RSAKey" ? "new RSAKey() 的实例" : "new 出来的实例（同一个实例上 setPublic(n, e) 又 encrypt，RSAKey 的用法）");
        continue;
      }
      const ks = def ? keySource(def) : null;
      if (ks) {
        const pub = uses.some((u) => ["encrypt", "verify", "verifyString"].includes(u.meth));
        const pri = uses.some((u) => ["decrypt", "sign", "signString"].includes(u.meth));
        if (pub === pri) continue;
        const role = pub ? "publicKey" : "privateKey";
        if (ks.role !== null && ks.role !== role || !keyOk(recv, role, true)) continue;
        if (ks.role === null) give(recv, role, ks.what + " 解析出的" + KEY_ZH[role] + "（之后用它" + (pub ? "加密或验签" : "解密或签名") + "）");
        else if (ks.suffix === "Hex") give(recv, role, ks.what + " 解析出的" + KEY_ZH[role] + "（第 3 个参数写明了）");
        for (const u of uses) if (u.meth === "encrypt" || u.meth === "decrypt") crypt(u, KEY_ZH[role] + "对象", true);
        continue;
      }
      if (made && endsWith(made, ["crypto", "Signature"]) && ms.has("init") && ms.has("sign") !== ms.has("verify")) {
        const role = ms.has("sign") ? "privateKey" : "publicKey";
        for (const u of uses) if (u.meth === "init" && u.args[0]) give(u.args[0], role, "KJUR.crypto.Signature 的 init 传入的" + KEY_ZH[role] + "（之后" + (role === "privateKey" ? "签名" : "验签") + "）");
      }
    }
  }
  const ciphers = new Set(got.keys()), digests = /* @__PURE__ */ new Set();
  nameDigestFunctions(ast, constants, { bindingOf, returning, lastName: lastName2, converts: (n) => CONVERT.test(n), record: (b, name, fact) => {
    if (!ciphers.has(b)) {
      record2(b, name, fact);
      digests.add(b);
    }
  } });
  const isFn2 = (b) => b.path.isFunctionDeclaration() && b.constantViolations.length === 0 || !!definition(b)?.isFunction();
  const out = [];
  for (const [b, e] of got) {
    if (e.names.size !== 1 || typeof b.identifier.start !== "number") continue;
    const o = toOriginal(b.identifier.start);
    if (!o.exact) continue;
    out.push({ declStart: o.offset, original: b.identifier.name, name: [...e.names][0], facts: e.facts.slice(0, 3), constant: isFixedBinding(b), ...isFn2(b) ? { fn: true } : {}, ...digests.has(b) ? { digest: true } : {} });
  }
  return out.sort((a, b) => a.declStart - b.declStart);
}
const sub = (p, k) => p.get(k);
const subs = (p, k) => p.get(k);
const strip = (p) => {
  let x = p;
  while (libExports.isParenthesizedExpression(x.node)) x = sub(x, "expression");
  return x;
};
const ancestors = (p) => {
  const out = [];
  for (let x = p; x; x = x.parentPath) out.push(x);
  return out.reverse();
};
function treeOrder(a, b) {
  const x = ancestors(a), y = ancestors(b);
  let i = 0;
  while (i < x.length && i < y.length && x[i].node === y[i].node) i++;
  if (i === x.length || i === y.length || i === 0) return 0;
  const p = x[i], q = y[i], keys = libExports.VISITOR_KEYS[x[i - 1].node.type] ?? [];
  const slot = (z) => keys.indexOf(z.listKey ?? z.key);
  const d = slot(p) - slot(q) || Number(p.key) - Number(q.key);
  return d < 0 ? -1 : d > 0 ? 1 : 0;
}
function alwaysRuns(p, fn) {
  const body = fn.node.body;
  if (!libExports.isBlockStatement(body)) return false;
  for (let q = p; q?.parentPath; q = q.parentPath) {
    const parent = q.parent, key = q.listKey ?? q.key;
    if (parent === body) return true;
    const ok = libExports.isSequenceExpression(parent) || libExports.isExpressionStatement(parent) || libExports.isVariableDeclaration(parent) || libExports.isParenthesizedExpression(parent) || libExports.isUnaryExpression(parent) || libExports.isBinaryExpression(parent) || libExports.isArrayExpression(parent) || libExports.isObjectExpression(parent) || libExports.isObjectProperty(parent) || libExports.isCallExpression(parent) || libExports.isNewExpression(parent) || libExports.isMemberExpression(parent) || libExports.isTemplateLiteral(parent) || libExports.isReturnStatement(parent) || libExports.isThrowStatement(parent) || libExports.isVariableDeclarator(parent) && key === "init" || libExports.isAssignmentExpression(parent) && !/^(?:&&|\|\||\?\?)=$/.test(parent.operator) || (libExports.isIfStatement(parent) || libExports.isConditionalExpression(parent)) && key === "test" || libExports.isLogicalExpression(parent) && key === "left" || libExports.isForStatement(parent) && key === "init";
    if (!ok) return false;
  }
  return false;
}
function singleWrite(b, mayWrite = evalMayWrite) {
  const d = b?.path.node;
  if (!b || !["var", "let", "const"].includes(b.kind) || libExports.isProgram(b.scope.block) || !libExports.isVariableDeclarator(d) || !libExports.isIdentifier(d.id)) return null;
  const decl = b.path.parentPath;
  if (!decl || !libExports.isVariableDeclaration(decl.node) || libExports.isForXStatement(decl.parent) && decl.key === "left") return null;
  let at2, value;
  if (d.init) {
    if (b.constantViolations.length) return null;
    at2 = b.path;
    value = sub(b.path, "init");
  } else {
    const w = b.constantViolations[0];
    if (b.constantViolations.length !== 1 || !libExports.isAssignmentExpression(w.node, { operator: "=" }) || !libExports.isIdentifier(w.node.left, { name: b.identifier.name })) return null;
    at2 = w;
    value = sub(w, "right");
  }
  const fn = at2.getFunctionParent();
  if (!fn || fn.node !== b.scope.getFunctionParent()?.path.node || !alwaysRuns(at2, fn) || mayWrite(b.scope.block, b.identifier.name)) return null;
  return { at: at2, value, fn };
}
class RunOrder {
  /** 函数 → 直接写在它里面的函数声明 → 提到这个声明的地方 */
  hoisted = /* @__PURE__ */ new Map();
  early = /* @__PURE__ */ new Map();
  hoistedOf(fn) {
    const had = this.hoisted.get(fn.node);
    if (had) return had;
    const found = /* @__PURE__ */ new Map();
    fn.traverse({
      Function(p) {
        if (libExports.isFunctionDeclaration(p.node)) {
          const name = p.node.id?.name, b = name ? p.parentPath.scope.getBinding(name) : void 0;
          found.set(p.node, b ? b.referencePaths : []);
        }
        p.skip();
      }
    });
    this.hoisted.set(fn.node, found);
    return found;
  }
  /** 在 w 这次赋值完成之前就可能被调用的函数声明 */
  earlyOf(w) {
    const had = this.early.get(w.at.node);
    if (had) return had;
    const out = /* @__PURE__ */ new Set(), all = this.hoistedOf(w.fn);
    let grown = true;
    while (grown) {
      grown = false;
      for (const [node, refs] of all) {
        if (out.has(node)) continue;
        const reachable = refs.some((r) => {
          const top = topFunction(r, w.fn);
          if (top && all.has(top.node)) return top.node !== node && out.has(top.node);
          return treeOrder(w.at, r) !== -1;
        });
        if (reachable) {
          out.add(node);
          grown = true;
        }
      }
    }
    this.early.set(w.at.node, out);
    return out;
  }
  /** read 一定在 w 这次赋值之后执行 */
  after(w, read) {
    const top = topFunction(read, w.fn);
    if (top === void 0) return false;
    if (!top) return treeOrder(w.at, read) === -1;
    return libExports.isFunctionDeclaration(top.node) ? !this.earlyOf(w).has(top.node) : treeOrder(w.at, top) === -1;
  }
}
function topFunction(p, fn) {
  let top = null;
  for (let x = p; x; x = x.parentPath) {
    if (x.node === fn.node) return top;
    if (libExports.isFunction(x.node)) top = x;
  }
  return void 0;
}
function iifeArgument(b, mayWrite = evalMayWrite) {
  if (!b || b.kind !== "param" || b.constantViolations.length) return null;
  const fn = b.scope.path, n = fn.node, name = b.identifier.name;
  if (!(libExports.isFunctionExpression(n) || libExports.isArrowFunctionExpression(n)) || n.generator || n.async || n.params.some((p) => !libExports.isIdentifier(p))) return null;
  const index = n.params.findIndex((p) => libExports.isIdentifier(p, { name }));
  if (index < 0 || n.params.filter((p) => libExports.isIdentifier(p, { name })).length !== 1 || calledByName(fn)) return null;
  let callee = fn, shift = 0;
  while (callee.parentPath && libExports.isParenthesizedExpression(callee.parent)) callee = callee.parentPath;
  const m = callee.parent;
  if (libExports.isMemberExpression(m) && m.object === callee.node && !m.computed && libExports.isIdentifier(m.property, { name: "call" })) {
    callee = callee.parentPath;
    shift = 1;
  }
  if (!callee.parentPath || !libExports.isCallExpression(callee.parent) || callee.parent.callee !== callee.node) return null;
  const args = subs(callee.parentPath, "arguments"), at2 = index + shift;
  if (!args[at2] || args.slice(0, at2 + 1).some((x) => !libExports.isExpression(x.node)) || mayWrite(n, name) || usesArguments(fn)) return null;
  return args[at2];
}
function calledByName(fn) {
  const id2 = libExports.isFunctionExpression(fn.node) ? fn.node.id : null;
  return !!id2 && !!fn.scope.getBinding(id2.name)?.referenced;
}
function usesArguments(fn) {
  let found = false;
  fn.traverse({
    Function(p) {
      if (!libExports.isArrowFunctionExpression(p.node)) p.skip();
    },
    Identifier(p) {
      if (p.node.name === "arguments" && p.isReferencedIdentifier()) {
        found = true;
        p.stop();
      }
    }
  });
  return found;
}
let Reject$1 = class Reject extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};
const range$1 = (n) => ({
  start: n && typeof n.start === "number" ? n.start : null,
  end: n && typeof n.end === "number" ? n.end : null
});
const compact$2 = (n) => generate(n, { compact: true }).code.slice(0, 200);
function stripLoc(n) {
  libExports.traverseFast(n, (x) => {
    x.start = void 0;
    x.end = void 0;
    x.loc = null;
    delete x.extra?.parenthesized;
  });
  return n;
}
const isLiteralValue = (v) => libExports.isStringLiteral(v) || libExports.isNumericLiteral(v) || libExports.isBooleanLiteral(v) || libExports.isNullLiteral(v) || libExports.isUnaryExpression(v, { operator: "-" }) && libExports.isNumericLiteral(v.argument);
const evalCache$1 = /* @__PURE__ */ new WeakMap();
function evalBlocksProof(block, name, ownKeys) {
  let byName2 = evalCache$1.get(block);
  if (!byName2) {
    byName2 = /* @__PURE__ */ new Map();
    evalCache$1.set(block, byName2);
  }
  const ck = name + "|" + [...ownKeys].join(",");
  if (byName2.has(ck)) return byName2.get(ck);
  let reason = null;
  libExports.traverseFast(block, (n) => {
    if (reason) return;
    if (libExports.isWithStatement(n)) {
      reason = "所在函数里有 with 语句";
      return;
    }
    if (!libExports.isCallExpression(n) || !libExports.isIdentifier(n.callee, { name: "eval" })) return;
    const arg = n.arguments[0];
    if (n.arguments.length !== 1 || !libExports.isStringLiteral(arg)) {
      reason = "所在函数里有参数不是字符串字面量的直接 eval，执行的代码未知";
      return;
    }
    reason = evalCodeProblem(arg.value, name, ownKeys);
  });
  byName2.set(ck, reason);
  return reason;
}
function evalCodeProblem(code, name, ownKeys) {
  let ast;
  try {
    ast = parseCode(code);
  } catch {
    return "直接 eval 的字符串无法解析";
  }
  let problem = null;
  traverse$3(ast, {
    Program(p) {
      for (const [bn, b] of Object.entries(p.scope.bindings)) {
        if (bn === name && (b.kind === "var" || b.kind === "hoisted")) problem = "直接 eval 的代码声明了 " + name + "，会改写原绑定";
      }
    },
    WithStatement() {
      problem = problem ?? "直接 eval 的代码里有 with";
    },
    FunctionDeclaration(p) {
      if (p.node.id && p.node.id.name === name && !p.getFunctionParent()) problem = problem ?? "直接 eval 的代码里（块中）声明了函数 " + name + "，会改写原绑定";
    },
    CallExpression(p) {
      if (libExports.isIdentifier(p.node.callee, { name: "eval" })) problem = problem ?? "直接 eval 的代码里还有直接 eval";
    },
    Identifier(p) {
      if (problem || p.node.name !== name || !p.isReferencedIdentifier()) return;
      if (p.scope.getBinding(name)) return;
      const m = p.parentPath;
      if (!m || !(m.isMemberExpression() || m.isOptionalMemberExpression()) || m.node.object !== p.node || isWriteContext(m)) {
        problem = "直接 eval 的代码里 " + name + " 被写入或传出";
        return;
      }
      const k = constKeyOf(m);
      if (k !== null && MUTATOR_KEYS.has(k)) problem = "直接 eval 的代码里调用了会改写对象的内置方法 " + k;
      else if (k !== null && !ownKeys.has(k) && isCalleeSlot(m)) problem = "直接 eval 的代码里以 " + name + " 为 this 调用继承的方法 " + k;
    }
  });
  return problem;
}
function usesThis(fn) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (libExports.isThisExpression(n)) {
      found = true;
      return;
    }
    if (libExports.isCallExpression(n) && libExports.isIdentifier(n.callee, { name: "eval" })) {
      found = true;
      return;
    }
    for (const k of libExports.VISITOR_KEYS[n.type] || []) {
      const v = n[k];
      for (const c of Array.isArray(v) ? v : v ? [v] : []) {
        if (!c || typeof c.type !== "string") continue;
        if (libExports.isFunction(c) && !libExports.isArrowFunctionExpression(c)) continue;
        visit(c);
      }
    }
  };
  for (const p of fn.params) visit(p);
  visit(fn.body);
  return found;
}
const proxyCache = /* @__PURE__ */ new WeakMap();
function proxySpecOf(fn, table) {
  if (!proxyCache.has(fn)) proxyCache.set(fn, computeProxySpec(fn));
  const spec = proxyCache.get(fn);
  return spec && aliasReadsSafe(spec, table) ? spec : null;
}
function aliasReadsSafe(spec, table) {
  const list = table.parentPath?.container;
  const before = (d) => {
    const st = d.parentPath, own = table.parentPath;
    if (!d.isVariableDeclarator() || !st || !own || !Array.isArray(list) || st.container !== list) return false;
    return st.node === own.node ? d.key < table.key : st.key < own.key;
  };
  return spec.aliasReads.every((name) => {
    if (spec.params.includes(name)) return true;
    const b = table.scope.getBinding(name);
    return !!b && (b.kind === "var" || b.kind === "hoisted" || b.kind === "param" || (b.kind === "const" || b.kind === "let") && before(b.path));
  });
}
function computeProxySpec(fn) {
  if (!libExports.isFunctionExpression(fn) || fn.async || fn.generator) return null;
  const params = [];
  for (const p of fn.params) {
    if (!libExports.isIdentifier(p) || params.includes(p.name) || p.name === "arguments") return null;
    params.push(p.name);
  }
  if (fn.body.body.length === 0 || fn.body.directives && fn.body.directives.length > 0) return null;
  const aliasReads = [];
  for (const st of fn.body.body.slice(0, -1)) {
    if (!libExports.isVariableDeclaration(st) || !/^(?:var|let|const)$/.test(st.kind)) return null;
    for (const d of st.declarations) {
      if (!libExports.isIdentifier(d.id) || params.includes(d.id.name) || d.id.name === "arguments") return null;
      if (d.init == null) continue;
      if (!libExports.isIdentifier(d.init)) return null;
      const from = d.init.name, local = fn.body.body.flatMap((x) => libExports.isVariableDeclaration(x) ? x.declarations.map((y) => ({ kind: x.kind, y })) : []).find((x) => libExports.isIdentifier(x.y.id) && x.y.id.name === from);
      if (local && local.kind !== "var") return null;
      if (!local) aliasReads.push(from);
    }
  }
  const ret = fn.body.body[fn.body.body.length - 1];
  if (!libExports.isReturnStatement(ret) || !ret.argument) return null;
  const expr = ret.argument;
  const order = [];
  const conditional = /* @__PURE__ */ new Set();
  const typeofParams = /* @__PURE__ */ new Set();
  let ok = true;
  const effect = () => {
    if (order.length < params.length) ok = false;
  };
  const visit = (n, cond) => {
    if (!ok) return;
    if (libExports.isIdentifier(n)) {
      if (!params.includes(n.name)) {
        ok = false;
        return;
      }
      order.push(n.name);
      if (cond) conditional.add(n.name);
      return;
    }
    if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n) || libExports.isNullLiteral(n)) return;
    if (libExports.isUnaryExpression(n) && n.operator !== "delete") {
      if (n.operator === "typeof" && libExports.isIdentifier(n.argument)) typeofParams.add(n.argument.name);
      visit(n.argument, cond);
      if (n.operator === "+" || n.operator === "-" || n.operator === "~") effect();
      return;
    }
    if (libExports.isBinaryExpression(n)) {
      if (libExports.isPrivateName(n.left)) {
        ok = false;
        return;
      }
      visit(n.left, cond);
      visit(n.right, cond);
      if (n.operator !== "===" && n.operator !== "!==") effect();
      return;
    }
    if (libExports.isLogicalExpression(n)) {
      visit(n.left, cond);
      visit(n.right, true);
      return;
    }
    if (libExports.isConditionalExpression(n)) {
      visit(n.test, cond);
      visit(n.consequent, true);
      visit(n.alternate, true);
      return;
    }
    if (libExports.isCallExpression(n) || libExports.isNewExpression(n)) {
      if (libExports.isV8IntrinsicIdentifier(n.callee) || libExports.isSuper(n.callee)) {
        ok = false;
        return;
      }
      visit(n.callee, cond);
      for (const a of n.arguments) {
        if (!libExports.isExpression(a)) {
          ok = false;
          return;
        }
        visit(a, cond);
      }
      effect();
      return;
    }
    if (libExports.isMemberExpression(n)) {
      visit(n.object, cond);
      if (n.computed) visit(n.property, cond);
      else if (!libExports.isIdentifier(n.property)) ok = false;
      effect();
      return;
    }
    ok = false;
  };
  visit(expr, false);
  if (!ok) return null;
  if (order.length !== params.length || order.some((name, i) => name !== params[i])) return null;
  return { params, expr, conditional, typeofParams, aliasReads };
}
function isSafeArg(arg) {
  const n = arg.node;
  if (libExports.isUnaryExpression(n) && (n.operator === "!" || n.operator === "typeof" || n.operator === "void")) return isSafeArg(arg.get("argument"));
  if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n) || libExports.isNullLiteral(n)) return true;
  if (libExports.isIdentifier(n)) {
    const b = arg.scope.getBinding(n.name);
    return !!b && (b.kind === "var" || b.kind === "param" || b.kind === "hoisted");
  }
  return false;
}
function instantiate(spec, args) {
  const byName2 = new Map(spec.params.map((p, i) => [p, args[i]]));
  const build = (n, parent, key) => {
    if (libExports.isIdentifier(n) && !(parent && libExports.isMemberExpression(parent) && key === "property" && !parent.computed)) {
      const arg = byName2.get(n.name);
      const inCalleeSlot = !!parent && ((libExports.isCallExpression(parent) || libExports.isNewExpression(parent)) && key === "callee");
      if (inCalleeSlot && (libExports.isMemberExpression(arg) || libExports.isOptionalMemberExpression(arg) || libExports.isIdentifier(arg, { name: "eval" }))) {
        return libExports.sequenceExpression([libExports.numericLiteral(0), arg]);
      }
      return arg;
    }
    const copy = { ...n };
    for (const k of libExports.VISITOR_KEYS[n.type] || []) {
      const v = n[k];
      if (Array.isArray(v)) copy[k] = v.map((c) => c && typeof c.type === "string" ? build(c, n, k) : c);
      else if (v && typeof v.type === "string") copy[k] = build(v, n, k);
    }
    copy.start = void 0;
    copy.end = void 0;
    copy.loc = null;
    copy.leadingComments = null;
    copy.trailingComments = null;
    copy.innerComments = null;
    if (copy.extra) copy.extra = { ...copy.extra, parenthesized: false };
    return copy;
  };
  return build(spec.expr, null, null);
}
function staticKey(m) {
  if (!m.computed && libExports.isIdentifier(m.property)) return m.property.name;
  if (m.computed && libExports.isStringLiteral(m.property)) return m.property.value;
  return null;
}
const MUTATOR_KEYS = /* @__PURE__ */ new Set(["__defineGetter__", "__defineSetter__", "__proto__"]);
const OBJECT_ASSUMPTIONS = [
  "动态键（例如没有运行时证据的解码调用算出的键）在运行时只落在对象自己的属性上，或落在不改写对象的内置方法上",
  "页面没有在 Object.prototype 上添加会改写 this 的方法或访问器"
];
function constKeyOf(m) {
  const node = m.node;
  if (!node.computed) return libExports.isIdentifier(node.property) ? node.property.name : null;
  if (libExports.isStringLiteral(node.property)) return node.property.value;
  if (libExports.isNumericLiteral(node.property)) return String(node.property.value);
  try {
    const r = m.get("property").evaluate();
    if (r.confident && (typeof r.value === "string" || typeof r.value === "number")) return String(r.value);
  } catch {
  }
  return null;
}
function isCalleeSlot(m) {
  const p = m.parentPath;
  if (!p) return false;
  if ((p.isCallExpression() || p.isOptionalCallExpression() || p.isNewExpression()) && p.node.callee === m.node) return true;
  if (p.isTaggedTemplateExpression() && p.node.tag === m.node) return true;
  return false;
}
function isWriteContext(m) {
  const p = m.parentPath;
  if (!p) return false;
  if (p.isAssignmentExpression() && p.node.left === m.node) return true;
  if (p.isUpdateExpression()) return true;
  if (p.isUnaryExpression({ operator: "delete" })) return true;
  if ((p.isForInStatement() || p.isForOfStatement()) && p.node.left === m.node) return true;
  if (p.isArrayPattern() || p.isRestElement() || p.isAssignmentPattern() && p.node.left === m.node) return true;
  if (p.isObjectProperty() && p.parentPath?.isObjectPattern() && p.node.value === m.node) return true;
  return false;
}
function checkInert(stmt, fnScope, tableOf, upTo) {
  const roots = upTo !== void 0 && stmt.isVariableDeclaration() ? stmt.get("declarations").slice(0, upTo + 1) : [stmt];
  for (const root of roots) root.traverse({
    Function(p) {
      let q = p;
      while (q && q.parentPath && (q.parentPath.isObjectProperty() || q.parentPath.isObjectExpression() || q.parentPath.isArrayExpression())) q = q.parentPath;
      if (!q || !q.parentPath || !q.parentPath.isVariableDeclarator() || q.key !== "init") {
        throw new Reject$1("init-runs-local-code", "声明里的函数表达式不是直接存进变量（可能在对象建好之前被外部代码调用）");
      }
      p.skip();
    },
    Class(p) {
      throw new Reject$1("init-runs-local-code", "声明里有类定义（静态字段 / 静态块会在声明时执行）");
    },
    CallExpression(p) {
      if (libExports.isFunction(p.node.callee)) throw new Reject$1("init-runs-local-code", "声明里立即调用了本函数里的函数");
      if (libExports.isIdentifier(p.node.callee, { name: "eval" })) throw new Reject$1("init-runs-local-code", "对象建好之前，声明里有直接 eval，它的代码能调用本函数里的函数");
    },
    NewExpression(p) {
      if (libExports.isFunction(p.node.callee) || libExports.isClass(p.node.callee)) throw new Reject$1("init-runs-local-code", "声明里立即构造了本函数里的函数");
    },
    TaggedTemplateExpression(p) {
      if (libExports.isFunction(p.node.tag)) throw new Reject$1("init-runs-local-code", "声明里立即调用了本函数里的函数");
    },
    Identifier(p) {
      if (!p.isReferencedIdentifier()) return;
      const b = p.scope.getBinding(p.node.name);
      if (!b || b.scope !== fnScope) return;
      if (b.kind === "param") return;
      const parent = p.parentPath;
      if (parent?.isMemberExpression() && parent.node.object === p.node && staticKey(parent.node) !== null && !isWriteContext(parent) && !isCalleeSlot(parent) && tableOf(b)) return;
      const isCallee2 = !!parent && (parent.isCallExpression() || parent.isNewExpression()) && parent.node.callee === p.node;
      if (isCallee2 && b.path.isVariableDeclarator()) {
        const init = b.path.node.init;
        if (libExports.isIdentifier(init)) {
          const ob = b.path.scope.getBinding(init.name);
          if (!ob || ob.scope !== fnScope) return;
        }
      }
      throw new Reject$1("init-runs-local-code", "对象建好之前，声明里读取或调用了本函数里的 " + p.node.name);
    }
  });
}
class Unwritten {
  /** 正在证明的（先假设没被改过）和这一次里已经证明的 */
  state = /* @__PURE__ */ new Map();
  constructor(first) {
    this.state.set(first.binding, first);
  }
  /** 绑定是没被改过的对象表：返回它的属性 */
  table(b) {
    const known = this.state.get(b);
    if (known !== void 0) return known;
    const declPath = b.path;
    if (!declPath.isVariableDeclarator() || !objectInit(declPath.node)) {
      this.state.set(b, null);
      return null;
    }
    const info = { name: b.identifier.name, declPath, binding: b, props: /* @__PURE__ */ new Map() };
    this.state.set(b, info);
    try {
      prove(info, this);
    } catch (e) {
      if (!(e instanceof Reject$1)) throw e;
      let later = false;
      for (const [k, v] of [...this.state]) {
        if (later && v) this.state.delete(k);
        if (k === b) later = true;
      }
      this.state.set(b, null);
      return null;
    }
    return info;
  }
  /** 表没被改过时表达式的值；只算字面量、表里的字面量、比较和包装函数，算不出的 undefined */
  value(n, scope, args, depth) {
    if (!n || depth > 12) return void 0;
    if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n)) return n.value;
    if (libExports.isIdentifier(n)) return args.get(n.name);
    if (libExports.isUnaryExpression(n, { operator: "!" })) {
      const v = this.value(n.argument, scope, args, depth + 1);
      return v === void 0 ? void 0 : !v;
    }
    if (libExports.isBinaryExpression(n) && /^[!=]==?$/.test(n.operator)) {
      const a = this.value(n.left, scope, args, depth + 1), b2 = a === void 0 ? void 0 : this.value(n.right, scope, args, depth + 1);
      return a === void 0 || b2 === void 0 || typeof a !== typeof b2 ? void 0 : a === b2 === (n.operator[0] === "=");
    }
    const call = libExports.isCallExpression(n), m = call ? n.callee : n;
    if (!libExports.isMemberExpression(m) || !libExports.isIdentifier(m.object) || args.has(m.object.name)) return void 0;
    const key = staticKey(m), b = scope.getBinding(m.object.name), info = key !== null && b ? this.table(b) : null, got = info?.props.get(key)?.value;
    if (!info || !got) return void 0;
    const home = info.declPath.scope;
    if (!call) return this.value(got, home, /* @__PURE__ */ new Map(), depth + 1);
    if (!libExports.isFunctionExpression(got) || got.async || got.generator || !got.params.every((p) => libExports.isIdentifier(p))) return void 0;
    const body = got.body.body, ret = body[body.length - 1], names = new Set(got.params.map((p) => p.name));
    if (!libExports.isReturnStatement(ret) || !body.slice(0, -1).every((st) => libExports.isVariableDeclaration(st) && st.declarations.every((d) => {
      if (!libExports.isIdentifier(d.id) || !(d.init == null || libExports.isIdentifier(d.init)) || names.has(d.id.name)) return false;
      names.add(d.id.name);
      return true;
    }))) return void 0;
    const inner = /* @__PURE__ */ new Map();
    for (let i = 0; i < got.params.length; i++) {
      const v = this.value(n.arguments[i], scope, args, depth + 1);
      if (v === void 0) return void 0;
      inner.set(got.params[i].name, v);
    }
    let hidden = false;
    libExports.traverseFast(ret, (x) => {
      if (libExports.isMemberExpression(x) && libExports.isIdentifier(x.object) && names.has(x.object.name)) hidden = true;
    });
    return hidden ? void 0 : this.value(ret.argument, home, inner, depth + 1);
  }
  /** 这个位置永远执行不到 */
  unreachable(at2) {
    for (let p = at2; p?.parentPath; p = p.parentPath) {
      const up = p.parentPath.node;
      if ((libExports.isIfStatement(up) || libExports.isConditionalExpression(up)) && p.key !== "test") {
        const v = this.value(up.test, p.parentPath.scope, /* @__PURE__ */ new Map(), 0);
        if (v !== void 0 && !!v === (p.key === "alternate")) return true;
      } else if (libExports.isLogicalExpression(up) && p.key === "right" && up.operator !== "??") {
        const v = this.value(up.left, p.parentPath.scope, /* @__PURE__ */ new Map(), 0);
        if (v !== void 0 && !!v === (up.operator === "||")) return true;
      }
    }
    return false;
  }
}
function prove(info, unwritten = new Unwritten(info)) {
  const { binding, declPath, name } = info;
  if (libExports.isProgram(binding.scope.block)) throw new Reject$1("global-binding", name + " 声明在脚本顶层，是全局变量，别的脚本可能改写");
  if (binding.path.node !== declPath.node || !["var", "let", "const"].includes(binding.kind)) throw new Reject$1("reassigned", name + " 不是这条声明定义的变量");
  const stmt = declPath.parentPath;
  const body = stmt.parentPath;
  const fn = body?.parentPath;
  if (!stmt.isVariableDeclaration() || !body?.isBlockStatement() || !fn?.isFunction() || stmt.listKey !== "body" || typeof stmt.key !== "number") {
    throw new Reject$1("not-function-top", name + " 的声明不在函数体的语句列表里");
  }
  const ownKeys = /* @__PURE__ */ new Set();
  for (const p of declPath.node.init.properties) {
    if (libExports.isObjectProperty(p) && !p.computed) {
      if (libExports.isIdentifier(p.key)) ownKeys.add(p.key.name);
      else if (libExports.isStringLiteral(p.key)) ownKeys.add(p.key.value);
    }
  }
  const evalProblem = evalBlocksProof(fn.node, name, ownKeys);
  if (evalProblem) throw new Reject$1("eval-or-with", evalProblem + "，绑定分析不可信");
  if (!fn.node.params.every((p) => libExports.isIdentifier(p))) throw new Reject$1("non-simple-params", "函数参数有默认值、解构或剩余参数");
  const tableOf = (b) => unwritten.table(b);
  const siblings = body.get("body");
  for (let i = 0; i < stmt.key; i++) {
    const s = siblings[i];
    if (s.isFunctionDeclaration()) continue;
    if (s.isVariableDeclaration()) {
      checkInert(s, fn.scope, tableOf);
      continue;
    }
    try {
      checkInert(s, fn.scope, tableOf);
    } catch (e) {
      if (e instanceof Reject$1) throw new Reject$1("not-function-top", name + " 的声明之前有会执行的语句（第 " + (i + 1) + " 条），它能碰到本函数里的东西：" + e.message.replace(/^对象建好之前，声明里/, ""));
      throw e;
    }
  }
  checkInert(stmt, fn.scope, tableOf, stmt.node.declarations.indexOf(declPath.node));
  const obj = declPath.node.init;
  for (const p of obj.properties) {
    if (!libExports.isObjectProperty(p) || p.computed) throw new Reject$1("non-plain-literal", "对象字面量里有计算键、方法、getter/setter 或展开");
    const key = libExports.isIdentifier(p.key) ? p.key.name : libExports.isStringLiteral(p.key) ? p.key.value : null;
    if (key === null) throw new Reject$1("non-plain-literal", "对象字面量里有数字等非字符串键");
    if (key === "__proto__") throw new Reject$1("non-plain-literal", "对象字面量设置了 __proto__");
    if (info.props.has(key)) throw new Reject$1("duplicate-key", "属性 " + key + " 出现了两次");
    if (!libExports.isExpression(p.value)) throw new Reject$1("non-plain-literal", "属性 " + key + " 的值不是表达式");
    if (libExports.isFunction(p.value) && !libExports.isArrowFunctionExpression(p.value) && usesThis(p.value)) {
      throw new Reject$1("function-uses-this", "属性 " + key + " 的函数用到了 this（或有直接 eval，字符串里可能用 this），调用时可能改写对象");
    }
    info.props.set(key, { prop: p, value: p.value });
  }
  for (const v of binding.constantViolations) if (!unwritten.unreachable(v)) throw new Reject$1("reassigned", name + " 在别处被重新赋值或重复声明");
  for (const r of binding.referencePaths) {
    const problem = useProblem(info, r);
    if (problem && !unwritten.unreachable(r)) throw problem;
  }
}
function useProblem(info, r) {
  const { name } = info;
  const m = r.parentPath;
  if (!m || !(m.isMemberExpression() || m.isOptionalMemberExpression()) || m.node.object !== r.node) {
    return new Reject$1("escapes", name + " 本身被传出、赋值或参与运算（第 " + (r.node.loc?.start.line ?? "?") + " 行），可能在别处被改写");
  }
  if (isWriteContext(m)) return new Reject$1("written", name + " 的属性被写入、自增或删除（第 " + (r.node.loc?.start.line ?? "?") + " 行）");
  const k = constKeyOf(m);
  if (k !== null && MUTATOR_KEYS.has(k) && !info.props.has(k)) {
    return new Reject$1("written", name + "." + k + " 是会改写对象的内置方法（第 " + (r.node.loc?.start.line ?? "?") + " 行）");
  }
  if (k !== null && !info.props.has(k) && isCalleeSlot(m)) {
    return new Reject$1("escapes", "以 " + name + " 为 this 调用继承的方法 " + k + "（例如 valueOf 会返回对象本身，第 " + (r.node.loc?.start.line ?? "?") + " 行），对象可能被泄漏后改写");
  }
  return null;
}
function readOnlyProperties(binding) {
  const declPath = binding.path;
  if (!declPath.isVariableDeclarator() || !objectInit(declPath.node)) return null;
  const info = { name: binding.identifier.name, declPath, binding, props: /* @__PURE__ */ new Map() };
  try {
    prove(info);
  } catch (e) {
    if (e instanceof Reject$1) return null;
    throw e;
  }
  return info.props;
}
const RESERVED_KEY_WORDS = /* @__PURE__ */ new Set(["__proto__", "constructor"]);
function inertValue(n) {
  if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n) || libExports.isNullLiteral(n) || libExports.isBigIntLiteral(n)) return true;
  if (libExports.isTemplateLiteral(n)) return n.expressions.length === 0;
  if (libExports.isFunctionExpression(n) || libExports.isArrowFunctionExpression(n)) return true;
  if (libExports.isUnaryExpression(n)) return n.operator !== "delete" && n.operator !== "typeof" && inertValue(n.argument);
  if (libExports.isBinaryExpression(n)) return !libExports.isPrivateName(n.left) && n.operator !== "in" && n.operator !== "instanceof" && inertValue(n.left) && inertValue(n.right);
  if (libExports.isLogicalExpression(n)) return inertValue(n.left) && inertValue(n.right);
  return false;
}
function readsTable(n, own, scope) {
  if (!libExports.isMemberExpression(n) || !libExports.isIdentifier(n.object) || n.object.name === own) return false;
  const key = staticKey(n), d = scope.getBinding(n.object.name)?.path.node;
  return key !== null && !!d && objectInit(d) && d.init.properties.every((p) => libExports.isObjectProperty(p) && !p.computed);
}
const objectInit = (n) => n.type === "VariableDeclarator" && libExports.isIdentifier(n.id) && libExports.isObjectExpression(n.init);
function assemblyKey(a, name) {
  if (!libExports.isAssignmentExpression(a, { operator: "=" }) || !libExports.isMemberExpression(a.left) || !libExports.isIdentifier(a.left.object, { name })) return null;
  const m = a.left;
  const k = m.computed ? libExports.isStringLiteral(m.property) ? m.property.value : null : libExports.isIdentifier(m.property) ? m.property.name : null;
  return k === null || k === "__proto__" ? null : k;
}
function foldObjectAssembly(ast) {
  const plans = [];
  const empties = /* @__PURE__ */ new Set();
  walk$1(ast, (n) => {
    if (n.type !== "BlockStatement") return;
    const l = n.body;
    for (let i = 0; i + 1 < l.length; i++) {
      const d = l[i], next = l[i + 1];
      if (!libExports.isVariableDeclaration(d) || !libExports.isExpressionStatement(next)) continue;
      const x = d.declarations[d.declarations.length - 1], to = libExports.isSequenceExpression(next.expression) ? next.expression.expressions : [next.expression];
      if (objectInit(x) && x.init.properties.length === 0 && to.every((a) => assemblyKey(a, x.id.name) !== null)) empties.add(x);
    }
  });
  traverseWhere(ast, (n) => empties.has(n), {
    VariableDeclarator(dp) {
      const id2 = dp.node.id;
      const init = dp.node.init;
      if (!libExports.isIdentifier(id2) || !libExports.isObjectExpression(init) || init.properties.length > 0) return;
      const decl = dp.parentPath;
      if (!decl?.isVariableDeclaration() || decl.node.declarations[decl.node.declarations.length - 1] !== dp.node) return;
      const block = decl.parentPath;
      if (!block?.isBlockStatement() || !block.parentPath?.isFunction() || typeof decl.key !== "number") return;
      const name = id2.name;
      const binding = dp.scope.getBinding(name);
      if (!binding || binding.path.node !== dp.node || binding.constantViolations.length > 0) return;
      const stmts = block.node.body;
      const props = [];
      const keys = [];
      let i = decl.key + 1;
      for (; i < stmts.length; i++) {
        const st = stmts[i];
        if (!libExports.isExpressionStatement(st)) break;
        const parts = libExports.isSequenceExpression(st.expression) ? st.expression.expressions : [st.expression];
        const ks = parts.map((a) => assemblyKey(a, name));
        if (ks.some((k) => k === null)) break;
        for (let j = 0; j < parts.length; j++) {
          const k = ks[j];
          const v = parts[j].right;
          if (keys.includes(k) || !(inertValue(v) || readsTable(v, name, dp.scope))) return;
          keys.push(k);
          props.push(libExports.objectProperty(/^[A-Za-z_$][\w$]*$/.test(k) && !RESERVED_KEY_WORDS.has(k) ? libExports.identifier(k) : libExports.stringLiteral(k), v));
        }
      }
      if (props.length === 0) return;
      const assembled = stmts.slice(decl.key + 1, i);
      const inside2 = (n) => assembled.some((x) => n.start != null && x.start != null && x.end != null && n.start >= x.start && n.end <= x.end);
      const valueRefs = binding.referencePaths.filter((r) => inside2(r.node) && !(r.parentPath?.isMemberExpression() && r.parentPath.parentPath?.isAssignmentExpression() && r.parentPath.parentPath.node.left === r.parentPath.node));
      const outsideRefs = binding.referencePaths.filter((r) => !inside2(r.node));
      let alias = null;
      const next = stmts[i];
      if (valueRefs.length === 0 && outsideRefs.length === 1 && libExports.isVariableDeclaration(next) && next.declarations.length === 1) {
        const ad = next.declarations[0];
        if (libExports.isIdentifier(ad.id) && libExports.isIdentifier(ad.init, { name }) && outsideRefs[0].node === ad.init) alias = ad;
      }
      plans.push({ name, decl: decl.node, dp: dp.node, block: block.node, assembled, props, keys, alias });
    }
  });
  const out = [];
  for (const p of plans) {
    const body = p.block.body;
    const di = body.indexOf(p.decl);
    if (di < 0 || p.assembled.some((x, k) => body[di + 1 + k] !== x)) continue;
    const init = p.dp.init;
    init.properties.push(...p.props);
    const first = p.assembled[0];
    const last = p.assembled[p.assembled.length - 1];
    let objectName = p.name;
    if (p.alias && body[di + 1 + p.assembled.length] && body[di + 1 + p.assembled.length].declarations?.[0] === p.alias) {
      p.alias.init = init;
      p.decl.declarations.pop();
      objectName = p.alias.id.name;
    }
    body.splice(di + 1, p.assembled.length);
    if (p.decl.declarations.length === 0) body.splice(di, 1);
    out.push({
      kind: "object-assembly",
      object: objectName,
      key: p.keys.slice(0, 6).join(",") + (p.keys.length > 6 ? ",…" : ""),
      range: { start: first.start ?? null, end: last.end ?? null },
      original: compact$2(first).slice(0, 120),
      replaced: "并入对象字面量 " + objectName + " = {…}（" + p.keys.length + " 个属性" + (objectName !== p.name ? "，去掉中间变量 " + p.name : "") + "）",
      objectRange: range$1(init),
      propertyRange: range$1(init)
    });
  }
  if (out.length) traverse$3.cache?.clear?.();
  return out;
}
function inlineReadOnlyObjects(ast) {
  freshScopes(ast);
  const applied = [...foldObjectAssembly(ast)];
  if (applied.length) traverse$3.cache?.clear?.();
  const rejected = [];
  const proven = [];
  const candidates = [];
  const used = /* @__PURE__ */ new Set();
  walk$1(ast, (n) => {
    if (n.type === "MemberExpression" && libExports.isIdentifier(n.object)) {
      const k = staticKey(n);
      if (k !== null) used.add(n.object.name + "." + k);
    }
  });
  const inUse = (n) => objectInit(n) && n.init.properties.some((p) => libExports.isObjectProperty(p) && !p.computed && (libExports.isIdentifier(p.key) ? used.has(n.id.name + "." + p.key.name) : libExports.isStringLiteral(p.key) && used.has(n.id.name + "." + p.key.value)));
  traverseWhere(ast, inUse, {
    VariableDeclarator(p) {
      if (inUse(p.node)) candidates.push(p);
    }
  });
  for (const declPath of candidates) {
    const name = declPath.node.id.name;
    const binding = declPath.scope.getBinding(name);
    if (!binding) continue;
    const info = { name, declPath, binding, props: /* @__PURE__ */ new Map() };
    const plainKeys = /* @__PURE__ */ new Map();
    for (const p of declPath.node.init.properties) {
      if (libExports.isObjectProperty(p) && !p.computed && (libExports.isIdentifier(p.key) || libExports.isStringLiteral(p.key))) {
        plainKeys.set(libExports.isIdentifier(p.key) ? p.key.name : p.key.value, p.value);
      }
    }
    const work = binding.referencePaths.filter((r) => {
      const m = r.parentPath;
      if (!m?.isMemberExpression() || m.node.object !== r.node) return false;
      const key = staticKey(m.node);
      const v = key === null ? void 0 : plainKeys.get(key);
      if (!v) return false;
      const callee = m.parentPath?.isCallExpression() && m.parentPath.node.callee === m.node;
      return callee ? proxySpecOf(v, declPath) !== null : isLiteralValue(v) && !isWriteContext(m);
    });
    if (work.length === 0) continue;
    const objectRange = range$1(declPath.node);
    const loc = { line: declPath.node.loc?.start.line ?? 0, column: declPath.node.loc?.start.column ?? -1 };
    try {
      prove(info);
    } catch (e) {
      if (!(e instanceof Reject$1)) throw e;
      rejected.push({ object: name, objectRange, ...loc, code: e.code, message: e.message });
      continue;
    }
    proven.push({ object: name, objectRange, ...loc, assumptions: OBJECT_ASSUMPTIONS });
    const depth = (p) => {
      let d = 0;
      for (let q = p; q; q = q.parentPath) d++;
      return d;
    };
    const target = (r) => {
      const m = r.parentPath;
      const c = m.parentPath;
      return c?.isCallExpression() && c.node.callee === m.node ? c : m;
    };
    const refs = work.map((r) => ({ r, d: depth(target(r)) })).sort((a, b) => b.d - a.d).map((x) => x.r);
    const attached2 = (p) => {
      const c = p.container;
      return !!c && (Array.isArray(c) ? c[p.key] === p.node : c[p.key] === p.node);
    };
    for (const r of refs) {
      const m = r.parentPath;
      if (!m.node || m.node.object !== r.node || !attached2(m)) continue;
      const key = staticKey(m.node);
      const entry = info.props.get(key);
      const call = m.parentPath;
      if (call?.isCallExpression() && call.node.callee === m.node) {
        const spec = proxySpecOf(entry.value, declPath);
        if (!spec || call.node.optional || !attached2(call)) continue;
        const args = call.node.arguments;
        if (args.length !== spec.params.length || !args.every((a) => libExports.isExpression(a))) continue;
        const argPaths = call.get("arguments");
        if (spec.params.some((p, i) => spec.conditional.has(p) && !isSafeArg(argPaths[i]))) continue;
        if (spec.params.some((p, i) => spec.typeofParams.has(p) && libExports.isIdentifier(args[i]) && !argPaths[i].scope.getBinding(args[i].name))) continue;
        const before = { range: range$1(call.node), original: compact$2(call.node) };
        const next = instantiate(spec, args);
        call.replaceWith(next);
        applied.push({ kind: "object-proxy-call", object: name, key, range: before.range, original: before.original, replaced: compact$2(next), objectRange, propertyRange: range$1(entry.prop) });
      } else if (isLiteralValue(entry.value)) {
        const before = { range: range$1(m.node), original: compact$2(m.node) };
        const next = stripLoc(libExports.cloneNode(entry.value, true));
        m.replaceWith(next);
        applied.push({ kind: "object-constant", object: name, key, range: before.range, original: before.original, replaced: compact$2(next), objectRange, propertyRange: range$1(entry.prop) });
      }
    }
  }
  return { applied, rejected, proven };
}
const id = (n, name) => libExports.isIdentifier(n, { name });
const distinct = (...xs) => new Set(xs).size === xs.length && !xs.includes("arguments");
const numeric = (n) => libExports.isNumericLiteral(n) && Number.isSafeInteger(n.value) ? n.value : null;
function memo(b) {
  const fn = b.path.node;
  if (!libExports.isFunctionDeclaration(fn) || !fn.id || fn.async || fn.generator || fn.body.body.length !== 2 || b.kind !== "hoisted" || !libExports.isFunction(b.scope.block) || b.path.parent !== b.scope.block.body) return null;
  const [decl, ret] = fn.body.body;
  if (!libExports.isVariableDeclaration(decl) || decl.declarations.length !== 1 || !libExports.isReturnStatement(ret) || !libExports.isCallExpression(ret.argument)) return null;
  const { id: local, init } = decl.declarations[0], { callee, arguments: args } = ret.argument;
  if (!libExports.isIdentifier(local) || !init || !libExports.isAssignmentExpression(callee, { operator: "=" }) || !id(callee.left, fn.id.name) || b.constantViolations.length !== 1 || b.constantViolations[0].node !== callee) return null;
  const inner = callee.right;
  if (!libExports.isFunctionExpression(inner) || inner.id || inner.async || inner.generator || inner.body.body.length !== 1 || !libExports.isReturnStatement(inner.body.body[0]) || !fn.params.every((p) => libExports.isIdentifier(p)) || !inner.params.every((p) => libExports.isIdentifier(p))) return null;
  const params = fn.params.map((p) => p.name), names = inner.params.map((p) => p.name);
  if (!distinct(fn.id.name, local.name, ...params) || !distinct(local.name, ...names) || names.length !== params.length || args.length !== params.length || !params.every((p, i) => id(args[i], p))) return null;
  return { init, local: local.name, names, result: inner.body.body[0].argument };
}
function localCallsOnly(root) {
  const aliases = /* @__PURE__ */ new Set([root]);
  for (const b of aliases) for (const ref of b.referencePaths) {
    const p = ref.parentPath;
    if (!p) return false;
    if (libExports.isCallExpression(p.node) && p.node.callee === ref.node && p.node.arguments.length === 1 && numeric(p.node.arguments[0]) !== null) continue;
    if (!libExports.isVariableDeclarator(p.node) || p.node.init !== ref.node || !libExports.isIdentifier(p.node.id)) return false;
    const alias = p.scope.getBinding(p.node.id.name);
    if (!alias?.constant || alias.path.node !== p.node || !["var", "let", "const"].includes(alias.kind)) return false;
    aliases.add(alias);
  }
  return true;
}
function startsBody(call, decoder) {
  const seq = call.parentPath;
  const statement = seq?.isSequenceExpression() && call.key === 0 ? seq.parentPath : seq;
  const fn = decoder.scope.block;
  if (!statement?.isExpressionStatement() || !libExports.isFunction(fn) || !libExports.isBlockStatement(fn.body) || statement.parent !== fn.body || !fn.params.every((p) => libExports.isIdentifier(p)) || typeof statement.key !== "number") return false;
  return fn.body.body.slice(0, statement.key).every((s) => libExports.isFunctionDeclaration(s) || libExports.isVariableDeclaration(s) && s.declarations.every((d) => libExports.isIdentifier(d.id) && (!d.init || id(d.init, decoder.identifier.name))));
}
function shiftsLeft(s, name) {
  if (!libExports.isExpressionStatement(s) || !libExports.isCallExpression(s.expression)) return false;
  const m = s.expression.callee;
  return libExports.isMemberExpression(m) && !m.computed && id(m.property, "push") && id(rotationTarget(s.expression), name);
}
function rotation(call, decoder, table, base, budget) {
  const n = call.node;
  if (!libExports.isCallExpression(n) || n.arguments.length !== 1 || !libExports.isFunctionExpression(n.callee) || !startsBody(call, decoder)) return null;
  const fn = n.callee, param = fn.params[0], loop = fn.body.body[0];
  if (fn.async || fn.generator || fn.id || fn.params.length !== 1 || !libExports.isIdentifier(param) || fn.body.body.length !== 1 || !libExports.isForStatement(loop) || loop.test || loop.update || !libExports.isVariableDeclaration(loop.init) || loop.init.declarations.length !== 2) return null;
  const [d, a] = loop.init.declarations;
  if (!libExports.isIdentifier(d.id) || !libExports.isIdentifier(a.id) || !id(d.init, decoder.identifier.name) || !libExports.isCallExpression(a.init) || a.init.arguments.length || !id(a.init.callee, param.name) || !distinct(param.name, d.id.name, a.id.name, decoder.identifier.name, "parseInt") || call.scope.getBinding("parseInt")) return null;
  const body = libExports.isBlockStatement(loop.body) && loop.body.body.length === 1 ? loop.body.body[0] : loop.body;
  if (!libExports.isTryStatement(body) || body.finalizer || !body.handler || body.block.body.length !== 2 || body.handler.body.body.length !== 1 || body.handler.param && (!libExports.isIdentifier(body.handler.param) || body.handler.param.name === a.id.name)) return null;
  const [guard, shift] = body.block.body;
  if (!libExports.isIfStatement(guard) || guard.alternate || !libExports.isBreakStatement(guard.consequent) || guard.consequent.label || !libExports.isBinaryExpression(guard.test) || !["===", "=="].includes(guard.test.operator) || !shiftsLeft(shift, a.id.name) || !shiftsLeft(body.handler.body.body[0], a.id.name)) return null;
  const read = d.id.name, values = table.map((s) => Number.parseInt(s));
  function number(x, pos, depth = 0) {
    if (--budget.left < 0 || depth > 48) return NaN;
    if (libExports.isNumericLiteral(x)) return x.value;
    if (libExports.isUnaryExpression(x) && (x.operator === "-" || x.operator === "+")) return (x.operator === "-" ? -1 : 1) * number(x.argument, pos, depth + 1);
    if (libExports.isBinaryExpression(x)) {
      const l = number(x.left, pos, depth + 1), r = number(x.right, pos, depth + 1);
      switch (x.operator) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return l / r;
      }
    }
    if (libExports.isCallExpression(x) && id(x.callee, "parseInt") && x.arguments.length === 1) {
      const arg = x.arguments[0];
      if (libExports.isCallExpression(arg) && id(arg.callee, read) && arg.arguments.length === 1) {
        const idx = numeric(arg.arguments[0]);
        if (idx !== null && idx >= base && idx - base < values.length) return values[(idx - base + pos) % values.length];
      }
    }
    return NaN;
  }
  for (let pos = 0; pos < table.length && budget.left > 0; pos++) {
    const left = number(guard.test.left, pos), right = number(guard.test.right, pos);
    if (Number.isFinite(left) && left === right) return pos;
  }
  return null;
}
function tableRotationOffset(call, decoder, table, base, budget = { left: 1e6 }) {
  return rotation(call, decoder, table, base, budget);
}
function buildLookup(b, budget) {
  const d = memo(b);
  if (!d || !d.names.length || !libExports.isCallExpression(d.init) || d.init.arguments.length || !libExports.isIdentifier(d.init.callee) || !libExports.isMemberExpression(d.result) || !d.result.computed || !id(d.result.object, d.local)) return null;
  const index = d.result.property;
  if (!libExports.isAssignmentExpression(index, { operator: "-=" }) || !id(index.left, d.names[0])) return null;
  const factoryName = d.init.callee;
  const base = numeric(index.right), factory = b.path.scope.getBinding(factoryName.name);
  if (base === null || !factory || factory.scope !== b.scope || factory.referencePaths.length !== 2) return null;
  const f = memo(factory);
  if (!f || f.names.length || !id(f.result, f.local) || !libExports.isArrayExpression(f.init) || !f.init.elements.length || f.init.elements.length > 65536 || !f.init.elements.every((x) => libExports.isStringLiteral(x))) return null;
  const arg = factory.referencePaths.find((r) => r.node !== factoryName);
  if (!arg?.parentPath || arg.listKey !== "arguments" || arg.key !== 0 || !localCallsOnly(b) || someNode(b.scope.block, (x) => libExports.isWithStatement(x) || libExports.isCallExpression(x) && id(x.callee, "eval"))) return null;
  const table = f.init.elements.map((x) => x.value);
  const offset = rotation(arg.parentPath, b, table, base, budget);
  if (offset === null) return null;
  return (i) => i >= base && i - base < table.length ? table[(i - base + offset) % table.length] : void 0;
}
class DispatchOrders {
  lookups = /* @__PURE__ */ new Map();
  objects = /* @__PURE__ */ new Map();
  order = new RunOrder();
  budget = { left: 1e6 };
  lookup(b, at2, depth) {
    if (!b || depth > 16) return null;
    if (libExports.isVariableDeclarator(b.path.node) && libExports.isIdentifier(b.path.node.init)) {
      const w = singleWrite(b);
      if (!w || !this.order.after(w, at2)) return null;
      return this.lookup(b.path.scope.getBinding(b.path.node.init.name), b.path, depth + 1);
    }
    if (!this.lookups.has(b)) this.lookups.set(b, buildLookup(b, this.budget));
    return this.lookups.get(b) ?? null;
  }
  text(n, at2, depth = 0) {
    if (depth > 12 || --this.budget.left < 0) return;
    if (libExports.isStringLiteral(n)) return n.value;
    if (libExports.isCallExpression(n) && libExports.isIdentifier(n.callee) && n.arguments.length === 1) {
      const index = numeric(n.arguments[0]);
      if (index !== null) return this.lookup(at2.scope.getBinding(n.callee.name), at2, 0)?.(index);
    }
    if (!libExports.isMemberExpression(n) || !libExports.isIdentifier(n.object)) return;
    const key = n.computed ? this.text(n.property, at2, depth + 1) : libExports.isIdentifier(n.property) ? n.property.name : void 0;
    const b = at2.scope.getBinding(n.object.name);
    if (!b || key === void 0) return;
    if (!this.objects.has(b)) this.objects.set(b, readOnlyProperties(b));
    const value = this.objects.get(b)?.get(key)?.value;
    if (value) return this.text(value, b.path, depth + 1);
  }
  resolve(decl, sw) {
    const n = decl.node;
    if (!libExports.isVariableDeclarator(n) || !libExports.isCallExpression(n.init) || n.init.arguments.length !== 1 || !libExports.isStringLiteral(n.init.arguments[0], { value: "|" }) || !libExports.isMemberExpression(n.init.callee)) return null;
    const method = n.init.callee;
    if (method.computed ? this.text(method.property, decl) !== "split" : !id(method.property, "split")) return null;
    const text = this.text(method.object, decl);
    if (!text || text.length > 65536) return null;
    const keys = text.split("|"), seen = new Set(keys);
    return keys.length === sw.cases.length && seen.size === keys.length && sw.cases.every((c) => libExports.isStringLiteral(c.test) && seen.has(c.test.value)) ? keys : null;
  }
}
const DISPATCH_ASSUMPTIONS = [
  "页面没有改写 String.prototype.split 与数组下标读取：字面量 split 得到按分隔符切开的普通数组，越界下标读到 undefined"
];
const range = (n) => ({
  start: n && typeof n.start === "number" ? n.start : null,
  end: n && typeof n.end === "number" ? n.end : null
});
class Reject2 extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
function isTruthyConstant(test) {
  if (!test) return true;
  if (libExports.isBooleanLiteral(test)) return test.value;
  if (libExports.isNumericLiteral(test)) return test.value !== 0 && !Number.isNaN(test.value);
  if (libExports.isUnaryExpression(test, { operator: "!" })) {
    const a = test.argument;
    if (libExports.isNumericLiteral(a)) return a.value === 0 || Number.isNaN(a.value);
    if (libExports.isStringLiteral(a)) return a.value === "";
    if (libExports.isBooleanLiteral(a)) return !a.value;
    if (libExports.isUnaryExpression(a, { operator: "!" }) && libExports.isArrayExpression(a.argument) && a.argument.elements.length === 0) return true;
  }
  return false;
}
const isFunctionLike = (n) => libExports.isFunction(n) || libExports.isClass(n);
function walk(node, visit, loopDepth = 0, breakDepth = 0) {
  visit(node, loopDepth, breakDepth);
  const isLoop = libExports.isLoop(node);
  const isSwitch = libExports.isSwitchStatement(node);
  const keys = libExports.VISITOR_KEYS[node.type] || [];
  for (const k of keys) {
    const v = node[k];
    const kids = Array.isArray(v) ? v : v ? [v] : [];
    for (const c of kids) {
      if (!c || typeof c.type !== "string") continue;
      const ld = loopDepth + (isLoop ? 1 : 0);
      const bd = breakDepth + (isLoop || isSwitch ? 1 : 0);
      if (isFunctionLike(c)) {
        visit(c, ld, bd);
        continue;
      }
      walk(c, visit, ld, bd);
    }
  }
}
function hasEscapingJump(stmt) {
  let found = false;
  walk(stmt, (n, loopDepth, breakDepth) => {
    if (libExports.isBreakStatement(n) && !n.label && breakDepth === 0) found = true;
    if (libExports.isContinueStatement(n) && !n.label && loopDepth === 0) found = true;
  });
  return found;
}
function hasHoistedDeclaration(stmt) {
  if (libExports.isFunctionDeclaration(stmt)) return true;
  let found = false;
  walk(stmt, (n) => {
    if (libExports.isVariableDeclaration(n) && n.kind === "var") found = true;
    if (libExports.isFunctionDeclaration(n)) found = true;
  });
  return found;
}
const isLexicalTopLevel = (s) => libExports.isVariableDeclaration(s) && s.kind !== "var" || libExports.isClassDeclaration(s) || libExports.isFunctionDeclaration(s);
const evalCache = /* @__PURE__ */ new WeakMap();
function scopeHasEvalOrWith(block) {
  const hit = evalCache.get(block);
  if (hit !== void 0) return hit;
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (libExports.isWithStatement(n) || libExports.isCallExpression(n) && libExports.isIdentifier(n.callee, { name: "eval" })) {
      found = true;
      return;
    }
    for (const k of libExports.VISITOR_KEYS[n.type] || []) {
      const v = n[k];
      const kids = Array.isArray(v) ? v : v ? [v] : [];
      for (const c of kids) if (c && typeof c.type === "string") visit(c);
    }
  };
  visit(block);
  evalCache.set(block, found);
  return found;
}
function literalSplit(init) {
  if (!libExports.isCallExpression(init) || init.arguments.length !== 1) return null;
  const callee = init.callee;
  if (!libExports.isMemberExpression(callee) || !libExports.isStringLiteral(callee.object)) return null;
  const prop = callee.property;
  const isSplit = callee.computed ? libExports.isStringLiteral(prop, { value: "split" }) : libExports.isIdentifier(prop, { name: "split" });
  if (!isSplit) return null;
  const sep = init.arguments[0];
  if (!libExports.isStringLiteral(sep)) return null;
  return callee.object.value.split(sep.value);
}
function analyse(loopPath, sw, disc, orders) {
  const loop = loopPath.node;
  if (libExports.isForStatement(loop) && loop.update) throw new Reject2("loop-shape", "for 循环带更新表达式");
  if (!isTruthyConstant(loop.test)) throw new Reject2("loop-shape", "循环条件不是恒真的字面量");
  const body = loop.body;
  if (body.body.length !== 2 || body.body[0] !== sw || !libExports.isBreakStatement(body.body[1]) || body.body[1].label) {
    throw new Reject2("loop-shape", "循环体不是「switch + 一条 break」：调度表读完后的行为无法确定");
  }
  if (loopPath.parentPath && loopPath.parentPath.isLabeledStatement()) throw new Reject2("labeled-loop", "循环带标签，可能被内部的带标签跳转引用");
  const container = loopPath.parentPath?.node;
  const inList = loopPath.inList && (libExports.isBlockStatement(container) || libExports.isProgram(container) || libExports.isSwitchCase(container));
  const statementSlot = !loopPath.inList && (libExports.isIfStatement(container) && (loopPath.key === "consequent" || loopPath.key === "alternate") || libExports.isLoop(container) && loopPath.key === "body");
  if (!inList && !statementSlot) throw new Reject2("not-in-statement-list", "循环不在语句列表里，也不是 if / 循环的语句体，无法展开");
  const prop = disc.property;
  if (prop.operator !== "++" || prop.prefix || !libExports.isIdentifier(prop.argument)) throw new Reject2("dispatcher-shape", "调度下标不是后置自增 I++");
  const orderName = disc.object.name;
  const indexName = prop.argument.name;
  if (orderName === indexName) throw new Reject2("dispatcher-shape", "调度表与下标是同一个变量");
  const orderBinding = loopPath.scope.getBinding(orderName);
  const indexBinding = loopPath.scope.getBinding(indexName);
  if (!orderBinding || !orderBinding.path.isVariableDeclarator()) throw new Reject2("order-not-literal", "调度表 " + orderName + " 不是变量声明");
  if (!indexBinding || !indexBinding.path.isVariableDeclarator()) throw new Reject2("index-rewritten", "下标 " + indexName + " 不是变量声明");
  const orderDecl = orderBinding.path.node;
  const literal = literalSplit(orderDecl.init);
  const orderTable = literal ?? orders.resolve(orderBinding.path, sw);
  if (!orderTable) throw new Reject2("order-not-literal", "调度表 " + orderName + " 的初值不是字符串字面量的 split");
  if (indexBinding.kind === "const") throw new Reject2("index-rewritten", "下标 " + indexName + " 是 const：原程序的 " + indexName + "++ 会抛 TypeError");
  const indexDecl = indexBinding.path.node;
  const idx = indexDecl.init;
  if (!libExports.isNumericLiteral(idx) || !Number.isInteger(idx.value) || idx.value < 0) throw new Reject2("index-rewritten", "下标 " + indexName + " 的初值不是非负整数字面量");
  const orderWrites = orderBinding.constantViolations.filter((p) => p.node !== orderDecl);
  if (orderWrites.length > 0) throw new Reject2("order-rewritten", "调度表 " + orderName + " 在别处被重新赋值");
  if (orderBinding.referencePaths.length !== 1 || orderBinding.referencePaths[0].node !== disc.object) {
    throw new Reject2("order-rewritten", "调度表 " + orderName + " 在调度处之外还被读取（可能被改写或外泄）");
  }
  const indexWrites = indexBinding.constantViolations.filter((p) => p.node !== prop && p.node !== indexDecl);
  const indexReads = indexBinding.referencePaths.filter((p) => p.node !== prop.argument);
  if (indexWrites.length > 0 || indexReads.length > 0 || !indexBinding.constantViolations.some((p) => p.node === prop)) {
    throw new Reject2("index-rewritten", "下标 " + indexName + " 在调度处之外还被读写");
  }
  for (const b of [orderBinding, indexBinding]) {
    if (libExports.isProgram(b.scope.block) && b.scope.block.sourceType !== "module") {
      throw new Reject2("global-binding", b.identifier.name + " 声明在脚本顶层，是全局变量，别的脚本可能读写");
    }
    const declStmt = b.path.parentPath;
    if (!declStmt || !declStmt.isVariableDeclaration()) throw new Reject2("declaration-not-before", "找不到 " + b.identifier.name + " 的声明语句");
    const inForInit = libExports.isForStatement(loop) && loop.init === declStmt.node;
    const earlierSibling = !!inList && declStmt.parentPath === loopPath.parentPath && declStmt.listKey === loopPath.listKey && typeof declStmt.key === "number" && typeof loopPath.key === "number" && declStmt.key < loopPath.key;
    if (!inForInit && !earlierSibling) {
      throw new Reject2("declaration-not-before", b.identifier.name + " 的声明不在循环之前的同一语句列表里，进入循环时不一定是初值");
    }
    if (scopeHasEvalOrWith(b.scope.block)) throw new Reject2("eval-or-with", "所在作用域里有 with 或直接 eval，绑定分析不可信");
  }
  const keyIndex = /* @__PURE__ */ new Map();
  sw.cases.forEach((c, i) => {
    if (!c.test) throw new Reject2("default-case", "switch 有 default：读完调度表后会进入 default");
    if (!libExports.isStringLiteral(c.test)) throw new Reject2("case-test-not-string", "case 的判定值不是字符串字面量");
    if (keyIndex.has(c.test.value)) throw new Reject2("duplicate-case", 'case "' + c.test.value + '" 出现了两次');
    keyIndex.set(c.test.value, i);
  });
  const executed = [];
  const segments = [];
  const visited = /* @__PURE__ */ new Set();
  let exit = "exhausted";
  for (let k = idx.value; ; k++) {
    if (k >= orderTable.length) {
      exit = "exhausted";
      break;
    }
    const key = orderTable[k];
    const ci = keyIndex.get(key);
    if (ci === void 0) {
      exit = "unmatched";
      break;
    }
    if (visited.has(ci)) throw new Reject2("case-repeated", 'case "' + key + '" 被执行了不止一次');
    visited.add(ci);
    const clause = sw.cases[ci];
    let cons = clause.consequent;
    if (cons.length === 1 && libExports.isBlockStatement(cons[0])) cons = cons[0].body;
    const last = cons[cons.length - 1];
    let term;
    if (libExports.isContinueStatement(last) && !last.label) term = "continue";
    else if (libExports.isBreakStatement(last) && !last.label) term = "break";
    else if (libExports.isReturnStatement(last)) term = "return";
    else if (libExports.isThrowStatement(last)) term = "throw";
    else throw new Reject2("fallthrough", 'case "' + key + '" 没有以 continue / break / return / throw 结尾，会贯穿到下一项');
    const keep = term === "continue" || term === "break" ? cons.slice(0, -1) : cons;
    for (const s of keep) {
      if (isLexicalTopLevel(s)) throw new Reject2("lexical-declaration", 'case "' + key + '" 顶层有 let / const / class / 函数声明，移到外层会改变作用域');
      if (libExports.isExpressionStatement(s) && libExports.isStringLiteral(s.expression)) throw new Reject2("directive-like", 'case "' + key + '" 里有单独的字符串语句，展开后可能成为指令序言');
      if (hasEscapingJump(s)) throw new Reject2("jump-unknown", 'case "' + key + '" 里有指向本循环或本 switch 的 break / continue，跳转效果无法确定');
    }
    executed.push(key);
    segments.push({ key, clause, stmts: keep });
    if (term === "break") {
      exit = "break";
      break;
    }
    if (term === "return") {
      exit = "return";
      break;
    }
    if (term === "throw") {
      exit = "throw";
      break;
    }
  }
  const dropped = sw.cases.filter((_, i) => !visited.has(i));
  for (const c of dropped) {
    if (c.consequent.some(isLexicalTopLevel)) {
      throw new Reject2("dead-case-declaration", 'case "' + c.test.value + '" 没被执行，但顶层有 let / const / class 声明：它在整个 switch 块里遮蔽外层同名变量，删掉会改变名字解析');
    }
    if (c.consequent.some(hasHoistedDeclaration)) {
      throw new Reject2("dead-case-declaration", 'case "' + c.test.value + '" 没被执行，但里面有 var / 函数声明，删掉会改变变量提升');
    }
  }
  if (!literal && dropped.length) throw new Reject2("order-not-literal", "间接顺序表没有执行到所有分支");
  return { loopPath, indirect: !literal, orderTable, startIndex: idx.value, executed, exit, segments, dropped, orderBinding, indexBinding, asBlock: !inList };
}
function apply(plan) {
  const { loopPath } = plan;
  const loop = loopPath.node;
  const record2 = {
    loop: range(loop),
    line: loop.loc?.start.line ?? 0,
    column: loop.loc?.start.column ?? -1,
    orderTable: plan.orderTable,
    startIndex: plan.startIndex,
    executed: plan.executed,
    exit: plan.exit,
    segments: plan.segments.map((s) => ({ key: s.key, caseRange: range(s.clause), statements: s.stmts.map(range) })),
    removedDeclarators: [range(plan.orderBinding.path.node), range(plan.indexBinding.path.node)],
    droppedCases: plan.dropped.map((c) => c.test.value),
    assumptions: plan.indirect ? [...DISPATCH_ASSUMPTIONS, ...OBJECT_ASSUMPTIONS, "局部顺序表使用标准的 parseInt、数组 push 和 shift"] : DISPATCH_ASSUMPTIONS,
    original: generate(loop, { compact: true }).code.slice(0, 160)
  };
  const out = [];
  let wrap = plan.asBlock;
  const dispatchDecls = /* @__PURE__ */ new Set([plan.orderBinding.path.node, plan.indexBinding.path.node]);
  if (libExports.isForStatement(loop) && loop.init) {
    if (libExports.isVariableDeclaration(loop.init)) {
      const rest = loop.init.declarations.filter((d) => !dispatchDecls.has(d));
      if (rest.length > 0) {
        if (loop.init.kind !== "var") wrap = true;
        loop.init.declarations = rest;
        out.push(loop.init);
      }
    } else {
      out.push(libExports.expressionStatement(loop.init));
    }
  }
  for (const s of plan.segments) out.push(...s.stmts);
  const outside = [plan.orderBinding, plan.indexBinding].map((b) => b.path).filter((p) => !(libExports.isForStatement(loop) && loop.init === p.parentPath?.node));
  if (wrap) loopPath.replaceWith(libExports.blockStatement(out));
  else if (out.length > 0) loopPath.replaceWithMultiple(out);
  else loopPath.remove();
  for (const p of outside) {
    const decl = p.parentPath;
    if (!decl || !decl.isVariableDeclaration() || decl.removed) continue;
    decl.node.declarations = decl.node.declarations.filter((d) => !dispatchDecls.has(d));
    if (decl.node.declarations.length === 0) decl.remove();
  }
  return record2;
}
function dispatchOf(loop) {
  if (!libExports.isBlockStatement(loop.body)) return null;
  const sw = loop.body.body.find((s) => libExports.isSwitchStatement(s));
  const disc = sw?.discriminant;
  if (!sw || !libExports.isMemberExpression(disc) || !disc.computed || !libExports.isIdentifier(disc.object) || !libExports.isUpdateExpression(disc.property)) return null;
  return { sw, disc };
}
function unflattenFixedDispatchers(ast) {
  freshScopes(ast);
  const applied = [];
  const rejected = [];
  const orders = new DispatchOrders();
  const seen = /* @__PURE__ */ new WeakSet();
  const onLoop = (path) => {
    const loop = path.node;
    if (seen.has(loop)) return;
    seen.add(loop);
    const d = dispatchOf(loop);
    if (!d) return;
    try {
      applied.push(apply(analyse(path, d.sw, d.disc, orders)));
    } catch (e) {
      if (!(e instanceof Reject2)) throw e;
      rejected.push({ loop: range(loop), line: loop.loc?.start.line ?? 0, column: loop.loc?.start.column ?? -1, code: e.code, message: e.message });
    }
  };
  traverseWhere(ast, (n) => (n.type === "WhileStatement" || n.type === "ForStatement") && dispatchOf(n) !== null, {
    WhileStatement: { exit: onLoop },
    ForStatement: { exit: onLoop }
  });
  return { applied, rejected };
}
function controlFlowRecovery(ast) {
  const { applied, rejected } = unflattenFixedDispatchers(ast);
  const transforms = applied.map((r) => {
    const fake = { loc: { start: { line: r.line, column: Math.max(0, r.column) } } };
    return rec(fake, r.original, `按调度顺序 ${r.executed.join("|")} 展开为 ${r.segments.reduce((n, s) => n + s.statements.length, 0)} 条语句`);
  });
  return { count: applied.length, transforms, rejected };
}
function isInsideInfra(refPath, infraNames) {
  let current = refPath.parentPath;
  while (current) {
    const node = current.node;
    if (libExports.isFunctionDeclaration(node) && node.id && infraNames.has(node.id.name)) return true;
    if (libExports.isVariableDeclarator(node) && libExports.isIdentifier(node.id) && infraNames.has(node.id.name)) return true;
    if (libExports.isExpressionStatement(node) && libExports.isCallExpression(node.expression) && (libExports.isFunctionExpression(node.expression.callee) || libExports.isArrowFunctionExpression(node.expression.callee))) {
      if (node.expression.arguments.some((a) => libExports.isIdentifier(a) && infraNames.has(a.name))) return true;
    }
    current = current.parentPath;
  }
  return false;
}
function removeDeclPath(declPath) {
  if (libExports.isVariableDeclarator(declPath.node)) {
    const parent = declPath.parentPath;
    if (parent && libExports.isVariableDeclaration(parent.node) && parent.node.declarations.length === 1) {
      parent.remove();
    } else {
      declPath.remove();
    }
  } else {
    declPath.remove();
  }
}
function deadDecoderRemoval(ast, decoders) {
  const transforms = [];
  let count = 0;
  const infraNames = /* @__PURE__ */ new Set();
  for (const d of decoders) {
    infraNames.add(d.name);
    infraNames.add(d.arrayName);
  }
  traverse$3(ast, {
    Program(programPath) {
      programPath.scope.crawl();
      for (const decoder of decoders) {
        const fnBinding = programPath.scope.getBinding(decoder.name);
        if (fnBinding) {
          const hasExternal = fnBinding.referencePaths.some(
            (ref) => !isInsideInfra(ref, infraNames)
          );
          if (!hasExternal) {
            transforms.push(rec(fnBinding.path.node, `function ${decoder.name}`, "(removed)"));
            removeDeclPath(fnBinding.path);
            count++;
            programPath.scope.crawl();
          }
        }
        const bodyPaths = programPath.get("body");
        for (const stmtPath of bodyPaths) {
          if (!stmtPath.isExpressionStatement()) continue;
          const expr = stmtPath.node.expression;
          if (!libExports.isCallExpression(expr)) continue;
          if (!libExports.isFunctionExpression(expr.callee) && !libExports.isArrowFunctionExpression(expr.callee)) continue;
          if (expr.arguments.some((a) => libExports.isIdentifier(a, { name: decoder.arrayName }))) {
            transforms.push(rec(stmtPath.node, "(rotation IIFE)", "(removed)"));
            stmtPath.remove();
            count++;
            programPath.scope.crawl();
            break;
          }
        }
        const arrBinding = programPath.scope.getBinding(decoder.arrayName);
        if (arrBinding) {
          const hasExternal = arrBinding.referencePaths.some(
            (ref) => !isInsideInfra(ref, infraNames)
          );
          if (!hasExternal) {
            transforms.push(rec(arrBinding.path.node, `var ${decoder.arrayName}`, "(removed)"));
            removeDeclPath(arrBinding.path);
            count++;
            programPath.scope.crawl();
          }
        }
      }
      programPath.stop();
    }
  });
  return { count, transforms };
}
function identifierRename(ast) {
  const transforms = [];
  let count = 0;
  const OB_PATTERN = /^_0x[a-f0-9]{4,}/i;
  let funcCounter = 0;
  let varCounter = 0;
  let paramCounter = 0;
  const processed = /* @__PURE__ */ new WeakSet();
  traverse$3(ast, {
    Scope(path) {
      const names = Object.keys(path.scope.bindings);
      for (const name of names) {
        if (!OB_PATTERN.test(name)) continue;
        const binding = path.scope.getBinding(name);
        if (!binding) continue;
        if (processed.has(binding.path.node)) continue;
        processed.add(binding.path.node);
        let newName;
        const bNode = binding.path.node;
        if (libExports.isFunctionDeclaration(bNode) || libExports.isVariableDeclarator(bNode) && bNode.init && libExports.isFunctionExpression(bNode.init)) {
          newName = `func${++funcCounter}`;
        } else if (binding.kind === "param") {
          newName = `p${++paramCounter}`;
        } else {
          newName = `v${++varCounter}`;
        }
        transforms.push(rec(bNode, name, newName));
        path.scope.rename(name, newName);
        count++;
      }
    }
  });
  return { count, transforms };
}
class MappingManager {
  entries = /* @__PURE__ */ new Map();
  objects = /* @__PURE__ */ new Map();
  /** 添加或更新映射，高置信度覆盖低置信度 */
  set(key, entry) {
    const existing = this.entries.get(key);
    if (existing && confidenceRank(existing.confidence) >= confidenceRank(entry.confidence)) {
      return;
    }
    this.entries.set(key, entry);
  }
  get(key) {
    return this.entries.get(key);
  }
  has(key) {
    return this.entries.has(key);
  }
  /** 批量导入映射 */
  import(records) {
    for (const [key, entry] of Object.entries(records)) {
      this.set(key, entry);
    }
  }
  /** 导出为纯对象 */
  export() {
    return Object.fromEntries(this.entries);
  }
  get size() {
    return this.entries.size;
  }
  /** 对象映射（第二阶段） */
  setObject(name, mapping) {
    this.objects.set(name, mapping);
  }
  getObject(name) {
    return this.objects.get(name);
  }
  exportObjects() {
    return [...this.objects.values()];
  }
}
function confidenceRank(c) {
  switch (c) {
    case "confirmed":
      return 3;
    case "inferred":
      return 2;
    case "manual":
      return 1;
    default:
      return 0;
  }
}
const MAX_PASSES$1 = 10;
async function recover(code, options = {}) {
  const t0 = performance.now();
  const manager = new MappingManager();
  const allTransforms = [];
  if (options.externalMappings) {
    manager.import(options.externalMappings);
  }
  const ast = parseCode(code);
  const decoders = detectDecoders(ast, code);
  if (options.useSandbox !== false) {
    for (const decoder of decoders) {
      const decoderMappings = await buildDecoderMappings(decoder, ast, code, options);
      manager.import(decoderMappings);
    }
  }
  const callResult = transformCalls(ast, code, decoders, manager.export());
  allTransforms.push(...callResult.transforms);
  let passes = 0;
  for (let pass = 0; pass < MAX_PASSES$1; pass++) {
    let passCount = 0;
    const dcr = deadCodeRemoval(ast);
    allTransforms.push(...dcr.transforms);
    passCount += dcr.count;
    const br = booleanRestore(ast);
    allTransforms.push(...br.transforms);
    passCount += br.count;
    const cf = constantFolding(ast);
    allTransforms.push(...cf.transforms);
    passCount += cf.count;
    const hnr = hexNumericRestore(ast);
    allTransforms.push(...hnr.transforms);
    passCount += hnr.count;
    const cfr = controlFlowRecovery(ast);
    allTransforms.push(...cfr.transforms);
    passCount += cfr.count;
    const proxy = inlineProxyFunctions(ast);
    allTransforms.push(...proxy.transforms);
    passCount += proxy.count;
    if (options.enableObjectMapping) {
      inferObjectMappings(ast, manager);
      const objReplace = applyObjectMappings(ast, manager);
      allTransforms.push(...objReplace.transforms);
      passCount += objReplace.count;
    }
    const member2 = transformComputedToStatic(ast);
    allTransforms.push(...member2.transforms);
    passCount += member2.count;
    passes++;
    if (passCount === 0) break;
  }
  const ddr = deadDecoderRemoval(ast, decoders);
  allTransforms.push(...ddr.transforms);
  const ir = identifierRename(ast);
  allTransforms.push(...ir.transforms);
  const outputCode = generateCode(ast);
  return {
    code: outputCode,
    transforms: allTransforms,
    mappings: manager.export(),
    objectMappings: manager.exportObjects(),
    decoders,
    stats: {
      totalCalls: callResult.resolved + callResult.skipped,
      resolvedCalls: allTransforms.length,
      skippedCalls: callResult.skipped,
      timeTaken: performance.now() - t0,
      passes
    }
  };
}
function rejectionOf(c, reasons) {
  return { scriptId: c.scriptId, groupId: c.groupId, position: c.position, callText: c.callText, reasons };
}
async function applyVerifiedReplacements(dryRunResult, script) {
  const rejected = [];
  const candidates = dryRunResult.candidates;
  const unchanged = () => ({ code: script.source, applied: [], rejected, stats: buildStats([], rejected) });
  if (candidates.length === 0) return unchanged();
  const truncatedGroups = /* @__PURE__ */ new Set();
  for (const c of candidates) {
    if (c.callLocationsTruncated !== false) truncatedGroups.add(c.groupId);
  }
  const notTruncated = [];
  for (const c of candidates) {
    if (truncatedGroups.has(c.groupId)) {
      rejected.push(rejectionOf(c, [{ code: "call-locations-truncated", message: "该函数的调用位置列表被截断（或标记缺失），无法确认所有调用点，整组拒绝" }]));
    } else {
      notTruncated.push(c);
    }
  }
  if (notTruncated.length === 0) return unchanged();
  const currentHash = await computeScriptHash(script.source);
  const identityOk = [];
  for (const c of notTruncated) {
    if (c.scriptId !== script.scriptId) {
      rejected.push(rejectionOf(c, [{ code: "script-id-mismatch", message: `脚本 ID 不匹配：候选 ${c.scriptId} vs 当前 ${script.scriptId}` }]));
      continue;
    }
    if (c.scriptHash !== currentHash) {
      rejected.push(rejectionOf(c, [{ code: "script-version-mismatch", message: "脚本版本不匹配：源码已变化" }]));
      continue;
    }
    identityOk.push(c);
  }
  if (identityOk.length === 0) return unchanged();
  const intervals = validateIntervals(identityOk, script.source.length);
  rejected.push(...intervals.rejected);
  if (intervals.valid.length === 0) return unchanged();
  const located = validateASTPositions(intervals.valid, script);
  rejected.push(...located.rejected);
  if (located.valid.length === 0) return unchanged();
  const literals = validateLiterals(located.valid, script.source);
  rejected.push(...literals.rejected);
  if (literals.valid.length === 0) return unchanged();
  const sorted = [...literals.valid].sort((a, b) => b.start - a.start);
  const done = [];
  try {
    const src = script.source;
    const pieces = [];
    let tail = src.length;
    for (const c of sorted) {
      let text;
      try {
        text = generateLiteral(c.value);
      } catch (err) {
        rejected.push(rejectionOf(c, [{ code: "literal-generation-failed", message: `字面量生成失败: ${err}` }]));
        continue;
      }
      const original = src.slice(c.start, c.end);
      pieces.push(src.slice(c.end, tail), text);
      tail = c.start;
      done.push({ candidate: c, record: { scriptId: c.scriptId, groupId: c.groupId, position: c.position, original, replaced: text, start: c.start, end: c.end } });
    }
    pieces.push(src.slice(0, tail));
    const modified = pieces.reverse().join("");
    try {
      parseCode(modified);
    } catch (parseErr) {
      const all = [
        ...rejected,
        ...done.map((d) => rejectionOf(d.candidate, [{ code: "parse-failed-after-replacement", message: `替换后代码解析失败，整体回滚：${parseErr}` }]))
      ];
      return { code: script.source, applied: [], rejected: all, stats: buildStats([], all) };
    }
    const applied = done.map((d) => d.record).reverse();
    return { code: modified, applied, rejected, stats: buildStats(applied, rejected) };
  } catch (err) {
    const all = [
      ...rejected,
      { scriptId: script.scriptId, groupId: "", position: { lineNumber: -1, columnNumber: -1 }, callText: "", reasons: [{ code: "replacement-failed", message: `替换过程异常: ${err}` }] }
    ];
    return { code: script.source, applied: [], rejected: all, stats: buildStats([], all) };
  }
}
function validateIntervals(candidates, sourceLength) {
  const wellFormed = [];
  const rejected = [];
  for (const c of candidates) {
    const reasons = [];
    if (!Number.isInteger(c.start) || !Number.isInteger(c.end) || c.start >= c.end) {
      reasons.push({ code: "invalid-interval", message: `区间无效: start(${c.start}) 与 end(${c.end}) 不是 start < end 的整数` });
    }
    if (c.start < 0 || c.end > sourceLength) {
      reasons.push({ code: "interval-out-of-range", message: `区间超出源码范围: [${c.start}, ${c.end}) vs [0, ${sourceLength})` });
    }
    if (reasons.length > 0) rejected.push(rejectionOf(c, reasons));
    else wellFormed.push(c);
  }
  const sorted = [...wellFormed].sort((a, b) => a.start - b.start || a.end - b.end);
  const clusters = [];
  let clusterEnd = -1;
  for (const c of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && c.start < clusterEnd) {
      last.push(c);
      clusterEnd = Math.max(clusterEnd, c.end);
    } else {
      clusters.push([c]);
      clusterEnd = c.end;
    }
  }
  const valid = [];
  for (const cluster of clusters) {
    if (cluster.length === 1) {
      valid.push(cluster[0]);
    } else {
      for (const c of cluster) {
        rejected.push(rejectionOf(c, [{ code: "interval-overlapping", message: "区间与其他候选重叠或嵌套，重叠簇内的候选全部拒绝" }]));
      }
    }
  }
  return { valid, rejected };
}
function validateASTPositions(candidates, script) {
  const valid = [];
  const rejected = [];
  const { ast } = getScriptAst(script);
  if (!ast) {
    return { valid: [], rejected: candidates.map((c) => rejectionOf(c, [{ code: "ast-unavailable", message: "AST 不可用" }])) };
  }
  for (const c of candidates) {
    if (script.source.slice(c.start, c.end) !== c.callText) {
      rejected.push(rejectionOf(c, [{ code: "source-text-mismatch", message: `候选的 callText 与当前源码 [${c.start}, ${c.end}) 处的文本不一致` }]));
      continue;
    }
    const hits = findCallPathsAt(ast, c.position);
    if (hits.length === 0) {
      rejected.push(rejectionOf(c, [{ code: "ast-position-not-found", message: "AST 定位失败：该位置没有 CallExpression" }]));
    } else if (hits.length > 1) {
      rejected.push(rejectionOf(c, [{ code: "ast-position-ambiguous", message: "AST 定位不唯一：该位置有多个 CallExpression" }]));
    } else {
      const hit = hits[0];
      const node = hit.path.node;
      if (hit.kind !== "call-start" || node.start !== c.start || node.end !== c.end) {
        rejected.push(rejectionOf(c, [{ code: "ast-range-mismatch", message: `AST 节点范围 [${node.start}, ${node.end}) 与候选区间 [${c.start}, ${c.end}) 不一致，或位置不是调用表达式的起点` }]));
      } else {
        const parentProblem = replacementParentProblem(node, hit.path.parent, c.value);
        if (parentProblem) rejected.push(rejectionOf(c, [parentProblem]));
        else valid.push(c);
      }
    }
  }
  return { valid, rejected };
}
function validateLiterals(candidates, source) {
  const valid = [];
  const rejected = [];
  for (const c of candidates) {
    const v = c.value;
    let problem = null;
    let text = "";
    if (typeof v === "number") {
      if (!Number.isFinite(v) || v < 0 || Object.is(v, -0)) {
        problem = { code: "unsupported-literal-value", message: `数字 ${String(v)} 不是有限非负数字，生成的不是普通字面量，不替换` };
      }
    } else if (typeof v !== "string" && typeof v !== "boolean" && v !== null) {
      problem = { code: "unsupported-literal-value", message: `值类型 ${typeof v} 不能表示为字面量` };
    }
    if (!problem) {
      try {
        text = generateLiteral(c.value);
      } catch (err) {
        problem = { code: "literal-generation-failed", message: `字面量生成失败: ${err}` };
      }
    }
    if (!problem && typeof v !== "string") {
      const next = source.charAt(c.end);
      if (next !== "" && /[A-Za-z0-9_$\u0080-\uffff]/.test(next)) {
        problem = { code: "token-boundary", message: `字面量 ${text} 后面紧跟 ${next}，替换会把两者连成一个词法单元，改变语义或造成语法错误` };
      } else if (next === "." && /^[0-9]+$/.test(text)) {
        problem = { code: "numeric-member-access", message: `整数字面量 ${text} 后面紧跟 .，会被解析成小数点，造成语法错误` };
      }
    }
    if (!problem && c.replacement !== literalTextOf(c.value)) {
      problem = { code: "replacement-value-mismatch", message: `候选的 replacement（${JSON.stringify(c.replacement)}）与 value 按生成公式得到的字面量不一致：候选自相矛盾，可能被修改过，不替换` };
    }
    if (problem) rejected.push(rejectionOf(c, [problem]));
    else valid.push(c);
  }
  return { valid, rejected };
}
function generateLiteral(value) {
  const node = libExports.valueToNode(value);
  const result = libExports$1.generate(node, { concise: true, jsescOption: { minimal: true } });
  return result.code;
}
function buildStats(applied, rejected) {
  const byReason = {};
  for (const r of rejected) {
    for (const reason of r.reasons) {
      byReason[reason.code] = (byReason[reason.code] || 0) + 1;
    }
  }
  return {
    total: applied.length + rejected.length,
    applied: applied.length,
    rejected: rejected.length,
    byReason
  };
}
const CURRENT_HOSTS = /* @__PURE__ */ new Set(["window", "globalThis", "self", "frames"]);
const HOSTS = /* @__PURE__ */ new Set([...CURRENT_HOSTS, "top", "parent"]);
const CODE = /* @__PURE__ */ new Set(["eval", "Function", "setTimeout", "setInterval"]);
const identity = (scope, name) => scope.getBinding(name) ?? name;
const global = (s) => typeof s === "string" || s.scope.path.isProgram();
const keyOf$2 = (m) => !m.computed && libExports.isIdentifier(m.property) ? m.property.name : libExports.isStringLiteral(m.property) ? m.property.value : null;
function installsFunctionsOnly(p) {
  const { callee, arguments: args } = p.node;
  if (args.length || !libExports.isFunctionExpression(callee) || callee.async || callee.generator || !callee.params.every((x) => libExports.isIdentifier(x))) return false;
  const scope = p.get("callee").scope;
  return callee.body.body.every((s) => {
    if (libExports.isFunctionDeclaration(s) || libExports.isEmptyStatement(s)) return true;
    if (!libExports.isExpressionStatement(s) || !libExports.isAssignmentExpression(s.expression, { operator: "=" })) return false;
    const { left, right } = s.expression;
    return libExports.isMemberExpression(left, { computed: false }) && libExports.isIdentifier(left.property) && left.property.name !== "__proto__" && libExports.isIdentifier(left.object) && CURRENT_HOSTS.has(left.object.name) && !scope.getBinding(left.object.name) && (libExports.isFunctionExpression(right) || libExports.isArrowFunctionExpression(right));
  });
}
function executionOrder(body, initializers) {
  const items = [];
  const append = (n) => {
    if (libExports.isExpressionStatement(n)) append(n.expression);
    else if (libExports.isSequenceExpression(n)) n.expressions.forEach(append);
    else if (libExports.isVariableDeclaration(n)) n.declarations.forEach(append);
    else items.push(n);
  };
  body.body.forEach(append);
  const index = new Map(items.map((n, i) => [n, i]));
  const inert = (x) => !x || libExports.isIdentifier(x) || libExports.isFunctionExpression(x) || libExports.isArrowFunctionExpression(x) || libExports.isLiteral(x) && !libExports.isTemplateLiteral(x);
  const firstEffect = items.findIndex((n) => {
    if (libExports.isFunctionDeclaration(n) || libExports.isEmptyStatement(n) || initializers.has(n)) return false;
    const v = libExports.isVariableDeclarator(n) && libExports.isIdentifier(n.id) ? n.init : libExports.isAssignmentExpression(n, { operator: "=" }) && libExports.isIdentifier(n.left) ? n.right : n;
    return !inert(v) && !(libExports.isObjectExpression(v) && v.properties.every((p) => libExports.isObjectProperty(p) && !p.computed && inert(p.value)));
  });
  return { items, index, firstEffect };
}
const declared = (p) => (p.isExportNamedDeclaration() || p.isExportDefaultDeclaration()) && p.node.declaration ? p.get("declaration") : p;
function after(read, order, at2, early, rotation2 = -1) {
  for (let p = read; p; p = p.parentPath) {
    const i = order.index.get(p.node);
    if (i === void 0) continue;
    if (i <= at2) return false;
    const effect = order.firstEffect;
    const fn = declared(p);
    if (!fn.isFunctionDeclaration()) return true;
    if (effect < 0 || effect > at2 || effect === rotation2 && at2 === rotation2 + 1) return true;
    const may = early(fn, order, at2);
    return typeof may === "string" ? may : !may;
  }
  return false;
}
function functionOf(arg, scope) {
  if (libExports.isFunction(arg)) return arg;
  if (!libExports.isIdentifier(arg)) return;
  const seen = /* @__PURE__ */ new Set();
  let b = scope.getBinding(arg.name);
  while (b?.constant && !seen.has(b)) {
    seen.add(b);
    if (b.path.isFunctionDeclaration()) return b.path.node;
    if (!b.path.isVariableDeclarator()) return;
    const init = b.path.node.init;
    if (!libExports.isIdentifier(init)) return libExports.isFunction(init) ? init : void 0;
    b = b.path.scope.getBinding(init.name);
  }
}
function dynamicCode(p, name, risks) {
  const parent = p.parentPath;
  const callee = parent?.isSequenceExpression() && parent.node.expressions.at(-1) === p.node ? parent : p;
  const up = callee.parentPath;
  const direct = name === "eval" && p.isIdentifier() && up?.isCallExpression() && up.node.callee === p.node;
  const scope = direct ? p.scope : null;
  const unknown = () => {
    risks.push({ scope, names: null, reason: name + " 的动态代码无法确定", ...scope ? {} : { open: true } });
  };
  if (!(up?.isCallExpression() || up?.isOptionalCallExpression() || up?.isNewExpression()) || up.node.callee !== callee.node) {
    if (up?.isMemberExpression() && up.node.object === callee.node && keyOf$2(up.node) === "prototype") return;
    if (!up?.isUnaryExpression({ operator: "typeof" }) && !up?.isBinaryExpression() && !up?.isExpressionStatement()) unknown();
    return;
  }
  const args = up.node.arguments;
  if (!args.length || (name === "setTimeout" || name === "setInterval") && functionOf(args[0], p.scope)) return;
  const names = /* @__PURE__ */ new Set();
  for (const a of name === "Function" ? args : args.slice(0, 1)) {
    const text = libExports.isStringLiteral(a) ? a.value : libExports.isTemplateLiteral(a) && !a.expressions.length ? a.quasis[0].value.cooked : null;
    if (text == null) return unknown();
    const info = evalStringInfo(text);
    if (info.unknown || [...info.names].some((x) => CODE.has(x)) || /(?:window|globalThis|self|top|parent|frames|this)\s*\[(?!\s*(?:'[^'\\]*'|"[^"\\]*")\s*\])/.test(text)) return unknown();
    for (const n of info.names) names.add(n);
    for (const m of text.matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$]*/gu)) names.add(m[0]);
  }
  risks.push({ scope, names, reason: name + " 的字符串引用了相关名字" });
}
function hostSelfAssignment(a) {
  const { left, right } = a.node;
  if (!libExports.isIdentifier(left) || !HOSTS.has(left.name) || a.scope.getBinding(left.name)) return false;
  const sameHost = libExports.isThisExpression(right) ? CURRENT_HOSTS.has(left.name) : libExports.isIdentifier(right, { name: left.name });
  if (!sameHost) return false;
  let stmt = a.parentPath;
  while (stmt?.isSequenceExpression()) stmt = stmt.parentPath;
  return !!stmt?.isExpressionStatement() && stmt.parentPath.isProgram({ sourceType: "script" });
}
function hostUse(p, risks, properties, set) {
  const up = p.parentPath;
  if (!up) return;
  if (up.isSequenceExpression() && up.node.expressions.at(-1) === p.node) return hostUse(up, risks, properties, set);
  const unknown = () => {
    risks.push({ scope: null, names: null, reason: "全局对象被传出或使用了动态键", open: true });
  };
  if ((up.isMemberExpression() || up.isOptionalMemberExpression()) && up.node.object === p.node) {
    const key = keyOf$2(up.node);
    if (key === null) return unknown();
    if (HOSTS.has(key)) return hostUse(up, risks, properties, set);
    if (CODE.has(key)) dynamicCode(up, key, risks);
    properties.set(key, "通过全局对象访问了 " + key);
    if (isWriteContext(up)) set.add(key);
  } else if ((up.isCallExpression() || up.isNewExpression()) && up.node.arguments.includes(p.node)) {
    const [obj, key] = up.node.arguments;
    const fn = up.node.callee;
    if (obj === p.node && libExports.isMemberExpression(fn) && libExports.isIdentifier(fn.object) && ["Object", "Reflect"].includes(fn.object.name) && ["defineProperty", "getOwnPropertyDescriptor", "deleteProperty", "set", "get", "has"].includes(keyOf$2(fn) ?? "") && libExports.isStringLiteral(key)) {
      properties.set(key.value, "通过全局对象访问了 " + key.value);
      if (!/^(?:get|has)/.test(keyOf$2(fn))) set.add(key.value);
    } else unknown();
  } else if (up.isVariableDeclarator() || up.isAssignmentExpression() || up.isReturnStatement() || up.isSpreadElement() || up.isObjectProperty() || up.isArrayExpression() || up.isOptionalCallExpression()) unknown();
}
function nameStability(ast, globals, names, targets, collect) {
  freshScopes(ast);
  const implicit = new Map(globals.map((g) => [g.id, g]));
  const refs = /* @__PURE__ */ new Map();
  const writes = /* @__PURE__ */ new Map();
  const shadowed = /* @__PURE__ */ new Set();
  const argsUsed = /* @__PURE__ */ new Set();
  const unsafeReceivers = /* @__PURE__ */ new Set();
  const risks = [];
  const properties = /* @__PURE__ */ new Map();
  const setProperties = /* @__PURE__ */ new Set();
  const initializers = /* @__PURE__ */ new Set();
  const orders = /* @__PURE__ */ new Map();
  function orderOf(body) {
    if (!orders.has(body)) orders.set(body, executionOrder(body, initializers));
    return orders.get(body);
  }
  function initialized(s, c, at2) {
    if (typeof s === "string" || s.kind !== "var") return true;
    const d = s.path;
    if (!d.isVariableDeclarator() || !libExports.isIdentifier(d.node.id)) return false;
    if (!d.node.init) return true;
    const parent = d.parentPath.parentPath;
    if (!(parent?.isProgram() || parent?.isBlockStatement())) return false;
    const order = orderOf(parent.node);
    const start = order.index.get(d.node);
    if (start === void 0) return false;
    return c.body === parent.node ? start < at2 : after(c.path, order, start, mayRunEarly) === true;
  }
  function assigned(p, id2, value) {
    if (!libExports.isIdentifier(id2) || !value || !names.has(id2.name)) return;
    const symbol = identity(p.scope, id2.name);
    const stmt = p.getStatementParent();
    if (!stmt || !stmt.inList || !(stmt.parentPath.isProgram() || stmt.parentPath.isBlockStatement())) return;
    if (typeof symbol === "string" && (!implicit.has(id2) || p.isInStrictMode())) return;
    const inner = typeof symbol === "string" && !stmt.parentPath.isProgram();
    if (typeof symbol !== "string" && !["var", "let", "const"].includes(symbol.kind)) return;
    collect({ id: id2, init: p.node, path: p, symbol, scope: p.scope, body: stmt.parentPath.node, afterRotation: !!implicit.get(id2)?.afterRotation, ...inner ? { inner } : {} }, value);
  }
  const wanted = (n) => libExports.isThisExpression(n) || libExports.isWithStatement(n) || libExports.isIdentifier(n) && (names.has(n.name) || targets.has(n.name) || HOSTS.has(n.name) || CODE.has(n.name) || n.name === "arguments");
  traverseWhere(ast, wanted, {
    VariableDeclarator(p) {
      assigned(p, p.node.id, p.node.init);
    },
    AssignmentExpression(p) {
      if (p.node.operator !== "=") return;
      if (hostSelfAssignment(p)) initializers.add(p.node);
      else assigned(p, p.node.left, p.node.right);
    },
    CallExpression(p) {
      if (libExports.isFunctionExpression(p.node.callee) && p.scope.path.isProgram() && installsFunctionsOnly(p)) initializers.add(p.node);
    },
    WithStatement(p) {
      risks.push({ scope: p.scope, names: null, reason: "with 使名字解析不确定" });
    },
    ThisExpression(p) {
      const owner = p.findParent((x) => x.isFunction() && !x.isArrowFunctionExpression() || x.isClass());
      if (!owner) {
        if (!initializers.has(p.parent)) hostUse(p, risks, properties, setProperties);
        return;
      }
      const m = p.parentPath;
      if (!m || !(m.isMemberExpression() || m.isOptionalMemberExpression()) || m.node.object !== p.node) {
        unsafeReceivers.add(owner.node);
        return;
      }
      const up = m.parentPath;
      if (isWriteContext(m) || (up.isCallExpression() || up.isOptionalCallExpression()) && up.node.callee === m.node) unsafeReceivers.add(owner.node);
      if ((owner.isFunctionDeclaration() || owner.isFunctionExpression()) && !owner.isInStrictMode() && keyOf$2(m.node) !== null) hostUse(p, risks, properties, setProperties);
    },
    Identifier(p) {
      const n = p.node, name = n.name;
      if (!wanted(n)) return;
      const b = p.scope.getBinding(name);
      const s = b ?? name;
      if (b && b.identifier === n && b.scope.parent) shadowed.add(identity(b.scope.parent, name));
      if (!b && p.isBindingIdentifier()) {
        if (!writes.has(s)) writes.set(s, []);
        writes.get(s).push(n);
      }
      if (!p.isReferencedIdentifier()) return;
      if (!b && HOSTS.has(name) && !initializers.has(p.parent)) hostUse(p, risks, properties, setProperties);
      if (!b && CODE.has(name)) dynamicCode(p, name, risks);
      if (!b && name === "arguments") {
        const fn = p.findParent((x) => x.isFunction() && !x.isArrowFunctionExpression());
        if (fn) argsUsed.add(fn.scope);
      }
      if (!names.has(name)) return;
      if (!refs.has(s)) refs.set(s, []);
      refs.get(s).push(p);
    }
  });
  function outside(s, name) {
    if (global(s) && properties.has(name)) return { reason: properties.get(name), open: false };
    let open;
    for (const r of risks) {
      if (r.names && !r.names.has(name) || !(r.scope ? identity(r.scope, name) === s : global(s))) continue;
      if (!r.open) return { reason: r.reason, open: false };
      open ??= r.reason;
    }
    return open === void 0 ? void 0 : { reason: open, open: true };
  }
  function mayRunEarly(fn, order, at2, seen = /* @__PURE__ */ new Set()) {
    const name = fn.node.id?.name;
    const binding = name ? fn.parentPath.scope.getBinding(name) : void 0;
    if (!name || !binding) return true;
    if (seen.has(binding)) return false;
    seen.add(binding);
    const out = outside(binding, name);
    if (out && !out.open) return true;
    let doubt = out?.reason;
    for (const r of binding.referencePaths) {
      let top = r;
      while (top && !order.index.has(top.node)) top = top.parentPath;
      if (!top) return true;
      if (top.isExportDeclaration() && (r === top || r.parentPath === top || r.parentPath?.isExportSpecifier())) continue;
      const user = declared(top);
      if (!user.isFunctionDeclaration()) {
        if (order.index.get(top.node) <= at2) return true;
        continue;
      }
      const via = mayRunEarly(user, order, at2, seen);
      if (via === true) return true;
      if (via) doubt ??= via;
    }
    return doubt ?? false;
  }
  function risk(s, init) {
    const reason = shadowed.has(s) ? (typeof s === "string" ? s : s.identifier.name) + " 存在同名遮蔽" : rewritten(s, init);
    return reason ? { reason, open: false } : outside(s, typeof s === "string" ? s : s.identifier.name);
  }
  function rewritten(s, init) {
    const name = typeof s === "string" ? s : s.identifier.name;
    if (typeof s === "string") {
      if (writes.get(s)?.some((n) => n !== init?.id)) return name + " 被重新赋值或删除";
    } else if (init) {
      if (libExports.isAssignmentExpression(init.init) && (!s.path.isVariableDeclarator() || s.path.node.init)) return name + " 被重新赋值";
      if (s.kind === "module" || s.kind === "param" && argsUsed.has(s.scope)) return name + " 是动态绑定或形参可经 arguments 改写";
      if (s.constantViolations.some((v) => v.node !== init.init)) return name + " 被重新赋值";
    } else {
      if (s.kind === "module" || s.kind === "param" && argsUsed.has(s.scope)) return name + " 是动态绑定或形参可经 arguments 改写";
      if (s.constantViolations.length) return name + " 被重新赋值";
    }
  }
  const ready = (read, order, at2, rotation2 = -1) => after(read, order, at2, mayRunEarly, rotation2);
  const setOnHost = (s) => global(s) && setProperties.has(typeof s === "string" ? s : s.identifier.name);
  return { refs, unsafeReceivers, orderOf, initialized, rewritten, outside, setOnHost, risk, ready };
}
const empty = (n) => libExports.isObjectExpression(n) && !n.properties.length;
const elsewhere = (read, init) => {
  const fn = read.getFunctionParent();
  return !!fn && !init.findParent((p) => p === fn || p.node === fn.node);
};
const namespace = (n) => libExports.isObjectExpression(n) && (!n.properties.length || n.properties.some((p) => libExports.isObjectProperty(p) && libExports.isIdentifier(p.value)));
function inlineNamespaceAlias(ast, globals, holds = () => false) {
  const applied = [], rejected = [], checks = [];
  const names = /* @__PURE__ */ new Set();
  const targets = /* @__PURE__ */ new Set();
  const aliasedBy = /* @__PURE__ */ new Map();
  walk$1(ast, (n) => {
    if (libExports.isAssignmentExpression(n) && libExports.isMemberExpression(n.left) && libExports.isIdentifier(n.right)) targets.add(n.right.name);
    const obj = libExports.isVariableDeclarator(n) ? n.init : libExports.isAssignmentExpression(n) ? n.right : null;
    const id2 = libExports.isVariableDeclarator(n) ? n.id : libExports.isAssignmentExpression(n, { operator: "=" }) ? n.left : null;
    if (!libExports.isIdentifier(id2)) return;
    if (namespace(obj)) {
      names.add(id2.name);
      for (const prop of obj.properties) if (libExports.isObjectProperty(prop) && libExports.isIdentifier(prop.value)) targets.add(prop.value.name);
    } else if (libExports.isIdentifier(obj)) {
      if (!aliasedBy.has(obj.name)) aliasedBy.set(obj.name, /* @__PURE__ */ new Set());
      aliasedBy.get(obj.name).add(id2.name);
    }
  });
  if (!names.size || !targets.size) return { applied, rejected, checks };
  for (const source of names) for (const id2 of aliasedBy.get(source) ?? []) names.add(id2);
  const candidates = [];
  const aliases = [];
  const { refs, unsafeReceivers, orderOf, initialized, risk, ready } = nameStability(ast, globals, names, targets, ({ path, scope, afterRotation, ...m }, value) => {
    if (libExports.isIdentifier(value) && names.has(value.name)) aliases.push({ ...m, sourceRef: value, sourceSymbol: identity(scope, value.name) });
    else if (namespace(value)) candidates.push({ ...m, path, scope, afterRotation, value });
  });
  const bySource = /* @__PURE__ */ new Map();
  for (const a of aliases) {
    const list = bySource.get(a.sourceSymbol) ?? [];
    list.push(a);
    bySource.set(a.sourceSymbol, list);
  }
  for (const c of candidates) {
    let add = function(key, v, i) {
      if (key === null || key === "__proto__" || values.has(key)) return false;
      values.set(key, v);
      if (libExports.isIdentifier(v)) props.set(key, { target: v, at: i });
      return true;
    };
    const group = [c];
    const parentOf = /* @__PURE__ */ new Map();
    const aliasRefs = /* @__PURE__ */ new Set();
    const seenSymbols = /* @__PURE__ */ new Set([c.symbol]);
    let groupBad = false;
    for (let i = 0; i < group.length && !groupBad; i++) {
      for (const a of bySource.get(group[i].symbol) ?? []) {
        if (seenSymbols.has(a.symbol)) {
          groupBad = true;
          break;
        }
        seenSymbols.add(a.symbol);
        parentOf.set(a, group[i]);
        aliasRefs.add(a.sourceRef);
        group.push(a);
      }
    }
    const uses = refs.get(c.symbol) ?? [];
    if (!uses.length && group.length === 1) continue;
    const order = orderOf(c.body);
    const at2 = order.index.get(c.init);
    if (at2 === void 0) continue;
    const { id: id2, value, init } = c;
    const rejectedSeen = /* @__PURE__ */ new Map();
    const reject = (who, reason, code = "namespace-alias") => {
      let seen = rejectedSeen.get(who);
      if (!seen) rejectedSeen.set(who, seen = /* @__PURE__ */ new Set());
      if (seen.has(reason)) return;
      seen.add(reason);
      rejected.push({
        object: who.id.name,
        objectRange: { start: who.init.start ?? null, end: who.init.end ?? null },
        line: who.id.loc?.start.line ?? 0,
        column: who.id.loc?.start.column ?? -1,
        code,
        message: "别名保留：" + reason
      });
    };
    if (groupBad) {
      reject(c, "别名链有循环或重复目标");
      continue;
    }
    const props = /* @__PURE__ */ new Map();
    const values = /* @__PURE__ */ new Map();
    const setup = /* @__PURE__ */ new Set();
    let invalid = !value.properties.every((p) => {
      if (libExports.isSpreadElement(p) || p.computed || libExports.isObjectMethod(p) && p.kind !== "method") return false;
      const key = libExports.isIdentifier(p.key) ? p.key.name : libExports.isStringLiteral(p.key) || libExports.isNumericLiteral(p.key) ? String(p.key.value) : null;
      return add(key, libExports.isObjectMethod(p) ? p : p.value, at2);
    });
    if (empty(value)) {
      for (let i = at2 + 1; i < order.items.length; i++) {
        const a = order.items[i];
        if (!libExports.isAssignmentExpression(a, { operator: "=" }) || !libExports.isMemberExpression(a.left) || !libExports.isIdentifier(a.left.object, { name: id2.name })) break;
        if (!add(keyOf$2(a.left), a.right, i)) {
          invalid = true;
          break;
        }
        setup.add(a.left);
      }
    }
    if (invalid) {
      reject(c, "对象包含动态、重复或非普通属性", "non-plain-literal");
      continue;
    }
    if (!props.size) continue;
    let groupDoubt;
    for (const who of group) {
      const why = risk(who.symbol, who);
      if (why && !why.open) {
        reject(who, why.reason);
        groupBad = true;
        break;
      }
      groupDoubt ??= why?.reason ?? (who.inner ? who.id.name + " 的赋值写在函数里，看不出什么时候执行" : void 0);
      if (who !== c) {
        if (who.body !== c.body) {
          reject(who, "别名和对象不在同一段执行列表里");
          groupBad = true;
          break;
        }
        const parent = parentOf.get(who);
        const selfAt = order.index.get(who.init), parentAt = parent ? order.index.get(parent.init) : void 0;
        if (selfAt === void 0 || parentAt === void 0 || selfAt <= parentAt) {
          reject(who, "别名赋值可能在对象初始化之前执行");
          groupBad = true;
          break;
        }
      }
    }
    if (groupBad) continue;
    const found = [];
    const groupChecks = [];
    for (const memberCand of group) {
      if (invalid) break;
      const ownUses = refs.get(memberCand.symbol) ?? [];
      const ownAt = order.index.get(memberCand.init);
      for (const r of ownUses) {
        if (aliasRefs.has(r.node)) continue;
        const m = r.parentPath;
        if (!m || !(m.isMemberExpression() || m.isOptionalMemberExpression()) || m.node.object !== r.node) {
          reject(memberCand, "对象本身被传出或参与运算", "escapes");
          invalid = true;
          break;
        }
        if (m.isMemberExpression() && setup.has(m.node)) continue;
        const key = keyOf$2(m.node);
        if (key === null || isWriteContext(m)) {
          reject(memberCand, key === null ? "对象使用动态键" : "属性 " + key + " 被写入或删除", "written");
          invalid = true;
          break;
        }
        const prop = props.get(key);
        const up = m.parentPath;
        const receiver = (up.isCallExpression() || up.isOptionalCallExpression()) && up.node.callee === m.node || up.isTaggedTemplateExpression() && up.node.tag === m.node;
        if (receiver) {
          const v = values.get(key);
          if (!v) {
            reject(memberCand, "调用继承方法可能传出或改写对象", "escapes");
            invalid = true;
            break;
          }
          const fn = functionOf(v, c.scope);
          if (fn && unsafeReceivers.has(fn)) {
            reject(memberCand, key + " 可能通过 this 改写或传出对象", "function-uses-this");
            invalid = true;
            break;
          }
          reject(memberCand, key + " 作为方法调用，保留 this");
          continue;
        }
        if (!prop) continue;
        const name = prop.target.name, source = identity(c.scope, name);
        const checkable = global(memberCand.symbol) && global(source) && ast.program.sourceType === "script";
        const when = m.isMemberExpression() && (ready(m, order, Math.max(prop.at, ownAt), memberCand === c && c.afterRotation ? at2 - 1 : -1) || !!c.inner && checkable && elsewhere(m, c.path) && "读取它的函数可能在赋值之前就被调用");
        if (!when) {
          reject(memberCand, key + " 是可选访问或可能在初始化前读取");
          continue;
        }
        if (source === c.symbol || source === memberCand.symbol || !libExports.isValidIdentifier(name) || name === "arguments" || identity(m.scope, name) !== source) {
          reject(memberCand, name + " 无法解析到相同绑定");
          continue;
        }
        const why = risk(source);
        if (why && !why.open) {
          reject(memberCand, why.reason);
          continue;
        }
        if (!initialized(source, c, prop.at)) {
          reject(memberCand, name + " 的 var 初值可能尚未执行");
          continue;
        }
        const doubt = groupDoubt ?? why?.reason ?? (typeof when === "string" ? when : void 0);
        let check;
        if (doubt) {
          if (!checkable) {
            reject(memberCand, doubt);
            continue;
          }
          check = groupChecks.find((x) => x.object === memberCand.id && x.key === key);
          if (!check) groupChecks.push(check = { object: memberCand.id, key, target: prop.target });
        }
        found.push({ memberCand, path: m, target: name, check, doubt });
      }
    }
    if (invalid) continue;
    checks.push(...groupChecks);
    const held = new Set(groupChecks.filter((x) => holds(x)));
    const pending = found.filter(({ memberCand, target, check, doubt }) => {
      if (!check || held.has(check)) return true;
      reject(memberCand, doubt + "，还没有在页面里核对到 " + memberCand.id.name + "." + check.key + " 就是 " + target);
      return false;
    });
    if (!pending.length) continue;
    const readsBy = /* @__PURE__ */ new Map();
    for (const { memberCand, path, target, check } of pending) {
      const member2 = path.node;
      const node = libExports.inherits(libExports.identifier(target), member2);
      path.replaceWith(node);
      const list = readsBy.get(memberCand) ?? [];
      list.push({ member: member2, node, ...check ? { check } : {} });
      readsBy.set(memberCand, list);
    }
    for (const [memberCand, reads] of readsBy) {
      applied.push({
        id: memberCand.id,
        init: memberCand.init,
        global: global(memberCand.symbol) || reads.some((r) => global(identity(c.scope, r.node.name))),
        reads
      });
    }
  }
  return { applied, rejected, checks };
}
const ENCODERS = /* @__PURE__ */ new Set(["Utf8", "Latin1", "Utf16", "Utf16LE", "Hex", "Base64", "Base64url"]);
const CIPHERS = /* @__PURE__ */ new Set(["AES", "DES", "TripleDES", "RC4", "RC4Drop", "Rabbit", "RabbitLegacy", "Blowfish", "SM4", "sm4"]);
const DIGEST = /^(?:Hmac)?(?:MD5|SHA1|SHA224|SHA256|SHA384|SHA512|SHA3|RIPEMD160|SM3)$/;
const isMember$1 = (n) => libExports.isMemberExpression(n);
function calleeTail(callee) {
  if (libExports.isIdentifier(callee)) return [null, callee.name];
  return isMember$1(callee) ? [isMember$1(callee.object) ? keyOf$2(callee.object) : libExports.isIdentifier(callee.object) ? callee.object.name : null, keyOf$2(callee)] : [null, null];
}
function encoded(n) {
  if (!libExports.isCallExpression(n) || n.arguments.length !== 1 || !isMember$1(n.callee) || keyOf$2(n.callee) !== "parse" || !isMember$1(n.callee.object)) return null;
  const enc = keyOf$2(n.callee.object), holder = n.callee.object.object;
  if (!enc || !ENCODERS.has(enc) || !isMember$1(holder) || keyOf$2(holder) !== "enc") return null;
  const ns = holder.object;
  const root = libExports.isCallExpression(ns) && !ns.arguments.length ? ns.callee : isMember$1(ns) && ["a", "default"].includes(keyOf$2(ns) ?? "") ? ns.object : ns;
  return libExports.isIdentifier(root) ? { root, plain: root === ns, enc, arg: n.arguments[0] } : null;
}
function materialArg(call, i) {
  const [holder, fn] = calleeTail(call.callee);
  if (!fn) return false;
  if (fn === "parse") return i === 0 && ENCODERS.has(holder ?? "");
  if (fn === "encrypt" || fn === "decrypt") return i === 1 && CIPHERS.has(holder ?? "");
  if (fn === "PBKDF2" || fn === "EvpKDF") return i < 2;
  if (fn === "setPublicKey" || fn === "setPrivateKey") return i === 0;
  if (fn === "doEncrypt" || fn === "doDecrypt" || fn === "doSignature") return i === 1;
  return i === 1 && fn.startsWith("Hmac") && DIGEST.test(fn);
}
const propName = (p) => !p.computed && libExports.isIdentifier(p.key) ? p.key.name : libExports.isStringLiteral(p.key) ? p.key.value : null;
const worst = (a, b) => a === "write" || b === "write" ? "write" : a === "unknown" || b === "unknown" ? "unknown" : "read";
function useOf(p, seen, depth = 0) {
  const up = p.parentPath, n = p.node;
  if (!up || depth > 12) return "unknown";
  const flow = () => useOf(up, seen, depth + 1);
  const into = (b) => {
    if (!b) return "unknown";
    if (seen.has(b)) return "read";
    seen.add(b);
    return b.referencePaths.reduce((r, x) => r === "write" ? r : worst(r, useOf(x, seen, depth + 1)), "read");
  };
  if (up.isMemberExpression() || up.isOptionalMemberExpression()) {
    if (up.node.object !== n) return "read";
    if (isWriteContext(up)) return "write";
    const call = up.parentPath;
    if ((call?.isCallExpression() || call?.isOptionalCallExpression()) && call.node.callee === up.node) return ["toString", "clone", "slice", "join"].includes(keyOf$2(up.node) ?? "") ? "read" : ["concat", "clamp", "push", "splice", "fill", "sort", "reverse"].includes(keyOf$2(up.node) ?? "") ? "write" : "unknown";
    return flow();
  }
  if (up.isBinaryExpression() && /^[!=]==?$|^instanceof$/.test(up.node.operator)) return "write";
  if (up.isExpressionStatement() || up.isBinaryExpression() || up.isTemplateLiteral() || up.isUnaryExpression() && up.node.operator !== "delete") return "read";
  if ((up.isIfStatement() || up.isWhileStatement() || up.isConditionalExpression()) && up.node.test === n) return "read";
  if (up.isSequenceExpression()) return up.node.expressions.at(-1) === n ? flow() : "read";
  if (up.isLogicalExpression() || up.isConditionalExpression() || up.isObjectExpression() || up.isArrayExpression()) return flow();
  if (up.isObjectProperty()) return up.node.value === n && up.parentPath.isObjectExpression() ? useOf(up.parentPath, seen, depth + 1) : "unknown";
  if (up.isVariableDeclarator()) return libExports.isIdentifier(up.node.id) ? into(up.scope.getBinding(up.node.id.name)) : "unknown";
  if (up.isAssignmentExpression({ operator: "=" }) && up.node.right === n) return libExports.isIdentifier(up.node.left) ? worst(into(up.scope.getBinding(up.node.left.name)), flow()) : "unknown";
  if (up.isCallExpression() && up.node.callee !== n) {
    const i = up.node.arguments.indexOf(n), [holder, fn] = calleeTail(up.node.callee);
    if (fn && ((fn === "encrypt" || fn === "decrypt") && CIPHERS.has(holder ?? "") || holder && (DIGEST.test(fn) || fn === "PBKDF2" || fn === "EvpKDF") || fn === "stringify" && (holder === "JSON" || ENCODERS.has(holder ?? "")) || !holder && fn === "String" && !up.scope.getBinding(fn))) return "read";
    if (holder === "console") return "read";
    const b = libExports.isIdentifier(up.node.callee) ? up.scope.getBinding(up.node.callee.name) : void 0;
    const f = !b?.constant ? null : b.path.isFunctionDeclaration() ? b.path : b.path.isVariableDeclarator() ? b.path.get("init") : null;
    if (!f?.isFunction() || up.node.arguments.slice(0, i + 1).some((a) => libExports.isSpreadElement(a))) return "unknown";
    const param = f.node.params[i];
    let usesArguments2 = false;
    libExports.traverseFast(f.node, (x) => {
      if (libExports.isIdentifier(x, { name: "arguments" })) usesArguments2 = true;
    });
    if (usesArguments2 || f.node.params.slice(0, i + 1).some((x) => libExports.isRestElement(x))) return "unknown";
    return !param ? "read" : libExports.isIdentifier(param) ? into(f.scope.getBinding(param.name)) : "unknown";
  }
  return "unknown";
}
function inlineFixedMaterial(ast, globals, holds = () => false) {
  const applied = [], held = [], checks = [];
  const done = { applied, held, checks };
  const objects = /* @__PURE__ */ new Set(), texts = /* @__PURE__ */ new Set(), slots = /* @__PURE__ */ new Set(), roots = /* @__PURE__ */ new Set();
  let patched = false;
  walk$1(ast, (n) => {
    if (libExports.isCallExpression(n)) n.arguments.forEach((a, i) => {
      if (libExports.isIdentifier(a) && materialArg(n, i)) slots.add(a.name);
    });
    else if (libExports.isObjectProperty(n)) {
      if (libExports.isIdentifier(n.value) && propName(n) === "iv") slots.add(n.value.name);
    }
    const id2 = libExports.isVariableDeclarator(n) ? n.id : libExports.isAssignmentExpression(n, { operator: "=" }) ? n.left : null;
    const value = libExports.isVariableDeclarator(n) ? n.init : libExports.isAssignmentExpression(n) ? n.right : null;
    if (isMember$1(id2) && keyOf$2(id2) === "parse" && isMember$1(id2.object) && ENCODERS.has(keyOf$2(id2.object) ?? "")) patched = true;
    if (!libExports.isIdentifier(id2)) return;
    const e = encoded(value);
    if (e) {
      objects.add(id2.name);
      roots.add(e.root.name);
    } else if (libExports.isStringLiteral(value) && value.value) texts.add(id2.name);
  });
  const names = /* @__PURE__ */ new Set([...objects, ...[...texts].filter((x) => slots.has(x))]);
  if (!names.size) return done;
  const found = [];
  const st = nameStability(ast, globals, names, roots, (m) => {
    if (!m.inner) found.push(m);
  });
  const valueOf = (m) => libExports.isVariableDeclarator(m.init) ? m.init.init : m.init.right;
  for (const wantText of [true, false]) for (const m of found) {
    const value = valueOf(m), e = wantText ? null : encoded(value);
    const text = wantText ? value : e?.arg;
    if (!libExports.isStringLiteral(text)) continue;
    const order = st.orderOf(m.body), at2 = order.index.get(m.init);
    const reads = (st.refs.get(m.symbol) ?? []).filter((r) => {
      const up = r.parentPath;
      if (e) return !up?.isUnaryExpression() && (global(m.symbol) || r.getFunctionParent()?.node !== m.path.getFunctionParent()?.node);
      return up?.isCallExpression() ? materialArg(up.node, up.node.arguments.indexOf(r.node)) : !!up?.isObjectProperty() && up.node.value === r.node && propName(up.node) === "iv";
    });
    if (at2 === void 0 || !reads.length) continue;
    const name = m.id.name, hold = (why2) => {
      held.push({ id: m.id, why: why2 });
    };
    const why = st.rewritten(m.symbol, m), out = st.outside(m.symbol, name);
    if (why || out && !out.open) {
      hold(why ?? out.reason);
      continue;
    }
    let doubt = out?.reason;
    const rootSymbol = e ? identity(m.scope, e.root.name) : null;
    if (e && rootSymbol) {
      if (patched || st.rewritten(rootSymbol) || st.setOnHost(rootSymbol) || !e.plain && (typeof rootSymbol === "string" || !rootSymbol.constant)) {
        hold(e.root.name + " 的编码方法可能被换掉");
        continue;
      }
      const seen = /* @__PURE__ */ new Set();
      const use = (st.refs.get(m.symbol) ?? []).reduce((r, x) => worst(r, useOf(x, seen)), "read");
      if (use === "write") {
        hold(name + " 的内容被改写，或者拿它比较是不是同一个对象");
        continue;
      }
      if (use === "unknown") {
        if (!slots.has(name)) {
          hold(name + " 交给了内容看不清的代码，可能被改写");
          continue;
        }
        doubt ??= name + " 交给了内容看不清的代码，可能被改写";
      }
    }
    const ok = reads.filter((r) => {
      if (rootSymbol && identity(r.scope, e.root.name) !== rootSymbol) return false;
      const when = st.ready(r, order, at2, m.afterRotation ? at2 - 1 : -1);
      if (typeof when === "string") doubt ??= when;
      return !!when;
    });
    if (!ok.length) {
      hold(name + " 可能在赋值前读取");
      continue;
    }
    if (doubt) {
      if (!global(m.symbol) || ast.program.sourceType !== "script") {
        hold(doubt);
        continue;
      }
      const check = { id: m.id, enc: e?.enc ?? null, text: text.value };
      checks.push(check);
      if (!holds(check)) {
        hold(doubt + "，还没有在页面里核对到它此刻的值");
        continue;
      }
    }
    const list = [];
    for (const r of ok) {
      const node = r.node, up = r.parentPath;
      const literal = libExports.cloneNode(value, true, true);
      literal.leadingComments = literal.innerComments = literal.trailingComments = null;
      if (up?.isObjectProperty() && up.node.shorthand) up.node.shorthand = false;
      r.replaceWith(libExports.inherits(literal, node));
      list.push({ node, value: literal });
    }
    applied.push({ id: m.id, init: m.init, global: global(m.symbol), checked: !!doubt, reads: list });
  }
  return done;
}
function bytesOf(enc, text) {
  try {
    if (enc === "Utf8") {
      encodeURIComponent(text);
      return [...new TextEncoder().encode(text)];
    }
    if (enc === "Latin1") return [...text].map((c) => c.charCodeAt(0) & 255);
    if (enc === "Hex") return /^(?:[0-9a-f]{2})*$/i.test(text) ? (text.match(/../g) ?? []).map((h) => parseInt(h, 16)) : null;
    if (enc === "Base64") return /^[A-Za-z0-9+/]*={0,2}$/.test(text) && text.length % 4 === 0 ? [...atob(text)].map((c) => c.charCodeAt(0)) : null;
  } catch {
  }
  return null;
}
function materialPair(c, name) {
  const label = name + " 的值";
  if (!c.enc) return { left: name, right: JSON.stringify(c.text), label };
  const b = bytesOf(c.enc, c.text);
  if (!b || b.length > 512) return null;
  const words = [];
  b.forEach((x, i) => {
    words[i >>> 2] = (words[i >>> 2] ?? 0) | x << 24 - i % 4 * 8;
  });
  return { left: "(" + [name + ".sigBytes===" + b.length, ...words.map((w, i) => name + ".words[" + i + "]===" + w)].join("&&") + ")", right: "true", label };
}
function attached$2(p) {
  const c = p.container;
  return !!c && (Array.isArray(c) ? c[p.key] === p.node : c[p.key] === p.node);
}
function valueNode(v, scope) {
  if (typeof v === "string") return libExports.stringLiteral(v);
  if (typeof v === "boolean") return libExports.booleanLiteral(v);
  if (v === null) return libExports.nullLiteral();
  if (v === void 0) return scope.getBinding("undefined") ? libExports.unaryExpression("void", libExports.numericLiteral(0)) : libExports.identifier("undefined");
  if (Number.isNaN(v) || !Number.isFinite(v)) {
    const name = Number.isNaN(v) ? "NaN" : "Infinity";
    if (scope.getBinding(name)) return null;
    const id2 = libExports.identifier(name);
    return v === -Infinity ? libExports.unaryExpression("-", id2) : id2;
  }
  if (v < 0 || Object.is(v, -0)) return libExports.unaryExpression("-", libExports.numericLiteral(-v));
  return libExports.numericLiteral(v);
}
function hasCandidate$2(ast) {
  return someNode(ast.program, (n) => n.type === "CallExpression" && (libExports.isFunctionExpression(n.callee) || libExports.isArrowFunctionExpression(n.callee)) && n.arguments.some((a) => libExports.isArrayExpression(a) && a.elements.some(itemMayYield)));
}
function inlineArrayConstants(ast) {
  if (!hasCandidate$2(ast) || reflectiveIn(ast.program)) return [];
  freshScopes(ast);
  let program = null;
  traverse$3(ast, { Program(p) {
    program = p;
    p.stop();
  } });
  if (!program) return [];
  const reads = arrayTableReads(program, true);
  if (reads.size === 0) return [];
  const out = [];
  for (const r of reads.values()) {
    const m = r.path;
    if (!m.node || !attached$2(m)) continue;
    const parent = m.parentPath;
    const called = !!parent && ((parent.isCallExpression() || parent.isOptionalCallExpression() || parent.isNewExpression()) && parent.node.callee === m.node || parent.isTaggedTemplateExpression() && parent.node.tag === m.node);
    let next;
    if (r.element.kind === "literal") {
      if (called) continue;
      next = valueNode(r.element.value, m.scope);
    } else {
      next = m.scope.getBinding(r.element.name) ? null : libExports.identifier(r.element.name);
    }
    if (!next) continue;
    const range2 = { start: typeof m.node.start === "number" ? m.node.start : null, end: typeof m.node.end === "number" ? m.node.end : null };
    const original = generate(m.node, { compact: true }).code;
    m.replaceWith(next);
    out.push({ table: r.table, index: r.index, range: range2, original, replaced: generate(next, { compact: true }).code, arrayStart: r.arrayStart });
  }
  return out;
}
function readsAfterDeclaration(b) {
  const declFn = b.scope.getFunctionParent();
  const declEnd = b.path.parentPath?.node?.end ?? b.path.node.end;
  const declStmt = b.path.parentPath?.isVariableDeclaration() ? b.path.parentPath : null;
  const afterDecl = (p) => {
    if (!declStmt || typeof declStmt.listKey !== "string") return false;
    const later = p.findParent((x) => x.parentPath === declStmt && x.listKey === "declarations");
    if (later && typeof later.key === "number" && later.key > b.path.key) return true;
    const holder = p.findParent((x) => x.parentPath === declStmt.parentPath && x.listKey === declStmt.listKey);
    return !!holder && typeof holder.key === "number" && holder.key > declStmt.key;
  };
  const out = [];
  for (const r of b.referencePaths) {
    const rn = r.node;
    if (r.parentPath?.isUnaryExpression({ operator: "typeof" }) || typeof rn.start !== "number") continue;
    const fn = r.getFunctionParent();
    let safe = false;
    if (fn && fn.scope !== declFn) {
      let top = fn;
      while (top.getFunctionParent() && top.getFunctionParent().scope !== declFn) top = top.getFunctionParent();
      safe = !top.isFunctionDeclaration() && afterDecl(top);
    } else safe = afterDecl(r) && !r.findParent((x) => x.isLoop() && x.node.start < declEnd);
    if (safe) out.push(r);
  }
  return out;
}
function attached$1(p) {
  const c = p.container;
  return !!c && (Array.isArray(c) ? c[p.key] === p.node : c[p.key] === p.node);
}
const isValueLiteral = (n) => libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n);
function inlineDecodedLocals(ast, isDecoded) {
  freshScopes(ast);
  const out = [];
  const decls = [];
  const decoded = (n) => n.type === "VariableDeclarator" && libExports.isIdentifier(n.id) && isValueLiteral(n.init) && isDecoded(n.init);
  traverseWhere(ast, decoded, { VariableDeclarator(p) {
    if (decoded(p.node)) decls.push(p);
  } });
  for (const p of decls) {
    const id2 = p.node.id;
    const init = p.node.init;
    const b = p.scope.getBinding(id2.name);
    if (!b || b.path !== p || !b.constant || !["var", "let", "const"].includes(b.kind) || b.scope.path.isProgram()) continue;
    if (evalMayWrite(b.scope.block, id2.name)) continue;
    for (const r of readsAfterDeclaration(b)) {
      if (!libExports.isIdentifier(r.node, { name: id2.name }) || !attached$1(r)) continue;
      const parent = r.parentPath;
      if (parent?.isUnaryExpression({ operator: "delete" })) continue;
      if (parent?.isExportSpecifier()) continue;
      const range2 = { start: typeof r.node.start === "number" ? r.node.start : null, end: typeof r.node.end === "number" ? r.node.end : null };
      if (parent?.isObjectProperty() && parent.node.shorthand && parent.node.value === r.node) parent.node.shorthand = false;
      const lit = libExports.cloneNode(init, false, true);
      lit.start = null;
      lit.end = null;
      lit.loc = null;
      r.replaceWith(lit);
      out.push({ name: id2.name, range: range2, declStart: typeof id2.start === "number" ? id2.start : null, replaced: generate(lit, { compact: true }).code });
    }
  }
  return out;
}
let Bail$1 = class Bail extends Error {
};
const bail$1 = () => {
  throw new Bail$1();
};
const isFn$1 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const prim = (v) => typeof v === "object" && v !== null ? bail$1() : v;
const truthy = (v) => typeof v === "object" && v !== null ? true : !!v;
let Env$1 = class Env {
  constructor(outer, args) {
    this.outer = outer;
    this.args = args;
  }
  vars = /* @__PURE__ */ new Map();
  find(b) {
    return this.vars.has(b) ? this : this.outer?.find(b) ?? null;
  }
  get(b) {
    return this.vars.get(b);
  }
  set(b, v) {
    this.vars.set(b, v);
  }
  /** 箭头函数没有自己的 arguments，用外面的 */
  argsOf() {
    return this.args ?? this.outer?.argsOf() ?? null;
  }
};
const STRING_METHODS = /* @__PURE__ */ new Set(["charAt", "charCodeAt", "codePointAt", "indexOf", "lastIndexOf", "slice", "substring", "substr", "split", "concat", "toLowerCase", "toUpperCase", "trim"]);
const ARRAY_READS = /* @__PURE__ */ new Set(["join", "slice", "concat", "indexOf", "map"]);
const ARRAY_WRITES = /* @__PURE__ */ new Set(["push", "pop", "shift", "unshift", "reverse"]);
const BUILTINS = /* @__PURE__ */ new Set(["String", "Array", "Number", "parseInt", "undefined", "arguments"]);
const MAX_STEPS = 2e5;
function readsOnly(ref) {
  const m = ref.parent, p = ref.parentPath?.parent;
  if (!libExports.isMemberExpression(m) || m.object !== ref.node || !p) return false;
  if ((libExports.isCallExpression(p) || libExports.isNewExpression(p) || libExports.isOptionalCallExpression(p)) && p.callee === m) {
    const k = memberName(m);
    return k !== null && k !== "map" && libExports.isCallExpression(p) && ARRAY_READS.has(k);
  }
  return !writesMember(ref.parentPath);
}
function writesMember(m) {
  const p = m.parent;
  return libExports.isTaggedTemplateExpression(p) || libExports.isUpdateExpression(p) || libExports.isUnaryExpression(p, { operator: "delete" }) || libExports.isPattern(p) || libExports.isRestElement(p) || (libExports.isAssignmentExpression(p) || libExports.isForXStatement(p)) && p.left === m.node || libExports.isObjectProperty(p) && libExports.isObjectPattern(m.parentPath?.parent);
}
const within$1 = (b, p) => b.scope.path.node === p.node || !!b.scope.path.findParent((x) => x.node === p.node);
function provenPure(root, inner, outside) {
  const own = inner ?? root;
  if (libExports.isArrowFunctionExpression(own.node) && usesArguments(own)) return false;
  const fine = (p) => {
    const n = p.node;
    if (libExports.isThisExpression(n) || libExports.isSuper(n) || libExports.isAwaitExpression(n) || libExports.isYieldExpression(n) || libExports.isNewExpression(n) || libExports.isTaggedTemplateExpression(n) || libExports.isClass(n) || libExports.isWithStatement(n) || libExports.isTryStatement(n) || libExports.isThrowStatement(n) || libExports.isForInStatement(n) || libExports.isImport(n) || libExports.isMetaProperty(n) || libExports.isDebuggerStatement(n)) return false;
    if (libExports.isFunction(n)) {
      if (n.async || n.generator || libExports.isObjectMethod(n)) return false;
      if (p.node !== root.node && libExports.isLoop(p.findParent((x) => x.node === root.node || libExports.isLoop(x.node))?.node)) return false;
    }
    const target = libExports.isAssignmentExpression(n) ? n.left : libExports.isUpdateExpression(n) ? n.argument : null;
    if (libExports.isUnaryExpression(n, { operator: "delete" })) return false;
    if (target) {
      const base = libExports.isMemberExpression(target) ? target.object : target;
      const b2 = libExports.isIdentifier(base) ? p.scope.getBinding(base.name) : void 0;
      if (!b2 || !within$1(b2, own)) return false;
      if (b2.kind === "param" && usesArguments(own)) return false;
    }
    if (!p.isReferencedIdentifier()) return true;
    const name = n.name, b = p.scope.getBinding(name);
    if (!b) return BUILTINS.has(name);
    if (!within$1(b, root)) {
      outside.add(b);
      return true;
    }
    if (!inner || within$1(b, inner)) return true;
    const d = b.path.node;
    return readsOnly(p) || libExports.isCallExpression(p.parent) && p.parent.callee === n || libExports.isVariableDeclarator(d) && (libExports.isStringLiteral(d.init) || libExports.isNumericLiteral(d.init));
  };
  let ok = fine(root);
  if (ok) root.traverse({ enter(p) {
    if (!fine(p)) {
      ok = false;
      p.stop();
    }
  } });
  return ok;
}
class Machine {
  constructor(outside) {
    this.outside = outside;
  }
  /** 查过写死的表，或者用过 String.fromCharCode */
  tableUsed = false;
  steps = 0;
  /** 调用时传进来的：从这里面取一项不算查表 */
  given = /* @__PURE__ */ new Set();
  /** 正在执行的函数 */
  active = /* @__PURE__ */ new Set();
  run(c, args) {
    const first = !this.active.has(c.fn.node);
    this.active.add(c.fn.node);
    const v = this.body(c, args);
    if (first) this.active.delete(c.fn.node);
    return v;
  }
  body(c, args) {
    const env = new Env$1(c.env, libExports.isArrowFunctionExpression(c.fn.node) ? null : args);
    for (const a of [args, ...args]) this.given.add(a);
    subs(c.fn, "params").forEach((p, i) => {
      const n = p.node;
      if (libExports.isIdentifier(n)) env.set(this.bindingOf(p), args[i]);
      else if (libExports.isRestElement(n) && libExports.isIdentifier(n.argument)) {
        const rest = args.slice(i);
        this.given.add(rest);
        env.set(this.bindingOf(sub(p, "argument")), rest);
      } else if (libExports.isAssignmentPattern(n) && libExports.isIdentifier(n.left)) env.set(this.bindingOf(sub(p, "left")), args[i] === void 0 ? this.eval(sub(p, "right"), env) : args[i]);
      else bail$1();
    });
    const body = sub(c.fn, "body");
    if (!libExports.isBlockStatement(body.node)) return this.eval(body, env);
    const r = this.exec(body, env);
    return r && typeof r === "object" ? r.ret : void 0;
  }
  bindingOf(p) {
    return p.scope.getBinding(p.node.name) ?? bail$1();
  }
  tick() {
    if (++this.steps > MAX_STEPS) bail$1();
  }
  exec(p, env) {
    this.tick();
    const n = p.node;
    switch (n.type) {
      case "BlockStatement":
        for (const s of subs(p, "body")) {
          const r = this.exec(s, env);
          if (r) return r;
        }
        return null;
      case "ExpressionStatement":
        this.eval(sub(p, "expression"), env);
        return null;
      case "VariableDeclaration":
        for (const d of subs(p, "declarations")) {
          const { id: id2, init } = d.node;
          if (!libExports.isIdentifier(id2)) bail$1();
          if (init) env.set(this.bindingOf(sub(d, "id")), this.eval(sub(d, "init"), env));
          else if (n.kind !== "var") env.set(this.bindingOf(sub(d, "id")), void 0);
        }
        return null;
      case "ReturnStatement":
        return { ret: n.argument ? this.eval(sub(p, "argument"), env) : void 0 };
      case "IfStatement":
        if (truthy(this.eval(sub(p, "test"), env))) return this.exec(sub(p, "consequent"), env);
        return n.alternate ? this.exec(sub(p, "alternate"), env) : null;
      case "ForOfStatement":
        return this.forOf(p, n, env);
      case "ForStatement":
      case "WhileStatement":
      case "DoWhileStatement":
        return this.loop(p, n, env);
      case "BreakStatement":
        return n.label ? bail$1() : "break";
      case "ContinueStatement":
        return n.label ? bail$1() : "continue";
      case "FunctionDeclaration":
      case "EmptyStatement":
        return null;
      default:
        return bail$1();
    }
  }
  forOf(p, n, env) {
    const list = this.eval(sub(p, "right"), env);
    if (n.await || !libExports.isVariableDeclaration(n.left) || !libExports.isIdentifier(n.left.declarations[0].id) || !(Array.isArray(list) || typeof list === "string")) return bail$1();
    const id2 = sub(subs(sub(p, "left"), "declarations")[0], "id");
    for (const x of list) {
      this.tick();
      env.set(this.bindingOf(id2), x);
      const r = this.exec(sub(p, "body"), env);
      if (r === "break") break;
      if (r && r !== "continue") return r;
    }
    return null;
  }
  loop(p, n, env) {
    if (libExports.isForStatement(n) && n.init) {
      if (libExports.isVariableDeclaration(n.init)) this.exec(sub(p, "init"), env);
      else this.eval(sub(p, "init"), env);
    }
    for (let first = libExports.isDoWhileStatement(n); ; first = false) {
      this.tick();
      if (!first && n.test && !truthy(this.eval(sub(p, "test"), env))) return null;
      const r = this.exec(sub(p, "body"), env);
      if (r === "break") return null;
      if (r && r !== "continue") return r;
      if (libExports.isForStatement(n) && n.update) this.eval(sub(p, "update"), env);
    }
  }
  read(p, env) {
    const name = p.node.name, b = p.scope.getBinding(name);
    if (!b) return name === "undefined" ? void 0 : name === "arguments" ? env.argsOf() ?? bail$1() : bail$1();
    if (this.outside.has(b)) return this.outside.get(b);
    const e = env.find(b);
    if (e) return e.get(b);
    if (b.kind === "hoisted" && libExports.isFunctionDeclaration(b.path.node) && !b.constantViolations.length) return { fn: b.path, env };
    return b.kind === "var" && libExports.isVariableDeclarator(b.path.node) && this.active.has(b.scope.block) ? void 0 : bail$1();
  }
  assign(target, v, env) {
    const n = target.node;
    if (libExports.isIdentifier(n)) {
      const b = this.bindingOf(target);
      (env.find(b) ?? env).set(b, v);
      return v;
    }
    if (!libExports.isMemberExpression(n) || !n.computed) return bail$1();
    const o = this.eval(sub(target, "object"), env), k = prim(this.eval(sub(target, "property"), env));
    if (!Array.isArray(o) || typeof k !== "number" || !Number.isInteger(k) || k < 0 || k > o.length) return bail$1();
    o[k] = v;
    return v;
  }
  eval(p, env) {
    this.tick();
    const n = p.node, at2 = (k) => this.eval(sub(p, k), env);
    switch (n.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return n.value;
      case "NullLiteral":
        return null;
      case "Identifier":
        return this.read(p, env);
      case "ParenthesizedExpression":
        return at2("expression");
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return { fn: p, env };
      case "SequenceExpression": {
        let v;
        for (const x of subs(p, "expressions")) v = this.eval(x, env);
        return v;
      }
      case "ConditionalExpression":
        return truthy(at2("test")) ? at2("consequent") : at2("alternate");
      case "LogicalExpression": {
        const a = at2("left");
        return (n.operator === "&&" ? truthy(a) : n.operator === "||" ? !truthy(a) : a === null || a === void 0) ? at2("right") : a;
      }
      case "ArrayExpression":
        return subs(p, "elements").map((x) => x.node && libExports.isExpression(x.node) ? this.eval(x, env) : bail$1());
      case "TemplateLiteral": {
        const xs = subs(p, "expressions");
        return n.quasis.map((q, i) => (q.value.cooked ?? bail$1()) + (xs[i] ? String(prim(this.eval(xs[i], env))) : "")).join("");
      }
      case "UnaryExpression": {
        const v = at2("argument");
        switch (n.operator) {
          case "!":
            return !truthy(v);
          case "-":
            return -prim(v);
          case "+":
            return +prim(v);
          case "~":
            return ~prim(v);
          case "void":
            return void 0;
          default:
            return bail$1();
        }
      }
      case "BinaryExpression":
        return libExports.isPrivateName(n.left) ? bail$1() : this.binary(n.operator, prim(at2("left")), prim(at2("right")));
      case "UpdateExpression": {
        const old = Number(prim(at2("argument"))), next = n.operator === "++" ? old + 1 : old - 1;
        this.assign(sub(p, "argument"), next, env);
        return n.prefix ? next : old;
      }
      case "AssignmentExpression": {
        if (n.operator === "=") return this.assign(sub(p, "left"), at2("right"), env);
        if (/^(?:&&|\|\||\?\?)=$/.test(n.operator)) return bail$1();
        const a = prim(at2("left"));
        return this.assign(sub(p, "left"), this.binary(n.operator.slice(0, -1), a, prim(at2("right"))), env);
      }
      case "MemberExpression":
        return this.member(p, n, env);
      case "CallExpression":
        return this.callExpression(p, n, env);
      default:
        return bail$1();
    }
  }
  binary(op, a, b) {
    switch (op) {
      case "+":
        return a + b;
      case "-":
        return a - b;
      case "*":
        return a * b;
      case "/":
        return a / b;
      case "%":
        return a % b;
      case "**":
        return a ** b;
      case "|":
        return a | b;
      case "&":
        return a & b;
      case "^":
        return a ^ b;
      case "<<":
        return a << b;
      case ">>":
        return a >> b;
      case ">>>":
        return a >>> b;
      case "<":
        return a < b;
      case "<=":
        return a <= b;
      case ">":
        return a > b;
      case ">=":
        return a >= b;
      case "===":
        return a === b;
      case "!==":
        return a !== b;
      // eslint-disable-next-line eqeqeq
      case "==":
        return a == b;
      // eslint-disable-next-line eqeqeq
      case "!=":
        return a != b;
      default:
        return bail$1();
    }
  }
  member(p, n, env) {
    const o = this.eval(sub(p, "object"), env);
    if (typeof o !== "string" && !Array.isArray(o)) return bail$1();
    const k = n.computed ? prim(this.eval(sub(p, "property"), env)) : memberName(n);
    if (k === "length") return o.length;
    const i = typeof k === "string" && /^(?:0|[1-9]\d{0,9})$/.test(k) ? Number(k) : k;
    if (typeof i !== "number" || !Number.isInteger(i) || i < 0) return bail$1();
    if (i >= o.length) return o === env.argsOf() ? void 0 : bail$1();
    if (!this.given.has(o)) this.tableUsed = true;
    return o[i];
  }
  callExpression(p, n, env) {
    const callee = sub(p, "callee"), c = callee.node;
    const args = () => subs(p, "arguments").flatMap((a) => {
      if (!libExports.isSpreadElement(a.node)) return [this.eval(a, env)];
      const v = this.eval(sub(a, "argument"), env);
      return Array.isArray(v) ? v : bail$1();
    });
    if (libExports.isIdentifier(c) && !callee.scope.getBinding(c.name)) {
      const v = args().map(prim);
      if (c.name === "parseInt" && v.length && v.length <= 2) return parseInt(String(v[0]), v[1] === void 0 ? void 0 : Number(v[1]));
      if (c.name === "String" && v.length === 1) return String(v[0]);
      if (c.name === "Number" && v.length === 1) return Number(v[0]);
      return bail$1();
    }
    if (libExports.isMemberExpression(c)) {
      const k = memberName(c), whole = builtinPath(callee);
      if (k === null) return bail$1();
      if (whole === "String.fromCharCode" || whole === "String.fromCharCode.apply") {
        const v = args(), codes = whole.endsWith("apply") ? v[1] : v;
        if (!Array.isArray(codes)) return bail$1();
        this.tableUsed = true;
        return String.fromCharCode(...codes.map((x) => Number(prim(x))));
      }
      const via = whole === "Array.from" ? "slice" : k === "call" ? arrayMethod(sub(callee, "object")) : null;
      if (via) {
        const v = args();
        if (!Array.isArray(v[0]) || !ARRAY_READS.has(via) || whole === "Array.from" && v.length !== 1) return bail$1();
        const r = this.method(v[0], via, v.slice(1));
        if (this.given.has(v[0]) && via === "slice") this.given.add(r);
        return r;
      }
      const o = this.eval(sub(callee, "object"), env);
      return isFn$1(o) ? bail$1() : this.method(o, k, args());
    }
    const f = this.eval(callee, env);
    return isFn$1(f) ? this.run(f, args()) : bail$1();
  }
  method(o, k, args) {
    if (typeof o === "string") {
      if (!STRING_METHODS.has(k)) return bail$1();
      if (k === "charAt" || k === "charCodeAt" || k === "codePointAt") {
        const i = args.length ? Number(prim(args[0])) : 0;
        if (!(i >= 0 && i < o.length)) return bail$1();
        if (!this.given.has(o)) this.tableUsed = true;
      }
      return o[k](...args.map(prim));
    }
    if (Array.isArray(o)) {
      if (k === "map") {
        const f = args[0];
        return isFn$1(f) && f.fn.node.params.length <= 2 && !usesArguments(f.fn) ? o.map((x, i) => this.run(f, [x, i])) : bail$1();
      }
      if (k === "join") return o.some((x) => typeof x === "object" && x !== null) ? bail$1() : o.join(args.length ? String(prim(args[0])) : ",");
      return ARRAY_READS.has(k) || ARRAY_WRITES.has(k) ? o[k](...args) : bail$1();
    }
    if (typeof o === "number" && k === "toString") return o.toString(args.length ? Number(prim(args[0])) : 10);
    return bail$1();
  }
}
function builtinPath(p) {
  const n = p.node;
  if (libExports.isIdentifier(n)) return p.scope.getBinding(n.name) ? null : n.name;
  if (!libExports.isMemberExpression(n)) return null;
  const k = memberName(n), o = builtinPath(sub(p, "object"));
  return k && o ? o + "." + k : null;
}
function arrayMethod(p) {
  const n = p.node;
  if (!libExports.isMemberExpression(n)) return null;
  return builtinPath(sub(p, "object")) === "Array.prototype" || libExports.isArrayExpression(n.object) && !n.object.elements.length ? memberName(n) : null;
}
const quiet = (f) => {
  try {
    return f();
  } catch (e) {
    if (e instanceof Bail$1 || e instanceof RangeError) return null;
    throw e;
  }
};
function constant(p) {
  let plain = true;
  libExports.traverseFast(p.node, (n) => {
    if (libExports.isIdentifier(n) || libExports.isFunction(n) || libExports.isThisExpression(n)) plain = plain && libExports.isIdentifier(n);
  });
  return plain ? quiet(() => ({ v: new Machine(/* @__PURE__ */ new Map()).eval(p, new Env$1(null, null)) })) : null;
}
function constantArgument(p) {
  const n = p.node;
  if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n)) return { v: n.value };
  if (!libExports.isUnaryExpression(n) && !libExports.isBinaryExpression(n) && !libExports.isParenthesizedExpression(n)) return null;
  const c = constant(p);
  return c && (typeof c.v === "string" || typeof c.v === "number" || typeof c.v === "boolean") ? { v: c.v } : null;
}
const flat = (v) => Array.isArray(v) ? v.length > 0 && v.every((x) => typeof x !== "object") : !isFn$1(v);
const isPlain = (n) => libExports.isFunctionExpression(n) || libExports.isArrowFunctionExpression(n);
function pureDecoderOf(b) {
  const writes = [];
  let expr = null;
  if (b.kind === "hoisted") {
    if (libExports.isFunctionDeclaration(b.path.node) && !b.constantViolations.length && !libExports.isProgram(b.scope.block) && !evalMayWrite(b.scope.block, b.identifier.name)) expr = b.path;
  } else if (b.kind === "param") expr = iifeArgument(b);
  else {
    const w = singleWrite(b);
    if (w) {
      writes.push(w);
      expr = w.value;
    }
  }
  if (!expr) return null;
  expr = strip(expr);
  let root = expr, inner = null;
  if (!libExports.isFunction(expr.node)) {
    if (!libExports.isCallExpression(expr.node)) return null;
    const maker = strip(sub(expr, "callee"));
    if (!isPlain(maker.node) || calledByName(maker)) return null;
    root = maker;
    let ret = sub(maker, "body");
    if (libExports.isBlockStatement(ret.node)) {
      const last = subs(ret, "body").slice(-1)[0];
      ret = last && libExports.isReturnStatement(last.node) && last.node.argument ? sub(last, "argument") : null;
    }
    inner = ret && isPlain(strip(ret).node) ? strip(ret) : null;
    if (!inner) return null;
  }
  const used = /* @__PURE__ */ new Set();
  if (!provenPure(root, inner, used)) return null;
  const outside = /* @__PURE__ */ new Map();
  for (const o of used) {
    if (o === b) return null;
    let from = iifeArgument(o);
    if (!from) {
      const w = singleWrite(o);
      if (!w) return null;
      writes.push(w);
      from = w.value;
    }
    const c = constant(from);
    if (!c || !flat(c.v) || Array.isArray(c.v) && !o.referencePaths.every(readsOnly)) return null;
    outside.set(o, c.v);
  }
  const none = new Env$1(null, null);
  let made = { fn: root, env: none };
  if (inner) {
    const args = subs(expr, "arguments").map((a) => libExports.isExpression(a.node) ? constant(a) : null);
    if (args.some((a) => !a || !flat(a.v))) return null;
    made = quiet(() => new Machine(outside).run({ fn: root, env: none }, args.map((a) => a.v)));
    if (made === null || !isFn$1(made) || made.fn.node !== inner.node) return null;
  }
  const fn = made, seen = /* @__PURE__ */ new Map();
  return {
    name: b.identifier.name,
    writes,
    call(args) {
      const key = JSON.stringify(args);
      let r = seen.get(key);
      if (r === void 0) {
        const m = new Machine(outside), v = quiet(() => m.run(fn, args.slice()));
        r = typeof v === "string" && m.tableUsed ? v : null;
        seen.set(key, r);
      }
      return r;
    }
  };
}
const decoderReady = (d, at2, order) => d.writes.every((w) => order.after(w, at2));
const newPureDecodeState = () => ({ scopes: /* @__PURE__ */ new Set() });
const compact$1 = (n) => generate(n, { compact: true, comments: false }).code;
const rangeOf = (n) => ({ start: n.start ?? null, end: n.end ?? null });
const at = (n, from) => {
  n.start = from.start;
  n.end = from.end;
  n.loc = from.loc;
  return n;
};
function argumentOf(p) {
  const n = p.node;
  if (libExports.isAssignmentExpression(n, { operator: "=" }) && libExports.isIdentifier(n.left)) {
    const c = constantArgument(sub(p, "right"));
    return c ? { v: c.v, effect: n } : null;
  }
  return constantArgument(p);
}
const fixed = (a) => libExports.isLiteral(a) || libExports.isUnaryExpression(a) || libExports.isBinaryExpression(a) || libExports.isAssignmentExpression(a) || libExports.isParenthesizedExpression(a);
const fixedCall = (n) => n.type === "CallExpression" && libExports.isIdentifier(n.callee) && n.arguments.length && n.arguments.every(fixed) ? n.callee.name : null;
const bare$3 = (n) => libExports.isParenthesizedExpression(n) ? bare$3(n.expression) : n;
const READS_TEXT = /* @__PURE__ */ new Set(["fromCharCode", "charAt", "charCodeAt", "codePointAt"]);
function mayDecode(fn) {
  const n = bare$3(fn);
  if (!libExports.isFunction(n) || n.async || n.generator) return false;
  let reads = false;
  const impure = someNode(n, (x) => {
    switch (x.type) {
      case "ThisExpression":
      case "Super":
      case "AwaitExpression":
      case "YieldExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
      case "ClassExpression":
      case "ClassDeclaration":
      case "WithStatement":
      case "TryStatement":
      case "ThrowStatement":
      case "ForInStatement":
      case "Import":
      case "MetaProperty":
      case "DebuggerStatement":
      case "ObjectMethod":
        return true;
      case "UnaryExpression":
        return x.operator === "delete";
      case "MemberExpression":
        if (x.computed || READS_TEXT.has(x.property.name)) reads = true;
        return false;
      default:
        return false;
    }
  });
  return !impure && reads;
}
const mayBeDecoder = (value) => {
  const v = bare$3(value);
  return mayDecode(libExports.isCallExpression(v) ? v.callee : v);
};
function candidateNames(ast) {
  const called = /* @__PURE__ */ new Set(), out = /* @__PURE__ */ new Set();
  walk$1(ast.program, (n) => {
    const name = fixedCall(n);
    if (name) called.add(name);
  });
  if (!called.size) return out;
  const add = (id2, value) => {
    if (libExports.isIdentifier(id2) && called.has(id2.name) && !out.has(id2.name) && value()) out.add(id2.name);
  };
  walk$1(ast.program, (n) => {
    if (n.type === "FunctionDeclaration") add(n.id, () => mayDecode(n));
    else if (n.type === "VariableDeclarator") add(n.id, () => mayBeDecoder(n.init));
    else if (n.type === "AssignmentExpression") add(n.left, () => mayBeDecoder(n.right));
    else if (n.type === "CallExpression") {
      const c = bare$3(n.callee), f = libExports.isFunction(c) ? c : libExports.isMemberExpression(c) ? bare$3(c.object) : null;
      if (libExports.isFunction(f)) f.params.forEach((p, i) => add(p, () => mayBeDecoder(n.arguments[f === c ? i : i + 1])));
    }
  });
  return out;
}
const hasCandidate$1 = (ast) => someNode(ast.program, (n) => fixedCall(n) !== null);
const isCallee = (p) => (libExports.isCallExpression(p.parent) || libExports.isOptionalCallExpression(p.parent) || libExports.isNewExpression(p.parent)) && p.parent.callee === p.node || libExports.isTaggedTemplateExpression(p.parent) && p.parent.tag === p.node;
function decodeCalls(ast, scopes, out) {
  freshScopes(ast);
  const names = candidateNames(ast);
  if (!names.size) return;
  const calls2 = /* @__PURE__ */ new Map();
  traverseWhere(ast, (n) => n.type === "CallExpression" && libExports.isIdentifier(n.callee) && names.has(n.callee.name), {
    CallExpression(p) {
      const c = p.node.callee;
      if (!libExports.isIdentifier(c) || !p.node.arguments.length || isCallee(p)) return;
      const b = p.scope.getBinding(c.name);
      if (!b || libExports.isProgram(b.scope.block)) return;
      const list = calls2.get(b);
      if (list) list.push(p);
      else calls2.set(b, [p]);
    }
  });
  const order = new RunOrder(), todo = [];
  for (const [b, list] of calls2) {
    const ready = list.map((p) => ({ p, args: subs(p, "arguments").map(argumentOf) })).filter((x) => x.args.every((a) => a !== null));
    const d = ready.length ? pureDecoderOf(b) : null;
    if (!d) continue;
    for (const { p, args } of ready) {
      const value = d.call(args.map((a) => a.v));
      if (value === null || !decoderReady(d, p, order)) continue;
      todo.push({ p, value, effects: args.flatMap((a) => a.effect ? [a.effect] : []) });
      const fn = b.scope.getFunctionParent();
      if (fn) scopes.add(fn.block);
    }
  }
  for (const { p, value, effects } of todo) {
    const n = p.node, lit = at(libExports.stringLiteral(value), n), next = effects.length ? at(libExports.sequenceExpression([...effects, lit]), n) : lit;
    out.push({ rule: "pure-decoder", range: rangeOf(n), original: compact$1(n), replaced: compact$1(next) });
    p.replaceWith(next);
    p.skip();
  }
}
function literalOf(n) {
  if (libExports.isParenthesizedExpression(n)) return literalOf(n.expression);
  if (libExports.isSequenceExpression(n)) return literalOf(n.expressions[n.expressions.length - 1]);
  if (libExports.isUnaryExpression(n, { operator: "-" }) && libExports.isNumericLiteral(n.argument)) return n;
  return libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n) ? n : null;
}
function inlineAliases(ast, scopes, out) {
  traverse$3.cache?.clear?.();
  const fns = [];
  traverse$3(ast, { Function(p) {
    if (scopes.has(p.node)) fns.push(p);
  } });
  const order = new RunOrder(), todo = [];
  for (const fn of fns) {
    for (const [name, b] of Object.entries(fn.scope.bindings)) {
      if (!b.referenced) continue;
      const w = singleWrite(b), value = w ? literalOf(w.value.node) : null;
      if (!w || !value) continue;
      for (const r of b.referencePaths) {
        if (!libExports.isIdentifier(r.node, { name }) || isCallee(r) || libExports.isUnaryExpression(r.parent, { operator: "delete" }) || libExports.isUnaryExpression(r.parent, { operator: "typeof" })) continue;
        if (order.after(w, r)) todo.push({ r, value, name });
      }
    }
  }
  for (const { r, value, name } of todo) {
    const n = r.node, parent = r.parent, lit = at(libExports.cloneNode(value, true, true), n);
    if (libExports.isObjectProperty(parent) && parent.shorthand && parent.value === n) parent.shorthand = false;
    out.push({ rule: "decoded-local", range: rangeOf(n), original: name, replaced: compact$1(lit) });
    r.replaceWith(lit);
    r.skip();
  }
}
function inlinePureDecoders(ast, state) {
  const out = [], { scopes } = state;
  if (!scopes) return out;
  if (hasCandidate$1(ast)) decodeCalls(ast, scopes, out);
  if (!scopes.size) {
    state.scopes = null;
    return out;
  }
  inlineAliases(ast, scopes, out);
  return out;
}
const unwrap = (n) => {
  let x = n;
  while (x && (libExports.isParenthesizedExpression(x) || libExports.isTSAsExpression?.(x) || libExports.isTSTypeAssertion?.(x))) x = x.expression;
  return x;
};
const numericValue = (n) => {
  const x = unwrap(n);
  if (!x) return null;
  if (libExports.isNumericLiteral(x)) return x.value;
  if (libExports.isUnaryExpression(x, { operator: "-" }) && libExports.isNumericLiteral(x.argument)) return -x.argument.value;
  if (libExports.isUnaryExpression(x, { operator: "+" }) && libExports.isNumericLiteral(x.argument)) return x.argument.value;
  return null;
};
const compact = (n) => generate(n, { compact: true, comments: false }).code;
function hasSelfReplacingReturn(n) {
  if (!libExports.isFunctionDeclaration(n) || !n.id || !libExports.isBlockStatement(n.body)) return false;
  return n.body.body.some((st) => {
    if (!libExports.isReturnStatement(st)) return false;
    const r = unwrap(st.argument);
    return !!r && libExports.isCallExpression(r) && libExports.isAssignmentExpression(unwrap(r.callee), { operator: "=" });
  });
}
function arrayOfHelper(fnPath) {
  const node = fnPath.node;
  if (!libExports.isFunctionDeclaration(node) || !node.id || !libExports.isBlockStatement(node.body)) return null;
  const ownName = node.id.name;
  let arrName = null, arr = null, ret = null;
  for (const st of node.body.body) {
    if (libExports.isVariableDeclaration(st)) {
      for (const d of st.declarations) {
        if (!libExports.isVariableDeclarator(d)) return null;
        if (libExports.isArrayExpression(d.init)) {
          if (arrName || !libExports.isIdentifier(d.id)) return null;
          if (d.init.elements.some((e) => !e || !libExports.isStringLiteral(e))) return null;
          arrName = d.id.name;
          arr = d.init.elements.map((e) => e.value);
        } else if (!libExports.isLiteral(d.init) && !libExports.isIdentifier(d.init)) return null;
      }
    } else if (libExports.isReturnStatement(st)) {
      if (ret) return null;
      ret = st.argument;
    } else return null;
  }
  if (!arrName || !arr || !ret) return null;
  let r = unwrap(ret);
  if (libExports.isCallExpression(r)) {
    if (r.arguments.length) return null;
    const callee = unwrap(r.callee);
    if (!libExports.isAssignmentExpression(callee, { operator: "=" }) || !libExports.isIdentifier(callee.left, { name: ownName }) || !libExports.isFunctionExpression(callee.right)) return null;
    const inner = callee.right;
    if (inner.params.length !== 0 || !libExports.isBlockStatement(inner.body) || inner.body.body.length !== 1) return null;
    const rr = inner.body.body[0];
    if (!libExports.isReturnStatement(rr)) return null;
    r = unwrap(rr.argument);
  }
  return libExports.isIdentifier(r, { name: arrName }) ? arr : null;
}
function decoderOf(fnPath) {
  const node = fnPath.node;
  if (!node.id || !libExports.isBlockStatement(node.body)) return null;
  const name = node.id.name;
  let tableName = null, helperName = null, helperCall = null, ret = null;
  for (const st of node.body.body) {
    if (libExports.isVariableDeclaration(st)) {
      for (const d of st.declarations) {
        if (!libExports.isVariableDeclarator(d) || !libExports.isIdentifier(d.id)) return null;
        if (libExports.isCallExpression(d.init) && libExports.isIdentifier(d.init.callee) && d.init.arguments.length === 0) {
          if (tableName) return null;
          tableName = d.id.name;
          helperName = d.init.callee.name;
          helperCall = d.init;
        } else if (!libExports.isLiteral(d.init) && !libExports.isIdentifier(d.init)) return null;
      }
    } else if (libExports.isReturnStatement(st)) {
      if (ret) return null;
      ret = st.argument;
    } else return null;
  }
  if (!tableName || !helperName || !helperCall || !ret) return null;
  const call = unwrap(ret);
  if (!libExports.isCallExpression(call)) return null;
  const callee = unwrap(call.callee);
  if (!libExports.isAssignmentExpression(callee, { operator: "=" }) || !libExports.isIdentifier(callee.left, { name }) || !libExports.isFunctionExpression(callee.right)) return null;
  const inner = callee.right;
  if (!libExports.isBlockStatement(inner.body) || inner.body.body.length !== 1) return null;
  const ir = inner.body.body[0];
  if (!libExports.isReturnStatement(ir)) return null;
  const member2 = unwrap(ir.argument);
  if (!libExports.isMemberExpression(member2) || !member2.computed || !libExports.isIdentifier(member2.object, { name: tableName })) return null;
  if (inner.params.some((x) => !libExports.isIdentifier(x))) return null;
  const isInnerParam = (n) => libExports.isIdentifier(n) && inner.params.some((x) => libExports.isIdentifier(x, { name: n.name }));
  const prop = unwrap(member2.property);
  let idxName = null, offset = 0;
  if (libExports.isAssignmentExpression(prop) && (prop.operator === "-=" || prop.operator === "+=") && isInnerParam(prop.left)) {
    const v = numericValue(prop.right);
    if (v === null) return null;
    idxName = prop.left.name;
    offset = prop.operator === "-=" ? v : -v;
  } else if (libExports.isBinaryExpression(prop) && (prop.operator === "-" || prop.operator === "+") && isInnerParam(prop.left)) {
    const v = numericValue(prop.right);
    if (v === null) return null;
    idxName = prop.left.name;
    offset = prop.operator === "-" ? v : -v;
  } else if (isInnerParam(prop)) {
    idxName = prop.name;
  } else return null;
  const innerIdx = inner.params.findIndex((x) => libExports.isIdentifier(x, { name: idxName }));
  const arg = call.arguments[innerIdx];
  if (!arg || !libExports.isIdentifier(arg)) return null;
  const outerParam = node.params.findIndex((x) => libExports.isIdentifier(x) && x.name === arg.name);
  if (outerParam < 0) return null;
  const hb = fnPath.scope.getBinding(helperName);
  if (!hb || !libExports.isFunctionDeclaration(hb.path.node)) return null;
  const table = arrayOfHelper(hb.path);
  if (!table) return null;
  return { table, offset, outerParam, helper: hb, helperCall, rotation: 0, rotationCall: null };
}
function decoderOfBinding(b, decoders, seen) {
  const direct = decoders.get(b);
  if (direct) return { decoder: direct, writes: [] };
  if (seen.has(b) || b.constantViolations.length) return null;
  seen.add(b);
  const w = singleWrite(b);
  if (!w || !libExports.isIdentifier(w.value.node)) return null;
  const next = w.value.scope.getBinding(w.value.node.name);
  const rest = next ? decoderOfBinding(next, decoders, seen) : null;
  return rest ? { decoder: rest.decoder, writes: [w, ...rest.writes] } : null;
}
function inlineLocalTableDecoders(ast) {
  if (!someNode(ast.program, hasSelfReplacingReturn)) return [];
  freshScopes(ast);
  const decoders = /* @__PURE__ */ new Map();
  traverse$3(ast, {
    FunctionDeclaration(p) {
      const name = p.node.id?.name;
      if (!name) return;
      const binding = p.scope.getBinding(name);
      if (!binding || binding.path.node !== p.node) return;
      const d = decoderOf(p);
      if (d) decoders.set(binding, d);
    }
  });
  if (!decoders.size) return [];
  const helperCalls = /* @__PURE__ */ new Set();
  for (const d of decoders.values()) helperCalls.add(d.helperCall);
  for (const [binding, d] of [...decoders]) {
    const holder = d.helper.path.isFunctionDeclaration() ? d.helper.path.node : null;
    let ok = !!holder && d.helper.constantViolations.every((v) => v.node.start != null && v.node.end != null && holder.start != null && holder.end != null && v.node.start >= holder.start && v.node.end <= holder.end);
    let rotation2 = null;
    if (ok) for (const ref of d.helper.referencePaths) {
      const par = ref.parentPath;
      if (par && helperCalls.has(par.node)) continue;
      if (par?.isCallExpression() && par.node.arguments.length === 1 && par.node.arguments[0] === ref.node && par.node.callee !== ref.node) {
        const off = tableRotationOffset(par, binding, d.table, d.offset);
        if (off === null || rotation2) {
          ok = false;
          break;
        }
        rotation2 = { offset: off, call: par.node };
        continue;
      }
      ok = false;
      break;
    }
    if (!ok) {
      decoders.delete(binding);
      continue;
    }
    if (rotation2) {
      d.rotation = rotation2.offset;
      d.rotationCall = rotation2.call;
    }
  }
  if (!decoders.size) return [];
  const order = new RunOrder();
  const todo = [];
  traverse$3(ast, {
    CallExpression(p) {
      const c = p.node.callee;
      if (!libExports.isIdentifier(c) || p.node.arguments.length !== 1) return;
      const arg = numericValue(p.node.arguments[0]);
      if (arg === null) return;
      const b = p.scope.getBinding(c.name);
      if (!b) return;
      const resolved = decoderOfBinding(b, decoders, /* @__PURE__ */ new Set());
      if (!resolved || !resolved.writes.every((w) => order.after(w, p))) return;
      const d = resolved.decoder;
      if (d.rotationCall && p.findParent((q) => q.node === d.rotationCall)) return;
      const index = arg - d.offset;
      if (!Number.isInteger(index) || index < 0 || index >= d.table.length) return;
      const value = d.table[(index + d.rotation) % d.table.length];
      if (typeof value !== "string") return;
      const lit = libExports.stringLiteral(value);
      lit.start = p.node.start ?? null;
      lit.end = p.node.end ?? null;
      lit.loc = p.node.loc ?? null;
      const original = compact(p.node);
      todo.push({ p, lit, range: { start: p.node.start ?? null, end: p.node.end ?? null }, original, replaced: compact(lit) });
    }
  });
  const out = [];
  for (const { p, lit, range: range2, original, replaced } of todo) {
    if (!p.node) continue;
    p.replaceWith(lit);
    out.push({ rule: "pure-decoder", range: range2, original, replaced });
  }
  return out;
}
const keyOf$1 = (p) => {
  if (p.computed) return null;
  const k = p.key;
  return libExports.isIdentifier(k) ? k.name : libExports.isStringLiteral(k) ? k.value : libExports.isNumericLiteral(k) ? String(k.value) : null;
};
function ignoresThis(fn) {
  let ok = true;
  libExports.traverseFast(fn, (n) => {
    if (libExports.isThisExpression(n) || libExports.isWithStatement(n) || libExports.isSuper(n) || (libExports.isCallExpression(n) || libExports.isOptionalCallExpression(n)) && libExports.isIdentifier(n.callee, { name: "eval" })) ok = false;
  });
  return ok;
}
class Definitions {
  exportsOf = /* @__PURE__ */ new Map();
  objects = /* @__PURE__ */ new Map();
  tables = /* @__PURE__ */ new Map();
  /** 表达式的值一定是哪个函数；不知道：null */
  resolve(expr, depth = 0) {
    if (depth > 8) return null;
    const p = strip(expr), n = p.node;
    if (libExports.isFunctionExpression(n) || libExports.isArrowFunctionExpression(n)) return p;
    if (libExports.isIdentifier(n)) {
      const b = p.scope.getBinding(n.name);
      if (!b) return null;
      if (b.kind === "hoisted") {
        if (depth && libExports.isProgram(b.scope.block)) return null;
        return libExports.isFunctionDeclaration(b.path.node) && !b.constantViolations.length && !evalMayWrite(b.scope.block, n.name) ? b.path : null;
      }
      const from = b.kind === "param" ? iifeArgument(b) : singleWrite(b)?.value;
      return from ? this.resolve(from, depth + 1) : null;
    }
    if (libExports.isMemberExpression(n)) {
      const k = memberName(n), v = k === null ? void 0 : this.members(sub(p, "object"), depth + 1)?.get(k);
      return !v ? null : libExports.isObjectMethod(v.node) ? v : this.resolve(v, depth + 1);
    }
    return null;
  }
  /** 一个对象有哪些属性（名字 → 值）；不知道：null */
  members(obj, depth) {
    const p = strip(obj), n = p.node;
    if (depth > 8) return null;
    if (libExports.isCallExpression(n)) return this.required(p, n);
    const b = libExports.isIdentifier(n) ? p.scope.getBinding(n.name) : void 0, w = singleWrite(b);
    if (!b || !w) return null;
    const v = strip(w.value);
    if (libExports.isCallExpression(v.node)) return this.required(v, v.node);
    return libExports.isObjectExpression(v.node) ? this.literal(b, v) : null;
  }
  /** e(21725)：那个模块导出的 */
  required(call, n) {
    const callee = strip(sub(call, "callee")), id2 = n.arguments[0];
    if (!libExports.isIdentifier(callee.node) || n.arguments.length !== 1 || !(libExports.isNumericLiteral(id2) || libExports.isStringLiteral(id2))) return null;
    const name = callee.node.name, b = callee.scope.getBinding(name), from = b?.scope.path;
    if (!b || !from || b.kind !== "param" || b.constantViolations.length || !libExports.isFunction(from.node) || !libExports.isIdentifier(from.node.params[2], { name }) || evalMayWrite(from.node, name)) return null;
    const target = this.moduleTable(from)?.get(String(id2.value));
    return target ? this.exported(target) : null;
  }
  /** 模块函数 (module, exports, require) 用 require.d 导出的名字 → 取值函数返回的表达式 */
  exported(fn) {
    const had = this.exportsOf.get(fn.node);
    if (had !== void 0) return had;
    this.exportsOf.set(fn.node, null);
    const ps = fn.node.params;
    if (ps.length !== 3 || ps.some((p) => !libExports.isIdentifier(p))) return null;
    const [mod, exp, req] = ps.map((p) => fn.scope.getOwnBinding(p.name));
    if (!mod || !exp || !req || mod === exp || [mod, exp, req].some((b) => b.constantViolations.length) || mod.referenced || evalMayWrite(fn.node, exp.identifier.name) || usesArguments(fn)) return null;
    const out = /* @__PURE__ */ new Map();
    const add = (k, getter) => {
      const g = getter.node;
      if (k === null || out.has(k) || !(libExports.isFunctionExpression(g) || libExports.isArrowFunctionExpression(g) || libExports.isObjectMethod(g, { kind: "method" })) || g.params.length) return false;
      let value = sub(getter, "body");
      if (libExports.isBlockStatement(value.node)) {
        const [first, ...more] = subs(value, "body");
        value = first && !more.length && libExports.isReturnStatement(first.node) && first.node.argument ? sub(first, "argument") : null;
      }
      if (!value) return false;
      out.set(k, value);
      return true;
    };
    for (const r of exp.referencePaths) {
      const call = r.parentPath;
      if (!call || !libExports.isCallExpression(call.node) || call.node.arguments[0] !== r.node) return null;
      const c = strip(sub(call, "callee"));
      if (!libExports.isMemberExpression(c.node) || !libExports.isIdentifier(c.node.object) || c.scope.getBinding(c.node.object.name) !== req) return null;
      const how = memberName(c.node), args = subs(call, "arguments"), what = args[1]?.node;
      if (how === "r" && args.length === 1) continue;
      if (how !== "d") return null;
      if (args.length === 3 && libExports.isStringLiteral(what)) {
        if (!add(what.value, strip(args[2]))) return null;
        continue;
      }
      if (args.length !== 2 || !libExports.isObjectExpression(what)) return null;
      for (const p of subs(args[1], "properties")) {
        if (libExports.isSpreadElement(p.node) || !add(keyOf$1(p.node), libExports.isObjectMethod(p.node) ? p : strip(sub(p, "value")))) return null;
      }
    }
    this.exportsOf.set(fn.node, out);
    return out;
  }
  /** var obj = { … }：只按名字读、没有传出去、没有改过；用 obj.x(…) 调用的都不碰 this（碰 this 的能改 obj） */
  literal(b, v) {
    const had = this.objects.get(b);
    if (had !== void 0) return had;
    this.objects.set(b, null);
    const out = /* @__PURE__ */ new Map();
    for (const p of subs(v, "properties")) {
      const n = p.node, k = libExports.isObjectProperty(n) || libExports.isObjectMethod(n, { kind: "method" }) ? keyOf$1(n) : null;
      if (k === null || k === "__proto__" || out.has(k)) return null;
      out.set(k, libExports.isObjectProperty(n) ? strip(sub(p, "value")) : p);
    }
    for (const r of b.referencePaths) {
      const m = r.parentPath;
      if (!m || !libExports.isMemberExpression(m.node) || m.node.object !== r.node || writesMember(m)) return null;
      const k = memberName(m.node), p = m.parent;
      if (k === null) return null;
      if ((libExports.isCallExpression(p) || libExports.isOptionalCallExpression(p)) && p.callee === m.node) {
        const f = out.get(k)?.node;
        if (!f || !libExports.isFunction(f) || !ignoresThis(f)) return null;
      }
    }
    this.objects.set(b, out);
    return out;
  }
  /**
   * 模块函数所在的模块表：编号 → 模块函数。认得的三种：(… = … || []).push([[块编号], { 编号: 函数 }])、
   * webpack 4 的 (function (modules) {…})({ 编号: 函数 }) / ([函数, 函数])、var modules = { 编号: 函数 }
   */
  moduleTable(fn) {
    const cached = this.tables.get(fn.node);
    if (cached !== void 0) return cached;
    const holder = libExports.isObjectMethod(fn.node) ? fn : libExports.isObjectProperty(fn.parent) && fn.parent.value === fn.node ? fn.parentPath : null;
    const box = holder ? holder.parentPath : fn.parentPath;
    let out = null;
    if (box && (holder ? libExports.isObjectExpression(box.node) : libExports.isArrayExpression(box.node)) && isModuleTable(box)) {
      out = /* @__PURE__ */ new Map();
      const list = !holder;
      for (const [i, p] of subs(box, list ? "elements" : "properties").entries()) {
        const n = p.node;
        if (list && !n) continue;
        const k = list ? String(i) : libExports.isObjectProperty(n) || libExports.isObjectMethod(n, { kind: "method" }) ? keyOf$1(n) : null;
        const f = libExports.isObjectProperty(n) ? strip(sub(p, "value")) : p;
        if (k === null || !libExports.isFunction(f.node) || out.has(k)) {
          out = null;
          break;
        }
        out.set(k, f);
      }
    }
    for (const f of out?.values() ?? [fn]) this.tables.set(f.node, out);
    return out;
  }
}
function isModuleTable(box) {
  const p = box.parent;
  if (libExports.isArrayExpression(p) && box.key === 1 && libExports.isArrayExpression(p.elements[0]) && p.elements[0].elements.every((x) => libExports.isNumericLiteral(x) || libExports.isStringLiteral(x))) {
    const call = box.parentPath.parent;
    return libExports.isCallExpression(call) && call.arguments[0] === p && libExports.isMemberExpression(call.callee) && memberName(call.callee) === "push";
  }
  if (libExports.isCallExpression(p)) return p.arguments[0] === box.node && libExports.isFunctionExpression(strip(sub(box.parentPath, "callee")).node);
  return libExports.isVariableDeclarator(p) && p.init === box.node;
}
const isZeroPair = (n) => libExports.isSequenceExpression(n) && n.expressions.length === 2 && libExports.isNumericLiteral(n.expressions[0], { value: 0 });
function needsValue(parent, key) {
  if (libExports.isCallExpression(parent) || libExports.isOptionalCallExpression(parent)) return key === "callee";
  if (libExports.isTaggedTemplateExpression(parent)) return key === "tag";
  return libExports.isUnaryExpression(parent) && (parent.operator === "delete" || parent.operator === "typeof");
}
function hasCandidate(ast) {
  return someNode(ast.program, (n) => {
    for (const key of libExports.VISITOR_KEYS[n.type]) {
      const child = n[key];
      if (Array.isArray(child) ? child.some(isZeroPair) : isZeroPair(child) && !needsValue(n, key)) return true;
    }
    return false;
  });
}
function insideWith(path) {
  return !!path.findParent((p) => !!p.parentPath?.isWithStatement() && p.key === "body");
}
const bare$2 = (n) => libExports.isParenthesizedExpression(n) ? bare$2(n.expression) : n;
function shortText(n) {
  if (typeof n.start === "number" && typeof n.end === "number" && n.end - n.start > 5e3) return "（很长的一段代码，原样保留）";
  const text = generate(n, { compact: true, comments: false }).code;
  return text.length > 400 ? text.slice(0, 400) + "…" : text;
}
function unwrapped(n) {
  const x = n.expressions[1], value = shortText(x);
  if (typeof x.start !== "number" && typeof n.start === "number") {
    x.start = n.start;
    x.end = n.end;
    x.loc = n.loc;
  }
  libExports.inheritLeadingComments(x, n.expressions[0]);
  libExports.inheritTrailingComments(x, n.expressions[0]);
  return { range: { start: n.start ?? null, end: n.end ?? null }, original: "0," + value, replaced: value, node: x };
}
function unwrapValueSequences(ast) {
  const out = [];
  if (!hasCandidate(ast)) return out;
  traverse$3(ast, {
    SequenceExpression: {
      // 从里往外：(0, (0, x)) 两层都去掉
      exit(path) {
        const n = path.node;
        if (!isZeroPair(n)) return;
        let top = path;
        while (top.parentPath?.isParenthesizedExpression()) top = top.parentPath;
        if (!top.parent || needsValue(top.parent, top.key)) return;
        const x = n.expressions[1];
        if (libExports.isIdentifier(bare$2(x), { name: "eval" }) || insideWith(path)) return;
        if (libExports.isExpressionStatement(top.parent) && libExports.isStringLiteral(bare$2(x))) return;
        out.push(unwrapped(n));
        path.replaceWith(x);
      }
    }
  });
  return out;
}
function unwrapSafeCallees(ast) {
  const out = [];
  const target = (n) => {
    const c = n && bare$2(n);
    return isZeroPair(c) && (libExports.isMemberExpression(bare$2(c.expressions[1])) || libExports.isIdentifier(bare$2(c.expressions[1]))) ? bare$2(c.expressions[1]) : null;
  };
  if (!someNode(ast.program, (n) => n.type === "CallExpression" && !!target(n.callee))) return out;
  freshScopes(ast);
  const todo = [], defs = new Definitions(), known = /* @__PURE__ */ new Map();
  traverse$3(ast, {
    CallExpression(p) {
      const x = target(p.node.callee);
      if (!x || libExports.isIdentifier(x, { name: "eval" }) || insideWith(p)) return;
      const callee = strip(p.get("callee")), fn = defs.resolve(subs(callee, "expressions")[1]);
      if (!fn) return;
      let safe = known.get(fn.node);
      if (safe === void 0) {
        safe = ignoresThis(fn.node);
        known.set(fn.node, safe);
      }
      if (safe) todo.push(callee);
    }
  });
  for (const p of todo) {
    const n = p.node;
    out.push(unwrapped(n));
    p.replaceWith(n.expressions[1]);
  }
  return out;
}
const PURE_GLOBALS = /* @__PURE__ */ new Set([
  "parseInt",
  "parseFloat",
  "String",
  "Number",
  "Boolean",
  "Math",
  "Array",
  "RegExp",
  "isNaN",
  "isFinite",
  "decodeURIComponent",
  "encodeURIComponent",
  "decodeURI",
  "encodeURI",
  "escape",
  "unescape",
  "atob",
  "btoa",
  "undefined",
  "NaN",
  "Infinity",
  "arguments"
]);
const within = (n, outer) => !!n && typeof n.start === "number" && typeof n.end === "number" && typeof outer.start === "number" && typeof outer.end === "number" && n.start >= outer.start && n.end <= outer.end;
const insideAny = (n, outers) => outers.some((o) => within(n, o));
const stringArray = (n) => libExports.isArrayExpression(n) && n.elements.length >= 2 && n.elements.every((e) => libExports.isStringLiteral(e));
function functionNode(b) {
  if (b.path.isFunctionDeclaration()) return b.path.node;
  if (b.kind === "var" && b.path.isVariableDeclarator() && (libExports.isFunctionExpression(b.path.node.init) || libExports.isArrowFunctionExpression(b.path.node.init))) return b.path.node.init;
  return null;
}
function arrayHolder(b) {
  if (b.path.isFunctionDeclaration()) {
    let found = false;
    libExports.traverseFast(b.path.node.body, (x) => {
      if (!found && stringArray(x)) found = true;
    });
    return found ? b.path.node : null;
  }
  if (b.kind === "var" && b.path.isVariableDeclarator() && stringArray(b.path.node.init)) return b.path.node;
  return null;
}
function rotationCallOf(call, aName) {
  const callee = call.node.callee;
  if (!libExports.isFunctionExpression(callee)) return false;
  const args = call.node.arguments;
  if (args.length < 1 || !libExports.isIdentifier(args[0], { name: aName })) return false;
  if (!args.slice(1).every((a) => libExports.isNumericLiteral(a) || libExports.isStringLiteral(a) || libExports.isUnaryExpression(a, { operator: "-" }) && libExports.isNumericLiteral(a.argument))) return false;
  let push = false, shift = false;
  libExports.traverseFast(callee.body, (x) => {
    if (!libExports.isCallExpression(x) || !libExports.isMemberExpression(x.callee)) return;
    const p = x.callee.property;
    const name = libExports.isIdentifier(p) && !x.callee.computed ? p.name : libExports.isStringLiteral(p) ? p.value : "";
    if (name === "push") push = true;
    if (name === "shift") shift = true;
  });
  return push && shift;
}
function selfContained(root, allowed) {
  const node = root.node;
  let ok = true;
  const own = (b) => !!b && within(b.path.node, node);
  const rootOf2 = (n) => {
    let cur = n;
    while (libExports.isMemberExpression(cur) || libExports.isOptionalMemberExpression(cur)) cur = cur.object;
    return libExports.isIdentifier(cur) ? cur : null;
  };
  const writableOk = (p, target) => {
    const id2 = rootOf2(target);
    if (!id2) return false;
    const b = p.scope.getBinding(id2.name);
    return own(b) || !!b && allowed.has(b);
  };
  root.traverse({
    ThisExpression(p) {
      ok = false;
      p.stop();
    },
    Identifier(p) {
      if (!p.isReferencedIdentifier()) return;
      const b = p.scope.getBinding(p.node.name);
      if (b ? own(b) || allowed.has(b) : PURE_GLOBALS.has(p.node.name)) return;
      ok = false;
      p.stop();
    },
    AssignmentExpression(p) {
      if (!writableOk(p, p.node.left)) {
        ok = false;
        p.stop();
      }
    },
    UpdateExpression(p) {
      if (!writableOk(p, p.node.argument)) {
        ok = false;
        p.stop();
      }
    },
    UnaryExpression(p) {
      if (p.node.operator === "delete" && !writableOk(p, p.node.argument)) {
        ok = false;
        p.stop();
      }
    }
  });
  return ok;
}
function dynamicCodeOutside(ast, skip) {
  let risk = false;
  traverse$3(ast, {
    WithStatement(p) {
      if (!insideAny(p.node, skip)) risk = true;
    },
    "Identifier|MemberExpression"(p) {
      if (risk || insideAny(p.node, skip)) return;
      let name = "";
      if (p.isIdentifier()) {
        if (!p.isReferencedIdentifier() || p.scope.getBinding(p.node.name)) return;
        name = p.node.name;
      } else if (p.isMemberExpression()) {
        const pr = p.node.property;
        name = libExports.isIdentifier(pr) && !p.node.computed ? pr.name : libExports.isStringLiteral(pr) ? pr.value : "";
      }
      if (name !== "eval" && name !== "Function") return;
      let callee = p;
      if (p.parentPath?.isSequenceExpression() && p.parentPath.node.expressions[p.parentPath.node.expressions.length - 1] === p.node) callee = p.parentPath;
      const call = callee.parentPath;
      if (call && (call.isCallExpression() || call.isNewExpression()) && call.node.callee === callee.node) {
        if (call.node.arguments.every((a) => libExports.isStringLiteral(a))) return;
      }
      risk = true;
    }
  });
  return risk;
}
function namedInStrings(ast, names, skip) {
  let hit = false;
  libExports.traverseFast(ast, (x) => {
    if (hit || insideAny(x, skip)) return;
    const s = libExports.isStringLiteral(x) ? x.value : libExports.isTemplateElement(x) ? x.value.cooked ?? x.value.raw : null;
    if (s && names.some((n) => s.includes(n))) hit = true;
  });
  return hit;
}
function unusedDecoderAliases(decoder, inside2) {
  const queue = [decoder];
  for (const source of queue) {
    for (const ref of source.referencePaths) {
      if (source === decoder && insideAny(ref.node, inside2)) continue;
      const d = ref.parentPath;
      if (!d?.isVariableDeclarator() || d.node.init !== ref.node || !libExports.isIdentifier(d.node.id)) return null;
      const decl = d.parentPath;
      if (!decl.isVariableDeclaration({ kind: "const" }) || decl.listKey !== "body") return null;
      const alias = d.scope.getBinding(d.node.id.name);
      if (!alias || alias.path !== d || !alias.constant) return null;
      if (source !== decoder) {
        const stmt = source.path.parentPath;
        if (source.path.key !== 0 || stmt.key !== 0 || (source.path.node.end ?? Infinity) > (ref.node.start ?? -1)) return null;
      }
      queue.push(alias);
    }
  }
  return queue.slice(1);
}
function removeDeadDecoders(ast) {
  freshScopes(ast);
  const out = [];
  const arrays = [];
  traverseWhere(ast, stringArray, {
    Scope(p) {
      for (const b of Object.values(p.scope.bindings)) {
        if (b.scope === p.scope && arrayHolder(b) && !arrays.includes(b)) arrays.push(b);
      }
    }
  });
  for (const A of arrays) {
    const holder = arrayHolder(A);
    if (!holder || !A.path.node) continue;
    const rotations = [];
    for (const r of A.referencePaths) {
      const call = r.parentPath;
      if (call?.isCallExpression() && call.node.arguments[0] === r.node && rotationCallOf(call, A.identifier.name)) {
        const host = call.parentPath;
        const stmt = host?.isExpressionStatement() ? host : host?.isSequenceExpression() && host.parentPath?.isExpressionStatement() ? host.parentPath : null;
        if (stmt) rotations.push(call);
      }
    }
    const Ds = [];
    const aliases = [];
    const nodes = () => [holder, ...rotations.map((r) => r.node), ...Ds.map((d) => functionNode(d)).filter(Boolean), ...Ds.map((d) => d.path.node)];
    let grew = true;
    while (grew) {
      grew = false;
      for (const X of Object.values(A.scope.bindings)) {
        if (X === A || Ds.includes(X)) continue;
        const fn = functionNode(X);
        if (!fn) continue;
        const declNode = X.path.node;
        const usesMachinery = [A, ...Ds].some((m) => m.referencePaths.some((r) => within(r.node, declNode)));
        if (!usesMachinery) continue;
        const inside2 = [...nodes(), declNode];
        if (!X.constantViolations.every((v) => insideAny(v.node, inside2))) continue;
        const unused = unusedDecoderAliases(X, inside2);
        if (!unused) continue;
        aliases.push(...unused);
        Ds.push(X);
        grew = true;
      }
    }
    if (Ds.length === 0) continue;
    const all = nodes();
    if (!A.referencePaths.every((r) => insideAny(r.node, all)) || !A.constantViolations.every((v) => insideAny(v.node, all))) continue;
    const allowed = /* @__PURE__ */ new Set([A, ...Ds]);
    const holderPath = A.path;
    if (!selfContained(holderPath, allowed)) continue;
    if (!Ds.every((d) => selfContained(d.path, allowed))) continue;
    if (!rotations.every((r) => selfContained(r, allowed))) continue;
    const names = [A, ...Ds, ...aliases].map((b) => b.identifier.name);
    if (namedInStrings(ast, names, all)) continue;
    if (dynamicCodeOutside(ast, all)) continue;
    const global2 = A.scope.path.isProgram();
    const rec2 = { removed: [], names, global: global2 };
    const note = (n, what) => {
      rec2.removed.push({ start: n.start ?? null, end: n.end ?? null, text: what, what });
    };
    for (const alias of aliases.reverse()) {
      note(alias.path.node, "（删除：解码别名 " + alias.identifier.name + " 已没有调用）");
      alias.path.remove();
    }
    for (const r of rotations) {
      note(r.node, "（删除：旋转字符串数组 " + A.identifier.name + " 的代码，只改动这个数组）");
      const host = r.parentPath;
      if (host.isSequenceExpression() && host.node.expressions.length > 1) r.remove();
      else (host.isExpressionStatement() ? host : r).remove();
    }
    for (const d of Ds) {
      note(d.path.node, "（删除：解码函数 " + d.identifier.name + "，解码调用都已换成值，别处没有引用）");
      d.path.remove();
    }
    note(holder, "（删除：字符串数组 " + A.identifier.name + "，只有解码函数和旋转代码用它）");
    holderPath.remove();
    out.push(rec2);
  }
  return out;
}
const WINDOW_PROPS = /* @__PURE__ */ new Set(["location", "name", "status", "defaultStatus", "opener", "length", "origin", "closed", "top", "parent", "self", "frames", "document", "history", "navigator"]);
function followsIsolatedRotation(p) {
  const seq = p.parentPath;
  if (!seq.isSequenceExpression() || seq.node.expressions.length !== 2 || seq.node.expressions[1] !== p.node || !seq.parentPath.isExpressionStatement() || !seq.parentPath.parentPath.isProgram()) return false;
  const [call] = seq.get("expressions");
  if (!call.isCallExpression()) return false;
  const arg = call.node.arguments[0];
  if (!libExports.isIdentifier(arg) || !rotationCallOf(call, arg.name)) return false;
  const table = call.scope.getBinding(arg.name);
  if (!table?.path.isFunctionDeclaration() || !arrayHolder(table)) return false;
  const allowed = /* @__PURE__ */ new Set([table]);
  for (const ref of table.referencePaths) {
    const fn = ref.getFunctionParent();
    if (!fn?.isFunctionDeclaration() || !fn.node.id || !fn.parentPath.isProgram()) continue;
    const binding = table.scope.getBinding(fn.node.id.name);
    if (binding?.path === fn) allowed.add(binding);
  }
  const group = [...allowed];
  const inside2 = [call.node, ...group.map((b) => b.path.node)];
  return selfContained(call, allowed) && group.every((b) => b.constantViolations.every((v) => insideAny(v.node, inside2)) && selfContained(b.path, allowed));
}
function implicitGlobalAssignments(ast) {
  freshScopes(ast);
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  const plain = (n) => n.operator === "=" && libExports.isIdentifier(n.left) && !/^on[a-z]+$/.test(n.left.name) && !WINDOW_PROPS.has(n.left.name);
  traverseWhere(ast, (n) => n.type === "AssignmentExpression" && plain(n), {
    AssignmentExpression(p) {
      const left = p.node.left;
      if (!plain(p.node) || !libExports.isIdentifier(left)) return;
      const name = left.name;
      if (seen.has(name) || p.scope.getBinding(name)) return;
      seen.add(name);
      out.push({ name, id: left, afterRotation: libExports.isObjectExpression(p.node.right) && followsIsolatedRotation(p) });
    }
  });
  return out;
}
const OBF = /^(?:[A-Za-z]\d*_)?_0x[0-9a-fA-F]{2,}$/;
const RESERVED$1 = new Set("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await arguments eval undefined NaN Infinity".split(" "));
const ITER_METHODS = /* @__PURE__ */ new Set(["forEach", "map", "filter", "some", "every", "find", "findIndex", "flatMap", "findLast", "findLastIndex"]);
const lowerFirst = (s) => s ? s[0].toLowerCase() + s.slice(1) : s;
const readable$1 = (s) => !!s && /^[A-Za-z][A-Za-z0-9]{1,30}$/.test(s) && !OBF.test(s) && !/^_0x/.test(s);
const lastName = (n) => {
  if (!n) return null;
  if (libExports.isIdentifier(n)) return n.name;
  if (libExports.isMemberExpression(n) && !n.computed && libExports.isIdentifier(n.property)) return n.property.name;
  if (libExports.isMemberExpression(n) && n.computed && libExports.isStringLiteral(n.property)) return n.property.value;
  return null;
};
const ABBR = /* @__PURE__ */ new Map([["XMLHttpRequest", "xhr"], ["RegExp", "re"], ["HTMLElement", "el"], ["FormData", "formData"], ["URLSearchParams", "params"]]);
function propsOf(b) {
  const props = /* @__PURE__ */ new Set();
  let index = false, called = false, numericCalls = 0, otherCalls = 0;
  for (const r of b.referencePaths) {
    const p = r.parentPath;
    if (!p) continue;
    if (p.isMemberExpression() && p.node.object === r.node) {
      if (!p.node.computed && libExports.isIdentifier(p.node.property)) props.add(p.node.property.name);
      else if (p.node.computed && libExports.isStringLiteral(p.node.property)) props.add(p.node.property.value);
      else if (p.node.computed) index = true;
    } else if ((p.isCallExpression() || p.isNewExpression()) && p.node.callee === r.node) {
      called = true;
      if (p.node.arguments.length > 0 && p.node.arguments.every((a) => libExports.isNumericLiteral(a) || libExports.isStringLiteral(a))) numericCalls++;
      else otherCalls++;
    }
  }
  return { props, index, called, calledWithNumbersOnly: numericCalls > 0 && otherCalls === 0 };
}
function callbackParamName(fn, idx) {
  const parent = fn.parentPath;
  if (!parent) return null;
  if (parent.isAssignmentExpression({ operator: "=" }) && parent.node.right === fn.node && libExports.isMemberExpression(parent.node.left)) {
    const prop = lastName(parent.node.left);
    if (prop && /^on[a-z]+$/.test(prop)) {
      const obj = lastName(parent.node.left.object);
      if (prop === "onerror" && (obj === "window" || obj === "self" || obj === "globalThis")) return ["message", "source", "lineno", "colno", "error"][idx] ?? null;
      return idx === 0 ? "event" : null;
    }
  }
  if (parent.isNewExpression() && libExports.isIdentifier(parent.node.callee, { name: "Promise" })) return ["resolve", "reject"][idx] ?? null;
  if (!parent.isCallExpression() || !parent.node.arguments.includes(fn.node)) return null;
  const argIdx = parent.node.arguments.indexOf(fn.node);
  const m = lastName(parent.node.callee);
  if (!m) return null;
  if (m === "then") return argIdx === 0 ? ["result"][idx] ?? null : ["error"][idx] ?? null;
  if (m === "catch") return ["error"][idx] ?? null;
  if (m === "finally") return null;
  if (ITER_METHODS.has(m)) return ["item", "index", "list"][idx] ?? null;
  if (m === "reduce" || m === "reduceRight") return ["acc", "item", "index", "list"][idx] ?? null;
  if (m === "sort") return ["a", "b"][idx] ?? null;
  if (m === "addEventListener" || m === "on" || m === "once" || m === "off") return ["event"][idx] ?? null;
  if (m === "replace" || m === "replaceAll") return ["match"][idx] ?? null;
  if (m === "setTimeout" || m === "setInterval" || m === "requestAnimationFrame") return null;
  return null;
}
const STRING_ONLY_PROPS = ["charCodeAt", "charAt", "codePointAt", "toUpperCase", "toLowerCase", "substr", "substring", "trim", "trimStart", "trimEnd", "padStart", "padEnd", "localeCompare", "normalize"];
const DOM_NODE_PROPS = ["parentNode", "appendChild", "removeChild", "insertBefore", "setAttribute", "getAttribute", "removeAttribute", "clearAttributes", "classList", "innerHTML", "childNodes", "nodeType", "tagName"];
function elementName(values) {
  if (values.length === 0) return null;
  let tag;
  for (const v of values) {
    if (!libExports.isCallExpression(v) || !libExports.isMemberExpression(v.callee) || lastName(v.callee) !== "createElement") return null;
    const a = v.arguments[0];
    const name = libExports.isStringLiteral(a) ? a.value.toLowerCase() : null;
    tag = tag === void 0 ? name : tag === name ? tag : null;
  }
  if (tag === "a") return "anchor";
  return tag && /^[a-z][a-z0-9]+$/.test(tag) && libExports.isValidIdentifier(tag) ? tag : "el";
}
let observedKeysAt = null;
function roleOf(info, b) {
  const st = b.identifier.start;
  const extra = observedKeysAt && typeof st === "number" ? observedKeysAt(st) : void 0;
  if (!extra || !extra.size) return roleFromProps(info);
  return roleFromProps({ ...info, props: /* @__PURE__ */ new Set([...info.props, ...extra]) });
}
function roleFromProps(info) {
  const p = info.props;
  if (p.has("exports")) return "module";
  if (p.has("ajax") || p.has("extend") && p.has("each")) return "jq";
  if (!(p.has("open") && p.has("send")) && DOM_NODE_PROPS.some((k) => p.has(k))) return "el";
  if (p.has("open") && p.has("send") || p.has("setRequestHeader") || p.has("onreadystatechange") || p.has("getResponseHeader") || p.has("responseText")) return "xhr";
  if (p.has("url") && (p.has("method") || p.has("headers") || p.has("baseURL"))) return "config";
  if (p.has("data") && (p.has("status") || p.has("statusText")) && !p.has("url") && !p.has("method")) return "response";
  if (p.has("response") || p.has("message") && p.has("stack")) return "error";
  if (STRING_ONLY_PROPS.some((k) => p.has(k))) return "str";
  if (p.has("length") && (info.index || p.has("push") || p.has("pop") || p.has("shift") || p.has("slice") || p.has("splice") || p.has("forEach") || p.has("map") || p.has("join"))) return "list";
  if (p.has("then") && p.size <= 2) return "promise";
  if (p.has("prototype")) return "ctor";
  if (p.has("preventDefault") || p.has("stopPropagation") || p.has("target") && p.has("type")) return "event";
  return null;
}
function nameFromInit(init) {
  if (!init) return null;
  if (libExports.isNewExpression(init)) {
    const c = lastName(init.callee);
    if (c && ABBR.has(c)) return ABBR.get(c);
    return readable$1(c) ? lowerFirst(c) : null;
  }
  if (libExports.isCallExpression(init)) {
    const callee = init.callee;
    if (libExports.isIdentifier(callee) && /^(require|requireModule|__webpack_require__)$/.test(callee.name) && init.arguments.length === 1 && (libExports.isNumericLiteral(init.arguments[0]) || libExports.isStringLiteral(init.arguments[0]))) return "mod";
    const m = lastName(callee);
    const obj = libExports.isMemberExpression(callee) ? lastName(callee.object) : null;
    if (obj === "JSON" && m === "parse") return "data";
    if (obj === "JSON" && m === "stringify") return "json";
    if (m === "create" && readable$1(obj)) return lowerFirst(obj);
    if (m && /^get[A-Z]\w*$/.test(m)) return lowerFirst(m.slice(3));
    if (m && /^(querySelector|getElementById|createElement|closest)$/.test(m)) return "el";
    if (m && /^(querySelectorAll|getElementsByClassName|getElementsByTagName)$/.test(m)) return "els";
    if (m === "split") return "parts";
    if (m && /^(join|toString|toLowerCase|toUpperCase|trim|substring|substr|slice|replace|padStart|padEnd)$/.test(m)) return "str";
    if (m && /^(filter|map|concat|keys|values|entries|from)$/.test(m)) return "list";
    if (m === "then") return "promise";
    if (m === "bind") return "fn";
    if (readable$1(m) && libExports.isMemberExpression(callee)) return lowerFirst(m) + "Result";
    return null;
  }
  if (libExports.isMemberExpression(init)) {
    const n = lastName(init);
    return readable$1(n) ? lowerFirst(n) : null;
  }
  if (libExports.isStringLiteral(init) || libExports.isTemplateLiteral(init)) return "str";
  if (libExports.isNumericLiteral(init)) return "num";
  if (libExports.isBooleanLiteral(init)) return "flag";
  if (libExports.isArrayExpression(init)) return "list";
  if (libExports.isObjectExpression(init)) return "obj";
  if (libExports.isFunctionExpression(init) || libExports.isArrowFunctionExpression(init)) return "fn";
  const boolish = (n) => libExports.isBinaryExpression(n) && /^(==|!=|===|!==|<|>|<=|>=|instanceof|in)$/.test(n.operator) || libExports.isUnaryExpression(n, { operator: "!" }) || libExports.isLogicalExpression(n) && n.operator !== "??" && boolish(n.right);
  if (boolish(init)) return "flag";
  if (libExports.isThisExpression(init)) return "self";
  if (libExports.isIdentifier(init) && readable$1(init.name)) return init.name === "window" ? "win" : lowerFirst(init.name.replace(/_?\d+$/, "")) || "val";
  return null;
}
function fnRoleName(fn) {
  if (!fn || !(libExports.isFunctionExpression(fn) || libExports.isArrowFunctionExpression(fn) || libExports.isFunctionDeclaration(fn))) return null;
  let aes = false, rsa = false, enc = false, dec = false, sign = false, verify = false, hash = false;
  const scan = (n) => {
    libExports.traverseFast(n, (x) => {
      if (x !== fn && (libExports.isFunctionExpression(x) || libExports.isArrowFunctionExpression(x) || libExports.isFunctionDeclaration(x))) return;
      if (libExports.isMemberExpression(x) || libExports.isIdentifier(x)) {
        const nm = libExports.isIdentifier(x) ? x.name : lastName(x);
        if (nm === "AES" || nm === "DES" || nm === "TripleDES" || nm === "SM4") aes = true;
        if (nm === "JSEncrypt" || nm === "RSAKey" || nm === "KEYUTIL" || /RSA/.test(String(nm))) rsa = true;
      }
      if (libExports.isStringLiteral(x) && /RSA/i.test(x.value)) rsa = true;
      if (libExports.isNewExpression(x) && /Signature$/.test(String(lastName(x.callee)))) sign = true;
      if (!libExports.isCallExpression(x)) return;
      const m = lastName(x.callee);
      if (!m) return;
      if (m === "encrypt") enc = true;
      else if (m === "decrypt") dec = true;
      else if (m === "sign" || m === "signString") sign = true;
      else if (m === "verify") verify = true;
      else if (/^(md5|sha1|sha256|sha512|SHA1|SHA256|SHA512|MD5|HmacSHA256|HmacSHA1|HmacMD5)$/.test(m)) hash = true;
    });
  };
  scan(fn);
  const algo = aes ? "aes" : rsa ? "rsa" : "";
  if (sign) return algo === "rsa" ? "rsaSign" : "makeSign";
  if (verify) return "verifySign";
  if (enc && !dec) return algo ? algo + "Encrypt" : "encrypt";
  if (dec && !enc) return algo ? algo + "Decrypt" : "decrypt";
  if (hash) return "hash";
  return null;
}
function functionDeclName(b) {
  for (const r of b.referencePaths) {
    const p = r.parentPath;
    if (p?.isAssignmentExpression() && p.node.right === r.node) {
      const n = lastName(p.node.left);
      if (readable$1(n)) return lowerFirst(n);
    }
    if (p?.isObjectProperty() && p.node.value === r.node) {
      const k = libExports.isIdentifier(p.node.key) ? p.node.key.name : libExports.isStringLiteral(p.node.key) ? p.node.key.value : null;
      if (readable$1(k)) return lowerFirst(k);
    }
  }
  return null;
}
const keyOf = (p) => libExports.isIdentifier(p.key) && !p.computed ? p.key.name : libExports.isStringLiteral(p.key) ? p.key.value : null;
const keysOf = (o) => {
  const k = /* @__PURE__ */ new Set();
  for (const p of o.properties) if (libExports.isObjectProperty(p) || libExports.isObjectMethod(p)) {
    const n = keyOf(p);
    if (n) k.add(n);
  }
  return k;
};
function isRequestOptions(o) {
  const k = keysOf(o);
  return k.has("url") && ["type", "method", "dataType", "contentType", "success", "headers", "data", "body"].some((x) => k.has(x));
}
const isFetchOptions = (op) => {
  const c = op.parentPath;
  return !!c && c.isCallExpression() && c.node.arguments[1] === op.node && lastName(c.node.callee) === "fetch";
};
function unwrapPassthrough(r) {
  let cur = r;
  for (let k = 0; k < 3; k++) {
    const p = cur.parentPath;
    if (!p) break;
    if (p.isCallExpression() && p.node.arguments[0] === cur.node) {
      const c = p.node.callee;
      const m = lastName(c);
      const obj = libExports.isMemberExpression(c) ? lastName(c.object) : null;
      if (obj === "JSON" && m === "stringify" || libExports.isIdentifier(c) && /^(String|encodeURIComponent|encodeURI|escape)$/.test(c.name)) {
        cur = p;
        continue;
      }
    }
    if (p.isMemberExpression() && p.node.object === cur.node && lastName(p.node) === "toString" && p.parentPath?.isCallExpression()) {
      cur = p.parentPath;
      continue;
    }
    break;
  }
  return cur;
}
function keyToName(key, isBool = false) {
  const parts = key.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!parts.length) return null;
  let n = parts.map((w, i) => {
    const lw = /^[A-Z0-9]+$/.test(w) ? w.toLowerCase() : w;
    return i === 0 ? lowerFirst(lw) : lw[0].toUpperCase() + lw.slice(1);
  }).join("");
  if (/^\d/.test(n)) n = "v" + n;
  if (!/^[A-Za-z][A-Za-z0-9]{0,30}$/.test(n)) return null;
  if (RESERVED$1.has(n) || CONTEXTUAL.has(n)) n = isBool ? "is" + n[0].toUpperCase() + n.slice(1) : n + "Value";
  return n;
}
const CONTEXTUAL = /* @__PURE__ */ new Set(["async", "await", "get", "set", "of", "static", "let", "yield", "type", "from", "as"]);
function usageOf(b) {
  let fieldKey = null;
  let stringified = false;
  for (const r of b.referencePaths) {
    const v = unwrapPassthrough(r);
    if (v !== r) stringified = true;
    const p = v.parentPath;
    if (!p) continue;
    if (p.isObjectProperty() && p.node.value === v.node) {
      const key = keyOf(p.node);
      const op = p.parentPath;
      if (key && op?.isObjectExpression() && (isRequestOptions(op.node) || isFetchOptions(op))) {
        if (key === "data" || key === "body") return { strong: "requestBody", fieldKey, stringified };
        if (key === "url") return { strong: "url", fieldKey, stringified };
        if (key === "headers") return { strong: "headers", fieldKey, stringified };
      }
      if (key && !fieldKey) fieldKey = key;
      continue;
    }
    if ((p.isCallExpression() || p.isNewExpression()) && p.node.arguments.includes(v.node)) {
      const idx = p.node.arguments.indexOf(v.node);
      const callee = p.node.callee;
      const m = lastName(callee);
      const obj = libExports.isMemberExpression(callee) ? lastName(callee.object) : null;
      if (m === "send" && p.node.arguments.length === 1 && libExports.isMemberExpression(callee)) return { strong: "requestBody", fieldKey, stringified };
      if (m === "fetch" && idx === 0) return { strong: "url", fieldKey, stringified };
      if (m === "open" && idx === 1 && p.node.arguments.length >= 2 && libExports.isMemberExpression(callee)) return { strong: "url", fieldKey, stringified };
      if (m && /^(post|put|patch)$/.test(m) && obj && /^(\$|jQuery|axios|http|request)$/.test(obj)) return { strong: idx === 0 ? "url" : idx === 1 ? "requestBody" : null, fieldKey, stringified };
      if (m && /^(get|delete|head|getJSON)$/.test(m) && obj && /^(\$|jQuery|axios|http)$/.test(obj) && idx === 0 && v === r) return { strong: "url", fieldKey, stringified };
    }
  }
  return { strong: null, fieldKey, stringified };
}
function nameFromGetter(init) {
  if (!libExports.isCallExpression(init) || init.arguments.length < 1 || !libExports.isStringLiteral(init.arguments[0])) return null;
  const m = lastName(init.callee);
  if (!m || !/^(cookie|getItem|getAttribute|get|getCookie|getParam|getQueryString|getQuery|getUrlParam|getQueryParam|param|query|attr|data)$/i.test(m)) return null;
  if (init.arguments.length > 1 && /^(cookie|attr|data|getAttribute)$/.test(m)) return null;
  return keyToName(init.arguments[0].value);
}
function nameFromCrypto(init) {
  if (!libExports.isCallExpression(init)) return null;
  let c = init.callee;
  if (libExports.isMemberExpression(c) && lastName(c) === "toString" && libExports.isCallExpression(c.object)) c = c.object.callee;
  const m = lastName(c);
  if (!m) return null;
  if (/^encrypt$/i.test(m)) return "encrypted";
  if (/^decrypt$/i.test(m)) return "decrypted";
  if (/^(md5|sha1|sha256|sha512|sha224|sha384|hmacmd5|hmacsha1|hmacsha256|hmacsha512)$/i.test(m)) return "digest";
  if (m === "btoa") return "base64Str";
  if (m === "atob") return "decodedStr";
  return null;
}
const GENERIC = /* @__PURE__ */ new Set(["str", "num", "flag", "list", "obj", "fn", "self", "val", "json", "parts", "el", "els", "promise"]);
function assignedValues(b) {
  const out = [];
  if (b.path.isVariableDeclarator() && b.path.node.init) out.push(b.path.node.init);
  for (const v of b.constantViolations) if (v.isAssignmentExpression({ operator: "=" }) && libExports.isIdentifier(v.node.left)) out.push(v.node.right);
  return out;
}
function ajaxCallbackParamName(fn, idx) {
  const prop = fn.parentPath;
  if (!prop?.isObjectProperty() || prop.node.value !== fn.node) return null;
  const op = prop.parentPath;
  if (!op?.isObjectExpression() || !isRequestOptions(op.node)) return null;
  const key = keyOf(prop.node);
  if (key === "success") return ["response", "textStatus", "xhr"][idx] ?? null;
  if (key === "error") return ["xhr", "textStatus", "errorThrown"][idx] ?? null;
  if (key === "complete") return ["xhr", "textStatus"][idx] ?? null;
  if (key === "beforeSend") return ["xhr", "settings"][idx] ?? null;
  return null;
}
function hintFor(b) {
  const kind = b.kind;
  if (kind === "param") {
    const fn = b.scope.path;
    const params = fn.node.params;
    const idx = params ? params.findIndex((p) => p === b.identifier || libExports.isAssignmentPattern(p) && p.left === b.identifier) : -1;
    if (idx >= 0) {
      const cb = callbackParamName(fn, idx) ?? ajaxCallbackParamName(fn, idx);
      if (cb) return cb;
      const call = fn.parentPath;
      if (call?.isCallExpression() && call.node.callee === fn.node) {
        const arg = call.node.arguments[idx];
        if (libExports.isIdentifier(arg, { name: "window" })) return "win";
        const n = libExports.isMemberExpression(arg) ? lastName(arg) : null;
        if (readable$1(n)) return lowerFirst(n);
      }
      const first = params && libExports.isIdentifier(params[0]) ? b.scope.getBinding(params[0].name) : void 0;
      if (first && idx <= 2 && propsOf(first).props.has("exports")) return ["module", "exports", "require"][idx];
    }
    const info2 = propsOf(b);
    if (info2.calledWithNumbersOnly && !info2.props.size) return "require";
    const use2 = usageOf(b);
    if (use2.strong) return use2.strong;
    const role2 = roleOf(info2, b);
    if (role2) return role2;
    if (info2.called && !info2.props.size) return "callback";
    const fk = use2.fieldKey ? keyToName(use2.fieldKey) : null;
    if (fk) return fk;
    if (use2.stringified) return "params";
    if (info2.props.size >= 2 && !info2.index && !info2.called && b.constantViolations.length === 0 && b.referencePaths.every((r) => {
      const q = r.parentPath;
      return !!q && (q.isMemberExpression() && q.node.object === r.node || q.isLogicalExpression() && q.node.left === r.node || q.isIfStatement() && q.node.test === r.node || q.isUnaryExpression({ operator: "!" }));
    })) return "options";
    return "arg" + (idx >= 0 ? idx + 1 : "");
  }
  if (b.path.parentPath?.isCatchClause() || b.path.isCatchClause()) return "err";
  if (kind === "hoisted" || b.path.isFunctionDeclaration()) return functionDeclName(b) ?? fnRoleName(b.path.node) ?? (propsOf(b).calledWithNumbersOnly ? "requireModule" : "fn");
  if (kind === "local") return "fn";
  const info = propsOf(b);
  const use = usageOf(b);
  if (use.strong) return use.strong;
  const values = b.path.isVariableDeclarator() ? assignedValues(b) : [];
  const elem = elementName(values);
  if (elem) return elem;
  const role = roleOf(info, b);
  if (role) return role;
  if (values.some((v) => libExports.isObjectExpression(v) && isRequestOptions(v))) return "requestOptions";
  for (const v of values) {
    const g = nameFromGetter(v) ?? nameFromCrypto(v) ?? fnRoleName(v);
    if (g) return g;
  }
  if (use.fieldKey) {
    const fk = keyToName(use.fieldKey, values.length > 0 && values.every((v) => libExports.isBooleanLiteral(v)));
    if (fk) return fk;
  }
  const objInit = values.length === 1 && libExports.isObjectExpression(values[0]) && values[0].properties.length > 0 ? values[0] : null;
  if (objInit) {
    if (objInit.properties.every((p) => libExports.isObjectMethod(p) || libExports.isObjectProperty(p) && (libExports.isFunctionExpression(p.value) || libExports.isArrowFunctionExpression(p.value)))) return "api";
    if (b.referencePaths.some((r) => {
      const m = r.parentPath;
      if (!m?.isMemberExpression() || m.node.object !== r.node) return false;
      const up = m.parentPath;
      return !!up && (up.isAssignmentExpression() && up.node.left === m.node || up.isUpdateExpression());
    })) return "state";
  }
  let generic = null;
  for (const v of values) {
    const n = nameFromInit(v);
    if (!n) continue;
    if (!GENERIC.has(n)) return n;
    generic ??= n;
  }
  if (generic) return generic;
  if (info.called) return "fn";
  return "val";
}
const inside = (n, block) => !!n && typeof n.start === "number" && typeof n.end === "number" && typeof block.start === "number" && typeof block.end === "number" && n.start >= block.start && n.end <= block.end;
function usable(name, b, freeNames, keptNames) {
  if (RESERVED$1.has(name) || freeNames.has(name)) return false;
  if (b.scope.hasOwnBinding(name)) return false;
  if (b.scope.parent?.getBinding(name)) return false;
  const block = b.scope.block;
  for (const k of keptNames.get(name) ?? []) if (k !== block && inside(k, block)) return false;
  const outer = b.scope.parent?.getBinding(name);
  if (outer) {
    if (outer.referencePaths.some((r) => inside(r.node, block))) return false;
    if (outer.constantViolations.some((v) => inside(v.node, block))) return false;
  }
  const shadowedAt = (sc) => {
    const f = sc.getBinding(name);
    return !!f && f !== outer && f.scope !== b.scope;
  };
  for (const r of b.referencePaths) if (shadowedAt(r.scope)) return false;
  for (const v of b.constantViolations) if (shadowedAt(v.scope)) return false;
  return true;
}
function renameBinding(b, from, to) {
  const fix = (id2, path) => {
    if (id2.name !== from) return;
    const parent = path?.parentPath;
    if (parent?.isObjectProperty() && parent.node.shorthand && parent.node.value === id2) {
      parent.node.shorthand = false;
      parent.node.key = libExports.identifier(from);
    }
    id2.name = to;
  };
  fix(b.identifier, b.path);
  for (const r of b.referencePaths) if (libExports.isIdentifier(r.node)) fix(r.node, r);
  for (const v of b.constantViolations) {
    const ids = v.getBindingIdentifiers?.();
    const got = ids?.[from];
    for (const id2 of Array.isArray(got) ? got : got ? [got] : []) fix(id2, null);
    if (v.isVariableDeclarator() && libExports.isIdentifier(v.node.id)) fix(v.node.id, v);
  }
  const scope = b.scope;
  delete scope.bindings[from];
  scope.bindings[to] = b;
}
function applyReadableNames(ast, opts = {}) {
  observedKeysAt = opts.observedKeys ?? null;
  try {
    return applyReadableNamesNow(ast);
  } finally {
    observedKeysAt = null;
  }
}
function applyReadableNamesNow(ast) {
  if (!someNode(ast, (n) => n.type === "Identifier" && OBF.test(n.name))) return [];
  freshScopes(ast);
  const dynamicFns = /* @__PURE__ */ new Set();
  const evalNames = /* @__PURE__ */ new Map();
  const fnStack = [];
  const freeNames = /* @__PURE__ */ new Set();
  const scopes = [];
  const seenScopes = /* @__PURE__ */ new Set();
  const keptNames = /* @__PURE__ */ new Map();
  traverse$3(ast, {
    Function: { enter(p) {
      fnStack.push(p.node);
    }, exit() {
      fnStack.pop();
    } },
    WithStatement() {
      for (const f of fnStack) dynamicFns.add(f);
    },
    CallExpression(p) {
      if (!isDirectEvalCall(p.node) || p.scope.getBinding("eval")) return;
      const arg = p.node.arguments[0];
      const info = p.node.arguments.length === 1 && libExports.isStringLiteral(arg) ? evalStringInfo(arg.value) : null;
      for (const f of fnStack) {
        if (!info || info.unknown) {
          dynamicFns.add(f);
          continue;
        }
        let set = evalNames.get(f);
        if (!set) evalNames.set(f, set = /* @__PURE__ */ new Set());
        for (const x of info.names) set.add(x);
      }
    },
    Identifier(p) {
      if (p.isReferencedIdentifier() && !p.scope.getBinding(p.node.name)) freeNames.add(p.node.name);
    },
    Scopable(p) {
      if (seenScopes.has(p.scope)) return;
      seenScopes.add(p.scope);
      scopes.push(p.scope);
      for (const name of Object.keys(p.scope.bindings)) {
        if (OBF.test(name)) continue;
        const l = keptNames.get(name);
        if (l) l.push(p.scope.block);
        else keptNames.set(name, [p.scope.block]);
      }
    }
  });
  const out = [];
  for (const scope of scopes) {
    if (scope.path.isProgram()) continue;
    const fnBlock = scope.getFunctionParent()?.block ?? null;
    if (!fnBlock || dynamicFns.has(fnBlock)) continue;
    const pinned = evalNames.get(fnBlock);
    for (const [name, b] of Object.entries(scope.bindings)) {
      if (!OBF.test(name) || b.identifier.name !== name || pinned?.has(name)) continue;
      const base = hintFor(b);
      let candidate = base;
      for (let k = 2; !usable(candidate, b, freeNames, keptNames) || pinned?.has(candidate); k++) candidate = base + (/\d$/.test(base) ? "_" : "") + k;
      const derivedStart = typeof b.identifier.start === "number" ? b.identifier.start : null;
      renameBinding(b, name, candidate);
      out.push({ original: name, renamedTo: candidate, derivedStart });
    }
  }
  return out;
}
function literalValue(n) {
  if (!n) return null;
  if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n)) return { v: n.value };
  if (libExports.isNullLiteral(n)) return { v: null };
  if (libExports.isUnaryExpression(n, { operator: "-" }) && libExports.isNumericLiteral(n.argument)) return { v: -n.argument.value };
  return null;
}
function toNode(v) {
  if (typeof v === "string") return libExports.stringLiteral(v);
  if (typeof v === "boolean") return libExports.booleanLiteral(v);
  if (v === null) return libExports.nullLiteral();
  if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return libExports.valueToNode(v);
  return null;
}
function unary(op, a) {
  switch (op) {
    case "!":
      return { v: !a };
    case "-":
      return { v: -a };
    case "+":
      return { v: +a };
    case "~":
      return { v: ~a };
    case "typeof":
      return { v: typeof a };
    default:
      return null;
  }
}
function binary(op, a, b) {
  switch (op) {
    case "==":
      return { v: a == b };
    case "!=":
      return { v: a != b };
    case "===":
      return { v: a === b };
    case "!==":
      return { v: a !== b };
    case "<":
      return { v: a < b };
    case "<=":
      return { v: a <= b };
    case ">":
      return { v: a > b };
    case ">=":
      return { v: a >= b };
    case "+":
      return { v: a + b };
    case "-":
      return { v: a - b };
    case "*":
      return { v: a * b };
    case "/":
      return { v: a / b };
    case "%":
      return { v: a % b };
    case "&":
      return { v: a & b };
    case "|":
      return { v: a | b };
    case "^":
      return { v: a ^ b };
    case "<<":
      return { v: a << b };
    case ">>":
      return { v: a >> b };
    case ">>>":
      return { v: a >>> b };
    default:
      return null;
  }
}
function inTestPosition(p) {
  const up = p.parentPath;
  if (!up) return false;
  const un = up.node;
  if ((up.isIfStatement() || up.isConditionalExpression() || up.isWhileStatement() || up.isDoWhileStatement() || up.isForStatement()) && un.test === p.node) return true;
  return up.isUnaryExpression({ operator: "!" });
}
function attached(p) {
  for (let q = p; q && q.parentPath; q = q.parentPath) {
    const c = q.container;
    const cur = Array.isArray(c) ? c[q.key] : c?.[q.key];
    if (cur !== q.node) return false;
  }
  return true;
}
function foldAround(p, gen, onKeepLoc) {
  if (!attached(p)) return null;
  const chain = [];
  for (let q = p.parentPath; q && chain.length < 24 && (q.isUnaryExpression() || q.isBinaryExpression() || q.isLogicalExpression()); q = q.parentPath) {
    chain.push({ start: typeof q.node.start === "number" ? q.node.start : null, text: gen(q.node) });
  }
  let cur = p;
  let depth = 0;
  for (; ; ) {
    const par = cur.parentPath;
    if (!par) break;
    const pn = par.node;
    let next = null;
    if (par.isUnaryExpression() && pn.argument === cur.node) {
      const a = literalValue(pn.argument);
      if (pn.operator === "-" && libExports.isNumericLiteral(pn.argument)) break;
      const r = a ? unary(pn.operator, a.v) : null;
      next = r ? toNode(r.v) : null;
    } else if (par.isBinaryExpression()) {
      const a = literalValue(pn.left);
      const b = literalValue(pn.right);
      const r = a && b ? binary(pn.operator, a.v, b.v) : null;
      next = r ? toNode(r.v) : null;
    } else if (par.isLogicalExpression() && pn.left === cur.node) {
      const a = literalValue(pn.left);
      if (a) {
        const pickLeft = pn.operator === "&&" ? !a.v : pn.operator === "||" ? !!a.v : a.v !== null && a.v !== void 0;
        next = pickLeft ? pn.left : pn.right;
      }
    } else if (par.isLogicalExpression() && pn.right === cur.node) {
      const a = literalValue(pn.left);
      const b = literalValue(pn.right);
      if (a && b) {
        const pickLeft = pn.operator === "&&" ? !a.v : pn.operator === "||" ? !!a.v : a.v !== null && a.v !== void 0;
        next = pickLeft ? pn.left : pn.right;
      } else if (b && inTestPosition(par)) {
        if (pn.operator === "&&" && b.v || pn.operator === "||" && !b.v) next = pn.left;
      }
    }
    if (!next) break;
    depth++;
    if (next.start == null && typeof pn.start === "number") {
      next.start = pn.start;
      next.end = pn.end;
      next.loc = pn.loc;
      if (typeof pn.end === "number") onKeepLoc?.(pn.start, pn.end);
    }
    const [np] = par.replaceWith(next);
    cur = np;
    if (!literalValue(cur.node)) break;
  }
  if (depth === 0) return null;
  const top = chain[Math.min(depth, chain.length) - 1];
  return { start: top ? top.start : null, before: top ? top.text : "", after: gen(cur.node) };
}
const PURE_STRING_METHODS = /* @__PURE__ */ new Set(["split", "slice", "substr", "substring", "join", "concat", "toUpperCase", "toLowerCase", "replace", "charAt", "charCodeAt", "trim", "padStart", "padEnd", "repeat", "indexOf", "lastIndexOf", "reverse", "toString", "toFixed", "at", "startsWith", "endsWith", "includes"]);
const PURE_GLOBAL_FUNCTIONS = /* @__PURE__ */ new Set(["parseInt", "parseFloat", "Number", "String", "Boolean", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "escape", "unescape", "atob", "btoa", "isNaN", "isFinite"]);
const PURE_STATIC = {
  Math: /* @__PURE__ */ new Set(["abs", "ceil", "floor", "round", "max", "min", "pow", "sqrt", "trunc", "sign", "log", "exp"]),
  JSON: /* @__PURE__ */ new Set(["parse", "stringify"]),
  String: /* @__PURE__ */ new Set(["fromCharCode"]),
  Number: /* @__PURE__ */ new Set(["parseInt", "parseFloat"])
};
const PURE_GLOBAL_VALUES = /* @__PURE__ */ new Set(["undefined", "NaN", "Infinity"]);
function describe(n) {
  if (libExports.isIdentifier(n)) return n.name;
  if (libExports.isMemberExpression(n) && !n.computed && libExports.isIdentifier(n.property)) return describe(n.object) + "." + n.property.name;
  if (libExports.isMemberExpression(n)) return describe(n.object) + "[…]";
  if (libExports.isCallExpression(n) || libExports.isNewExpression(n)) return (libExports.isNewExpression(n) ? "new " : "") + describe(n.callee) + "()";
  if (libExports.isThisExpression(n)) return "this";
  return n.type;
}
function valueSourceOf(b, cache2 = /* @__PURE__ */ new Map()) {
  const hit = cache2.get(b);
  if (hit) return hit;
  cache2.set(b, { kind: "page", input: b.identifier.name });
  let r;
  if (!b.constant || b.kind === "param" || !b.path.isVariableDeclarator()) r = { kind: "page", input: b.kind === "param" ? "形参 " + b.identifier.name : b.identifier.name };
  else {
    const init = b.path.get("init");
    r = init.node ? exprSource(init, cache2) : { kind: "page", input: b.identifier.name };
  }
  cache2.set(b, r);
  return r;
}
function exprSource(p, cache2) {
  const n = p.node;
  const page = (x) => ({ kind: "page", input: describe(x) });
  const all = (ps) => {
    for (const q of ps) {
      const s = exprSource(q, cache2);
      if (s.kind === "page") return s;
    }
    return { kind: "code" };
  };
  if (libExports.isStringLiteral(n) || libExports.isNumericLiteral(n) || libExports.isBooleanLiteral(n) || libExports.isNullLiteral(n) || libExports.isRegExpLiteral(n)) return { kind: "code" };
  if (libExports.isTemplateLiteral(n)) return all(p.get("expressions"));
  if (libExports.isIdentifier(n)) {
    const b = p.scope.getBinding(n.name);
    if (!b) return PURE_GLOBAL_VALUES.has(n.name) ? { kind: "code" } : page(n);
    return valueSourceOf(b, cache2);
  }
  if (libExports.isUnaryExpression(n)) return n.operator === "delete" ? page(n) : exprSource(p.get("argument"), cache2);
  if (libExports.isBinaryExpression(n) || libExports.isLogicalExpression(n)) return all([p.get("left"), p.get("right")]);
  if (libExports.isConditionalExpression(n)) return all([p.get("test"), p.get("consequent"), p.get("alternate")]);
  if (libExports.isSequenceExpression(n)) return all(p.get("expressions"));
  if (libExports.isParenthesizedExpression(n)) return exprSource(p.get("expression"), cache2);
  if (libExports.isArrayExpression(n)) return all(p.get("elements").filter((q) => q.node));
  if (libExports.isObjectExpression(n)) {
    const parts = [];
    for (const q of p.get("properties")) {
      if (!q.isObjectProperty() || q.node.computed && !libExports.isStringLiteral(q.node.key)) return page(n);
      parts.push(q.get("value"));
    }
    return all(parts);
  }
  if (libExports.isMemberExpression(n)) {
    const obj = exprSource(p.get("object"), cache2);
    if (obj.kind === "page") return libExports.isIdentifier(n.object) && !p.scope.getBinding(n.object.name) ? page(n) : obj;
    return n.computed ? exprSource(p.get("property"), cache2) : { kind: "code" };
  }
  if (libExports.isCallExpression(n)) {
    const callee = n.callee;
    const args = p.get("arguments");
    if (libExports.isIdentifier(callee) && !p.scope.getBinding(callee.name) && PURE_GLOBAL_FUNCTIONS.has(callee.name)) return all(args);
    if (libExports.isMemberExpression(callee) && !callee.computed && libExports.isIdentifier(callee.property)) {
      const m = callee.property.name;
      if (libExports.isIdentifier(callee.object) && !p.scope.getBinding(callee.object.name) && PURE_STATIC[callee.object.name]?.has(m)) return all(args);
      if (PURE_STRING_METHODS.has(m)) return all([p.get("callee.object"), ...args]);
    }
    return page(n);
  }
  return page(n);
}
function generatedName(name) {
  if (!name) return false;
  const lower = name.toLowerCase();
  if (/timestamp|nonce|captcha|uuid|guid|traceid|signature|csrf|xsrf/.test(lower)) return true;
  const words = name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).map((w) => w.toLowerCase()).filter(Boolean);
  const GEN = /* @__PURE__ */ new Set(["time", "ts", "t", "stamp", "sign", "sig", "token", "ticket", "session", "sid", "rand", "random", "expire", "expires", "nonce", "salt", "now", "date"]);
  return words.some((w) => GEN.has(w));
}
function looksLikeTime(value) {
  if (/^\d{10}$|^\d{13}$/.test(value)) {
    const ms = value.length === 10 ? Number(value) * 1e3 : Number(value);
    return Math.abs(ms - Date.now()) < 366 * 86400 * 1e3;
  }
  return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value);
}
class Bail2 extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}
const bail = (kind, message) => {
  throw new Bail2(kind, message);
};
class Thrown {
  constructor(value) {
    this.value = value;
  }
}
class Obj {
  constructor(proto, cls = "Object") {
    this.proto = proto;
    this.cls = cls;
  }
  props = /* @__PURE__ */ new Map();
  /** 不可枚举的属性名 */
  hidden = null;
  /** 数组、arguments、Uint8Array 的内容 */
  list = null;
  closure = null;
  native = null;
  /** Function(…) 造出来、还没有解析的函数 */
  made = null;
  re = null;
  /** new String("x") 这种包装对象里的值 */
  boxed = null;
  /** 对应的真正的内置对象：这里没有实现的属性靠它认出来（放弃，不当成 undefined） */
  real = null;
  /** bind 出来的函数 */
  bound = false;
  /** 脚本改写过的内置属性：用到就放弃 */
  blocked = null;
  frozen = false;
  hide(key, v) {
    this.props.set(key, v);
    (this.hidden ??= /* @__PURE__ */ new Set()).add(key);
  }
  get callable() {
    return !!(this.closure || this.native || this.made);
  }
}
class TimeText extends Obj {
  constructor(before, after2) {
    super(null, "TimeText");
    this.before = before;
    this.after = after2;
  }
  at(i) {
    const j = i - this.before.length;
    if (j < 0) return this.before[i];
    if (j >= 25 && j <= 27) return "GMT"[j - 25];
    return bail("env", "用到了当前时间");
  }
}
class Env2 {
  constructor(parent, strict = parent?.strict ?? false) {
    this.parent = parent;
    this.strict = strict;
  }
  vars = /* @__PURE__ */ new Map();
  /** 函数的那一层：this 和 arguments */
  fn = null;
  /** 最外面一层：名字在这里没有时去哪找（unpack.ts 按脚本里的绑定找）；undefined：没有这个绑定，看内置的 */
  resolve = null;
  strict;
  declare(name, v, ready = true, fixed2 = false) {
    this.vars.set(name, { v, ready, fixed: fixed2 });
  }
}
const LANGUAGE_GLOBALS = /* @__PURE__ */ new Set([
  "Symbol",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "Promise",
  "Proxy",
  "Reflect",
  "BigInt",
  "Intl",
  "ArrayBuffer",
  "DataView",
  "Atomics",
  "WebAssembly",
  "Iterator",
  "Int8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "TextEncoder"
]);
function safeLength(source) {
  let k = 0, nested = false, inClass = false;
  const groups = [{ loops: false }];
  let closed = null, atom = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      atom = source.slice(i, i + 2);
      if (/[1-9k]/.test(source[i + 1] ?? "") && !inClass) nested = true;
      i++;
      if (!inClass) closed = null;
      continue;
    }
    if (inClass) {
      if (c === "]") {
        inClass = false;
        atom = "[]";
      }
      continue;
    }
    if (c === "[") {
      inClass = true;
      closed = null;
      continue;
    }
    if (c === "(") {
      groups.push({ loops: false });
      closed = null;
      continue;
    }
    if (c === ")") {
      closed = groups.pop() ?? null;
      if (closed?.loops && groups.length) groups[groups.length - 1].loops = true;
      atom = "()";
      continue;
    }
    if (c === "|") {
      groups[groups.length - 1].loops = true;
      closed = null;
      continue;
    }
    let loops = c === "*" || c === "+";
    if (c === "{") {
      const m = /^\{(\d+)(,?)(\d*)\}/.exec(source.slice(i));
      if (m) {
        loops = m[2] === "," ? !m[3] || Number(m[3]) > 50 : Number(m[1]) > 1e3;
        i += m[0].length - 1;
      }
    }
    if (loops) {
      if (closed?.loops) nested = true;
      groups[groups.length - 1].loops = true;
      const rest = source.slice(i + 1).replace(/^\?/, "");
      if (rest.replace(/^\)+/, "") !== "" && !(atom === "\\w" && rest.startsWith("\\b"))) k++;
    }
    if (c !== "?" && !loops) {
      atom = c;
      closed = null;
    }
  }
  return nested ? 25 : k === 0 ? Infinity : k === 1 ? 3e4 : k === 2 ? 1500 : 300;
}
function installBuiltins(m) {
  const ObjectProto = new Obj(null);
  ObjectProto.real = Object.prototype;
  const protoOf = (cls, real, parent = ObjectProto) => {
    const o = new Obj(parent, cls);
    o.real = real;
    return o;
  };
  const FunctionProto = protoOf("Function", Function.prototype), ArrayProto = protoOf("Array", Array.prototype), StringProto = protoOf("String", String.prototype);
  const NumberProto = protoOf("Number", Number.prototype), BooleanProto = protoOf("Boolean", Boolean.prototype), RegExpProto = protoOf("RegExp", RegExp.prototype);
  const errors = /* @__PURE__ */ new Map();
  const native = (name, length, call, real = null) => {
    const o = new Obj(FunctionProto, "Function");
    o.native = { name, length, call };
    o.real = real;
    return o;
  };
  const put = (o, list) => {
    for (const [name, call] of Object.entries(list)) {
      const r = o.real?.[name];
      o.hide(name, native(name, typeof r === "function" ? r.length : call.length, call, typeof r === "function" ? r : null));
    }
  };
  const ctor = (name, proto, real, call, statics = {}) => {
    const o = native(name, real.length, call, real);
    if (proto) {
      o.hide("prototype", proto);
      proto.hide("constructor", o);
    }
    put(o, statics);
    m.global.hide(name, o);
    return o;
  };
  const prims = (args) => args.map((v) => v instanceof Obj ? m.str(v) : v);
  const fnOf = (v) => v instanceof Obj && v.callable ? v : m.fail("TypeError", "not a function");
  const callback = (f, self) => {
    const g = fnOf(f);
    return (...a) => m.call(g, self, a);
  };
  const integer = (v, or) => v === void 0 ? or : Math.trunc(m.num(v)) || 0;
  const limits = /* @__PURE__ */ new Map();
  const guard = (re, s) => {
    let n = limits.get(re.source);
    if (n === void 0) {
      n = safeLength(re.source);
      limits.set(re.source, n);
    }
    if (s.length > n) bail("limit", "正则可能要匹配很久：/" + re.source.slice(0, 60) + "/");
    m.spend(1 + (s.length >> 6));
    return re;
  };
  const makeRegExp = (pattern, flags) => {
    let re;
    try {
      re = new RegExp(pattern, flags);
    } catch (e) {
      return m.fail("SyntaxError", String(e?.message));
    }
    return m.regexp(re);
  };
  const reOf = (v) => v instanceof Obj && v.re ? v.re : m.fail("TypeError", "not a RegExp");
  const matched = (r) => {
    if (!r) return null;
    const o = m.array([...r]);
    if (r.index !== void 0) {
      o.props.set("index", r.index);
      o.props.set("input", r.input);
      o.props.set("groups", void 0);
      if (r.groups) bail("other", "正则用到了命名分组");
    }
    return o;
  };
  put(ObjectProto, {
    hasOwnProperty: (self, [k]) => self instanceof Obj ? m.hasOwn(self, m.str(k)) : m.hasOwn(m.boxedOf(self), m.str(k)),
    propertyIsEnumerable: (self, [k]) => self instanceof Obj && m.keys(self).includes(m.str(k)),
    toString: (self) => {
      if (self === void 0) return "[object Undefined]";
      if (self === null) return "[object Null]";
      if (self instanceof TimeText) return bail("env", "用到了当前时间");
      return "[object " + (self instanceof Obj ? self.cls : m.boxedOf(self).cls) + "]";
    },
    valueOf: (self) => m.boxedOf(self),
    isPrototypeOf: (self, [v]) => {
      for (let p = v instanceof Obj ? v.proto : null; p; p = p.proto) if (p === self) return true;
      return false;
    }
  });
  const need = (v) => v instanceof Obj ? v : bail("other", "Object 的方法用在了不是对象的东西上");
  ctor("Object", ObjectProto, Object, (_s, [v]) => m.boxedOf(v), {
    keys: (_s, [o]) => m.array(m.keys(m.boxedOf(o))),
    values: (_s, [o]) => {
      const x = m.boxedOf(o);
      return m.array(m.keys(x).map((k) => m.get(x, k)));
    },
    entries: (_s, [o]) => {
      const x = m.boxedOf(o);
      return m.array(m.keys(x).map((k) => m.array([k, m.get(x, k)])));
    },
    fromEntries: (_s, [l]) => {
      const o = m.object();
      for (const e of m.iterate(l)) m.set(o, m.str(m.get(e, "0")), m.get(e, "1"));
      return o;
    },
    assign: (_s, [to, ...from2]) => {
      for (const f of from2) if (f instanceof Obj) for (const k of m.keys(f)) m.set(to, k, m.get(f, k));
      return to;
    },
    create: (_s, [p, more]) => more !== void 0 ? bail("other", "Object.create 带了属性描述") : new Obj(p === null ? null : need(p)),
    freeze: (_s, [o]) => {
      if (o instanceof Obj) {
        if (o.real) bail("other", "冻结了内置对象");
        o.frozen = true;
      }
      return o;
    },
    getPrototypeOf: (_s, [o]) => m.boxedOf(o).proto,
    is: (_s, [a, b]) => Object.is(a, b),
    hasOwn: (_s, [o, k]) => m.hasOwn(m.boxedOf(o), m.str(k))
  });
  put(FunctionProto, {
    call: (self, [that, ...args]) => m.call(self, that, args),
    apply: (self, [that, args]) => m.call(self, that, args === null || args === void 0 ? [] : Array.from(m.listOf(args))),
    bind: (self, [that, ...first]) => {
      const f = fnOf(self), o = native("", 0, (_s, args, isNew) => isNew ? bail("other", "用 new 调用了 bind 出来的函数") : m.call(f, that, [...first, ...args]));
      Object.defineProperties(o.native, { name: { get: () => "bound " + m.str(m.get(f, "name")) }, length: { get: () => Math.max(0, m.num(m.get(f, "length")) - first.length) } });
      o.bound = true;
      return o;
    },
    toString: (self) => {
      const f = fnOf(self);
      if (f.bound) return "function () { [native code] }";
      if (f.native) return "function " + f.native.name + "() { [native code] }";
      if (f.made) return "function anonymous(" + f.made.params + "\n) {\n" + f.made.code + "\n}";
      return f.closure.src ?? bail("other", "读了函数自己的文字");
    }
  });
  ctor("Function", FunctionProto, Function, (_s, args) => {
    const o = new Obj(FunctionProto, "Function"), list = args.map((a) => m.str(a));
    o.made = { code: list.pop() ?? "", params: list.join(",") };
    return o;
  });
  const own = (v) => {
    if (!(v instanceof Obj) || v.cls !== "Array" || !v.list) return bail("other", "改了不是数组的东西");
    if (v.frozen) return m.fail("TypeError", "Cannot modify a frozen array");
    m.spend(1 + (v.list.length >> 6));
    return v.list;
  };
  const read = (v) => {
    const l = m.listOf(v);
    m.spend(1 + (l.length >> 6));
    return l;
  };
  const joining = /* @__PURE__ */ new Set();
  const join = (v, sep) => {
    const l = read(v), o = v;
    if (joining.has(o)) return "";
    joining.add(o);
    try {
      if (l.length * sep.length > 2e7) bail("limit", "字符串太长");
      let out = "";
      for (let i = 0; i < l.length; i++) {
        const x = l[i];
        if (i) out += sep;
        if (x !== null && x !== void 0) out += m.str(x);
        if (!(i & 255)) m.text_(out);
      }
      m.spend(l.length);
      return m.text_(out);
    } finally {
      joining.delete(o);
    }
  };
  const each = (k) => (self, [f, that]) => {
    const g = callback(f, that), l = read(self), test = k !== "map" && k !== "forEach";
    const r = l[k]((x, i) => {
      const v = g(x, i, self);
      return test ? m.truthy(v) : v;
    });
    return Array.isArray(r) ? m.array(r) : r;
  };
  const fold = (k) => (self, args) => {
    const g = callback(args[0], void 0), l = read(self), step = (a, x, i) => g(a, x, i, self);
    return args.length > 1 ? l[k](step, args[1]) : l[k](step);
  };
  const iterator = () => new Obj(protoOf("Array Iterator", Object.getPrototypeOf([][Symbol.iterator]())), "Array Iterator");
  const flat2 = (l, depth) => l.flatMap((x) => x instanceof Obj && x.cls === "Array" && depth > 0 ? flat2(x.list, depth - 1) : [x]);
  put(ArrayProto, {
    push: (self, args) => {
      const l = own(self);
      for (const a of args) l.push(a);
      return l.length;
    },
    pop: (self) => own(self).pop(),
    shift: (self) => own(self).shift(),
    unshift: (self, args) => own(self).unshift(...args),
    reverse: (self) => {
      own(self).reverse();
      return self;
    },
    splice: (self, args) => {
      const l = own(self), n = args.slice(0, 2).map((x) => m.num(x));
      return m.array(args.length === 1 ? l.splice(n[0]) : args.length ? l.splice(n[0], n[1], ...args.slice(2)) : []);
    },
    fill: (self, [v, a, b]) => {
      own(self).fill(v, integer(a, 0), b === void 0 ? void 0 : integer(b, 0));
      return self;
    },
    sort: (self, [f]) => {
      const l = own(self);
      m.spend(l.length * 4);
      if (f !== void 0) {
        const g = callback(f, void 0);
        l.sort((a, b) => m.num(g(a, b)) || 0);
        return self;
      }
      if (l.length !== Object.keys(l).length || l.includes(void 0)) return bail("other", "排序的数组里有空位");
      const text = l.map((x) => ({ x, s: m.str(x) })).sort((a, b) => a.s < b.s ? -1 : a.s > b.s ? 1 : 0);
      text.forEach((p, i) => {
        l[i] = p.x;
      });
      return self;
    },
    slice: (self, [a, b]) => m.array(read(self).slice(integer(a, 0), b === void 0 ? void 0 : integer(b, 0))),
    concat: (self, args) => {
      const out = read(self).slice();
      for (const a of args) {
        if (a instanceof Obj && a.cls === "Array") {
          const at2 = out.length;
          out.length = at2 + a.list.length;
          a.list.forEach((v, i) => {
            out[at2 + i] = v;
          });
        } else out.push(a);
      }
      return m.array(out);
    },
    join: (self, [s]) => join(self, s === void 0 ? "," : m.str(s)),
    toString: (self) => self instanceof Obj && self.list ? join(self, ",") : bail("other", "数组的方法用在了不是数组的东西上"),
    indexOf: (self, [v, from2]) => {
      const l = read(self);
      m.spend(l.length >> 3);
      return l.indexOf(v, integer(from2, 0));
    },
    lastIndexOf: (self, args) => args.length > 1 ? read(self).lastIndexOf(args[0], integer(args[1], 0)) : read(self).lastIndexOf(args[0]),
    includes: (self, [v, from2]) => {
      const l = read(self);
      m.spend(l.length >> 3);
      return l.includes(v, integer(from2, 0));
    },
    at: (self, [i]) => read(self).at(integer(i, 0)),
    flat: (self, [d]) => m.array(flat2(read(self), integer(d, 1))),
    entries: iterator,
    keys: iterator,
    values: iterator,
    map: each("map"),
    filter: each("filter"),
    forEach: each("forEach"),
    some: each("some"),
    every: each("every"),
    find: each("find"),
    findIndex: each("findIndex"),
    findLast: each("findLast"),
    findLastIndex: each("findLastIndex"),
    reduce: fold("reduce"),
    reduceRight: fold("reduceRight")
  });
  const newArray = (_s, args) => {
    if (args.length !== 1 || typeof args[0] !== "number") return m.array(args);
    const n = args[0];
    if (!Number.isInteger(n) || n < 0 || n > 4294967295) return m.fail("RangeError", "Invalid array length");
    return n > 5e6 ? bail("limit", "数组太长") : m.array(new Array(n));
  };
  const from = (_s, [v, f]) => {
    const l = v instanceof Obj && !v.list ? Array.from({ length: integer(m.get(v, "length"), 0) }, (_x, i) => m.get(v, String(i))) : m.iterate(v);
    return m.array(f === void 0 ? l : l.map((x, i) => callback(f, void 0)(x, i)));
  };
  ctor("Array", ArrayProto, Array, newArray, { isArray: (_s, [v]) => v instanceof Obj && v.cls === "Array", from, of: (_s, args) => m.array(args) });
  const TypedProto = protoOf("Uint8Array", Object.getPrototypeOf(Uint8Array.prototype)), BytesProto = protoOf("Uint8Array", Uint8Array.prototype, TypedProto);
  const bytes = (l) => {
    const o = new Obj(BytesProto, "Uint8Array");
    o.list = l.map((x) => m.num(x) & 255);
    m.spend(l.length);
    return o;
  };
  ctor("Uint8Array", BytesProto, Uint8Array, (_s, [v], isNew) => !isNew ? m.fail("TypeError", "Constructor Uint8Array requires 'new'") : bytes(typeof v === "number" ? m.array(new Array(v)).list.fill(0) : v === void 0 ? [] : m.iterate(v)), {
    from: (s, args) => bytes(from(s, args).list)
  });
  const DecoderProto = protoOf("TextDecoder", TextDecoder.prototype);
  ctor("TextDecoder", DecoderProto, TextDecoder, (_s, [label]) => label === void 0 || /^utf-?8$/i.test(m.str(label)) ? new Obj(DecoderProto, "TextDecoder") : bail("other", "没有实现的编码：" + m.str(label)));
  put(DecoderProto, { decode: (_s, [v]) => m.text_(new TextDecoder().decode(Uint8Array.from(v instanceof Obj && v.cls === "Uint8Array" ? v.list : bail("other", "TextDecoder 解的不是字节")))) });
  const textOf = (v) => v === null || v === void 0 ? m.fail("TypeError", "String.prototype method called on null or undefined") : m.str(v);
  const strings = {};
  for (const k of [
    "charAt",
    "charCodeAt",
    "codePointAt",
    "at",
    "indexOf",
    "lastIndexOf",
    "includes",
    "startsWith",
    "endsWith",
    "slice",
    "substring",
    "substr",
    "toLowerCase",
    "toUpperCase",
    "trim",
    "trimStart",
    "trimEnd",
    "normalize",
    "anchor",
    "big",
    "blink",
    "bold",
    "fixed",
    "fontcolor",
    "fontsize",
    "italics",
    "link",
    "small",
    "strike",
    "sub",
    "sup"
  ]) {
    strings[k] = (self, args) => {
      if (args[0] instanceof Obj && args[0].re && k !== "charAt") return m.fail("TypeError", "First argument must not be a regular expression");
      const s = textOf(self);
      if (/ndexOf|includes|trim|normal|Case/.test(k)) m.spend(s.length >> 6);
      return m.text_(s[k](...prims(args)));
    };
  }
  const grown = (s, n) => {
    if (s.length * n > 2e7) bail("limit", "字符串太长");
  };
  const swap = (all) => (self, [a, b]) => {
    const s = textOf(self), re = a instanceof Obj && a.re ? guard(a.re, s) : null, what = re ?? m.str(a);
    let size = 0;
    const count = (x) => {
      size += x.length;
      if (size > 2e7) bail("limit", "字符串太长");
      return x;
    };
    m.spend(s.length >> 6);
    if (b instanceof Obj && b.callable) return m.text_(s[all ? "replaceAll" : "replace"](what, (...x) => {
      if (typeof x[x.length - 1] === "object") bail("other", "正则用到了命名分组");
      return count(m.str(m.call(b, void 0, x)));
    }));
    const to = m.str(b);
    if (to.length > 1e3 && (all || re?.global)) grown(to, (re ? s.match(re) ?? [] : s.split(what)).length + 1);
    return m.text_(s[all ? "replaceAll" : "replace"](what, to));
  };
  put(StringProto, {
    ...strings,
    toString: (self) => typeof self === "string" ? self : self instanceof Obj && typeof self.boxed?.v === "string" ? self.boxed.v : m.fail("TypeError", "not a string"),
    valueOf: (self) => typeof self === "string" ? self : self instanceof Obj && typeof self.boxed?.v === "string" ? self.boxed.v : m.fail("TypeError", "not a string"),
    concat: (self, args) => m.text_(textOf(self).concat(...args.map((a) => m.str(a)))),
    repeat: (self, [n]) => {
      const s = textOf(self), k = integer(n, 0);
      grown(s || " ", k);
      return m.text_(s.repeat(k));
    },
    padStart: (self, [n, p]) => {
      grown(" ", integer(n, 0));
      return textOf(self).padStart(integer(n, 0), p === void 0 ? " " : m.str(p));
    },
    padEnd: (self, [n, p]) => {
      grown(" ", integer(n, 0));
      return textOf(self).padEnd(integer(n, 0), p === void 0 ? " " : m.str(p));
    },
    split: (self, [sep, max]) => {
      const s = textOf(self), n = max === void 0 ? void 0 : integer(max, 0);
      m.spend(s.length >> 4);
      return m.array(sep === void 0 ? [s] : s.split(sep instanceof Obj && sep.re ? guard(sep.re, s) : m.str(sep), n));
    },
    replace: swap(false),
    replaceAll: swap(true),
    match: (self, [r]) => {
      const s = textOf(self);
      return matched(s.match(guard(r instanceof Obj && r.re ? r.re : new RegExp(r === void 0 ? "" : m.str(r)), s)));
    },
    search: (self, [r]) => {
      const s = textOf(self);
      return s.search(guard(r instanceof Obj && r.re ? r.re : new RegExp(r === void 0 ? "" : m.str(r)), s));
    }
  });
  const wrap = (v, isNew) => isNew ? m.boxedOf(v) : v;
  ctor("String", StringProto, String, (_s, args, isNew) => wrap(args.length ? m.str(args[0]) : "", isNew), {
    fromCharCode: (_s, args) => {
      let out = "";
      for (const a of args) out += String.fromCharCode(m.num(a));
      m.spend(args.length);
      return m.text_(out);
    },
    fromCodePoint: (_s, args) => {
      let out = "";
      for (const a of args) out += String.fromCodePoint(m.num(a));
      m.spend(args.length);
      return m.text_(out);
    }
  });
  const numberOf = (v) => typeof v === "number" ? v : v instanceof Obj && typeof v.boxed?.v === "number" ? v.boxed.v : m.fail("TypeError", "not a number");
  put(NumberProto, {
    toString: (self, [r]) => numberOf(self).toString(r === void 0 ? 10 : m.num(r)),
    toFixed: (self, [d]) => numberOf(self).toFixed(integer(d, 0)),
    toPrecision: (self, [d]) => d === void 0 ? String(numberOf(self)) : numberOf(self).toPrecision(m.num(d)),
    valueOf: (self) => numberOf(self)
  });
  const parses = {
    parseInt: (_s, [v, r]) => parseInt(m.str(v), r === void 0 ? void 0 : m.num(r)),
    parseFloat: (_s, [v]) => parseFloat(m.str(v))
  };
  const Num = ctor("Number", NumberProto, Number, (_s, args, isNew) => wrap(args.length ? m.num(args[0]) : 0, isNew), {
    ...parses,
    isInteger: (_s, [v]) => Number.isInteger(v),
    isSafeInteger: (_s, [v]) => Number.isSafeInteger(v),
    isNaN: (_s, [v]) => Number.isNaN(v),
    isFinite: (_s, [v]) => Number.isFinite(v)
  });
  for (const k of ["MAX_SAFE_INTEGER", "MIN_SAFE_INTEGER", "MAX_VALUE", "MIN_VALUE", "EPSILON", "POSITIVE_INFINITY", "NEGATIVE_INFINITY", "NaN"]) Num.hide(k, Number[k]);
  const booleanOf = (v) => typeof v === "boolean" ? v : v instanceof Obj && typeof v.boxed?.v === "boolean" ? v.boxed.v : m.fail("TypeError", "not a boolean");
  put(BooleanProto, { toString: (self) => String(booleanOf(self)), valueOf: (self) => booleanOf(self) });
  ctor("Boolean", BooleanProto, Boolean, (_s, [v], isNew) => wrap(m.truthy(v), isNew));
  const MathObj = protoOf("Math", Math);
  const maths = { random: () => bail("env", "用到了随机数") };
  for (const k of ["abs", "ceil", "floor", "round", "trunc", "sign", "min", "max", "pow", "sqrt", "cbrt", "imul", "clz32", "fround", "log", "log2", "log10", "exp", "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "hypot"]) {
    maths[k] = (_s, args) => Math[k](...args.map((a) => m.num(a)));
  }
  put(MathObj, maths);
  for (const k of ["PI", "E", "LN2", "LN10", "LOG2E", "LOG10E", "SQRT2", "SQRT1_2"]) MathObj.hide(k, Math[k]);
  m.global.hide("Math", MathObj);
  put(RegExpProto, {
    test: (self, [s]) => {
      const x = m.str(s);
      return guard(reOf(self), x).test(x);
    },
    exec: (self, [s]) => {
      const x = m.str(s);
      return matched(guard(reOf(self), x).exec(x));
    },
    toString: (self) => String(reOf(self))
  });
  ctor("RegExp", RegExpProto, RegExp, (_s, [p, f]) => p instanceof Obj && p.re ? makeRegExp(p.re.source, f === void 0 ? p.re.flags : m.str(f)) : makeRegExp(p === void 0 ? "" : m.str(p), f === void 0 ? "" : m.str(f)));
  for (const C of [Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError]) {
    const p = protoOf("Error", C.prototype, C === Error ? ObjectProto : errors.get("Error"));
    errors.set(C.name, p);
    p.hide("name", C.name);
    p.hide("message", "");
    ctor(C.name, p, C, (_s, [v]) => v === void 0 ? new Obj(p, "Error") : m.error(C.name, m.str(v)));
  }
  put(errors.get("Error"), { toString: (self) => {
    const n = m.str(m.get(self, "name")), t = m.str(m.get(self, "message"));
    return !t ? n : !n ? t : n + ": " + t;
  } });
  const inward = (v) => {
    m.spend();
    if (Array.isArray(v)) return m.array(v.map(inward));
    if (v && typeof v === "object") {
      const o = m.object();
      for (const k of Object.keys(v)) o.props.set(k, inward(v[k]));
      return o;
    }
    return v;
  };
  const outward = (v, depth = 0) => {
    m.spend();
    if (depth > 200) bail("other", "JSON 嵌套太深");
    if (!(v instanceof Obj)) return v;
    if (v.callable) return void 0;
    if (v.boxed) return v.boxed.v;
    if (v.cls === "Array") return Array.from(v.list, (x) => outward(x, depth + 1));
    if (v.cls !== "Object" || v.props.has("toJSON")) return bail("other", "JSON.stringify 用在了不认识的对象上");
    return Object.fromEntries(m.keys(v).map((k) => [k, outward(m.get(v, k), depth + 1)]));
  };
  const JsonObj = protoOf("JSON", JSON);
  put(JsonObj, {
    parse: (_s, [s, f]) => f !== void 0 ? bail("other", "JSON.parse 带了回调") : inward(JSON.parse(m.str(s))),
    stringify: (_s, [v, f, n]) => f !== void 0 && f !== null ? bail("other", "JSON.stringify 带了回调") : m.text_(JSON.stringify(outward(v), null, n instanceof Obj ? m.str(n) : n) ?? "") || void 0
  });
  m.global.hide("JSON", JsonObj);
  const DateProto = protoOf("Date", Date.prototype);
  ctor("Date", DateProto, Date, (_s, _a, isNew) => isNew ? bail("env", "用到了时间") : new TimeText("", ""), { now: () => bail("env", "用到了当前时间") });
  const evalFn = native("eval", 1, () => bail("other", "间接调用了 eval"));
  const globals = {
    ...parses,
    isNaN: (_s, [v]) => isNaN(m.num(v)),
    isFinite: (_s, [v]) => isFinite(m.num(v)),
    escape: (_s, [v]) => m.text_(escape(m.str(v))),
    unescape: (_s, [v]) => m.text_(unescape(m.str(v))),
    encodeURIComponent: (_s, [v]) => m.text_(encodeURIComponent(m.str(v))),
    decodeURIComponent: (_s, [v]) => m.text_(decodeURIComponent(m.str(v))),
    encodeURI: (_s, [v]) => m.text_(encodeURI(m.str(v))),
    decodeURI: (_s, [v]) => m.text_(decodeURI(m.str(v))),
    atob: (_s, [v]) => m.text_(atob(m.str(v))),
    btoa: (_s, [v]) => m.text_(btoa(m.str(v)))
  };
  for (const [name, call] of Object.entries(globals)) m.global.hide(name, native(name, name === "parseInt" ? 2 : 1, call));
  m.global.hide("eval", evalFn);
  m.global.hide("NaN", NaN);
  m.global.hide("Infinity", Infinity);
  for (const k of ["window", "self", "globalThis"]) m.global.hide(k, m.global);
  m.global.proto = ObjectProto;
  return { ObjectProto, FunctionProto, ArrayProto, StringProto, NumberProto, BooleanProto, RegExpProto, evalFn, makeRegExp, errorProto: (n) => errors.get(n) ?? errors.get("Error") };
}
class HandOver {
  constructor(kind, code, node, direct, params) {
    this.kind = kind;
    this.code = code;
    this.node = node;
    this.direct = direct;
    this.params = params;
  }
}
const SUM = "__ob_sum__";
const isIndex$1 = (k) => /^(?:0|[1-9]\d{0,9})$/.test(k);
const MAX_LIST = 5e6;
class Interp {
  global;
  root;
  b;
  /** 写过的全局名字；内置对象被改过没有 */
  globalsWritten = /* @__PURE__ */ new Set();
  builtinsTouched = false;
  steps = 0;
  depth = 0;
  maxSteps;
  deadline;
  maxChars;
  setup = true;
  infos = /* @__PURE__ */ new WeakMap();
  texts = /* @__PURE__ */ new WeakMap();
  compiled = /* @__PURE__ */ new Map();
  /** 正在解释的这份代码的文字：函数的 toString 要用；改写过、对不上的给 null */
  text = null;
  constructor(limits = {}) {
    this.maxSteps = limits.steps ?? 3e7;
    this.deadline = Date.now() + (limits.ms ?? 4e3);
    this.maxChars = limits.chars ?? 2e7;
    this.global = new Obj(null, "Window");
    this.b = installBuiltins(this);
    this.root = new Env2(null);
    this.setup = false;
  }
  /**
   * 脚本别处改写过的内置功能（window.atob = …、String.prototype.split = …）：不能再当内置的算，用到就放弃。
   * path 从全局对象开始：["atob"]、["String", "prototype", "split"]
   */
  forbid(path) {
    let o = this.global;
    for (const k of path.slice(0, -1)) o = o instanceof Obj ? o.props.get(k) : void 0;
    if (o instanceof Obj) (o.blocked ??= /* @__PURE__ */ new Set()).add(path[path.length - 1]);
  }
  /** 记 n 步；到了上限就放弃 */
  spend(n = 1) {
    const was = this.steps;
    this.steps += n;
    if (this.steps > this.maxSteps) bail("limit", "算的步数太多");
    if (was >> 12 !== this.steps >> 12 && Date.now() > this.deadline) bail("limit", "算的时间太长");
  }
  /** 字符串长度的上限；长字符串上的操作按长度记步数 */
  text_(s) {
    if (s.length > this.maxChars) bail("limit", "字符串太长");
    if (s.length > 256) this.spend(s.length >> 8);
    return s;
  }
  // ---- 对象 ----
  object() {
    return new Obj(this.b.ObjectProto);
  }
  array(list) {
    if (list.length > MAX_LIST) bail("limit", "数组太长");
    this.spend(1 + (list.length >> 4));
    const o = new Obj(this.b.ArrayProto, "Array");
    o.list = list;
    return o;
  }
  regexp(re) {
    const o = new Obj(this.b.RegExpProto, "RegExp");
    o.re = re;
    return o;
  }
  error(name, message) {
    const o = new Obj(this.b.errorProto(name), "Error");
    o.hide("message", message);
    return o;
  }
  fail(name, message) {
    throw new Thrown(this.error(name, message));
  }
  closure(node, env, src = this.sourceOf(node)) {
    if (node.async || node.generator) bail("other", "用到了 async / 生成器函数");
    const o = new Obj(this.b.FunctionProto, "Function");
    const strict = env.strict || libExports.isBlockStatement(node.body) && node.body.directives.some((d) => d.value.value === "use strict");
    o.closure = { node, env, strict, src };
    return o;
  }
  /** 半路解析出来的代码（Function(…)、eval(…) 里的）先记在 texts，其余按下标从这份代码里取 */
  sourceOf(n) {
    return this.texts.get(n) ?? (this.text !== null && n.start != null && n.end != null ? this.text.slice(n.start, n.end) : null);
  }
  get(o, key) {
    if (o === null || o === void 0) return this.fail("TypeError", `Cannot read properties of ${o} (reading '${key}')`);
    if (typeof o === "string") return key === "length" ? o.length : isIndex$1(key) ? o[Number(key)] : this.lookup(this.b.StringProto, key);
    if (typeof o === "number") return this.lookup(this.b.NumberProto, key);
    if (typeof o === "boolean") return this.lookup(this.b.BooleanProto, key);
    if (o instanceof TimeText) return isIndex$1(key) ? o.at(Number(key)) : bail("env", "用到了当前时间");
    if (o.list) {
      if (key === "length") return o.list.length;
      if (isIndex$1(key)) return o.list[Number(key)];
    }
    if (o.cls === "Error" && key === "stack") return bail("env", "读了报错的调用栈");
    if (o.boxed && typeof o.boxed.v === "string") {
      if (key === "length") return o.boxed.v.length;
      if (isIndex$1(key)) return o.boxed.v[Number(key)];
    }
    if (o.re) {
      if (key === "lastIndex") return o.re.lastIndex;
      if (key === "source" || key === "flags" || key === "global" || key === "ignoreCase" || key === "multiline" || key === "sticky" || key === "unicode") return o.re[key];
    }
    return this.lookup(o, key);
  }
  lookup(from, key) {
    for (let p = from; p; p = p.proto) {
      if (p.blocked?.has(key)) return bail("other", "脚本改写了内置的 " + key);
      if (p.props.has(key)) return p.props.get(key);
      if (p.callable) {
        const own = this.functionProp(p, key);
        if (own) return own.v;
      }
      if (p === this.global) return bail("env", "用到了页面环境：" + key);
      if (p.real && Object.prototype.hasOwnProperty.call(p.real, key)) return bail("other", "用到了没有实现的内置功能：" + key);
    }
    return void 0;
  }
  functionProp(f, key) {
    if (key !== "prototype" && key !== "length" && key !== "name") return null;
    if (f.native) return key === "length" ? { v: f.native.length } : key === "name" ? { v: f.native.name } : null;
    if (f.made) return bail("other", "读了 Function(…) 造出的函数的 " + key);
    const n = f.closure.node;
    if (key === "prototype") {
      if (libExports.isArrowFunctionExpression(n) || libExports.isObjectMethod(n)) return { v: void 0 };
      const p = this.object();
      p.hide("constructor", f);
      f.hide("prototype", p);
      return { v: p };
    }
    if (key === "length") {
      const i = n.params.findIndex((x) => libExports.isAssignmentPattern(x) || libExports.isRestElement(x));
      return { v: i < 0 ? n.params.length : i };
    }
    const id2 = n.id;
    return id2 ? { v: id2.name } : bail("other", "读了匿名函数的名字");
  }
  has(o, key) {
    if (o instanceof TimeText) return bail("env", "用到了当前时间");
    for (let p = o; p; p = p.proto) if (this.hasOwn(p, key)) return true;
    return false;
  }
  hasOwn(o, key) {
    if (o.props.has(key)) return true;
    if (o.list && (key === "length" || isIndex$1(key) && Number(key) in o.list)) return true;
    if (o.boxed && typeof o.boxed.v === "string" && (key === "length" || isIndex$1(key) && Number(key) < o.boxed.v.length)) return true;
    if (o.re && key === "lastIndex") return true;
    if (o.callable && (key === "length" || key === "name" || key === "prototype")) return bail("other", "查了函数的 " + key);
    if (o === this.global) return bail("env", "用到了页面环境：" + key);
    if (o.real && Object.prototype.hasOwnProperty.call(o.real, key)) return bail("other", "用到了没有实现的内置功能：" + key);
    return false;
  }
  set(o, key, v) {
    if (o === null || o === void 0) this.fail("TypeError", `Cannot set properties of ${o} (setting '${key}')`);
    if (!(o instanceof Obj)) return;
    if (o instanceof TimeText) bail("env", "用到了当前时间");
    if (o.frozen) bail("other", "改了冻结的对象");
    if (o.real && !this.setup) this.builtinsTouched = true;
    if (o === this.global) this.globalsWritten.add(key);
    if (o.list) {
      if (o.cls === "Arguments") bail("other", "改了 arguments");
      if (isIndex$1(key)) {
        const i = Number(key);
        if (i > MAX_LIST) bail("limit", "数组太长");
        if (o.cls === "Uint8Array") {
          if (i < o.list.length) o.list[i] = this.num(v) & 255;
        } else o.list[i] = v;
        return;
      }
      if (key === "length") {
        const n = this.num(v);
        if (o.cls !== "Array" || !Number.isInteger(n) || n < 0 || n > MAX_LIST) bail("other", "改了 length");
        o.list.length = n;
        return;
      }
    }
    if (o.re && key === "lastIndex") {
      o.re.lastIndex = this.num(v);
      return;
    }
    if (key === "__proto__") bail("other", "改了原型");
    if (o.callable && (key === "name" || key === "length")) return;
    if (!o.props.has(key) && o.props.size > MAX_LIST) bail("limit", "对象太大");
    o.props.set(key, v);
  }
  /** 自己的、可枚举的属性名，顺序和浏览器一样：整数在前、从小到大，其余按加进去的先后 */
  keys(o) {
    if (o === this.global) bail("env", "列了全局对象的属性");
    const ints = [], rest = [];
    if (o.list) for (const i in o.list) ints.push(i);
    if (o.boxed && typeof o.boxed.v === "string") for (let i = 0; i < o.boxed.v.length; i++) ints.push(String(i));
    const extra = [];
    for (const k of o.props.keys()) if (!o.hidden?.has(k)) (isIndex$1(k) ? extra : rest).push(k);
    this.spend(ints.length + extra.length + rest.length);
    return [...ints, ...extra.sort((a, b) => Number(a) - Number(b)), ...rest];
  }
  // ---- 转换 ----
  primitive(v, hint) {
    if (!(v instanceof Obj)) return v;
    if (v instanceof TimeText) return bail("env", "用到了当前时间");
    for (const k of hint === "string" ? ["toString", "valueOf"] : ["valueOf", "toString"]) {
      const f = this.get(v, k);
      if (f instanceof Obj && f.callable) {
        const r = this.call(f, v, []);
        if (!(r instanceof Obj)) return r;
        if (r instanceof TimeText) return bail("env", "用到了当前时间");
      }
    }
    return this.fail("TypeError", "Cannot convert object to primitive value");
  }
  str(v) {
    return typeof v === "string" ? v : String(this.primitive(v, "string"));
  }
  num(v) {
    return typeof v === "number" ? v : Number(this.primitive(v, "number"));
  }
  truthy(v) {
    return v instanceof Obj ? true : !!v;
  }
  /** 当数组用：数组、arguments；字符串拆成一个个字符 */
  listOf(v) {
    if (typeof v === "string") {
      this.spend(v.length);
      return v.split("");
    }
    return v instanceof Obj && v.list ? v.list : bail("other", "数组的方法用在了不是数组的东西上");
  }
  /** for…of、展开、Array.from 用的 */
  iterate(v) {
    if (typeof v === "string") {
      this.spend(v.length);
      return [...v];
    }
    return v instanceof Obj && v.list ? Array.from(v.list) : bail("other", "遍历了不认识的东西");
  }
  binary(op, a, b) {
    if (op === "===" || op === "!==") return a === b === (op === "===");
    if (op === "+") {
      if (typeof a === "string" && typeof b === "string") return this.text_(a + b);
      if (typeof a === "number" && typeof b === "number") return a + b;
      if (a instanceof TimeText || b instanceof TimeText) return a instanceof TimeText ? b instanceof TimeText ? bail("env", "用到了当前时间") : new TimeText(a.before, a.after + this.str(b)) : new TimeText(this.str(a) + b.before, b.after);
      const x = this.primitive(a, "number"), y = this.primitive(b, "number");
      return typeof x === "string" || typeof y === "string" ? this.text_(String(x) + String(y)) : Number(x) + Number(y);
    }
    switch (op) {
      case "-":
        return this.num(a) - this.num(b);
      case "*":
        return this.num(a) * this.num(b);
      case "/":
        return this.num(a) / this.num(b);
      case "%":
        return this.num(a) % this.num(b);
      case "**":
        return this.num(a) ** this.num(b);
      case "|":
        return this.num(a) | this.num(b);
      case "&":
        return this.num(a) & this.num(b);
      case "^":
        return this.num(a) ^ this.num(b);
      case "<<":
        return this.num(a) << this.num(b);
      case ">>":
        return this.num(a) >> this.num(b);
      case ">>>":
        return this.num(a) >>> this.num(b);
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const x = this.primitive(a, "number"), y = this.primitive(b, "number");
        return op === "<" ? x < y : op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
      }
      case "==":
      case "!=": {
        let same;
        if (a instanceof Obj && b instanceof Obj) same = a === b;
        else if (a === null || a === void 0 || b === null || b === void 0) same = (a === null || a === void 0) && (b === null || b === void 0);
        else same = this.primitive(a, "number") == this.primitive(b, "number");
        return same === (op === "==");
      }
      case "in":
        return b instanceof Obj ? this.has(b, this.str(a)) : this.fail("TypeError", "Cannot use 'in' operator");
      case "instanceof": {
        if (!(b instanceof Obj) || !b.callable) return this.fail("TypeError", "Right-hand side of 'instanceof' is not callable");
        const p = this.get(b, "prototype");
        for (let x = a instanceof Obj ? a.proto : null; x; x = x.proto) if (x === p) return true;
        return false;
      }
      default:
        return bail("other", "没有实现的运算符：" + op);
    }
  }
  // ---- 名字 ----
  find(name, env) {
    for (let e = env; e; e = e.parent) {
      const s = e.vars.get(name);
      if (s) return s;
      if (e.resolve) {
        const r = e.resolve(name);
        if (r) {
          const slot = { v: r.v, ready: true, fixed: true };
          e.vars.set(name, slot);
          return slot;
        }
      }
    }
    return null;
  }
  read(name, env) {
    const s = this.find(name, env);
    if (s) return s.ready ? s.v : this.fail("ReferenceError", `Cannot access '${name}' before initialization`);
    if (name === "undefined") return void 0;
    if (name === "arguments") return this.argumentsOf(env);
    if (this.global.blocked?.has(name)) return bail("other", "脚本改写了内置的 " + name);
    return this.global.props.has(name) ? this.global.props.get(name) : LANGUAGE_GLOBALS.has(name) ? bail("other", "用到了没有实现的内置功能：" + name) : bail("env", "用到了页面环境：" + name);
  }
  argumentsOf(env) {
    for (let e = env; e; e = e.parent) {
      if (!e.fn) continue;
      const n = e.fn.callee.closure.node, names = new Set(n.params.flatMap((p) => Object.keys(libExports.getBindingIdentifiers(p))));
      let written = n.params.some((p) => !libExports.isIdentifier(p));
      libExports.traverseFast(n.body, (x) => {
        const target = libExports.isAssignmentExpression(x) ? x.left : libExports.isUpdateExpression(x) ? x.argument : null;
        if (target && libExports.isIdentifier(target) && names.has(target.name)) written = true;
      });
      if (written) return bail("other", "函数改了形参，又用到 arguments");
      const o = new Obj(this.b.ObjectProto, "Arguments");
      o.list = e.fn.args.slice();
      o.hide("callee", e.fn.callee);
      e.declare("arguments", o);
      return o;
    }
    return bail("env", "用到了页面环境：arguments");
  }
  write(name, v, env) {
    const s = this.find(name, env);
    if (s) {
      if (!s.ready) this.fail("ReferenceError", `Cannot access '${name}' before initialization`);
      if (s.fixed) bail("other", "给常量或外面的变量 " + name + " 赋值");
      s.v = v;
      return;
    }
    if (env.strict && !this.global.props.has(name)) this.fail("ReferenceError", name + " is not defined");
    if (name === "undefined" || name === "NaN" || name === "Infinity") return;
    if (this.global.hidden?.has(name)) this.builtinsTouched = true;
    this.set(this.global, name, v);
  }
  // ---- 调用 ----
  call(f, self, args) {
    if (!(f instanceof Obj) || !f.callable) return this.fail("TypeError", "not a function");
    this.spend();
    if (f === this.b.evalFn) {
      if (typeof args[0] !== "string") return args[0];
      return bail("other", "间接调用了 eval");
    }
    if (f.native) return this.guard(() => f.native.call(self, args, false));
    if (f.made) f.closure ??= this.compile(f.made.params, f.made.code);
    return this.invoke(f, self, args);
  }
  construct(f, args) {
    if (!(f instanceof Obj) || !f.callable) return this.fail("TypeError", "not a constructor");
    this.spend();
    if (f.native) return this.guard(() => f.native.call(void 0, args, true));
    if (f.made || libExports.isArrowFunctionExpression(f.closure.node) || libExports.isObjectMethod(f.closure.node)) return bail("other", "用 new 调用了不认识的函数");
    const p = this.get(f, "prototype"), o = new Obj(p instanceof Obj ? p : this.b.ObjectProto);
    const r = this.invoke(f, o, args);
    return r instanceof Obj ? r : o;
  }
  /** 内置函数里真正的引擎抛的错（normalize 的参数不对、decodeURIComponent 解不了）变成被解释的代码的异常 */
  guard(run) {
    try {
      return run();
    } catch (e) {
      if (e instanceof Bail2 || e instanceof Thrown || e instanceof HandOver || !(e instanceof Error)) throw e;
      if (/call stack/i.test(e.message)) return bail("limit", "嵌套太深");
      return this.fail(e.name, e.message);
    }
  }
  invoke(f, self, args) {
    const c = f.closure, n = c.node, arrow = libExports.isArrowFunctionExpression(n);
    if (++this.depth > 300) {
      this.depth = 0;
      bail("limit", "调用层数太多");
    }
    const env = new Env2(c.env, c.strict);
    if (!arrow) env.fn = { self: c.strict || self instanceof TimeText || self instanceof Obj ? self : self === void 0 || self === null ? this.global : this.box(self), args, callee: f };
    if (libExports.isFunctionExpression(n) && n.id) {
      const outer = new Env2(c.env, c.strict);
      outer.declare(n.id.name, f, true, true);
      env.parent = outer;
    }
    n.params.forEach((p, i) => {
      if (libExports.isRestElement(p)) this.bind(p.argument, this.array(args.slice(i)), env, "param");
      else this.bind(p, args[i], env, "param");
    });
    let out;
    if (libExports.isBlockStatement(n.body)) {
      this.hoist(n.body, env);
      const d = this.block(n.body.body, env);
      out = d?.t === "return" ? d.v : void 0;
    } else out = this.ev(n.body, env);
    this.depth--;
    return out;
  }
  /** Function("a", "b", "return a + b") 造出的函数：在全局作用域里 */
  compile(params, code) {
    const key = code.length < 200 ? params + "\n" + code : null, had = key !== null ? this.compiled.get(key) : void 0;
    if (had) return had;
    const src = "(function anonymous(" + params + "\n) {\n" + code + "\n})";
    const e = this.parse(src).program.body[0];
    const fn = libExports.isExpressionStatement(e) ? libExports.isParenthesizedExpression(e.expression) ? e.expression.expression : e.expression : null;
    if (!libExports.isFunctionExpression(fn)) return bail("other", "Function(…) 的内容解析不了");
    this.remember(fn, src);
    const made = { node: fn, env: new Env2(this.root, false), strict: fn.body.directives.some((d) => d.value.value === "use strict"), src: src.slice(1, -1) };
    if (key !== null) this.compiled.set(key, made);
    return made;
  }
  parse(code) {
    try {
      return parseCode(code, { sourceType: "script" });
    } catch (e) {
      return /call stack/i.test(String(e?.message)) ? bail("limit", "嵌套太深") : this.fail("SyntaxError", String(e?.message));
    }
  }
  /** 记下每个函数的文字（toString 用） */
  remember(root, src) {
    libExports.traverseFast(root, (x) => {
      if (libExports.isFunction(x) && x.start != null && x.end != null) this.texts.set(x, src.slice(x.start, x.end));
    });
  }
  // ---- 语句 ----
  /**
   * 从头逐句执行一份程序。走到要执行一段文字的地方抛 HandOver，算不下去抛 Bail；onStatement 在每一句之前调用。
   * text：这份代码的文字，改写过（long-sums.ts）的给 null
   */
  run(program, text, onStatement) {
    this.text = text;
    this.root.strict = program.directives.some((d) => d.value.value === "use strict");
    this.hoist(program, this.root, true);
    program.body.forEach((s, i) => {
      onStatement?.(i);
      const d = this.exec(s, this.root);
      if (d) bail("other", "脚本最外层有 " + d.t);
    });
  }
  /** 算一个表达式（env 由 unpack.ts 按脚本里的绑定准备）；text 是它所在代码的文字 */
  evaluate(n, env, text) {
    this.text = text;
    return this.ev(n, env);
  }
  infoOf(body) {
    let info = this.infos.get(body);
    if (info) return info;
    const vars = /* @__PURE__ */ new Set(), fns = [];
    const walk2 = (n) => {
      if (!n) return;
      if (libExports.isFunctionDeclaration(n)) {
        fns.push(n);
        return;
      }
      if (libExports.isExpression(n)) return;
      if (libExports.isVariableDeclaration(n)) {
        if (n.kind === "var") for (const k of Object.keys(libExports.getBindingIdentifiers(n))) vars.add(k);
        return;
      }
      for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
        const c = n[k];
        if (Array.isArray(c)) c.forEach(walk2);
        else walk2(c);
      }
    };
    for (const s of body.body) walk2(s);
    info = { vars: [...vars], fns };
    this.infos.set(body, info);
    return info;
  }
  /** var 和函数声明提到最前面；block 里的 let / const 由 block() 处理 */
  hoist(body, env, top = false) {
    const { vars, fns } = this.infoOf(body);
    const put = (name, v, keep) => {
      if (top) {
        if (!keep || !this.global.props.has(name)) {
          if (this.global.hidden?.has(name)) this.builtinsTouched = true;
          this.set(this.global, name, v);
        }
      } else if (!keep || !env.vars.has(name)) env.declare(name, v);
    };
    for (const v of vars) put(v, void 0, true);
    const direct = new Set(body.body);
    for (const f of fns) if (f.id) put(f.id.name, direct.has(f) ? this.closure(f, env) : void 0, !direct.has(f));
  }
  block(list, env, nested = false) {
    let own = env;
    if (list.some((s) => libExports.isClassDeclaration(s) || libExports.isVariableDeclaration(s) && s.kind !== "var" || nested && libExports.isFunctionDeclaration(s))) {
      if (nested) own = new Env2(env);
      for (const s of list) {
        if (libExports.isVariableDeclaration(s) && s.kind !== "var") for (const k of Object.keys(libExports.getBindingIdentifiers(s))) own.declare(k, void 0, false);
        else if (nested && libExports.isFunctionDeclaration(s) && s.id) {
          const f = this.closure(s, own);
          own.declare(s.id.name, f);
          this.write(s.id.name, f, env);
        }
      }
    }
    for (const s of list) {
      const d = this.exec(s, own);
      if (d) return d;
    }
    return null;
  }
  exec(n, env) {
    this.spend();
    switch (n.type) {
      case "ExpressionStatement":
        this.statementExpression(n.expression, env);
        return null;
      case "VariableDeclaration":
        if (n.kind !== "var" && n.kind !== "let" && n.kind !== "const") bail("other", "没有实现的声明：" + n.kind);
        for (const d of n.declarations) {
          if (d.init) this.bind(d.id, this.ev(d.init, env), env, n.kind);
          else if (n.kind === "let") this.bind(d.id, void 0, env, "let");
        }
        return null;
      case "FunctionDeclaration":
      case "EmptyStatement":
        return null;
      case "BlockStatement":
        return this.block(n.body, env, true);
      case "ReturnStatement":
        return { t: "return", v: n.argument ? this.ev(n.argument, env) : void 0 };
      case "IfStatement":
        return this.truthy(this.ev(n.test, env)) ? this.exec(n.consequent, env) : n.alternate ? this.exec(n.alternate, env) : null;
      case "ForStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForInStatement":
      case "ForOfStatement":
        return this.loop(n, env, []);
      case "LabeledStatement": {
        const labels = [n.label.name];
        let s = n.body;
        while (libExports.isLabeledStatement(s)) {
          labels.push(s.label.name);
          s = s.body;
        }
        const d = libExports.isLoop(s) ? this.loop(s, env, labels) : this.exec(s, env);
        return d?.t === "break" && d.label !== null && labels.includes(d.label) ? null : d;
      }
      case "BreakStatement":
        return { t: "break", label: n.label?.name ?? null };
      case "ContinueStatement":
        return { t: "continue", label: n.label?.name ?? null };
      case "ThrowStatement":
        throw new Thrown(this.ev(n.argument, env));
      case "TryStatement":
        return this.tryIt(n, env);
      case "SwitchStatement": {
        const v = this.ev(n.discriminant, env), all = n.cases;
        let i = all.findIndex((c) => c.test && this.ev(c.test, env) === v);
        if (i < 0) i = all.findIndex((c) => !c.test);
        const own = new Env2(env);
        for (const c of all) for (const s of c.consequent) if (libExports.isVariableDeclaration(s) && s.kind !== "var") for (const k of Object.keys(libExports.getBindingIdentifiers(s))) own.declare(k, void 0, false);
        for (; i >= 0 && i < all.length; i++) for (const s of all[i].consequent) {
          const d = this.exec(s, own);
          if (d) return d.t === "break" && d.label === null ? null : d;
        }
        return null;
      }
      default:
        return bail("other", "没有实现的语句：" + n.type);
    }
  }
  /** 单独成句的表达式：最外面就是 eval(…) 或 Function(…)(…) 的，把文字交出来 */
  statementExpression(n, env) {
    const e = libExports.isParenthesizedExpression(n) ? n.expression : n;
    if (libExports.isCallExpression(e) && !isSum(e)) this.callExpression(e, env, true);
    else this.ev(e, env);
  }
  tryIt(n, env) {
    let d = null;
    try {
      const depth = this.depth;
      try {
        d = this.block(n.block.body, env, true);
      } catch (e) {
        if (!(e instanceof Thrown) || !n.handler) throw e;
        this.depth = depth;
        const own = new Env2(env);
        if (n.handler.param) this.bind(n.handler.param, e.value, own, "let");
        d = this.block(n.handler.body.body, own, true);
      }
    } catch (e) {
      if (e instanceof Thrown && n.finalizer) {
        const f = this.block(n.finalizer.body, env, true);
        if (f) return f;
      }
      throw e;
    }
    if (n.finalizer) {
      const f = this.block(n.finalizer.body, env, true);
      if (f) return f;
    }
    return d;
  }
  loop(n, env, labels) {
    const after2 = (d) => {
      if (!d) return null;
      if (d.t === "break" && (d.label === null || labels.includes(d.label))) return { d: null };
      if (d.t === "continue" && (d.label === null || labels.includes(d.label))) return null;
      return { d };
    };
    if (n.type === "ForInStatement" || n.type === "ForOfStatement") {
      if (n.type === "ForOfStatement" && n.await) bail("other", "用到了 for await");
      const from = this.ev(n.right, env);
      let list;
      if (n.type === "ForOfStatement") list = this.iterate(from);
      else {
        const seen = /* @__PURE__ */ new Set();
        for (let o = from instanceof Obj ? from : typeof from === "string" ? this.box(from) : null; o; o = o.proto) for (const k of this.keys(o)) seen.add(k);
        list = [...seen];
      }
      for (const v of list) {
        if (n.type === "ForInStatement" && from instanceof Obj && !this.has(from, v)) continue;
        this.spend();
        const own2 = new Env2(env);
        if (libExports.isVariableDeclaration(n.left)) this.bind(n.left.declarations[0].id, v, n.left.kind === "var" ? env : own2, n.left.kind);
        else this.assign(n.left, v, env);
        const r = after2(this.exec(n.body, own2));
        if (r) return r.d;
      }
      return null;
    }
    let own = env;
    const fresh = n.type === "ForStatement" && libExports.isVariableDeclaration(n.init) && n.init.kind !== "var" ? Object.keys(libExports.getBindingIdentifiers(n.init)) : [];
    if (n.type === "ForStatement" && n.init) {
      if (fresh.length) own = new Env2(env);
      if (libExports.isVariableDeclaration(n.init)) this.exec(n.init, own);
      else this.ev(n.init, own);
    }
    for (let first = n.type === "DoWhileStatement"; ; first = false) {
      this.spend();
      if (!first && n.test && !this.truthy(this.ev(n.test, own))) return null;
      const r = after2(this.exec(n.body, own));
      if (r) return r.d;
      if (fresh.length) {
        const next = new Env2(env);
        for (const k of fresh) {
          const s = own.vars.get(k);
          next.declare(k, s.v, s.ready, s.fixed);
        }
        own = next;
      }
      if (n.type === "ForStatement" && n.update) this.ev(n.update, own);
    }
  }
  // ---- 赋值 ----
  bind(n, v, env, kind) {
    switch (n.type) {
      case "Identifier":
        if (kind === "var") this.write(n.name, v, env);
        else env.declare(n.name, v, true, kind === "const");
        return;
      case "AssignmentPattern":
        this.bind(n.left, v === void 0 ? this.ev(n.right, env) : v, env, kind);
        return;
      case "ArrayPattern": {
        const list = this.iterate(v);
        n.elements.forEach((x, i) => {
          if (x) this.bind(libExports.isRestElement(x) ? x.argument : x, libExports.isRestElement(x) ? this.array(list.slice(i)) : list[i], env, kind);
        });
        return;
      }
      case "ObjectPattern":
        if (v === null || v === void 0) this.fail("TypeError", "Cannot destructure");
        for (const p of n.properties) {
          if (!libExports.isObjectProperty(p)) bail("other", "没有实现的解构写法");
          else this.bind(p.value, this.get(v, this.keyOf(p.key, p.computed, env)), env, kind);
        }
        return;
      default:
        bail("other", "没有实现的解构写法");
    }
  }
  assign(target, v, env) {
    if (libExports.isIdentifier(target)) this.write(target.name, v, env);
    else if (libExports.isMemberExpression(target)) this.set(this.ev(target.object, env), this.keyOf(target.property, target.computed, env), v);
    else if (libExports.isParenthesizedExpression(target)) this.assign(target.expression, v, env);
    else bail("other", "没有实现的赋值写法");
    return v;
  }
  keyOf(n, computed, env) {
    if (computed) return this.str(this.ev(n, env));
    return libExports.isIdentifier(n) ? n.name : libExports.isStringLiteral(n) ? n.value : libExports.isNumericLiteral(n) ? String(n.value) : bail("other", "没有实现的属性写法");
  }
  box(v) {
    const o = new Obj(typeof v === "string" ? this.b.StringProto : typeof v === "number" ? this.b.NumberProto : this.b.BooleanProto, typeof v === "string" ? "String" : typeof v === "number" ? "Number" : "Boolean");
    o.boxed = { v };
    return o;
  }
  boxedOf(v) {
    return v instanceof Obj ? v : v === null || v === void 0 ? this.object() : this.box(v);
  }
  // ---- 表达式 ----
  ev(n, env) {
    this.spend();
    switch (n.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return n.value;
      case "NullLiteral":
        return null;
      case "Identifier":
        return this.read(n.name, env);
      case "ParenthesizedExpression":
        return this.ev(n.expression, env);
      case "ThisExpression": {
        for (let e = env; e; e = e.parent) {
          if (e.fn) return e.fn.self;
          if (e.resolve) bail("other", "用到了外面函数的 this");
        }
        return this.global;
      }
      case "RegExpLiteral":
        return this.b.makeRegExp(n.pattern, n.flags);
      case "TemplateLiteral":
        return this.text_(n.quasis.map((q, i) => (q.value.cooked ?? bail("other", "模板里有不合法的转义")) + (n.expressions[i] ? this.str(this.ev(n.expressions[i], env)) : "")).join(""));
      case "ArrayExpression": {
        const out = [];
        for (const x of n.elements) {
          if (!x) out.length++;
          else if (libExports.isSpreadElement(x)) out.push(...this.iterate(this.ev(x.argument, env)));
          else out.push(this.ev(x, env));
        }
        return this.array(out);
      }
      case "ObjectExpression":
        return this.objectLiteral(n, env);
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return this.closure(n, env);
      case "SequenceExpression": {
        let v;
        for (const x of n.expressions) v = this.ev(x, env);
        return v;
      }
      case "ConditionalExpression":
        return this.truthy(this.ev(n.test, env)) ? this.ev(n.consequent, env) : this.ev(n.alternate, env);
      case "LogicalExpression": {
        const a = this.ev(n.left, env);
        return (n.operator === "&&" ? this.truthy(a) : n.operator === "||" ? !this.truthy(a) : a === null || a === void 0) ? this.ev(n.right, env) : a;
      }
      case "BinaryExpression": {
        const spine = [];
        let x = n;
        while (libExports.isBinaryExpression(x)) {
          spine.push(x);
          x = x.left;
        }
        let v = this.ev(x, env);
        for (let i = spine.length - 1; i >= 0; i--) v = this.binary(spine[i].operator, v, this.ev(spine[i].right, env));
        return v;
      }
      case "UnaryExpression":
        return this.unary(n, env);
      case "UpdateExpression": {
        const old = this.num(this.ev(n.argument, env)), next = n.operator === "++" ? old + 1 : old - 1;
        this.assign(n.argument, next, env);
        return n.prefix ? next : old;
      }
      case "AssignmentExpression":
        return this.assignment(n, env);
      case "MemberExpression":
        return this.get(this.ev(n.object, env), this.keyOf(n.property, n.computed, env));
      case "CallExpression":
        return this.callExpression(n, env, false);
      case "NewExpression":
        return this.construct(this.ev(n.callee, env), this.args(n.arguments, env));
      default:
        return bail("other", "没有实现的写法：" + n.type);
    }
  }
  assignment(n, env) {
    const { left, operator: op } = n;
    if (libExports.isMemberExpression(left)) {
      const o = this.ev(left.object, env), k = this.keyOf(left.property, left.computed, env);
      if (op === "=") {
        const v2 = this.ev(n.right, env);
        this.set(o, k, v2);
        return v2;
      }
      const old2 = this.get(o, k);
      if (this.keeps(op, old2)) return old2;
      const v = this.combine(op, old2, this.ev(n.right, env));
      this.set(o, k, v);
      return v;
    }
    if (op === "=") {
      const v = this.ev(n.right, env);
      if (libExports.isIdentifier(left)) return this.assign(left, v, env);
      return bail("other", "没有实现的解构写法");
    }
    const old = this.ev(left, env);
    return this.keeps(op, old) ? old : this.assign(left, this.combine(op, old, this.ev(n.right, env)), env);
  }
  /** ||=、&&=、??= 不用赋值的情形 */
  keeps(op, old) {
    return op === "||=" ? this.truthy(old) : op === "&&=" ? !this.truthy(old) : op === "??=" && old !== null && old !== void 0;
  }
  combine(op, a, b) {
    return op === "||=" || op === "&&=" || op === "??=" ? b : this.binary(op.slice(0, -1), a, b);
  }
  objectLiteral(n, env) {
    const o = this.object();
    for (const p of n.properties) {
      if (libExports.isSpreadElement(p)) {
        const from = this.ev(p.argument, env);
        if (from instanceof Obj) for (const k2 of this.keys(from)) o.props.set(k2, this.get(from, k2));
        else if (typeof from === "string") bail("other", "没有实现的展开");
        continue;
      }
      const k = this.keyOf(p.key, p.computed, env);
      if (k === "__proto__") bail("other", "改了原型");
      if (libExports.isObjectMethod(p)) {
        if (p.kind !== "method") bail("other", "用到了 getter / setter");
        o.props.set(k, this.closure(p, env));
      } else o.props.set(k, this.ev(p.value, env));
    }
    return o;
  }
  unary(n, env) {
    if (n.operator === "typeof") {
      const v2 = this.ev(n.argument, env);
      if (v2 instanceof TimeText) return "string";
      return v2 instanceof Obj ? v2.callable ? "function" : "object" : v2 === null ? "object" : typeof v2;
    }
    if (n.operator === "delete") {
      const a = libExports.isParenthesizedExpression(n.argument) ? n.argument.expression : n.argument;
      if (!libExports.isMemberExpression(a)) return bail("other", "delete 了变量");
      const o = this.ev(a.object, env), k = this.keyOf(a.property, a.computed, env);
      if (!(o instanceof Obj)) return true;
      if (o.real || o.frozen || o === this.global || o.callable || o.re) return bail("other", "delete 了内置对象的属性");
      if (o.list && isIndex$1(k)) {
        if (o.cls !== "Array") bail("other", "改了 arguments");
        delete o.list[Number(k)];
      } else o.props.delete(k);
      return true;
    }
    const v = this.ev(n.argument, env);
    switch (n.operator) {
      case "!":
        return !this.truthy(v);
      case "-":
        return -this.num(v);
      case "+":
        return this.num(v);
      case "~":
        return ~this.num(v);
      case "void":
        return void 0;
      default:
        return bail("other", "没有实现的运算符：" + n.operator);
    }
  }
  args(list, env) {
    const out = [];
    for (const a of list) {
      if (libExports.isSpreadElement(a)) out.push(...this.iterate(this.ev(a.argument, env)));
      else out.push(this.ev(a, env));
    }
    return out;
  }
  /** alone：这个调用自己就是一句，结果没人用 */
  callExpression(n, env, alone) {
    if (isSum(n)) {
      let v = this.ev(n.arguments[0], env);
      for (let i = 1; i < n.arguments.length; i++) v = this.binary("+", v, this.ev(n.arguments[i], env));
      return v;
    }
    let c = n.callee, self;
    while (libExports.isParenthesizedExpression(c)) c = c.expression;
    let f;
    if (libExports.isMemberExpression(c)) {
      self = this.ev(c.object, env);
      const k = this.keyOf(c.property, c.computed, env);
      f = this.get(self, k);
      if (!(f instanceof Obj && f.callable)) return this.fail("TypeError", k + " is not a function");
    } else {
      f = this.ev(c, env);
      if (!(f instanceof Obj && f.callable)) return this.fail("TypeError", (libExports.isIdentifier(c) ? c.name : "(intermediate value)") + " is not a function");
    }
    return this.dispatch(f, self, this.args(n.arguments, env), n, env, alone);
  }
  /** f 是 eval 或 Function(…) 造的：看要不要把文字交出来 */
  dispatch(f, self, args, n, env, alone) {
    if (f === this.b.evalFn && typeof args[0] === "string") {
      const direct = libExports.isCallExpression(n) && libExports.isIdentifier(n.callee, { name: "eval" }), code = args[0];
      if (alone) throw new HandOver("eval", code, n, direct, "");
      try {
        return this.evalCode(code, direct ? env : null);
      } catch (e) {
        if (e instanceof Bail2 && e.kind !== "limit") throw new HandOver("eval", code, n, direct, "");
        throw e;
      }
    }
    if (f.made && alone) throw new HandOver("Function", f.made.code, n, false, f.made.params);
    return this.call(f, self, args);
  }
  /** 结果要用的 eval：只算「一个表达式」的，别的写法交出去 */
  evalCode(code, env) {
    const file = this.parse(code), s = file.program.body;
    if (s.length !== 1 || !libExports.isExpressionStatement(s[0]) || file.program.directives.length) {
      if (!s.length && file.program.directives.length === 1) return this.parse("(" + code.replace(/;\s*$/, "") + "\n)").program.body[0].expression.value;
      return bail("other", "eval 的是几句代码");
    }
    this.remember(s[0], code);
    return this.ev(s[0].expression, env ?? new Env2(this.root, false));
  }
}
const isSum = (n) => libExports.isCallExpression(n) && libExports.isIdentifier(n.callee, { name: SUM });
const ID = /[\p{ID_Start}$_\\][\p{ID_Continue}$\u200c\u200d\\]*/uy;
const NUMBER$1 = /(?:0[xX][\da-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)n?/y;
const SPACE = /(?:[\s\ufeff]+|\/\/[^\n\r\u2028\u2029]*|\/\*[^]*?\*\/)+/y;
const STRING = /"(?:[^"\\\n\r]|\\[^])*"|'(?:[^'\\\n\r]|\\[^])*'/y;
const REGEX = /\/(?:[^/\\[\n\r]|\\.|\[(?:[^\]\\\n\r]|\\.)*\])+\/[a-z]*/y;
const PUNCT = /=>|\.\.\.|>>>=|<<=|>>=|>>>|\*\*=|&&=|\|\|=|\?\?=|===|!==|\?\.(?!\d)|\+\+|--|&&|\|\||\?\?|[-+*/%&|^<>=!]=|\*\*|<<|>>|[-+*/%&|^<>=!~?:;,.(){}[\]]/y;
const UNARY_WORDS = /* @__PURE__ */ new Set(["typeof", "void", "delete", "new"]);
const BREAK_WORDS = /* @__PURE__ */ new Set(["return", "throw", "case", "else", "do", "in", "of", "instanceof", "var", "let", "const", "yield", "await", "default", "extends"]);
const SAME_LEVEL = /* @__PURE__ */ new Set(["*", "/", "%", "**", ".", "?.", "!", "~", "++", "--"]);
function flattenLongSums(source, min = 300) {
  const stack = [{ start: -1, pluses: [], plain: true }];
  const edits = [];
  let ended = false, end = 0;
  const close = () => {
    const c = stack[stack.length - 1];
    if (c.plain && c.start >= 0 && c.pluses.length >= min) {
      edits.push({ at: c.start, insert: SUM + "(", drop: 0 });
      for (const p of c.pluses) edits.push({ at: p, insert: ",", drop: 1 });
      edits.push({ at: end, insert: ")", drop: 0 });
    }
    stack[stack.length - 1] = { start: -1, pluses: [], plain: true };
  };
  const begin = (at22) => {
    const c = stack[stack.length - 1];
    if (c.start < 0) c.start = at22;
  };
  const take = (re, at22) => {
    re.lastIndex = at22;
    return re.exec(source)?.[0] ?? null;
  };
  for (let i = 0; i < source.length; ) {
    const space = take(SPACE, i);
    if (space) {
      i += space.length;
      continue;
    }
    const c = source[i];
    let word = null;
    if (c === "`") return null;
    if (c === '"' || c === "'") word = take(STRING, i);
    else if (/[\d.]/.test(c) && /^\.?\d/.test(source.slice(i, i + 2))) word = take(NUMBER$1, i);
    else if (c === "/" && !ended) word = take(REGEX, i);
    if (word) {
      if (ended) close();
      begin(i);
      i += word.length;
      ended = true;
      end = i;
      continue;
    }
    const id2 = take(ID, i);
    if (id2) {
      if (BREAK_WORDS.has(id2)) {
        close();
        ended = false;
        i += id2.length;
        end = i;
        continue;
      }
      if (ended && source[end - 1] !== ".") close();
      begin(i);
      i += id2.length;
      ended = !UNARY_WORDS.has(id2);
      end = i;
      continue;
    }
    const p = take(PUNCT, i);
    if (!p) return null;
    const top = stack[stack.length - 1];
    if (p === "(" || p === "[" || p === "{") {
      if (p === "{" && ended) close();
      begin(i);
      stack.push({ start: -1, pluses: [], plain: true });
      ended = false;
    } else if (p === ")" || p === "]" || p === "}") {
      if (stack.length < 2) return null;
      close();
      stack.pop();
      ended = true;
    } else if ((p === "++" || p === "--") && ended) ;
    else if (p === "+" && ended) {
      top.pluses.push(i);
      ended = false;
    } else if (p === "-" && ended) {
      top.plain = false;
      ended = false;
    } else if (p === "+" || p === "-" || SAME_LEVEL.has(p)) {
      begin(i);
      ended = false;
    } else {
      close();
      ended = false;
    }
    i += p.length;
    end = i;
  }
  if (stack.length !== 1) return null;
  close();
  if (!edits.length) return null;
  const order = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.at - b.at || Number(b.insert === ")") - Number(a.insert === ")") || a.i - b.i);
  let code = "", at2 = 0;
  const marks = [[0, 0]];
  for (const e of order) {
    code += source.slice(at2, e.at) + e.insert;
    at2 = e.at + e.drop;
    marks.push([code.length, at2]);
  }
  code += source.slice(at2);
  return {
    code,
    toOriginal(pos) {
      let lo = 0, hi = marks.length - 1;
      while (lo < hi) {
        const mid = lo + hi + 1 >> 1;
        if (marks[mid][0] <= pos) lo = mid;
        else hi = mid - 1;
      }
      const [to, from] = marks[lo], next = marks[lo + 1];
      return next ? Math.min(from + pos - to, next[1]) : from + pos - to;
    }
  };
}
const isJsfuck = (source) => /^[\s;]*[[(!+][[\]()!+\s]*[\s;]*$/.test(source) && source.length >= 20 && /\[\]/.test(source);
function runJsfuck(source, m) {
  let i = 0, end = source.length;
  while (end > 0 && /[\s;]/.test(source[end - 1])) end--;
  const skip = () => {
    for (; ; ) {
      const c = source.charCodeAt(i);
      if (c === 32 || c === 10 || c === 13 || c === 9 || c === 59 && i === 0) i++;
      else return;
    }
  };
  let depth = 0;
  const sum = () => {
    if (++depth > 400) bail("limit", "嵌套太深");
    let v2 = unary2();
    for (skip(); source[i] === "+" && i < end; skip()) {
      i++;
      v2 = m.binary("+", v2, unary2());
    }
    depth--;
    return v2;
  };
  const unary2 = () => {
    const ops = [];
    for (skip(); source[i] === "+" || source[i] === "!"; skip()) {
      if (source[i] === "+" && source[i + 1] === "+") bail("other", "用到了 ++");
      ops.push(source[i++]);
    }
    let v2 = postfix(ops.length === 0 && depth === 1);
    for (let k = ops.length - 1; k >= 0; k--) v2 = ops[k] === "!" ? !m.truthy(v2) : m.num(v2);
    return v2;
  };
  const expect = (c) => {
    skip();
    if (source[i] !== c) bail("other", "第 " + (i + 1) + " 个字符处不是 JSFuck 的写法");
    i++;
  };
  const postfix = (outer) => {
    const from = i;
    let self, v2;
    if (source[i] === "(") {
      i++;
      v2 = sum();
      expect(")");
    } else if (source[i] === "[") {
      i++;
      skip();
      if (source[i] === "]") v2 = m.array([]);
      else v2 = m.array([sum()]);
      expect("]");
    } else return bail("other", "第 " + (i + 1) + " 个字符处不是 JSFuck 的写法");
    for (skip(); i < end; skip()) {
      if (source[i] === "[") {
        i++;
        const k = m.str(sum());
        expect("]");
        self = v2;
        v2 = m.get(v2, k);
      } else if (source[i] === "(") {
        i++;
        skip();
        const args = source[i] === ")" ? [] : [sum()];
        expect(")");
        if (!(v2 instanceof Obj && v2.callable)) return m.fail("TypeError", "not a function");
        const alone = outer && i >= end && !source.slice(0, from).trim();
        v2 = m.dispatch(v2, self, args, libExports.identifier("jsfuck"), m.root, alone);
        self = void 0;
      } else break;
    }
    return v2;
  };
  const v = sum();
  skip();
  if (i < end) bail("other", "第 " + (i + 1) + " 个字符处不是 JSFuck 的写法");
  return v;
}
const BUILTIN_ROOTS = /* @__PURE__ */ new Set(["Object", "Function", "Array", "String", "Number", "Boolean", "RegExp", "Math", "JSON", "Date", "Uint8Array", "TextDecoder", "Error", "Reflect", "Symbol"]);
const BUILTIN_NAMES = /* @__PURE__ */ new Set([...BUILTIN_ROOTS, "eval", "atob", "btoa", "escape", "unescape", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "parseInt", "parseFloat", "isNaN", "isFinite"]);
const GLOBAL_NAMES = /* @__PURE__ */ new Set(["window", "self", "globalThis", "top", "parent", "frames"]);
const ROOTS_AND_GLOBALS = /* @__PURE__ */ new Set([...BUILTIN_ROOTS, ...GLOBAL_NAMES]);
const STATICS = /* @__PURE__ */ new Set(), METHODS = /* @__PURE__ */ new Set();
for (const k of BUILTIN_ROOTS) {
  const o = globalThis[k];
  if (!o) continue;
  for (const s of Object.getOwnPropertyNames(o)) STATICS.add(s);
  if (o.prototype) for (const s of Object.getOwnPropertyNames(o.prototype)) METHODS.add(s);
}
const BY_KEY = /* @__PURE__ */ new Set(["Object.defineProperty", "Reflect.defineProperty", "Reflect.set", "Reflect.deleteProperty"]);
const BY_OBJECT = /* @__PURE__ */ new Set(["Object.defineProperties", "Object.assign"]);
const NAMED_KEY = /* @__PURE__ */ new Set(["defineProperty", "deleteProperty", "set"]), NAMED_OBJECT = /* @__PURE__ */ new Set(["defineProperties", "assign", "extend", "merge", "mixin"]);
const SAME = /* @__PURE__ */ new Set(["Object", "Object.assign", "Object.freeze", "Object.seal", "Object.preventExtensions", "Object.defineProperty", "Object.defineProperties", "Object.setPrototypeOf"]);
const PICKS = /* @__PURE__ */ new Set(["get", "reduce", "reduceRight", "pop", "shift", "at", "find", "findLast", "slice", "concat", "splice", "filter", "reverse", "values", "next"]);
const LISTS = /* @__PURE__ */ new Set(["keys", "getOwnPropertyNames", "getOwnPropertyDescriptors", "entries", "values", "ownKeys", "assign", "extend", "stringify"]);
const ASKS = /* @__PURE__ */ new Set(["hasOwnProperty", "hasOwn", "has", "propertyIsEnumerable", "getOwnPropertyDescriptor", "__lookupGetter__", "__lookupSetter__", "get"]);
const RETURNS_GLOBAL = /^\s*(?:return\s+)?\(?(?:this|window|self|globalThis)\)?;?\s*$/;
class Loc {
  /** narrow：属性，内置对象和 '~' 不从这里走；self：函数的 this、返回值，只挡 '~' */
  constructor(narrow = false) {
    this.narrow = narrow;
  }
  vals = /* @__PURE__ */ new Set();
  /** 赋过的值 */
  defs = [];
  /** 还有写不成一个表达式的改法：for (x in …)、不知道谁传进来的参数 */
  other = false;
  /** x++、x -= 1：不再是写死的那个值，但一定是数字；x += y 的那些 y */
  counted = false;
  adds = [];
  /** 参数：是哪个函数的；每次调用传进来什么由 flow-objects.ts 的 given 去找 */
  of = null;
  /** 还有看不到的来源（catch 的参数、外面一层的参数）。other 只说「不止 defs[0] 一个」 */
  open = false;
  /** 内置对象走到这里被挡下了：读它的地方要看清是哪个对象的这个属性 */
  lost = false;
  /** 找「是哪个对象」的时候看过它：它变了要重新找 */
  asked = false;
  /** 算的时候用到了它的语句：它多了一种可能，这些要重新算 */
  readers = null;
}
const isGlobal = (p) => p === "" || p === "~";
const isRoot = (p) => p.endsWith(".prototype") || BUILTIN_ROOTS.has(p);
class Fn {
  constructor(arrow, member2, up) {
    this.arrow = arrow;
    this.member = member2;
    this.up = up;
  }
  params = [];
  rest = -1;
  ret = new Loc("self");
  args = new Loc();
  self = new Loc("self");
  /** return 的就是第几个参数：返回什么看这一次传了什么 */
  same = /* @__PURE__ */ new Set();
  /** 有地方 new 它，或者里面写着 this instanceof：是构造函数，忘了写 new 的那次 this 不当成全局对象 */
  built = false;
  /** 写着的那个函数；里面的 this 是哪个对象（对象字面量、类的方法） */
  node = null;
  home = null;
  /** 写在哪里：看得清有没有别的地方拿走它 */
  place = null;
  /** 哪些调用执行的是它；太多了就不记（crowded） */
  callers = null;
  crowded = false;
  /** 找「是哪个对象」的时候看过 callers */
  asked = false;
}
class Scope {
  /**
   * from：这段代码是哪一处 eval 解出来的（那个调用；脚本自己的为空）；pos：写在 eval 里的代码，对外说位置时指着哪个调用
   */
  constructor(up, fn, hoist, from, pos) {
    this.up = up;
    this.fn = fn;
    this.from = from;
    this.pos = pos;
    this.home = hoist || !up ? this : up.home;
    this.root = up ? up.root : this;
    this.withs = up ? up.withs : [];
  }
  vars = /* @__PURE__ */ new Map();
  home;
  root;
  /** 外面有哪几层 with (…) */
  withs;
}
const bare$1 = (n) => {
  let x = n;
  while (x && (x.type === "ParenthesizedExpression" || x.type === "TSAsExpression" || x.type === "TSNonNullExpression" || x.type === "ChainExpression")) x = x.expression;
  return x;
};
const isMember = (n) => n?.type === "MemberExpression" || n?.type === "OptionalMemberExpression";
const isCall = (n) => n?.type === "CallExpression" || n?.type === "OptionalCallExpression" || n?.type === "NewExpression";
const member = (object, property, computed) => ({ type: "MemberExpression", object, property, computed });
const NOTHING = { type: "ObjectExpression", properties: [] };
const isIndex = (k) => /^\d+$/.test(k);
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const INSTANCE = {
  StringLiteral: "String",
  TemplateLiteral: "String",
  ArrayExpression: "Array",
  RegExpLiteral: "RegExp",
  NumericLiteral: "Number",
  BooleanLiteral: "Boolean",
  ObjectExpression: "Object",
  FunctionExpression: "Function",
  ArrowFunctionExpression: "Function",
  FunctionDeclaration: "Function",
  ClassExpression: "Function",
  ClassDeclaration: "Function",
  ObjectMethod: "Function",
  ClassMethod: "Function"
};
const followed = (p, k) => p.endsWith(".prototype") ? /^__(?:define|lookup)[GS]etter__$/.test(k) : k === "prototype" ? BUILTIN_ROOTS.has(p) : (p === "Object" || p === "Reflect") && STATICS.has(k);
const FLOWS = /* @__PURE__ */ new Set(["FlowAt", "Identifier", "ThisExpression", "MemberExpression", "OptionalMemberExpression", "CallExpression", "OptionalCallExpression", "NewExpression", "AssignmentExpression", "LogicalExpression", "ConditionalExpression", "SequenceExpression", "AwaitExpression", "YieldExpression", "FlowLoc"]);
function constantText(n) {
  const x = bare$1(n);
  if (!x) return null;
  if (x.type === "StringLiteral") return x.value;
  if (x.type === "NumericLiteral") return String(x.value);
  if (x.type === "TaggedTemplateExpression" && isMember(x.tag) && x.tag.object.name === "String" && x.tag.property.name === "raw" && !x.quasi.expressions.length) return x.quasi.quasis[0].value.raw;
  if (x.type === "TemplateLiteral") {
    let s = "";
    for (let i = 0; i < x.quasis.length; i++) {
      s += x.quasis[i].value.cooked ?? "";
      if (i < x.expressions.length) {
        const e = constantText(x.expressions[i]);
        if (e === null) return null;
        s += e;
      }
    }
    return s;
  }
  if (x.type === "BinaryExpression" && x.operator === "+") {
    const a = constantText(x.left), b = a === null ? null : constantText(x.right);
    return b === null ? null : a + b;
  }
  return null;
}
const ANY = "[^]*";
const NUMBER = "(?:-?[\\d.]+(?:e[-+]?\\d+)?|NaN|-?Infinity)";
const SOME = { type: "Identifier", name: "" }, UNDEFINED = { type: "Identifier", name: "undefined" }, COUNT = { type: "UnaryExpression", operator: "+", argument: SOME };
const EMPTY = /* @__PURE__ */ new Set(["Map", "Set", "WeakMap", "WeakSet", "Number", "Boolean", "Date", "RegExp", "Error", "ArrayBuffer", "Uint8Array", "String", "Array"]);
const EACH = /* @__PURE__ */ new Set(["forEach", "map", "filter", "some", "every", "find", "findIndex", "findLast", "findLastIndex", "flatMap"]);
const FOLD = /* @__PURE__ */ new Set(["slice", "substring", "substr", "charAt", "toLowerCase", "toUpperCase", "trim", "concat", "repeat", "padStart", "padEnd", "replace"]);
const GROWS = /* @__PURE__ */ new Set(["push", "unshift"]), SHUFFLES = /* @__PURE__ */ new Set(["splice", "fill", "copyWithin"]);
const isFn = (n) => /^(?:Function|ArrowFunction|Class|ObjectMethod$)/.test(n?.type ?? "");
const outerFn = (sc) => {
  let f = sc.fn;
  while (f?.arrow && !f.member) f = f.up;
  return f;
};
class FlowObjects {
  constructor(h) {
    this.h = h;
  }
  /** 找的时候碰到了看不到的来源 */
  partial = false;
  fuel = 0;
  active = false;
  /** 一轮算完了，在看结果：哪个对象上写过什么（index）、谁调用了谁这时才查得全 */
  settled = false;
  index = null;
  building = false;
  insts = /* @__PURE__ */ new Map();
  /** 数组里不是文字、数字的元素：几千个字符串的表不用每次都看一遍 */
  lively = /* @__PURE__ */ new Map();
  live(x) {
    if (x.elements.length < 20) return x.elements;
    let l = this.lively.get(x);
    if (!l) this.lively.set(x, l = x.elements.filter((e) => e && !/^(?:String|Numeric)Literal$/.test(e.type)));
    return l;
  }
  busy = /* @__PURE__ */ new Set();
  through = /* @__PURE__ */ new Map();
  /** 这一轮里问过的：算的时候问的、看结果的时候问的 */
  cache = [/* @__PURE__ */ new Map(), /* @__PURE__ */ new Map()];
  /** 谁调用了谁、谁等于谁变了 */
  forget() {
    this.index = null;
    for (const c of this.cache) c.clear();
  }
  /** 可能是哪几个写着的对象、数组、函数。settled：看结果的时候问的，这时 partial（还可能是看不到的）才算数 */
  find(n, sc, settled = false) {
    const cache2 = this.cache[settled ? 1 : 0];
    let r = this.active ? void 0 : cache2.get(n);
    if (!r) {
      r = this.ask(settled ? 200 : 60, () => this.objects(n, sc), settled);
      if (!this.active) cache2.set(n, r);
    }
    return r;
  }
  /** o 的属性 k（null：随便哪个）里放着的 */
  values(o, k, sc) {
    return this.find(o, sc).list.flatMap((a) => this.ask(60, () => this.own(a, k)).list);
  }
  /** 只可能是哪几个名字：一段正则 */
  shapeOf(n, sc) {
    return this.ask(400, () => [this.shape(n, sc, 0)], true).list[0];
  }
  /** 一个对象自己有哪些属性；from：别的对象合并进来的 */
  keysIn(a) {
    return this.ask(200, () => [this.keys(a)], true).list[0];
  }
  /** 对象里放着的：读 o[看不出来] 用 */
  inside(a) {
    return this.ask(80, () => a.mix || a.n.within ? this.deep(a) : this.own(a, null)).list.slice(0, 500);
  }
  ask(fuel, f, settled = false) {
    const was = this.partial, top = !this.active;
    if (top) {
      this.active = true;
      this.fuel = fuel;
      this.settled = settled;
    }
    this.partial = false;
    try {
      const list = f();
      return { list, partial: this.partial };
    } finally {
      this.partial = was;
      if (top) this.active = false;
    }
  }
  /** 问一件事，看它自己有没有看不到的来源 */
  sure(f) {
    const was = this.partial;
    this.partial = false;
    const got = f(), sure = !this.partial;
    this.partial = was;
    return { got, sure };
  }
  // ---- 是哪几个对象 ----
  objects(n, sc, seen = /* @__PURE__ */ new Set()) {
    const x = bare$1(n);
    if (!x || seen.has(x)) return [];
    if (--this.fuel < 0) {
      this.partial = true;
      return [];
    }
    seen.add(x);
    switch (x.type) {
      case "FlowAt":
        return this.objects(x.n, x.sc, seen);
      case "FlowLoc":
        return this.each(seen, x.loc.of ? this.sources(x.loc) : x.loc.defs);
      case "FlowAny":
        return x.list.flatMap((y) => this.objects(y, sc, seen));
      case "FlowInst":
      case "ArrayExpression":
      case "ObjectExpression":
        return [{ n: x, sc }];
      case "Identifier": {
        if (x.name === "undefined") return [];
        if (x.name === "arguments") {
          const f = outerFn(sc);
          if (f) return this.lists(f, 0);
        }
        return [...this.each(seen, this.throughWith(x, sc)), ...this.each(seen, this.sources(this.h.resolve(x.name, sc).loc))];
      }
      case "ThisExpression": {
        const f = outerFn(sc);
        this.partial = true;
        if (!f) return [];
        if (f.home) return this.objects(f.home.n, f.home.sc, seen);
        const out = f.node ? [{ n: this.inst(f.node, sc), sc }] : [];
        for (const c of this.callers(f)) {
          const v = this.h.unwrap(c.call);
          if (c.call.n.type !== "NewExpression" && v.self && !c.bind) out.push(...this.objects(v.self, c.call.sc, seen));
        }
        return out;
      }
      case "AssignmentExpression":
        return x.operator === "=" ? this.objects(x.right, sc, seen) : x.operator.length === 3 && !/[*<>]/.test(x.operator) ? [...this.objects(x.left, sc, seen), ...this.objects(x.right, sc, seen)] : [];
      case "LogicalExpression":
        return [...this.objects(x.left, sc, seen), ...this.objects(x.right, sc, seen)];
      case "ConditionalExpression":
        return [...this.objects(x.consequent, sc, seen), ...this.objects(x.alternate, sc, seen)];
      case "SequenceExpression":
        return this.objects(x.expressions[x.expressions.length - 1], sc, seen);
      case "AwaitExpression":
      case "YieldExpression":
        this.partial = true;
        return this.objects(x.argument, sc, seen);
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const lit = this.h.inLiteral(x, sc);
        if (lit) return this.objects(lit, sc, seen);
        const k = this.h.keyText(x.property, x.computed, sc), { got, sure } = this.sure(() => this.prop(x.object, k, sc));
        if (!sure) this.partial = true;
        const named = (!sure || !this.settled || this.building) && k !== null && !isIndex(k) ? (this.h.fields.get(k)?.defs ?? []).slice(0, 40) : [];
        return [...this.each(seen, got), ...this.each(seen, named)];
      }
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression":
        return this.result(x, sc, seen);
      default:
        if (isFn(x)) return [{ n: x, sc }];
        if (!/Literal$|^(?:Unary|Binary|Update)Expression$|^FlowKeys$/.test(x.type)) this.partial = true;
        return [];
    }
  }
  each(seen, l) {
    const out = [];
    for (const s of l) {
      if (s.n?.type === "StringLiteral" || s.n?.type === "NumericLiteral") continue;
      if (this.fuel < 0) {
        this.partial = true;
        break;
      }
      out.push(...this.objects(s.n, s.sc, seen));
    }
    return out;
  }
  /** 一次调用返回的 */
  result(x, sc, seen) {
    const c = this.h.callOf.get(x), made = this.h.made.get(x);
    if (made?.called) return this.each(seen, made.fn.ret.defs);
    if (!c) {
      this.partial = true;
      return [];
    }
    const v = this.h.unwrap(c), key = isMember(v.f) ? this.h.keyText(v.f.property, v.f.computed, sc) : null;
    if (x.type === "NewExpression") {
      const { got, sure } = this.sure(() => this.objects(v.f, sc).filter((o) => isFn(o.n)));
      if (got.length) {
        if (!sure) this.partial = true;
        return got.flatMap((o) => [{ n: this.inst(o.n, o.sc), sc: o.sc }, ...this.each(seen, this.h.fns.get(o.n)?.ret.defs ?? [])]);
      }
    }
    const synth = this.synth(c, v, key);
    if (synth) return this.objects(synth, sc, seen);
    if (key === "bind") return this.objects(v.f.object, sc, seen);
    const targets = x.type === "NewExpression" ? [] : this.h.fnsOf(v.f, sc), out = targets.flatMap((f) => {
      if (f.fn.node?.async || f.fn.node?.generator) this.partial = true;
      return [...this.each(seen, f.fn.ret.defs), ...[...f.fn.same].flatMap((i) => v.args?.[i - f.skip] ? this.objects(v.args[i - f.skip], sc, seen) : [])];
    });
    if (targets.length && !(key !== null && METHODS.has(key))) return out;
    this.partial = true;
    if (v.args?.length && !c.bag) c.bag = { type: "ArrayExpression", elements: v.args, loose: true, synth: true };
    if (c.bag) out.push({ n: c.bag, sc, mix: true });
    return [...out, ...[...v.args ?? [v.more], v.self].filter(Boolean).flatMap((y) => this.objects(y, sc, seen)).filter((o) => !isFn(o.n)).map((o) => ({ ...o, mix: true }))];
  }
  /** 内置功能返回的东西，写成一个对象 */
  synth(c, v, key) {
    if (c.synth) return c.synth;
    if (!v.args) return null;
    const first = v.args[0], some = member(first ?? UNDEFINED, SOME, true), make = (n) => c.synth = { ...n, synth: true };
    const array = (...elements) => ({ type: "ArrayExpression", elements, loose: true, synth: true }), object = (properties, within2 = []) => ({ type: "ObjectExpression", properties, within: within2 });
    if (c.n.type === "NewExpression" || v.f.type === "Identifier" && (v.f.name === "Array" || v.f.name === "RegExp" || v.f.name === "Error")) {
      if (v.f.type !== "Identifier" || !EMPTY.has(v.f.name) || this.h.resolve(v.f.name, c.sc).loc.defs.length) return null;
      return make(v.f.name === "Array" ? { ...array(...v.args) } : object([], v.args));
    }
    for (const p of this.h.vals(v.f, c.sc)) {
      if (SAME.has(p)) return make({ type: "FlowAny", list: p === "Object.assign" ? v.args : v.args.slice(0, 1) });
      switch (p) {
        case "Object.keys":
        case "Object.getOwnPropertyNames":
        case "Reflect.ownKeys":
          return make(array({ type: "FlowKeys", of: first }));
        case "Object.values":
          return make(array(some));
        case "Object.entries":
          return make(array({ type: "ArrayExpression", elements: [{ type: "FlowKeys", of: first }, some], synth: true }));
        case "Object.create":
          return make(object(first ? [{ type: "SpreadElement", argument: first }] : []));
        case "Object.getOwnPropertyDescriptor":
        case "Reflect.getOwnPropertyDescriptor":
          return first && v.args[1] ? make(object([{ type: "ObjectProperty", key: { type: "Identifier", name: "value" }, value: member(first, v.args[1], true), computed: false }])) : null;
      }
    }
    if (key === "parse" && first && this.h.vals(v.f.object, c.sc).includes("JSON")) {
      const s = this.h.textOf(first, c.sc);
      if (s !== null && s.length < 2e5 && /^\s*[[{]/.test(s)) try {
        JSON.parse(s);
        return make(parseCode("(" + s + ")").program.body[0].expression);
      } catch {
        return null;
      }
    }
    return null;
  }
  /** new 出来的：同一个类的算同一个 */
  inst(node, sc) {
    let i = this.insts.get(node);
    if (!i) this.insts.set(node, i = { type: "FlowInst", node, sc });
    return i;
  }
  /** with (o) 里面的 x 可能是 o.x */
  throughWith(x, sc) {
    if (!sc.withs.length || !x.name) return [];
    let l = this.through.get(x);
    if (!l) this.through.set(x, l = sc.withs.map((w) => ({ n: member(w.n, { type: "Identifier", name: x.name }, false), sc: w.sc })));
    return l;
  }
  // ---- 变量、参数的来源 ----
  sources(l) {
    if (l.of) return [...l.defs, ...this.given(l)];
    if (l.open || !l.defs.length) this.partial = true;
    return l.defs;
  }
  callers(f) {
    f.asked = true;
    if (f.crowded || this.settled && (!f.callers && !(f.place && "call" in f.place) || !this.closed(f))) this.partial = true;
    return f.callers ? [...f.callers.values()] : [];
  }
  /** 每次调用给这个参数传了什么 */
  given(l) {
    const f = l.of, i = f.params.indexOf(l), out = [];
    if (i === f.rest) return this.lists(f, i);
    for (const c of this.callers(f)) {
      const v = this.h.unwrap(c.call), args = c.bind ? v.args?.slice(1) : v.args, j = i - c.skip, sc = c.call.sc;
      if (!args) {
        this.partial = true;
        if (v.more) out.push({ n: member(v.more, SOME, true), sc });
      } else if (j >= 0) out.push({ n: args[j] ?? UNDEFINED, sc });
    }
    return f.place && "call" in f.place ? [...out, ...this.fed(f, i, f.place.call)] : out;
  }
  /** 从第 from 个开始的参数，写成数组：rest 参数、arguments */
  lists(f, from) {
    const out = [];
    if (f.place && "call" in f.place) this.partial = true;
    for (const c of this.callers(f)) {
      const v = this.h.unwrap(c.call), args = c.bind ? v.args?.slice(1) : v.args;
      if (!args || c.skip || c.bind) {
        this.partial = true;
        if (v.more) out.push(...this.objects(v.more, c.call.sc));
      }
      if (!args) continue;
      const had = c.lists?.get(from), n = had && had.args === args ? had.n : { type: "ArrayExpression", elements: args.slice(Math.max(0, from - c.skip)), synth: true, args };
      (c.lists ??= /* @__PURE__ */ new Map()).set(from, n === had?.n ? had : { args, n });
      out.push({ n, sc: c.call.sc });
    }
    return out;
  }
  /** 当成参数传给 forEach 这些的函数，它的第 i 个参数 */
  fed(f, i, call) {
    const c = this.h.callOf.get(call), v = this.h.unwrap(c), sc = c.sc, key = isMember(v.f) ? this.h.keyText(v.f.property, v.f.computed, sc) : null;
    const item = { n: member(v.self, SOME, true), sc }, count = { n: COUNT, sc }, all = { n: v.self, sc };
    if (key !== null && bare$1(v.args?.[0]) === f.node && !this.h.fnsOf(v.f, sc).length) {
      if (EACH.has(key) && i < 3) return [[item], [count], [all]][i];
      if (/^reduce(?:Right)?$/.test(key) && i < 4) return [[v.args[1] ? { n: v.args[1], sc } : item, ...f.ret.defs], [item], [count], [all]][i];
    }
    this.partial = true;
    return [];
  }
  /** 会在哪些地方调用它，都看得到吗 */
  closed(f) {
    const p = f.place, used = (name, sc) => {
      const l = this.h.locate(name, sc).loc;
      return (this.h.refs.get(name) ?? []).some((s) => this.h.locate(name, s).loc === l);
    };
    if (!p || "run" in p || "call" in p) return !!p;
    return !this.h.blindCalls && ("name" in p ? !used(p.name, p.sc) : !this.h.memberRefs.has(p.key));
  }
  // ---- 对象的属性 ----
  prop(o, k, sc) {
    const list = this.objects(o, sc);
    if (!list.length) this.partial = true;
    return list.flatMap((a) => this.own(a, k));
  }
  own(a, k) {
    if (--this.fuel < 0) {
      this.partial = true;
      return [];
    }
    const x = a.n, out = [], all = k === null || !!a.mix && isIndex(k), put = (n, sc = a.sc) => {
      if (n) out.push({ n, sc });
    };
    if (x.type === "ArrayExpression") {
      const loose = all || isIndex(k) && (x.loose || x.elements.some((e) => e?.type === "SpreadElement"));
      if (loose) for (const e of this.settled ? x.elements : this.live(x)) if (e?.type === "SpreadElement") out.push(...this.prop(e.argument, null, a.sc));
      else put(e);
      if (!loose && isIndex(k)) put(x.elements[+k]);
    } else if (x.type === "ObjectExpression") {
      for (const p of x.properties) {
        if (p.type === "SpreadElement") {
          for (const b of this.objects(p.argument, a.sc)) out.push(...this.own(b, k));
          continue;
        }
        const pk = all ? null : this.h.keyText(p.key, p.computed, a.sc);
        if (!all && pk !== null && pk !== k || p.kind === "set") continue;
        put(p.type !== "ObjectMethod" ? p.value : p.kind === "get" ? { type: "FlowLoc", loc: this.h.fns.get(p).ret } : p);
      }
      if (all && x.within) out.push(...this.deep(a));
    } else {
      const cls = x.type === "FlowInst" ? x.node : x, fixed2 = cls === x;
      for (const m of this.h.classes.get(cls) ?? []) {
        const mk = this.h.keyText(m.key, m.computed, m.src.sc);
        if (m.fixed === fixed2 && (all || mk === null || mk === k)) out.push(m.src);
      }
      if (cls.superClass) {
        for (const s of this.objects(cls.superClass, x.sc ?? a.sc)) if (isFn(s.n)) out.push(...this.own({ n: fixed2 ? s.n : this.inst(s.n, s.sc), sc: s.sc }, k));
      }
    }
    if (this.settled && !this.building) {
      const on = this.written(x);
      if (on.vague) this.partial = true;
      for (const s of on.stores) {
        const sk = this.h.keyText(s.key, s.computed, s.sc);
        if (all || sk === null || sk === k) {
          if (s.value) out.push(s.value);
          else this.partial = true;
        }
      }
      for (const s of on.from) out.push(...this.prop(s.n, k, s.sc));
      if (all || isIndex(k)) out.push(...on.more);
    } else if (k !== null) {
      for (const s of (this.h.lostStores.get(k) ?? []).slice(0, 40)) if (s.value && this.objects(s.o, s.sc).some((b) => b.n === x)) out.push(s.value);
      for (const m of this.h.merges.slice(0, 40)) if (this.objects(m.to.n, m.to.sc).some((b) => b.n === x)) {
        for (const b of this.objects(m.from.n, m.from.sc)) if (b.n !== x) out.push(...this.own(b, k));
      }
    }
    return out;
  }
  /** 里面放着的东西，一层层都算：new Map([["k", v]]) 里的 v */
  deep(a, depth = 0) {
    const l = a.n.within?.length ? a.n.within.map((n) => ({ n, sc: a.sc })) : this.own({ n: a.n, sc: a.sc }, null);
    return depth > 3 ? l : l.flatMap((s) => [s, ...this.objects(s.n, s.sc).filter((o) => !isFn(o.n)).flatMap((o) => this.deep(o, depth + 1))]);
  }
  /** 别处往这个对象上写过什么。第一次问的时候把整份脚本的都查好 */
  written(x) {
    const none = { stores: [], from: [], more: [], vague: false };
    if (!this.index) {
      const index = this.index = /* @__PURE__ */ new Map(), left = this.fuel, was = this.partial;
      const on = (o, sc, f) => {
        this.fuel = 60;
        for (const a of this.objects(o, sc)) {
          let r = index.get(a.n);
          if (!r) index.set(a.n, r = { stores: [], from: [], more: [], vague: false });
          f(r);
        }
      };
      this.building = true;
      for (const s of [...this.h.stores, ...this.h.defined]) on(s.o, s.sc, (r) => {
        r.stores.push(s);
      });
      for (const m of this.h.merges) on(m.to.n, m.to.sc, (r) => {
        r.from.push(m.from);
      });
      for (const c of this.h.calls) {
        const f = bare$1(c.n.callee), k = isMember(f) ? this.h.keyText(f.property, f.computed, c.sc) : null;
        if (k === null || !(GROWS.has(k) || SHUFFLES.has(k))) continue;
        const v = this.h.unwrap(c);
        on(v.self, c.sc, (r) => {
          if (GROWS.has(k) && v.args) for (const n of v.args) r.more.push({ n, sc: c.sc });
          else r.vague = true;
        });
      }
      this.building = false;
      this.fuel = left;
      this.partial = was;
    }
    return this.index.get(x) ?? none;
  }
  keys(a) {
    const x = a.n, keys = [], on = this.written(x), from = [...on.from];
    if (x.type === "ObjectExpression") for (const p of x.properties) if (p.type === "SpreadElement") from.push({ n: p.argument, sc: a.sc });
    else keys.push({ key: p.key, computed: p.computed, sc: a.sc, at: p });
    if (x.type === "FlowInst") {
      for (const m of this.h.classes.get(x.node) ?? []) if (!m.fixed && !isFn(m.src.n)) keys.push({ key: m.key, computed: m.computed, sc: m.src.sc, at: null });
      if (x.node.superClass) {
        for (const s of this.objects(x.node.superClass, x.sc)) if (isFn(s.n)) from.push({ n: this.inst(s.n, s.sc), sc: s.sc });
      }
    }
    for (const s of on.stores) keys.push({ key: s.key, computed: s.computed, sc: s.sc, at: s.at });
    return { keys, from };
  }
  // ---- 只可能是哪几个名字 ----
  any(l, depth) {
    const out = /* @__PURE__ */ new Set();
    for (const s of l) {
      const p = this.shape(s.n, s.sc, depth + 1);
      if (p === ANY) return ANY;
      out.add(p);
    }
    return out.size === 1 ? [...out][0] : out.size ? "(?:" + [...out].join("|") + ")" : "undefined";
  }
  shape(n, sc, depth) {
    const x = bare$1(n);
    if (!x || depth > 12 || --this.fuel < 0) return ANY;
    if (x.type === "FlowAt") return this.shape(x.n, x.sc, depth);
    const known = this.h.textOf(x, sc), go = (y) => this.shape(y, sc, depth + 1), any = (...l) => this.any(l.map((y) => ({ n: y, sc })), depth);
    if (known !== null) return escaped(known);
    if (this.h.numeric(x, sc)) return NUMBER;
    switch (x.type) {
      case "BinaryExpression":
        return x.operator === "+" ? go(x.left) + go(x.right) : "(?:true|false)";
      case "TemplateLiteral":
        return x.quasis.map((q, i) => escaped(q.value.cooked ?? "") + (x.expressions[i] ? go(x.expressions[i]) : "")).join("");
      case "LogicalExpression":
        return any(x.left, x.right);
      case "ConditionalExpression":
        return any(x.consequent, x.alternate);
      case "SequenceExpression":
        return go(x.expressions[x.expressions.length - 1]);
      case "AssignmentExpression":
        return x.operator === "=" ? go(x.right) : ANY;
      case "BooleanLiteral":
        return String(x.value);
      case "NullLiteral":
        return "null";
      case "UnaryExpression":
        return x.operator === "!" ? "(?:true|false)" : x.operator === "typeof" ? "(?:undefined|object|boolean|number|bigint|string|symbol|function)" : ANY;
      case "FlowKeys":
        return this.names(x.of, sc);
      case "Identifier": {
        if (x.name === "undefined") return "undefined";
        const l = this.h.resolve(x.name, sc).loc;
        if (this.busy.has(l) || sc.withs.length) return ANY;
        this.busy.add(l);
        try {
          const { got, sure } = this.sure(() => this.sources(l));
          if (!sure) return ANY;
          const p = this.any(got, depth);
          return !l.counted || p === ANY ? p : "(?:" + p + "|" + NUMBER + ")(?:" + (l.adds.length ? this.any(l.adds, depth) : "") + ")*";
        } finally {
          this.busy.delete(l);
        }
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const { got, sure } = this.sure(() => this.prop(x.object, this.h.keyText(x.property, x.computed, sc), sc));
        return sure ? this.any(got, depth) : ANY;
      }
      case "CallExpression":
      case "OptionalCallExpression":
        return this.returned(x, sc, depth);
      default:
        return ANY;
    }
  }
  /** 调用返回的文字 */
  returned(x, sc, depth) {
    const c = this.h.callOf.get(x), made = this.h.made.get(x);
    if (made?.called) return made.fn.ret.defs.length ? this.any(made.fn.ret.defs, depth) : ANY;
    if (!c) return ANY;
    const v = this.h.unwrap(c), key = isMember(v.f) ? this.h.keyText(v.f.property, v.f.computed, sc) : null;
    const { got, sure } = this.sure(() => this.objects(v.f, sc)), fns = got.map((o) => this.h.fns.get(o.n));
    if (sure && fns.length) return fns.some((f) => !f || f.node?.async || f.node?.generator) ? ANY : this.any([...fns.flatMap((f) => f.ret.defs), { n: UNDEFINED, sc }], depth);
    if (!v.args || key !== null && this.h.fields.get(key)?.defs.length) return ANY;
    if (v.f.type === "Identifier" && v.f.name === "String" && v.args.length && !this.h.resolve("String", sc).loc.defs.length) return this.any([{ n: v.args[0], sc }], depth);
    if (key === null) return ANY;
    const base = this.h.textOf(v.self, sc);
    if (base !== null && FOLD.has(key)) {
      const args = v.args.map((a) => {
        const y = bare$1(a), s = this.h.textOf(y, sc);
        return y.type === "NumericLiteral" ? y.value : s;
      });
      if (args.every((a) => a !== null)) try {
        const r = base[key](...args);
        if (typeof r === "string" && r.length < 1e4) return escaped(r);
      } catch {
        return ANY;
      }
    }
    if (key === "join") {
      const sep = v.args.length ? this.h.textOf(v.args[0], sc) : ",", { got: lists, sure: known } = this.sure(() => this.objects(v.self, sc));
      if (sep === null || !known || !lists.length || lists.some((a) => a.mix || a.n.type !== "ArrayExpression" || a.n.loose || a.n.elements.some((e) => !e || e.type === "SpreadElement") || this.changed(a.n))) return ANY;
      return "(?:" + lists.map((a) => a.n.elements.map((e) => this.shape(e, a.sc, depth + 1)).join(escaped(sep))).join("|") + ")";
    }
    return ANY;
  }
  changed(x) {
    const w = this.written(x);
    return w.vague || w.stores.length + w.more.length + w.from.length > 0;
  }
  /** 一个对象的属性名只可能是哪几个：for (k in o)、Object.keys(o) */
  names(n, sc, depth = 0) {
    const { got, sure } = this.sure(() => this.objects(n, sc)), out = /* @__PURE__ */ new Set();
    if (!sure || depth > 4) return ANY;
    for (const a of got) {
      const { keys, from } = this.keys(a);
      if (a.n.type === "ArrayExpression") out.add("\\d+");
      for (const k of keys) {
        const s = this.h.keyText(k.key, k.computed, k.sc);
        out.add(s !== null ? escaped(s) : this.shape(k.key, k.sc, 1));
      }
      for (const f of from) out.add(this.names(f.n, f.sc, depth + 1));
    }
    return out.has(ANY) ? ANY : out.size ? "(?:" + [...out].join("|") + ")" : "undefined";
  }
}
class GlobalFlow {
  /** outer：这段代码是外面一层 eval 解出来的，外面的流向和那个 eval 所在的作用域（在全局执行的给最外层的） */
  constructor(ast, outer = null, evaluate) {
    this.outer = outer;
    this.evaluate = evaluate;
    this.root = new Scope(null, null, true, null, null);
    this.topThis = outer ? new Set(outer.flow.thisOf(outer.at)) : /* @__PURE__ */ new Set([""]);
    for (const s of ast.program.body) this.go(s, this.root);
    this.link();
    this.settle();
  }
  root;
  fields = /* @__PURE__ */ new Map();
  items = /* @__PURE__ */ new Map();
  isItems = /* @__PURE__ */ new Set();
  fns = /* @__PURE__ */ new Map();
  /** 写死文字的 Function("…")、eval("…")：造出来的函数、执行的结果 */
  made = /* @__PURE__ */ new Map();
  sets = [];
  spoiled = [];
  names = [];
  counts = [];
  stores = [];
  returns = [];
  calls = [];
  callOf = /* @__PURE__ */ new Map();
  looks = [];
  flows = [];
  queue = [];
  /** 正在算哪一句 */
  reading = null;
  /** 数组里放过东西没有：读下标的都看着它 */
  anyItem = new Loc();
  tired = false;
  // 给 flow-objects.ts 看的，见那里的 Host
  defined = [];
  lostStores = /* @__PURE__ */ new Map();
  merges = [];
  classes = /* @__PURE__ */ new Map();
  refs = /* @__PURE__ */ new Map();
  memberRefs = /* @__PURE__ */ new Set();
  blindCalls = false;
  objs = new FlowObjects(this);
  done = { flows: 0, stores: 0, calls: 0 };
  linked = { stores: 0, calls: 0 };
  itemAt = /* @__PURE__ */ new Map();
  texts = /* @__PURE__ */ new Map();
  asked = /* @__PURE__ */ new Set();
  stars = [];
  starOf = /* @__PURE__ */ new Map();
  fnCache = /* @__PURE__ */ new Map();
  nameCache = /* @__PURE__ */ new Map();
  memo = /* @__PURE__ */ new Map();
  version = 0;
  topThis;
  written = [];
  touched = [];
  doubts = [];
  /** 别处已经解出来的代码，放在执行它的地方，接着算 */
  attach(list) {
    for (const a of list) {
      const c = this.callOf.get(a.node);
      if (c) for (const code of a.codes) this.code(a.node, code, a.kind, "", c.sc, a.node, a.called);
    }
    this.link();
    this.settle();
  }
  // ---- 对外 ----
  /** 换掉了哪些内置功能。except：不算这一处 eval 自己里面的 */
  overrides(except = null) {
    const paths = /* @__PURE__ */ new Map(), globals = /* @__PURE__ */ new Set();
    for (const w of this.written) if (!w.from || w.from !== except) paths.set(w.path.join("."), w.path);
    for (const w of this.touched) if (!w.from || w.from !== except) globals.add(w.name);
    if (this.tired) return { paths: [...paths.values()], globals, unsure: "脚本太大，没有查清 eval、atob 这些有没有被改写过" };
    const d = this.doubts.find((x) => !x.sc.from || x.sc.from !== except);
    const tail = " 上的属性，属性名看不出来，eval、atob 这些可能已经不是原来的";
    return { paths: [...paths.values()], globals, unsure: !d ? "" : d.sc.from ? "同一份代码里另一段 eval 会改写 " + d.what + tail : "脚本改写了 " + d.what + tail.replace("，eval", "（第 " + ((d.sc.pos ?? d.at)?.loc?.start.line ?? "?") + " 行），eval") };
  }
  /** 别的 eval 里有没有看 window 上有哪些属性、delete 的 */
  get crossed() {
    return this.looks.some((l) => l.sc.from && l.kind !== "read") || this.calls.some((c) => c.sc.from && isMember(bare$1(c.n.callee)) && /^(?:keys|own|get|has|entries|values|property)/i.test(this.keyText(bare$1(c.n.callee).property, bare$1(c.n.callee).computed, c.sc) ?? "keys"));
  }
  /** 一个调用所在的作用域：给它解出来的那段代码用 */
  scopeOf(call, direct) {
    return direct ? this.callOf.get(call)?.sc ?? this.root : this.root;
  }
  /**
   * 全局对象上多出（少了）names 里的名字以后，执行结果可能不同的地方。at：这份代码里的位置；
   * always：不管写在前面后面都算（delete：eval 声明的变量能删，直接声明的删不掉）
   */
  observers(names, fns) {
    const out = [], add = (sc, at2, always = false) => {
      out.push({ at: sc.pos ?? at2, always });
    };
    const global2 = (n, sc) => this.vals(n, sc).some(isGlobal);
    const hits = (n, computed, sc) => {
      const k = this.keyText(n, computed, sc);
      return k === null || names.has(k);
    };
    for (const l of this.looks) {
      if (l.kind === "delete" && !l.o) {
        if (names.has(l.key)) add(l.sc, l.at, true);
        continue;
      }
      if (l.kind === "read" && !fns.size) continue;
      if (l.kind === "list" ? global2(l.o, l.sc) : l.kind === "delete" ? names.has(this.keyText(l.key, l.computed, l.sc) ?? "") || hits(l.key, l.computed, l.sc) && global2(l.o, l.sc) : hits(l.key, l.computed, l.sc) && global2(l.o, l.sc)) add(l.sc, l.at, l.kind === "delete");
    }
    for (const c of this.calls) {
      const v = this.unwrap(c), k = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, c.sc) : this.vals(v.f, c.sc).map((p) => p.slice(p.lastIndexOf(".") + 1)).find((p) => LISTS.has(p) || ASKS.has(p)) ?? null;
      if (k === null || !LISTS.has(k) && !ASKS.has(k) && k !== "deleteProperty") continue;
      const all = [...v.args ?? [v.more], v.self].filter(Boolean);
      if (!(k === "assign" || k === "extend" ? all.slice(1, v.args ? v.args.length : 1) : all).some((a) => global2(a, c.sc))) continue;
      if (LISTS.has(k)) add(c.sc, c.n);
      else if (!v.args || v.args.filter((a) => !global2(a, c.sc)).some((a) => hits(a, true, c.sc))) add(c.sc, c.n, k === "getOwnPropertyDescriptor" || k === "deleteProperty");
    }
    return out;
  }
  // ---- 走一遍，记下每一处写、每一次调用 ----
  declare(name, sc) {
    let l = sc.vars.get(name);
    if (!l) {
      sc.vars.set(name, l = new Loc());
      if (sc === this.root) this.seed(name, l);
    }
    return l;
  }
  /** 外面一层已经有的名字，带着外面的可能一起算 */
  seed(name, l) {
    const o = this.outer && this.outer.flow.find(name, this.outer.at);
    if (!o) return;
    o.vals.forEach((v) => l.vals.add(v));
    l.defs.push(...o.defs);
    if (o.other) l.other = true;
    if (o.open || o.of) l.open = true;
  }
  /** into：声明在哪个作用域里；sc：写在哪里（eval 里的 var 声明到外面去） */
  declareAll(n, into, sc) {
    for (const k of Object.keys(libExports.getBindingIdentifiers(n))) {
      this.declare(k, into);
      if (into === this.root) this.names.push({ name: k, sc });
    }
  }
  go(n, sc) {
    if (!n) return;
    switch (n.type) {
      case "Identifier": {
        const l = this.refs.get(n.name);
        if (l) l.push(sc);
        else this.refs.set(n.name, [sc]);
        return;
      }
      case "StringLiteral":
      case "NumericLiteral":
        return;
      case "FunctionDeclaration": {
        if (n.id) {
          const l = this.declare(n.id.name, sc.home);
          if (sc !== sc.home && !sc.vars.has(n.id.name)) sc.vars.set(n.id.name, l);
          l.defs.push({ n, sc });
          this.put1(n, { name: n.id.name, sc });
          if (sc.home === this.root) this.names.push({ name: n.id.name, sc });
        }
        this.func(n, sc, false);
        return;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        this.func(n, sc, false);
        return;
      case "ClassDeclaration":
      case "ClassExpression":
        this.klass(n, sc);
        return;
      case "VariableDeclaration":
        for (const d of n.declarations) {
          this.declareAll(d.id, n.kind === "var" ? sc.home : sc, sc);
          if (d.init) {
            this.assign(d.id, { n: d.init, sc }, sc, d);
            if (d.id.type === "Identifier") this.put1(d.init, { name: d.id.name, sc });
          }
          if (d.id.type !== "Identifier") this.kids(d.id, sc);
          this.go(d.init, sc);
        }
        return;
      case "ExpressionStatement":
        this.place(n.expression, sc);
        break;
      case "AssignmentExpression": {
        const op = n.operator, left = bare$1(n.left);
        if (op === "=" || op === "||=" || op === "&&=" || op === "??=") this.assign(n.left, { n: n.right, sc }, sc, n, op === "||=" || op === "??=" || keepsOld(n));
        else if (bare$1(n.left)?.type === "Identifier") {
          this.counts.push({ name: bare$1(n.left).name, sc, add: op === "+=" ? { n: n.right, sc } : null });
          this.names.push({ name: bare$1(n.left).name, sc });
        } else this.other(n.left, sc, n);
        if (op === "=" && left?.type === "Identifier") {
          this.go(n.right, sc);
          return;
        }
        if (op === "=" && isMember(left)) {
          this.member(left, sc, true);
          this.go(n.right, sc);
          return;
        }
        break;
      }
      case "UpdateExpression":
        if (bare$1(n.argument)?.type === "Identifier") {
          this.counts.push({ name: bare$1(n.argument).name, sc, add: null });
          this.names.push({ name: bare$1(n.argument).name, sc });
        } else this.other(n.argument, sc, n);
        break;
      case "UnaryExpression":
        if (n.operator === "delete") {
          const x = bare$1(n.argument);
          if (isMember(x)) {
            this.other(x, sc, n);
            this.looks.push({ kind: "delete", o: x.object, key: x.property, computed: x.computed, sc, at: n });
          } else if (x?.type === "Identifier") this.looks.push({ kind: "delete", o: null, key: x.name, computed: false, sc, at: n });
        }
        break;
      case "BinaryExpression":
        if (n.operator === "instanceof" && bare$1(n.left)?.type === "ThisExpression") {
          let f = sc.fn;
          while (f?.arrow) f = f.up;
          if (f) f.built = true;
        }
        if (n.operator === "in") this.looks.push({ kind: "in", o: n.right, key: n.left, computed: true, sc, at: n });
        break;
      case "MemberExpression":
      case "OptionalMemberExpression":
        this.member(n, sc, false);
        return;
      case "WithStatement": {
        const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos);
        inner.withs = [...sc.withs, { n: n.object, sc }];
        this.go(n.object, sc);
        this.go(n.body, inner);
        return;
      }
      case "ObjectExpression":
        for (const p of n.properties) {
          if (p.type === "SpreadElement") {
            this.looks.push({ kind: "list", o: p.argument, key: null, computed: false, sc, at: p });
            this.go(p.argument, sc);
            continue;
          }
          if (p.computed) this.go(p.key, sc);
          const key = p.computed ? constantText(p.key) : p.key.name ?? constantText(p.key);
          if (p.type === "ObjectMethod") {
            const f = this.func(p, sc, true);
            f.home = { n, sc };
            if (key !== null) f.place = { key };
            this.put(p.key, p.computed, p.kind === "get" ? { n: { type: "FlowLoc", loc: f.ret }, sc } : { n: p, sc }, sc);
          } else {
            this.put(p.key, p.computed, { n: p.value, sc }, sc);
            if (key !== null) this.put1(p.value, { key });
            this.go(p.value, sc);
            const f = this.fns.get(bare$1(p.value));
            if (f && !f.arrow) f.home = { n, sc };
          }
        }
        return;
      case "ArrayExpression":
        for (const e of n.elements) {
          if (e && FLOWS.has(bare$1(e).type)) this.flows.push({ loc: this.itemsOf(n), src: { n: e, sc }, queued: false });
          this.go(e, sc);
        }
        return;
      case "ReturnStatement":
        if (n.argument && sc.fn) this.returns.push({ fn: sc.fn, src: { n: n.argument, sc } });
        break;
      case "ForInStatement":
      case "ForOfStatement": {
        const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos), decl = n.left.type === "VariableDeclaration";
        const target = decl ? n.left.declarations[0].id : n.left;
        if (decl) this.declareAll(target, n.left.kind === "var" ? sc.home : inner, sc);
        if (n.type === "ForOfStatement") this.assign(target, { n: member(n.right, { type: "Identifier", name: "" }, true), sc }, inner, n);
        else {
          this.looks.push({ kind: "list", o: n.right, key: null, computed: false, sc, at: n });
          this.assign(target, { n: { type: "FlowKeys", of: n.right }, sc }, inner, { type: "VariableDeclarator" });
        }
        this.other(target, inner, n, n.type === "ForOfStatement");
        this.go(n.right, sc);
        if (!decl) this.go(n.left, sc);
        this.go(n.body, inner);
        return;
      }
      case "CatchClause": {
        const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos);
        if (n.param) for (const k of Object.keys(libExports.getBindingIdentifiers(n.param))) {
          const l = this.declare(k, inner);
          l.other = l.open = true;
        }
        this.go(n.body, inner);
        return;
      }
      case "BlockStatement":
      case "ForStatement":
      case "SwitchStatement":
        this.kids(n, new Scope(sc, sc.fn, false, sc.from, sc.pos));
        return;
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression": {
        const c = { n, sc, version: -1, as: null, queued: false, synth: null, bag: null, noted: false };
        this.calls.push(c);
        this.callOf.set(n, c);
        this.text(n, sc);
        this.callee(n.callee, n, sc);
        for (const a of n.arguments) {
          this.put1(a, { call: n });
          this.go(a, sc);
        }
        return;
      }
    }
    this.kids(n, sc);
  }
  member(n, sc, called) {
    const k = n.computed ? constantText(n.property) : n.property.name ?? null;
    if (n.computed && k === null) {
      this.looks.push({ kind: "read", o: n.object, key: n.property, computed: true, sc, at: n });
      this.go(n.property, sc);
    }
    if (!called && k !== null) this.memberRefs.add(k);
    this.go(n.object, sc);
  }
  /** 被调用的那个：f(…)、o.f(…)、f.call(…) 不算把 f 拿到别处用 */
  callee(callee, call, sc) {
    const f = bare$1(callee);
    if (f?.type === "Identifier") return;
    if (!isMember(f)) {
      this.put1(f, { run: true });
      this.go(callee, sc);
      return;
    }
    const k = f.computed ? constantText(f.property) : f.property.name ?? null, o = bare$1(f.object);
    if (k === null && call.arguments.length) this.blindCalls = true;
    if ((k === "call" || k === "apply") && (o?.type === "Identifier" || isMember(o) || isFn(o))) {
      if (f.computed) this.go(f.property, sc);
      this.callee(o, call, sc);
    } else this.member(f, sc, true);
  }
  /** 函数写在哪里，第一次的算数 */
  places = /* @__PURE__ */ new Map();
  put1(n, p) {
    const x = bare$1(n);
    if (!isFn(x)) return;
    const f = this.fns.get(x);
    if (f) f.place ??= p;
    else if (!this.places.has(x)) this.places.set(x, p);
  }
  place(n, sc) {
    const x = bare$1(n);
    if (x?.type === "SequenceExpression") {
      for (const y of x.expressions) this.place(y, sc);
      return;
    }
    if (x?.type !== "AssignmentExpression" || x.operator !== "=") return;
    const l = bare$1(x.left), k = isMember(l) ? l.computed ? constantText(l.property) : l.property.name ?? null : null;
    if (l?.type === "Identifier") this.put1(x.right, { name: l.name, sc });
    else if (k !== null) this.put1(x.right, { key: k });
  }
  kids(n, sc) {
    for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
      const v = n[k];
      if (!v) continue;
      if (Array.isArray(v)) {
        for (const x of v) if (x) this.go(x, sc);
      } else this.go(v, sc);
    }
  }
  /** 会改掉这个地方，但是写不成「等于某个表达式」 */
  other(target, sc, at2, valued = false) {
    const x = bare$1(target);
    if (x?.type === "Identifier") {
      this.spoiled.push({ name: x.name, sc });
      if (!valued) this.names.push({ name: x.name, sc });
    } else if (isMember(x)) {
      if (!valued) this.stores.push({ o: x.object, key: x.property, computed: x.computed, sc, at: at2, value: null, keeps: false, global: false, queued: false });
    } else if (x) for (const k of Object.keys(libExports.getBindingIdentifiers(x))) this.spoiled.push({ name: k, sc });
  }
  assign(target, src, sc, at2, keeps = false) {
    const x = bare$1(target);
    if (!x) return;
    if (x.type === "Identifier") {
      if (at2.type !== "VariableDeclarator") for (const w of sc.withs) this.stores.push({ o: w.n, key: { type: "Identifier", name: x.name }, computed: false, sc: w.sc, at: at2, value: src, keeps, global: false, queued: false });
      this.sets.push({ name: x.name, sc, src, loc: null });
      if (at2.type !== "VariableDeclarator") this.names.push({ name: x.name, sc });
      return;
    }
    if (isMember(x)) {
      this.stores.push({ o: x.object, key: x.property, computed: x.computed, sc, at: at2, value: src, keeps, global: false, queued: false });
      return;
    }
    if (x.type === "AssignmentPattern") {
      this.assign(x.left, src, sc, at2);
      this.assign(x.left, { n: x.right, sc }, sc, at2);
      return;
    }
    if (x.type === "ArrayPattern") {
      x.elements.forEach((e, i) => {
        if (e) this.assign(e.type === "RestElement" ? e.argument : e, e.type === "RestElement" ? { n: { type: "ArrayExpression", elements: [] }, sc } : { n: member(src.n, { type: "NumericLiteral", value: i }, true), sc: src.sc }, sc, at2);
      });
      return;
    }
    if (x.type === "ObjectPattern") for (const p of x.properties) if (p.type === "RestElement") this.assign(p.argument, { n: NOTHING, sc }, sc, at2);
    else {
      const k = p.computed ? constantText(p.key) : p.key.name ?? null;
      if (k !== null) this.memberRefs.add(k);
      this.assign(p.value, { n: member(src.n, p.key, p.computed), sc: src.sc }, sc, at2);
    }
  }
  /** 对象字面量、类里写的属性 */
  puts = [];
  put(key, computed, src, sc) {
    if (FLOWS.has(bare$1(src.n)?.type) || INSTANCE[bare$1(src.n)?.type] === "Function") this.puts.push({ key, computed, src, sc });
  }
  /** maybe：只是几种来源里的一种（var o = window; o = o[k]; return o），返回以后当成别的对象 */
  feed(loc, src, maybe = false) {
    loc.defs.push(src);
    loc.readers?.forEach((r) => this.enqueue(r));
    if (FLOWS.has(bare$1(src.n)?.type)) this.flows.push({ loc, src, maybe, queued: false });
  }
  func(n, sc, method) {
    const f = new Fn(n.type === "ArrowFunctionExpression", method, sc.fn), inner = new Scope(sc, f, true, sc.from, sc.pos);
    this.fns.set(n, f);
    f.node = n;
    f.place = this.places.get(n) ?? null;
    if (n.type === "FunctionExpression" && n.id) {
      const l = this.declare(n.id.name, inner);
      l.defs.push({ n, sc });
    }
    n.params.forEach((p, i) => {
      const target = p.type === "TSParameterProperty" ? p.parameter : p, left = target.type === "AssignmentPattern" ? target.left : target;
      if (target.type === "RestElement") {
        f.rest = i;
        for (const k of Object.keys(libExports.getBindingIdentifiers(target))) {
          const l = this.declare(k, inner);
          l.other = l.open = true;
          if (target.argument.type === "Identifier") {
            l.open = false;
            l.of = f;
            f.params[i] = l;
          }
        }
        return;
      }
      let loc;
      if (left.type === "Identifier") {
        loc = this.declare(left.name, inner);
        if (GLOBAL_NAMES.has(left.name)) loc.vals.add("");
      } else {
        loc = new Loc();
        for (const k of Object.keys(libExports.getBindingIdentifiers(left))) this.declare(k, inner);
        this.assign(left, { n: { type: "FlowLoc", loc }, sc: inner }, inner, { type: "VariableDeclarator" });
        this.kids(left, inner);
      }
      loc.other = true;
      loc.of = f;
      if (target.type === "AssignmentPattern") {
        this.feed(loc, { n: target.right, sc: inner });
        this.go(target.right, inner);
      }
      f.params[i] = loc;
    });
    if (n.body.type === "BlockStatement") this.kids(n.body, inner);
    else {
      this.returns.push({ fn: f, src: { n: n.body, sc: inner } });
      this.go(n.body, inner);
    }
    return f;
  }
  klass(n, sc) {
    const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos);
    if (n.id) {
      const l = this.declare(n.id.name, sc);
      l.defs.push({ n, sc });
      if (sc === this.root) this.names.push({ name: n.id.name, sc });
    }
    this.go(n.superClass, sc);
    const own = new Scope(inner, new Fn(false, true, sc.fn), true, sc.from, sc.pos), parts = [], inst = { n: this.objs.inst(n, sc), sc };
    own.fn.home = inst;
    this.classes.set(n, parts);
    for (const m of n.body.body) {
      if (m.computed) this.go(m.key, inner);
      if (m.type === "ClassMethod" || m.type === "ClassPrivateMethod") {
        const f = this.func(m, inner, true), key = m.computed ? constantText(m.key) : m.key.name ?? null;
        f.home = m.static ? { n, sc } : inst;
        if (key !== null && m.kind !== "constructor") f.place = { key };
        if (m.type === "ClassMethod" && m.kind !== "set" && m.kind !== "constructor") parts.push({ key: m.key, computed: m.computed, src: { n: m.kind === "get" ? { type: "FlowLoc", loc: f.ret } : m, sc: inner }, fixed: m.static });
        if (m.kind === "constructor") this.fns.set(n, f);
        else if (m.type === "ClassMethod") this.put(m.key, m.computed, m.kind === "get" ? { n: { type: "FlowLoc", loc: f.ret }, sc: inner } : { n: m, sc: inner }, inner);
      } else if (m.type === "StaticBlock") this.kids(m, own);
      else if (m.value) {
        if (m.key.type !== "PrivateName") {
          parts.push({ key: m.key, computed: m.computed, src: { n: m.value, sc: own }, fixed: !!m.static });
          this.put(m.key, m.computed, { n: m.value, sc: own }, own);
        }
        this.go(m.value, own);
      }
    }
  }
  /** eval("…")、Function("…")、setTimeout("…")：写死的文字，和别处已经解出来的，当成写在这里的代码 */
  depth = 0;
  text(n, sc) {
    const c = bare$1(n.callee);
    let kind = null;
    if (c?.type === "Identifier") kind = c.name === "eval" ? "eval" : c.name === "Function" ? "Function" : /^(?:setTimeout|setInterval|execScript)$/.test(c.name) ? "global" : null;
    else if (isMember(c)) {
      const k = c.computed ? constantText(c.property) : c.property.name;
      kind = k === "eval" || k === "setTimeout" || k === "setInterval" || k === "execScript" ? "global" : k === "constructor" || k === "Function" ? "Function" : null;
    } else if (c?.type === "SequenceExpression" && bare$1(c.expressions[c.expressions.length - 1])?.name === "eval") kind = "global";
    if (!kind || !n.arguments.length || this.depth > 3) return;
    const args = (kind === "Function" ? n.arguments : n.arguments.slice(0, 1)).map(constantText);
    if (args.some((a) => a === null)) return;
    this.code(n, args[args.length - 1], kind, args.slice(0, -1).join(","), sc, sc.from);
  }
  code(n, text, kind, params, sc, from, called = false) {
    let file;
    try {
      file = parseCode(kind === "Function" ? "(function (" + params + "\n) {" + text + "\n})" : text);
    } catch {
      return;
    }
    const body = file.program.body, pos = sc.pos ?? n;
    this.depth++;
    if (kind === "Function") {
      const f = bare$1(body[0]?.expression);
      if (f?.type === "FunctionExpression") {
        this.func(f, new Scope(this.root, null, false, from, pos), false);
        const fn = this.fns.get(f);
        if (called) fn.self.vals.add("");
        this.made.set(n, { fn, called });
      }
    } else {
      const inner = kind === "eval" ? new Scope(sc, sc.fn, false, from, pos) : new Scope(this.root, null, false, from, pos);
      const result = new Fn(true, true, null), last = body[body.length - 1];
      for (const s of body) this.go(s, inner);
      if (last?.type === "ExpressionStatement") this.feed(result.ret, { n: last.expression, sc: inner });
      this.made.set(n, { fn: result, called: true });
    }
    this.depth--;
  }
  // ---- 名字找到变量 ----
  find(name, sc) {
    for (let s = sc; s; s = s.up) {
      const l = s.vars.get(name);
      if (l) return l;
    }
    return this.outer ? this.outer.flow.find(name, this.outer.at) : null;
  }
  read(l) {
    if (this.reading) (l.readers ??= /* @__PURE__ */ new Set()).add(this.reading);
    else l.asked = true;
    return l;
  }
  resolve(name, sc) {
    const r = this.locate(name, sc);
    this.read(r.loc);
    return r;
  }
  locate(name, sc) {
    for (let s = sc; s; s = s.up) {
      const l = s.vars.get(name);
      if (l) return { loc: l, global: s === s.root };
    }
    return sc.root === this.root ? { loc: this.declare(name, this.root), global: true } : { loc: this.outer?.flow.find(name, sc) ?? new Loc(), global: true };
  }
  rootVar(k) {
    return this.read(this.declare(k, this.root));
  }
  /** 属性 k 里放过内置对象 */
  lose(k) {
    const l = this.field(k);
    l.lost = this.stale = true;
    l.readers?.forEach((r) => this.enqueue(r));
  }
  field(k) {
    let l = this.fields.get(k);
    if (!l) this.fields.set(k, l = new Loc(true));
    return l;
  }
  /** 一个写着的数组（对象）里下标、算不出来的属性名放着的东西 */
  itemsOf(node) {
    let l = this.items.get(node);
    if (!l) {
      this.items.set(node, l = new Loc());
      this.isItems.add(l);
    }
    return l;
  }
  /** 问过「是哪个对象」的表达式，和用到它的语句。谁调用了谁、谁等于谁变了（stale），这一轮算完以后重新找一遍，结果变了的才重算 */
  asks = /* @__PURE__ */ new Map();
  /** 用到「某个对象的某个属性」的语句：每一轮都重算 */
  askers = /* @__PURE__ */ new Set();
  stale = false;
  quiet(f) {
    const r = this.reading;
    this.reading = null;
    try {
      return f();
    } finally {
      this.reading = r;
    }
  }
  look(n, sc) {
    let a = this.asks.get(n);
    if (!a) this.asks.set(n, a = { sc, list: this.quiet(() => this.objs.find(n, sc).list), by: /* @__PURE__ */ new Set() });
    if (this.reading) a.by.add(this.reading);
    return a.list;
  }
  again() {
    this.objs.forget();
    for (const [n, a] of this.asks) {
      const list = this.objs.find(n, a.sc).list;
      if (list.length === a.list.length && list.every((o, i) => o.n === a.list[i].n && o.mix === a.list[i].mix)) continue;
      a.list = list;
      for (const r of a.by) this.enqueue(r);
    }
    for (const r of this.askers) this.enqueue(r);
    for (const m of this.inner) for (const r of m.values()) this.fill(r);
  }
  valuesOf(o, k, sc) {
    if (this.reading) this.askers.add(this.reading);
    return this.quiet(() => this.objs.values(o, k, sc));
  }
  /** 一个对象的各个属性合起来可能是什么 */
  inner = [/* @__PURE__ */ new Map(), /* @__PURE__ */ new Map()];
  innerOf(a) {
    const m = this.inner[a.mix ? 1 : 0];
    let r = m.get(a.n);
    if (!r) {
      m.set(a.n, r = { loc: new Loc(), fed: /* @__PURE__ */ new Set(), a });
      this.fill(r);
    }
    return r.loc;
  }
  fill(r) {
    for (const s of this.quiet(() => this.objs.inside(r.a))) if (FLOWS.has(bare$1(s.n)?.type) && !r.fed.has(s.n)) {
      r.fed.add(s.n);
      this.enqueue({ loc: r.loc, src: s, queued: false });
    }
  }
  /** 往 o[看不出来] 里放了东西 */
  hold(o, sc, v) {
    if (v.length) for (const a of this.look(o, sc)) this.pour(this.itemsOf(a.n), v);
  }
  /** o[看不出来] 可能是什么 */
  held(o, sc, add) {
    const some = this.read(this.anyItem).vals.size > 0;
    for (const a of this.look(o, sc)) {
      const l = some ? this.items.get(a.n) : void 0;
      if (l) this.read(l).vals.forEach(add);
      if (a.n.type !== "ArrayExpression" || a.n.synth || a.mix) this.read(this.innerOf(a)).vals.forEach((v) => add(v === "" ? "~" : v));
    }
  }
  link() {
    for (const s of this.sets) {
      s.loc = this.resolve(s.name, s.sc).loc;
      this.feed(s.loc, s.src);
    }
    const spoiled = new Set(this.spoiled.map((s) => this.resolve(s.name, s.sc).loc));
    for (const l of spoiled) {
      l.other = true;
      l.readers?.forEach((r) => this.enqueue(r));
    }
    const stores = this.stores.slice(this.linked.stores), calls2 = this.calls.slice(this.linked.calls);
    this.linked = { stores: this.stores.length, calls: this.calls.length };
    for (const c of this.counts) {
      const l = this.resolve(c.name, c.sc).loc;
      l.counted = true;
      if (c.add) l.adds.push(c.add);
    }
    for (const p of this.puts) {
      const k = this.keyText(p.key, p.computed, p.sc);
      if (k !== null) this.feed(this.field(k), p.src);
    }
    for (const s of stores) this.itemAt.set(s.at, s);
    for (const c of calls2) this.itemAt.set(c.n, c);
    for (const s of stores) if (s.value) {
      const k = this.keyText(s.key, s.computed, s.sc);
      if (k !== null && !isIndex(k)) this.field(k).defs.push(s.value);
    }
    for (const r of this.returns) {
      const x = bare$1(r.src.n), last = x?.type === "SequenceExpression" ? bare$1(x.expressions[x.expressions.length - 1]) : x, l = last?.type === "Identifier" ? this.resolve(last.name, r.src.sc).loc : null, i = l ? r.fn.params.indexOf(l) : -1;
      if (i < 0) {
        this.feed(r.fn.ret, r.src, !!l && l.defs.length > 1);
        continue;
      }
      r.fn.same.add(i);
      r.fn.ret.defs.push(r.src);
      for (const d of l.defs) this.feed(r.fn.ret, d, true);
    }
    for (const c of calls2) {
      const v = this.unwrap(c), f = this.fns.get(v.f);
      if (!f || !v.args || v.f.type !== "ArrowFunctionExpression" && (v.f.type !== "FunctionExpression" || v.f.id)) continue;
      f.params.forEach((p, i) => {
        p.other = spoiled.has(p);
        if (v.args[i]) p.defs.push({ n: v.args[i], sc: c.sc });
      });
    }
    for (const s of stores) if (s.value && !s.computed && bare$1(s.o)?.type === "Identifier" && GLOBAL_NAMES.has(bare$1(s.o).name)) {
      const r = this.resolve(bare$1(s.o).name, s.sc);
      if (r.global && !r.loc.defs.length) this.toGlobal(s, this.declare(s.key.name, this.root));
    }
    this.version++;
    for (const c of calls2) if (c.n.type === "NewExpression") for (const f of this.fnsOf(this.unwrap(c).f, c.sc)) f.fn.built = true;
    for (const list of [this.sets, this.spoiled, this.counts, this.puts, this.returns]) list.length = 0;
  }
  // ---- 算文字 ----
  keyText(n, computed, sc) {
    return computed ? this.textOf(n, sc) : n?.type === "Identifier" ? n.name : n?.type === "PrivateName" ? "#" : constantText(n);
  }
  textOf(n, sc, depth = 0) {
    const x = bare$1(n);
    if (!x || depth > 8) return null;
    if (x.type === "FlowAt") return this.textOf(x.n, x.sc, depth);
    const known = this.texts.get(x) ?? constantText(x);
    if (known !== null && known !== void 0) return known;
    const go = (y) => this.textOf(y, sc, depth + 1);
    if (x.type === "TemplateLiteral") {
      let s = "";
      for (let i = 0; i < x.quasis.length; i++) {
        s += x.quasis[i].value.cooked ?? "";
        if (i < x.expressions.length) {
          const e = go(x.expressions[i]);
          if (e === null) return null;
          s += e;
        }
      }
      return s;
    }
    if (x.type === "BinaryExpression" && x.operator === "+") {
      const a = go(x.left), b = a === null ? null : go(x.right);
      return b === null ? null : a + b;
    }
    if (x.type === "SequenceExpression") return go(x.expressions[x.expressions.length - 1]);
    if (x.type === "AssignmentExpression" && x.operator === "=") return go(x.right);
    if (x.type === "Identifier") {
      if (sc.withs.length) return null;
      const l = this.resolve(x.name, sc).loc;
      return l.defs.length === 1 && !l.other && !l.counted ? this.textOf(l.defs[0].n, l.defs[0].sc, depth + 1) : null;
    }
    if (isMember(x)) {
      const v = this.inLiteral(x, sc);
      return v ? go(v) : null;
    }
    return null;
  }
  /** [a, b][1]、({ k: v }).k：直接写着的那一个 */
  inLiteral(x, sc) {
    const o = bare$1(x.object), k = o?.type === "ArrayExpression" || o?.type === "ObjectExpression" ? this.keyText(x.property, x.computed, sc) : null;
    if (k === null) return null;
    if (o.type === "ArrayExpression") {
      const e = isIndex(k) && !o.elements.some((y) => y?.type === "SpreadElement") ? o.elements[+k] : null;
      return e ?? null;
    }
    const same = o.properties.filter((p) => p.type === "ObjectProperty" && this.keyText(p.key, p.computed, sc) === k);
    return same.length === 1 && o.properties.every((p) => p.type === "ObjectProperty") ? same[0].value : null;
  }
  /** 一定是数字 */
  numeric(n, sc, depth = 0) {
    const x = bare$1(n);
    if (!x || depth > 6) return false;
    if (x.type === "FlowAt") return this.numeric(x.n, x.sc, depth);
    if (x.type === "NumericLiteral" || x.type === "UpdateExpression") return true;
    if (x.type === "UnaryExpression") return x.operator === "-" || x.operator === "+" || x.operator === "~";
    if (x.type === "BinaryExpression") return x.operator === "+" ? this.numeric(x.left, sc, depth + 1) && this.numeric(x.right, sc, depth + 1) : /^(?:[-*/%|&^]|\*\*|<<|>>>?)$/.test(x.operator);
    if (x.type === "AssignmentExpression") return x.operator === "=" ? this.numeric(x.right, sc, depth + 1) : !/^(?:\+|\|\||&&|\?\?)=$/.test(x.operator);
    if (x.type === "ConditionalExpression") return this.numeric(x.consequent, sc, depth + 1) && this.numeric(x.alternate, sc, depth + 1);
    if (x.type !== "Identifier") return false;
    const l = this.resolve(x.name, sc).loc;
    return l.defs.length > 0 && !l.other && [...l.defs, ...l.adds].every((d) => this.numeric(d.n, d.sc, depth + 1));
  }
  /** 属性名里已知的几段文字拼得成 names 里的某一个吗："jsonp" + n、c + "_" + time 都拼不成 eval */
  couldBe(n, sc, names) {
    let re;
    try {
      re = new RegExp("^(?:" + this.objs.shapeOf(n, sc) + ")$");
    } catch {
      return true;
    }
    for (const k of names) if (re.test(k)) return true;
    return false;
  }
  // ---- 一个表达式可能是什么 ----
  thisOf(sc) {
    let f = sc.fn;
    while (f?.arrow && !f.member) f = f.up;
    return f ? this.read(f.self).vals : sc.root === this.root ? this.topThis : this.outer.flow.topThis;
  }
  vals(n, sc, out = []) {
    const x = bare$1(n);
    if (!x) return out;
    const add = (v) => {
      if (!out.includes(v)) out.push(v);
    };
    switch (x.type) {
      case "FlowLoc":
        this.read(x.loc).vals.forEach(add);
        return out;
      case "FlowAt":
        return this.vals(x.n, x.sc, out);
      case "ThisExpression":
        this.thisOf(sc).forEach(add);
        return out;
      case "Identifier": {
        if (x.name === "undefined") return out;
        for (const w of this.objs.throughWith(x, sc)) this.vals(w.n, w.sc, out);
        const r = this.resolve(x.name, sc);
        r.loc.vals.forEach(add);
        if (r.global) {
          if (GLOBAL_NAMES.has(x.name) && (x.name === "window" || x.name === "globalThis" || !r.loc.defs.length)) add("");
          else if (BUILTIN_ROOTS.has(x.name)) add(x.name);
        }
        return out;
      }
      case "AssignmentExpression":
        if (x.operator !== "=") this.vals(x.left, sc, out);
        return this.vals(x.right, sc, out);
      case "LogicalExpression":
        if (x.operator !== "&&") this.vals(x.left, sc, out);
        return this.vals(x.right, sc, out);
      case "ConditionalExpression":
        this.vals(x.consequent, sc, out);
        return this.vals(x.alternate, sc, out);
      case "SequenceExpression":
        return this.vals(x.expressions[x.expressions.length - 1], sc, out);
      case "AwaitExpression":
      case "YieldExpression":
        return this.vals(x.argument, sc, out);
      case "MemberExpression":
      case "OptionalMemberExpression":
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression": {
        let had = this.memo.get(x);
        if (!had) {
          this.memo.set(x, had = []);
          const mine = had, put = (v) => {
            if (!mine.includes(v)) mine.push(v);
          };
          if (isMember(x)) this.ofMember(x, sc, mine, put);
          else this.ofCall(x, sc, mine, put);
        }
        had.forEach(add);
        return out;
      }
      default:
        return out;
    }
  }
  ofMember(x, sc, out, add) {
    const direct = this.inLiteral(x, sc);
    if (direct) {
      this.vals(direct, sc, out);
      return;
    }
    if (bare$1(x.object)?.type === "Identifier" && x.object.name === "arguments" && sc.fn) {
      let f = sc.fn;
      while (f?.arrow) f = f.up;
      if (f) this.read(f.args).vals.forEach(add);
      return;
    }
    const k = this.keyText(x.property, x.computed, sc), os = this.vals(x.object, sc);
    if (k === "defaultView") {
      add("");
      return;
    }
    if (k === null || isIndex(k)) {
      this.held(x.object, sc, add);
      if (k === null && os.some(isGlobal)) {
        let i = this.starOf.get(x);
        if (i === void 0) {
          i = this.stars.push({ n: x.property, sc }) - 1;
          this.starOf.set(x, i);
        }
        add("?" + i);
      }
      return;
    }
    for (const p of os) {
      if (isGlobal(p)) {
        if (GLOBAL_NAMES.has(k)) add(p);
        else if (BUILTIN_ROOTS.has(k)) add(k);
        this.rootVar(k).vals.forEach((v) => add(v === "" ? p : v));
        continue;
      }
      if (k === "__proto__") {
        add(p.endsWith(".prototype") ? "Object.prototype" : "Function.prototype");
        continue;
      }
      if (k === "constructor") {
        add(p.endsWith(".prototype") ? p.slice(0, -10) : "Function");
        continue;
      }
      if (p[0] === "?" ? p.split(".").length < 3 : followed(p, k)) add(p + "." + k);
    }
    if (this.read(this.field(k)).lost) for (const s of this.valuesOf(x.object, k, sc)) this.vals(s.n, s.sc).forEach(add);
    if (k === "constructor" || k === "__proto__") for (const r of this.instance(x.object, sc)) add(k === "constructor" ? r : r + ".prototype");
    if (os.length !== 1 || os[0] !== "") this.read(this.field(k)).vals.forEach((v) => add(v === "" ? "~" : v));
  }
  /** 写死的字符串、数组、函数（变量里的也算）：是哪个内置类型 */
  instance(n, sc, depth = 0) {
    const x = bare$1(n), r = INSTANCE[x?.type];
    if (r) return [r];
    return x?.type === "Identifier" && depth < 4 ? this.resolve(x.name, sc).loc.defs.slice(0, 10).flatMap((d) => this.instance(d.n, d.sc, depth + 1)) : [];
  }
  ofCall(x, sc, out, add) {
    const c = this.callOf.get(x);
    if (!c) return;
    const v = this.unwrap(c), key = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, sc) : null, first = v.args?.[0];
    if (key === "bind") {
      if ((v.args?.length ?? 0) < 2) this.vals(v.f.object, sc, out);
      return;
    }
    if (key === "valueOf") this.vals(v.self, sc, out);
    if (key !== null && PICKS.has(key)) this.held(v.self, sc, add);
    for (const p of this.vals(v.f, sc)) {
      if (SAME.has(p) && first) this.vals(first, sc, out);
      else if ((p === "Object.getPrototypeOf" || p === "Reflect.getPrototypeOf") && first) this.ofMember(member(first, { type: "Identifier", name: "__proto__" }, false), sc, out, add);
      else if (p === "Reflect.get" && first && v.args[1]) this.ofMember(member(first, v.args[1], true), sc, out, add);
    }
    if (x.type === "NewExpression") {
      if (v.f.type === "Identifier" && v.f.name === "Proxy" && first) this.vals(first, sc, out);
      return;
    }
    const maker = isCall(v.f) ? v.f.arguments : v.f.type === "SequenceExpression" || v.f.type === "Identifier" && v.f.name === "eval" || key === "eval" ? x.arguments : null;
    if (maker?.length) {
      const last = this.textOf(maker[maker.length - 1], sc);
      if (last !== null && RETURNS_GLOBAL.test(last) && (!isCall(v.f) || /return/.test(last))) add("");
    }
    const made = this.made.get(x);
    if (made?.called) this.read(made.fn.ret).vals.forEach(add);
    let own = null;
    const sure = (f) => (own ??= new Set(this.valuesOf(v.f.object, key, sc).flatMap((s) => this.look(s.n, s.sc)).map((o) => this.fns.get(o.n)))).has(f);
    for (const f of this.fnsOf(v.f, sc)) {
      this.read(f.fn.ret).vals.forEach((p) => {
        if (key === null || !isRoot(p) || sure(f.fn)) add(p);
      });
      for (const i of f.fn.same) if (v.args?.[i - f.skip]) this.vals(v.args[i - f.skip], sc, out);
    }
  }
  // ---- 调用 ----
  unwrap(c) {
    if (c.as && c.version === this.version) return c.as;
    const sc = c.sc, open = (list) => {
      const out = [];
      for (const a of list) {
        if (a.type !== "SpreadElement") {
          out.push(a);
          continue;
        }
        const inner = this.array(a.argument, sc);
        if (!inner) return null;
        out.push(...inner);
      }
      return out;
    };
    let f = bare$1(c.n.callee), args = open(c.n.arguments), more = args ? null : c.n.arguments.find((a) => a.type === "SpreadElement").argument, given = false;
    let self = isMember(f) ? f.object : null;
    for (let i = 0; i < 4; i++) {
      const k = isMember(f) ? this.keyText(f.property, f.computed, sc) : null;
      if (k === "call" && args) {
        self = args[0] ?? null;
        args = args.slice(1);
        f = bare$1(f.object);
        given = true;
        continue;
      }
      if (k === "apply" && args) {
        if (args.length >= 3 && bare$1(f.object)?.type === "Identifier" && this.vals(f.object, sc).includes("Reflect")) {
          const [g, s, list2] = args;
          f = bare$1(g);
          self = s;
          more = list2;
          args = this.array(list2, sc);
          given = true;
          continue;
        }
        const list = args[1];
        self = args[0] ?? null;
        f = bare$1(f.object);
        args = list ? this.array(list, sc) : [];
        more = list;
        given = true;
        continue;
      }
      if (isCall(f) && isMember(bare$1(f.callee)) && this.keyText(bare$1(f.callee).property, bare$1(f.callee).computed, sc) === "bind") {
        const bound = open(f.arguments);
        self = bound?.[0] ?? null;
        args = bound && args ? [...bound.slice(1), ...args] : null;
        more ??= f.arguments[f.arguments.length - 1];
        f = bare$1(bare$1(f.callee).object);
        given = true;
        continue;
      }
      break;
    }
    c.version = this.version;
    return c.as = { f, self, given, args, more };
  }
  /** f(...list)、f.apply(o, list) 里 list 可能是哪几个数组：每一种的全部参数 */
  spreads(c, v) {
    const at2 = v.given ? -1 : c.n.arguments.findIndex((a) => a.type === "SpreadElement");
    return this.objs.find(v.more, c.sc, true).list.filter((a) => a.n.type === "ArrayExpression" && !a.mix).slice(0, 20).map((a) => [...at2 > 0 ? c.n.arguments.slice(0, at2) : [], ...a.n.elements.filter(Boolean).map((e) => ({ type: "FlowAt", n: e.type === "SpreadElement" ? e.argument : e, sc: a.sc }))]);
  }
  /** 一个写死的数组的内容；看不出来：null */
  array(n, sc) {
    const x = bare$1(n);
    if (x?.type === "ArrayExpression") return x.elements.every((e) => e && e.type !== "SpreadElement") ? x.elements : null;
    if (x?.type === "Identifier") {
      const l = this.resolve(x.name, sc).loc, d = l.defs[0];
      if (l.defs.length === 1 && !l.other && d.sc === sc && bare$1(d.n)?.type === "ArrayExpression") return this.array(d.n, sc);
    }
    return null;
  }
  byName(k) {
    let r = this.nameCache.get(k);
    if (!r) {
      this.nameCache.set(k, []);
      r = (this.fields.get(k)?.defs ?? []).slice(0, 40).flatMap((s) => this.fnsOf(s.n, s.sc));
      this.nameCache.set(k, r);
    }
    return r;
  }
  fnsOf(n, sc, seen = /* @__PURE__ */ new Set()) {
    const x = bare$1(n);
    if (!x || seen.has(x) || seen.size > 60) return [];
    const top = seen.size === 0, had = this.fnCache.get(x);
    if (had && had.version === this.version) return had.out;
    seen.add(x);
    const go = (y, s = sc) => this.fnsOf(y, s, seen);
    let out = [];
    const own = this.fns.get(x) ?? (x.type.startsWith("Class") || /Function|Method/.test(x.type) ? this.outer?.flow.fns.get(x) : void 0);
    if (own) out = [{ fn: own, skip: 0 }];
    else if (x.type === "FlowAt") out = go(x.n, x.sc);
    else if (x.type === "Identifier") out = [...this.objs.throughWith(x, sc), ...this.resolve(x.name, sc).loc.defs].flatMap((d) => go(d.n, d.sc));
    else if (isMember(x)) {
      const d = this.inLiteral(x, sc), k = this.keyText(x.property, x.computed, sc);
      if (d) out = go(d);
      else if (k !== null && !isIndex(k)) {
        out = this.byName(k);
        if (this.vals(x.object, sc).some(isGlobal)) out = [...out, ...this.rootVar(k).defs.flatMap((s) => go(s.n, s.sc))];
      }
    } else if (x.type === "AssignmentExpression") out = go(x.right);
    else if (x.type === "LogicalExpression") out = [...go(x.left), ...go(x.right)];
    else if (x.type === "ConditionalExpression") out = [...go(x.consequent), ...go(x.alternate)];
    else if (x.type === "SequenceExpression") out = go(x.expressions[x.expressions.length - 1]);
    else if (isCall(x) && x.type !== "NewExpression") {
      const made = this.made.get(x), c = this.callOf.get(x);
      if (made && !made.called) out = [{ fn: made.fn, skip: 0 }];
      else if (c) {
        const v = this.unwrap(c);
        if (isMember(v.f) && this.keyText(v.f.property, v.f.computed, sc) === "bind") out = go(v.f.object).map((f) => ({ fn: f.fn, skip: f.skip + Math.max(0, (v.args?.length ?? 1) - 1) }));
        else out = go(v.f).flatMap((f) => f.fn.ret.defs.flatMap((d) => go(d.n, d.sc)));
      }
    } else if (x.type === "NewExpression") {
      const made = this.made.get(x);
      if (made) out = [{ fn: made.fn, skip: 0 }];
    }
    if (out.length > 1) out = out.filter((f, i) => out.findIndex((g) => g.fn === f.fn && g.skip === f.skip) === i).slice(0, 64);
    if (top) this.fnCache.set(x, { version: this.version, out });
    return out;
  }
  // ---- 反复算到不再变 ----
  /** 多了几种可能；真多了的，用到它的语句重新排队 */
  pour(into, from) {
    let more = false;
    for (const v of from) if (into.narrow === true && isRoot(v)) {
      if (!into.lost) into.lost = more = true;
    } else if (v[0] !== "?" && !into.vals.has(v) && !(v === "~" && (into.narrow || into.vals.has("")))) {
      into.vals.add(v);
      more = true;
      if (into.asked && !isGlobal(v)) this.stale = true;
    }
    if (!more) return;
    into.readers?.forEach((r) => this.enqueue(r));
    if (!this.anyItem.vals.size && this.isItems.has(into)) {
      this.anyItem.vals.add("");
      this.anyItem.readers?.forEach((r) => this.enqueue(r));
    }
  }
  enqueue(r) {
    if (!r.queued) {
      r.queued = true;
      this.queue.push(r);
    }
  }
  solve() {
    this.nameCache.clear();
    const add = (list, from) => {
      for (let i = from; i < list.length; i++) this.enqueue(list[i]);
    };
    add(this.flows, this.done.flows);
    add(this.stores, this.done.stores);
    add(this.calls, this.done.calls);
    this.done = { flows: this.flows.length, stores: this.stores.length, calls: this.calls.length };
    let left = (this.flows.length + this.stores.length + this.calls.length) * 30 + 1e5;
    for (let i = 0, round = 0; ; i++) {
      if (i >= this.queue.length) {
        if (!this.stale || ++round > 6) break;
        this.stale = false;
        i = -1;
        this.queue.length = 0;
        this.memo.clear();
        this.reading = null;
        this.again();
        if (!this.queue.length) break;
        continue;
      }
      if (--left < 0) {
        this.tired = true;
        break;
      }
      const it = this.queue[i];
      it.queued = false;
      this.reading = it;
      this.memo.clear();
      if (it.loc) {
        const v = this.vals(it.src.n, it.src.sc);
        this.pour(it.loc, it.maybe ? v.filter((p) => !isGlobal(p)) : v);
      } else if ("value" in it) {
        if (it.value) this.store(it);
      } else this.invoke(it);
      if (i > 5e4) {
        this.queue.splice(0, i + 1);
        i = -1;
      }
    }
    this.queue.length = 0;
    this.reading = null;
    this.memo.clear();
  }
  /** o.k = v */
  store(s) {
    const v = this.vals(s.value.n, s.value.sc), key = this.keyText(s.key, s.computed, s.sc);
    if (v.length) if (key === null || isIndex(key)) this.hold(s.o, s.sc, v);
    else {
      this.pour(this.field(key), v);
      if (v.some(isRoot)) {
        const l2 = this.lostStores.get(key);
        if (!l2?.includes(s)) {
          if (l2) l2.push(s);
          else this.lostStores.set(key, [s]);
          this.lose(key);
        }
      }
    }
    if (key === null || s.global && !v.length || !this.vals(s.o, s.sc).some(isGlobal)) return;
    const l = this.declare(key, this.root);
    if (!s.global) this.toGlobal(s, l);
    this.pour(l, v);
  }
  /** window.k = v：最外层的 k 多了一个来源 */
  toGlobal(s, l) {
    s.global = true;
    l.defs.push(s.value);
    this.version++;
    this.stale = true;
    this.nameCache.clear();
    l.readers?.forEach((r) => this.enqueue(r));
  }
  called(fn, call, skip, bind) {
    const had = fn.callers?.get(call);
    if (fn.crowded || had && had.skip === skip) return;
    if (had || (fn.callers?.size ?? 0) >= 40) fn.crowded = true;
    else (fn.callers ??= /* @__PURE__ */ new Map()).set(call, { call, skip, bind });
    if (fn.asked) this.stale = true;
  }
  /** Object.defineProperty(o, k, { value: v }) 当成 o[k] = v；Object.assign(o, p) 里的也到了 o 里；描述符的 value */
  note(c, args) {
    const paths = this.vals(this.unwrap(c).f, c.sc), sc = c.sc;
    if (paths.includes("Object.getOwnPropertyDescriptor") || paths.includes("Reflect.getOwnPropertyDescriptor")) {
      c.noted = true;
      this.lose("value");
      return;
    }
    if (paths.includes("Object.assign")) {
      c.noted = true;
      for (const a of args.slice(1)) this.merges.push({ to: { n: args[0], sc }, from: { n: a, sc } });
      for (const k of this.lostStores.keys()) this.lose(k);
      return;
    }
    if (args.length < 3 || !paths.some((p) => BY_KEY.has(p) && p !== "Reflect.deleteProperty")) return;
    c.noted = true;
    const s = { o: args[0], key: args[1], computed: true, sc, at: c.n, value: { n: paths.includes("Reflect.set") ? args[2] : member(args[2], { type: "Identifier", name: "value" }, false), sc }, keeps: false, global: false, queued: false };
    this.defined.push(s);
    this.enqueue(s);
  }
  invoke(c) {
    const v = this.unwrap(c), sc = c.sc, made = c.n.type === "NewExpression", key = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, sc) : null;
    const bind = key === "bind", targets = this.fnsOf(bind ? v.f.object : v.f, sc), args = bind ? v.args?.slice(1) ?? null : v.args, self = bind ? v.args?.[0] : v.self;
    if (targets.length) {
      const values = args?.map((a) => this.vals(a, sc)), inside2 = [];
      if (!args) this.held(v.more, sc, (p) => {
        inside2.push(p);
      });
      const rest = args ? [] : [...this.vals(v.more, sc), ...inside2, ...bare$1(v.more)?.name === "arguments" && sc.fn ? this.read(sc.fn.args).vals : []];
      const own = made ? [] : !self || bare$1(self)?.type === "NullLiteral" || bare$1(self)?.name === "undefined" ? [""] : this.vals(self, sc);
      for (const { fn, skip } of targets) {
        this.called(fn, c, skip, bind);
        if (values) values.forEach((a, i) => {
          if (!a.length) return;
          this.pour(fn.args, a);
          const p = fn.params[i + skip];
          if (p) this.pour(p, bare$1(args[i])?.type === "Identifier" ? a.filter((v2) => v2 !== "~") : a);
        });
        else {
          this.pour(fn.args, rest);
          for (const p of fn.params) if (p) this.pour(p, rest);
        }
        if (!fn.arrow && !fn.member && !made) this.pour(fn.self, fn.built ? [...own].filter((p) => !isGlobal(p)) : own);
      }
      return;
    }
    if (args && args.length > 1 && !c.noted) this.note(c, args);
    if ((key === "push" || key === "unshift" || key === "set") && args) for (const a of args) this.hold(self, sc, this.vals(a, sc));
    if (args?.some((a) => {
      const y = bare$1(a)?.type;
      return y === "FunctionExpression" || y === "ArrowFunctionExpression" || y === "Identifier";
    })) {
      const given = /* @__PURE__ */ new Set();
      if (key !== null && key !== "then") this.held(self, sc, (p) => given.add(p));
      for (const a of args) this.vals(a, sc).forEach((p) => given.add(p));
      const list = [...given];
      if (list.length) {
        for (const a of args) for (const { fn } of this.fnsOf(a, sc)) for (const p of fn.params) if (p) this.pour(p, list);
      }
    }
  }
  /** 这个名字是最外层的吗（eval 里的函数声明同时放在它自己的块里） */
  atTop(name, sc) {
    const r = this.resolve(name, sc);
    return r.global || r.loc === this.root.vars.get(name);
  }
  // ---- 改写了什么 ----
  /** 上一次请解释器算属性名的时候，知道多少处改写 */
  blocked = -1;
  settle() {
    const { evaluate } = this;
    for (let i = 0; i < 8; i++) {
      this.solve();
      this.record();
      const paths = new Map(this.written.map((w) => [w.path.join("."), w.path]));
      if (this.texts.size && this.blocked >= 0 && paths.size > this.blocked && i < 6) {
        this.texts.clear();
        this.asked.clear();
        this.version++;
        this.blocked = -1;
        this.record();
      }
      const asks = !evaluate ? [] : this.doubts.filter((d) => d.key && !d.sc.pos && !bare$1(d.key).type.startsWith("Flow") && !this.asked.has(bare$1(d.key)));
      if (!asks.length) return;
      this.blocked = paths.size;
      const got = evaluate(asks.map((d) => ({ n: bare$1(d.key), at: d.at })), [...paths.values()]);
      let more = false;
      asks.forEach((d, k) => {
        this.asked.add(bare$1(d.key));
        const s = got[k];
        if (s !== null) {
          this.texts.set(bare$1(d.key), s);
          more = true;
          const it = this.itemAt.get(d.at);
          if (it) this.enqueue(it);
        }
      });
      if (!more) return;
      this.version++;
    }
  }
  record() {
    this.objs.forget();
    this.record1();
  }
  record1() {
    this.written = [];
    this.touched = [];
    this.doubts = [];
    const add = (path, from) => {
      if (path.length === 1) this.touched.push({ name: path[0], from });
      if (path.length === 1 ? BUILTIN_NAMES.has(path[0]) : BUILTIN_ROOTS.has(path[0])) this.written.push({ path, from });
    };
    for (const x of this.names) if (BUILTIN_NAMES.has(x.name) && this.atTop(x.name, x.sc)) add([x.name], x.sc.from);
    const touch = (o, key, k, sc, at2, keeps = false, ksc = sc) => {
      let known = false;
      const doubt = (what, node, s) => {
        this.doubts.push({ what, key: node, sc: s, at: at2 });
      };
      for (const p of this.vals(o, sc)) {
        if (isGlobal(p)) {
          known = true;
          if (k !== null) add([k], sc.from);
          else if (!keeps && (!key || this.couldBe(key, ksc, BUILTIN_NAMES))) doubt("window", key, ksc);
          continue;
        }
        if (p[0] === "?") {
          const [id2, ...rest] = p.slice(1).split("."), star = this.stars[+id2], deep = rest[0] === "prototype";
          if (keeps || rest.length > 1 || rest.length === 1 && !deep || k !== null && !(deep ? METHODS : STATICS).has(k) && !BUILTIN_NAMES.has(k)) continue;
          if (this.couldBe(star.n, star.sc, ROOTS_AND_GLOBALS)) doubt("window", star.n, star.sc);
          continue;
        }
        const segs = p.split(".");
        if (k !== null) add([...segs, k], sc.from);
        else if (!keeps && (segs.length === 1 || segs.length === 2 && segs[1] === "prototype") && (!key || this.couldBe(key, ksc, segs.length === 1 ? STATICS : METHODS))) doubt(p, key, ksc);
      }
      if (!known && k !== null && BUILTIN_NAMES.has(k) && !this.ordinary(o, sc)) add([k], sc.from);
    };
    for (const s of this.stores) touch(s.o, s.key, this.keyText(s.key, s.computed, s.sc), s.sc, s.at, s.keeps);
    const spread = (o, from, sc, osc, at2, seen = /* @__PURE__ */ new Set()) => {
      const { list, partial } = this.objs.find(from, sc, true);
      if (partial) touch(o, null, null, osc, at2);
      for (const a of list) {
        if (seen.has(a.n)) continue;
        seen.add(a.n);
        const { keys, from: more } = this.objs.keysIn(a);
        for (const q of keys) touch(o, q.key, this.keyText(q.key, q.computed, q.sc), osc, q.at && (q.computed || !/^Object/.test(q.at.type)) ? q.at : at2, false, q.sc);
        for (const s of more) spread(o, s.n, s.sc, osc, at2, seen);
      }
    };
    for (const c of this.calls) {
      if (c.n.type === "NewExpression") continue;
      const v = this.unwrap(c), sc = c.sc, paths = this.vals(v.f, sc), args = v.args && bare$1(v.args[0])?.type === "BooleanLiteral" ? v.args.slice(1) : v.args;
      const key = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, sc) : v.f.type === "Identifier" ? v.f.name : null;
      const byKey = paths.some((p) => BY_KEY.has(p)), byObject = paths.some((p) => BY_OBJECT.has(p));
      if (key === "__defineGetter__" || key === "__defineSetter__" || paths.some((p) => /\.__define[GS]etter__$/.test(p))) {
        if (args?.[0]) touch(v.self ?? { type: "ThisExpression" }, args[0], this.textOf(args[0], sc), sc, c.n);
        else if (!args) touch(v.self, null, null, sc, c.n);
        continue;
      }
      if (key === "bind") {
        const inner = this.vals(v.f.object, sc);
        if (args && args.length > 1 && inner.some((p) => BY_KEY.has(p) || BY_OBJECT.has(p))) touch(args[1], null, null, sc, c.n);
        continue;
      }
      if (!byKey && !byObject && this.fnsOf(v.f, sc).length) continue;
      const named = key !== null && !byKey && !byObject;
      const lists = args ? [args] : byKey || byObject || named && (NAMED_KEY.has(key) || NAMED_OBJECT.has(key)) ? this.spreads(c, v) : [];
      const inside2 = () => {
        const out = this.vals(v.more, sc).slice();
        this.held(v.more, sc, (p) => {
          out.push(p);
        });
        return out;
      };
      if (byKey || named && NAMED_KEY.has(key) && (key !== "set" || !args || args.length > 2)) {
        for (const l of lists) if (l[1]) touch(l[0], l[1], this.textOf(l[1], sc), sc, c.n);
        if (!args && !lists.length && inside2().some(isGlobal)) this.doubts.push({ what: "window", key: null, sc, at: c.n });
        continue;
      }
      if (byObject || named && NAMED_OBJECT.has(key)) {
        for (const l of lists) if (this.vals(l[0], sc).length) for (const a of l.slice(1)) spread(l[0], a, sc, sc, c.n);
        if (!args) {
          const to = v.given ? null : c.n.arguments[0];
          if (to && to.type !== "SpreadElement" ? this.objs.find(v.more, sc, true).partial && this.vals(to, sc).length : !lists.length && inside2().some(isGlobal)) this.doubts.push({ what: "window", key: null, sc, at: c.n });
        }
        continue;
      }
      if (args && (key === null || v.given || v.f.type === "Identifier") && !paths.some((p) => !isGlobal(p))) for (const a of args.slice(1)) {
        const s = this.textOf(a, sc);
        if (s !== null && BUILTIN_NAMES.has(s)) add([s], sc.from);
      }
    }
  }
  /** 看得出来是脚本自己造的对象、函数：lodash.escape = …、var o = {}; o.eval = … */
  ordinary(n, sc, depth = 0) {
    const x = bare$1(n);
    if (!x || depth > 6) return false;
    if (INSTANCE[x.type] || x.type === "NewExpression") return true;
    if (x.type !== "Identifier") return false;
    const l = this.resolve(x.name, sc).loc;
    return l.defs.length > 0 && !l.other && !l.vals.size && l.defs.every((d) => this.ordinary(d.n, d.sc, depth + 1));
  }
}
function keepsOld(n) {
  let v = bare$1(n.right);
  while (v?.type === "AssignmentExpression" && v.operator === "=") v = bare$1(v.right);
  return v?.type === "LogicalExpression" && (v.operator === "||" || v.operator === "??") && libExports.isNodesEquivalent(bare$1(v.left), bare$1(n.left));
}
function shadowedIn(program) {
  const out = /* @__PURE__ */ new Set(), add = (n) => {
    for (const k of Object.keys(libExports.getBindingIdentifiers(n))) if (BUILTIN_NAMES.has(k)) out.add(k);
  };
  walk$1(program, (n) => {
    if ((n.type === "VariableDeclarator" || n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id) add(n.id);
    if (libExports.isFunction(n)) n.params.forEach((p) => add(p));
    if (n.type === "AssignmentExpression" && n.left.type === "Identifier") add(n.left);
  });
  return [...out].map((k) => [k]);
}
const cache$1 = /* @__PURE__ */ new WeakMap();
function look(root, skip = null) {
  const had = skip ? void 0 : cache$1.get(root);
  if (had) return had;
  const out = { ids: /* @__PURE__ */ new Set(), props: /* @__PURE__ */ new Set(), strings: /* @__PURE__ */ new Set(), evals: false };
  const visit = (n) => {
    if (!n || n === skip) return;
    if (n.type === "Identifier") {
      out.ids.add(n.name);
      return;
    }
    if (n.type === "StringLiteral") {
      if (n.value.length < 200) out.strings.add(n.value);
      return;
    }
    if (n.type === "TemplateLiteral" || n.type === "BinaryExpression" || n.type === "TaggedTemplateExpression") {
      const s = constantText(n);
      if (s !== null && s.length < 200) out.strings.add(s);
    }
    if (n.type === "WithStatement" || n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "eval") out.evals = true;
    const plainKey = (libExports.isMemberExpression(n) || libExports.isOptionalMemberExpression(n)) && !n.computed ? "property" : (libExports.isObjectMember(n) || libExports.isClassProperty(n) || libExports.isClassMethod(n)) && !n.computed && !(libExports.isObjectProperty(n) && n.shorthand) ? "key" : null;
    for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (k === plainKey) {
        if (libExports.isIdentifier(c)) out.props.add(c.name);
        else if (libExports.isStringLiteral(c)) out.props.add(c.value);
        continue;
      }
      if (Array.isArray(c)) c.forEach(visit);
      else visit(c);
    }
  };
  visit(root);
  if (!skip) cache$1.set(root, out);
  return out;
}
function calls(root) {
  let hit = false;
  const visit = (n) => {
    if (!n || hit || libExports.isFunction(n)) return;
    if (libExports.isCallExpression(n) || libExports.isNewExpression(n) || libExports.isOptionalCallExpression(n) || libExports.isTaggedTemplateExpression(n) || libExports.isAwaitExpression(n) || libExports.isYieldExpression(n)) {
      hit = true;
      return;
    }
    for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (Array.isArray(c)) c.forEach(visit);
      else visit(c);
    }
  };
  visit(root);
  return hit;
}
const deletes = (root, names) => someNode(root, (n) => {
  if (n.type !== "UnaryExpression" || n.operator !== "delete") return false;
  let x = n.argument;
  while (x.type === "ParenthesizedExpression") x = x.expression;
  return names.includes(libExports.isMemberExpression(x) ? (x.computed ? constantText(x.property) : libExports.isIdentifier(x.property) ? x.property.name : null) ?? "" : x.name);
});
function hoistTrouble({ vars, fns, parents, stmt, proven, known, code, flow }) {
  const names = [...vars, ...fns];
  if (!names.length) return null;
  const holder = [...parents].reverse().find((n) => libExports.isFunction(n) || libExports.isProgram(n));
  const top = libExports.isProgram(holder), list = libExports.isProgram(holder) ? holder.body : libExports.isBlockStatement(holder.body) ? holder.body.body : [];
  const early = (k2) => "里面声明的 " + k2 + " 展开以后会提前到开头，别处的代码看得出来";
  const gone = "里面声明的 " + names[0] + " 后来会被 delete，直接写出来的声明删不掉";
  if (deletes(code, names) || !top && deletes(holder, names)) return gone;
  if (!list.includes(stmt)) {
    if (top) return "写在条件、循环或者块里，" + early(names[0]);
    const rest = look(holder, stmt), k2 = names.find((x) => rest.ids.has(x));
    return k2 ? early(k2) : rest.evals ? "同一个函数里还有别的 eval，" + early(names[0]) : null;
  }
  const at2 = list.indexOf(stmt);
  const before = [...top ? [] : holder.params, ...list.slice(0, at2).filter((s) => !libExports.isFunctionDeclaration(s)).map((s) => known.get(s) ?? s)];
  const ran = !proven && before.some(calls), seen = before.map((n) => look(n));
  if (!proven && seen.some((s) => s.evals)) return "前面还有没解开的 eval，" + early(names[0]);
  for (const k2 of names) {
    const isFn2 = fns.has(k2);
    if (seen.some((s) => s.ids.has(k2)) && !(proven && top && !isFn2)) return early(k2);
    if (top && seen.some((s) => s.strings.has(k2) || isFn2 && s.props.has(k2))) return early(k2);
  }
  if (top) {
    const inside2 = (n, s) => n.start >= s.start && n.end <= s.end;
    for (const o of flow().observers(new Set(names), fns)) {
      if (o.always) return gone;
      if (!proven && list.some((s, i) => (libExports.isFunctionDeclaration(s) ? ran : i < at2) && inside2(o.at, s))) return "前面查过 window 上有哪些属性，" + early(names[0]);
    }
  }
  if (!ran) return null;
  const later = list.filter((s) => libExports.isFunctionDeclaration(s)).map((s) => look(s)), k = names.find((x) => later.some((s) => s.ids.has(x)));
  if (k) return early(k);
  const f = [...fns][0];
  return top && f ? "前面执行过别的代码，" + early(f) : null;
}
const MAX_LAYERS = 10;
const TOTAL_MS = 8e3;
const unpackLimit = { ms: TOTAL_MS };
const tried = /* @__PURE__ */ new Set();
const END = "*/";
const LATE = "时间不够：这份脚本太大或者电脑正忙，从这里开始没有看";
const hinted = (source) => /\beval\b|\bFunction\b|\bconstructor\b|~\[\]|ﾟ/.test(source);
const cache = /* @__PURE__ */ new Map();
function unpackScript(source, ast, verified) {
  if (!hinted(source) && !isJsfuck(source)) return null;
  const key = [...verified ?? []].join() + "\n" + source, had = cache.get(key);
  if (had !== void 0) return had;
  const u = new Unpacker(Date.now() + unpackLimit.ms, 0, verified ?? /* @__PURE__ */ new Set()), out = u.run(source, ast ?? null);
  if (u.late && !tried.has(key)) {
    if (tried.size >= 6) tried.clear();
    tried.add(key);
    return out;
  }
  if (cache.size >= 6) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}
function reasonOf(e) {
  if (e instanceof Bail2) return e.message;
  if (e instanceof Thrown) return "算到一半代码自己报错了" + (e.value instanceof Obj && typeof e.value.props.get("message") === "string" ? "：" + String(e.value.props.get("message")).slice(0, 100) : "");
  if (e instanceof RangeError && /call stack/i.test(e.message)) return "嵌套太深";
  throw e;
}
const bare = (n) => {
  let x = n;
  while (libExports.isParenthesizedExpression(x)) x = x.expression;
  return x;
};
const keyName = (n) => n.computed ? libExports.isStringLiteral(n.property) ? n.property.value : null : libExports.isIdentifier(n.property) ? n.property.name : null;
function isEvalCallee(n) {
  const c = bare(n);
  if (libExports.isIdentifier(c, { name: "eval" })) return true;
  if (libExports.isSequenceExpression(c)) return isEvalCallee(c.expressions[c.expressions.length - 1]);
  return libExports.isMemberExpression(c) && keyName(c) === "eval" && libExports.isIdentifier(c.object) && GLOBAL_NAMES.has(c.object.name);
}
function readable(n, source, verified) {
  const x = bare(n);
  if (libExports.isTemplateLiteral(x)) return x.expressions.length === 0;
  if (!libExports.isStringLiteral(x)) return false;
  if (verified.has(x.start + ":" + x.end)) return false;
  const raw = source.slice(x.start ?? 0, x.end ?? 0), escapes = raw.match(/\\x[\da-fA-F]{2}|\\u[\da-fA-F]{4}|\\[0-7]{2,3}/g);
  return !escapes || escapes.join("").length * 2 < raw.length;
}
function declaredIn(body) {
  const out = { vars: /* @__PURE__ */ new Set(), fns: /* @__PURE__ */ new Set(), lexical: /* @__PURE__ */ new Set() };
  for (const s of body) {
    if (libExports.isFunctionDeclaration(s) && s.id) out.fns.add(s.id.name);
    else if (libExports.isClassDeclaration(s) && s.id) out.lexical.add(s.id.name);
    else if (libExports.isVariableDeclaration(s) && s.kind !== "var") for (const k of Object.keys(libExports.getBindingIdentifiers(s))) out.lexical.add(k);
  }
  const visit = (n) => {
    if (!n || libExports.isExpression(n) || libExports.isFunction(n) || libExports.isClass(n)) return;
    if (libExports.isVariableDeclaration(n) && n.kind === "var") for (const k of Object.keys(libExports.getBindingIdentifiers(n))) out.vars.add(k);
    for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (Array.isArray(c)) c.forEach(visit);
      else visit(c);
    }
  };
  body.forEach(visit);
  return out;
}
function namesIn(n) {
  const out = /* @__PURE__ */ new Set();
  const visit = (x) => {
    if (!x) return;
    if (libExports.isIdentifier(x)) {
      out.add(x.name);
      return;
    }
    for (const k of libExports.VISITOR_KEYS[x.type] ?? []) {
      if ((libExports.isMemberExpression(x) || libExports.isOptionalMemberExpression(x)) && k === "property" && !x.computed || libExports.isObjectProperty(x) && k === "key" && !x.computed && !x.shorthand) continue;
      const c = x[k];
      if (Array.isArray(c)) c.forEach(visit);
      else visit(c);
    }
  };
  visit(n);
  return out;
}
function usesOwn(body) {
  const out = { self: false, args: false, returns: false, meta: false };
  const visit = (n) => {
    if (!n || libExports.isFunction(n) && !libExports.isArrowFunctionExpression(n)) return;
    if (libExports.isThisExpression(n) || libExports.isMetaProperty(n)) out.self = true;
    if (libExports.isSuper(n) || libExports.isMetaProperty(n)) out.meta = true;
    if (libExports.isIdentifier(n, { name: "arguments" })) out.args = true;
    if (libExports.isReturnStatement(n)) out.returns = true;
    for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (Array.isArray(c)) c.forEach(visit);
      else visit(c);
    }
  };
  body.forEach(visit);
  return out;
}
class Unpacker {
  /** outside：外面几层改写过的内置功能，里面执行的时候已经不是原来的了；outsideUnsure：外面有说不准改了谁的写法 */
  constructor(deadline, depth, verified, outside = [], outsideUnsure = "", around = null) {
    this.deadline = deadline;
    this.depth = depth;
    this.verified = verified;
    this.outside = outside;
    this.outsideUnsure = outsideUnsure;
    this.around = around;
  }
  rejected = [];
  /** 全局对象流到了哪里、这份代码改写过哪些内置功能：第一次要用的时候才走一遍 */
  own = null;
  /** 逐处解出来的内容：第一遍解完才知道，知道以后放在一起再算一遍 */
  attached = [];
  /** 每一处解的时候知道多少处改写：后来变多了的要重新看 */
  seen = /* @__PURE__ */ new Map();
  stateOf(flow, node) {
    const o = flow.overrides(node);
    return [o.paths.length, o.globals.size, o.unsure].join();
  }
  /** 从头执行解出来的那一处 */
  whole = [];
  hoisted = false;
  /** 时间到了，后面的没有看 */
  late = false;
  /** 已经解开的 eval 语句，里面是什么代码 */
  known = /* @__PURE__ */ new Map();
  /** source：和 ast 的位置对得上的源码；对不上（长加法改写过）时为空 */
  changed(ast, source) {
    if (this.own) return this.own;
    this.own = new GlobalFlow(ast, this.around, source === null ? void 0 : (asks, blocked) => {
      const m = this.interp(this.left, [...this.outside, ...blocked]), table = /* @__PURE__ */ new Map(), out = asks.map(() => null), at2 = new Set(asks.map((a) => a.at));
      const enter = (p) => asks.forEach((a, i) => {
        if (a.at !== p.node) return;
        try {
          const v = m.evaluate(a.n, new Lookup(m, source, p, /* @__PURE__ */ new Set(), /* @__PURE__ */ new Set(), table).envAt(p.scope), source);
          if (typeof v === "string" || typeof v === "number") out[i] = String(v);
        } catch (e) {
          reasonOf(e);
        }
      });
      traverseWhere(ast, (n) => at2.has(n), { enter(p) {
        if (at2.has(p.node)) enter(p);
      } });
      return out;
    });
    if (this.whole.length) this.own.attach(this.whole);
    return this.own;
  }
  interp(ms, blocked) {
    const m = new Interp({ ms });
    for (const p of blocked) m.forbid(p);
    return m;
  }
  get left() {
    return Math.max(50, this.deadline - Date.now());
  }
  run(source, given) {
    if (isJsfuck(source)) return this.jsfuck(source);
    let ast = given, flat2 = null;
    if (!ast) {
      try {
        ast = parseCode(source);
      } catch (e) {
        if (!/call stack/i.test(String(e?.message))) return null;
      }
    }
    if (!ast) {
      flat2 = flattenLongSums(source);
      if (!flat2) return null;
      try {
        ast = parseCode(flat2.code);
      } catch {
        return null;
      }
    }
    const splices = [], sites = [];
    const text = flat2 ? flat2.code : source, back = flat2 ? flat2.toOriginal : (p) => p;
    const whole = this.wholeProgram(ast, text, !flat2);
    if (whole) {
      sites.push({ ...whole.site, start: back(whole.site.start), end: back(whole.site.end) });
      for (const s of whole.splices) splices.push({ ...s, start: back(s.start), end: back(s.end) });
    }
    if (this.whole.length) this.own?.attach(this.whole);
    if (!flat2) {
      const had = { sites: sites.slice(), splices: splices.slice(), rejected: this.rejected.slice() };
      this.eachSite(ast, source, sites, splices);
      if (this.own && this.attached.length + this.whole.length > 1) {
        const flow = this.own;
        flow.attach(this.attached);
        if (this.attached.some((a) => this.seen.get(a.node) !== this.stateOf(flow, a.node)) || this.hoisted && flow.crossed) {
          sites.splice(0, sites.length, ...had.sites);
          splices.splice(0, splices.length, ...had.splices);
          this.rejected.splice(0, this.rejected.length, ...had.rejected);
          this.eachSite(ast, source, sites, splices);
        }
      }
    }
    if (!sites.length && !this.rejected.length) return null;
    splices.sort((a, b) => a.start - b.start || a.end - b.end);
    let code = "", at2 = 0;
    for (const s of splices) {
      code += source.slice(at2, s.start) + s.replaced;
      at2 = s.end;
    }
    return { code: code + source.slice(at2), splices, sites, rejected: this.rejected.map((r) => ({ ...r, start: back(r.start) })) };
  }
  /** 交出来的代码里可能还有一层 */
  deeper(over, ast, source, noted) {
    const { code, node } = over, none = { code, layers: 0, kinds: [], hidden: [] };
    if (this.depth + 1 >= MAX_LAYERS || !hinted(code) && !isJsfuck(code)) return none;
    const flow = ast ? this.changed(ast, source) : null, outer = flow?.overrides(node);
    const inner = new Unpacker(
      this.deadline,
      this.depth + 1,
      /* @__PURE__ */ new Set(),
      [...this.outside, ...outer ? [...outer.paths, ...shadowedIn(ast.program)] : []],
      noted ? "" : this.outsideUnsure || outer?.unsure || "",
      flow ? { flow, at: flow.scopeOf(node, over.kind === "eval" && over.direct) } : null
    ), r = inner.run(code, null);
    if (inner.late) this.late = true;
    for (const x of r?.rejected ?? []) this.reject(node.start ?? 0, /^里面/.test(x.reason) ? x.reason : "里面一层没有解开：" + x.reason);
    if (!r || !r.sites.length) return none;
    return { code: r.code, layers: Math.max(...r.sites.map((s) => s.layers)), kinds: r.sites.map((s) => s.kind), hidden: r.sites.flatMap((s) => [...s.inlined ? [] : [s.code], ...s.hidden ?? []]) };
  }
  reject(start, reason) {
    if (!this.rejected.some((r) => r.start === start && r.reason === reason)) this.rejected.push({ start, reason });
  }
  jsfuck(source) {
    const m = this.interp(this.left, this.outside);
    const reject = (reason) => ({ code: source, splices: [], sites: [], rejected: [{ start: 0, reason: "JSFuck：" + reason }] });
    let code, over = null;
    try {
      const v = runJsfuck(source, m);
      if (typeof v !== "string") return reject("算出来的不是一段代码");
      code = JSON.stringify(v) + ";";
    } catch (e) {
      if (!(e instanceof HandOver)) return reject(reasonOf(e));
      over = e;
      code = e.code;
    }
    const inner = over ? this.deeper(over, null, null, false) : { code, layers: 0, kinds: [] };
    const placed = over ? this.place(over, inner.code, [], [], true) : { inlined: true, text: code };
    if (!placed) return reject("解出来的内容不是能解析的代码");
    const site = { start: 0, end: source.length, kind: ["JSFuck", ...inner.kinds].join(" → "), layers: 1 + inner.layers, code: inner.code, inlined: true, setup: 0, at: 0 };
    const text = this.header(site) + (placed.inlined ? placed.text : inner.code);
    return { code: text, splices: [{ start: 0, end: source.length, replaced: text }], sites: [site], rejected: this.rejected };
  }
  // ---- 从头执行 ----
  wholeProgram(ast, text, positions) {
    const body = ast.program.body;
    const index = body.slice(0, 200).findIndex((s) => libExports.isExpressionStatement(s) && this.executes(s.expression, text, body.length === 1));
    if (index < 0) return null;
    const m = this.interp(Math.min(this.left, this.isIife(body[index].expression) ? 1500 : TOTAL_MS), this.outside);
    let at2 = 0, over;
    try {
      m.run({ ...ast.program, body: body.slice(0, index + 1) }, positions ? text : null, (i) => {
        at2 = i;
      });
      return null;
    } catch (e) {
      if (!(e instanceof HandOver)) {
        const why = reasonOf(e);
        if (at2 === index && !this.isIife(body[index].expression)) this.reject(body[index].start ?? 0, why);
        return null;
      }
      over = e;
    }
    const parents = pathTo(ast.program, over.node);
    if (!parents) return null;
    if (this.depth === 0 && body.length > 1 && this.plainArguments(over.node, text)) return null;
    const loose = parents.slice(1).some((n, i, all) => libExports.isLoop(n) || libExports.isFunction(n) && !this.isIife(all[i - 1] ?? n, n));
    const stmt = parents.find((n) => libExports.isStatement(n) && body.includes(n));
    const got = this.finish({ over, parents }, text, ast, loose ? "写在循环或者会反复调用的函数里，这是第一次执行的内容" : this.outsideUnsure || void 0, /* @__PURE__ */ new Set(), true);
    if (!got) return null;
    this.whole = [{ node: over.node, codes: [got.site.code, ...got.site.hidden ?? []], kind: over.kind === "Function" ? "Function" : over.direct ? "eval" : "global", called: true }];
    const splices = [got.splice];
    if (got.site.inlined && !m.builtinsTouched && parents[parents.length - 2] === stmt) {
      const encoder = encoderNames(got.site.kind, body);
      const used = namesIn(stmt), elsewhere2 = /* @__PURE__ */ new Set(), drop = [];
      try {
        for (const k of outsideNames(parseCode(got.site.code))) elsewhere2.add(k);
      } catch {
        return { site: got.site, splices };
      }
      body.slice(body.indexOf(stmt) + 1).forEach((s) => namesIn(s).forEach((k) => elsewhere2.add(k)));
      for (const s of body.slice(0, body.indexOf(stmt)).reverse()) {
        const names = namesIn(s), writes = writtenBy(s);
        if (writes.size && [...writes].every(encoder) && ![...writes].some((k) => elsewhere2.has(k))) {
          drop.push(s);
          names.forEach((k) => used.add(k));
        } else names.forEach((k) => elsewhere2.add(k));
      }
      if (!drop.some((s) => [...writtenBy(s)].some((k) => elsewhere2.has(k)))) {
        for (const s of drop) splices.push({ start: s.start, end: s.end, replaced: "" });
        got.site.setup = drop.length;
        got.splice.replaced = got.lead + this.header(got.site) + got.text;
      }
    }
    return { site: got.site, splices };
  }
  /** 这个表达式看着就是在执行算出来的东西；only：整份脚本只有这一句 */
  executes(n, text, only) {
    let e = bare(n);
    if (this.isIife(e)) return /\beval\b|\bFunction\b|\bconstructor\b/.test(text.slice(e.start ?? 0, e.end ?? 0));
    if (libExports.isUnaryExpression(e)) e = bare(e.argument);
    if (!libExports.isCallExpression(e)) return false;
    if (isEvalCallee(e.callee)) return e.arguments.length > 0 && (only || this.depth > 0 || !readable(e.arguments[0], text, this.verified));
    const c = bare(e.callee);
    return libExports.isCallExpression(c) || libExports.isNewExpression(c);
  }
  /** (function () {…})()、!function () {…}()、(() => {…})()、(function () {…}).call(this)；fn：而且就是调用这个函数 */
  isIife(n, fn) {
    let e = bare(n);
    if (libExports.isExpressionStatement(e)) e = bare(e.expression);
    if (libExports.isUnaryExpression(e)) e = bare(e.argument);
    if (!libExports.isCallExpression(e)) return false;
    let c = bare(e.callee);
    if (libExports.isMemberExpression(c) && keyName(c) === "call") c = bare(c.object);
    return (libExports.isFunctionExpression(c) || libExports.isArrowFunctionExpression(c)) && (!fn || c === fn);
  }
  /** 执行的内容是写死的、一眼能看懂的文字：Function("return this")() */
  plainArguments(n, text) {
    if (!libExports.isCallExpression(n) && !libExports.isNewExpression(n)) return false;
    if (isEvalCallee(n.callee)) return !!n.arguments[0] && readable(n.arguments[0], text, this.verified);
    const c = bare(n.callee);
    return (libExports.isCallExpression(c) || libExports.isNewExpression(c)) && c.arguments.every((a) => readable(a, text, this.verified));
  }
  // ---- 逐处看 ----
  eachSite(ast, source, sites, splices) {
    const inside2 = (n) => splices.some((s) => n.start >= s.start && n.end <= s.end) || sites.some((s) => n.start >= s.start && n.end <= s.end);
    const builds = (n) => (libExports.isCallExpression(n) || libExports.isNewExpression(n)) && n.arguments.length > 0 && (isEvalCallee(n.callee) || libExports.isIdentifier(bare(n.callee), { name: "Function" })) && n.arguments.some((a) => !readable(a, source, this.verified));
    const found = [];
    let count = 0;
    const visit = (p) => {
      const n = p.node;
      if (!builds(n) || inside2(n) || ++count > 200) return;
      if (Date.now() > this.deadline) {
        this.late = true;
        if (!this.rejected.some((r) => r.reason === LATE)) this.reject(n.start, LATE);
        return;
      }
      const isEval = isEvalCallee(n.callee), callee = bare(n.callee);
      const root = libExports.isMemberExpression(callee) ? callee.object.name : isEval ? "eval" : "Function";
      if (p.scope.getBinding(root)) return;
      const parent = p.parentPath, called = !isEval && parent && libExports.isCallExpression(parent.node) && bare(parent.node.callee) === n;
      const name = isEval ? "eval" : "Function", node = called ? parent.node : n;
      const compute = (blocked, globals, used) => {
        const m = this.interp(Math.min(this.left, 2e3), blocked), look2 = new Lookup(m, source, p, used, globals);
        const values = n.arguments.map((a) => libExports.isExpression(a) ? m.evaluate(a, look2.envAt(p.scope), source) : bail("other", "参数里有展开"));
        if (isEval ? typeof values[0] !== "string" : !values.length) return null;
        return isEval ? [values[0]] : values.map((v) => m.str(v));
      };
      try {
        if (!compute(this.outside, /* @__PURE__ */ new Set(), /* @__PURE__ */ new Set())) return;
        const mine = this.changed(ast, source).overrides(node), blocked = [...this.outside, ...mine.paths];
        if (blocked.some((x) => x.length === 1 && x[0] === name)) {
          this.reject(n.start, name + " 在脚本里被换掉了，执行的不一定是这段文字");
          return;
        }
        const used = /* @__PURE__ */ new Set(), list = compute(blocked, mine.globals, used);
        if (!list) return;
        const code = list.pop();
        found.push({ p: called ? parent : p, called: isEval || !!called, over: new HandOver(isEval ? "eval" : "Function", code, node, isEval && libExports.isIdentifier(n.callee, { name: "eval" }), list.join(",")), used });
      } catch (e) {
        const why = reasonOf(e);
        if (encodedText(n)) this.reject(n.start, why);
      }
    };
    traverseWhere(ast, builds, { CallExpression: visit, NewExpression: visit });
    this.attached = [];
    for (const { p, over, used, called: runs } of found) {
      const parents = p.getAncestry().reverse().map((x) => x.node).filter((x) => !libExports.isFile(x));
      const called = over.kind === "eval" || libExports.isCallExpression(over.node) && !libExports.isIdentifier(bare(over.node.callee));
      this.seen.set(over.node, this.stateOf(this.changed(ast, source), over.node));
      const got = this.finish({ over, parents }, source, ast, called ? this.outsideUnsure || this.changed(ast, source).overrides(over.node).unsure || void 0 : "造出来的函数在别处才调用", used, false);
      this.attached.push({ node: over.node, codes: got ? [got.site.code, ...got.site.hidden ?? []] : [over.code], kind: over.kind === "Function" ? "Function" : over.direct ? "eval" : "global", called: runs });
      if (got) {
        sites.push(got.site);
        splices.push(got.splice);
      }
    }
  }
  // ---- 放回去 ----
  finish(f, text, ast, loose, used, proven) {
    const { over, parents } = f, node = over.node;
    const inner = this.deeper(over, ast, text, !!loose);
    const stmt = [...parents].reverse().find((n) => libExports.isStatement(n));
    const placed = this.place(over, inner.code, parents, [...used], proven, loose, () => {
      this.hoisted = true;
      return this.changed(ast, text);
    });
    if (!placed) {
      this.reject(node.start ?? 0, "解出来的内容不是能解析的代码");
      return null;
    }
    if (libExports.isExpressionStatement(stmt) && bare(stmt.expression) === node) try {
      this.known.set(stmt, parseCode(inner.code).program);
    } catch {
    }
    const site = {
      start: placed.inlined ? stmt.start : node.start,
      end: placed.inlined ? stmt.end : node.end,
      kind: [kindOf(node, text), ...inner.kinds].join(" → "),
      layers: 1 + inner.layers,
      code: inner.code,
      inlined: placed.inlined,
      setup: 0,
      at: node.start ?? 0,
      ...placed.why ? { why: placed.why } : {},
      ...inner.hidden.length ? { hidden: inner.hidden } : {}
    };
    if (!placed.inlined && (libExports.isCallExpression(node) || libExports.isNewExpression(node)) && this.joined(node)) return null;
    if (!placed.inlined) {
      let shown = inner.code;
      try {
        shown = generate(parseCode(shown), { comments: false }).code;
      } catch {
      }
      const note = "/* " + this.title(site) + "，" + placed.why + "。执行的代码：\n" + shown.split(END).join("*\\/").split("\n").map((l) => "   " + l).join("\n") + "\n*/";
      return { site, splice: { start: stmt.end, end: stmt.end, replaced: " " + note + "\n", note: true }, text: note, lead: "" };
    }
    const before = text.slice(0, site.start).trimEnd().slice(-1), after2 = /^\s*[([+\-/`]/.test(text.slice(site.end));
    const done = placed.text.trimEnd(), last = done.slice(-1), tail = done.slice(done.lastIndexOf("\n") + 1).includes("//") ? "\n;" : ";\n";
    const lead = before && !/[;{}]/.test(before) && /^\s*[([+\-/`]/.test(placed.text) ? ";" : "", body = done + (last === ";" || last === "}" && !after2 ? "\n" : tail);
    return { site, splice: { start: site.start, end: site.end, replaced: lead + this.header(site) + body }, text: body, lead };
  }
  /** 参数（和造函数时的参数）都是写死的文字，或者几段写死的文字相加 */
  joined(n) {
    const plain = (x) => {
      const b = bare(x);
      return libExports.isBinaryExpression(b, { operator: "+" }) ? plain(b.left) && plain(b.right) : libExports.isStringLiteral(b);
    };
    const c = bare(n.callee);
    return [...n.arguments, ...libExports.isCallExpression(c) || libExports.isNewExpression(c) ? c.arguments : []].every(plain);
  }
  title(s) {
    return s.kind + (s.layers > 1 ? "，一共 " + s.layers + " 层" : "");
  }
  header(s) {
    return "/* 解包：" + this.title(s) + (s.setup ? "，前面只给它做准备的 " + s.setup + " 句一起去掉了" : "") + " */\n";
  }
  /**
   * 能不能把 code 直接写在调用的位置。parents：从 Program 到那个调用（JSFuck 整份就是一句，给空的）。used：算的时候用到的外面的名字。
   * 要求展开以后执行的结果不变（2026-12-26 DeepSeek 复核 F2-04～F2-06）：
   *   - 严格模式的 eval，里面声明的名字出不来：包一层函数；
   *   - 里面的 let / const 只在 eval 里有效：包一层大括号；
   *   - var、函数声明会提前到开头：别处看得出差别的不展开（hoist-check.ts）；
   *   - 没有大括号的 if / else / for 里：一律补上大括号。
   * 返回 null：code 解析不了
   */
  place(over, code, parents, used, proven, loose, flow) {
    let file;
    try {
      file = parseCode(code);
    } catch (e) {
      return /call stack/i.test(String(e?.message)) ? { inlined: false, text: code, why: "代码太长，没有展开" } : null;
    }
    const no = (why) => ({ inlined: false, text: code, why });
    if (loose) return no(loose);
    const program = parents[0], body = file.program.body;
    const stmt = parents[parents.length - 2], around = parents[parents.length - 3];
    if (program && !(libExports.isExpressionStatement(stmt) && bare(stmt.expression) === over.node)) return no("它的结果还要用，保留原来的调用");
    const holders = parents.filter((n) => libExports.isFunction(n));
    const strictOutside = !!program && (parents.some((n) => libExports.isClass(n)) || [program, ...holders.map((f) => f.body)].some((b) => b.directives?.some((d) => d.value.value === "use strict")));
    const strictInside = file.program.directives.some((d) => d.value.value === "use strict");
    const own = usesOwn(body), names = declaredIn(body), declared2 = /* @__PURE__ */ new Set([...names.vars, ...names.fns, ...names.lexical]);
    if (body.some((s) => libExports.isImportDeclaration(s) || libExports.isExportDeclaration(s))) return no("里面有 import / export");
    const outer = /* @__PURE__ */ new Set();
    for (const f of holders) {
      f.params.forEach((p) => Object.keys(libExports.getBindingIdentifiers(p)).forEach((k) => outer.add(k)));
      if (libExports.isBlockStatement(f.body)) walk$1(f.body, (n) => {
        if (libExports.isVariableDeclaration(n) || libExports.isFunctionDeclaration(n) || libExports.isClassDeclaration(n)) for (const k of Object.keys(libExports.getBindingIdentifiers(n))) outer.add(k);
      });
    }
    for (const n of parents.slice(1)) {
      if (libExports.isCatchClause(n) && n.param) Object.keys(libExports.getBindingIdentifiers(n.param)).forEach((k) => outer.add(k));
      const heads = libExports.isBlockStatement(n) ? n.body : libExports.isForStatement(n) ? [n.init] : libExports.isForXStatement(n) ? [n.left] : [];
      for (const s of heads) if (libExports.isVariableDeclaration(s) || libExports.isFunctionDeclaration(s) || libExports.isClassDeclaration(s)) for (const k of Object.keys(libExports.getBindingIdentifiers(s))) outer.add(k);
    }
    const direct = over.kind === "eval" && over.direct;
    if (!direct) {
      if (strictOutside) return no("外面是严格模式，它在全局按普通模式执行");
      if (holders.length && own.self) return no("它在全局执行，里面的 this 和这里的不同");
      const clash = [...namesIn(file.program)].find((k) => outer.has(k));
      if (clash) return no("它在全局执行，里面的 " + clash + " 和这里的同名变量不是一个");
      if (holders.length && over.kind === "eval" && declared2.size) return no("它在全局执行，里面声明的是全局变量");
    }
    const braces = !!program && !libExports.isProgram(around) && !libExports.isBlockStatement(around) && !libExports.isSwitchCase(around) && !libExports.isStaticBlock(around);
    const plain = () => braces ? "{\n" + code + "\n}" : code;
    if (over.kind === "Function") {
      if (over.params || own.args) return no("造出来的函数用到了参数");
      if (declared2.size || own.returns || strictInside) return { inlined: true, text: "(function () {\n" + code + "\n})();" };
      return { inlined: true, text: plain() };
    }
    if (own.returns) return null;
    const changed = used.find((k) => [...writtenNames(body)].includes(k));
    if (changed) return no("里面改了 " + changed + "，再执行一次内容可能不同");
    if (strictInside || strictOutside && declared2.size) {
      if (own.args || own.meta) return no("严格模式的 eval，里面用到了外面那个函数的 arguments / super / new.target");
      return { inlined: true, text: "(function () {\n" + code + "\n})" + (own.self ? ".call(this);" : "();") };
    }
    if (program) {
      const top = declaredIn(program.body);
      for (const k of [...top.vars, ...top.fns, ...top.lexical]) if (!holders.length || declared2.has(k)) outer.add(k);
    }
    const same = [...declared2].find((k) => outer.has(k));
    if (same) return no("里面声明的 " + same + " 和外面的同名");
    const moved = program && hoistTrouble({ vars: names.vars, fns: names.fns, parents, stmt, proven, known: this.known, code: file.program, flow });
    if (moved) return no(moved);
    if (names.lexical.size) {
      const plainFns = body.every((s) => !libExports.isFunctionDeclaration(s) || !s.async && !s.generator) && ![...assignedNames(body)].some((k) => names.fns.has(k));
      return plainFns ? { inlined: true, text: "{\n" + code + "\n}" } : no("里面的 let / const 只在 eval 里有效");
    }
    return { inlined: true, text: plain() };
  }
}
function writtenBy(s) {
  return writtenNames([s]);
}
function writtenNames(body) {
  const d = declaredIn(body);
  return /* @__PURE__ */ new Set([...d.vars, ...d.fns, ...d.lexical, ...assignedNames(body)]);
}
function assignedNames(body) {
  const out = /* @__PURE__ */ new Set();
  for (const s of body) walk$1(s, (n) => {
    let x = libExports.isAssignmentExpression(n) ? n.left : libExports.isUpdateExpression(n) ? n.argument : null;
    while (x && (libExports.isMemberExpression(x) || libExports.isParenthesizedExpression(x))) x = libExports.isMemberExpression(x) ? x.object : x.expression;
    if (x) for (const k of Object.keys(libExports.getBindingIdentifiers(x))) out.add(k);
  });
  return out;
}
function encoderNames(kind, body) {
  if (/^AAEncode/.test(kind)) return (k) => k.includes("ﾟ") || k === "o" || k === "c" || k === "_";
  if (/^JJEncode/.test(kind)) {
    for (const s of body) {
      const e = libExports.isExpressionStatement(s) ? bare(s.expression) : null;
      if (libExports.isAssignmentExpression(e, { operator: "=" }) && libExports.isIdentifier(e.left) && libExports.isUnaryExpression(e.right, { operator: "~" }) && libExports.isArrayExpression(e.right.argument)) {
        const name = e.left.name;
        return (k) => k === name;
      }
    }
  }
  return () => false;
}
function pathTo(root, target) {
  const out = [];
  const visit = (n) => {
    out.push(n);
    if (n === target) return true;
    for (const k of libExports.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (Array.isArray(c) ? c.some((x) => x && visit(x)) : c && visit(c)) return true;
    }
    out.pop();
    return false;
  };
  return visit(root) ? out : null;
}
function encodedText(n) {
  let hit = false;
  n.arguments.forEach((a) => walk$1(a, (x) => {
    if (libExports.isStringLiteral(x) && x.value.length >= 60 || libExports.isIdentifier(x) && /^(?:atob|unescape|decodeURIComponent|fromCharCode)$/.test(x.name)) hit = true;
  }));
  return hit;
}
function kindOf(n, text) {
  const src = text.slice(0, 4e3);
  if (/ﾟωﾟﾉ\s*=/.test(src)) return "AAEncode";
  if (/=\s*~\[\]\s*;/.test(src) && /\{___\s*:\s*\+\+/.test(src)) return "JJEncode";
  if (!libExports.isCallExpression(n) && !libExports.isNewExpression(n)) return "Function";
  if (isEvalCallee(n.callee)) {
    const a = n.arguments[0] && bare(n.arguments[0]), f = libExports.isCallExpression(a) ? bare(a.callee) : null;
    if (libExports.isFunctionExpression(f)) {
      const names = f.params.map((p) => libExports.isIdentifier(p) ? p.name : "").join("");
      if (/^pack[a-z]*$/.test(names) || f.params.length >= 4 && /\.split\(\s*['"]\|['"]\s*\)/.test(text.slice(a.start ?? 0, a.end ?? 0))) return "P.A.C.K.E.R. 打包的 eval";
    }
    return "eval 执行算出来的代码";
  }
  return "Function 执行算出来的代码";
}
const dynamicOf = /* @__PURE__ */ new WeakMap();
function dynamicIn(block) {
  let r = dynamicOf.get(block);
  if (!r) {
    const made = { evals: [], withs: false };
    walk$1(block, (n) => {
      if (n.type === "WithStatement") made.withs = true;
      else if (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "eval") made.evals.push(n);
    });
    dynamicOf.set(block, r = made);
  }
  return r;
}
function outsideNames(file) {
  const out = /* @__PURE__ */ new Set();
  traverse$3(file, { Program(p) {
    for (const k of Object.keys(p.scope.globals)) out.add(k);
    for (const k of Object.keys(p.scope.bindings)) out.add(k);
    p.stop();
  } });
  return out;
}
class Lookup {
  /** 那个 eval 自己所在的函数里只有它一个 eval、没有 with：第一次执行时别人改不了这些变量 */
  constructor(m, source, site, used, globals, table = null) {
    this.m = m;
    this.source = source;
    this.site = site;
    this.used = used;
    this.globals = globals;
    this.table = table;
  }
  envs = /* @__PURE__ */ new Map();
  values = /* @__PURE__ */ new Map();
  order = new RunOrder();
  mayWrite = (block, name) => {
    const d = dynamicIn(block);
    return (d.withs || d.evals.some((n) => n !== this.site.node)) && evalMayWrite(block, name);
  };
  envAt(scope) {
    let e = this.envs.get(scope);
    if (!e) {
      e = new Env2(this.m.root);
      e.resolve = (name) => {
        const b = scope.getBinding(name);
        if (b) {
          this.used.add(name);
          return this.valueOf(b);
        }
        return void 0;
      };
      this.envs.set(scope, e);
    }
    return e;
  }
  valueOf(b) {
    const had = this.values.get(b);
    if (had) return had;
    const name = b.identifier.name, n = b.path.node;
    let v;
    if (libExports.isProgram(b.scope.block) && this.globals.has(name)) bail("other", "变量 " + name + " 当成 window 的属性改过");
    if (b.kind === "hoisted" && libExports.isFunctionDeclaration(n)) {
      if (b.constantViolations.length || this.mayWrite(b.scope.block, name)) bail("other", "函数 " + name + " 会被重新赋值");
      v = this.m.closure(n, this.envAt(b.path.parentPath.scope), this.source.slice(n.start, n.end));
    } else {
      const at2 = this.definition(b);
      if (!at2) return bail("other", "变量 " + name + " 的值不固定");
      v = this.table?.has(b) ? this.table.get(b) : this.m.evaluate(at2.node, this.envAt(at2.scope), this.source);
      this.table?.set(b, v);
      if (v instanceof Obj && !v.callable && !(v.cls === "Array" && b.referencePaths.every(readsOnly))) return bail("other", name + " 的内容可能在别处改过");
    }
    const out = { v };
    this.values.set(b, out);
    return out;
  }
  definition(b) {
    if (b.kind === "param") return iifeArgument(b, this.mayWrite);
    const w = singleWrite(b, this.mayWrite);
    if (w) return this.order.after(w, this.site) ? w.value : null;
    const d = b.path.node;
    if (!libExports.isProgram(b.scope.block) || !libExports.isVariableDeclarator(d) || !d.init || !libExports.isIdentifier(d.id) || b.constantViolations.length || this.mayWrite(b.scope.block, b.identifier.name)) return null;
    if (this.site.getFunctionParent() || treeOrder(b.path, this.site) !== -1) return null;
    return sub(b.path, "init");
  }
}
const EXCLUDED_RULES = [
  { rule: "string-decoder", reason: "按调用文本静态求值并替换，会扩散到未观测的同文本调用和被遮蔽的同名函数（本视图只换断点核对过的，和证明了是纯函数的：pure-decoder）" },
  { rule: "inline-proxy", reason: "代理函数内联改变调用形态，无法逐位置证明与原调用等价" },
  { rule: "object-mapping", reason: "CLI 的对象映射推断不检查对象是否被改写；本视图只替换证明为只读的对象（object-constant / object-proxy-call）" },
  { rule: "dead-decoder-removal", reason: "CLI 按名字删解码函数，未观测的调用仍需要它；本视图只在解码调用全部换成值、字符串数组与解码函数别处已没有引用时删（dead-decoder）" },
  { rule: "identifier-rename", reason: "按 _0x 形状批量改名属于推测，会破坏与原文的对应（只有线上请求证据支持的变量按 semantic-name 改名，声明处注明原名）；设置里打开「可读名字」时改由 readable-name 按用法起名，原名记在转换报告里" }
];
const MAX_PASSES = 10;
const outOfStack = (e) => e instanceof RangeError && /call stack/i.test(e.message);
async function buildRestoredView(script, dry, opts = {}) {
  try {
    return await buildView(script, dry, opts, false);
  } catch (e) {
    if (!outOfStack(e)) throw e;
    return buildView(script, dry, opts, true);
  }
}
async function buildView(script, dry, opts, plain) {
  const source = script.source;
  const sourceHash = await computeScriptHash(source);
  const own = dry ? { ...dry, candidates: dry.candidates.filter((c) => c.scriptId === script.scriptId) } : { candidates: [] };
  const runtime = await applyVerifiedReplacements(own, script);
  let derived = runtime.code;
  const origLines = lineStarts(source);
  let splices = [...runtime.applied].sort((a, b) => a.start - b.start);
  const changes = [];
  for (const a of runtime.applied.slice().sort((x, y) => x.start - y.start)) {
    const pos = toLineCol(origLines, a.start);
    changes.push({ kind: "runtime", rule: "verified-call", line: pos.line, column: pos.column, exact: true, original: a.original, replaced: a.replaced });
  }
  let dStarts = [];
  let deltaAfter = [];
  const measure = () => {
    dStarts = new Array(splices.length);
    deltaAfter = new Array(splices.length);
    let delta = 0;
    splices.forEach((a, i) => {
      dStarts[i] = a.start + delta;
      delta += a.replaced.length - (a.end - a.start);
      deltaAfter[i] = delta;
    });
  };
  measure();
  const lastSpliceBefore = (d, strict) => {
    let lo = 0, hi = splices.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = lo + hi >> 1;
      if (strict ? dStarts[mid] < d : dStarts[mid] <= d) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  };
  const mapStart = (d) => {
    const i = lastSpliceBefore(d, false);
    if (i < 0) return { offset: d, exact: true };
    const a = splices[i];
    if (d === dStarts[i]) return { offset: a.start, exact: true };
    if (d < dStarts[i] + a.replaced.length) return { offset: a.start, exact: false };
    return { offset: d - deltaAfter[i], exact: true };
  };
  const mapEnd = (d) => {
    const i = lastSpliceBefore(d, true);
    if (i < 0) return d;
    const a = splices[i];
    if (d <= dStarts[i] + a.replaced.length) return a.end;
    return d - deltaAfter[i];
  };
  const originalRange = ({ start, end }) => ({
    start: start === null ? null : mapStart(start).offset,
    end: end === null ? null : mapEnd(end)
  });
  const originalLoop = (range2) => {
    const loop = originalRange(range2);
    const pos = loop.start === null ? { line: 0, column: -1 } : toLineCol(origLines, loop.start);
    return { loop, ...pos };
  };
  let parsed = null, parseError = null;
  try {
    parsed = parseCode(derived);
  } catch (e) {
    parseError = e;
  }
  const unpacked = parsed || /call stack/i.test(String(parseError?.message)) ? unpackScript(derived, parsed, new Set(splices.map((a, i) => dStarts[i] + ":" + (dStarts[i] + a.replaced.length)))) : null;
  const unpackRejections = (unpacked?.rejected ?? []).map((r) => {
    const p = toLineCol(origLines, mapStart(r.start).offset);
    return { line: p.line, column: p.column, reason: r.reason };
  });
  if (unpacked?.splices.length) {
    for (const s of unpacked.sites) {
      const start = mapStart(s.start).offset, end = mapEnd(s.end), pos = toLineCol(origLines, start), cut = (x) => x.length > 200 ? x.slice(0, 200) + "…" : x;
      changes.push({ kind: "static", rule: "unpacked", line: pos.line, column: pos.column, exact: true, original: source.slice(start, Math.min(end, start + 200)), replaced: "解包（" + s.kind + "，" + s.layers + " 层" + (s.inlined ? "" : "，写在注释里：" + s.why) + "）：" + cut(s.code) });
    }
    const more = unpacked.splices.map((s) => ({ start: mapStart(s.start).offset, end: mapEnd(s.end), replaced: s.replaced, unpacked: true }));
    splices = [...splices.filter((a) => !more.some((m) => a.start >= m.start && a.end <= m.end)), ...more].sort((a, b) => a.start - b.start || a.end - b.end);
    let code = "", at2 = 0;
    for (const a of splices) {
      code += source.slice(at2, a.start) + a.replaced;
      at2 = a.end;
    }
    derived = code + source.slice(at2);
    measure();
    parsed = null;
  } else if (!parsed && !plain) throw parseError;
  if (plain) {
    const starts = lineStarts(derived), pos = [];
    for (const m of derived.matchAll(/[\w$]+/g)) {
      const o = mapStart(m.index);
      if (o.exact) pos.push(m.index, o.offset);
    }
    changes.sort((a, b) => a.line - b.line || a.column - b.column);
    return {
      code: derived,
      sourceHash,
      scriptId: script.scriptId,
      runtime,
      changes,
      unpackRejections,
      plainReason: "代码里有一层套一层的长表达式（多半是几千项连加），化简会用完栈；只换了值、解了包，没有再化简",
      lineOrigins: Array.from(starts, (d) => mapStart(d).offset),
      posMap: Int32Array.from(pos),
      posExtend: new Int32Array(0),
      removed: new Int32Array(0),
      dispatchRejections: [],
      objectRejections: [],
      provenObjects: [],
      excludedRules: EXCLUDED_RULES,
      passes: 0,
      semanticRenames: [],
      conditionTexts: {},
      cryptoConstants: [],
      fixedBindings: [],
      hashCandidates: [],
      aliasPairs: [],
      interpreters: []
    };
  }
  const ast = parsed ?? parseCode(derived);
  const scopes = trackScopes(ast);
  const verifiedSpans = /* @__PURE__ */ new Set();
  splices.forEach((a, i) => {
    if (!a.unpacked) verifiedSpans.add(dStarts[i] + ":" + (dStarts[i] + a.replaced.length));
  });
  const isVerifiedLiteral = (n) => typeof n.start === "number" && typeof n.end === "number" && verifiedSpans.has(n.start + ":" + n.end);
  const raws = [];
  const unwrapped2 = [];
  let dispatchRejections = [];
  let objectRejections = [];
  const provenObjects = /* @__PURE__ */ new Map();
  const pureDecoders = newPureDecodeState();
  const decodedSpans = [];
  const unwrap2 = (a) => {
    const raw = { rule: "value-sequence", start: a.range.start, end: a.range.end, inexact: a.range.start === null, derivedText: a.original, replaced: a.replaced };
    raws.push(raw);
    unwrapped2.push({ raw, node: a.node });
  };
  let noted = raws.length + changes.length;
  const stepDone = (sameNames = false) => {
    const n = raws.length + changes.length;
    if (n !== noted) {
      noted = n;
      if (!sameNames) scopes.changed();
    }
  };
  const usedBefore = declaredAndUsed(ast);
  let passes = 0;
  for (let i = 0; i < MAX_PASSES; i++) {
    const before = raws.length;
    for (const a of inlinePureDecoders(ast, pureDecoders)) {
      raws.push({ rule: a.rule, start: a.range.start, end: a.range.end, inexact: a.range.start === null, derivedText: a.original, replaced: a.replaced });
      if (a.range.start !== null && a.range.end !== null) decodedSpans.push(a.range.start, a.range.end);
    }
    stepDone();
    for (const a of inlineArrayConstants(ast)) {
      raws.push({ rule: "array-constant", start: a.range.start, end: a.range.end, inexact: a.range.start === null, derivedText: a.original, replaced: a.replaced });
    }
    stepDone();
    if (verifiedSpans.size) {
      for (const a of inlineDecodedLocals(ast, isVerifiedLiteral)) {
        raws.push({ rule: "decoded-local", start: a.range.start, end: a.range.end, inexact: a.range.start === null, derivedText: a.name, replaced: a.replaced });
      }
    }
    stepDone();
    foldLiterals(ast, raws);
    staticMembers(ast, raws);
    stepDone(true);
    const objects = inlineReadOnlyObjects(ast);
    for (const a of objects.applied) {
      raws.push({ rule: a.kind, start: a.range.start, end: a.range.end, inexact: a.range.start === null, derivedText: a.original, replaced: a.replaced });
    }
    objectRejections = objects.rejected;
    for (const p of objects.proven) {
      if (!objects.applied.some((a) => a.object === p.object)) continue;
      const start = p.objectRange.start === null ? null : mapStart(p.objectRange.start).offset;
      provenObjects.set(p.object + "@" + start, { object: p.object, start, assumptions: p.assumptions });
    }
    for (const a of unwrapValueSequences(ast)) unwrap2(a);
    stepDone();
    radixNumbers(ast, raws);
    stepDone(true);
    plainStrings(ast);
    constantBranches(ast, raws);
    stepDone();
    const dispatches = unflattenFixedDispatchers(ast);
    for (const record2 of dispatches.applied) {
      const { loop, line, column } = originalLoop(record2.loop);
      const exact = record2.loop.start !== null && loop.end !== null && mapStart(record2.loop.start).exact;
      changes.push({
        kind: "static",
        rule: "fixed-dispatch",
        line,
        column,
        exact,
        original: exact ? source.slice(loop.start, loop.end) : record2.original,
        replaced: record2.executed.length ? "按执行顺序展开：" + record2.executed.join(" → ") : "调度表未命中分支，移除空循环",
        dispatch: {
          loop,
          orderTable: record2.orderTable,
          startIndex: record2.startIndex,
          executed: record2.executed,
          exit: record2.exit,
          segments: record2.segments.map(({ key, caseRange, statements }) => ({
            key,
            caseRange: originalRange(caseRange),
            statements: statements.map(originalRange)
          })),
          removedDeclarators: record2.removedDeclarators.map(originalRange),
          droppedCases: record2.droppedCases,
          assumptions: record2.assumptions
        }
      });
    }
    dispatchRejections = dispatches.rejected;
    stepDone();
    for (const a of inlineLocalTableDecoders(ast)) {
      raws.push({ rule: a.rule, start: a.range.start, end: a.range.end, inexact: a.range.start === null, derivedText: a.original, replaced: a.replaced });
      if (a.range.start !== null && a.range.end !== null) decodedSpans.push(a.range.start, a.range.end);
    }
    stepDone();
    passes++;
    if (raws.length === before && dispatches.applied.length === 0) break;
  }
  removeUnusedAliases(ast, raws, usedBefore);
  stepDone();
  for (const d of removeDeadDecoders(ast)) {
    for (const x of d.removed) raws.push({ rule: "dead-decoder", start: x.start, end: x.end, inexact: false, derivedText: d.names.join("、"), replaced: x.text + (d.global ? "（在脚本顶层：页面上别的脚本若按名字调用它，以原文为准）" : "") });
  }
  stepDone();
  guardDirectivePrologues(ast);
  const orig = /\beval\b\s*(?:\(|\/[/*])|\\u(?:\{0*(?:65|76|61|6c)\}|00(?:65|76|61|6c))/i.test(source) ? getScriptAst(script).ast : null;
  if (orig) {
    const notes = annotateEvalStrings(orig, own.candidates, opts.evalEvidence ?? []);
    attachEvalAnnotations(ast, notes);
    for (const a of notes) {
      const pos = toLineCol(origLines, a.start);
      changes.push({ kind: "static", rule: "eval-annotation", line: pos.line, column: pos.column, exact: true, original: "eval(" + JSON.stringify(a.code).slice(0, 120) + ")", replaced: "注释里显示 eval 执行的代码：还原 " + a.decoded + " 处" + (a.kept ? "，保留 " + a.kept + " 处" : "") });
    }
  }
  const nameInPage = (n) => {
    const o = typeof n.start === "number" ? mapStart(n.start) : null;
    return o && o.exact ? /^[\p{ID_Start}$_][\p{ID_Continue}$]*/u.exec(source.slice(o.offset, o.offset + 200))?.[0] ?? null : null;
  };
  const heldPairs = new Set(opts.aliasPairs ?? []);
  const pairList = /* @__PURE__ */ new Map();
  const heldPair = (p) => {
    if (!p) return false;
    pairList.set(aliasPairKey(p), p);
    return heldPairs.has(aliasPairKey(p));
  };
  const aliases = { applied: [], rejected: [] };
  const expandAliases = () => {
    const r = inlineNamespaceAlias(ast, implicitGlobalAssignments(ast), (c) => {
      const object = nameInPage(c.object), right = nameInPage(c.target);
      return heldPair(object && right ? { left: object + (libExports.isValidIdentifier(c.key) ? "." + c.key : "[" + JSON.stringify(c.key) + "]"), right } : null);
    });
    aliases.applied.push(...r.applied);
    aliases.rejected = r.rejected;
    if (r.applied.length) scopes.changed();
  };
  expandAliases();
  let apiItems = [];
  let constants = null;
  try {
    constants = detectCryptoConstants(ast);
    apiItems = apiRoleNames(ast, mapStart, constants);
  } catch {
    apiItems = [];
  }
  const locSpans = decodedSpans;
  const keepLoc = (n, from) => {
    if (typeof from.start === "number" && typeof from.end === "number" && n.start == null) {
      n.start = from.start;
      n.end = from.end;
      n.loc = from.loc;
      locSpans.push(from.start, from.end);
    }
    return n;
  };
  const fixedApplied = [];
  const fixedHeld = [];
  const sourceCache = /* @__PURE__ */ new Map();
  const fieldKeysOf = (b) => {
    const out = [];
    for (const r of b.referencePaths) {
      const q = r.parentPath;
      if (q?.isObjectProperty() && q.node.value === r.node) {
        const k = libExports.isIdentifier(q.node.key) && !q.node.computed ? q.node.key.name : libExports.isStringLiteral(q.node.key) ? q.node.key.value : null;
        if (k) out.push(k);
      }
    }
    return out;
  };
  const evidenceNamesAt = /* @__PURE__ */ new Map();
  for (const it of opts.semanticPlan ?? []) {
    const names = [...it.name ? [it.name] : [], ...it.facts.flatMap((x) => [...x.matchAll(/(?:字段|请求头|参数) ([A-Za-z0-9_.-]+)/g)].map((m) => m[1]))];
    if (names.length) evidenceNamesAt.set(it.declStart, names);
  }
  const declaredAt = (has) => (n) => {
    if (n.type !== "Identifier" || typeof n.start !== "number") return false;
    const o = mapStart(n.start);
    return o.exact && has(o.offset);
  };
  const replacedLiterals = [];
  const foldReplaced = () => {
    const recs = [];
    for (const np of replacedLiterals.splice(0)) {
      const rec2 = foldAround(np, (n) => generate(n, { compact: false, comments: false }).code, (a, b) => locSpans.push(a, b));
      if (!rec2) continue;
      const prev = recs.find((x) => x.after === rec2.before);
      if (prev) prev.after = rec2.after;
      else recs.push(rec2);
    }
    for (const rec2 of recs) {
      const o = rec2.start === null ? null : mapStart(rec2.start);
      const pos = o && o.exact ? toLineCol(origLines, o.offset) : { line: 0, column: -1 };
      changes.push({ kind: "static", rule: "constant-fold", line: pos.line, column: pos.column, exact: !!(o && o.exact), original: rec2.before, replaced: "代入断点读到的定值后化简为 " + rec2.after });
    }
  };
  if (opts.fixedValues && opts.fixedValues.length) {
    const want = /* @__PURE__ */ new Map();
    for (const f of opts.fixedValues) want.set(f.declStart, f);
    if (want.size) {
      traverseWhere(ast, declaredAt((o) => want.has(o)), {
        Scope(q) {
          for (const b of Object.values(q.scope.bindings)) {
            const st = b.identifier.start;
            if (typeof st !== "number") continue;
            const o = mapStart(st);
            const f = o.exact ? want.get(o.offset) : void 0;
            if (!f || !isFixedBinding(b)) continue;
            want.delete(o.offset);
            const src = valueSourceOf(b, sourceCache);
            const evidenceNames = evidenceNamesAt.get(o.offset) ?? [];
            const genName = [b.identifier.name, ...evidenceNames, ...fieldKeysOf(b)].find((x) => generatedName(x));
            const genValue = (f.kind === "string" || f.kind === "number") && looksLikeTime(f.value);
            if (src.kind === "page" && (genName || genValue || f.loads === "differs")) {
              const why = genName || genValue ? "看起来是每次生成的值（" + (genName ? "名字 " + genName : "值像时间") + "），来自 " + src.input + "，不换成值：要拿数据得按来源重新取" : "每次加载页面都不同（来自 " + src.input + "），不换成值：要拿数据得按来源重新取";
              fixedHeld.push({ declStart: o.offset, name: b.identifier.name, why });
              if (b.path.isVariableDeclarator()) libExports.addComment(b.path.node, "trailing", " " + why, true);
              continue;
            }
            if (src.kind === "page" && f.loads !== "stable" && b.path.isVariableDeclarator()) {
              libExports.addComment(b.path.node, "trailing", " 来自页面提供的 " + src.input + "：按断点读到的值直接替换（重新加载页面读到不同的值会撤回）", true);
            }
            let count = 0;
            const literal = () => f.kind === "number" ? libExports.valueToNode(Number(f.value)) : f.kind === "boolean" ? libExports.booleanLiteral(f.value === "true") : libExports.stringLiteral(f.value);
            for (const r of readsAfterDeclaration(b)) {
              const rn = r.node;
              const lit = literal();
              keepLoc(lit, rn);
              const [np] = r.replaceWith(lit);
              if (np) replacedLiterals.push(np);
              count++;
            }
            if (count) fixedApplied.push({ declStart: o.offset, name: b.identifier.name, count });
          }
        }
      });
      foldReplaced();
      for (const a of fixedApplied) {
        const pos = toLineCol(origLines, a.declStart);
        changes.push({ kind: "runtime", rule: "fixed-value", line: pos.line, column: pos.column, exact: true, original: a.name, replaced: "定值（断点时读到），" + a.count + " 处读取换成了值" });
      }
      for (const a of fixedHeld) {
        const pos = toLineCol(origLines, a.declStart);
        changes.push({ kind: "runtime", rule: "fixed-value", line: pos.line, column: pos.column, exact: true, original: a.name, replaced: "没有换成值：" + a.why });
      }
    }
  }
  if (opts.fixedGlobals && opts.fixedGlobals.length) {
    const written = writtenGlobals(ast);
    const want = /* @__PURE__ */ new Map();
    const heldG = [];
    for (const g of opts.fixedGlobals) {
      if (written.has(g.name)) continue;
      const genName = generatedName(g.name);
      const genValue = (g.kind === "string" || g.kind === "number") && looksLikeTime(g.value);
      if (genName || genValue) {
        heldG.push({ name: g.name, why: "看起来是每次生成的值（" + (genName ? "名字 " + g.name : "值像时间") + "），不换成值" });
        continue;
      }
      if (g.loads === "differs" || g.changed) {
        heldG.push({ name: g.name, why: g.changed ? "同一次页面加载里两次读到的值不同，不换成值" : "每次加载页面读到的值不同，不换成值" });
        continue;
      }
      if (g.truncated) continue;
      want.set(g.name, g);
    }
    const appliedG = /* @__PURE__ */ new Map();
    if (want.size) {
      const cache2 = /* @__PURE__ */ new WeakMap();
      traverseWhere(ast, (n) => n.type === "Identifier" && want.has(n.name), {
        Identifier(p) {
          const g = want.get(p.node.name);
          if (!g || typeof p.node.start !== "number" || !readsFreeGlobal(p, cache2)) return;
          const up = p.parentPath;
          if (g.kind === "string" && up?.isMemberExpression() && up.node.computed && up.node.property === p.node && libExports.isValidIdentifier(g.value, false)) {
            up.node.computed = false;
            up.node.property = libExports.identifier(g.value);
          } else {
            if (up?.isObjectProperty() && up.node.shorthand) up.node.shorthand = false;
            const lit = g.kind === "number" ? libExports.valueToNode(Number(g.value)) : g.kind === "boolean" ? libExports.booleanLiteral(g.value === "true") : libExports.stringLiteral(g.value);
            keepLoc(lit, p.node);
            const [np] = p.replaceWith(lit);
            if (np) replacedLiterals.push(np);
          }
          appliedG.set(g.name, (appliedG.get(g.name) ?? 0) + 1);
        }
      });
      foldReplaced();
    }
    if (appliedG.size) {
      const textOf = (names) => {
        const list = names.map((n) => {
          const g = want.get(n);
          const v = g.kind === "string" ? JSON.stringify(g.value.length > 40 ? g.value.slice(0, 40) + "…" : g.value) : g.value;
          return n + " = " + v;
        });
        return list.length > 12 ? list.slice(0, 12).join("、") + " 等 " + list.length + " 个" : list.join("、");
      };
      const onWindow = [...appliedG.keys()].filter((n) => want.get(n).from !== "script");
      const inScripts = [...appliedG.keys()].filter((n) => want.get(n).from === "script");
      const parts = [];
      if (onWindow.length) parts.push("运行时挂在 window 上：" + textOf(onWindow));
      if (inScripts.length) parts.push("别的脚本顶层用 let / const 声明：" + textOf(inScripts));
      const first = ast.program.body[0];
      if (first) libExports.addComment(first, "leading", " 页面全局变量（这个脚本里没有声明，" + parts.join("；") + "）。断点时在页面里读到，读取处已换成值（重新加载页面、或再次断点读到不同的值会撤回）", true);
      for (const [n, count] of appliedG) changes.push({ kind: "runtime", rule: "fixed-value", line: 0, column: -1, exact: false, original: n, replaced: "页面全局变量（断点时读到），" + count + " 处读取换成了值" });
    }
    for (const h of heldG) changes.push({ kind: "runtime", rule: "fixed-value", line: 0, column: -1, exact: false, original: h.name, replaced: "页面全局变量没有换成值：" + h.why });
  }
  if (locSpans.length) staticMembers(ast, raws);
  if (opts.fixedValues?.length || opts.fixedGlobals?.length) scopes.changed();
  stepDone();
  for (const a of unwrapSafeCallees(ast)) unwrap2(a);
  stepDone();
  if (locSpans.length) for (const u of unwrapped2) u.raw.replaced = shortText(u.node);
  const fixedBindings = [];
  traverseWhere(ast, hasOwnScope, {
    Scope(q) {
      for (const b of Object.values(q.scope.bindings)) {
        const st = b.identifier.start;
        if (typeof st !== "number" || b.kind === "param") continue;
        let fixed2 = false;
        try {
          fixed2 = isFixedBinding(b);
        } catch {
          fixed2 = false;
        }
        if (!fixed2) continue;
        const o = mapStart(st);
        if (!o.exact) continue;
        const src = valueSourceOf(b, sourceCache);
        fixedBindings.push(src.kind === "code" ? { declStart: o.offset, source: "code" } : { declStart: o.offset, source: "page", input: src.input });
      }
    }
  });
  const conditionTexts = {};
  walk$1(ast, (n) => {
    if (n.type !== "IfStatement" && n.type !== "ConditionalExpression" && n.type !== "LogicalExpression" && n.type !== "SwitchStatement" && n.type !== "SwitchCase") return;
    const part = libExports.isIfStatement(n) || libExports.isConditionalExpression(n) ? n.test : libExports.isLogicalExpression(n) ? n.left : libExports.isSwitchStatement(n) ? n.discriminant : n.test;
    if (!part || n.start == null || n.end == null) return;
    const s0 = mapStart(n.start);
    if (!s0.exact) return;
    conditionTexts[n.type + ":" + s0.offset + ":" + mapEnd(n.end)] = generate(part, { compact: true }).code;
  });
  let vmRaw = [];
  try {
    vmRaw = detectInterpreters(ast);
  } catch {
    vmRaw = [];
  }
  const semanticRenames = [];
  const plan0 = opts.semanticPlan ?? [];
  const wireAt = new Set(plan0.filter((p) => p.status !== "structural").map((p) => p.declStart));
  const apiAt = new Set(apiItems.map((a) => a.declStart));
  const plan = [
    ...plan0.filter((p) => !(p.status === "structural" && apiAt.has(p.declStart))),
    ...apiItems.filter((a) => !wireAt.has(a.declStart)).map((a) => ({
      declStart: a.declStart,
      original: a.original,
      status: "structural",
      name: a.name,
      facts: a.facts,
      basis: a.digest ? "按代码结构推测" : "按加密库的参数约定",
      ...a.fn && opts.readableNames && saysNothing(a.original) ? { topLevel: true } : {}
    }))
  ].sort((a, b) => a.declStart - b.declStart);
  const semanticRecords = applySemanticNames(ast, plan, mapStart);
  for (const rec2 of semanticRecords) {
    if (rec2.renamedTo) semanticRenames.push({ original: rec2.item.original, renamedTo: rec2.renamedTo, declStart: rec2.item.declStart });
    const pos = toLineCol(origLines, rec2.item.declStart);
    changes.push({
      kind: "static",
      rule: "semantic-name",
      line: pos.line,
      column: pos.column,
      exact: rec2.derivedStart !== null,
      original: rec2.item.original,
      replaced: (rec2.renamedTo ? (rec2.item.status === "structural" ? "按代码结构推测，改名为 " : "改名为 ") + rec2.renamedTo : rec2.item.status === "named" || rec2.item.status === "structural" ? "未改名（" + rec2.reason + "）" : rec2.item.status === "conflict" ? "不改名（多个字段）" : "推测，不改名") + "：" + rec2.item.facts.join("；")
    });
  }
  if (opts.readableNames) {
    const keysByDecl = /* @__PURE__ */ new Map();
    for (const f of opts.observedFields ?? []) {
      let k = keysByDecl.get(f.declStart);
      if (!k) {
        k = /* @__PURE__ */ new Set();
        keysByDecl.set(f.declStart, k);
      }
      k.add(f.field);
    }
    const observedKeys = keysByDecl.size ? (ds) => {
      const o = mapStart(ds);
      return o.exact ? keysByDecl.get(o.offset) : void 0;
    } : void 0;
    if (semanticRecords.some((r) => r.renamedTo)) scopes.changed();
    for (const r of applyReadableNames(ast, { observedKeys })) {
      const o = r.derivedStart === null ? null : mapStart(r.derivedStart);
      if (o && o.exact) semanticRenames.push({ original: r.original, renamedTo: r.renamedTo, declStart: o.offset });
      const pos = o ? toLineCol(origLines, o.offset) : { line: 0, column: -1 };
      changes.push({ kind: "static", rule: "readable-name", line: pos.line, column: pos.column, exact: !!o?.exact, original: r.original, replaced: "可读名字（按用法推测）：" + r.renamedTo });
    }
  }
  if (opts.observedFields && opts.observedFields.length) {
    traverse$3.cache?.clear?.();
    const byDecl = /* @__PURE__ */ new Map();
    for (const f of opts.observedFields) {
      const l = byDecl.get(f.declStart) ?? [];
      l.push(f);
      byDecl.set(f.declStart, l);
    }
    const MUTATORS = /* @__PURE__ */ new Set(["assign", "defineProperty", "defineProperties", "deleteProperty", "set", "extend", "merge", "mergeWith", "mixin", "setPrototypeOf", "defaults", "defaultsDeep"]);
    const dynamicCache = /* @__PURE__ */ new WeakMap();
    const hasDynamicCode = (block) => {
      let r = dynamicCache.get(block);
      if (r === void 0) {
        r = false;
        libExports.traverseFast(block, (n) => {
          if (libExports.isWithStatement(n) || libExports.isCallExpression(n) && libExports.isIdentifier(n.callee, { name: "eval" })) r = true;
        });
        dynamicCache.set(block, r);
      }
      return r;
    };
    const usesArguments2 = (fn) => {
      let r = false;
      libExports.traverseFast(fn, (n) => {
        if (libExports.isIdentifier(n, { name: "arguments" })) r = true;
      });
      return r;
    };
    const keyOf2 = (m) => !m.node.computed && libExports.isIdentifier(m.node.property) ? m.node.property.name : m.node.computed && libExports.isStringLiteral(m.node.property) ? m.node.property.value : m.node.computed && libExports.isNumericLiteral(m.node.property) ? String(m.node.property.value) : null;
    const isWriteTarget = (m) => {
      const up = m.parentPath;
      if (!up) return false;
      if (up.isAssignmentExpression() && up.node.left === m.node) return true;
      if (up.isUpdateExpression() || up.isUnaryExpression({ operator: "delete" })) return true;
      if (up.isForXStatement() && up.node.left === m.node) return true;
      if (up.isObjectProperty() && up.node.value === m.node && up.parentPath?.isObjectPattern()) return true;
      if (up.isArrayPattern() || up.isRestElement() || up.isAssignmentPattern() && up.node.left === m.node) return true;
      return false;
    };
    const scanRefs = (b) => {
      const written = /* @__PURE__ */ new Set();
      let anyField = "";
      const reads = /* @__PURE__ */ new Map();
      const kept = /* @__PURE__ */ new Map();
      const aliases2 = [];
      for (const r of b.referencePaths) {
        const m = r.parentPath;
        if (m && (m.isMemberExpression() || m.isOptionalMemberExpression()) && m.node.object === r.node) {
          const key = keyOf2(m);
          if (key === null) {
            if (isWriteTarget(m)) anyField ||= "有动态键写入（" + b.identifier.name + "[…] = …）";
            continue;
          }
          if (isWriteTarget(m)) {
            written.add(key);
            continue;
          }
          const up2 = m.parentPath;
          if ((up2?.isCallExpression() || up2?.isOptionalCallExpression() || up2?.isNewExpression()) && up2.node.callee === m.node) {
            anyField ||= "调用了它自己的方法 " + b.identifier.name + "." + key + "()（方法可经 this 改写字段）";
            continue;
          }
          if (up2?.isTaggedTemplateExpression() && up2.node.tag === m.node) {
            kept.set(key, (kept.get(key) ?? 0) + 1);
            continue;
          }
          if (m.isOptionalMemberExpression()) {
            kept.set(key, (kept.get(key) ?? 0) + 1);
            continue;
          }
          const l = reads.get(key) ?? [];
          l.push(m);
          reads.set(key, l);
          continue;
        }
        const up = r.parentPath;
        if ((up?.isCallExpression() || up?.isNewExpression()) && up.node.arguments.includes(r.node)) {
          const c = up.node.callee;
          const name = libExports.isIdentifier(c) ? c.name : libExports.isMemberExpression(c) && !c.computed && libExports.isIdentifier(c.property) ? c.property.name : libExports.isMemberExpression(c) && libExports.isStringLiteral(c.property) ? c.property.value : "";
          if (MUTATORS.has(name)) anyField ||= "交给了 " + name + "()，可能被改写";
          continue;
        }
        if (up?.isAssignmentExpression() && up.node.right === r.node && !libExports.isIdentifier(up.node.left) || up?.isObjectProperty() && up.node.value === r.node && up.parentPath?.isObjectExpression() || up?.isArrayExpression()) {
          anyField ||= "存进了别的对象或数组，别处可能改写";
          continue;
        }
        if (up?.isVariableDeclarator() && up.node.init === r.node && libExports.isIdentifier(up.node.id)) {
          const ab = up.scope.getBinding(up.node.id.name);
          if (ab) aliases2.push(ab);
          continue;
        }
        if (up?.isAssignmentExpression({ operator: "=" }) && up.node.right === r.node && libExports.isIdentifier(up.node.left)) {
          const ab = up.scope.getBinding(up.node.left.name);
          if (ab) aliases2.push(ab);
          continue;
        }
      }
      return { written, anyField, reads, kept, aliases: aliases2 };
    };
    const literalOf2 = (f) => f.kind === "string" ? libExports.stringLiteral(f.value) : f.kind === "boolean" ? libExports.booleanLiteral(f.value === "true") : libExports.valueToNode(Number(f.value));
    const applied = [];
    const skipped = [];
    const notes = /* @__PURE__ */ new Map();
    traverseWhere(ast, declaredAt((o) => byDecl.has(o)), {
      Scope(q) {
        for (const b of Object.values(q.scope.bindings)) {
          const st = b.identifier.start;
          if (typeof st !== "number") continue;
          const o = mapStart(st);
          const fields = o.exact ? byDecl.get(o.offset) : void 0;
          if (!fields) continue;
          byDecl.delete(o.offset);
          const name = b.identifier.name;
          const skipAll = (reason) => {
            for (const f of fields) skipped.push({ declStart: o.offset, name, field: f.field, reason });
          };
          const fnPath = b.scope.getFunctionParent()?.path;
          if (!fnPath || b.scope.path.isProgram()) {
            skipAll("变量在脚本顶层，别的脚本也能改写");
            continue;
          }
          if (b.constantViolations.length > 0) {
            skipAll("变量被重新赋值");
            continue;
          }
          if (hasDynamicCode(b.scope.block)) {
            skipAll("所在作用域里有 with 或直接 eval");
            continue;
          }
          if (b.kind === "param" && usesArguments2(fnPath.node)) {
            skipAll("所在函数用到 arguments，可能经它换掉或改写这个对象");
            continue;
          }
          const own2 = scanRefs(b);
          let anyField = own2.anyField;
          const written = new Set(own2.written);
          for (const ab of own2.aliases) {
            if (ab === b) continue;
            const ar = scanRefs(ab);
            if (ar.anyField) anyField ||= "经变量 " + ab.identifier.name + "：" + ar.anyField;
            for (const k of ar.written) written.add(k);
            if (ab.scope.path.isProgram() || hasDynamicCode(ab.scope.block)) anyField ||= "赋给了变量 " + ab.identifier.name + "（看不全它的用法）";
          }
          if (anyField) {
            skipAll(anyField);
            continue;
          }
          for (const f of fields) {
            if (written.has(f.field)) {
              skipped.push({ declStart: o.offset, name, field: f.field, reason: "这个字段在代码里被写过" });
              continue;
            }
            if (generatedName(f.field) || (f.kind === "string" || f.kind === "number") && looksLikeTime(f.value)) {
              skipped.push({ declStart: o.offset, name, field: f.field, reason: "看起来是每次生成的值（" + (generatedName(f.field) ? "字段名 " + f.field : "值像时间") + "），要拿数据得按来源重新取" });
              continue;
            }
            const reads = own2.reads.get(f.field) ?? [];
            if (reads.length === 0) continue;
            for (const m of reads) {
              const up = m.parentPath;
              if (f.kind === "string" && up?.isMemberExpression() && up.node.computed && up.node.property === m.node && libExports.isValidIdentifier(f.value, false)) {
                up.node.computed = false;
                up.node.property = libExports.identifier(f.value);
              } else {
                const lit = literalOf2(f);
                keepLoc(lit, m.node);
                const [np] = m.replaceWith(lit);
                if (np) replacedLiterals.push(np);
              }
            }
            applied.push({ declStart: o.offset, name, field: f.field, value: f.value, kind: f.kind, count: reads.length, pauses: f.pauses });
            const body = fnPath.get("body");
            if (body && !Array.isArray(body) && body.isBlockStatement()) {
              const l = notes.get(body.node) ?? [];
              l.push(name + (libExports.isValidIdentifier(f.field, false) ? "." + f.field : "[" + JSON.stringify(f.field) + "]") + " = " + fieldValueText(f.value, f.kind));
              notes.set(body.node, l);
            }
          }
        }
      }
    });
    foldReplaced();
    for (const [body, items] of notes) {
      const text = " 断点读到的值，已直接替换：" + items.join("、") + "（以后读到不同的值会自动撤回）";
      if (body.body.length > 0) libExports.addComment(body.body[0], "leading", text, true);
      else libExports.addComment(body, "inner", text, true);
    }
    for (const a of applied) {
      const pos = toLineCol(origLines, a.declStart);
      changes.push({ kind: "runtime", rule: "observed-constant", line: pos.line, column: pos.column, exact: true, original: a.name + "." + a.field, replaced: "断点读到的值 " + fieldValueText(a.value, a.kind) + "（读到 " + a.pauses + " 次，以后读到不同的值会撤回），" + a.count + " 处读取直接替换" });
    }
    for (const k of skipped) {
      const pos = toLineCol(origLines, k.declStart);
      changes.push({ kind: "runtime", rule: "observed-constant", line: pos.line, column: pos.column, exact: true, original: k.name + "." + k.field, replaced: "不替换：" + k.reason });
    }
  }
  const lineNotes = semanticRecords.map((r) => r.note ?? "");
  const globals = implicitGlobalAssignments(ast);
  if (fixedApplied.length || opts.fixedGlobals?.length) expandAliases();
  const expanded = /* @__PURE__ */ new Map();
  const checkedAliases = /* @__PURE__ */ new Set();
  objectRejections.push(...aliases.rejected);
  for (const alias of aliases.applied) {
    expanded.set(alias.id, [.../* @__PURE__ */ new Set([...expanded.get(alias.id)?.split("、") ?? [], ...alias.reads.map((r) => r.node.name)])].join("、"));
    const checked = [...new Set(alias.reads.flatMap((r) => r.check ? [alias.id.name + "." + r.check.key + " === " + r.node.name] : []))];
    if (checked.length) checkedAliases.add(alias.id);
    addLineNote(alias.init, lineNotes, checked.length ? "全局别名（页面里核对过：" + checked.join("，") + "）" : alias.global ? "全局别名（假定引用不变）" : "局部别名");
    for (const { member: member2, node } of alias.reads) {
      raws.push({ rule: "namespace-alias", start: member2.start ?? null, end: member2.end ?? null, inexact: false, derivedText: compactCode(member2), replaced: node.name });
    }
  }
  const material = inlineFixedMaterial(ast, globals, (c) => {
    const n = nameInPage(c.id);
    return heldPair(n ? materialPair(c, n) : null);
  });
  for (const m of material.applied) {
    if (m.global) addLineNote(m.init, lineNotes, "写死的值，使用的地方直接写出（" + (m.checked ? "页面里核对过，现在还是这个值" : "假定别的脚本不改写它") + "）");
    for (const r of m.reads) raws.push({ rule: "fixed-value", start: r.node.start ?? null, end: r.node.end ?? null, inexact: false, derivedText: r.node.name, replaced: shortText(r.value) });
  }
  for (const h of material.held) {
    const o = typeof h.id.start === "number" ? mapStart(h.id.start) : null;
    const pos = o && o.exact ? toLineCol(origLines, o.offset) : { line: 0, column: -1 };
    changes.push({ kind: "static", rule: "fixed-value", line: pos.line, column: pos.column, exact: !!(o && o.exact), original: h.id.name, replaced: "写死的值没有写到使用的地方：" + h.why });
  }
  if (material.applied.length) scopes.changed();
  for (const g of globals) {
    let text = "隐式全局：" + g.name + " 在本脚本里没有声明，这里的赋值写到全局对象上（原文如此；严格模式下若没有这个全局变量会报错）";
    if (expanded.has(g.id)) {
      text += "。成员读取按 " + expanded.get(g.id) + " 显示，" + (checkedAliases.has(g.id) ? "在页面里核对过两边相等" : "假设全局名称是普通数据属性且其他脚本不改写引用");
    } else addLineNote(g.id, lineNotes, text);
    const o = typeof g.id.start === "number" ? mapStart(g.id.start) : null;
    const pos = o && o.exact ? toLineCol(origLines, o.offset) : { line: 0, column: -1 };
    changes.push({ kind: "static", rule: "implicit-global", line: pos.line, column: pos.column, exact: !!(o && o.exact), original: g.name, replaced: text });
  }
  let anchors = null;
  const nodeAt = (at2) => {
    if (!anchors) {
      const m = anchors = /* @__PURE__ */ new Map();
      walk$1(ast, (n) => {
        if (typeof n.start === "number" && (libExports.isNumericLiteral(n) || libExports.isUnaryExpression(n) || libExports.isArrayExpression(n) || libExports.isStringLiteral(n) || libExports.isIdentifier(n) || libExports.isMemberExpression(n)) && !m.has(n.start)) m.set(n.start, n);
      });
    }
    return anchors.get(at2);
  };
  if (!constants || opts.fixedValues?.length || opts.observedFields?.length || material.applied.length) constants = detectCryptoConstants(ast);
  for (const f of constants) {
    const text = findingNote(f);
    const node = nodeAt(f.anchor);
    if (node) addLineNote(node, lineNotes, text);
    const o = mapStart(f.anchor);
    const pos = o.exact ? toLineCol(origLines, o.offset) : { line: 0, column: -1 };
    changes.push({ kind: "static", rule: "crypto-algorithm", line: pos.line, column: pos.column, exact: o.exact, original: f.algo + " · " + f.part, replaced: text });
  }
  const interpreters = [];
  for (const v of vmRaw) {
    const fo = typeof v.fetch.start === "number" ? mapStart(v.fetch.start) : null;
    if (!fo || !fo.exact) continue;
    const show = (n) => generate(n, { compact: true, comments: false }).code;
    const note = interpreterNote(v, show);
    const anchorOf = (st) => !st ? null : libExports.isSwitchStatement(st) ? st.discriminant : libExports.isIfStatement(st) ? st.test : libExports.isExpressionStatement(st) ? st.expression : libExports.isVariableDeclaration(st) ? st.declarations[st.declarations.length - 1] : libExports.isReturnStatement(st) || libExports.isThrowStatement(st) ? st.argument ?? st : st;
    addLineNote(anchorOf(v.fetch), lineNotes, note);
    const handlers = [];
    for (const h of v.handlers) {
      const hn = handlerNote(h, show);
      const node = h.node;
      const anchor = libExports.isSwitchCase(node) ? node.test ?? anchorOf(node.consequent[0]) : libExports.isFunction(node) ? node.params[0] ?? (libExports.isBlockStatement(node.body) ? anchorOf(node.body.body[0]) : node.body) ?? null : libExports.isBlockStatement(node) ? anchorOf(node.body[0]) : anchorOf(node);
      if (anchor) addLineNote(anchor, lineNotes, hn);
      const hs = typeof h.start === "number" ? mapStart(h.start) : null;
      handlers.push({
        labels: h.labels,
        kind: h.kind,
        detail: h.detail,
        kindText: handlerKindText(h),
        operands: h.operands,
        stateParam: h.stateParam,
        start: hs && hs.exact ? hs.offset : null,
        end: hs && hs.exact && typeof h.end === "number" ? Math.max(hs.offset, mapEnd(h.end)) : null,
        note: hn
      });
    }
    const pos = toLineCol(origLines, fo.offset);
    const fs0 = v.fn && typeof v.fn.start === "number" ? mapStart(v.fn.start) : null;
    interpreters.push({
      dispatch: v.dispatch,
      confidence: v.confidence,
      fnName: v.fnName,
      fn: fs0 && fs0.exact && typeof v.fn.end === "number" ? { start: fs0.offset, end: Math.max(fs0.offset, mapEnd(v.fn.end)) } : null,
      fetch: { offset: fo.offset, lineNumber: pos.line - 1, columnNumber: pos.column },
      pc: v.pc,
      program: v.program,
      opcode: v.opcode,
      stack: v.stack,
      stateBase: v.stateBase,
      programLength: v.programLength,
      streams: v.streams,
      operandHelpers: v.operandHelpers,
      operandVia: v.operandVia,
      handlers,
      histogram: v.histogram,
      kinds: kindCounts(v),
      evidence: v.evidence,
      note,
      family: v.family ?? null,
      calls: v.calls,
      calledBy: v.calledBy,
      outsideCalls: v.outsideCalls,
      unclear: v.unclear,
      inside: v.inside ?? null
    });
    changes.push({ kind: "static", rule: "jsvmp-interpreter", line: pos.line, column: pos.column, exact: true, original: v.evidence[0], replaced: note });
  }
  const hashCands = [];
  for (const c of hashCandidates(ast)) {
    const o = mapStart(c.at);
    if (!o.exact) continue;
    const fn = c.fn ? (() => {
      const s0 = mapStart(c.fn.start);
      return s0.exact ? { start: s0.offset, end: Math.max(s0.offset, mapEnd(c.fn.end)) } : null;
    })() : null;
    if (c.fn && !fn) continue;
    hashCands.push({ label: c.label, algo: c.algo, at: o.offset, fn, expression: c.expression });
    const v = (opts.cryptoVectors ?? []).find((x) => x.at === o.offset && x.label === c.label);
    const node = nodeAt(c.at);
    if (!v || !node) continue;
    const call = c.label + '("abc")';
    const text = v.result === "standard" ? "页面里核对：" + call + " 与标准 " + c.algo + " 相同（" + STANDARD_VECTORS[c.algo].slice(0, 12) + "…），可以用标准库" : v.result === "different" ? "页面里核对：" + call + " = " + (v.got ?? "") + "，与标准 " + c.algo + " 不同——名字是 " + c.algo + "，实际改过或另有处理，不能直接用标准库" : "页面里核对 " + call + " 没做成：" + (v.reason ?? "");
    addLineNote(node, lineNotes, text);
    const pos = toLineCol(origLines, o.offset);
    changes.push({ kind: "runtime", rule: "crypto-algorithm", line: pos.line, column: pos.column, exact: true, original: c.label, replaced: text });
  }
  for (const r of raws) {
    if (r.start === null || r.end === null) {
      changes.push({ kind: "static", rule: r.rule, line: 0, column: -1, exact: false, original: r.derivedText, replaced: r.replaced });
      continue;
    }
    const s = mapStart(r.start);
    const e = Math.max(s.offset, mapEnd(r.end));
    const pos = toLineCol(origLines, s.offset);
    const exact = s.exact && !r.inexact;
    const text = exact ? source.slice(s.offset, e) : r.derivedText;
    changes.push({ kind: "static", rule: r.rule, line: pos.line, column: pos.column, exact, original: r.rule === "dead-decoder" && text.length > 200 ? text.slice(0, 200) + "…" : text, replaced: r.replaced });
  }
  headerKeysAsStrings(ast);
  const generated = generateCodeWithLineOrigins(ast, derived);
  const moved = moveNotesToLineEndMapped(generated.code, lineNotes);
  generated.code = moved.code;
  const gp = generated.positions;
  const posMap = new Int32Array(gp.length);
  let pn = 0;
  for (let i = 0; i < gp.length; i += 2) {
    const o = mapStart(gp[i + 1]);
    if (!o.exact) continue;
    posMap[pn++] = moved.mapOffset(gp[i]);
    posMap[pn++] = o.offset;
  }
  changes.sort((a, b) => a.line - b.line || a.column - b.column || (a.kind === b.kind ? 0 : a.kind === "runtime" ? -1 : 1));
  return {
    code: generated.code,
    lineOrigins: generated.lineOrigins.map((d) => d < 0 ? -1 : mapStart(d).offset),
    posMap: posMap.slice(0, pn),
    posExtend: (() => {
      const out = [];
      for (let i = 0; i < locSpans.length; i += 2) {
        const o = mapStart(locSpans[i]);
        if (o.exact) out.push(o.offset, Math.max(o.offset, mapEnd(locSpans[i + 1])));
      }
      return Int32Array.from(out);
    })(),
    removed: Int32Array.from(raws.flatMap((r) => {
      if (r.rule !== "unused-object" && r.rule !== "dead-decoder" || r.start === null || r.end === null || r.inexact) return [];
      const s = mapStart(r.start);
      return s.exact ? [s.offset, Math.max(s.offset, mapEnd(r.end))] : [];
    })),
    sourceHash,
    scriptId: script.scriptId,
    runtime,
    changes,
    unpackRejections,
    plainReason: "",
    dispatchRejections: dispatchRejections.map((r) => ({ ...r, ...originalLoop(r.loop) })),
    provenObjects: [...provenObjects.values()].map((p) => ({
      object: p.object,
      ...p.start === null ? { line: 0, column: -1 } : toLineCol(origLines, p.start),
      assumptions: p.assumptions
    })),
    objectRejections: objectRejections.map((r) => {
      const objectRange = originalRange(r.objectRange);
      const pos = objectRange.start === null ? { line: 0, column: -1 } : toLineCol(origLines, objectRange.start);
      return { ...r, objectRange, ...pos };
    }),
    excludedRules: opts.readableNames ? EXCLUDED_RULES.filter((r) => r.rule !== "identifier-rename") : EXCLUDED_RULES,
    passes,
    semanticRenames,
    conditionTexts,
    cryptoConstants: apiItems.filter((a) => a.constant).map((a) => ({ declStart: a.declStart, original: a.original, name: a.name })),
    fixedBindings,
    hashCandidates: hashCands,
    aliasPairs: [...pairList.values()],
    interpreters
  };
}
function lineStarts(text) {
  const out = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13 && text.charCodeAt(i + 1) === 10) continue;
    if (c === 10 || c === 13 || c === 8232 || c === 8233) out.push(i + 1);
  }
  return out;
}
function toLineCol(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = lo + hi + 1 >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] };
}
const hasOwnScope = (n) => libExports.isScopable(n) || libExports.isPattern(n);
const compactCode = (node) => generate(node, { compact: true }).code;
function removeUnusedAliases(ast, out, used) {
  freshScopes(ast);
  const dynamicFns = /* @__PURE__ */ new Set();
  const fnStack = [];
  const markDynamic = () => {
    for (const f of fnStack) dynamicFns.add(f);
  };
  const candidates = [];
  const spent = (n) => {
    const made = n.init?.type === "ObjectExpression" ? madeByObfuscator(n.init) : null;
    return made === "random" || made === "proxy" && used.has(n);
  };
  const alias = (n) => n.type === "VariableDeclarator" && n.id.type === "Identifier" && (n.init == null || n.init.type === "Identifier" || spent(n));
  traverseWhere(ast, (n) => alias(n) || n.type === "WithStatement" || isDirectEvalCall(n), {
    Function: {
      enter(path) {
        fnStack.push(path.node);
      },
      exit() {
        fnStack.pop();
      }
    },
    WithStatement() {
      markDynamic();
    },
    // 2026-12-02（weiling）：原来出现 eval 这个名字就不删，(0, eval)("this") 这类间接 eval 也算上了。间接 eval 在全局执行，看不到局部变量；只有直接 eval 算
    CallExpression(path) {
      if (isDirectEvalCall(path.node) && !path.scope.getBinding("eval")) markDynamic();
    },
    VariableDeclarator(path) {
      const id2 = path.node.id;
      const init = path.node.init;
      const decl = path.parentPath;
      if (!libExports.isIdentifier(id2) || !decl?.isVariableDeclaration() || typeof decl.listKey !== "string") return;
      if (!spent(path.node) && (decl.node.kind !== "var" || init != null && !libExports.isIdentifier(init))) return;
      candidates.push(path);
    }
  });
  const removable = (path) => {
    if (!path.node || !path.parentPath?.node) return false;
    const id2 = path.node.id;
    const init = path.node.init;
    const b = path.scope.getBinding(id2.name);
    if (!b || b.path !== path || b.referenced || b.constantViolations.length > 0) return false;
    const object = libExports.isObjectExpression(init);
    if (object ? !["var", "let", "const"].includes(b.kind) : b.kind !== "var") return false;
    const fnScope = object ? b.scope.getFunctionParent() : b.scope;
    if (!fnScope || fnScope.path.isProgram() || !fnScope.path.isFunction()) return false;
    if (dynamicFns.has(fnScope.block)) return false;
    if (libExports.isIdentifier(init)) {
      if (init.name === id2.name || init.name === "arguments") return false;
      const src = path.scope.getBinding(init.name);
      if (!src || !(src.kind === "var" || src.kind === "hoisted" || src.kind === "param")) return false;
    }
    return true;
  };
  const byPath = new Set(candidates);
  const queue = candidates.filter(removable);
  const done = /* @__PURE__ */ new Set();
  while (queue.length) {
    const path = queue.shift();
    if (done.has(path) || path.findParent((x) => done.has(x)) || !removable(path)) continue;
    done.add(path);
    const init = path.node.init;
    const reads = [];
    if (libExports.isIdentifier(init)) reads.push(path.scope.getBinding(init.name));
    else if (init) path.get("init").traverse({ ReferencedIdentifier(q) {
      const b = q.scope.getBinding(q.node.name);
      if (b && !b.path.findParent((x) => x === path)) reads.push(b);
    } });
    record(path, init && !libExports.isIdentifier(init) ? "unused-object" : "unused-alias", "（删除：" + path.node.id.name + " 已没有引用）", out);
    path.remove();
    for (const src of reads) {
      if (!src || !(src.references > 0)) continue;
      src.dereference();
      if (!src.referenced && byPath.has(src.path)) queue.push(src.path);
    }
  }
}
function declaredAndUsed(ast) {
  const out = /* @__PURE__ */ new WeakSet();
  freshScopes(ast);
  traverseWhere(ast, (n) => n.type === "VariableDeclarator" && n.id.type === "Identifier" && (n.init?.type === "ObjectExpression" || n.init?.type === "Identifier"), {
    VariableDeclarator(p) {
      if (libExports.isIdentifier(p.node.id) && p.scope.getBinding(p.node.id.name)?.referenced) out.add(p.node);
    }
  });
  return out;
}
function madeByObfuscator(o) {
  let proxy = false, random = o.properties.length > 0, odd = 0;
  for (const p of o.properties) {
    if (!libExports.isObjectProperty(p) || p.computed) return null;
    const key = libExports.isIdentifier(p.key) ? p.key.name : libExports.isStringLiteral(p.key) ? p.key.value : null;
    if (key === null || key === "__proto__") return null;
    if (libExports.isFunctionExpression(p.value) || libExports.isArrowFunctionExpression(p.value)) {
      const body = p.value.body;
      if (libExports.isBlockStatement(body) ? body.body.length === 1 && libExports.isReturnStatement(body.body[0]) : true) proxy = true;
    } else if (!literalOnly(p.value)) return null;
    if (!/^(?:[A-Za-z]{5}|_0x[0-9a-f]+)$/.test(key)) random = false;
    if (/^_0x|^.+[A-Z]/.test(key)) odd++;
  }
  return random && odd * 2 >= o.properties.length ? "random" : proxy ? "proxy" : null;
}
function record(path, rule, replaced, out) {
  const n = path.node;
  if (typeof n.start === "number" && typeof n.end === "number") {
    out.push({ rule, start: n.start, end: n.end, inexact: false, derivedText: compactCode(n), replaced });
    return;
  }
  const anc = path.findParent((p) => typeof p.node.start === "number");
  out.push({ rule, start: anc?.node.start ?? null, end: anc?.node.end ?? null, inexact: true, derivedText: compactCode(n), replaced });
}
const FOLDABLE_BINARY = /* @__PURE__ */ new Set(["+", "-", "*", "/", "%", "**", "==", "!=", "===", "!==", "<", "<=", ">", ">=", "<<", ">>", ">>>", "&", "|", "^"]);
function literalOnly(node) {
  if (!node) return false;
  if (libExports.isStringLiteral(node) || libExports.isNumericLiteral(node) || libExports.isBooleanLiteral(node) || libExports.isNullLiteral(node)) return true;
  if (libExports.isUnaryExpression(node)) return ["-", "+", "!", "~"].includes(node.operator) && literalOnly(node.argument);
  if (libExports.isBinaryExpression(node)) return FOLDABLE_BINARY.has(node.operator) && !libExports.isPrivateName(node.left) && literalOnly(node.left) && literalOnly(node.right);
  return false;
}
function evalLiteral(path) {
  if (!literalOnly(path.node)) return { ok: false };
  const r = path.evaluate();
  return r.confident ? { ok: true, value: r.value } : { ok: false };
}
function literalTruth(path) {
  const v = evalLiteral(path);
  return v.ok ? !!v.value : void 0;
}
function literalNode(value) {
  if (typeof value === "string") return libExports.stringLiteral(value);
  if (typeof value === "boolean") return libExports.booleanLiteral(value);
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) {
    return value < 0 ? libExports.unaryExpression("-", libExports.numericLiteral(-value)) : libExports.numericLiteral(value);
  }
  return null;
}
function foldLiterals(ast, out) {
  const empty2 = (n) => n.type === "ArrayExpression" && n.elements.length === 0 || n.type === "ObjectExpression" && n.properties.length === 0;
  const tail = (n) => n.type === "BinaryExpression" && n.operator === "+" && n.left.type === "BinaryExpression" && n.left.operator === "+" && literalOnly(n.right) && literalOnly(n.left.right);
  const foldable = (n) => n.type === "BinaryExpression" ? literalOnly(n) || tail(n) : n.type === "UnaryExpression" && n.operator === "!" && (empty2(n.argument) || literalOnly(n.argument) || n.argument.type === "UnaryExpression" && empty2(n.argument.argument));
  const visitor = {
    noScope: true,
    BinaryExpression: {
      enter(path) {
        const v = evalLiteral(path);
        if (!v.ok) return;
        const next = literalNode(v.value);
        if (!next) return;
        record(path, "fold-literals", compactCode(next), out);
        path.replaceWith(next);
        path.skip();
      },
      // 里面的先折好
      exit(path) {
        const n = path.node, l = n.left;
        if (n.operator !== "+" || !libExports.isStringLiteral(n.right) || !libExports.isBinaryExpression(l, { operator: "+" }) || !libExports.isStringLiteral(l.right) || libExports.isPrivateName(l.left)) return;
        const text = libExports.stringLiteral(l.right.value + n.right.value);
        text.start = l.right.start;
        text.end = n.right.end;
        text.loc = l.right.loc;
        const next = libExports.binaryExpression("+", l.left, text);
        next.start = n.start;
        next.end = n.end;
        next.loc = n.loc;
        record(path, "fold-literals", compactCode(next), out);
        path.replaceWith(next);
        path.skip();
      }
    },
    UnaryExpression(path) {
      if (path.node.operator !== "!") return;
      let value;
      const arg = path.node.argument;
      if (libExports.isArrayExpression(arg) && arg.elements.length === 0 || libExports.isObjectExpression(arg) && arg.properties.length === 0) value = false;
      else if (literalOnly(arg) && !libExports.isBooleanLiteral(arg)) value = literalTruth(path);
      else if (libExports.isUnaryExpression(arg, { operator: "!" }) && libExports.isArrayExpression(arg.argument) && arg.argument.elements.length === 0) value = true;
      if (value === void 0) return;
      const next = libExports.booleanLiteral(value);
      record(path, "boolean-literal", String(value), out);
      path.replaceWith(next);
      path.skip();
    }
  };
  traverseWhere(ast, foldable, visitor);
}
const VALID_IDENT = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const RESERVED = /* @__PURE__ */ new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield"
]);
function headerKeysAsStrings(ast) {
  const isHeaders = (o) => libExports.isIdentifier(o, { name: "headers" }) || libExports.isMemberExpression(o) && (!o.computed && libExports.isIdentifier(o.property, { name: "headers" }) || o.computed && libExports.isStringLiteral(o.property, { value: "headers" }));
  const callees = /* @__PURE__ */ new Set();
  walk$1(ast.program, (n) => {
    if (n.type === "CallExpression" || n.type === "NewExpression" || n.type === "OptionalCallExpression") callees.add(n.callee);
  });
  const asString = (id2) => {
    const s = libExports.stringLiteral(id2.name);
    s.start = id2.start;
    s.end = id2.end;
    s.loc = id2.loc;
    return s;
  };
  walk$1(ast.program, (n) => {
    if ((n.type === "MemberExpression" || n.type === "OptionalMemberExpression") && !n.computed && libExports.isIdentifier(n.property) && !callees.has(n) && isHeaders(n.object)) {
      n.property = asString(n.property);
      n.computed = true;
    } else if (n.type === "ObjectProperty" && !n.computed && (libExports.isIdentifier(n.key, { name: "headers" }) || libExports.isStringLiteral(n.key, { value: "headers" })) && libExports.isObjectExpression(n.value)) {
      for (const p of n.value.properties) {
        if (!libExports.isObjectProperty(p) || p.computed || !libExports.isIdentifier(p.key)) continue;
        p.key = asString(p.key);
        p.shorthand = false;
      }
    }
  });
}
function staticMembers(ast, out) {
  const plain = (n) => n.computed && libExports.isStringLiteral(n.property) && VALID_IDENT.test(n.property.value) && !RESERVED.has(n.property.value);
  traverseWhere(ast, (n) => n.type === "MemberExpression" && plain(n), {
    noScope: true,
    MemberExpression(path) {
      const prop = path.node.property;
      if (!plain(path.node) || !libExports.isStringLiteral(prop)) return;
      const next = libExports.memberExpression(path.node.object, libExports.identifier(prop.value), false);
      record(path, "static-member", compactCode(next), out);
      path.node.computed = false;
      path.node.property = libExports.identifier(prop.value);
    }
  });
}
function plainStrings(ast) {
  walk$1(ast.program, (n) => {
    if (n.type !== "StringLiteral") return;
    const raw = n.extra?.raw;
    if (!raw || !/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\})/.test(raw)) return;
    if (/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\ufeff]/.test(String(n.value))) return;
    delete n.extra;
  });
}
function radixNumbers(ast, out) {
  const radix = (n) => {
    const raw = n.extra?.raw;
    return !!raw && /^0[xXoObB]/.test(raw);
  };
  traverseWhere(ast, (n) => n.type === "NumericLiteral" && radix(n), {
    noScope: true,
    NumericLiteral(path) {
      if (!radix(path.node)) return;
      record(path, "hex-number", String(path.node.value), out);
      delete path.node.extra;
    }
  });
}
function guardDirectivePrologues(ast) {
  const guard = (body) => {
    for (const stmt of body) {
      if (!libExports.isExpressionStatement(stmt) || !libExports.isStringLiteral(stmt.expression)) break;
      stmt.expression = libExports.parenthesizedExpression(stmt.expression);
    }
  };
  guard(ast.program.body);
  walk$1(ast.program, (n) => {
    if (libExports.isFunction(n) && libExports.isBlockStatement(n.body)) guard(n.body.body);
  });
}
const declareOnly = (names) => libExports.variableDeclaration("var", names.map((n) => libExports.variableDeclarator(libExports.identifier(n))));
function needsValueWrap(path, kept, withPresent) {
  const parent = path.parent;
  const member2 = libExports.isMemberExpression(kept) || libExports.isOptionalMemberExpression(kept);
  const ident = libExports.isIdentifier(kept);
  if ((libExports.isCallExpression(parent) || libExports.isOptionalCallExpression(parent)) && path.key === "callee" || libExports.isTaggedTemplateExpression(parent) && path.key === "tag") {
    return member2 || ident && (kept.name === "eval" || withPresent);
  }
  if (libExports.isUnaryExpression(parent) && path.key === "argument") {
    if (parent.operator === "delete") return member2 || ident;
    if (parent.operator === "typeof") return ident;
  }
  return false;
}
function hoistedNeeded(path, dropped, gone, dynamic) {
  if (!dropped) return [];
  const vars = /* @__PURE__ */ new Set(), fns = /* @__PURE__ */ new Set();
  const look2 = (n) => {
    if (libExports.isFunctionDeclaration(n)) {
      if (n.id) fns.add(n.id.name);
      return;
    }
    if (libExports.isFunction(n) || libExports.isClass(n)) return;
    if (libExports.isVariableDeclaration(n) && n.kind === "var") for (const k of Object.keys(libExports.getBindingIdentifiers(n))) vars.add(k);
    for (const key of libExports.VISITOR_KEYS[n.type] ?? []) for (const c of Array.isArray(n[key]) ? n[key] : [n[key]]) if (c) look2(c);
  };
  look2(dropped);
  if (!vars.size && !fns.size) return [];
  const home = path.scope.getFunctionParent() ?? path.scope.getProgramParent();
  const seen = dynamic || home.path.isProgram();
  if (fns.size) {
    if (seen) return null;
    let used = false;
    const find = (n) => {
      if (used || n === dropped || gone.has(n)) return;
      if (n.type === "Identifier" && fns.has(n.name)) {
        used = true;
        return;
      }
      for (const key of libExports.VISITOR_KEYS[n.type] ?? []) for (const c of Array.isArray(n[key]) ? n[key] : [n[key]]) if (c) find(c);
    };
    find(home.block);
    if (used) return null;
  }
  const outside = (p) => !p.findParent((q) => q.node === dropped || gone.has(q.node)) && p.node !== dropped;
  const keep = [];
  for (const name of vars) {
    const b = home.getOwnBinding(name);
    if (!b) return null;
    if (b.kind === "param" || outside(b.path) || b.constantViolations.some((v) => v.isVariableDeclarator() && outside(v))) continue;
    if (seen || b.referencePaths.some(outside) || b.constantViolations.some(outside)) keep.push(name);
  }
  return keep;
}
function keptStatements(path, kept, freed) {
  if (!libExports.isBlockStatement(kept) || kept.directives.length) return [kept];
  const names = [];
  for (const s of kept.body) {
    if (libExports.isFunctionDeclaration(s)) return [kept];
    if (libExports.isClassDeclaration(s) || libExports.isVariableDeclaration(s) && s.kind !== "var") names.push(...Object.keys(libExports.getBindingIdentifiers(s)));
  }
  if (names.length) {
    if (!path.parentPath?.isBlockStatement()) return [kept];
    const program = path.scope.getProgramParent();
    const had = freed.get(path.parent) ?? /* @__PURE__ */ new Set();
    if (names.some((n) => had.has(n) || path.scope.getBinding(n) || n in program.globals)) return [kept];
    freed.set(path.parent, /* @__PURE__ */ new Set([...had, ...names]));
  }
  return kept.body;
}
function constantBranches(ast, out) {
  let withPresent = false, evalPresent = false;
  const gone = /* @__PURE__ */ new Set();
  const freed = /* @__PURE__ */ new WeakMap();
  const fixedTest = (n) => {
    if (n.type === "WithStatement") withPresent = true;
    if (isDirectEvalCall(n)) evalPresent = true;
    return (n.type === "IfStatement" || n.type === "ConditionalExpression" || n.type === "WhileStatement") && literalOnly(n.test);
  };
  const visitor = {
    IfStatement(path) {
      const truth = literalTruth(path.get("test"));
      if (truth === void 0) return;
      const kept = truth ? path.node.consequent : path.node.alternate;
      const dropped = truth ? path.node.alternate : path.node.consequent;
      const vars = hoistedNeeded(path, dropped, gone, withPresent || evalPresent);
      if (!vars) return;
      if (kept && !libExports.isBlockStatement(kept) && libExports.isDeclaration(kept)) return;
      record(path, "constant-branch", kept ? compactCode(kept) : "（删除）", out);
      if (dropped) gone.add(dropped);
      const next = [...vars.length ? [declareOnly(vars)] : [], ...kept ? path.inList ? keptStatements(path, kept, freed) : [kept] : []];
      if (next.length === 0) path.remove();
      else if (next.length === 1) path.replaceWith(next[0]);
      else if (path.inList) path.replaceWithMultiple(next);
      else path.replaceWith(libExports.blockStatement(next));
    },
    ConditionalExpression(path) {
      const truth = literalTruth(path.get("test"));
      if (truth === void 0) return;
      const kept = truth ? path.node.consequent : path.node.alternate;
      const next = needsValueWrap(path, kept, withPresent) ? libExports.sequenceExpression([libExports.numericLiteral(0), kept]) : kept;
      record(path, "constant-branch", compactCode(next), out);
      path.replaceWith(next);
    },
    WhileStatement(path) {
      if (literalTruth(path.get("test")) !== false) return;
      const vars = hoistedNeeded(path, path.node.body, gone, withPresent || evalPresent);
      if (!vars) return;
      record(path, "constant-branch", "（删除）", out);
      gone.add(path.node.body);
      if (vars.length) path.replaceWith(declareOnly(vars));
      else path.remove();
    }
  };
  if (!someNode(ast, fixedTest)) return;
  freshScopes(ast);
  traverseWhere(ast, fixedTest, visitor);
}
function buildRestoredViewFromParams(params) {
  return buildRestoredView(params.script, params.dryRunResult ?? null, {
    evalEvidence: Array.isArray(params.evalEvidence) ? params.evalEvidence : [],
    semanticPlan: Array.isArray(params.semanticPlan) ? params.semanticPlan : [],
    fixedValues: Array.isArray(params.fixedValues) ? params.fixedValues : [],
    fixedGlobals: Array.isArray(params.fixedGlobals) ? params.fixedGlobals : [],
    readableNames: params.readableNames === true,
    observedFields: Array.isArray(params.observedFields) ? params.observedFields : [],
    cryptoVectors: Array.isArray(params.cryptoVectors) ? params.cryptoVectors : [],
    aliasPairs: Array.isArray(params.aliasPairs) ? params.aliasPairs : []
  });
}
const formatWorkerUrl = "/assets/format.worker-CizyEbdF.js";
async function sandboxEval(code) {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    document.body.appendChild(iframe);
    try {
      const win = iframe.contentWindow;
      if (!win) throw new Error("Cannot access iframe contentWindow");
      win.atob = atob;
      win.btoa = btoa;
      win.decodeURIComponent = decodeURIComponent;
      win.encodeURIComponent = encodeURIComponent;
      win.decodeURI = decodeURI;
      win.encodeURI = encodeURI;
      win.escape = escape;
      win.unescape = unescape;
      win.parseInt = parseInt;
      win.parseFloat = parseFloat;
      win.isNaN = isNaN;
      win.isFinite = isFinite;
      win.String = String;
      win.Number = Number;
      win.Boolean = Boolean;
      win.Array = Array;
      win.Object = Object;
      win.Math = Math;
      win.Date = Date;
      win.RegExp = RegExp;
      win.JSON = JSON;
      win.Map = Map;
      win.Set = Set;
      win.Error = Error;
      win.TypeError = TypeError;
      win.RangeError = RangeError;
      win.Uint8Array = Uint8Array;
      win.ArrayBuffer = ArrayBuffer;
      win.TextEncoder = TextEncoder;
      win.TextDecoder = TextDecoder;
      win.console = { log() {
      }, warn() {
      }, error() {
      }, info() {
      }, debug() {
      }, trace() {
      }, dir() {
      }, table() {
      } };
      const result = win.eval(code);
      resolve(result);
    } catch (err) {
      reject(err);
    } finally {
      document.body.removeChild(iframe);
    }
  });
}
function evalInFreshFrame(code, timeoutMs = 2e4, later = false) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.style.display = "none";
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    frame.srcdoc = '<!doctype html><meta charset="utf-8"><script>window.addEventListener("message",function(e){var d=e.data||{};var r;try{r={ok:true,value:(0,eval)(d.code)};}catch(err){r={ok:false,error:String(err&&err.message||err)};}e.source.postMessage({nonce:d.nonce,r:r},"*");});<\/script>';
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("message", onMsg);
      frame.remove();
    };
    const onMsg = (e) => {
      if (e.source !== frame.contentWindow || !e.data || e.data.nonce !== nonce) return;
      if (later && !e.data.late && e.data.r && e.data.r.ok) return;
      cleanup();
      if (e.data.r && e.data.r.ok) resolve(e.data.r.value);
      else reject(new Error(e.data.r ? e.data.r.error : "沙箱没有返回结果"));
    };
    timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("沙箱执行超时（" + timeoutMs / 1e3 + " 秒）"));
    }, timeoutMs);
    window.addEventListener("message", onMsg);
    if (later) {
      const post = "(function (r) { parent.postMessage({ nonce: " + JSON.stringify(nonce) + ', late: true, r: r }, "*"); })';
      code = "(function (post) { Promise.resolve(" + code + ").then(function (v) { post({ ok: true, value: v }); }, function (e) { post({ ok: false, error: String(e && e.message || e) }); }); })(" + post + ")";
    }
    frame.onload = () => frame.contentWindow?.postMessage({ nonce, code }, "*");
    document.body.appendChild(frame);
  });
}
window.addEventListener("message", async (event) => {
  const { method, params } = event.data || {};
  const port = event.ports?.[0];
  if (!port || !method) return;
  try {
    if (method === "recover") {
      const opts = {
        useSandbox: true,
        sandboxEval,
        enableObjectMapping: true
      };
      if (params.externalMappings) {
        opts.externalMappings = params.externalMappings;
      }
      const result = await recover(params.code, opts);
      port.postMessage({ result });
    } else if (method === "format") {
      const ast = parseCode(params.code);
      const formatted = generateCodeWithLineOrigins(ast, params.code, { indent: "    " });
      port.postMessage({ result: { code: formatted.code, lineOrigins: formatted.lineOrigins, posMap: formatted.positions, hl: chunkStates(formatted.code) } });
    } else if (method === "restore-view") {
      const view = await buildRestoredViewFromParams(params);
      port.postMessage({ result: { ...view, hl: chunkStates(view.code) } });
    } else if (method === "sandbox-decode") {
      const t0 = performance.now();
      const raw = await evalInFreshFrame(String(params.code));
      const parsed = typeof raw === "string" ? JSON.parse(raw) : null;
      const values = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.values) ? parsed.values : null;
      if (!values) throw new Error("沙箱没有返回结果数组");
      const extra = parsed && !Array.isArray(parsed) ? { state: typeof parsed.state === "string" ? parsed.state : null, hashes: typeof parsed.hashes === "string" ? parsed.hashes : null, orderDependent: Number(parsed.orderDependent) || 0 } : {};
      port.postMessage({ result: { values, ms: Math.round(performance.now() - t0), ...extra } });
    } else if (method === "export-run") {
      const raw = await evalInFreshFrame(String(params.code), params.later ? 8e3 : void 0, params.later === true);
      port.postMessage({ result: typeof raw === "string" ? JSON.parse(raw) : null });
    } else if (method === "apply-verified") {
      const dryRunResult = params.dryRunResult;
      const script = params.script;
      const result = await applyVerifiedReplacements(dryRunResult, script);
      port.postMessage({ result });
    } else {
      throw new Error(`Unknown method: ${method}`);
    }
  } catch (err) {
    port.postMessage({ error: err.message });
  }
});
window.parent.postMessage({ type: "sandbox-ready" }, "*");
void fetch(formatWorkerUrl).then((r) => r.text()).then((code) => {
  const fw = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { name: "ob-recover-format" });
  fw.addEventListener("error", (e) => {
    console.warn("[OB-Recover] 格式化 Worker 出错：", e.message);
  });
  const ch = new MessageChannel();
  fw.postMessage({ port: ch.port1 }, [ch.port1]);
  window.parent.postMessage({ type: "sandbox-format-port" }, "*", [ch.port2]);
}).catch((err) => {
  console.warn("[OB-Recover] 格式化 Worker 开不了：", err && err.message ? err.message : err);
});
