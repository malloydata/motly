# Differential checks

Two checks, each of which puts the same input to several things that should
agree, prints the first few inputs on which they do not, and counts them all.

## Building

Both checks need both implementations and the Rust harness built:

```sh
(cd bindings/typescript/parser && npm install && npm run build)
cargo build --example fuzz-harness
```

## Interpreters: `run.js`

Runs random MOTLY documents through three interpreters:

- the TypeScript implementation (`bindings/typescript/parser`),
- the Rust implementation (`src/`),
- a reference interpreter (`reference-interpreter.js`), which states the rules for
  references, deletion and the limits as plainly as possible and shares only the
  parser's statements with the TypeScript implementation.

```sh
node fuzz/run.js            # seed 1, 10,000 documents
node fuzz/run.js 7 50000    # another seed, more documents
```

A disagreement is a bug in one of the three. Each one printed is first shrunk by
dropping inputs and lines while it still disagrees, and is shown with each
interpreter's tree and errors. The run exits 1 if any document disagrees.

`generate.js` writes documents over a handful of names, so references usually
land on something: every reference form, copies of ancestors and of the node
being written, deletion, arrays with blocks, several `parse()` calls in one
session, references turned off, small copy limits, and documents that sit right
at the depth limit.

What is compared is the finished tree and the list of errors (code, line and
column), in order.

It does not cover dates, characters outside the Basic Multilingual Plane, node
locations, or the `end` of an error: the two implementations hold or count those
differently, or the shared fixtures in `test-data/fixtures` already pin them.

## Grammar: `grammar-check.js`

Checks that the grammar in `docs/motly-grammar.md` and the two parsers accept
exactly the same texts. `grammar.js` reads the grammar out of the document, so
what is checked is the document itself.

```sh
node fuzz/grammar-check.js            # seed 1, 20,000 texts
node fuzz/grammar-check.js 7 40000    # another seed, more texts
```

Each text is put to the grammar, the TypeScript parser and the Rust parser. A
text on which the three do not agree is printed with each answer, and the run
exits 1. A disagreement means the grammar or a parser is wrong.

The texts are: every input in the parse, parse-errors, refs and session
fixtures; texts written by walking the grammar at random; documents from
`generate.js`; and all of those with a few characters removed, repeated, swapped
or replaced, so that about half of the texts are not MOTLY.

It does not cover the two rules the grammar document states in prose, the
nesting limit and the days of each month: a text that turns on either is left
out. It compares only whether a text is accepted, not the tree it gives.

## Files

- `generate.js`: the document generator.
- `reference-interpreter.js`: the rules for running statements, as code.
- `run.js`: runs the three interpreters, compares, shrinks.
- `grammar.js`: reads the grammar document; says whether a text fits it; writes
  random texts from it.
- `grammar-check.js`: compares the grammar with the two parsers.
- `rust-harness.rs`: the Cargo example that runs cases through the Rust crate.
