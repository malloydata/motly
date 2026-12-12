# VISION.md — Future Plans for MOTLY

This document captures the long-term direction for MOTLY beyond the current parser.

## The Big Idea: Schema-Driven DOM Bindings

The end goal is an ORM-like experience: you define a MOTLY schema, and get back a typed, language-native DOM with getters, setters, and validation — all backed by serializable MOTLY data.

Instead of `getValue()` returning a plain object that consumers wrap in their own DOM layer (which is what Malloy does today), MOTLYNode *becomes* the API. Consumers get typed accessors, env-var resolution, and mutation methods directly on the node tree.

## Mot: The Read API

The read half of that DOM exists in TypeScript: `Mot`, a resolved, read-only view of the interpreted tree, described in [`docs/motly-typescript.md`](docs/motly-typescript.md).

Design notes for the same API in other languages, neither built:
- **Rust**: [`docs/mot-api-rust.md`](docs/mot-api-rust.md) — `Option<&Mot>` instead of Null Object pattern; `get()` + `get_path()` instead of variadic; owned children, since the tree has no shared nodes
- **Python**: [`docs/mot-api-python.md`](docs/mot-api-python.md) — Null Object pattern translates directly; dunder support (`__getitem__`, `__contains__`, `__bool__`) for Pythonic usage

### Future: Mutation and Serialization

The Mot read API is the foundation for a richer DOM:

- `setEq(path, value)`, `setProperty(path)`, `deleteProperty(path)` — permissive mutations (always apply, validate on demand)
- `snapshot()` / `restore(snapshot)` — rollback support
- `serialize()` / `serializeAt(path)` — MOTLY source output

### Open Questions

1. `getValue()` survival — keep for plain object snapshots?
2. Node identity — same object or fresh wrapper on repeated access?
3. Array mutation — `setEq` with array? `appendToArray`? or just innerMOTLY/parse?
4. Snapshot representation — opaque handle vs serialized string

## Schema Metadata

### Goal

Extend MOTLY schemas to carry UI metadata (labels, placeholders, secret flags, file pickers) for driving dynamic UI generation — for example, connection editor panels.

### Current State

The ALL-CAPS schema language (see `docs/schema_spec.md`) accepts the property-level metadata directives `DESCRIPTION`, `DEFAULT` and `DEPRECATED`, and the meta-schema (`docs/motly_schema.motly`) describes their form. Nothing reads their values yet: validating a tree ignores them.

### Key Observations

- **DESCRIPTION**: `DESCRIPTION = "Hostname or IP address"` on a property definition is documentation that tools could surface as tooltips.
- **DEFAULT**: `DEFAULT = 30` on an optional property is a fallback value the planned DOM API could supply.
- **DEPRECATED**: bare `DEPRECATED` or `DEPRECATED = "Use X instead"` marks a property for migration guidance.
- **UI-specific metadata (secret, filePicker, label, placeholder) is not yet in the spec.** The question is whether to add more directives, use a `META` section, or put UI hints in property metadata alongside DESCRIPTION.

### Design Direction

The schema language's inline metadata on property definitions may be sufficient:

```motly
TYPES {
  SecretString { VALUE = string }
  FilePath { VALUE = string }
}
OPTIONAL {
  databasePath = FilePath { DESCRIPTION = "Database file path" DEFAULT = ":memory:" }
  motherDuckToken = SecretString { DESCRIPTION = "MotherDuck Token" DEPRECATED }
}
```

For UI-specific hints (secret flag, file picker), options include:
1. **New directives**: `SECRET`, `FILE_PICKER` etc. — simple but grows the directive set
2. **Generic metadata**: A `META` property on definitions that accepts arbitrary tags — flexible but unvalidated
3. **Application-level types**: Applications define types like `SecretString` and use them as signals — no schema language changes needed

### Open Questions

- Which approach for UI metadata? Dedicated directives vs generic META vs type-name conventions?
- Should the extraction API merge type-level and property-level metadata?
- How does metadata interact with the Mot read API? (e.g., `mot.description("field")`)

### Implementation (once design settles)

- Meta-schema update (`docs/motly_schema.motly`)
- Metadata extraction API on `MOTLYSchema` or `Mot`
- Test fixtures for metadata scenarios

## The Rust API

The Rust engine is complete: its parser and interpreter pass the shared fixtures and agree with the TypeScript implementation under the differential checks. The API a Rust program calls is a prototype. It still needs:

- **A session**, shaped like the TypeScript one, so that one copy limit covers every text parsed into a tree. `parse_motly` starts a fresh limit on each call.
- **Private internals.** `ast`, `parser` and `interpreter` are public modules.
- **The schema validator.** `validate_schema` is a stub that reports no errors.
- **`Mot`.** The design notes are in [`docs/mot-api-rust.md`](docs/mot-api-rust.md).

## WASM Backend

A WASM package (`bindings/typescript/wasm/`) would be an alternative backend behind the same `motly-ts-interface` types: the Rust engine compiled to WASM, giving consumers a drop-in performance upgrade with no API changes.

The TypeScript session API is staged to allow it. Source text crosses to the engine once per `parse()`, which answers only with that text's syntax errors, and the tree and the remaining errors cross back once, at `finish()`. Nothing in between asks the engine a question.

Building it means writing the boundary functions in the Rust crate against the session API as it then stands, plus packaging and CI.

## Multi-Language Strategy

There are two paths for supporting new languages: **FFI bindings** (wrap the
Rust implementation via PyO3, CGo, etc.) or **native implementations** (rewrite
the parser in each language, validated against the shared test fixtures).

### FFI Bindings (Rust as shared engine)

- One implementation to maintain
- But: build complexity (manylinux wheels, cross-compilation), debugging across
  FFI boundaries, platform matrix headaches, native dep install friction

### Native Implementations (shared test suite as spec)

This is already the model for TypeScript — the pure TS parser is an independent
implementation validated by the same fixtures in `test-data/fixtures/`. It has
zero native dependencies and installs everywhere.

Advantages of extending this to Python, Go, etc.:
- **Zero native deps** — `pip install` / `go get` just works, no compilation
- **Debuggable** — users step through code in their own language
- **Contributable** — Python devs fix Python bugs without knowing Rust
- **AI-assisted porting** — given fixtures + a reference implementation,
  generating a new port is a well-defined task with a clear done-state

With a solid test suite, the differential checks in `fuzz/` and AI assistance, the
marginal cost of a new port is lower than the ongoing tax of FFI bindings.

### The tradeoff: language changes become expensive

Every language feature addition or behavioral change must be applied to every
implementation. The shared fixtures catch regressions, but the implementation
work scales with the number of ports. This is manageable with two implementations
(Rust + TS) but gets heavy at four or five.

### Recommendation

- **TypeScript**: native (already done, zero-dep npm is a hard requirement)
- **Python**: native (pip install simplicity matters)
- **Go**: native (Go developers strongly prefer pure Go)
- **WASM**: compile from Rust (for environments that need it)

Use the differential checks in `fuzz/` to keep implementations in sync.
Fixtures are the spec; implementations are commodities.

## Differential Fuzzing in CI

The differential checks in `fuzz/` (see `fuzz/README.md`) run by hand and in the release script. The plan is to run them periodically in CI and turn each disagreement into a fixture.
