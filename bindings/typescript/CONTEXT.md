# TypeScript Bindings — Architecture

## Package Layout

```
bindings/typescript/
  interface/         — shared MOTLY tree types (single source of truth)
  parser/            — pure TS parser, published as @malloydata/motly-ts-parser
  parser/grammar/    — source.motly TextMate grammar (shipped with the package; see grammar/README.md)
```

## How Shared Types Work

The `interface/` directory contains the canonical TypeScript type definitions
for the MOTLY tree format (`MOTLYValue`, `MOTLYNode`, `MOTLYError`, etc.) and
the few functions that go with them (`emptyProperties`, `getProperty`,
`isEnvRef`, `isMotlyError`). The types are the tree and error shapes every
TypeScript implementation must produce.

**`interface/` is never published to npm.** Instead, each implementation
package compiles the interface source directly into its own build output
using plain `tsc`. This is done by:

1. Widening `rootDir` in the implementation's `tsconfig.json` to `".."`,
   which encompasses both `interface/` and the implementation directory.
2. Adding `"../interface/src/**/*"` to the `include` array.
3. Using relative imports: `from "../../interface/src/types"`.

The result is that `tsc` emits the interface code into each package's
`build/` directory:

```
parser/build/
  interface/src/types.js       ← compiled from ../interface/src/types.ts
  interface/src/types.d.ts
  parser/src/index.js          ← require("../../interface/src/types") resolves within build/
  parser/src/session.js
  ...
```

The published tarball is completely self-contained — no external dependency
on a shared types package.

Every implementation package exports structurally identical types this way, so a
consumer can switch packages by changing one import path.

## Adding a New Implementation

To add a new implementation (e.g., `wasm/`, the planned Rust/WASM package
described in `VISION.md`):

1. Create `wasm/tsconfig.json` with `rootDir: ".."` and include
   `"../interface/src/**/*"`.
2. Import types via relative paths: `from "../../interface/src/types"`.
3. Set `package.json` `main`/`types` to point into
   `build/<dirname>/src/index.js`.
4. The build output will include `build/interface/src/types.js` alongside
   the implementation code.

No changes to `interface/` or `parser/` are needed.

## Property bags

Build every property bag with `emptyProperties()` and read one by name with
`getProperty()`, both in `interface/src/types.ts`. Bags keyed by user names that never
leave the package (the validator's `TYPES` table and its `EXCLUSIVE` groups) are `Map`s.

`getValue()` returns these bags to the caller, so `tree.properties` has no prototype:
`Object.keys`, `in`, spread, and `JSON.stringify` behave normally, but
`tree.properties.hasOwnProperty(k)` throws. Rust is unaffected — `BTreeMap` has no
inherited names.

## Testing the package from another project

A `file:` dependency in the other project's `package.json` creates a symlink. Babel
resolves the real path and processes files it should not, which fails with
`@babel/runtime` errors. Install the tarball from `npm run pack` instead.
