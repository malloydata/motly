//! Runs cases through the Rust implementation for `fuzz/run.js` and
//! `fuzz/grammar-check.js`.
//!
//! Reads one JSON case per line on stdin, `{"id", "inputs", "options"}`, and writes
//! one result per line: `{"id", "tree", "errors": [{"code", "line", "column"}]}`,
//! or `{"id", "panicked": true}`.

use motly_rust::{interpret, parser, tree::MOTLYNode, SessionOptions};
use std::io::{self, BufRead, Write};

fn inputs_of(case: &serde_json::Value) -> Vec<&str> {
    case["inputs"]
        .as_array()
        .expect("inputs is an array")
        .iter()
        .map(|input| input.as_str().expect("an input is a string"))
        .collect()
}

fn options_of(case: &serde_json::Value) -> SessionOptions {
    let mut options = SessionOptions::default();
    if let Some(given) = case.get("options") {
        if let Some(off) = given.get("disableReferences").and_then(|v| v.as_bool()) {
            options.disable_references = off;
        }
        if let Some(limit) = given.get("copyLimit").and_then(|v| v.as_u64()) {
            options.copy_limit = limit as usize;
        }
    }
    options
}

fn run(id: &serde_json::Value, inputs: &[&str], options: &SessionOptions) -> String {
    let mut errors: Vec<(&str, usize, usize)> = Vec::new();
    let mut parses = Vec::new();
    for (parse_id, input) in inputs.iter().enumerate() {
        let parse_id = parse_id as u32;
        match parser::parse(input, parse_id) {
            Ok(statements) => parses.push((parse_id, statements)),
            Err(e) => errors.push((e.code.as_str(), e.begin.line, e.begin.column)),
        }
    }

    let mut root = MOTLYNode::new();
    let interpreted = interpret(
        parses.iter().map(|(id, statements)| (*id, statements.as_slice())),
        &mut root,
        options,
    );
    errors.extend(interpreted.iter().map(|e| (e.code.as_str(), e.begin.line, e.begin.column)));

    let errors: Vec<String> = errors
        .iter()
        .map(|(code, line, column)| {
            format!("{{\"code\":\"{code}\",\"line\":{line},\"column\":{column}}}")
        })
        .collect();
    format!(
        "{{\"id\":{},\"tree\":{},\"errors\":[{}]}}",
        id,
        motly_rust::json::to_json(&root),
        errors.join(",")
    )
}

fn main() {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin is readable");
        if line.trim().is_empty() {
            continue;
        }
        let case: serde_json::Value = serde_json::from_str(&line).expect("a case is JSON");
        let id = &case["id"];
        // A case that cannot be read is the caller's mistake, so it is read out here:
        // only a panic in the implementation is reported as one.
        let inputs = inputs_of(&case);
        let options = options_of(&case);
        let result = std::panic::catch_unwind(|| run(id, &inputs, &options))
            .unwrap_or_else(|_| format!("{{\"id\":{id},\"panicked\":true}}"));
        writeln!(out, "{result}").expect("stdout is writable");
    }
}
