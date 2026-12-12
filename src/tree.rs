use crate::error::Position;
use std::collections::BTreeMap;

/// The deepest a node may sit below the root (the root is at depth 0).
pub const MAX_DEPTH: usize = 100;

/// A source location attached to a node, relative to a specific parse() call.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MOTLYLocation {
    /// Which parse's text `begin` and `end` are in: the id the caller gave that parse.
    pub parse_id: u32,
    /// Start of the defining region.
    pub begin: Position,
    /// End of the defining region (exclusive).
    pub end: Position,
}

/// A scalar value in the MOTLY tree.
#[derive(Debug, Clone, PartialEq)]
pub enum Scalar {
    String(String),
    Number(f64),
    Boolean(bool),
    /// ISO 8601 date string as written (e.g. "2024-01-15" or "2024-01-15T10:30:00Z").
    /// A date or time written with no offset is in UTC.
    Date(String),
}

/// The value of a node's `eq` field: scalar, array, or env ref.
#[derive(Debug, Clone, PartialEq)]
pub enum EqValue {
    Scalar(Scalar),
    /// No element is a deleted marker: an element is made by evaluating an array
    /// literal or by a copy, and neither makes one.
    Array(Vec<MOTLYNode>),
    /// An environment variable reference: `{ "env": "NAME" }`
    EnvRef(String),
}

/// A node in the MOTLY output tree: an optional value, optional properties, and
/// the deleted marker. Property maps and arrays hold these.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MOTLYNode {
    pub eq: Option<EqValue>,
    pub properties: Option<BTreeMap<String, MOTLYNode>>,
    pub deleted: bool,
    /// Source location of this node's first appearance.
    pub location: Option<MOTLYLocation>,
}

impl MOTLYNode {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_eq(eq: EqValue) -> Self {
        MOTLYNode { eq: Some(eq), ..Self::default() }
    }

    pub fn deleted() -> Self {
        MOTLYNode { deleted: true, ..Self::default() }
    }

    /// Get or create the properties map.
    pub fn get_or_create_properties(&mut self) -> &mut BTreeMap<String, MOTLYNode> {
        self.properties.get_or_insert_with(BTreeMap::new)
    }

    /// Serialize to compact JSON.
    pub fn to_json(&self) -> String {
        crate::json::to_json(self)
    }

    /// Serialize to pretty-printed JSON (2-space indent).
    pub fn to_json_pretty(&self) -> String {
        crate::json::to_json_pretty(self)
    }
}
