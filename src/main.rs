use motly_rust::{parse_motly, ExecContext, SessionOptions, tree::MOTLYNode};

use std::io::{self, Read};

fn main() {
    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        eprintln!("Failed to read stdin: {e}");
        std::process::exit(1);
    }

    let ctx = ExecContext {
        parse_id: 0,
        options: SessionOptions::default(),
    };
    let result = parse_motly(&input, MOTLYNode::new(), &ctx);
    if result.errors.is_empty() {
        println!("{}", result.value.to_json_pretty());
        return;
    }

    for err in &result.errors {
        eprintln!("ERROR AT LINE {}:", err.begin.line + 1);
        let Excerpt { text, column, room } = excerpt(&input, err.begin.offset);
        eprintln!("{}", text);

        let width = if err.begin.line == err.end.line && err.end.column > err.begin.column {
            err.end.column - err.begin.column
        } else {
            // A point error, or one spanning lines: underline to the end of the excerpt.
            room
        };
        let width = width.clamp(1, room.max(1));
        eprintln!("{}^{}", " ".repeat(column), "_".repeat(width - 1));
        eprintln!("{}", err.message);
        eprintln!();
    }

    std::process::exit(1);
}

/// Characters of the source line shown on each side of an error.
const CONTEXT: usize = 60;

struct Excerpt {
    text: String,
    /// The error's column in `text`.
    column: usize,
    /// How many characters of `text` there are from the error on.
    room: usize,
}

/// The part of the line around byte `offset`, at most `CONTEXT` characters each side
/// with `...` where it is cut, so the output for each error is bounded however long
/// the line.
fn excerpt(input: &str, offset: usize) -> Excerpt {
    let offset = offset.min(input.len());
    let mut start = offset;
    let mut cut_before = false;
    for (count, (i, ch)) in input[..offset].char_indices().rev().enumerate() {
        if ch == '\n' {
            break;
        }
        if count == CONTEXT {
            cut_before = true;
            break;
        }
        start = i;
    }
    let mut end = offset;
    let mut cut_after = false;
    for (count, (i, ch)) in input[offset..].char_indices().enumerate() {
        if ch == '\n' || ch == '\r' {
            break;
        }
        if count == CONTEXT {
            cut_after = true;
            break;
        }
        end = offset + i + ch.len_utf8();
    }
    let prefix = if cut_before { "..." } else { "" };
    let suffix = if cut_after { "..." } else { "" };
    let column = prefix.len() + input[start..offset].chars().count();
    let room = input[offset..end].chars().count();
    Excerpt {
        text: format!("{}{}{}", prefix, &input[start..end], suffix),
        column,
        room,
    }
}
