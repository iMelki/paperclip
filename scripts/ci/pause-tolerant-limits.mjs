// Many tests and hooks carry a time limit of their own, such as
// `beforeEach(async () => { … }, 60_000)`. Such a limit wins over the one in the
// test project's config, so the room that test-time-limit.mjs makes for a pause
// of the CI machine never reaches it. This plugin adds that room to each of them
// while CI loads the test file. Without the variable, as on a developer's
// machine, there is no plugin and every limit stays as written.
import { pauseAllowanceEnvName, testTimeLimit } from "./test-time-limit.mjs";

const testFile = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|[\\/]__tests__[\\/].*\.[cm]?[jt]sx?)(?:\?.*)?$/;
const registersTest = /^(?:it|test|describe|suite|beforeEach|beforeAll|afterEach|afterAll|onTestFinished|onTestFailed)(?:[A-Z]\w*)?$|^\w+(?:Test|It)$|^windowsOnly$/;
const functionTypes = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

/** The name that a call starts from: `it` for both `it.each(rows)(…)` and `it.skipIf(x)(…)`. */
function rootName(callee) {
  let node = callee;
  for (;;) {
    if (node.type === "Identifier") return node.name;
    if (node.type === "MemberExpression") node = node.object;
    else if (node.type === "CallExpression") node = node.callee;
    else if (node.type === "TaggedTemplateExpression") node = node.tag;
    else return null;
  }
}

function memberName(callee) {
  return callee.type === "MemberExpression" && !callee.computed && callee.object.type === "Identifier"
    ? `${callee.object.name}.${callee.property.name}`
    : null;
}

const waits = new Set(["vi.waitFor", "vi.waitUntil", "expect.poll"]);
// Many suites have a small `waitFor…(check, timeoutMs, intervalMs)` of their own.
// A number below this is an interval there, or a wait that is short on purpose.
const ownWait = /^waitFor\w*$/;
const ownWaitMinimumMs = 5_000;
const waitMinimumMs = 1_000;

/** Whether the call is a wait, and whether it is one of a suite's own. */
function waitKind(call) {
  if (call?.type !== "CallExpression") return null;
  if (call.callee.type === "Identifier" && ownWait.test(call.callee.name)) return "own";
  return waits.has(memberName(call.callee)) ? "vitest" : null;
}

/**
 * The wait in `expect(wait).rejects` and `wait.catch(…)`. It is one that may run
 * out, and with more time the test would only sit there for longer.
 */
function waitThatMayRunOut(node) {
  if (node.type !== "MemberExpression" || node.computed) return null;
  if (node.property.name === "catch") return node.object;
  const { object } = node;
  if (node.property.name !== "rejects" || object.type !== "CallExpression" || object.callee.name !== "expect") return null;
  const [argument] = object.arguments;
  return argument?.type === "ArrowFunctionExpression" ? argument.body : argument ?? null;
}

/** The parts of one call that state a time limit. */
function limitNodes(call) {
  const wait = waitKind(call);
  if (!wait && !registersTest.test(rootName(call.callee) ?? "")) return [];
  const callback = call.arguments.findIndex((argument) => functionTypes.has(argument.type));
  // A limit can only follow the test itself: the number in `it.each([1, 2])` is not one.
  if (callback < 0) return [];
  const minimumMs = wait === "own" ? ownWaitMinimumMs : wait ? waitMinimumMs : 1;
  return call.arguments.flatMap((argument, index) => {
    if (argument.type === "ObjectExpression") {
      return argument.properties
        .filter((property) => property.type === "Property" && !property.computed && !property.shorthand
          && (property.key.name ?? property.key.value) === "timeout")
        .map((property) => property.value);
    }
    if (index <= callback || functionTypes.has(argument.type) || argument.type === "SpreadElement") return [];
    return [argument];
  }).filter((limit) => limit.type === "Literal" ? limit.value >= minimumMs : wait !== "own");
}

/** The code with `allowanceMs` more in every time limit that a test, hook or wait states itself. */
export function addPauseAllowance(code, program, allowanceMs) {
  const limits = [];
  const mayRunOut = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node.type !== "string") return;
    // A call is always visited after the expression around it.
    const wait = waitThatMayRunOut(node);
    if (waitKind(wait)) mayRunOut.add(wait);
    if (node.type === "CallExpression" && !mayRunOut.has(node)) limits.push(...limitNodes(node));
    for (const key in node) if (key !== "parent" && typeof node[key] === "object") visit(node[key]);
  };
  visit(program);
  let result = code;
  for (const { start, end, type, value } of limits.sort((a, b) => b.start - a.start)) {
    const text = code.slice(start, end);
    if (text.includes("testTimeLimit")) continue;
    const longer = type === "Literal"
      ? (typeof value === "number" ? String(value + allowanceMs) : text)
      // A named limit may also be an options object or undefined: those pass as they are.
      : `((limit) => typeof limit === "number" && limit > 0 ? limit + ${allowanceMs} : limit)(${text})`;
    result = result.slice(0, start) + longer + result.slice(end);
  }
  return result;
}

/** For a test project's `plugins`. */
export function pauseTolerantLimits(env = process.env) {
  const allowanceMs = testTimeLimit(0, env);
  if (allowanceMs === 0) return [];
  return [{
    name: `paperclip:${pauseAllowanceEnvName}`,
    transform(code, id) {
      if (id.includes("/node_modules/") || !testFile.test(id)) return null;
      const result = addPauseAllowance(code, this.parse(code), allowanceMs);
      // Only numbers inside a line change, so the lines of the earlier source map still fit.
      return result === code ? null : { code: result, map: null };
    },
  }];
}
