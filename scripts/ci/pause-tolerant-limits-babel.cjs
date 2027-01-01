// The browser tests' counterpart of pause-tolerant-limits.mjs. Playwright loads
// its test files through Babel, and takes a Babel plugin from the config. This
// one adds the room for a pause to each `test.setTimeout(120_000)` and to each
// `{ timeout: 30_000 }` that is given to an assertion, a wait or an action.
// It is CommonJS because Playwright loads it in the middle of an import.
"use strict";

const minimumMs = 1_000;
// Another plugin may make Babel visit the same call again.
const extended = new WeakSet();

/** Babel plugin. `options.allowanceMs` is the time to add. */
module.exports = function pauseTolerantLimitsForBabel(_api, options) {
  const extend = (node) => {
    if (node?.type !== "NumericLiteral" || node.value < minimumMs || extended.has(node)) return;
    extended.add(node);
    node.value += options.allowanceMs;
    // Babel would otherwise print the number as it was written.
    delete node.extra;
  };
  return {
    name: "paperclip-pause-tolerant-limits",
    visitor: {
      CallExpression({ node }) {
        const { callee } = node;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (callee.property.name === "setTimeout") {
          if (callee.object.type === "Identifier" && callee.object.name === "test") extend(node.arguments[0]);
          return;
        }
        const last = node.arguments.at(-1);
        if (last?.type !== "ObjectExpression") return;
        for (const property of last.properties) {
          if (property.type === "ObjectProperty" && !property.computed && (property.key.name ?? property.key.value) === "timeout") {
            extend(property.value);
          }
        }
      },
    },
  };
};
