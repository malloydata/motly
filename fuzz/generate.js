// Random MOTLY documents that lean on references, deletion and the limits.
//
// Names come from a tiny alphabet so that references often land on something that
// exists. Text stays inside the Basic Multilingual Plane, where the two
// implementations count columns the same way, and there are no dates, which the
// two trees hold in different forms.

/** A stream of numbers in [0, 1) that is the same for the same seed. */
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` cases: `{id, inputs, options}`, where each input is one `parse()` call. */
function generate(seed, count) {
  const r = random(seed);
  const pick = (choices) => choices[Math.floor(r() * choices.length)];
  const chance = (p) => r() < p;
  const below = (n) => Math.floor(r() * n);
  const NAMES = ["a", "b", "c", "d", "a", "b", "c", "é"];
  const name = () => pick(NAMES);

  // Set per case: a long dotted path every statement sits under, so that some
  // cases work right at the depth limit.
  let prefix = "";

  const literal = () =>
    pick([
      () => String(below(10)),
      () => "v" + below(5),
      () => '"s' + below(3) + '"',
      () => '"éñ' + below(3) + '"',
      () => "@true",
      () => "@false",
      () => "@none",
      () => "@env.E" + below(2),
      () => "-" + (1 + below(5)),
    ])();

  const referencePath = () => {
    const k = r();
    const length = k < 0.6 ? 1 : k < 0.9 ? 2 : 3;
    const segments = [];
    for (let i = 0; i < length; i++) {
      segments.push(name() + (chance(0.15) ? "[" + below(3) + "]" : ""));
    }
    return segments.join(".");
  };

  const reference = () => {
    const k = r();
    if (k < 0.6) return "$" + prefix + referencePath();
    const ups = "^".repeat(1 + below(3));
    return k < 0.75 ? "$" + ups : "$" + ups + "." + referencePath();
  };

  const path = () => {
    const length = chance(0.75) ? 1 : 1 + below(3);
    const segments = [];
    for (let i = 0; i < length; i++) segments.push(name());
    return segments.join(".");
  };

  const block = (depth) => {
    const statements = [];
    for (let i = below(4); i > 0; i--) statements.push(statement(depth + 1));
    return "{ " + statements.join(pick(["  ", "\n", ", "])) + " }";
  };

  const element = (depth) => {
    const k = r();
    if (k < 0.3) return literal();
    if (k < 0.5) return reference();
    if (k < 0.6) return reference() + " " + block(depth);
    if (k < 0.75) return block(depth);
    if (k < 0.9) return literal() + " " + block(depth);
    return array(depth + 1);
  };

  const array = (depth) => {
    if (depth > 3) return "[]";
    const elements = [];
    for (let i = below(4); i > 0; i--) elements.push(element(depth));
    return "[" + elements.join(", ") + "]";
  };

  const value = (depth) => {
    const k = r();
    return k < 0.35 ? reference() : k < 0.75 ? literal() : array(depth);
  };

  function statement(depth) {
    const body = (d) => (d >= 3 ? "{ }" : block(d));
    const k = r();
    if (k < 0.18) return path() + " = " + value(depth);
    if (k < 0.28) return path() + " = " + value(depth) + " " + body(depth);
    if (k < 0.40) return path() + " := " + value(depth);
    if (k < 0.52) return path() + " := " + value(depth) + " " + body(depth);
    if (k < 0.66) return path() + " " + body(depth);
    if (k < 0.74) return path() + ": " + body(depth);
    if (k < 0.80) return path();
    if (k < 0.88) return "-" + path();
    if (k < 0.91) return "-...";
    return reference();
  }

  const document = () => {
    const statements = [];
    for (let i = 1 + below(12); i > 0; i--) statements.push(statement(0));
    const text = statements.join("\n");
    return prefix ? prefix.slice(0, -1) + " {\n" + text + "\n}" : text;
  };

  const cases = [];
  for (let id = 0; id < count; id++) {
    prefix = chance(0.1) ? "a.".repeat(93 + below(8)) : "";
    const inputs = [];
    for (let i = chance(0.7) ? 1 : 1 + below(3); i > 0; i--) inputs.push(document());
    const options = {};
    if (chance(0.08)) options.disableReferences = true;
    if (chance(0.25)) options.copyLimit = below(40);
    cases.push({ id, inputs, options });
  }
  return cases;
}

module.exports = { generate, random };
