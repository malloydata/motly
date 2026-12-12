use crate::error::{ErrorCode, MOTLYError};
use crate::interpreter::SessionOptions;
use crate::tree::*;
use crate::validate::validate_schema;
use crate::{interpret, parse_motly, parser, ExecContext, MOTLYResult};

// ── Helpers ────────────────────────────────────────────────────────

/// Parse a schema. Schemas reuse definitions through `TYPES`, never references.
fn parse_schema(input: &str, parse_id: u32) -> MOTLYResult {
    let options = SessionOptions {
        disable_references: true,
        ..SessionOptions::default()
    };
    parse_motly(input, MOTLYNode::new(), &ExecContext { parse_id, options })
}

/// `parse_motly` with default options.
fn parse_with_defaults(input: &str, value: MOTLYNode, parse_id: u32) -> MOTLYResult {
    parse_motly(input, value, &ExecContext { parse_id, options: SessionOptions::default() })
}

/// A session: parse each input in turn, then interpret every parse that had no
/// syntax error. Returns the value and the errors: each parse's syntax error in
/// order, then the interpretation errors.
fn session_finish(inputs: &[&str], options: SessionOptions) -> (MOTLYNode, Vec<MOTLYError>) {
    let mut errors = Vec::new();
    let mut parses = Vec::new();
    for (i, input) in inputs.iter().enumerate() {
        match parser::parse(input, i as u32) {
            Ok(stmts) => parses.push((i as u32, stmts)),
            Err(err) => errors.push(err),
        }
    }
    let mut root = MOTLYNode::new();
    errors.extend(interpret(
        parses.iter().map(|(parse_id, stmts)| (*parse_id, stmts.as_slice())),
        &mut root,
        &options,
    ));
    (root, errors)
}

/// Strip all location fields from a MOTLYNode tree (for fixture comparison).
fn strip_locations(node: &mut MOTLYNode) {
    node.location = None;
    if let Some(EqValue::Array(ref mut arr)) = node.eq {
        for child in arr.iter_mut() {
            strip_locations(child);
        }
    }
    if let Some(ref mut props) = node.properties {
        for child in props.values_mut() {
            strip_locations(child);
        }
    }
}

/// Run a session over `inputs` and return the value with locations stripped.
fn run_stripped(inputs: &[&str], options: SessionOptions) -> (MOTLYNode, Vec<MOTLYError>) {
    let (mut value, errors) = session_finish(inputs, options);
    strip_locations(&mut value);
    (value, errors)
}

/// `(code, line, column)` of each error, in order.
fn error_positions(errors: &[MOTLYError]) -> Vec<(&'static str, usize, usize)> {
    errors
        .iter()
        .map(|e| (e.code.as_str(), e.begin.line, e.begin.column))
        .collect()
}

fn expect_errors(errors: &[MOTLYError], expected: &[(&str, usize, usize)]) {
    assert_eq!(error_positions(errors), expected, "errors: {:?}", errors);
}

fn assert_session(input: &str, options: SessionOptions, expected_errors: &[(&str, usize, usize)], expected: serde_json::Value) {
    let (value, errors) = run_stripped(&[input], options);
    expect_errors(&errors, expected_errors);
    assert_eq!(value, fixture_expected_to_value(&expected));
}

fn node_at<'n>(node: &'n MOTLYNode, path: &[&str]) -> Option<&'n MOTLYNode> {
    let mut cur = node;
    for &key in path {
        cur = cur.properties.as_ref()?.get(key)?;
    }
    Some(cur)
}

/// `a.a.a…` with `n` segments.
fn dotted(n: usize) -> String {
    vec!["a"; n].join(".")
}

fn assert_within(started: std::time::Instant, seconds: u64, what: &str) {
    let elapsed = started.elapsed();
    assert!(elapsed.as_secs() < seconds, "{} took {:?}", what, elapsed);
}

// ── Shared fixture runners ─────────────────────────────────────────

/// Embed fixture files at compile time.
const PARSE_FIXTURES: &str = include_str!("../test-data/fixtures/parse.json");
const PARSE_ERROR_FIXTURES: &str = include_str!("../test-data/fixtures/parse-errors.json");
const SCHEMA_FIXTURES: &str = include_str!("../test-data/fixtures/schema.json");
const REF_FIXTURES: &str = include_str!("../test-data/fixtures/refs.json");
const SESSION_FIXTURES: &str = include_str!("../test-data/fixtures/session.json");

/// Read a fixture file. Some expected trees are nested deeper than serde_json's
/// default recursion limit.
fn load_fixtures(text: &str) -> Vec<serde_json::Value> {
    let mut de = serde_json::Deserializer::from_str(text);
    de.disable_recursion_limit();
    de.into_iter::<Vec<serde_json::Value>>().next().unwrap().unwrap()
}

/// Convert a serde_json::Value (fixture "expected" format) to a MOTLYNode.
/// Uses from_wire to handle {"$date": "..."} in expected values.
fn fixture_expected_to_value(expected: &serde_json::Value) -> MOTLYNode {
    let json_str = serde_json::to_string(expected).unwrap();
    crate::from_json::from_wire(&json_str).unwrap()
}

/// A fixture `input`: one string, or one string per parse.
fn fixture_inputs(name: &str, input: &serde_json::Value) -> Vec<String> {
    if let Some(input_str) = input.as_str() {
        vec![input_str.to_string()]
    } else if let Some(input_arr) = input.as_array() {
        input_arr.iter().map(|v| v.as_str().unwrap().to_string()).collect()
    } else {
        panic!("Fixture '{}': input must be a string or array", name);
    }
}

fn describe_error(code: &str, parse_id: u32, begin: (usize, usize), end: Option<(usize, usize)>) -> String {
    let end = end.map_or(String::new(), |(line, column)| format!("-{}:{}", line, column));
    format!("{} parse {} at {}:{}{}", code, parse_id, begin.0, begin.1, end)
}

#[test]
fn test_fixture_parse() {
    let fixtures = load_fixtures(PARSE_FIXTURES);

    for fixture in &fixtures {
        let name = fixture["name"].as_str().unwrap();
        let expected = fixture.get("expected");
        let expect_errors = fixture
            .get("expectErrors")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let inputs = fixture_inputs(name, &fixture["input"]);
        let input_refs: Vec<&str> = inputs.iter().map(|s| s.as_str()).collect();
        let (value, errors) = session_finish(&input_refs, SessionOptions::default());

        if expect_errors {
            assert!(
                !errors.is_empty(),
                "Fixture '{}': expected errors but got none",
                name
            );
            if expected.is_none() || expected == Some(&serde_json::Value::Null) {
                continue;
            }
            // expectErrors + expected: errors are non-fatal, check the tree too
        } else {
            assert!(
                errors.is_empty(),
                "Fixture '{}': unexpected errors: {:?}",
                name,
                errors
            );
        }

        if let Some(expected) = expected {
            if !expected.is_null() {
                let expected_value = fixture_expected_to_value(expected);
                let mut stripped = value.clone();
                strip_locations(&mut stripped);
                assert_eq!(
                    stripped, expected_value,
                    "Fixture '{}': value mismatch\n  Got:      {:?}\n  Expected: {:?}",
                    name, stripped, expected_value
                );
            }
        }
    }
}

#[test]
fn test_fixture_parse_errors() {
    let fixtures = load_fixtures(PARSE_ERROR_FIXTURES);

    for fixture in &fixtures {
        let name = fixture["name"].as_str().unwrap();
        let input = fixture["input"].as_str().unwrap();

        assert!(
            parser::parse(input, 0).is_err(),
            "Fixture '{}': expected parse errors for input '{}'",
            name,
            input
        );
    }
}

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_fixture_schema() {
    let fixtures = load_fixtures(SCHEMA_FIXTURES);

    for fixture in &fixtures {
        let name = fixture["name"].as_str().unwrap();
        let schema_input = fixture["schema"].as_str().unwrap();
        let tag_input = fixture["input"].as_str().unwrap();
        let expected_errors = fixture["expectedErrors"].as_array().unwrap();

        let schema = parse_with_defaults(schema_input, MOTLYNode::new(), 0);
        assert!(
            schema.errors.is_empty(),
            "Fixture '{}': schema parse errors: {:?}",
            name,
            schema.errors
        );

        let tag = parse_with_defaults(tag_input, MOTLYNode::new(), 0);
        assert!(
            tag.errors.is_empty(),
            "Fixture '{}': tag parse errors: {:?}",
            name,
            tag.errors
        );

        let errors = validate_schema(&tag.value, &schema.value);

        assert_eq!(
            errors.len(),
            expected_errors.len(),
            "Fixture '{}': error count mismatch — got {} [{}], expected {}",
            name,
            errors.len(),
            errors
                .iter()
                .map(|e| format!("{} at /{}", e.code, e.path.join("/")))
                .collect::<Vec<_>>()
                .join(", "),
            expected_errors.len()
        );

        // Sort both by (code, path) for stable comparison
        let mut actual: Vec<_> = errors
            .iter()
            .map(|e| (e.code.to_string(), e.path.clone()))
            .collect();
        actual.sort();
        let mut expected: Vec<_> = expected_errors
            .iter()
            .map(|e| {
                let code = e["code"].as_str().unwrap().to_string();
                let path: Vec<String> = e
                    .get("path")
                    .and_then(|p| p.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|v| v.as_str().unwrap().to_string())
                            .collect()
                    })
                    .unwrap_or_default();
                (code, path)
            })
            .collect();
        expected.sort();

        for (i, (actual_entry, expected_entry)) in actual.iter().zip(expected.iter()).enumerate() {
            assert_eq!(
                actual_entry.0, expected_entry.0,
                "Fixture '{}': error code mismatch at sorted index {}: got '{}', expected '{}'",
                name, i, actual_entry.0, expected_entry.0
            );
            if !expected_entry.1.is_empty() {
                assert_eq!(
                    actual_entry.1, expected_entry.1,
                    "Fixture '{}': error path mismatch at sorted index {} (code '{}'): got {:?}, expected {:?}",
                    name, i, actual_entry.0, actual_entry.1, expected_entry.1
                );
            }
        }
    }
}

#[test]
fn test_fixture_refs() {
    let fixtures = load_fixtures(REF_FIXTURES);
    let mut failures = Vec::new();

    for fixture in &fixtures {
        let name = fixture["name"].as_str().unwrap();
        let inputs = fixture_inputs(name, &fixture["input"]);
        let input_refs: Vec<&str> = inputs.iter().map(|s| s.as_str()).collect();

        let mut options = SessionOptions::default();
        if let Some(fixture_options) = fixture.get("options") {
            if let Some(disable) = fixture_options.get("disableReferences") {
                options.disable_references = disable.as_bool().unwrap();
            }
            if let Some(limit) = fixture_options.get("copyLimit") {
                options.copy_limit = limit.as_u64().unwrap() as usize;
            }
        }

        let (value, errors) = run_stripped(&input_refs, options);

        let expected_errors = fixture["expectedErrors"].as_array().unwrap();
        let number = |e: &serde_json::Value, key: &str| e.get(key).map(|v| v.as_u64().unwrap() as usize);
        let expected_errors: Vec<String> = expected_errors
            .iter()
            .map(|e| {
                let end = number(e, "endLine").zip(number(e, "endColumn"));
                describe_error(
                    e["code"].as_str().unwrap(),
                    number(e, "parseId").unwrap() as u32,
                    (number(e, "line").unwrap(), number(e, "column").unwrap()),
                    end,
                )
            })
            .collect();
        // Compare `end` only where the fixture gives it.
        let ends_given: Vec<bool> = fixture["expectedErrors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e.get("endLine").is_some())
            .collect();
        let actual_errors: Vec<String> = errors
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let end = ends_given.get(i).copied().unwrap_or(false).then_some((e.end.line, e.end.column));
                describe_error(e.code.as_str(), e.parse_id, (e.begin.line, e.begin.column), end)
            })
            .collect();
        if actual_errors != expected_errors {
            failures.push(format!(
                "'{}': errors\n    got:      {:?}\n    expected: {:?}",
                name, actual_errors, expected_errors
            ));
        }

        if let Some(expected) = fixture.get("expected") {
            let expected_value = fixture_expected_to_value(expected);
            if value != expected_value {
                failures.push(format!(
                    "'{}': value\n    got:      {}\n    expected: {}",
                    name,
                    value.to_json(),
                    expected_value.to_json()
                ));
            }
        }
    }

    assert!(failures.is_empty(), "{} refs fixture failures:\n  {}", failures.len(), failures.join("\n  "));
}

#[test]
fn test_fixture_session() {
    let fixtures = load_fixtures(SESSION_FIXTURES);

    for fixture in &fixtures {
        let name = fixture["name"].as_str().unwrap();
        let steps = fixture["steps"].as_array().unwrap();

        let mut inputs: Vec<String> = Vec::new();
        let mut value: Option<MOTLYNode> = None;

        for step in steps {
            let action = step["action"].as_str().unwrap();

            match action {
                "parse" => {
                    let input = step["input"].as_str().unwrap();
                    let expect_errors = step.get("expectErrors").and_then(|v| v.as_bool()).unwrap_or(false);
                    match parser::parse(input, 0) {
                        Ok(_) => {
                            assert!(
                                !expect_errors,
                                "Fixture '{}': expected parse errors for '{}'",
                                name, input
                            );
                            inputs.push(input.to_string());
                        }
                        Err(err) => assert!(
                            expect_errors,
                            "Fixture '{}': unexpected parse errors for '{}': {:?}",
                            name, input, err
                        ),
                    }
                }
                "parseSchema" => {
                    let input = step["input"].as_str().unwrap();
                    let result = parse_schema(input, 0);
                    assert!(
                        result.errors.is_empty(),
                        "Fixture '{}': schema parse errors: {:?}",
                        name,
                        result.errors
                    );
                }
                "finish" => {
                    let input_refs: Vec<&str> = inputs.iter().map(|s| s.as_str()).collect();
                    let (root, errors) = session_finish(&input_refs, SessionOptions::default());
                    value = Some(root);

                    if let Some(expected_errors) = step.get("expectedErrors").and_then(|v| v.as_array()) {
                        let expected_codes: Vec<&str> = {
                            let mut codes: Vec<&str> = expected_errors.iter()
                                .map(|e| e["code"].as_str().unwrap())
                                .collect();
                            codes.sort();
                            codes
                        };
                        let mut actual_codes: Vec<&str> = errors.iter()
                            .map(|e| e.code.as_str())
                            .collect();
                        actual_codes.sort();
                        assert_eq!(
                            actual_codes, expected_codes,
                            "Fixture '{}' (finish): error codes mismatch — got {:?}, expected {:?}",
                            name, actual_codes, expected_codes
                        );
                    } else {
                        assert!(
                            errors.is_empty(),
                            "Fixture '{}' (finish): unexpected errors: {:?}",
                            name, errors
                        );
                    }
                }
                "getValue" => {
                    assert!(value.is_some(), "Fixture '{}': getValue called before finish", name);
                    if let Some(expected) = step.get("expected") {
                        let expected_value = fixture_expected_to_value(expected);
                        let mut stripped = value.as_ref().unwrap().clone();
                        strip_locations(&mut stripped);
                        assert_eq!(
                            stripped, expected_value,
                            "Fixture '{}' (getValue): value mismatch",
                            name
                        );
                    }
                }
                "validateSchema" => {
                    // Schema validation not yet implemented in Rust — skip these steps
                }
                other => panic!("Fixture '{}': unknown action '{}'", name, other),
            }
        }
    }
}

// ── Error positions ────────────────────────────────────────────────

/// Begin and end of the syntax error in `input`, each as (line, column, offset).
fn syntax_error_span(input: &str) -> ((usize, usize, usize), (usize, usize, usize)) {
    let err = parser::parse(input, 0).unwrap_err();
    assert_eq!(err.code, ErrorCode::SyntaxError);
    (
        (err.begin.line, err.begin.column, err.begin.offset),
        (err.end.line, err.end.column, err.end.offset),
    )
}

#[test]
fn test_error_unclosed_bracket() {
    // A value is expected just past the `[`, where the input ends.
    assert_eq!(syntax_error_span("a = ["), ((0, 5, 5), (0, 5, 5)));
}

#[test]
fn test_error_unclosed_string() {
    // From the opening quote to the end of its line.
    assert_eq!(syntax_error_span("desc=\"forgot to close\n"), ((0, 5, 5), (0, 21, 21)));
}

#[test]
fn test_error_on_second_line() {
    assert_eq!(syntax_error_span("valid=1\ninvalid=["), ((1, 9, 17), (1, 9, 17)));
}

#[test]
fn test_error_span_covers_region() {
    // From the `[` that is never closed to the end of the input.
    assert_eq!(syntax_error_span("a = [b"), ((0, 4, 4), (0, 6, 6)));
}

#[test]
fn test_error_span_unclosed_string() {
    assert_eq!(syntax_error_span("x=\"unterminated\n"), ((0, 2, 2), (0, 15, 15)));
}

#[test]
fn test_error_inside_nested_block_on_a_later_line() {
    let (_, errors) = session_finish(
        &["a {\n  b {\n    c = 1\n      d := $nope\n  }\n}"],
        SessionOptions::default(),
    );
    expect_errors(&errors, &[("unresolved-reference", 3, 6)]);
}

#[test]
fn test_error_in_a_later_parse_is_relative_to_that_parse() {
    let (_, errors) = session_finish(
        &["a = 1\nb = 2\nc = 3", "x = 1\n  y = $nope"],
        SessionOptions::default(),
    );
    expect_errors(&errors, &[("unresolved-reference", 1, 2)]);
    assert_eq!(errors[0].begin.offset, 8);
}

#[test]
fn test_errors_carry_their_parse_id() {
    let (_, errors) = session_finish(&["a = 1", "b = [", "c = $nope"], SessionOptions::default());
    let ids: Vec<(ErrorCode, u32)> = errors.iter().map(|e| (e.code, e.parse_id)).collect();
    assert_eq!(ids, vec![(ErrorCode::SyntaxError, 1), (ErrorCode::UnresolvedReference, 2)]);
}

// ── Error messages ─────────────────────────────────────────────────

#[test]
fn test_messages_show_references_as_written() {
    let input = "x = $`a b`.`c.d`\ny = $`q\\`r\\\\s`.t\nz = [1]\nw = $z[99999999999999999999]\nv = $z[007]\nu = $`t\\tb\\u0001c`";
    let (_, errors) = session_finish(&[input], SessionOptions::default());
    let messages: Vec<&str> = errors.iter().map(|e| e.message.as_str()).collect();
    assert_eq!(
        messages,
        vec![
            "Reference \"$`a b`.`c.d`\" could not be resolved",
            "Reference \"$`q\\`r\\\\s`.t\" could not be resolved",
            "Reference \"$z[99999999999999999999]\" could not be resolved",
            "Reference \"$z[007]\" could not be resolved",
            "Reference \"$`t\\tb\\u0001c`\" could not be resolved",
        ]
    );
    let options = SessionOptions { copy_limit: 0, ..SessionOptions::default() };
    let (_, errors) = session_finish(&["y { a = 1 }\nx := $y"], options);
    assert_eq!(errors[0].message, "Copying \"$y\" would exceed this session's copy limit of 0");
}

// ── Strings ────────────────────────────────────────────────────────

#[test]
fn test_string_escape_of_a_surrogate_pair() {
    let (value, errors) = run_stripped(&["x = \"\\ud83d\\ude00!\""], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    assert_eq!(value, fixture_expected_to_value(&serde_json::json!({"properties": {"x": {"eq": "😀!"}}})));
    let (_, errors) = run_stripped(&["x = \"\\ud83d\""], SessionOptions::default());
    expect_errors(&errors, &[("tag-parse-syntax-error", 0, 6)]);
}

// ── JSON Serialization Tests (implementation-specific) ─────────────

#[test]
fn test_json_simple() {
    let json = parse_with_defaults("name=hello", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["properties"]["name"]["eq"], "hello");
}

#[test]
fn test_json_deleted() {
    let json = parse_with_defaults("-gone", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["properties"]["gone"]["deleted"], true);
}

#[test]
fn test_json_array() {
    let json = parse_with_defaults("items=[a, b]", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    let items = &v["properties"]["items"];
    assert!(items["eq"].is_array());
    assert_eq!(items["eq"][0]["eq"], "a");
    assert_eq!(items["eq"][1]["eq"], "b");
}

#[test]
fn test_json_number() {
    let json = parse_with_defaults("count=42", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["properties"]["count"]["eq"], 42.0);
}

#[test]
fn test_json_boolean() {
    let json = parse_with_defaults("active=@true", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["properties"]["active"]["eq"], true);
}

#[test]
fn test_json_date() {
    let json = parse_with_defaults("created=@2024-01-15", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["properties"]["created"]["eq"], "2024-01-15");
}

#[test]
fn test_json_nested() {
    let json = parse_with_defaults("a { b { c=1 } }", MOTLYNode::new(), 0)
        .value
        .to_json();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(
        v["properties"]["a"]["properties"]["b"]["properties"]["c"]["eq"],
        1.0
    );
}

#[test]
fn test_json_non_finite_numbers_are_null() {
    let value = parse_with_defaults("big = 1e999  small = -1e999", MOTLYNode::new(), 0).value;
    let expected = serde_json::json!({"properties": {"big": {"eq": null}, "small": {"eq": null}}});
    let json: serde_json::Value = serde_json::from_str(&value.to_json()).unwrap();
    assert_eq!(json, expected);
    let wire: serde_json::Value = serde_json::from_str(&crate::json::to_wire(&value)).unwrap();
    assert_eq!(wire["properties"]["big"]["eq"], serde_json::Value::Null);
}

// ── K8s deployment: real-world schema validation ───────────────────

#[test]
fn test_k8s_schema_parses() {
    let schema_src = include_str!("../test-data/k8s-deployment-schema.motly");
    let result = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    assert!(
        result.errors.is_empty(),
        "K8s schema failed to parse: {:?}",
        result.errors
    );
}

#[test]
fn test_k8s_sample_parses() {
    let sample_src = include_str!("../test-data/k8s-deployment-sample.motly");
    let result = parse_with_defaults(sample_src, MOTLYNode::new(), 0);
    assert!(
        result.errors.is_empty(),
        "K8s sample failed to parse: {:?}",
        result.errors
    );
}

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_k8s_sample_validates_against_schema() {
    let schema_src = include_str!("../test-data/k8s-deployment-schema.motly");
    let sample_src = include_str!("../test-data/k8s-deployment-sample.motly");
    let schema = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    let sample = parse_with_defaults(sample_src, MOTLYNode::new(), 0);
    assert!(schema.errors.is_empty());
    assert!(sample.errors.is_empty());
    let errors = validate_schema(&sample.value, &schema.value);
    assert!(
        errors.is_empty(),
        "K8s sample failed to validate against schema ({} errors):\n{}",
        errors.len(),
        errors
            .iter()
            .map(|e| format!("  [{}] {} at /{}", e.code, e.message, e.path.join("/")))
            .collect::<Vec<_>>()
            .join("\n")
    );
}

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_k8s_missing_required_fields() {
    let schema_src = include_str!("../test-data/k8s-deployment-schema.motly");
    let schema = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    assert!(schema.errors.is_empty());
    let tag = parse_with_defaults("apiVersion=\"apps/v1\"", MOTLYNode::new(), 0);
    let errors = validate_schema(&tag.value, &schema.value);
    assert!(errors
        .iter()
        .any(|e| e.code == "missing-required" && e.path == vec!["kind"]));
    assert!(errors
        .iter()
        .any(|e| e.code == "missing-required" && e.path == vec!["metadata"]));
    assert!(errors
        .iter()
        .any(|e| e.code == "missing-required" && e.path == vec!["spec"]));
}

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_k8s_wrong_kind_enum() {
    let schema_src = include_str!("../test-data/k8s-deployment-schema.motly");
    let schema = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    assert!(schema.errors.is_empty());
    let tag = parse_with_defaults(
        "apiVersion=\"apps/v1\" kind=CronJob metadata { name=test } spec { selector { matchLabels { app=test } } template { metadata { name=test } spec { containers=[{name=x image=\"img:v1\"}] } } }",
        MOTLYNode::new(),
        0,
    );
    assert!(tag.errors.is_empty());
    let errors = validate_schema(&tag.value, &schema.value);
    assert!(
        errors
            .iter()
            .any(|e| e.code == "invalid-enum-value" && e.path == vec!["kind"]),
        "Expected invalid-enum-value for kind, got: {:?}",
        errors
    );
}

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_k8s_bad_image_pattern() {
    let schema_src = include_str!("../test-data/k8s-deployment-schema.motly");
    let schema = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    assert!(schema.errors.is_empty());
    let tag = parse_with_defaults(
        "apiVersion=\"apps/v1\" kind=Deployment metadata { name=test } spec { selector { matchLabels { app=test } } template { metadata { name=test } spec { containers=[{name=x image=oopsnotag}] } } }",
        MOTLYNode::new(),
        0,
    );
    assert!(tag.errors.is_empty());
    let errors = validate_schema(&tag.value, &schema.value);
    assert!(
        errors.iter().any(|e| e.code == "pattern-mismatch"),
        "Expected pattern-mismatch for image, got: {:?}",
        errors
    );
}

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_k8s_bad_container_port_type() {
    let schema_src = include_str!("../test-data/k8s-deployment-schema.motly");
    let schema = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    assert!(schema.errors.is_empty());
    let tag = parse_with_defaults(
        "apiVersion=\"apps/v1\" kind=Deployment metadata { name=test } spec { selector { matchLabels { app=test } } template { metadata { name=test } spec { containers=[{name=x image=\"img:v1\" ports=[{containerPort=eighty}]}] } } }",
        MOTLYNode::new(),
        0,
    );
    assert!(tag.errors.is_empty());
    let errors = validate_schema(&tag.value, &schema.value);
    assert!(
        errors.iter().any(|e| e.code == "wrong-type"),
        "Expected wrong-type for containerPort, got: {:?}",
        errors
    );
}

// ── Meta-schema self-validation ────────────────────────────────────

#[test]
#[ignore = "schema validation not yet implemented in Rust"]
fn test_meta_schema_validates_itself() {
    let schema_src = include_str!("../test-data/motly-schema.motly");
    let schema = parse_with_defaults(schema_src, MOTLYNode::new(), 0);
    assert!(
        schema.errors.is_empty(),
        "Meta-schema failed to parse: {:?}",
        schema.errors
    );
    let errors = validate_schema(&schema.value, &schema.value);
    assert!(
        errors.is_empty(),
        "Meta-schema failed to validate against itself: {:?}",
        errors
    );
}

// ── Location tracking tests ────────────────────────────────────────

/// The location of the node at `path`.
fn prop_loc(node: &MOTLYNode, path: &[&str]) -> Option<MOTLYLocation> {
    node_at(node, path)?.location
}

fn span_of(location: Option<MOTLYLocation>) -> ((usize, usize), (usize, usize)) {
    let l = location.expect("a location");
    ((l.begin.line, l.begin.column), (l.end.line, l.end.column))
}

#[test]
fn test_loc_simple_node_gets_location() {
    let result = parse_with_defaults("a = 1", MOTLYNode::new(), 0);
    assert!(result.errors.is_empty());
    let l = prop_loc(&result.value, &["a"]).expect("a should have location");
    assert_eq!(l.parse_id, 0);
    assert_eq!(l.begin.line, 0);
    assert_eq!(l.begin.column, 0);
}

#[test]
fn test_loc_multiple_nodes() {
    let result = parse_with_defaults("a = 1\nb = 2", MOTLYNode::new(), 0);
    assert!(result.errors.is_empty());
    let la = prop_loc(&result.value, &["a"]).unwrap();
    let lb = prop_loc(&result.value, &["b"]).unwrap();
    assert_eq!(la.begin.line, 0);
    assert_eq!(la.begin.column, 0);
    assert_eq!(lb.begin.line, 1);
    assert_eq!(lb.begin.column, 0);
}

#[test]
fn test_loc_first_appearance_seteq() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a = 1", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("a = 2", node, 1);
    assert!(r2.errors.is_empty());
    let l = prop_loc(&r2.value, &["a"]).unwrap();
    assert_eq!(l.parse_id, 0, "location should be from first parse");
    // Value should be updated
    let a = r2.value.properties.as_ref().unwrap().get("a").unwrap();
    assert_eq!(a.eq, Some(EqValue::Scalar(Scalar::Number(2.0))));
}

#[test]
fn test_loc_first_appearance_update_properties() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a { b = 1 }", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("a { c = 2 }", node, 1);
    assert!(r2.errors.is_empty());
    let l = prop_loc(&r2.value, &["a"]).unwrap();
    assert_eq!(l.parse_id, 0, "location should be from first parse");
}

#[test]
fn test_loc_first_appearance_replace_properties() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a = 1", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("a: { b = 2 }", node, 1);
    assert!(r2.errors.is_empty());
    let l = prop_loc(&r2.value, &["a"]).unwrap();
    assert_eq!(l.parse_id, 0, "location should be from first parse");
}

#[test]
fn test_loc_assign_both_replaces_location() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a = 1", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("a := 2", node, 1);
    assert!(r2.errors.is_empty());
    let l = prop_loc(&r2.value, &["a"]).unwrap();
    assert_eq!(l.parse_id, 1, ":= should set new location");
}

#[test]
fn test_loc_assign_both_copy_replaces_location() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a = 1 { x = 10 }", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("b := $a", node, 1);
    assert!(r2.errors.is_empty());
    let la = prop_loc(&r2.value, &["a"]).unwrap();
    let lb = prop_loc(&r2.value, &["b"]).unwrap();
    assert_eq!(la.parse_id, 0);
    assert_eq!(lb.parse_id, 1, "copied node should have new location");
}

#[test]
fn test_loc_nested_properties() {
    let result = parse_with_defaults("a { b = 1\n  c = 2 }", MOTLYNode::new(), 0);
    assert!(result.errors.is_empty());
    let la = prop_loc(&result.value, &["a"]).unwrap();
    let lb = prop_loc(&result.value, &["a", "b"]).unwrap();
    let lc = prop_loc(&result.value, &["a", "c"]).unwrap();
    assert!(la.begin.line == 0);
    assert!(lb != lc, "b and c should have different locations");
}

#[test]
fn test_loc_intermediate_path_nodes() {
    let result = parse_with_defaults("a.b.c = 1", MOTLYNode::new(), 0);
    assert!(result.errors.is_empty());
    let la = prop_loc(&result.value, &["a"]).unwrap();
    let lb = prop_loc(&result.value, &["a", "b"]).unwrap();
    let lc = prop_loc(&result.value, &["a", "b", "c"]).unwrap();
    assert_eq!(la.parse_id, 0);
    assert_eq!(lb.parse_id, 0);
    assert_eq!(lc.parse_id, 0);
}

#[test]
fn test_loc_deletion_sets_location() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a = 1", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("-a", node, 1);
    assert!(r2.errors.is_empty());
    let l = prop_loc(&r2.value, &["a"]).unwrap();
    assert_eq!(l.parse_id, 1, "deleted node should have new location");
    assert!(r2.value.properties.as_ref().unwrap().get("a").unwrap().deleted);
}

#[test]
fn test_loc_span_covers_statement() {
    let result = parse_with_defaults("a = 100", MOTLYNode::new(), 0);
    assert!(result.errors.is_empty());
    let l = prop_loc(&result.value, &["a"]).unwrap();
    assert_eq!((l.begin.offset, l.end.offset), (0, 7));
}

#[test]
fn test_loc_define_bare_mention() {
    let mut node = MOTLYNode::new();
    let r1 = parse_with_defaults("a", node, 0);
    assert!(r1.errors.is_empty());
    node = r1.value;
    let r2 = parse_with_defaults("a = 1", node, 1);
    assert!(r2.errors.is_empty());
    let l = prop_loc(&r2.value, &["a"]).unwrap();
    assert_eq!(l.parse_id, 0, "bare define should set location");
}

#[test]
fn test_loc_session_parse_ids() {
    let mut node = MOTLYNode::new();
    let r0 = parse_with_defaults("a = 1", node, 0);
    node = r0.value;
    let r1 = parse_with_defaults("b = 2", node, 1);
    node = r1.value;
    let r2 = parse_with_defaults("c = 3", node, 2);
    node = r2.value;
    assert_eq!(prop_loc(&node, &["a"]).unwrap().parse_id, 0);
    assert_eq!(prop_loc(&node, &["b"]).unwrap().parse_id, 1);
    assert_eq!(prop_loc(&node, &["c"]).unwrap().parse_id, 2);
}

#[test]
fn test_loc_copy_root_takes_the_statement_location() {
    let (value, errors) = session_finish(&["y { a = 1 }\nx := $y"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let x = prop_loc(&value, &["x"]).unwrap();
    assert_eq!((x.begin.line, x.begin.column, x.begin.offset), (1, 0, 12));
    assert_eq!((x.end.line, x.end.column, x.end.offset), (1, 7, 19));
    let xa = prop_loc(&value, &["x", "a"]).unwrap();
    assert_eq!((xa.begin.line, xa.begin.column, xa.begin.offset), (0, 4, 4));
    assert_eq!(Some(xa), prop_loc(&value, &["y", "a"]));
}

#[test]
fn test_loc_include_roots_take_the_include_location() {
    let (value, errors) =
        session_finish(&["y { a { b = 1 } }\nx { $y }"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let xa = prop_loc(&value, &["x", "a"]).unwrap();
    assert_eq!((xa.begin.line, xa.begin.column, xa.begin.offset), (1, 4, 22));
    assert_eq!((xa.end.line, xa.end.column, xa.end.offset), (1, 6, 24));
    let xab = prop_loc(&value, &["x", "a", "b"]).unwrap();
    assert_eq!((xab.begin.line, xab.begin.column), (0, 8));
    assert_eq!(Some(xab), prop_loc(&value, &["y", "a", "b"]));
}

#[test]
fn test_loc_copied_array_element_takes_the_element_location() {
    let (value, errors) =
        session_finish(&["y { a { b = 1 } }\nc = [k, $y]"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let c = value.properties.as_ref().unwrap().get("c").unwrap();
    let Some(EqValue::Array(elements)) = &c.eq else { panic!("c should hold an array") };
    let first = elements[0].location.unwrap();
    assert_eq!((first.begin.line, first.begin.column, first.begin.offset), (1, 5, 23));
    let second = elements[1].location.unwrap();
    assert_eq!((second.begin.line, second.begin.column, second.begin.offset), (1, 8, 26));
    assert_eq!(prop_loc(&elements[1], &["a"]), prop_loc(&value, &["y", "a"]));
    assert_eq!(prop_loc(&elements[1], &["a", "b"]), prop_loc(&value, &["y", "a", "b"]));
}

#[test]
fn test_loc_value_copy_keeps_an_existing_location() {
    let (value, errors) =
        session_finish(&["x { k = 1 }\ny = 5\nx = $y\nz = $y"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let x = prop_loc(&value, &["x"]).unwrap();
    assert_eq!((x.begin.line, x.begin.column), (0, 0));
    let x_node = value.properties.as_ref().unwrap().get("x").unwrap();
    assert_eq!(x_node.eq, Some(EqValue::Scalar(Scalar::Number(5.0))));
    let z = prop_loc(&value, &["z"]).unwrap();
    assert_eq!((z.begin.line, z.begin.column), (3, 0));
}

#[test]
fn test_loc_columns_count_characters() {
    let (value, errors) = session_finish(&["äö = 1  b = 2\n  ü = 3"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let b = prop_loc(&value, &["b"]).unwrap();
    assert_eq!((b.begin.line, b.begin.column, b.begin.offset), (0, 8, 10));
    let u = prop_loc(&value, &["ü"]).unwrap();
    assert_eq!((u.begin.line, u.begin.column, u.begin.offset), (1, 2, 18));
}

#[test]
fn test_loc_include_merge_keeps_existing_locations() {
    let input = "y { a { p = 1  q { r = 1 } }  b = 2 }\nx { a { p = 0 } }\nx { $y }";
    let (value, errors) = session_finish(&[input], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    assert_eq!(span_of(prop_loc(&value, &["x", "a"])), ((1, 4), (1, 15)));
    assert_eq!(span_of(prop_loc(&value, &["x", "a", "p"])), ((1, 8), (1, 13)));
    assert_eq!(node_at(&value, &["x", "a", "p"]).unwrap().eq, Some(EqValue::Scalar(Scalar::Number(1.0))));
    assert_eq!(span_of(prop_loc(&value, &["x", "a", "q"])), ((2, 4), (2, 6)));
    assert_eq!(span_of(prop_loc(&value, &["x", "b"])), ((2, 4), (2, 6)));
    assert_eq!(prop_loc(&value, &["x", "a", "q", "r"]), prop_loc(&value, &["y", "a", "q", "r"]));
    assert_eq!(span_of(prop_loc(&value, &["x", "a", "q", "r"])), ((0, 19), (0, 24)));
}

// ── Where locations end ────────────────────────────────────────────

#[test]
fn test_loc_end_stops_before_trailing_space_and_comments() {
    let input = "a = 1   # c\n\nb { k = 2 }  \n  c\n-d   # gone\ny = 1\nx := $y {\n  m = 1\n}  # after";
    let (value, errors) = session_finish(&[input], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    assert_eq!(span_of(prop_loc(&value, &["a"])), ((0, 0), (0, 5)));
    assert_eq!(span_of(prop_loc(&value, &["b"])), ((2, 0), (2, 11)));
    assert_eq!(span_of(prop_loc(&value, &["b", "k"])), ((2, 4), (2, 9)));
    assert_eq!(span_of(prop_loc(&value, &["c"])), ((3, 2), (3, 3)));
    assert_eq!(span_of(prop_loc(&value, &["d"])), ((4, 0), (4, 2)));
    assert_eq!(span_of(prop_loc(&value, &["x"])), ((6, 0), (8, 1)));
}

#[test]
fn test_loc_end_of_array_elements() {
    let (value, errors) = session_finish(&["x = [ a  , b { p = 1 }  ]  # c"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let x = node_at(&value, &["x"]).unwrap();
    assert_eq!(span_of(x.location), ((0, 0), (0, 25)));
    let Some(EqValue::Array(elements)) = &x.eq else { panic!("x should hold an array") };
    assert_eq!(span_of(elements[0].location), ((0, 6), (0, 7)));
    assert_eq!(span_of(elements[1].location), ((0, 11), (0, 22)));
}

// ── Size ───────────────────────────────────────────────────────────

#[test]
fn test_size_one_long_line() {
    let mut input = String::new();
    let mut n = 0;
    while input.len() < 1_000_000 {
        input.push_str(&format!("k{}=v ", n));
        n += 1;
    }
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 10, "one 1 MB line");
    assert!(errors.is_empty());
    assert_eq!(value.properties.as_ref().unwrap().len(), n);
    let last = prop_loc(&value, &[&format!("k{}", n - 1)]).unwrap();
    assert_eq!(last.begin.line, 0);
    assert_eq!(last.begin.offset, input.len() - format!("k{}=v ", n - 1).len());
    assert_eq!(last.begin.column, last.begin.offset);
}

#[test]
fn test_size_one_statement_per_line() {
    let mut input = String::new();
    let mut n = 0;
    while input.len() < 1_000_000 {
        input.push_str(&format!("k{}=v\n", n));
        n += 1;
    }
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 10, "1 MB of lines");
    assert!(errors.is_empty());
    assert_eq!(value.properties.as_ref().unwrap().len(), n);
    let last = prop_loc(&value, &[&format!("k{}", n - 1)]).unwrap();
    assert_eq!((last.begin.line, last.begin.column), (n - 1, 0));
}

#[test]
fn test_size_many_lines_of_one_name() {
    let input = "a\n".repeat(300_000);
    let started = std::time::Instant::now();
    let (value, errors) = run_stripped(&[&input], SessionOptions::default());
    assert_within(started, 10, "300,000 lines");
    assert!(errors.is_empty());
    assert_eq!(value, fixture_expected_to_value(&serde_json::json!({"properties": {"a": {}}})));
}

#[test]
fn test_size_one_large_array() {
    let numbers: Vec<String> = (0..100_000).map(|i| i.to_string()).collect();
    let input = format!("x = [{}]", numbers.join(", "));
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 10, "an array of 100,000 numbers");
    assert!(errors.is_empty());
    let x = value.properties.as_ref().unwrap().get("x").unwrap();
    let Some(EqValue::Array(elements)) = &x.eq else { panic!("x should hold an array") };
    assert_eq!(elements.len(), 100_000);
    assert_eq!(elements[99_999].eq, Some(EqValue::Scalar(Scalar::Number(99_999.0))));
}

// ── Statements inside blocks cost what they cost at the top level ───

#[test]
fn test_size_statements_in_a_block_with_a_long_name() {
    let name = "n".repeat(1_000_000);
    let input = format!("{} {{\n{}}}", name, "w\n".repeat(250_000));
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 2, "250,000 statements in a block with a 1 MB name");
    assert!(errors.is_empty());
    assert!(node_at(&value, &[&name, "w"]).is_some());
}

#[test]
fn test_size_statements_in_a_deep_block() {
    let input = format!("{}{}{}", "a{".repeat(99), "w ".repeat(1_000_000), "}".repeat(99));
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 2, "1,000,000 statements 99 levels deep");
    assert!(errors.is_empty());
    let mut path = vec!["a"; 99];
    path.push("w");
    assert!(node_at(&value, &path).is_some());
}

#[test]
fn test_size_references_in_a_block_with_a_long_name() {
    let name = "n".repeat(1_000_000);
    let input = format!(
        "v = 1\n{} {{\nk = 2\n{}}}",
        name,
        "x = $^.v\na.x = $^.k\ny = $v\n".repeat(250_000 / 3 + 1)
    );
    let started = std::time::Instant::now();
    let (value, errors) = run_stripped(&[&input], SessionOptions::default());
    assert_within(started, 2, "250,000 references in a block with a 1 MB name");
    assert!(errors.is_empty(), "{:?}", &errors[..1]);
    let block = node_at(&value, &[&name]).unwrap();
    let expected = serde_json::json!({"properties": {
        "k": {"eq": 2},
        "x": {"eq": 1},
        "a": {"properties": {"x": {"eq": 2}}},
        "y": {"eq": 1}
    }});
    assert_eq!(*block, fixture_expected_to_value(&expected));
}

// ── Depth ──────────────────────────────────────────────────────────

/// Run `f` on a thread with a small stack, so a test proves recursion is bounded by
/// the depth limit rather than by the size of the default stack. 1 MiB holds 100
/// levels of every recursion in an unoptimized build with room to spare; 20,000
/// levels would need far more.
fn on_small_stack<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(1024 * 1024)
        .spawn(f)
        .unwrap()
        .join()
        .unwrap()
}

#[test]
fn test_depth_deeply_nested_blocks() {
    let errors = on_small_stack(|| {
        let input = format!("{}{}", "a{".repeat(20_000), "}".repeat(20_000));
        session_finish(&[&input], SessionOptions::default()).1
    });
    expect_errors(&errors, &[("nesting-too-deep", 0, 201)]);
}

#[test]
fn test_depth_deeply_nested_arrays() {
    let errors = on_small_stack(|| {
        let input = format!("x={}{}", "[".repeat(20_000), "]".repeat(20_000));
        session_finish(&[&input], SessionOptions::default()).1
    });
    expect_errors(&errors, &[("nesting-too-deep", 0, 102)]);
}

#[test]
fn test_depth_long_dotted_path() {
    let (value, errors) = on_small_stack(|| {
        let input = format!("{} = 1", dotted(20_000));
        session_finish(&[&input], SessionOptions::default())
    });
    expect_errors(&errors, &[("nesting-too-deep", 0, 0)]);
    assert_eq!(value, MOTLYNode::new());
}

#[test]
fn test_depth_limit_trees_fit_a_small_stack() {
    on_small_stack(|| {
        let blocks = format!("b{}{}", "{a".repeat(99), "}".repeat(99));
        let arrays = format!("r={}{}", "[".repeat(99), "]".repeat(99));
        let input = format!("{} = 1\n{}\n{}\ncopy := $a\nall := $^", dotted(100), blocks, arrays);
        let (value, errors) = session_finish(&[&input], SessionOptions::default());
        // `$^` from the root climbs above it; everything else fits.
        expect_errors(&errors, &[("unresolved-reference", 4, 0)]);
        let deepest = vec!["a"; 99];
        let mut copy_path = vec!["copy"];
        copy_path.extend(&deepest);
        assert_eq!(node_at(&value, &copy_path).unwrap().eq, Some(EqValue::Scalar(Scalar::Number(1.0))));
        let wire = crate::json::to_wire(&value);
        let back = crate::from_json::from_wire(&wire).unwrap();
        assert_eq!(back, value);
        value.to_json_pretty();
        drop(back);
        drop(value);
    });
}

#[test]
fn test_depth_from_json_refuses_deeper_trees() {
    let json = format!("{}{{}}{}", "{\"properties\":{\"a\":".repeat(20_000), "}}".repeat(20_000));
    let result = on_small_stack(move || crate::from_json::from_json(&json).map(|_| ()));
    assert!(result.is_err());
}

#[test]
fn test_depth_nested_value_blocks() {
    let (value, errors) = on_small_stack(|| {
        let input = format!("{}{}", "a=1{".repeat(100), "}".repeat(100));
        session_finish(&[&input], SessionOptions::default())
    });
    assert!(errors.is_empty(), "{:?}", errors);
    let deepest = node_at(&value, &vec!["a"; 100]).unwrap();
    assert_eq!(deepest.eq, Some(EqValue::Scalar(Scalar::Number(1.0))));

    let errors = on_small_stack(|| {
        let input = format!("{}{}", "a=1{".repeat(20_000), "}".repeat(20_000));
        session_finish(&[&input], SessionOptions::default()).1
    });
    expect_errors(&errors, &[("nesting-too-deep", 0, 403)]);
}

// ── Copying ────────────────────────────────────────────────────────

fn count_nodes(node: &MOTLYNode) -> usize {
    let elements = match &node.eq {
        Some(EqValue::Array(elements)) => elements.iter().map(count_nodes).sum(),
        _ => 0,
    };
    let properties: usize = node.properties.iter().flatten().map(|(_, child)| count_nodes(child)).sum();
    1 + elements + properties
}

#[test]
fn test_copy_growth_stops_at_the_limit() {
    let input = format!("a{{k=1}} {}", "a{l:=$a r:=$a} ".repeat(30));
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 10, "copy growth");
    assert!(errors.iter().any(|e| e.code == ErrorCode::CopyLimitExceeded));
    assert!(errors.iter().all(|e| e.code == ErrorCode::CopyLimitExceeded));
    // Below the root, only `a` and `k` were written literally.
    assert!(count_nodes(&value) - 1 <= crate::DEFAULT_COPY_LIMIT + 2);
}

/// `y` with 50,000 properties, then 50,000 statements in a block whose node is at
/// `block_depth`, each `x := $y`.
fn wide_source_and_many_copies(block_depth: usize) -> String {
    let properties: String = (0..50_000).map(|i| format!("p{} = 1\n", i)).collect();
    let copies = "x := $y\n".repeat(50_000);
    if block_depth == 0 {
        format!("y {{\n{}}}\n{}", properties, copies)
    } else {
        format!("y {{\n{}}}\n{} {{\n{}}}", properties, dotted(block_depth), copies)
    }
}

#[test]
fn test_copy_refused_copies_of_a_wide_node_are_cheap() {
    let input = wide_source_and_many_copies(0);
    let options = SessionOptions { copy_limit: 10, ..SessionOptions::default() };
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], options);
    assert_within(started, 10, "50,000 refused copies");
    assert_eq!(errors.len(), 50_000);
    assert!(errors.iter().all(|e| e.code == ErrorCode::CopyLimitExceeded));
    assert_eq!((errors[0].begin.line, errors[49_999].begin.line), (50_002, 100_001));
    assert!(!value.properties.as_ref().unwrap().contains_key("x"));
}

#[test]
fn test_copy_copies_refused_for_depth_use_up_the_limit() {
    // Each copy costs 338,891: 50,001 nodes and 288,890 bytes of names `p0` to
    // `p49999`. It lands at depth 100 with height 1. The first is charged and refused
    // for depth, leaving 61,109, which no later copy fits.
    let input = wide_source_and_many_copies(99);
    let options = SessionOptions { copy_limit: 400_000, ..SessionOptions::default() };
    let started = std::time::Instant::now();
    let (_, errors) = session_finish(&[&input], options);
    assert_within(started, 10, "50,000 copies refused for depth, then for the limit");
    assert_eq!(errors.len(), 50_000);
    expect_errors(&errors[..1], &[("nesting-too-deep", 50_003, 0)]);
    assert!(errors[1..].iter().all(|e| e.code == ErrorCode::CopyLimitExceeded));
}

#[test]
fn test_copy_small_limit() {
    // `x := $y` costs 5 (three nodes, two one-byte names), the include 4 more.
    let options = SessionOptions { copy_limit: 5, ..SessionOptions::default() };
    let (value, errors) = run_stripped(&["y { a = 1  b = 2 }\nx := $y\nz { $y }"], options);
    expect_errors(&errors, &[("copy-limit-exceeded", 2, 4)]);
    let expected = serde_json::json!({"properties": {
        "y": {"properties": {"a": {"eq": 1}, "b": {"eq": 2}}},
        "x": {"properties": {"a": {"eq": 1}, "b": {"eq": 2}}},
        "z": {}
    }});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_copy_a_marker_after_live_entries_can_put_a_copy_over() {
    // The nodes `y`, `a` and `k` and the names `a` and `k` cost 5, and the marker `b`
    // a sixth.
    let input = "y { a { k = 1 }  b = 2 }\n-y.b\nx := $y";
    let options = SessionOptions { copy_limit: 5, ..SessionOptions::default() };
    let (_, errors) = run_stripped(&[input], options);
    expect_errors(&errors, &[("copy-limit-exceeded", 2, 0)]);

    let options = SessionOptions { copy_limit: 6, ..SessionOptions::default() };
    let (value, errors) = run_stripped(&[input], options);
    assert!(errors.is_empty(), "{:?}", errors);
    let expected = serde_json::json!({"properties": {"a": {"properties": {"k": {"eq": 1}}}}});
    assert_eq!(*node_at(&value, &["x"]).unwrap(), fixture_expected_to_value(&expected));
}

/// `y` with 50,000 properties that are then deleted (`y` on line 0, the deletions on
/// lines 1 to 50,000), then `statement` on each of the following `copies` lines.
fn deleted_wide_source(extra: &str, statement: &str, copies: usize) -> String {
    let properties: String = (0..50_000).map(|i| format!("p{} = 1  ", i)).collect();
    let deletions: String = (0..50_000).map(|i| format!("-y.p{}\n", i)).collect();
    format!("y {{ {}{} }}\n{}{}", properties, extra, deletions, format!("{}\n", statement).repeat(copies))
}

#[test]
fn test_copy_deleted_markers_are_paid_for() {
    // Each copy costs 50,006: `y`, 50,000 markers, and `live` (a node and a 4-byte
    // name). The first fits the default limit, the second does not and uses it up,
    // and the rest are refused.
    let input = deleted_wide_source("live = 1", "x := $y", 20_000);
    let started = std::time::Instant::now();
    let (value, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 10, "20,000 copies of a node full of deleted markers");
    assert_eq!(errors.len(), 19_999);
    assert!(errors.iter().all(|e| e.code == ErrorCode::CopyLimitExceeded));
    assert_eq!((errors[0].begin.line, errors[19_998].begin.line), (50_002, 70_000));
    let x = node_at(&value, &["x"]).unwrap();
    assert_eq!(x.properties.as_ref().unwrap().len(), 1);
}

#[test]
fn test_copy_value_of_a_node_with_only_deleted_markers_is_quick() {
    let input = deleted_wide_source("", "x = $y", 20_000);
    let started = std::time::Instant::now();
    let (_, errors) = session_finish(&[&input], SessionOptions::default());
    assert_within(started, 10, "20,000 value copies of a node full of deleted markers");
    assert_eq!(errors.len(), 20_000);
    assert!(errors.iter().all(|e| e.code == ErrorCode::ReferenceHasNoValue));
    assert_eq!((errors[0].begin.line, errors[19_999].begin.line), (50_001, 70_000));
}

// ── References disabled ────────────────────────────────────────────

#[test]
fn test_disabled_references_block_every_form() {
    let options = SessionOptions { disable_references: true, ..SessionOptions::default() };
    let (value, errors) = run_stripped(
        &["y = 1 { p = 2 }\na = $y\nb := $y\nc { $y }\nd = [$y]"],
        options,
    );
    expect_errors(
        &errors,
        &[
            ("ref-not-allowed", 1, 0),
            ("ref-not-allowed", 2, 0),
            ("ref-not-allowed", 3, 4),
            ("ref-not-allowed", 4, 5),
        ],
    );
    let expected = serde_json::json!({"properties": {
        "y": {"eq": 1, "properties": {"p": {"eq": 2}}},
        "c": {},
        "d": {"eq": [{}]}
    }});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_disabled_references_default_allows_them() {
    let (value, errors) = run_stripped(&["a = hello\nb = $a"], SessionOptions::default());
    assert!(errors.is_empty());
    let expected = serde_json::json!({"properties": {"a": {"eq": "hello"}, "b": {"eq": "hello"}}});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_schema_reference_is_not_allowed() {
    let mut result = parse_schema("REQUIRED { name = string }\nOPTIONAL { other := $REQUIRED }", 0);
    expect_errors(&result.errors, &[("ref-not-allowed", 1, 11)]);
    strip_locations(&mut result.value);
    let expected = serde_json::json!({"properties": {
        "REQUIRED": {"properties": {"name": {"eq": "string"}}},
        "OPTIONAL": {}
    }});
    assert_eq!(result.value, fixture_expected_to_value(&expected));
}

// ── Order of checks inside one statement ───────────────────────────

#[test]
fn test_order_unresolved_before_depth() {
    let (_, errors) = session_finish(&[&format!("{} = $nope", dotted(101))], SessionOptions::default());
    expect_errors(&errors, &[("unresolved-reference", 0, 0)]);
}

#[test]
fn test_order_no_value_before_depth() {
    let (_, errors) = session_finish(
        &[&format!("y {{ p = 1 }}\n{} = $y", dotted(101))],
        SessionOptions::default(),
    );
    expect_errors(&errors, &[("reference-has-no-value", 1, 0)]);
}

#[test]
fn test_order_limit_before_depth() {
    let options = SessionOptions { copy_limit: 0, ..SessionOptions::default() };
    let (_, errors) = session_finish(&[&format!("y {{ p {{ q = 1 }} }}\n{} := $y", dotted(99))], options);
    expect_errors(&errors, &[("copy-limit-exceeded", 1, 0)]);
}

#[test]
fn test_order_a_copy_refused_for_depth_is_still_charged() {
    // A copy of `y` costs 5: three nodes and two one-byte names.
    let options = SessionOptions { copy_limit: 6, ..SessionOptions::default() };
    let input = format!("y {{ p {{ q = 1 }} }}\n{} := $y\nz := $y\nw = 1\nv := $w", dotted(99));
    let (value, errors) = run_stripped(&[&input], options);
    expect_errors(
        &errors,
        &[("nesting-too-deep", 1, 0), ("copy-limit-exceeded", 2, 0), ("copy-limit-exceeded", 4, 0)],
    );
    let expected = serde_json::json!({"properties": {
        "y": {"properties": {"p": {"properties": {"q": {"eq": 1}}}}},
        "w": {"eq": 1}
    }});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_order_a_scalar_value_copy_is_free_after_the_limit_is_used_up() {
    let options = SessionOptions { copy_limit: 1, ..SessionOptions::default() };
    let (value, errors) = run_stripped(&["y { a = 1 }\nx := $y\nw = 5\nv = $w"], options);
    expect_errors(&errors, &[("copy-limit-exceeded", 1, 0)]);
    let expected = serde_json::json!({"properties": {
        "y": {"properties": {"a": {"eq": 1}}},
        "w": {"eq": 5},
        "v": {"eq": 5}
    }});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_order_array_too_deep_evaluates_no_element() {
    let options = SessionOptions { copy_limit: 1, ..SessionOptions::default() };
    let input = format!("y = 1\n{} = [[$y, $nope]]\nz := $y", dotted(99));
    let (value, errors) = run_stripped(&[&input], options);
    expect_errors(&errors, &[("nesting-too-deep", 1, 0)]);
    let expected = serde_json::json!({"properties": {"y": {"eq": 1}, "z": {"eq": 1}}});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_order_element_too_deep_is_an_empty_element() {
    let input = format!("y {{ p {{ q = 1 }} }}\n{} = [k, $y]", dotted(98));
    let (value, errors) = run_stripped(&[&input], SessionOptions::default());
    expect_errors(&errors, &[("nesting-too-deep", 1, 202)]);
    let array = node_at(&value, &vec!["a"; 98]).unwrap();
    let expected = serde_json::json!({"eq": [{"eq": "k"}, {}]});
    assert_eq!(*array, fixture_expected_to_value(&expected));
}

#[test]
fn test_order_depth_applies_to_flags_and_deletions() {
    let input = format!("-a\n{}\n-{}", dotted(101), dotted(101));
    let (value, errors) = run_stripped(&[&input], SessionOptions::default());
    expect_errors(&errors, &[("nesting-too-deep", 1, 0), ("nesting-too-deep", 2, 0)]);
    let expected = serde_json::json!({"properties": {"a": {"deleted": true}}});
    assert_eq!(value, fixture_expected_to_value(&expected));
}

#[test]
fn test_order_include_depth_uses_the_tallest_property() {
    let source = "y { s = 1  t { u { v = 1 } } }";
    let fits = format!("{}\n{} {{ $y }}", source, dotted(97));
    let (value, errors) = run_stripped(&[&fits], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let mut path = vec!["a"; 97];
    path.extend(["t", "u", "v"]);
    assert!(node_at(&value, &path).is_some());

    let too_tall = format!("{}\n{} {{ $y }}", source, dotted(98));
    let (value, errors) = run_stripped(&[&too_tall], SessionOptions::default());
    expect_errors(&errors, &[("nesting-too-deep", 1, 198)]);
    assert_eq!(*node_at(&value, &vec!["a"; 98]).unwrap(), MOTLYNode::new());
}

#[test]
fn test_order_height_leaves_out_deleted_nodes() {
    let input = format!("y {{ p {{ q {{ r = 1 }} }} }}\n-y.p.q\n{} := $y", dotted(99));
    let (value, errors) = run_stripped(&[&input], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    let mut path = vec!["a"; 99];
    path.push("p");
    assert!(node_at(&value, &path).is_some());
}

// ── Reading through open blocks ────────────────────────────────────

#[test]
fn test_open_copy_of_the_root_includes_the_open_blocks_as_they_stand() {
    assert_session(
        "a { k = 1  b { m = 2  c := $^^ } }",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"a": {"properties": {
            "k": {"eq": 1},
            "b": {"properties": {
                "m": {"eq": 2},
                "c": {"properties": {"a": {"properties": {"k": {"eq": 1}, "b": {"properties": {"m": {"eq": 2}}}}}}}
            }}
        }}}}),
    );
}

#[test]
fn test_open_include_of_the_block_parent_into_the_block() {
    assert_session(
        "a { k = 1  b { $^ } }",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"a": {"properties": {
            "k": {"eq": 1},
            "b": {"properties": {"k": {"eq": 1}, "b": {}}}
        }}}}),
    );
}

#[test]
fn test_open_copy_of_an_open_ancestor_skips_and_pays_for_its_markers() {
    // `a`, the marker `x`, the name `b` and the open node `b` cost 4.
    let input = "a { x = 1  -x  b { c := $^ } }";
    let options = SessionOptions { copy_limit: 4, ..SessionOptions::default() };
    assert_session(
        input,
        options,
        &[],
        serde_json::json!({"properties": {"a": {"properties": {
            "x": {"deleted": true},
            "b": {"properties": {"c": {"properties": {"b": {}}}}}
        }}}}),
    );
    let options = SessionOptions { copy_limit: 3, ..SessionOptions::default() };
    assert_session(
        input,
        options,
        &[("copy-limit-exceeded", 0, 19)],
        serde_json::json!({"properties": {"a": {"properties": {"x": {"deleted": true}, "b": {}}}}}),
    );
}

#[test]
fn test_open_entry_count_includes_the_open_block() {
    // `a` holds one entry, the open `b`: a copy of `a` costs `a`, `"b"` and `b`.
    let input = "a { b { c := $^ } }";
    let options = SessionOptions { copy_limit: 2, ..SessionOptions::default() };
    assert_session(
        input,
        options,
        &[("copy-limit-exceeded", 0, 8)],
        serde_json::json!({"properties": {"a": {"properties": {"b": {}}}}}),
    );
    let options = SessionOptions { copy_limit: 3, ..SessionOptions::default() };
    assert_session(
        input,
        options,
        &[],
        serde_json::json!({"properties": {"a": {"properties": {"b": {"properties": {"c": {"properties": {"b": {}}}}}}}}}),
    );
}

#[test]
fn test_open_absolute_reference_through_open_blocks() {
    assert_session(
        "a { b { k = 1  c = $a.b.k  d = $a.b.nope } }",
        SessionOptions::default(),
        &[("unresolved-reference", 0, 27)],
        serde_json::json!({"properties": {"a": {"properties": {"b": {"properties": {"k": {"eq": 1}, "c": {"eq": 1}}}}}}}),
    );
}

#[test]
fn test_open_array_holder_is_read_as_it_stood() {
    assert_session(
        "x = 5\nx = [ { a = 1  b := $^ } ]",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"x": {"eq": [{"properties": {"a": {"eq": 1}, "b": {"eq": 5}}}]}}}),
    );
}

#[test]
fn test_open_copy_of_the_root_from_an_element_sees_the_holder_in_place() {
    assert_session(
        "y = 1\ny = [ { r := $^^ } ]",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"y": {"eq": [{"properties": {"r": {"properties": {"y": {"eq": 1}}}}}]}}}),
    );
}

#[test]
fn test_open_deleted_holder_is_absent_and_left_as_a_marker() {
    assert_session(
        "x = 1\n-x\nx = [ { c := $^  d := $^^ } ]",
        SessionOptions::default(),
        &[("unresolved-reference", 2, 8)],
        serde_json::json!({"properties": {
            "x": {"eq": [{"properties": {"d": {"properties": {}}}}]}
        }}),
    );
}

#[test]
fn test_open_include_of_an_open_ancestor_merges() {
    assert_session(
        "a { m = 1  b { m = 2  n = 3 } }\na { b { $^ } }",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"a": {"properties": {
            "m": {"eq": 1},
            "b": {"properties": {
                "m": {"eq": 1},
                "n": {"eq": 3},
                "b": {"properties": {"m": {"eq": 2}, "n": {"eq": 3}}}
            }}
        }}}}),
    );
    assert_session(
        "a { k = 1  b { m = 2 }  b { $^ } }",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"a": {"properties": {
            "k": {"eq": 1},
            "b": {"properties": {
                "m": {"eq": 2},
                "k": {"eq": 1},
                "b": {"properties": {"m": {"eq": 2}}}
            }}
        }}}}),
    );
}

// ── Includes ───────────────────────────────────────────────────────

#[test]
fn test_include_of_a_value_without_properties_is_an_error() {
    assert_session(
        "y = 5\nx { $y }",
        SessionOptions::default(),
        &[("reference-has-no-properties", 1, 4)],
        serde_json::json!({"properties": {"y": {"eq": 5}, "x": {}}}),
    );
    // It comes before the limit in the order of checks.
    let options = SessionOptions { copy_limit: 0, ..SessionOptions::default() };
    let (_, errors) = run_stripped(&["y = hello\nx { $y }"], options);
    expect_errors(&errors, &[("reference-has-no-properties", 1, 4)]);
}

#[test]
fn test_include_of_a_node_with_neither_value_nor_properties_does_nothing() {
    assert_session(
        "y\nx { $y }",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"y": {}, "x": {}}}),
    );
}

#[test]
fn test_include_of_a_value_with_only_deleted_properties_pays_and_merges_nothing() {
    let input = "y = 5 { a = 1 }\n-y.a\nx { $y }";
    let expected = serde_json::json!({"properties": {
        "y": {"eq": 5, "properties": {"a": {"deleted": true}}},
        "x": {}
    }});
    assert_session(input, SessionOptions::default(), &[], expected.clone());
    let options = SessionOptions { copy_limit: 0, ..SessionOptions::default() };
    assert_session(input, options, &[("copy-limit-exceeded", 2, 4)], expected);
}

#[test]
fn test_include_takes_nothing_after_it() {
    let message = "Nothing can follow a reference written as a statement: on its own it includes \
        that node's properties. To write to the node, write its name without the '$'.";
    for input in ["y { a = 1 }\n$y = 1", "y { a = 1 }\n$y := 1", "y { a = 1 }\n$y { }", "y { a = 1 }\n$y : { }"] {
        let (_, errors) = session_finish(&[input], SessionOptions::default());
        expect_errors(&errors, &[("tag-parse-syntax-error", 1, 3)]);
        assert_eq!(errors[0].message, message);
    }
    // Whitespace and comments between the two change nothing.
    let (_, errors) = session_finish(&["y { a = 1 }\n$y  # c\n  = 1"], SessionOptions::default());
    expect_errors(&errors, &[("tag-parse-syntax-error", 2, 2)]);
    assert_eq!(errors[0].message, message);
    let (_, errors) = session_finish(&["y { a = 1 }\n...$y"], SessionOptions::default());
    expect_errors(&errors, &[("tag-parse-syntax-error", 1, 0)]);
}

#[test]
fn test_include_after_a_flag_is_a_second_statement() {
    assert_session(
        "y { a = 1 }\nx $y",
        SessionOptions::default(),
        &[],
        serde_json::json!({"properties": {"y": {"properties": {"a": {"eq": 1}}}, "x": {}, "a": {"eq": 1}}}),
    );
}

#[test]
fn test_include_at_the_top_level() {
    let (value, errors) = session_finish(&["y { a = 1 }\n$y"], SessionOptions::default());
    assert!(errors.is_empty(), "{:?}", errors);
    assert_eq!(node_at(&value, &["a"]).unwrap().eq, Some(EqValue::Scalar(Scalar::Number(1.0))));
    assert_eq!(span_of(prop_loc(&value, &["a"])), ((1, 0), (1, 2)));
}

// ── Nothing panics ─────────────────────────────────────────────────

#[test]
fn test_interpret_a_statement_with_an_empty_path() {
    use crate::ast::*;
    let at = crate::error::Position { line: 0, column: 0, offset: 0 };
    let span = Span { begin: at, end: at };
    let statements = vec![
        Statement::SetEq {
            path: vec![],
            value: TagValue::Scalar(ScalarValue::Number(1.0)),
            properties: Some(vec![Statement::Define { path: vec!["k".to_string()], deleted: false, span }]),
            span,
        },
        Statement::UpdateProperties { path: vec![], properties: vec![], span },
        Statement::Define { path: vec![], deleted: false, span },
    ];
    let mut root = MOTLYNode::new();
    let errors = interpret([(0, statements.as_slice())], &mut root, &SessionOptions::default());
    assert!(errors.is_empty());
    strip_locations(&mut root);
    assert_eq!(root, fixture_expected_to_value(&serde_json::json!({"eq": 1, "properties": {"k": {}}})));
}

// ── Syntax error messages say what is wrong ─────────────────────────

fn syntax_error(source: &str) -> (String, usize, usize) {
    let error = crate::parser::parse(source, 0).expect_err("a syntax error");
    assert_eq!(error.code, crate::error::ErrorCode::SyntaxError);
    (error.message, error.begin.line, error.begin.column)
}

#[test]
fn test_message_number_that_ends_with_a_dot() {
    assert_eq!(syntax_error("x = 1."), ("A number cannot end with '.'".to_string(), 0, 5));
    assert_eq!(syntax_error("x = [1.]"), ("A number cannot end with '.'".to_string(), 0, 6));
}

#[test]
fn test_message_one_line_string_not_closed_on_its_line() {
    let (message, line, column) = syntax_error("x = \"abc\ny = 1");
    assert!(message.starts_with("A string in double quotes must end on the line it starts on."), "{message}");
    assert_eq!((line, column), (0, 4));
    assert!(syntax_error("x = 'abc").0.starts_with("A string in single quotes must end on the line it starts on."));
    assert!(syntax_error("`ab\n = 1").0.starts_with("A name in backticks must end on the line it starts on."));
}

#[test]
fn test_message_date_or_time_not_in_its_form() {
    assert_eq!(syntax_error("x = @20240-01-15"), ("A date is written @YYYY-MM-DD".to_string(), 0, 9));
    assert_eq!(syntax_error("x = @2024-1-15"), ("A date is written @YYYY-MM-DD".to_string(), 0, 4));
    assert!(syntax_error("x = @2024-01-15T1").0.starts_with("A time is written T and HH:MM"));
}

#[test]
fn test_message_character_that_cannot_start_a_name() {
    assert_eq!(
        syntax_error("\u{1F600} = 1"),
        ("'\u{1F600}' cannot start a name; put a name that has other characters in backticks".to_string(), 0, 0)
    );
    assert!(syntax_error("= bad").0.starts_with("'=' cannot start a name"));
}

#[test]
fn test_message_closing_bracket_with_nothing_to_close() {
    assert_eq!(syntax_error("x = 1 }"), ("'}' has no '{' before it to close".to_string(), 0, 6));
    assert_eq!(syntax_error("x = 1 ]"), ("']' has no '[' before it to close".to_string(), 0, 6));
}
