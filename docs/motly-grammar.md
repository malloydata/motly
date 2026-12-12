# MOTLY Grammar (EBNF)

This grammar, with the two rules under [Beyond the grammar](#beyond-the-grammar), says exactly which texts are MOTLY: a text is a MOTLY document when it fits the rule `document` from its first character to its last. What each statement does is described in the language reference, [language.md](language.md).

## Notation

| Written | Means |
|---|---|
| `name ::= ...` | a rule |
| `"text"` or `'text'` | exactly those characters |
| `"a".."z"` | any one character from `a` to `z` |
| `U+000A` | the character with that code point; `U+00C0..U+024F` is a range |
| `ANY` | any one character |
| `END` | the end of the text |
| `A B` | `A`, then `B` |
| `A \| B` | `A` or `B` |
| `[ A ]` | `A`, or nothing |
| `{ A }` | `A` any number of times, including none |
| `( A )` | grouping |
| `! A` | `A` does not come next. It looks ahead and takes no characters. |
| `(* ... *)` | a comment |

A sequence binds tighter than `|`: `A B | C D` is `A B` or `C D`. A `!` or a `..` applies to the one part next to it. Quoted text has no escapes, so `"\"` is one backslash.

A rule whose name is in capitals is a token. Its parts are written with nothing between them, and each `{ A }` and `[ A ]` in it takes as many characters as it can. In every other rule, a `GAP` (whitespace and comments) may come between any two parts, and before and after the document.

Where a value fits more than one alternative, the earliest is the one meant. `x = 10` is the number 10, because `NUMBER` comes before `string`. `x = 10px` is the string `10px`, because a `NUMBER` cannot run straight into a letter.

## Grammar

```ebnf
document      ::= statementList

(* Commas between statements are optional and mean nothing. *)
statementList ::= { "," } { statement { "," } }

statement     ::= assignValue
                | assignBoth
                | replaceProps
                | mergeProps
                | include
                | clearAll
                | delete
                | flag

assignValue   ::= PATH "=" value        (* set the value; keep the properties *)
assignBoth    ::= PATH ":=" value       (* set the value; replace the properties *)
replaceProps  ::= PATH ":" properties   (* replace the properties; keep the value *)
mergeProps    ::= PATH properties       (* merge into the properties; keep the value *)
include       ::= REFERENCE             (* merge the referenced node's properties
                                           into the block this is written in *)
clearAll      ::= "-..."                (* remove every property of the block's node *)
delete        ::= DELETE                (* the property is deleted *)
flag          ::= PATH                  (* the property exists *)

properties    ::= "{" statementList "}"

value         ::= ( literal | array | REFERENCE ) [ properties ]

array         ::= "[" [ arrayElement { "," arrayElement } [ "," ] ] "]"
arrayElement  ::= value
                | properties

literal       ::= BOOLEAN | NONE | ENV | DATE | NUMBER | string
string        ::= HEREDOC | TRIPLE_DOUBLE | TRIPLE_SINGLE | DOUBLE | SINGLE | BARE

(* ---- Names, paths and references -------------------------------- *)

PATH          ::= NAME { "." NAME }
DELETE        ::= "-" PATH
NAME          ::= BARE | BACKTICK

REFERENCE     ::= "$" REF_PATH
                | "$" "^" { "^" } [ "." REF_PATH ]
REF_PATH      ::= REF_STEP { "." REF_STEP }
REF_STEP      ::= NAME [ "[" DIGITS "]" ]

(* A bare character is a letter, a digit or an underscore. The letters
   are the Latin ones, plain and accented; U+00D7 and U+00F7, the
   multiplication and division signs, are left out.

   A "$" starts a word, so it may not come straight after a bare
   character: abc$def is not MOTLY, and "abc$def" is a string. *)
BARE          ::= BARE_CHAR { BARE_CHAR } ! "$"
BARE_CHAR     ::= "A".."Z" | "a".."z" | "0".."9" | "_"
                | U+00C0..U+00D6 | U+00D8..U+00F6 | U+00F8..U+024F
                | U+1E00..U+1EFF

(* What may follow a number, a constant or a date: no letter, digit or
   underscore, so 10px is one bare string and @truex is not MOTLY;
   and no "$". *)
WORD_END      ::= ! ( BARE_CHAR | "$" )

(* ---- Constants, dates and numbers ------------------------------- *)

BOOLEAN       ::= ( "@true" | "@false" ) WORD_END
NONE          ::= "@none" WORD_END
ENV           ::= "@env." NAME

(* DAY allows 31 in every month. Which days exist is stated under
   Beyond the grammar. *)
DATE          ::= "@" YEAR "-" MONTH "-" DAY [ "T" TIME ] WORD_END
TIME          ::= HOUR ":" MINUTE [ ":" SECOND [ "." DIGITS ] ]
                  ( ZONE | ! ( "+" | "-" ) )
ZONE          ::= "Z" | ( "+" | "-" ) HOUR [ ":" ] MINUTE
YEAR          ::= DIGIT DIGIT DIGIT DIGIT
MONTH         ::= "0" "1".."9" | "1" "0".."2"
DAY           ::= "0" "1".."9" | ( "1" | "2" ) DIGIT | "3" ( "0" | "1" )
HOUR          ::= ( "0" | "1" ) DIGIT | "2" "0".."3"
MINUTE        ::= "0".."5" DIGIT
SECOND        ::= "0".."5" DIGIT

NUMBER        ::= [ "-" ] ( DIGITS [ "." DIGITS ] | "." DIGITS ) [ EXPONENT ]
                  WORD_END
EXPONENT      ::= ( "e" | "E" ) [ "+" | "-" ] DIGITS
DIGITS        ::= DIGIT { DIGIT }
DIGIT         ::= "0".."9"

(* ---- Quoted strings ---------------------------------------------- *)

(* In DOUBLE, TRIPLE_DOUBLE and BACKTICK a backslash starts an escape.
   In SINGLE and TRIPLE_SINGLE a backslash and the character after it
   are both kept as written. DOUBLE, BACKTICK and SINGLE are written on
   one line: none holds a line end, even after a backslash. *)
DOUBLE        ::= '"' { ! ( '"' | EOL_CHAR ) ( LINE_ESCAPE | ! "\" ANY ) } '"'
TRIPLE_DOUBLE ::= '"""' { ! '"""' ( ESCAPE | ! "\" ANY ) } '"""'
BACKTICK      ::= "`" { ! ( "`" | EOL_CHAR ) ( LINE_ESCAPE | ! "\" ANY ) } "`"
SINGLE        ::= "'" { ! ( "'" | EOL_CHAR ) ( "\" ! EOL_CHAR ANY | ! "\" ANY ) } "'"
TRIPLE_SINGLE ::= "'''" { ! "'''" ( "\" ANY | ! "\" ANY ) } "'''"

(* \b \f \n \r \t are the usual control characters. \uXXXX is one UTF-16
   code unit. \uD800 to \uDFFF may appear only as a high surrogate escape
   followed at once by a low one; together they are one character.
   A backslash before any other character gives that character. *)
ESCAPE        ::= "\" ( "u" UNICODE | ! "u" ANY )
LINE_ESCAPE   ::= ! ( "\" EOL_CHAR ) ESCAPE
UNICODE       ::= PLAIN_UNIT | HIGH_UNIT "\" "u" LOW_UNIT
PLAIN_UNIT    ::= ! ( "d" | "D" ) HEX HEX HEX HEX
                | ( "d" | "D" ) "0".."7" HEX HEX
HIGH_UNIT     ::= ( "d" | "D" ) ( "8" | "9" | "a" | "b" | "A" | "B" ) HEX HEX
LOW_UNIT      ::= ( "d" | "D" ) ( "c".."f" | "C".."F" ) HEX HEX
HEX           ::= DIGIT | "a".."f" | "A".."F"

(* ---- Heredoc ------------------------------------------------------- *)

(* Nothing but spaces and tabs may follow <<< on its line. The text is
   the lines between that line and the closing line, which holds >>> and
   nothing else but spaces and tabs. Nothing in it is an escape. Every
   line loses the indentation of the least-indented line that is not
   blank, and keeps its line end. *)
HEREDOC       ::= "<<<" { BLANK } EOL
                  { ! HEREDOC_CLOSE { ! NEWLINE ANY } NEWLINE }
                  HEREDOC_CLOSE
HEREDOC_CLOSE ::= { BLANK } ">>>" { BLANK } ( EOL | [ CR ] END )

(* ---- Whitespace and comments ------------------------------------ *)

GAP           ::= { WHITESPACE | COMMENT }
WHITESPACE    ::= BLANK | CR | NEWLINE
COMMENT       ::= "#" { ! EOL_CHAR ANY }
BLANK         ::= " " | TAB
EOL           ::= [ CR ] NEWLINE
EOL_CHAR      ::= CR | NEWLINE
TAB           ::= U+0009
NEWLINE       ::= U+000A
CR            ::= U+000D
```

## Beyond the grammar

Two rules are not in the grammar above:

- **Nesting.** `{ }` blocks and `[ ]` arrays, counted together, nest at most 100 deep. Deeper nesting is the parse error `nesting-too-deep`.
- **Days of the month.** The day of a `DATE` must exist in its month and year.
