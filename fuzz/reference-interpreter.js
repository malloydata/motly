// The rules for running MOTLY statements, written as plainly as possible.
//
// This is not an implementation to use. It exists so that the TypeScript and Rust
// interpreters can be compared with something written independently of both: it
// takes the parser's statements and nothing else from either. It makes no attempt
// to be fast. In particular it measures a whole copy before deciding whether the
// copy fits, which the real interpreters must never do.
//
// A node here is { eq?, props?: Map<string, node>, deleted?: true }.

const MAX_DEPTH = 100;
const DEFAULT_COPY_LIMIT = 100000;

function interpret(parses, options = {}) {
  const root = {};
  const errors = [];
  const limit = options.copyLimit === undefined ? DEFAULT_COPY_LIMIT : options.copyLimit;
  const referencesOff = !!options.disableReferences;
  let copied = 0;

  const fail = (code, span) => {
    errors.push({ code, line: span.begin.line, column: span.begin.column });
    return null;
  };

  // A deleted node does not exist for any reader.
  const live = (node) => (node && !node.deleted ? node : null);
  const liveChild = (node, name) => (node && node.props ? live(node.props.get(name)) : null);
  const liveProps = (node) => (node.props ? [...node.props].filter(([, child]) => !child.deleted) : []);
  const elements = (node) => (Array.isArray(node.eq) ? node.eq : []);

  const height = (node) => {
    let h = 0;
    for (const [, child] of liveProps(node)) h = Math.max(h, 1 + height(child));
    for (const el of elements(node)) h = Math.max(h, 1 + height(el));
    return h;
  };

  const bytes = (text) => Buffer.byteLength(text, "utf8");
  const textCost = (eq) => {
    if (typeof eq === "string") return bytes(eq);
    if (eq && typeof eq === "object" && !Array.isArray(eq)) return bytes(eq.env);
    return 0;
  };
  // What copying `node`'s properties reads: 1 for each deleted marker, and for
  // each live property its name and its node.
  const propertiesCost = (node) => {
    let c = 0;
    if (node.props) for (const [name, child] of node.props) c += child.deleted ? 1 : bytes(name) + cost(child);
    return c;
  };
  // What a copy of `node` reads: 1 for the node, its text, its properties and its elements.
  const cost = (node) => {
    let c = 1 + textCost(node.eq) + propertiesCost(node);
    for (const el of elements(node)) c += cost(el);
    return c;
  };

  const copyValue = (eq) => {
    if (Array.isArray(eq)) return eq.map(copyNode);
    if (eq && typeof eq === "object") return { ...eq };
    return eq;
  };
  const copyNode = (node) => {
    const copy = {};
    if (node.eq !== undefined) copy.eq = copyValue(node.eq);
    if (node.props) {
      copy.props = new Map();
      for (const [name, child] of liveProps(node)) copy.props.set(name, copyNode(child));
    }
    return copy;
  };

  // `chain[i]` is the live node at depth i on the way to the node being written,
  // or null where there is none. `depth` is the depth of the node being written,
  // so its holder is `chain[depth - 1]`, and `$^` is the node above that.
  const resolve = (ref, chain, depth) => {
    let node;
    if (ref.ups === 0) node = chain[0];
    else {
      const at = depth - 1 - ref.ups;
      if (at < 0) return null;
      node = chain[at];
    }
    if (!node) return null;
    for (const seg of ref.path) {
      if (seg.kind === "name") node = liveChild(node, seg.name);
      else node = Array.isArray(node.eq) && seg.index < node.eq.length ? node.eq[seg.index] : null;
      if (!node) return null;
    }
    return node;
  };

  const source = (ref, chain, depth, span) => {
    if (referencesOff) return fail("ref-not-allowed", span);
    return resolve(ref, chain, depth) || fail("unresolved-reference", span);
  };
  // A copy is charged when it is attempted, and one that does not fit uses the limit up.
  const charge = (amount, span) => {
    if (copied + amount > limit) {
      copied = limit;
      fail("copy-limit-exceeded", span);
      return false;
    }
    copied += amount;
    return true;
  };
  const fits = (depth, span) => {
    if (depth <= MAX_DEPTH) return true;
    fail("nesting-too-deep", span);
    return false;
  };

  // A write through a deleted marker starts a fresh node.
  const ensure = (holder, name) => {
    if (!holder.props) holder.props = new Map();
    let child = holder.props.get(name);
    if (!child || child.deleted) {
      child = {};
      holder.props.set(name, child);
    }
    return child;
  };
  const put = (holder, name, node) => {
    if (!holder.props) holder.props = new Map();
    holder.props.set(name, node);
    return node;
  };

  // What `name { ... }` holding the copy's contents would do: a property that is
  // not there becomes the copy; one that is takes the copy's value, if it has one,
  // and each of the copy's properties in the same way.
  const merge = (holder, name, copy) => {
    const existing = liveChild(holder, name);
    if (!existing) {
      put(holder, name, copy);
      return;
    }
    if (copy.eq !== undefined) existing.eq = copy.eq;
    if (copy.props) for (const [childName, child] of copy.props) merge(existing, childName, child);
  };

  const setLiteral = (node, scalar) => {
    if (scalar.kind === "none") delete node.eq;
    else if (scalar.kind === "env") node.eq = { env: scalar.name };
    else node.eq = scalar.value;
  };

  const literalHeight = (array) => {
    if (array.elements.length === 0) return 0;
    let nested = 0;
    for (const el of array.elements) {
      if (el.value && el.value.kind === "array") nested = Math.max(nested, literalHeight(el.value));
    }
    return 1 + nested;
  };

  // `holderChain` runs down to the node that will hold the array (null there if
  // it does not exist yet), so the elements are at depth `holderChain.length`.
  const evalArray = (array, holderChain) => {
    const depth = holderChain.length;
    return array.elements.map((el) => {
      let node = {};
      if (el.value === null) {
        // only a block
      } else if (el.value.kind === "array") {
        node.eq = evalArray(el.value, [...holderChain, node]);
      } else if (el.value.value.kind === "reference") {
        const src = source(el.value.value, holderChain, depth, el.span);
        if (!src || !charge(cost(src), el.span) || !fits(depth + height(src), el.span)) return {};
        node = copyNode(src);
      } else {
        setLiteral(node, el.value.value);
      }
      if (el.properties !== null) run(el.properties, [...holderChain, node]);
      return node;
    });
  };

  const run = (statements, chain) => {
    for (const statement of statements) exec(statement, chain);
  };

  const exec = (s, chain) => {
    const block = chain[chain.length - 1];
    const blockDepth = chain.length - 1;

    if (s.kind === "clearAll") {
      block.props = new Map();
      return;
    }

    if (s.kind === "include") {
      const src = source(s.ref, chain, blockDepth + 1, s.span);
      if (!src) return;
      const entries = src.props ? src.props.size : 0;
      if (src.eq !== undefined && entries === 0) {
        fail("reference-has-no-properties", s.span);
        return;
      }
      if (!charge(propertiesCost(src), s.span)) return;
      const props = liveProps(src);
      if (props.length === 0) return;
      const tallest = Math.max(...props.map(([, child]) => height(child)));
      if (!fits(blockDepth + 1 + tallest, s.span)) return;
      // Copy everything before writing anything: the source may be the block itself.
      const copies = props.map(([name, child]) => [name, copyNode(child)]);
      for (const [name, copy] of copies) merge(block, name, copy);
      return;
    }

    const path = s.path;
    const last = path[path.length - 1];
    const depth = blockDepth + path.length;
    // The chain as the tree stands before this statement writes anything.
    const before = [...chain];
    for (let i = 0; i < path.length - 1; i++) before.push(liveChild(before[before.length - 1], path[i]));

    // Make every node on the way to the one the statement writes exist. Returns
    // the chain down to the node that holds it.
    const holders = () => {
      const made = [...chain];
      for (let i = 0; i < path.length - 1; i++) made.push(ensure(made[made.length - 1], path[i]));
      return made;
    };
    const holderOf = (made) => made[made.length - 1];
    const runBlock = (made, node) => {
      if (s.properties) run(s.properties, [...made, node]);
    };

    switch (s.kind) {
      case "define": {
        if (!fits(depth, s.span)) return;
        if (s.deleted) put(holderOf(holders()), last, { deleted: true });
        else ensure(holderOf(holders()), last);
        return;
      }
      case "updateProperties": {
        if (!fits(depth, s.span)) return;
        const made = holders();
        runBlock(made, ensure(holderOf(made), last));
        return;
      }
      case "replaceProperties": {
        if (!fits(depth, s.span)) return;
        const made = holders();
        const node = ensure(holderOf(made), last);
        delete node.props;
        runBlock(made, node);
        return;
      }
      case "setEq": {
        const value = s.value;
        let eq;
        if (value.kind === "array") {
          if (!fits(depth + literalHeight(value), s.span)) return;
          eq = evalArray(value, [...before, liveChild(before[before.length - 1], last)]);
        } else if (value.value.kind === "reference") {
          const src = source(value.value, before, depth, s.span);
          if (!src) return;
          if (src.eq === undefined && src.props && src.props.size > 0) {
            fail("reference-has-no-value", s.span);
            return;
          }
          let amount = textCost(src.eq);
          let tallest = 0;
          for (const el of elements(src)) {
            amount += cost(el);
            tallest = Math.max(tallest, 1 + height(el));
          }
          if (!charge(amount, s.span)) return;
          if (!fits(depth + tallest, s.span)) return;
          eq = copyValue(src.eq);
        } else {
          if (!fits(depth, s.span)) return;
          const scratch = {};
          setLiteral(scratch, value.value);
          eq = scratch.eq;
        }
        const made = holders();
        const node = ensure(holderOf(made), last);
        if (eq === undefined) delete node.eq;
        else node.eq = eq;
        runBlock(made, node);
        return;
      }
      case "assignBoth": {
        const value = s.value;
        let node;
        if (value.kind === "array") {
          if (!fits(depth + literalHeight(value), s.span)) return;
          node = { eq: evalArray(value, [...before, liveChild(before[before.length - 1], last)]) };
        } else if (value.value.kind === "reference") {
          const src = source(value.value, before, depth, s.span);
          if (!src) return;
          if (!charge(cost(src), s.span)) return;
          if (!fits(depth + height(src), s.span)) return;
          node = copyNode(src);
        } else {
          if (!fits(depth, s.span)) return;
          node = {};
          setLiteral(node, value.value);
        }
        const made = holders();
        runBlock(made, put(holderOf(made), last, node));
        return;
      }
      default:
        throw new Error("unknown statement kind " + s.kind);
    }
  };

  for (const statements of parses) run(statements, [root]);
  return { tree: root, errors };
}

/** A node in the form the three results are compared in: plain objects, names sorted. */
function comparable(node) {
  const out = {};
  if (node.deleted) out.deleted = true;
  if (node.eq !== undefined) out.eq = Array.isArray(node.eq) ? node.eq.map(comparable) : node.eq;
  if (node.props) {
    out.properties = {};
    for (const name of [...node.props.keys()].sort()) out.properties[name] = comparable(node.props.get(name));
  }
  return out;
}

module.exports = { interpret, comparable };
