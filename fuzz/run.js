// Run random documents through the TypeScript implementation, the Rust
// implementation and the reference interpreter, and report every document on
// which the three do not agree, shrunk to the fewest lines that still disagree.
//
//   node fuzz/run.js [seed] [count]
//
// Exits 1 if any document disagrees. See README.md for what has to be built first.

const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { generate } = require("./generate");
const { interpret, comparable } = require("./reference-interpreter");

const repo = path.join(__dirname, "..");
const tsBuild = path.join(repo, "bindings", "typescript", "parser", "build", "parser", "src");
// A debug build: a panic unwinds there, so the harness can report it for the one
// case that caused it. The release profile aborts the process on a panic.
const harness = path.join(repo, "target", "debug", "examples", "fuzz-harness");
for (const needed of [path.join(tsBuild, "index.js"), harness]) {
  if (!fs.existsSync(needed)) {
    console.error(`Missing ${path.relative(repo, needed)}. Build it first: see fuzz/README.md.`);
    process.exit(2);
  }
}
const { MOTLYSession } = require(path.join(tsBuild, "index.js"));
const { parse } = require(path.join(tsBuild, "parser.js"));

const seed = parseInt(process.argv[2] || "1", 10);
const count = parseInt(process.argv[3] || "10000", 10);
const SHOWN = 5;

/** A tree from either implementation in the form results are compared in. */
function comparableTree(node) {
  const out = {};
  if (node.deleted) out.deleted = true;
  if (node.eq !== undefined) out.eq = Array.isArray(node.eq) ? node.eq.map(comparableTree) : node.eq;
  if (node.properties) {
    out.properties = {};
    for (const name of Object.keys(node.properties).sort()) out.properties[name] = comparableTree(node.properties[name]);
  }
  return out;
}
const comparableError = (e) => ({ code: e.code, line: e.begin.line, column: e.begin.column });

function runTypeScript(c) {
  try {
    const session = new MOTLYSession(c.options);
    const errors = [];
    for (const input of c.inputs) errors.push(...session.parse(input).errors.map(comparableError));
    const result = session.finish();
    errors.push(...result.errors.map(comparableError));
    return JSON.stringify({ tree: comparableTree(result.getValue()), errors });
  } catch (e) {
    return "threw " + String(e);
  }
}

function runReference(c) {
  try {
    const parses = [];
    const errors = [];
    for (const input of c.inputs) {
      try {
        parses.push(parse(input));
      } catch (e) {
        if (!e || !e.code) throw e;
        errors.push(comparableError(e));
      }
    }
    const result = interpret(parses, c.options);
    return JSON.stringify({ tree: comparable(result.tree), errors: [...errors, ...result.errors] });
  } catch (e) {
    return "threw " + String(e);
  }
}

/** One result per case, in order, from a single run of the Rust harness. */
function runRust(cases) {
  const input = cases.map((c) => JSON.stringify(c)).join("\n") + "\n";
  const run = spawnSync(harness, { input, encoding: "utf8", maxBuffer: 1 << 30 });
  const lines = run.stdout.split("\n").filter(Boolean);
  if (run.status !== 0 || lines.length !== cases.length) {
    return cases.map(() => `harness failed (status ${run.status}): ${String(run.stderr).slice(0, 200)}`);
  }
  return lines.map((line) => {
    const result = JSON.parse(line);
    return result.panicked ? "panicked" : JSON.stringify({ tree: comparableTree(result.tree), errors: result.errors });
  });
}

function disagreement(c, rust) {
  const reference = runReference(c);
  const typescript = runTypeScript(c);
  if (reference === typescript && reference === rust) return null;
  return { reference, typescript, rust };
}

/** Drop whole inputs, then single lines, for as long as the three still disagree. */
function shrink(c) {
  let current = c;
  const stillDisagrees = (candidate) => disagreement(candidate, runRust([candidate])[0]) !== null;
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < current.inputs.length && current.inputs.length > 1; i++) {
      const candidate = { ...current, inputs: current.inputs.filter((_, j) => j !== i) };
      if (stillDisagrees(candidate)) {
        current = candidate;
        changed = true;
        i--;
      }
    }
    for (let i = 0; i < current.inputs.length; i++) {
      let lines = current.inputs[i].split("\n");
      for (let j = 0; j < lines.length && lines.length > 1; j++) {
        const fewer = lines.filter((_, k) => k !== j);
        const candidate = { ...current, inputs: current.inputs.map((text, k) => (k === i ? fewer.join("\n") : text)) };
        if (stillDisagrees(candidate)) {
          current = candidate;
          lines = fewer;
          changed = true;
          j--;
        }
      }
    }
  }
  return current;
}

const cases = generate(seed, count);
const rustResults = runRust(cases);
let disagreeing = 0;
for (let i = 0; i < cases.length; i++) {
  if (disagreement(cases[i], rustResults[i]) === null) continue;
  disagreeing++;
  if (disagreeing > SHOWN) continue;
  const small = shrink(cases[i]);
  const found = disagreement(small, runRust([small])[0]);
  console.log(`\ncase ${cases[i].id}, options ${JSON.stringify(small.options)}`);
  small.inputs.forEach((text, n) => console.log(`--- parse ${n}\n${text}`));
  const show = (label, result) => console.log(`${label} ${result.length > 600 ? result.slice(0, 600) + " ..." : result}`);
  show("reference: ", found.reference);
  if (found.typescript !== found.reference) show("typescript:", found.typescript);
  if (found.rust !== found.reference) show("rust:      ", found.rust);
}
console.log(`\nseed ${seed}: ${cases.length} documents, ${disagreeing} on which the three disagree`);
process.exit(disagreeing === 0 ? 0 : 1);
