// Check that docs/motly-grammar.md and the two parsers accept exactly the same
// texts. Every text is put to the grammar, to the TypeScript parser and to the
// Rust parser, and any text on which the three do not agree is reported.
//
//   node fuzz/grammar-check.js [seed] [count]
//
// Exits 1 if any text disagrees. See README.md for what has to be built first.

const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { readGrammar, fits, write } = require("./grammar");
const { generate, random: seeded } = require("./generate");

const repo = path.join(__dirname, "..");
const tsBuild = path.join(repo, "bindings", "typescript", "parser", "build", "parser", "src");
const harness = path.join(repo, "target", "debug", "examples", "fuzz-harness");
for (const needed of [path.join(tsBuild, "index.js"), harness]) {
  if (!fs.existsSync(needed)) {
    console.error(`Missing ${path.relative(repo, needed)}. Build it first: see fuzz/README.md.`);
    process.exit(2);
  }
}
const { MOTLYSession } = require(path.join(tsBuild, "index.js"));

const seed = parseInt(process.argv[2] || "1", 10);
const count = parseInt(process.argv[3] || "20000", 10);
const SHOWN = 12;

const random = seeded(seed);
const below = (n) => Math.floor(random() * n);
const pick = (list) => list[below(list.length)];

// ── Texts ───────────────────────────────────────────────────────────

const rules = readGrammar();

/** Every input in the shared fixtures. */
function fixtureTexts() {
  const dir = path.join(repo, "test-data", "fixtures");
  const texts = [];
  for (const file of ["parse.json", "parse-errors.json", "refs.json", "session.json"]) {
    for (const fixture of JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"))) {
      const collect = (v) => {
        if (typeof v === "string") texts.push(v);
        else if (Array.isArray(v)) v.forEach(collect);
        else if (v && typeof v === "object" && typeof v.input === "string") texts.push(v.input);
      };
      collect(fixture.input);
      collect(fixture.steps);
    }
  }
  return texts;
}

// Pieces a damaged text is likely to need to reach the corners of the grammar.
const PIECES = [
  " ", "\n", "\t", "\r\n", ",", ".", ":", "=", ":=", "{", "}", "[", "]", "$", "^", "-", "-...", "...", "@", "#",
  '"', "'", "`", '"""', "'''", "\\", "<<<\n", ">>>", "\n>>>\n", "@true", "@false", "@none", "@env.", "@2024-02-29",
  "T10:30", "T", ":45", ".5", "Z", "+08:00", "-0800", "T10:30+0800", "T10:30:45.5-08:00", "+", "1", "0", "e", "E", "e5", "1e5", "-1", "x", "_", "é", "𝄞",
  "\f", "\v", "\u00a0", "\ufeff", "\u00bf", "\u00c0", "\u00d6", "\u00d7", "\u00d8", "\u00f6", "\u00f7", "\u00f8", "\u024f", "\u0250", "\u1dff", "\u1e00", "\u1eff", "\u1f00",
  "\\u00e9", "\\ud834\\udd1e", "\\ud834", "\\udd1e", "\\u12", "[0]", "[ 1 ]", "$^", "$^^.a", "$a.b[0]",
];

/** `text` with a few characters removed, repeated, swapped or replaced by pieces. */
function damage(text) {
  let chars = Array.from(text);
  for (let edits = 1 + below(3); edits > 0; edits--) {
    const at = below(chars.length + 1);
    const kind = below(5);
    if (kind === 0) chars.splice(at, 1);
    else if (kind === 1) chars.splice(at, 0, ...Array.from(pick(PIECES)));
    else if (kind === 2) chars.splice(at, 1, ...Array.from(pick(PIECES)));
    else if (kind === 3 && at < chars.length) chars.splice(at, 0, chars[at]);
    else if (at + 1 < chars.length) [chars[at], chars[at + 1]] = [chars[at + 1], chars[at]];
  }
  return chars.join("");
}

/** The rules a rule's alternatives name, such as every kind of literal. */
function alternativesOf(name) {
  const node = rules.get(name);
  return (node.kind === "choice" ? node.options : [node]).filter((o) => o.kind === "rule").map((o) => o.name);
}
// One value of a single kind in a short statement, so that damage lands on it.
const VALUE_KINDS = [...alternativesOf("literal"), ...alternativesOf("string"), "REFERENCE", "array"].filter(
  (name) => name !== "string"
);
const oneValue = () => pick(["x = ", "x := ", "x = [", "a { b = "]) + write(rules, random, pick(VALUE_KINDS), 6) + pick(["", "", " ", "\n", " y", " { }"]);

const fixtures = fixtureTexts();
const generated = generate(seed, Math.ceil(count / 8)).flatMap((c) => c.inputs);
const texts = [...fixtures];
while (texts.length < count) {
  const kind = below(12);
  if (kind < 3) texts.push(write(rules, random, "document", 5 + below(25)));
  else if (kind < 5) texts.push(damage(write(rules, random, "document", 5 + below(20))));
  else if (kind < 6) texts.push(pick(generated));
  else if (kind < 8) texts.push(damage(pick(below(2) ? fixtures : generated)));
  else if (kind < 9) texts.push(oneValue());
  else texts.push(damage(oneValue()));
}

// ── The three answers ───────────────────────────────────────────────

const SYNTAX = "tag-parse-syntax-error";
const TOO_DEEP = "nesting-too-deep";

function typescriptAnswer(text) {
  try {
    const codes = new MOTLYSession().parse(text).errors.map((e) => e.code);
    return codes.includes(TOO_DEEP) ? "too deep" : codes.length === 0;
  } catch (e) {
    return "threw " + String(e);
  }
}

function rustAnswers(all) {
  const input = all.map((text, id) => JSON.stringify({ id, inputs: [text], options: {} })).join("\n") + "\n";
  const run = spawnSync(harness, { input, encoding: "utf8", maxBuffer: 1 << 30 });
  const lines = run.stdout.split("\n").filter(Boolean);
  if (run.status !== 0 || lines.length !== all.length) {
    console.error(`The Rust harness failed (status ${run.status}): ${String(run.stderr).slice(0, 300)}`);
    process.exit(2);
  }
  return lines.map((line) => {
    const result = JSON.parse(line);
    if (result.panicked) return "panicked";
    const codes = result.errors.map((e) => e.code);
    return codes.includes(TOO_DEEP) ? "too deep" : !codes.includes(SYNTAX);
  });
}

function daysIn(year, month) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}
/** True when the text holds something the grammar document rules out in prose. */
function beyondGrammar(text) {
  for (const m of text.matchAll(/@(\d{4})-(\d\d)-(\d\d)/g)) {
    if (Number(m[3]) > daysIn(Number(m[1]), Number(m[2]))) return true;
  }
  return false;
}

// ── Compare ─────────────────────────────────────────────────────────

const rust = rustAnswers(texts);
const disagreements = [];
let compared = 0;
let accepted = 0;
texts.forEach((text, i) => {
  const typescript = typescriptAnswer(text);
  if (typescript === "too deep" || rust[i] === "too deep" || beyondGrammar(text)) return;
  const grammar = fits(rules, text);
  compared++;
  if (grammar === true) accepted++;
  if (grammar !== typescript || grammar !== rust[i]) disagreements.push({ text, grammar, typescript, rust: rust[i] });
});

/** The text as a string literal, with every character outside ASCII written as an escape. */
const shown = (text) =>
  JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => "\\u{" + c.codePointAt(0).toString(16) + "}");

disagreements.sort((a, b) => a.text.length - b.text.length);
for (const d of disagreements.slice(0, SHOWN)) {
  console.log(`\n${shown(d.text)}`);
  console.log(`  grammar: ${d.grammar}   typescript: ${d.typescript}   rust: ${d.rust}`);
}
if (disagreements.length > SHOWN) console.log(`\n... and ${disagreements.length - SHOWN} more`);
console.log(
  `\nseed ${seed}: ${compared} texts, ${accepted} of them MOTLY, ${disagreements.length} on which grammar and parsers disagree`
);
process.exit(disagreements.length ? 1 : 0);
