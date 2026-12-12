use crate::ast::*;
use crate::error::MOTLYError;
use crate::tree::*;
use std::cell::Cell;
use std::collections::BTreeMap;

/// The copy limit of a session that does not set one.
pub const DEFAULT_COPY_LIMIT: usize = 100_000;

/// Session-level options that control interpretation.
#[derive(Debug, Clone)]
pub struct SessionOptions {
    /// When true, every use of a `$`-reference is the error `ref-not-allowed`.
    pub disable_references: bool,
    /// How much the session may read through references to copy, summed over all its
    /// copies: 1 for each node and each deleted marker read, plus the UTF-8 bytes of
    /// every property name, string value and env name copied.
    pub copy_limit: usize,
}

impl Default for SessionOptions {
    fn default() -> Self {
        SessionOptions {
            disable_references: false,
            copy_limit: DEFAULT_COPY_LIMIT,
        }
    }
}

/// Per-parse execution context, combining the parse ID with session options.
#[derive(Debug)]
pub struct ExecContext {
    pub parse_id: u32,
    pub options: SessionOptions,
}

/// Run the statements of each parse, in order, against `root`.
///
/// Every statement sees the tree as the statements before it left it, and all the
/// parses share one copy limit. Returns the interpretation errors in the order the
/// statements ran.
#[must_use]
pub fn interpret<'s>(
    parses: impl IntoIterator<Item = (u32, &'s [Statement])>,
    root: &mut MOTLYNode,
    options: &SessionOptions,
) -> Vec<MOTLYError> {
    let mut interpreter = Interpreter {
        frames: vec![Frame {
            node: std::mem::take(root),
            link: Link::Root,
        }],
        options,
        parse_id: 0,
        copied: Cell::new(0),
        errors: Vec::new(),
    };
    for (parse_id, statements) in parses {
        interpreter.parse_id = parse_id;
        interpreter.run_block(statements);
    }
    *root = interpreter.frames.pop().expect("the root frame is never closed").node;
    interpreter.errors
}

/// A node on the path from the root to the node the running statement writes into.
///
/// The frames form that path, root first: each frame is a child of the one below it.
/// While a frame is open its node is out of its parent, so a statement writes into
/// the top frame directly, never walking down to it from the root. Everything that
/// reads the tree looks through the frames (see `At`).
struct Frame<'s> {
    node: MOTLYNode,
    link: Link<'s>,
}

#[derive(Clone, Copy)]
enum Link<'s> {
    Root,
    /// Taken out of the frame below's properties; an empty placeholder keeps its
    /// entry there, so the parent's entry count and order are unchanged.
    Property(&'s str),
    /// A property path that holds an array literal being evaluated, at a name where
    /// the frame below has no live property. `node` is unused, and nothing was taken
    /// out of the parent.
    Absent,
    /// An array element under construction, held by the frame below.
    Element,
}

/// Where a reader is in the tree: an open frame, or a node in a frame's subtree that
/// is not itself open.
#[derive(Clone, Copy)]
enum At<'n> {
    Frame(usize),
    Node(&'n MOTLYNode),
}

struct Interpreter<'t, 's> {
    frames: Vec<Frame<'s>>,
    options: &'t SessionOptions,
    parse_id: u32,
    /// How much of the copy limit has been used; never more than `options.copy_limit`.
    /// A `Cell` so a copy is charged while its source, borrowed from the tree, is
    /// still being read.
    copied: Cell<usize>,
    errors: Vec<MOTLYError>,
}

impl<'t, 's> Interpreter<'t, 's> {
    /// Run statements written in the block of the top frame's node.
    fn run_block(&mut self, statements: &'s [Statement]) {
        for statement in statements {
            if let Err(err) = self.run_statement(statement) {
                self.errors.push(err);
            }
        }
    }

    /// Run one statement. An `Err` means it was refused and changed nothing.
    ///
    /// Nested blocks recurse through here, so each statement's own work happens in a
    /// function that returns before its block runs.
    fn run_statement(&mut self, statement: &'s Statement) -> Result<(), MOTLYError> {
        let (path, block) = match statement {
            Statement::SetEq { path, value, properties, span } => {
                self.set_eq(path, value, *span)?;
                (path, properties.as_deref())
            }
            Statement::AssignBoth { path, value, properties, span } => {
                self.assign_both(path, value, *span)?;
                (path, properties.as_deref())
            }
            Statement::ReplaceProperties { path, properties, span } => {
                self.ensure_node(path, *span)?.properties = None;
                (path, Some(properties.as_slice()))
            }
            Statement::UpdateProperties { path, properties, span } => {
                self.ensure_node(path, *span)?;
                (path, Some(properties.as_slice()))
            }
            Statement::Define { path, deleted, span } => {
                return self.define(path, *deleted, *span);
            }
            Statement::ClearAll { .. } => {
                self.top().node.properties = Some(BTreeMap::new());
                return Ok(());
            }
            Statement::Include { reference, span } => {
                return self.include(reference, *span);
            }
        };
        if let Some(block) = block {
            let opened = self.open_frames(path);
            self.run_block(block);
            self.close_frames(opened);
        }
        Ok(())
    }

    /// The depth of the top frame's node.
    fn depth(&self) -> usize {
        self.frames.len() - 1
    }

    /// Make the node at `path` below the top frame exist, as `path`, `path { ... }`
    /// and `path: { ... }` each do first.
    fn ensure_node(&mut self, path: &[String], span: Span) -> Result<&mut MOTLYNode, MOTLYError> {
        self.check_depth(self.depth() + path.len(), span)?;
        Ok(self.target_mut(path, span))
    }

    /// `path` and `-path`.
    fn define(&mut self, path: &[String], deleted: bool, span: Span) -> Result<(), MOTLYError> {
        if deleted {
            self.check_depth(self.depth() + path.len(), span)?;
            let mut marker = MOTLYNode::deleted();
            marker.location = Some(self.location(span));
            self.replace(path, marker, span);
        } else {
            self.ensure_node(path, span)?;
        }
        Ok(())
    }

    /// `path = value`: sets the value and keeps the node's properties.
    fn set_eq(&mut self, path: &'s [String], value: &'s TagValue, span: Span) -> Result<(), MOTLYError> {
        let depth = self.depth() + path.len();
        let eq = match value {
            TagValue::Reference(reference) => {
                let source = self.resolve(path, depth, reference, span)?;
                let source = self.node(source);
                match &source.eq {
                    Some(eq) => {
                        let left = self.limit_left();
                        let height = self.charge(self.measure_value(eq, left), reference, span)?;
                        self.check_depth(depth + height, span)?;
                        Some(self.copy_value(eq))
                    }
                    None if has_entries(source) => {
                        return Err(MOTLYError::reference_has_no_value(
                            reference,
                            self.parse_id,
                            span.begin,
                            span.end,
                        ));
                    }
                    None => {
                        self.check_depth(depth, span)?;
                        None
                    }
                }
            }
            TagValue::Array(elements) => {
                self.check_depth(depth + literal_height(elements), span)?;
                Some(self.eval_array_at(path, elements))
            }
            TagValue::Scalar(scalar) => {
                self.check_depth(depth, span)?;
                literal_eq(scalar)
            }
        };
        self.target_mut(path, span).eq = eq;
        Ok(())
    }

    /// `path := value`: replaces the node.
    fn assign_both(&mut self, path: &'s [String], value: &'s TagValue, span: Span) -> Result<(), MOTLYError> {
        let depth = self.depth() + path.len();
        let mut fresh = match value {
            TagValue::Reference(reference) => self.checked_copy(path, depth, reference, span)?,
            TagValue::Array(elements) => {
                self.check_depth(depth + literal_height(elements), span)?;
                MOTLYNode::with_eq(self.eval_array_at(path, elements))
            }
            TagValue::Scalar(scalar) => {
                self.check_depth(depth, span)?;
                MOTLYNode {
                    eq: literal_eq(scalar),
                    ..MOTLYNode::new()
                }
            }
        };
        fresh.location = Some(self.location(span));
        self.replace(path, fresh, span);
        Ok(())
    }

    /// `$ref` as a statement, an include: merges a copy of every property of the
    /// referenced node into the block's node, all of them or none.
    fn include(&mut self, reference: &Reference, span: Span) -> Result<(), MOTLYError> {
        // The include resolves as if it wrote one property of the block's node.
        let source = self.resolve(&[], self.depth() + 1, reference, span)?;
        if !has_entries(self.node(source)) {
            if self.node(source).eq.is_some() {
                return Err(MOTLYError::reference_has_no_properties(
                    reference,
                    self.parse_id,
                    span.begin,
                    span.end,
                ));
            }
            return Ok(());
        }
        let measured = self.measure_properties(source, self.limit_left());
        let height = self.charge(measured, reference, span)?;
        self.check_depth(self.depth() + height, span)?;
        // The whole copy is taken before anything is merged, because the source may be
        // the block's node itself, or contain it, or be inside it.
        let copies: Vec<(String, MOTLYNode)> = self
            .live_properties(source)
            .map(|(name, property)| (name.clone(), self.copy(property)))
            .collect();
        if copies.is_empty() {
            return Ok(());
        }
        let location = self.location(span);
        let node = &mut self.top().node;
        for (name, copy) in copies {
            merge_property(node, name, copy, location);
        }
        Ok(())
    }

    /// Evaluate the elements of an array literal written at `path` in the block. The
    /// nodes on `path` are opened for reading while the elements are worked out, so
    /// the statements inside them reach the node holding the array directly.
    fn eval_array_at(&mut self, path: &'s [String], elements: &'s [ArrayElement]) -> EqValue {
        let opened = self.open_holder(path);
        let array = self.eval_array(elements);
        self.close_frames(opened);
        array
    }

    /// The top frame holds the array.
    fn eval_array(&mut self, elements: &'s [ArrayElement]) -> EqValue {
        let mut nodes = Vec::with_capacity(elements.len());
        for element in elements {
            nodes.push(self.eval_element(element));
        }
        EqValue::Array(nodes)
    }

    fn eval_element(&mut self, element: &'s ArrayElement) -> MOTLYNode {
        let location = self.location(element.span);
        let mut node = MOTLYNode::new();
        node.location = Some(location);
        self.frames.push(Frame { node, link: Link::Element });

        let built = match &element.value {
            Some(TagValue::Reference(reference)) => {
                // The element, now the top frame, is the node being written.
                match self.checked_copy(&[], self.depth(), reference, element.span) {
                    Ok(mut copy) => {
                        copy.location = Some(location);
                        self.top().node = copy;
                        true
                    }
                    Err(err) => {
                        self.errors.push(err);
                        false
                    }
                }
            }
            Some(TagValue::Array(inner)) => {
                let array = self.eval_array(inner);
                self.top().node.eq = Some(array);
                true
            }
            Some(TagValue::Scalar(scalar)) => {
                self.top().node.eq = literal_eq(scalar);
                true
            }
            None => true,
        };
        if built {
            if let Some(block) = &element.properties {
                self.run_block(block);
            }
        }

        self.frames.pop().expect("the element pushed above").node
    }

    /// The copy that a statement writing the node at `tail` below the top frame,
    /// `depth` deep, makes of the node `reference` names: resolved, then charged to
    /// the copy limit, then checked for depth.
    fn checked_copy(
        &self,
        tail: &[String],
        depth: usize,
        reference: &Reference,
        span: Span,
    ) -> Result<MOTLYNode, MOTLYError> {
        let source = self.resolve(tail, depth, reference, span)?;
        let height = self.charge(self.measure(source, self.limit_left()), reference, span)?;
        self.check_depth(depth + height, span)?;
        Ok(self.copy(source))
    }

    // ── Frames ──────────────────────────────────────────────────────

    fn top(&mut self) -> &mut Frame<'s> {
        self.frames.last_mut().expect("the root frame is never closed")
    }

    /// Open the nodes on `path` below the top frame, which the statement has just
    /// written. Returns how many frames were opened.
    fn open_frames(&mut self, path: &'s [String]) -> usize {
        for name in path {
            let node = self
                .top()
                .node
                .properties
                .as_mut()
                .and_then(|properties| properties.get_mut(name))
                .map(std::mem::take)
                .expect("the statement wrote every node on its path");
            self.frames.push(Frame {
                node,
                link: Link::Property(name),
            });
        }
        path.len()
    }

    /// Open the nodes on `path` for reading, without creating or reviving any.
    fn open_holder(&mut self, path: &'s [String]) -> usize {
        for name in path {
            let top = self.top();
            let live = match top.link {
                Link::Absent => None,
                _ => top
                    .node
                    .properties
                    .as_mut()
                    .and_then(|properties| properties.get_mut(name))
                    .filter(|child| !child.deleted),
            };
            let frame = match live {
                Some(child) => Frame {
                    node: std::mem::take(child),
                    link: Link::Property(name),
                },
                None => Frame {
                    node: MOTLYNode::new(),
                    link: Link::Absent,
                },
            };
            self.frames.push(frame);
        }
        path.len()
    }

    /// Close the top `count` frames, putting each node back into its parent.
    fn close_frames(&mut self, count: usize) {
        for _ in 0..count {
            let frame = self.frames.pop().expect("closing a frame that was opened");
            if let Link::Property(name) = frame.link {
                let placeholder = self
                    .top()
                    .node
                    .properties
                    .as_mut()
                    .and_then(|properties| properties.get_mut(name))
                    .expect("an open frame keeps its entry in its parent");
                *placeholder = frame.node;
            }
        }
    }

    // ── Reading ─────────────────────────────────────────────────────

    fn node<'n>(&'n self, at: At<'n>) -> &'n MOTLYNode {
        match at {
            At::Frame(index) => &self.frames[index].node,
            At::Node(node) => node,
        }
    }

    /// The frame open as `at`'s property, with its name.
    fn open_child(&self, at: At) -> Option<(&'s str, usize)> {
        let At::Frame(index) = at else { return None };
        match self.frames.get(index + 1)?.link {
            Link::Property(name) => Some((name, index + 1)),
            _ => None,
        }
    }

    fn property<'n>(&'n self, at: At<'n>, name: &str) -> Option<At<'n>> {
        if let Some((open, index)) = self.open_child(at) {
            if open == name {
                return Some(At::Frame(index));
            }
        }
        let child = self.node(at).properties.as_ref()?.get(name)?;
        (!child.deleted).then_some(At::Node(child))
    }

    fn element<'n>(&'n self, at: At<'n>, index: usize) -> Option<At<'n>> {
        match &self.node(at).eq {
            Some(EqValue::Array(elements)) => elements.get(index).map(At::Node),
            _ => None,
        }
    }

    /// Every entry of `at`'s property bag in order, with `None` for a deleted marker
    /// and the open frame in place of its placeholder.
    fn entries<'n>(&'n self, at: At<'n>) -> impl Iterator<Item = (&'n String, Option<At<'n>>)> + 'n {
        let open = self.open_child(at);
        self.node(at).properties.iter().flatten().map(move |(name, child)| {
            let entry = match open {
                Some((open_name, index)) if open_name == name => Some(At::Frame(index)),
                _ if child.deleted => None,
                _ => Some(At::Node(child)),
            };
            (name, entry)
        })
    }

    fn live_properties<'n>(&'n self, at: At<'n>) -> impl Iterator<Item = (&'n String, At<'n>)> + 'n {
        self.entries(at).filter_map(|(name, entry)| Some((name, entry?)))
    }

    /// Find the node a reference names, in the tree as it stands.
    ///
    /// The statement writes the node at the top frame's path plus `tail`, which is
    /// `written_depth` segments long; `$^` names that path minus its last two segments.
    fn resolve(
        &self,
        tail: &[String],
        written_depth: usize,
        reference: &Reference,
        span: Span,
    ) -> Result<At<'_>, MOTLYError> {
        if self.options.disable_references {
            return Err(MOTLYError::ref_not_allowed(self.parse_id, span.begin, span.end));
        }
        let unresolved =
            || MOTLYError::unresolved_reference(reference, self.parse_id, span.begin, span.end);
        let ups = reference.ups;
        let mut at = At::Frame(0);
        if ups > 0 {
            let keep = written_depth.checked_sub(1 + ups).ok_or_else(unresolved)?;
            let top = self.depth();
            if keep <= top {
                if let Link::Absent = self.frames[keep].link {
                    return Err(unresolved());
                }
                at = At::Frame(keep);
            } else {
                at = At::Frame(top);
                for name in &tail[..keep - top] {
                    at = self.property(at, name).ok_or_else(unresolved)?;
                }
            }
        }
        for seg in &reference.path {
            at = match seg {
                RefPathSegment::Name(name) => self.property(at, name),
                // Only digits were written, so parsing fails only on overflow.
                RefPathSegment::Index(digits) => digits.parse().ok().and_then(|index| self.element(at, index)),
            }
            .ok_or_else(unresolved)?;
        }
        Ok(at)
    }

    // A copy is charged for everything it reads, in the units of
    // `SessionOptions::copy_limit`. Each measure stops as soon as it has counted more
    // than `limit` and returns `None`, and refuses a bag, array or string bigger than
    // `limit` without reading it, so a refused copy never reads more than the limit
    // allows.

    /// The cost of copying the node at `at`, and the copy's height.
    fn measure(&self, at: At, limit: usize) -> Option<Measure> {
        let below = limit.checked_sub(1)?;
        let value = match &self.node(at).eq {
            Some(eq) => self.measure_value(eq, below)?,
            None => Measure::ZERO,
        };
        let properties = self.measure_properties(at, below - value.cost)?;
        Some(Measure {
            cost: 1 + value.cost + properties.cost,
            height: value.height.max(properties.height),
        })
    }

    /// The cost of copying a value, and the height of its elements above the node
    /// holding it.
    fn measure_value(&self, eq: &EqValue, limit: usize) -> Option<Measure> {
        match eq {
            EqValue::Scalar(Scalar::String(text)) | EqValue::EnvRef(text) => {
                (text.len() <= limit).then_some(Measure { cost: text.len(), height: 0 })
            }
            EqValue::Scalar(_) => Some(Measure::ZERO),
            EqValue::Array(elements) => {
                if elements.len() > limit {
                    return None;
                }
                let mut total = Measure::ZERO;
                for element in elements {
                    let element = self.measure(At::Node(element), limit - total.cost)?;
                    total.cost += element.cost;
                    total.height = total.height.max(element.height + 1);
                }
                Some(total)
            }
        }
    }

    /// The cost of copying every entry of `at`'s property bag, and their height
    /// above it.
    fn measure_properties(&self, at: At, limit: usize) -> Option<Measure> {
        let entries = self.node(at).properties.as_ref().map_or(0, BTreeMap::len);
        if entries > limit {
            return None;
        }
        let mut total = Measure::ZERO;
        for (name, entry) in self.entries(at) {
            let left = limit - total.cost;
            match entry {
                None => total.cost += (left >= 1).then_some(1)?,
                Some(child) => {
                    let child = self.measure(child, left.checked_sub(name.len())?)?;
                    total.cost += name.len() + child.cost;
                    total.height = total.height.max(child.height + 1);
                }
            }
        }
        Some(total)
    }

    /// A deep copy that leaves out every deleted node.
    fn copy(&self, at: At) -> MOTLYNode {
        let node = self.node(at);
        let mut copy = MOTLYNode {
            eq: node.eq.as_ref().map(|eq| self.copy_value(eq)),
            properties: None,
            deleted: false,
            location: node.location,
        };
        if node.properties.is_some() {
            copy.properties = Some(
                self.live_properties(at)
                    .map(|(name, child)| (name.clone(), self.copy(child)))
                    .collect(),
            );
        }
        copy
    }

    fn copy_value(&self, eq: &EqValue) -> EqValue {
        match eq {
            EqValue::Array(elements) => {
                EqValue::Array(elements.iter().map(|element| self.copy(At::Node(element))).collect())
            }
            EqValue::Scalar(_) | EqValue::EnvRef(_) => eq.clone(),
        }
    }

    fn check_depth(&self, depth: usize, span: Span) -> Result<(), MOTLYError> {
        if depth > MAX_DEPTH {
            return Err(MOTLYError::nesting_too_deep(self.parse_id, span.begin, span.end));
        }
        Ok(())
    }

    fn limit_left(&self) -> usize {
        self.options.copy_limit - self.copied.get()
    }

    /// Charge a copy to the limit when it is attempted, before its depth test.
    /// `measured` is the copy's cost and height, or `None` if it costs more than is
    /// left, which refuses it and uses the limit up. Returns the height.
    fn charge(
        &self,
        measured: Option<Measure>,
        reference: &Reference,
        span: Span,
    ) -> Result<usize, MOTLYError> {
        match measured {
            Some(Measure { cost, height }) => {
                self.copied.set(self.copied.get() + cost);
                Ok(height)
            }
            None => {
                let limit = self.options.copy_limit;
                self.copied.set(limit);
                Err(MOTLYError::copy_limit_exceeded(
                    reference,
                    limit,
                    self.parse_id,
                    span.begin,
                    span.end,
                ))
            }
        }
    }

    // ── Writing ─────────────────────────────────────────────────────

    fn location(&self, span: Span) -> MOTLYLocation {
        MOTLYLocation {
            parse_id: self.parse_id,
            begin: span.begin,
            end: span.end,
        }
    }

    /// The node at `path` below the top frame, creating every missing node on the way
    /// and starting fresh over every deleted marker on the way.
    fn target_mut(&mut self, path: &[String], span: Span) -> &mut MOTLYNode {
        let location = self.location(span);
        let mut node = &mut self.top().node;
        for name in path {
            node = ensure_property(node, name, location);
        }
        node
    }

    /// Put `node` at `path` below the top frame, in place of whatever was there.
    fn replace(&mut self, path: &[String], node: MOTLYNode, span: Span) {
        match path.split_last() {
            Some((name, parent_path)) => {
                self.target_mut(parent_path, span)
                    .get_or_create_properties()
                    .insert(name.clone(), node);
            }
            None => self.top().node = node,
        }
    }
}

/// What a copy reads and how tall the copy is.
#[derive(Clone, Copy)]
struct Measure {
    /// In the units of `SessionOptions::copy_limit`.
    cost: usize,
    /// Levels of live nodes below the copy's root.
    height: usize,
}

impl Measure {
    const ZERO: Measure = Measure { cost: 0, height: 0 };
}

/// Merge `copy` into `node`'s property `name` as a `name { ... }` block would write
/// it: a property that does not exist yet becomes the copy, at `location`; one that
/// does takes the copy's value, if it has one, and merges the copy's properties.
/// Recursion follows the copy, whose height the depth test has bounded.
fn merge_property(node: &mut MOTLYNode, name: String, mut copy: MOTLYNode, location: MOTLYLocation) {
    let properties = node.get_or_create_properties();
    match properties.get_mut(&name) {
        Some(existing) if !existing.deleted => {
            if copy.eq.is_some() {
                existing.eq = copy.eq;
            }
            for (child_name, child) in copy.properties.into_iter().flatten() {
                merge_property(existing, child_name, child, location);
            }
        }
        _ => {
            copy.location = Some(location);
            properties.insert(name, copy);
        }
    }
}

/// `node`'s property `name`, made new at `location` if it was not there or was a
/// deleted marker.
fn ensure_property<'n>(node: &'n mut MOTLYNode, name: &str, location: MOTLYLocation) -> &'n mut MOTLYNode {
    let fresh = || MOTLYNode {
        location: Some(location),
        ..MOTLYNode::new()
    };
    let properties = node.get_or_create_properties();
    if !properties.contains_key(name) {
        properties.insert(name.to_string(), fresh());
    }
    let child = properties.get_mut(name).expect("present, or inserted above");
    if child.deleted {
        *child = fresh();
    }
    child
}

fn literal_eq(scalar: &ScalarValue) -> Option<EqValue> {
    match scalar {
        ScalarValue::String(s) => Some(EqValue::Scalar(Scalar::String(s.clone()))),
        ScalarValue::Number(n) => Some(EqValue::Scalar(Scalar::Number(*n))),
        ScalarValue::Boolean(b) => Some(EqValue::Scalar(Scalar::Boolean(*b))),
        ScalarValue::Date(d) => Some(EqValue::Scalar(Scalar::Date(d.clone()))),
        ScalarValue::Env { name } => Some(EqValue::EnvRef(name.clone())),
        ScalarValue::None => None,
    }
}

/// 0 for `[]`, otherwise 1 plus the tallest array nested directly in it as an element.
fn literal_height(elements: &[ArrayElement]) -> usize {
    if elements.is_empty() {
        return 0;
    }
    let nested = elements
        .iter()
        .filter_map(|element| match &element.value {
            Some(TagValue::Array(inner)) => Some(literal_height(inner)),
            _ => None,
        })
        .max()
        .unwrap_or(0);
    1 + nested
}

/// Whether a node's property bag has any entry, deleted markers included.
fn has_entries(node: &MOTLYNode) -> bool {
    node.properties.as_ref().is_some_and(|properties| !properties.is_empty())
}
