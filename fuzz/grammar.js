// Reads the grammar out of docs/motly-grammar.md and answers two questions
// from it alone: does a text fit the grammar, and what is a random text that
// does. Nothing here knows MOTLY; it knows only the notation the document
// describes.

const fs = require("fs");
const path = require("path");

const GRAMMAR_DOC = path.join(__dirname, "..", "docs", "motly-grammar.md");

// ── Reading the notation ────────────────────────────────────────────

function tokenize(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    let m;
    if ((m = /^\s+/.exec(rest))) {
      i += m[0].length;
    } else if (rest.startsWith("(*")) {
      const close = source.indexOf("*)", i);
      if (close < 0) throw new Error("unclosed (* comment in the grammar");
      i = close + 2;
    } else if ((m = /^"([^"]*)"/.exec(rest)) || (m = /^'([^']*)'/.exec(rest))) {
      tokens.push({ kind: "text", text: m[1] });
      i += m[0].length;
    } else if ((m = /^U\+([0-9A-Fa-f]{4,6})/.exec(rest))) {
      tokens.push({ kind: "text", text: String.fromCodePoint(parseInt(m[1], 16)) });
      i += m[0].length;
    } else if ((m = /^[A-Za-z_][A-Za-z_0-9]*/.exec(rest))) {
      tokens.push({ kind: "name", text: m[0] });
      i += m[0].length;
    } else if ((m = /^(::=|\.\.|[|\[\]{}()!])/.exec(rest))) {
      tokens.push({ kind: m[0] });
      i += m[0].length;
    } else {
      throw new Error(`the grammar has something this reader does not know: ${rest.slice(0, 20)}`);
    }
  }
  return tokens;
}

/** The rules of the grammar, by name. Each is a tree of nodes. */
function readGrammar(doc = GRAMMAR_DOC) {
  const text = fs.readFileSync(doc, "utf8");
  const block = /```ebnf\n([\s\S]*?)```/.exec(text);
  if (!block) throw new Error("no ```ebnf block in the grammar document");
  const tokens = tokenize(block[1]);
  const rules = new Map();
  let at = 0;
  let nextId = 0;
  const node = (n) => Object.assign(n, { id: nextId++ });
  const peek = () => tokens[at];
  const isRuleStart = () => peek() && peek().kind === "name" && tokens[at + 1] && tokens[at + 1].kind === "::=";

  // `spaced` is true inside a rule that is not a token: a GAP may come between its parts.
  function alternatives(spaced) {
    const options = [sequence(spaced)];
    while (peek() && peek().kind === "|") {
      at++;
      options.push(sequence(spaced));
    }
    return options.length === 1 ? options[0] : node({ kind: "choice", options });
  }
  function sequence(spaced) {
    const parts = [];
    while (peek() && !["|", "]", "}", ")"].includes(peek().kind) && !isRuleStart()) parts.push(part(spaced));
    return parts.length === 1 ? parts[0] : node({ kind: "sequence", parts, spaced });
  }
  function part(spaced) {
    const t = tokens[at++];
    if (t.kind === "!") return node({ kind: "not", inner: part(spaced) });
    if (t.kind === "[" || t.kind === "{" || t.kind === "(") {
      const inner = alternatives(spaced);
      const close = { "[": "]", "{": "}", "(": ")" }[t.kind];
      if (!peek() || peek().kind !== close) throw new Error(`the grammar is missing a ${close}`);
      at++;
      if (t.kind === "(") return inner;
      return node({ kind: t.kind === "[" ? "optional" : "repeat", inner, spaced });
    }
    if (t.kind === "text") {
      if (peek() && peek().kind === "..") {
        at++;
        const to = tokens[at++];
        return node({ kind: "range", from: t.text.codePointAt(0), to: to.text.codePointAt(0) });
      }
      return node({ kind: "text", chars: Array.from(t.text) });
    }
    if (t.kind === "name") {
      if (t.text === "ANY") return node({ kind: "any" });
      if (t.text === "END") return node({ kind: "end" });
      return node({ kind: "rule", name: t.text });
    }
    throw new Error(`the grammar has a stray ${t.kind}`);
  }

  while (at < tokens.length) {
    if (!isRuleStart()) throw new Error(`expected a rule at ${JSON.stringify(peek())}`);
    const name = tokens[at].text;
    at += 2;
    if (rules.has(name)) throw new Error(`the grammar defines ${name} twice`);
    rules.set(name, alternatives(name !== name.toUpperCase()));
  }
  (function check(n) {
    if (!n || typeof n !== "object") return;
    if (n.kind === "rule" && !rules.has(n.name)) throw new Error(`the grammar uses ${n.name} and never defines it`);
    for (const key of ["inner", "parts", "options"]) {
      const child = n[key];
      if (Array.isArray(child)) child.forEach(check);
      else check(child);
    }
  })({ parts: [...rules.values()] });
  return rules;
}

// ── Does a text fit? ────────────────────────────────────────────────

/** True when `text`, from its first character to its last, fits the rule `start`. */
function fits(rules, text, start = "document") {
  const chars = Array.from(text);
  const memo = new Map();
  const gap = rules.get("GAP");

  // Every position at which `n`, started at `pos`, can end.
  function ends(n, pos) {
    const key = n.id * (chars.length + 1) + pos;
    const known = memo.get(key);
    if (known) return known;
    const found = compute(n, pos);
    memo.set(key, found);
    return found;
  }
  const afterGap = (pos) => ends(gap, pos)[0];
  function compute(n, pos) {
    switch (n.kind) {
      case "text":
        for (let i = 0; i < n.chars.length; i++) if (chars[pos + i] !== n.chars[i]) return [];
        return [pos + n.chars.length];
      case "range": {
        const c = pos < chars.length ? chars[pos].codePointAt(0) : -1;
        return c >= n.from && c <= n.to ? [pos + 1] : [];
      }
      case "any":
        return pos < chars.length ? [pos + 1] : [];
      case "end":
        return pos === chars.length ? [pos] : [];
      case "rule":
        return ends(rules.get(n.name), pos);
      case "not":
        return ends(n.inner, pos).length === 0 ? [pos] : [];
      case "choice":
        return [...new Set(n.options.flatMap((o) => ends(o, pos)))];
      case "optional": {
        const inner = ends(n.inner, pos);
        // In a token an optional part that fits is taken, as far as it goes.
        if (!n.spaced) return inner.length ? [Math.max(...inner)] : [pos];
        return [...new Set([pos, ...inner])];
      }
      case "sequence": {
        let reached = [pos];
        n.parts.forEach((p, i) => {
          const from = n.spaced && i > 0 ? reached.map(afterGap) : reached;
          reached = [...new Set(from.flatMap((at) => ends(p, at)))];
        });
        return reached;
      }
      case "repeat": {
        const reached = new Set([pos]);
        let frontier = [pos];
        while (frontier.length) {
          const next = [];
          for (const at of frontier) {
            const from = n.spaced && at !== pos ? afterGap(at) : at;
            for (const end of ends(n.inner, from)) {
              if (!reached.has(end)) {
                reached.add(end);
                next.push(end);
              }
            }
          }
          frontier = next;
        }
        // In a token a repetition goes on for as long as it can.
        return n.spaced ? [...reached] : [Math.max(...reached)];
      }
    }
    throw new Error(`unknown node ${n.kind}`);
  }

  const spaced = start !== start.toUpperCase();
  const from = spaced ? afterGap(0) : 0;
  return ends(rules.get(start), from).some((end) => (spaced ? afterGap(end) : end) === chars.length);
}

// ── A random text that fits ─────────────────────────────────────────

// Characters `ANY` is drawn from: enough of each kind to reach every rule.
const ANY_CHARS = Array.from("abxyzTZeE019_ \t\n\r\f\u00a0,.:=-+{}[]$^@#\"'`\\<>u/dDcCé𝄞\u00bf\u00c0\u00d6\u00d7\u00d8\u00f6\u00f7\u00f8\u024f\u0250\u1dff\u1e00\u1eff\u1f00");

/**
 * A text written by walking the rule `start` and choosing at random, until
 * `budget` rules have been entered and the shortest choices are taken instead.
 * A `!` is not obeyed while writing, so the text may not fit: ask `fits`.
 */
function write(rules, random, start = "document", budget = 20) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  let left = budget;
  const out = [];
  const gapText = () => pick(["", "", " ", " ", "\n", "  ", "\t", " # note\n", "\r\n", "# note\r", "#\r\n"]);
  function walk(n) {
    switch (n.kind) {
      case "text":
        out.push(n.chars.join(""));
        return;
      case "range":
        out.push(String.fromCodePoint(n.from + Math.floor(random() * (n.to - n.from + 1))));
        return;
      case "any":
        out.push(pick(ANY_CHARS));
        return;
      case "end":
      case "not":
        return;
      case "rule":
        if (n.name === "GAP") {
          out.push(gapText());
          return;
        }
        // Only the rules that are not tokens can come back to themselves, so
        // only they use up the budget; a token is always written freely.
        if (n.name !== n.name.toUpperCase()) left--;
        walk(rules.get(n.name));
        return;
      case "choice":
        // Out of budget: the first option of every rule ends without coming back to that rule.
        walk(left > 0 ? pick(n.options) : n.options[0]);
        return;
      case "optional":
        if (left > 0 && random() < 0.5) walk(n.inner);
        return;
      case "sequence":
        n.parts.forEach((p, i) => {
          if (n.spaced && i > 0) out.push(gapText());
          walk(p);
        });
        return;
      case "repeat": {
        const times = left > 0 ? Math.floor(random() * 4) : 0;
        for (let i = 0; i < times; i++) {
          if (n.spaced && i > 0) out.push(gapText());
          walk(n.inner);
        }
        return;
      }
    }
  }
  walk(rules.get(start));
  return out.join("");
}

module.exports = { readGrammar, fits, write };
