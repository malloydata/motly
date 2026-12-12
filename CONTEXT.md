# CONTEXT.md — LLM Onboarding for MOTLY

## What This Repo Is

This repo holds both implementations of MOTLY, a configuration language from [Malloy](https://github.com/malloydata/malloy): Rust in `src/` and pure TypeScript in `bindings/typescript/`.

The repo produces three things:
1. **A Rust library and CLI** — parses and interprets MOTLY, outputs JSON
2. **`motly-ts-interface` package** (`bindings/typescript/interface/`) — shared TypeScript types (private, not published)
3. **`@malloydata/motly-ts-parser` npm package** (`bindings/typescript/parser/`) — pure TypeScript reimplementation of the parser, zero native deps

The TS parser exposes the `MOTLYSession` / `MOTLYResult` / `MOTLYSchema` classes described in `docs/motly-typescript.md`. The Rust library exposes `parse_motly()` (one parse into a tree), `interpret()` (any number of parsed statement lists against one tree), and the tree and error types. That API is a prototype; `VISION.md` lists what it still needs. Both pass the shared fixtures, except schema.json, which Rust skips until its validator exists. The TypeScript session API is staged so that a WASM build of the Rust engine could sit behind it (see `VISION.md`).

## Repository Structure

```
src/
  ast.rs           — AST types: ScalarValue, Statement, TagValue, ArrayElement, Reference, RefPathSegment, Span
  parser.rs        — Recursive descent parser, produces Vec<Statement> with source spans; refuses nesting deeper than MAX_DEPTH
  interpreter.rs   — interpret(): runs statements in order against one tree; defines SessionOptions (incl. the copy limit) + ExecContext
  tree.rs          — Interpreted-tree types: MOTLYNode, Scalar, EqValue, MOTLYLocation, MAX_DEPTH
  validate.rs      — Schema validation
  error.rs         — MOTLYError (code: ErrorCode, message, parse_id, begin/end Positions: line, column, offset)
  json.rs          — JSON serialization (compact, pretty, wire format with $date)
  from_json.rs     — JSON deserialization, wire format parsing
  lib.rs           — Public API: parse_motly() and the MOTLYResult it returns (value + errors), interpret(), ExecContext, SessionOptions, DEFAULT_COPY_LIMIT, validate_schema()
  main.rs          — CLI: reads stdin, outputs JSON to stdout; if there are any errors, prints only them, each with a window of its source line, to stderr and exits 1
  tests.rs         — Shared fixture runners + implementation-specific tests

bindings/typescript/
  CONTEXT.md           — How the TypeScript packages share the interface types
  interface/           — "motly-ts-interface" package (shared types, private)
    src/
      types.ts         — TypeScript types (MOTLYNode, MOTLYLocation, MOTLYError, MOTLYSessionOptions, etc.) and emptyProperties, getProperty, isEnvRef, isMotlyError

  parser/              — "@malloydata/motly-ts-parser" npm package (pure TypeScript)
    src/
      index.ts         — the package's exports: MOTLYSession, MOTLYResult, MOTLYSchema, Mot, MotValue, isEnvRef, isMotlyError, getProperty + types
      session.ts       — MOTLYSession, MOTLYResult, MOTLYSchema: wrap the parser, interpreter, validator and Mot builder
      ast.ts           — TypeScript port of src/ast.rs, plus MAX_DEPTH
      parser.ts        — TypeScript port of src/parser.rs
      interpreter.ts   — Interpreter class: runs statements in order against one tree (same design as Rust)
      validate.ts      — schema validator
      mot.ts           — Mot abstract class + MotValue, buildMot
      clone.ts         — cloneNode (exact copy, for getValue) and copyLiveNode/copyLiveValue (the copies references make)
    grammar/           — source.motly TextMate grammar (shipped asset; see grammar/README.md)
    test/test.ts       — fixture-driven tests + hand-written tests
    test/mot.test.ts   — Tests for Mot API
    test/grammar-*.test.ts — TextMate grammar scope + parser-conformance tests

docs/
  language.md                — Complete MOTLY language reference (prose; EBNF lives in motly-grammar.md)
  motly-grammar.md           — Formal EBNF grammar: the definition of which texts are MOTLY
  interpreter.md             — Interpreter architecture (both Rust and TS)
  schema_spec.md             — ALL-CAPS schema language specification
  motly_schema.motly         — Self-validating meta-schema
  motly-typescript.md        — TypeScript API
  mot-api-python.md          — Python Mot API design notes (not built)
  mot-api-rust.md            — Rust Mot API design notes (not built)

test-data/
  fixtures/        — Shared JSON test fixtures
    parse.json         — parse input → expected value
    parse-errors.json  — parse input → expected errors
    schema.json        — schema + input → expected validation errors
    refs.json          — references, copies, deletion, copy limit, depth: input → expected value + errors with positions
    session.json       — multi-step session operations (several parses, schema, errors across parses)
  k8s-deployment-schema.motly  — Example: Kubernetes deployment schema
  k8s-deployment-sample.motly  — Example: Kubernetes deployment config
  motly-schema.motly           — A meta-schema in an older schema syntax (`Types:`, `Optional`), read only by an ignored Rust test

scripts/
  release.sh       — Release script (see Release Process)

fuzz/              — Differential checks (see fuzz/README.md): random documents through TS, Rust and a reference interpreter; random texts through both parsers and the EBNF
```

## The MOTLY Language

Three things define MOTLY, each for its own part:

- **The EBNF** in `docs/motly-grammar.md` defines the syntax. A parser that accepts anything else is wrong.
- **The language reference**, `docs/language.md`, says what a document means.
- **The shared fixtures** in `test-data/fixtures/` are what both implementations must pass.

A change to the syntax changes the grammar, both parsers and the TextMate grammar together, and `node fuzz/grammar-check.js` must still find no disagreement.

Every node has two independent slots: a **value** (scalar, array or env reference), which may be absent, and **properties** (a map of child nodes). The three core operators each control a different combination:

- **`=`** — sets the value, never touches properties
- **`:`** — replaces properties, never touches the value
- **`:=`** — sets value AND replaces properties simultaneously

Merge (preserving existing properties) uses space-before-brace: `name { }`. See `docs/language.md` for the full assignment matrix, string types (bare, quoted, triple-quoted, heredoc `<<<...>>>`), `@none`, references, env refs, and all other details.

A document is a program: statements run one at a time, top to bottom, each seeing the tree as the statements above it left it. A reference (`$path`, `$^.path`) names a node that exists at the moment its statement runs, and every use of one copies: `x = $y` copies `y`'s value, `x := $y` makes `x` a copy of `y`, and `$y` on its own as a statement (an include) merges each of `y`'s properties into the block's node. The interpreted tree contains no references.

## Parser Pipeline

Both implementations (Rust and pure TS) follow the same pipeline:

```
source text → Parser → Vec<Statement> → Interpreter → MOTLYNode tree
                                                            ↓
                                              Schema validator (optional, separate)
```

1. **Parser** (`parser.rs` / `parser.ts`): recursive descent, produces a list of `Statement` AST nodes. Refuses `{ ... }` / `[ ... ]` nesting deeper than 100 (`nesting-too-deep`).
2. **Interpreter** (`interpreter.rs` / `interpreter.ts`): runs the statements of every parse of a session, in order, against one tree, handling merge/replace/delete semantics and copying through references.
3. **Schema validator** (`validate.rs` / `validate.ts`): checks an interpreted tree against a schema.

### Interpreter

One loop over statements. Each statement first works out its right-hand side against the tree as it stands (resolving references, measuring copies against the session's copy limit, checking depth), and only then writes; a statement refused with an error leaves the tree exactly as it was. Full architecture: `docs/interpreter.md`.

The interpretation errors, and which one is reported when a statement has several problems, are listed under Errors in `docs/interpreter.md`. Each carries the `parseId` of the parse its text is in and the `begin`/`end` of the statement, array element or include that caused it. Syntax errors use `tag-parse-syntax-error` and also carry `parseId`.

### Key types

**AST** (intermediate; a public module in Rust, not exported from the TypeScript package):
- `Statement` — enum: `SetEq`, `AssignBoth`, `ReplaceProperties`, `UpdateProperties`, `Define` (`name`, and `-name` with `deleted` set), `ClearAll` (`-...`), `Include` (`$ref` as a statement). Each variant carries a `Span` (begin/end source positions)
- `ScalarValue` — enum: `String`, `Number`, `Boolean`, `Date`, `None`, `Env`
- `TagValue` — a scalar, a reference or an array (in TypeScript a reference is one of the scalar kinds)
- `ArrayElement` — value + optional properties + `Span`

**Interpreted tree** (public API):
- `MOTLYNode` — a node with optional `eq` (scalar/array/env-ref), optional `properties` (map of child nodes), a `deleted` flag (optional in TS), optional `location` (source location from first appearance)
- `-name` leaves a deleted marker (`deleted: true`) in the tree until a later statement writes there; references, copies and the Mot API treat it as absent
- Environment refs (`@env.NAME`) live in `eq` as `EqValue::EnvRef` (Rust) or `{ env }` (TS) — they are values, so a node can have an env ref AND properties

The interpreter mutates the `MOTLYNode` tree in place (does not return a new value).

### Source locations

Every `MOTLYNode` carries an optional `location: MOTLYLocation`: the `parseId` of the `parse()` call whose text made it (0-based, counted per session) and the `begin`/`end` positions of the statement or array element that did. The `parseId` is what lets a caller such as Malloy map a position back to its own source file. Which statement a node's location names, through copies, replacement and deletion, is under Locations and Copies in `docs/interpreter.md`. Schema validation errors carry the offending node's `location` when it has one.

All positions, in locations and errors alike, are 0-based. TypeScript counts `column` and `offset` in UTF-16 code units (`offset` indexes the source string). Rust counts `column` in characters and `offset` in bytes.

### Property key ordering

Rust uses `BTreeMap` for properties (sorted keys). The pure TS implementation does **not** sort — properties are in insertion order.

## Schema Validation

Full spec: `docs/schema_spec.md`. Self-validating meta-schema: `docs/motly_schema.motly`.

The schema language uses ALL-CAPS directives to avoid namespace collisions with user-defined names:

- `REQUIRED { name = type }` — properties that must exist
- `OPTIONAL { name = type }` — properties that may exist
- `TYPES { TypeName { ... } }` — custom reusable types (root level only)
- `ADDITIONAL` / `ADDITIONAL = accept` / `ADDITIONAL = reject` / `ADDITIONAL = TypeName` — controls unknown properties
- `VALUE = primitive { refinements }` — constrains the value slot (string, number, integer, boolean, date)
- `ONEOF = [TypeA, TypeB]` — union types

Pre-loaded types: `string`, `number`, `integer`, `boolean`, `date`, `tag`, `flag`, `any`. User types cannot shadow these.

VALUE refinements: `ENUM` (all types), `MATCHES` (string), `MIN`/`MAX` (number, integer), `MIN_LENGTH`/`MAX_LENGTH` (string).

Property metadata: `EXCLUSIVE` (mutual exclusion groups), `REQUIRES` (sibling dependencies), `DEFAULT`, `DEPRECATED`, `DESCRIPTION`.

Array types must be quoted: `items = "string[]"`, `ports = "number[]"`. The brackets `[]` are not valid bare-string characters, so unquoted `string[]` causes a parse error.

**Implementation status**: TypeScript validator is complete. Rust schema validator is a stub that reports no errors. See `docs/schema_spec.md` for the full spec.

Error codes: `missing-required`, `wrong-type`, `unknown-property`, `invalid-schema`, `invalid-enum-value`, `pattern-mismatch`, `out-of-range`, `length-violation`, `exclusive-violation`, `requires-violation`, `tree-too-deep` (the tree is nested deeper than validation follows; only a tree built by hand can be)

## TypeScript API

The API is described in `docs/motly-typescript.md`. `MOTLYSession` only accepts input, and `MOTLYResult` only reads: anything that reads the tree goes on `MOTLYResult`. The comment on `MOTLYSession` in `session.ts` says why. `MOTLYSchema` is independent of sessions; a schema is parsed with references turned off, because schemas reuse definitions through `TYPES`.

## Build & Test

### Rust
```sh
cargo test              # fixture runners + implementation-specific tests
cargo build --release   # library + CLI binary
echo 'name = hello' | cargo run   # CLI usage
```

### Interface package (`bindings/typescript/interface/`)
```sh
cd bindings/typescript/interface
npm install
npm run build         # tsc
```
The parser does not need this build: it compiles `interface/src` into its own output (see `bindings/typescript/CONTEXT.md`). The release script builds the interface on its own, as a check that it compiles alone.

### Parser package (`bindings/typescript/parser/`)
```sh
cd bindings/typescript/parser
npm install
npm run build         # tsc
npm test              # fixture-driven + hand-written tests via node --test
npm run pack          # produces @malloydata/motly-ts-parser tarball
```
Zero native dependencies. Uses Node.js built-in test runner (`node:test`).

Tests live in `test/*.ts` and are compiled by a separate `test/tsconfig.json` (CommonJS, `rootDir: "."`, `outDir: "../build-test"`). The test script builds both the library and tests, then runs `node --test build-test/*.js`. Test files import from the *built* library at `../build/parser/src/index` (relative to the test source).

## Shared Test Fixtures

A change to the language changes the fixtures first, then each implementation. Both implementations run the shared fixtures in `test-data/fixtures/`, except that Rust skips schema.json until its validator exists:
- **Rust** — `src/tests.rs` embeds fixtures with `include_str!`, parses with `serde_json`, converts expected values with `from_json::from_wire()`
- **Pure TS** — `test/test.ts` loads fixtures from disk, hydrates `{$date}` to `Date` objects

Fixture files are JSON arrays. Dates use `{"$date": "..."}` convention.

Format summary:
- **parse.json**: `{name, input: string|string[], expected?, expectErrors?}`
- **parse-errors.json**: `{name, input, expectErrors: true}`
- **schema.json**: `{name, schema, input, expectedErrors: [{code, path?}]}`
- **refs.json**: `{name, input: string|string[], options?: {disableReferences?, copyLimit?}, expected?, expectedErrors: [{code, parseId, line, column, endLine?, endColumn?}]}`
- **session.json**: `{name, steps: [{action, input?, expected?, expectedErrors?: [{code}], expectErrors?}]}` — actions are `parse`, `parseSchema`, `finish`, `getValue`, `validateSchema`

When `input` is a `string[]`, each element is a separate `parse()` call (tests accumulation).

A refs fixture runs one session with `options`, parses each input, and calls `finish()`. The errors from every `parse()` followed by those from `finish()` must equal `expectedErrors` exactly and in order, each compared by `code`, `parseId`, and the 0-based `line` and `column` of its `begin`, and by the `line` and `column` of its `end` where the fixture gives `endLine`/`endColumn`. When `expected` is present, the interpreted tree must equal it.

A parse fixture without `expectErrors` must produce no errors, syntax or interpretation; both runners check both.

### Test comparison strategy

- **Value comparison**: Custom `deepEqual` that handles `Date` objects and compares object keys order-independently (sorts keys before comparing). The `location` field is excluded from fixture comparisons (TS `deepEqual` filters it out; Rust `strip_locations()` removes it before comparing).
- **Error list comparison**: Schema fixture runners sort both actual and expected errors by `(code, path)` before comparing; session `finish` steps compare sorted codes. Refs fixtures compare in order, with positions, because the order statements run in is part of the language.
- **Location tests**: Dedicated `describe("Location tracking")` suite (TS) and `test_loc_*` tests (Rust) verify location semantics separately from fixtures: first-appearance rule, `:=` override, deletion, intermediate path nodes, multi-parse IDs, copy locations, etc.

## Release Process

1. Make sure all work is committed and pushed on `main`
2. Run `./scripts/release.sh [patch|minor|major]` (default: `patch`)
   - Preflight: clean tree, on `main`, in sync with remote, no tag collision, and
     `package.json` and `Cargo.toml` already agree on the current version
   - Bumps `package.json` and `Cargo.toml`, then regenerates `package-lock.json` and
     `Cargo.lock` from them, and verifies all four read the new version
   - Runs all tests (Rust + TS), then the two differential checks in `fuzz/` with fixed
     seeds — auto-reverts the four version files on any failure
   - Commits `vX.Y.Z`, tags, pushes — auto-reverts commit+tag if push fails
3. Go to GitHub Actions, trigger the **"Publish to npm"** workflow (`workflow_dispatch`)
   - Runs the TypeScript tests, then publishes `@malloydata/motly-ts-parser` to npm; a failing test stops it before the publish
   - npm secrets live on GitHub, not locally

The npm package and the Rust crate share one version because one tag covers both. The
Rust crate is not published to crates.io. `bindings/typescript/interface` is
private and stays at 0.0.1. Tags are the version history; there are no GitHub Releases.

## Common Pitfalls

1. **`@` and `$` start special values**: `@true`, `@false`, `@none`, `@2024-...`, `$path` — values containing `@` or `$` must be quoted (`abc$def` is a syntax error). A date literal must name a real date and time: `@2024-02-29` is a date, `@2023-02-29` is a syntax error
2. **Bare strings**: A token that starts with digits and runs into a letter, like `10px` or `7e`, is a bare string, not a number.
3. **Property bags have no prototype** (TS): build them with `emptyProperties()` and read them with `getProperty()`. See "Property bags" in `bindings/typescript/CONTEXT.md`.
