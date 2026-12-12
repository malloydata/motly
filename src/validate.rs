use crate::tree::*;

// ── Error types ─────────────────────────────────────────────────────

/// An error found during schema validation.
#[derive(Debug, Clone, PartialEq)]
pub struct SchemaError {
    pub message: String,
    /// Path in the tree where the error was found.
    pub path: Vec<String>,
    /// Machine-readable error code.
    pub code: &'static str,
    /// Source location of the offending node (if available).
    pub location: Option<MOTLYLocation>,
}

// ── Schema validation (stub) ────────────────────────────────────────
//
// Schema validation is not yet implemented in the Rust engine.
// See docs/schema_spec.md for the spec and the TypeScript implementation
// in bindings/typescript/parser/src/validate.ts.

/// Validate a MOTLY tree against a schema (also a MOTLY tree).
/// Currently a no-op stub — returns an empty error list.
pub fn validate_schema(_target: &MOTLYNode, _schema: &MOTLYNode) -> Vec<SchemaError> {
    Vec::new()
}
