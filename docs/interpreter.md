# Interpreter Architecture

The MOTLY interpreter runs parsed statements against a `MOTLYNode` tree.
Rust (`src/interpreter.rs`) and TypeScript
(`bindings/typescript/parser/src/interpreter.ts`) share one design: a loop
over statements, each run to completion before the next starts. The language
rules it implements are in [language.md](language.md).

## From a session to one run of statements

`MOTLYSession.parse()` parses its source and keeps the statements with the
call's `parseId`. A parse with a syntax error returns the error and keeps
nothing. `finish()` runs every kept parse, in the order parsed, through one
interpreter, so the parses behave as one list of statements sharing one tree
and one copy limit:

- **TypeScript**: `finish()` builds an `Interpreter` from the session options
  and calls `interpreter.run(statements, parseId)` once per parse, then wraps
  `interpreter.root` and `interpreter.errors` in a `MOTLYResult`.
- **Rust**: `interpret(parses, root, options)` takes every `(parse_id,
  statements)` pair at once and returns the errors. `parse_motly()` runs a
  single parse the same way, with a copy limit of its own.

`MOTLYSchema.parse()` (TS), and in the Rust tests `parse_schema()`, run a
schema through a fresh interpreter with `disableReferences` set.

## Running one statement

Every statement does its work in two steps:

1. **Work out the right-hand side and check it**, against the tree as it
   stands before the statement: resolve any reference, measure the copy and
   charge it to the copy limit, and check the depth of every node the statement
   would write.
2. **Write.** Create the nodes on the statement's path, put the value or copy
   in place, then run the attached `{ ... }` block, if any, as statements of
   their own.

Anything that refuses the statement happens in step 1, so a refused statement
leaves the tree exactly as it was, deleted markers included, and its block
does not run. When several things are wrong, the first in this order is the
one reported: `ref-not-allowed`, `unresolved-reference`,
`reference-has-no-value` or `reference-has-no-properties`,
`copy-limit-exceeded`, `nesting-too-deep`.

Each kind of statement has a handler: the `exec...` methods dispatched from
`execStatement` (TS), and `set_eq`, `assign_both`, `include`, `ensure_node`
and `define`, dispatched from `run_statement` (Rust). The order of checks is
written once in each: `settleCopy` (TS), and `checked_copy` with `charge`
(Rust).

## Scope: where a statement writes and what `^` climbs

A block's statements write below the block's node. The interpreter holds the
path from the root to that node, so a statement inside a block writes there
directly: the work of finding where it writes never depends on how deep the
block is or how long the names on the way to it are.

- **TypeScript** keeps a chain of `Scope { node, up, depth }` levels, from the
  block's node up to the root, each holding the node object itself. `node` is
  `undefined` for a level whose node does not exist; `levelAt()` extends the
  chain along a statement's dotted path as the tree stands.
- **Rust** keeps `frames: Vec<Frame>`, the path from the root (frame 0) to the
  block's node, whose depth is `frames.len() - 1`. When a statement with a
  block has written, `open_frames` takes each node on its dotted path out of
  its parent, leaving an empty placeholder so the parent keeps its entry
  count and order, and pushes it as a frame (`Link::Property`);
  `close_frames` puts it back when the block is done. A statement writes into
  the top frame (`target_mut`, `replace`). Because an open node is out of its
  parent, everything that reads the tree goes through `At` (`At::Frame(i)` or
  `At::Node(&node)`): `property()` and `entries()` return the open
  frame in place of its placeholder.

For a statement that writes the node at path `P` (the block's path plus the
statement's dotted path), `$^` names `P` minus its last two segments, and each
further `^` climbs one more level; climbing above the root does not resolve.
An include resolves as if it wrote one property of its block's node. An
absolute reference always starts at the root. `resolve()` does this in both
implementations: it starts at the root or at the climbed-to level (in Rust,
a frame when the level is on the stack, otherwise a walk down the statement's
own path from the top frame), then follows the reference's names and indexes
through live nodes only (a live node is one that is not a deleted marker; see
Deleted markers). An index of any size is legal; one past the end of the
array, however large, does not resolve. How references inside an array
literal resolve is under Array literals.

## What each statement does

"Make `x` exist" means: create every missing node on the path, and replace any
deleted marker on the path, `x` included, with a fresh empty node located at
this statement (`writePath`/`ensureChild` in TS, `target_mut`/`ensure_property`
in Rust).

| Statement | Effect |
|---|---|
| `x = v` | Make `x` exist and set its value; properties are kept. `@none`, or a reference to a node with no value and no property entries, clears the value. The block merges into `x`. |
| `x := v` | Replace `x` with a new node holding `v` (for a reference, a copy of the node). The block merges onto the new node. |
| `x: { ... }` | Make `x` exist and drop its properties, keeping its value and location; then run the block. |
| `x { ... }` | Make `x` exist; then run the block. |
| `x` | Make `x` exist. |
| `-x` | Put a deleted marker (`deleted: true`) at `x`, located at this statement, in place of whatever was there. |
| `-...` | Give the block's node an empty property bag; its value stays. |
| `$y` (an include) | Merge a copy of each live property of `y` into the block's node, at every depth: a property that is not there becomes the copy, and one that is takes the copy's value, if it has one, and the copy's properties in the same way. `y`'s value is not copied. |

`x = $y` where `y` has no value but its property bag has any entry, deleted
markers included, is `reference-has-no-value`. An include of a `y` that has a
value and no entry in its property bag is `reference-has-no-properties`; with
neither a value nor an entry it does nothing. A bag whose entries are all
deleted markers counts as having entries, so neither test searches the bag.

### Array literals

Before any element is worked out, the statement checks the literal's height
(`arrayHeight` / `literal_height`: 0 for `[]`, otherwise 1 plus the tallest
array written directly as an element) against the depth limit. If that fails,
no element is evaluated, so nothing inside reports an error or uses any of
the copy limit.

Then elements are worked out left to right (`evalElement` / `eval_element`).
The elements are built before the statement holding the array writes, so they
are not yet in the tree. Each element is a level of its own, one below the
node that holds the array:

- A reference element is one copy. It resolves as a statement in the
  element's position would: the element is the node being written, so in
  `[$^.x]` `$^` is the parent of the node holding the array. If the copy fails
  for any reason, the error is reported at the element, the element is an
  empty node, and its block does not run. The array keeps its length.
- A nested array is worked out the same way; a scalar becomes the value.
- The element's block then runs and writes into the element; each statement
  in it is checked on its own. A statement directly in that block has `$^` at
  the holding node, as it stood before the statement that writes the array. A
  statement one block deeper has `$^` at the element and can reach what the
  element already holds.
- Nodes under construction are seen as they stand: in `x = [[[$^]]]` the
  innermost `$^` is the outermost element, still an empty node, so the
  innermost element is a copy of an empty node.

In TS the element node is a `Scope` level whose `up` is the holder's level.
In Rust, `eval_array_at` first opens the statement's dotted path for reading
with `open_holder`: each live node is taken out as a frame, and where no live
node exists an empty `Link::Absent` frame stands in, which a reference
climbing to it treats as unresolved. Each element is then pushed as a
`Link::Element` frame while it is worked out and popped into the array. The
array joins the tree when the statement that holds it writes its value.

## Deleted markers

`-x` leaves a marker in the tree rather than removing the entry. Every reader
skips markers: `liveChild` (TS) and `property` (Rust) treat a
marker as absent, so a reference to it, or through it, does not resolve. An
array element is never a marker: nothing can delete one. The next
statement that writes through or at a marker replaces it with a fresh node;
only another `-x` writes a marker again. Markers remain in `getValue()`
output, and `buildMot` leaves them out.

## Copies

A copy (`copyLiveNode` / `copy`) is deep and independent of its source.
It leaves out every deleted marker, at any depth.
A copied node has a property bag exactly when its source has one, even if the
copy's bag is empty because every entry was a marker. Every node inside the
copy keeps its location; the root of a copy made by `:=` or as an array element
gets the location of the statement or element that made it. `x = $y` copies
only the value (`copyLiveValue` / `copy_value`): a scalar, an env reference,
or the elements of an array.

An include makes every copy before writing any, because `y` may be the
block's node itself. It then merges each copy into the block's node
(`mergeChild` / `merge_property`): a property that is not there, or is a deleted
marker, becomes the copy and gets the include's location; a property
that is there keeps its location, takes the copy's value if the copy has one,
and has each of the copy's properties merged into it the same way.

## The copy limit

A session's copies may read at most `copyLimit` (`copy_limit`, default
100,000, `DEFAULT_COPY_LIMIT` in Rust), summed over all its parses. A copy
costs the size of what it reads:

- 1 for each node: the copied node, and every property node and array element
  inside it at any depth;
- the UTF-8 bytes of every property name inside it (not the copied node's own
  name, which is not copied);
- the UTF-8 bytes of every string value and every env name, the copied node's
  own included; numbers, booleans and dates add nothing;
- 1 for each deleted marker met in a property bag; its name is not charged and
  nothing beneath it is read.

`x = $y` costs only `y`'s value: the bytes of a string or env name, 0 for a
number, boolean or date, and for an array the cost of each element node. An
include costs, for each entry of `y`'s bag, 1 for a marker and otherwise
the bytes of its name plus the cost of its node. Because every node and every
byte a copy duplicates is paid for, the size of the interpreted tree is bounded
by the size of the input plus the limit.

The cost is measured before the copy is made, and charged before the depth
test, so a copy refused for depth has still spent its cost. A copy that costs
more than is left is `copy-limit-exceeded`, and the limit is then used up:
every later copy that costs anything is refused.

The measure never reads more than it pays for. It walks with a limit of what
is left and stops as soon as its count passes it. Before walking a property
bag or an array it compares the number of entries with what is left, and
before measuring a string it compares a lower bound on its UTF-8 length that
costs nothing to compute; either is refused unread if it cannot fit. In TS
this is the `CopyMeasure` class: the lower bound for a string is its UTF-16
length, and since counting a bag's keys is itself as wide as the bag,
`entryCount` counts each bag once, and from then on `setChild`, the only
thing that adds an entry to a counted bag, keeps the count current. In Rust
it is the `measure`, `measure_value` and `measure_properties` methods, which
return `None` when the limit is passed; a `String`'s byte length and a
`BTreeMap`'s length are known without a walk. The measure also returns the
height of what would be copied, for the depth test.

## The depth limit

`MAX_DEPTH = 100` (`ast.ts`, `tree.rs`). The root is at depth 0; a property or
array element is one deeper than the node holding it.

- **Parser.** Each `{` and `[` counts one level (`enterNesting` in TS,
  `open_bracket` in Rust). The bracket that goes past 100 is the error
  `nesting-too-deep`, positioned at that bracket; like any syntax error, the
  parse contributes no statements. This also bounds the parser's recursion.
- **Interpreter.** `fitsDepth` / `check_depth` refuses any write that would put
  a node deeper than 100: the depth of the node a statement writes is its
  block's depth plus the segments of its dotted path, plus the height of a
  copy or of an array literal placed there. A refused statement has no effect;
  statements nested in its block are separate statements, so outer ones that
  fit still take effect.

## Errors

Each interpretation error is a `MOTLYError` with a `code`, a `message`, the
`parseId` (`parse_id`) of the parse whose text it is in, and `begin`/`end`
taken from the span of the innermost statement, array element or include
that caused it. `begin` is where that text starts; `end` is just past its
last character (past the closing `}` of a block, otherwise past the value,
reference or name), never including trailing whitespace or comments. Errors
are reported in the order the statements run and end up in
`MOTLYResult.errors`; syntax errors, which also carry `parseId`, are returned
by `parse()` instead. Positions count columns and offsets in UTF-16 code units
in TypeScript; in Rust, columns count characters and offsets count bytes.

The table is in order of precedence: when one statement has more than one of
these problems, the one higher in the table is reported (see Running one
statement).

| Code | When |
|---|---|
| `ref-not-allowed` | any use of a reference, in a session with `disableReferences` |
| `unresolved-reference` | a reference names no existing node |
| `reference-has-no-value` | `x = $y` where `y` has property entries but no value |
| `reference-has-no-properties` | an include of `y` where `y` has a value but no property entries |
| `copy-limit-exceeded` | a copy would pass the session's copy limit |
| `nesting-too-deep` | a write deeper than 100 (and, from the parser, syntax nested deeper than 100) |

## Locations

Every node gets a `location` (`parseId`, `begin`, `end`, the same span an
error from that statement would have) when it is created, from the statement
that created it, including intermediate nodes of a dotted
path; later statements that modify the node leave it alone. A node that
replaces another gets the location of the statement that put it there: `:=`,
`-x`, a fresh node over a deleted marker, and the root of a copy.

## Worked example

```motly
defaults { host = localhost  port = 8080  debug = @true }
-defaults.debug
api := $defaults { port = 9090 }
hosts = [$api.host, $^.missing]   # error: unresolved-reference
```

1. `defaults { ... }` makes `defaults` exist, then runs three statements in
   its block.
2. `-defaults.debug` replaces `debug` with a deleted marker.
3. `api := $defaults` resolves `$defaults`. The copy costs 21: 1 for
   `defaults` itself; 14 for `host` (4 bytes of name, 1 node, 9 bytes of
   `localhost`); 5 for `port` (4 bytes of name, 1 node; a number adds
   nothing); and 1 for the `debug` marker. Depth: `api` is at 1
   and the copy is 1 tall, so 2. The copy leaves out `debug`, so `api` is
   `{ host = localhost  port = 8080 }`, located at this statement; then the
   block sets `port = 9090`.
4. `hosts = [...]`: the literal is 1 tall, so depth 2 is fine. Element 0
   copies `$api.host`, costing 10: 1 node and 9 bytes of `localhost` (the
   name `host` is not copied, so not charged). Element 1 is written in an
   element's position, so `$^` is the root, the parent of `hosts`; the root
   has no `missing`, so the error `unresolved-reference` is reported at 3:20 and the element is an
   empty node.

The tree: `defaults` with `host`, `port` and the `debug` marker; `api` with
`host = localhost` and `port = 9090`; `hosts = [localhost, {}]`. The session
has used 31 of its copy limit; with `copyLimit: 30`, element 0 would instead
be `copy-limit-exceeded` at 3:9, since only 9 would be left for a copy that
costs 10.
