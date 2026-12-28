//! Pure Rust port of `redactSqlSecretsOnAnyEngine` from `src/shared/sqlStatements.ts`.
//! Used by `lingua project check` to flag inline SQL credentials and secret literals
//! across Postgres, DuckDB, MySQL, ClickHouse, SQL Server, SQLite, libSQL, and D1.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regress::{Flags, Match, Regex};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SqlEngine {
    Generic,
    Mysql,
    Clickhouse,
    Sqlserver,
}

#[derive(Clone, Copy)]
struct Dialect {
    escapes: &'static str,
    strings: &'static str,
    dash_needs_space: bool,
    clickhouse: bool,
    brackets: bool,
    nested_comments: bool,
}

const MYSQL_DIALECTS: &[Dialect] = &[
    Dialect {
        escapes: "'\"",
        strings: "'\"",
        dash_needs_space: true,
        clickhouse: false,
        brackets: false,
        nested_comments: false,
    },
    Dialect {
        escapes: "'",
        strings: "'\"",
        dash_needs_space: true,
        clickhouse: false,
        brackets: false,
        nested_comments: false,
    },
    Dialect {
        escapes: "",
        strings: "'\"",
        dash_needs_space: true,
        clickhouse: false,
        brackets: false,
        nested_comments: false,
    },
];

const BRACKET_DIALECT: Dialect = Dialect {
    escapes: "",
    strings: "'",
    dash_needs_space: false,
    clickhouse: false,
    brackets: true,
    nested_comments: false,
};

const SQLSERVER_DIALECTS: &[Dialect] = &[
    BRACKET_DIALECT,
    Dialect {
        escapes: "",
        strings: "'",
        dash_needs_space: false,
        clickhouse: false,
        brackets: true,
        nested_comments: true,
    },
];

const CLICKHOUSE_DIALECTS: &[Dialect] = &[Dialect {
    escapes: "'\"`",
    strings: "'",
    dash_needs_space: false,
    clickhouse: true,
    brackets: false,
    nested_comments: false,
}];

#[derive(Clone, Copy, PartialEq, Eq)]
enum TokenKind {
    Comment,
    String,
    Name,
}

#[derive(Clone, Copy)]
struct DialectToken {
    end: usize,
    closed: bool,
    kind: TokenKind,
}

#[derive(Clone, Debug)]
struct Span {
    start: usize,
    end: usize,
    mask: Option<&'static str>,
}

impl Span {
    fn lit(start: usize, end: usize) -> Self {
        Self {
            start,
            end,
            mask: None,
        }
    }

    fn masked(start: usize, end: usize, mask: &'static str) -> Self {
        Self {
            start,
            end,
            mask: Some(mask),
        }
    }
}

fn compile(pat: &str, icase: bool) -> Regex {
    let flags = Flags {
        icase,
        ..Flags::default()
    };
    Regex::with_flags(pat, flags).expect("static JS regex must compile")
}

fn sticky_match(re: &Regex, text: &str, pos: usize) -> Option<Match> {
    if pos > text.len() {
        return None;
    }
    re.find_from(text, pos).next().filter(|m| m.start() == pos)
}

fn is_identifier_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' || (ch as u32) >= 0x80
}

fn prev_char(s: &str, byte_idx: usize) -> Option<char> {
    s[..byte_idx].chars().next_back()
}

fn tail_chars(s: &str, max_chars: usize) -> &str {
    let count = s.chars().count();
    if count <= max_chars {
        return s;
    }
    let skip = count - max_chars;
    let byte_idx = s.char_indices().nth(skip).map_or(s.len(), |(idx, _)| idx);
    &s[byte_idx..]
}

fn slice_before_chars(s: &str, end_byte: usize, max_chars: usize) -> &str {
    tail_chars(&s[..end_byte], max_chars)
}

fn slice_after_chars(s: &str, start_byte: usize, max_chars: usize) -> &str {
    let tail = &s[start_byte..];
    match tail.char_indices().nth(max_chars) {
        Some((idx, _)) => &tail[..idx],
        None => tail,
    }
}

// ---------------------------------------------------------------------------
// Compiled JS regexes (matching `src/shared/sqlStatements.ts`)
// ---------------------------------------------------------------------------

const ACCENTED: &str = r"\u00C0-\u024F\u0300-\u036F";
const SECRET_LOOKBACK: usize = 200;
const CONNECTION_REACH: usize = 500;
const INSERT_LOOKBACK: usize = 300;

static RE_DOLLAR_TAG: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\$([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$",
        false,
    )
});
static RE_CLICKHOUSE_HEREDOC_TAG: LazyLock<Regex> =
    LazyLock::new(|| compile(r"\$([A-Za-z0-9_]*)\$", false));

static RE_SECRET_STATEMENT: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\b(secret|attach)\b|^\s*(set|reset|pragma)\b|\bpassword\s*=|\bidentified\b|\b(create|alter)\s+(user|role|login|server)\b|\bsp_(?:addlogin|password|addlinkedsrvlogin|addapprole|setapprole)\b|\b(remoteSecure|mysql|postgresql|s3|s3Cluster|s3Queue|gcs|azureBlobStorage(?:Cluster)?|ytsaurus|arrowFlight|mongodb|redis|jdbc|odbc|dblink(?:_connect(?:_u)?|_exec)?|openrowset|opendatasource)\s*\(|(?<!\.|\b(?:into|(?<!\bdesc(?:ribe)?\s+)table|exists|references|on|with)\s+)\b(paimon(?:S3|Azure)?|iceberg(?:S3|Azure)?|deltaLake(?:S3|Azure)?|hudi|cosn|oss)(?:Cluster)?\s*\(|\bremote\s*\((?!\s*,\s*\))",
        true,
    )
});

static RE_SECRET_LITERAL: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r#"://[^\s'"/]*@|[?&;](token|key|sig|signature|password|access_token|accountkey|sharedaccesssignature|x-amz-[a-z-]+)=|(?:^|[^a-z0-9])(password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|contrase(?:ñ|n\u0303|ni?)a|senha)\s*=|\bbearer\s+\S|\beyJ[\w-]+\.[\w-]+\."#,
        true,
    )
});

static RE_PLAIN_NAME: LazyLock<Regex> =
    LazyLock::new(|| compile(&format!(r"^[\w{ACCENTED}]+$"), false));

static RE_COMPARED_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let name = format!(r#"("[^"]+"|`[^`]+`|\[[^\[\]]+\]|[\w$@{ACCENTED}-]+)"#);
    compile(
        &format!(
            r"{name}\s*(?::?=|<>|!=|(?:\bnot\s+)?(?:\blike\s|\bilike\s|\bin\s*\((?:\s*'•••'\s*,)*))\s*$"
        ),
        true,
    )
});

static RE_DECLARED_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let name = format!(r#"("[^"]+"|`[^`]+`|\[[^\[\]]+\]|[\w$@{ACCENTED}-]+)"#);
    compile(
        &format!(
            r"{name}\s+(?:as\s+)?(?:constant\s+)?(?:\[\w+\]|[\w.]+(?:\s+varying|%type)?)(?:\s*\(\s*(?:max|\d+)(?:\s*,\s*\d+|\s+(?:char|byte))?\s*\)|\[\d*\])?(?:\s+(?:collate|charset|character\s+set)\s+[^\s=]+|\s+(?:not\s+)?null){{0,3}}\s*(:?=|\bdefault)[\s(]*$"
        ),
        true,
    )
});

static RE_DECLARE_SECTION: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"--[^\n]*|/\*[\s\S]*?(?:\*/|$)|\b(declare|begin|create|alter)\b",
        true,
    )
});

static RE_CREDENTIAL_CLAUSE: LazyLock<Regex> =
    LazyLock::new(|| compile(r"\b(?:credentials|secret_access_key)(?:\s+as)?\s*$", true));

static RE_SECRET_COLUMN: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"(?:^|_)(password|passwd|pwd|secret|token|apikey|api_key|jwt|bearer|credential|credentials|session|cookie|auth|contrase(?:ñ|ni?)a|secret[oa]|credencial(?:es)?|senha)(?:_|$)",
        false,
    )
});

static RE_SECRET_CLAVE: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"(?:^|_)clave(?:_(?:acceso|actual|admin|anterior|api|cifrada|encriptada|hash|maestra|nueva|privada|secreta|temporal|usuario))?_*$",
        false,
    )
});

static RE_CODE_CLAVE: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"(?:^|_)(?:palabras?|prod(?:uctos?)?|art(?:iculos?)?)_+clave_*$",
        false,
    )
});

static RE_STRING_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| compile(r"(?<![\w$])(?:[nexb]|_[a-z0-9]+\s*)$", true));

static RE_MASKED_LIST_ITEM: LazyLock<Regex> = LazyLock::new(|| compile(r"'•••'\s*,\s*$", false));

static RE_URL_CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| compile(r#"://[^\s'"`/]*@"#, false));

static RE_SECRET_PAIR: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r#"((?:^|[^a-z0-9])(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|token|contrase(?:ñ|n\u0303|ni?)a|senha|secreto|clave[_-]?api)\s*=\s*|[?&;](?:key|sig|signature|accountkey|sharedaccesssignature|x-amz-[a-z-]+)=)(?!\s*')(?:[^\s;&'"`,)*]+|(?=["`]))"#,
        true,
    )
});

fn quotable(name: &str) -> String {
    format!(r#"(?:{name}|"{name}"|`{name}`|\[{name}\])"#)
}

fn name_of(digits: usize) -> String {
    format!(r"_*[a-z]+\d{{0,{digits}}}(?:_+[a-z]+\d{{0,{digits}}})*_*")
}

static RE_CODE_OPERAND: LazyLock<Regex> = LazyLock::new(|| {
    let n2 = name_of(2);
    let n3 = name_of(3);
    let col = format!(r"(?:{n2}|(?:{n2})?contraseña(?:_{n2})?)");
    let qual = format!(r"{}\.", quotable(&col));
    let code_val = format!(
        r"(?:[$:?]\d{{1,3}}|[:@][a-z_]\w*|\?|null|true|false|default|current_(?:timestamp|date|user)|\[{col}\]|(?:{qual}){{1,2}}{})(?:::{n3}(?:\.{n3})?(?:\[\])?)*",
        quotable(&col)
    );
    let after_key = format!(r"(?<=(?:^|[\s.(,])[\w{ACCENTED}]+\s*=\s*)");
    compile(
        &format!(r"{after_key}{code_val}(?=$|[\s,;)*])(?![\s\uE000]*(?:[(+]|\|\|))"),
        true,
    )
});

static RE_CODE_CALL: LazyLock<Regex> = LazyLock::new(|| {
    let n2 = name_of(2);
    let n3 = name_of(3);
    let col = format!(r"(?:{n2}|(?:{n2})?contraseña(?:_{n2})?)");
    let qual = format!(r"{}\.", quotable(&col));
    let fn_name = quotable(&n3);
    let code_val = format!(
        r"(?:[$:?]\d{{1,3}}|[:@][a-z_]\w*|\?|null|true|false|default|current_(?:timestamp|date|user)|\[{col}\]|(?:{qual}){{1,2}}{})(?:::{n3}(?:\.{n3})?(?:\[\])?)*",
        quotable(&col)
    );
    let after_key = format!(r"(?<=(?:^|[\s.(,])[\w{ACCENTED}]+\s*=\s*)");
    compile(
        &format!(
            r"{after_key}(?:(?:(?:{qual}){{0,2}}{fn_name})?\s*\()+(?:{code_val}|\d{{1,3}}|[\uE000\uE001])?"
        ),
        true,
    )
});

static RE_CODE_AFTER_CALL: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"(?:$|[\s\uE000,;.)*!=<>/:\]}-])(?![\s\uE000]*(?:\+|\|\|))",
        false,
    )
});

static RE_GLUED_TEXT: LazyLock<Regex> =
    LazyLock::new(|| compile(r#"[\w@#$%^!~?][^\s;&'"`,)*]*"#, false));

static RE_CALL_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let after_key = format!(r"(?<=(?:^|[\s.(,])[\w{ACCENTED}]+\s*=\s*)");
    compile(
        &format!(r#"{after_key}[\s\uE000]*[\w$.\uE001"`\[\]]*\s*(?=\()"#),
        false,
    )
});

static RE_QUALIFIED_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let n2 = name_of(2);
    let n3 = name_of(3);
    let col = format!(r"(?:{n2}|(?:{n2})?contraseña(?:_{n2})?)");
    let qual = format!(r"{}\.", quotable(&col));
    let fn_name = quotable(&n3);
    let qcol = quotable(&col);
    compile(
        &format!(r#"(?<![\w$."'`\\\]])(?:{qual}){{1,2}}(?:{fn_name}|{qcol})(?![\w$."'`\\])"#),
        true,
    )
});

static RE_KEY_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| compile(r"(?:^|[^a-z0-9_])(?:sk_|gh[pousr]_|xox|akia|asia)", true));

static RE_RANDOM_NAME: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"(?:^|\W)(?:eyJ|SG\b)|[a-z][A-Z][a-z][A-Z]|[A-Z][a-z][A-Z][a-z]|\w{64}|\$\$",
        false,
    )
});

static RE_CONNECTION_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"(?:^|;)\s*(?:server|data source|address|addr|network address|host|driver|dsn|provider|database|initial catalog|user|user id|username|uid|port)\s*=",
        true,
    )
});

static RE_CONN_BEFORE: LazyLock<Regex> =
    LazyLock::new(|| compile(r"(?:^|;)\s*[\w -]+=\s*$", false));

static RE_BRACKET_ONLY: LazyLock<Regex> = LazyLock::new(|| compile(r"(?<!\.)\[\w+\](?!\.)", false));

static RE_COLUMNS_TO_TUPLE: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\s*(?:overriding\s+\w+\s+value\s+|format\s+|as\s+(?:(?:not\s+)?materialized\s+)?\(\s*|(?:settings|output)\b(?:(?!\b(?:select|insert|exec|default)\b)[^;]){0,2000}?)?\bvalues?\s*(?:row\s*)?(?=\()",
        true,
    )
});

static RE_TUPLE_TO_TUPLE: LazyLock<Regex> =
    LazyLock::new(|| compile(r"\s*(?:,\s*)?(?:row\s*)?(?=\()", true));

static RE_OPENS_VALUES: LazyLock<Regex> =
    LazyLock::new(|| compile(r"\s*values\s*(?:row\s*)?(?=\()", true));

static RE_VALUES_TO_COLUMNS: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\s*(?:as\s+)?(?:(?!(?:and|or|not|on|where|using)\b)[\w$\u0080-\uFFFF]+\s*)?(?=\()",
        true,
    )
});

static RE_COLUMNS_TO_INSERT_SELECT: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\s*(?:overriding\s+\w+\s+value\s+|(?:settings|output)\b(?:(?!\b(?:select|insert|exec|default|values?)\b)[^;]){0,2000}?)?(?:\(\s*)?(?=\bselect\b)",
        true,
    )
});

static RE_COLUMNS_TO_CTE_SELECT: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\s*as\s*(?:(?:not\s+)?materialized\s*)?\(\s*(?=select\b)",
        true,
    )
});

static RE_INSERT_LEAD: LazyLock<Regex> =
    LazyLock::new(|| compile(r"\b(?:insert|replace)\b(?:[^;()]|\([^;()]*\))*$", true));

static RE_SELECT_LEAD: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"\bselect\b(?:\s+(?:all|distinct(?:\s+on\s*\([^()]*\))?))?(?:\s+top\s*\(?\s*\d+\s*\)?)?",
        true,
    )
});

static RE_SELECT_PUNCTUATION: LazyLock<Regex> = LazyLock::new(|| {
    compile(
        r"[()\[\]{},;]|\b(?:select|union|intersect|except|from|where|into|group|having|order|limit|on|returning|settings|format|insert|update|delete|merge|exec|execute|declare)\b",
        true,
    )
});

static RE_NUMERIC_VALUE: LazyLock<Regex> =
    LazyLock::new(|| compile(r"^(?:0x[\da-f]+|\d{4,})$", true));

static RE_SECRET_KEY_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| compile(r"(?:authorization|[\W_]key)\W*$", true));

static RE_STAR_ITEM: LazyLock<Regex> = LazyLock::new(|| compile(r"(?:^|\.)\*$", false));

static RE_SET_CONFIG_OR_HEADERS: LazyLock<Regex> =
    LazyLock::new(|| compile(r"\b(set_config|headers)\s*(?=\()", true));

static RE_CAMEL_BOUNDARY: LazyLock<Regex> = LazyLock::new(|| compile(r"([a-z0-9])([A-Z])", false));

// ---------------------------------------------------------------------------
// Lexers
// ---------------------------------------------------------------------------

fn scan_clickhouse_heredoc(sql: &str, start: usize) -> Option<DialectToken> {
    let m = sticky_match(&RE_CLICKHOUSE_HEREDOC_TAG, sql, start)?;
    let tag = &sql[m.range()];
    match sql[m.end()..].find(tag) {
        Some(rel) => Some(DialectToken {
            end: m.end() + rel + tag.len(),
            closed: true,
            kind: TokenKind::String,
        }),
        None => Some(DialectToken {
            end: sql.len(),
            closed: false,
            kind: TokenKind::String,
        }),
    }
}

fn dialect_token(sql: &str, i: usize, dialect: Dialect) -> Option<DialectToken> {
    let bytes = sql.as_bytes();
    let ch = *bytes.get(i)?;
    let next = bytes.get(i + 1).copied();
    let after = bytes.get(i + 2).copied();

    if dialect.brackets && ch == b'[' {
        let mut j = i + 1;
        while j < bytes.len() && (bytes[j] != b']' || bytes.get(j + 1) == Some(&b']')) {
            j += if bytes[j] == b']' { 2 } else { 1 };
        }
        return Some(DialectToken {
            end: (j + 1).min(bytes.len()),
            closed: j < bytes.len(),
            kind: TokenKind::Name,
        });
    }

    if (ch == b'#' && !dialect.brackets)
        || (ch == b'-'
            && next == Some(b'-')
            && (!dialect.dash_needs_space
                || after.is_none()
                || after.is_some_and(|a| a <= b' ' || a == 0x7f)))
    {
        let mut end = i + 1;
        while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
            end += 1;
        }
        return Some(DialectToken {
            end,
            closed: true,
            kind: TokenKind::Comment,
        });
    }

    if ch == b'/' && next == Some(b'*') {
        let mut depth = 1usize;
        let mut j = i + 2;
        while j < bytes.len() && depth > 0 {
            if (dialect.clickhouse || dialect.nested_comments)
                && bytes[j] == b'/'
                && bytes.get(j + 1) == Some(&b'*')
            {
                depth += 1;
                j += 2;
            } else if bytes[j] == b'*' && bytes.get(j + 1) == Some(&b'/') {
                depth -= 1;
                j += 2;
            } else {
                j += 1;
            }
        }
        return Some(DialectToken {
            end: j.min(bytes.len()),
            closed: depth == 0,
            kind: TokenKind::Comment,
        });
    }

    if ch == b'\'' || ch == b'"' || ch == b'`' {
        let ch_char = ch as char;
        let escapes = dialect.escapes.contains(ch_char);
        let kind = if dialect.strings.contains(ch_char) {
            TokenKind::String
        } else {
            TokenKind::Name
        };
        let mut j = i + 1;
        while j < bytes.len() {
            if escapes && bytes[j] == b'\\' {
                if j + 1 < bytes.len() {
                    let next_ch = sql[j + 1..].chars().next().unwrap();
                    j += 1 + next_ch.len_utf8();
                } else {
                    j = bytes.len();
                }
            } else if bytes[j] == ch && bytes.get(j + 1) == Some(&ch) {
                j += 2;
            } else if bytes[j] == ch {
                return Some(DialectToken {
                    end: j + 1,
                    closed: true,
                    kind,
                });
            } else {
                let c = sql[j..].chars().next().unwrap();
                j += c.len_utf8();
            }
        }
        return Some(DialectToken {
            end: bytes.len(),
            closed: false,
            kind,
        });
    }

    if dialect.clickhouse && ch == b'$' && !prev_char(sql, i).is_some_and(is_identifier_char) {
        return scan_clickhouse_heredoc(sql, i);
    }

    None
}

fn generic_sql_token(sql: &str, index: usize) -> Option<DialectToken> {
    let bytes = sql.as_bytes();
    let ch = *bytes.get(index)?;
    let next = bytes.get(index + 1).copied();

    if ch == b'-' && next == Some(b'-') {
        let mut end = index + 2;
        while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
            end += 1;
        }
        return Some(DialectToken {
            end,
            closed: true,
            kind: TokenKind::Comment,
        });
    }

    if ch == b'/' && next == Some(b'*') {
        let mut depth = 1usize;
        let mut i = index + 2;
        while i < bytes.len() && depth > 0 {
            if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                depth += 1;
                i += 2;
            } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                depth -= 1;
                i += 2;
            } else {
                i += 1;
            }
        }
        return Some(DialectToken {
            end: i.min(bytes.len()),
            closed: depth == 0,
            kind: TokenKind::Comment,
        });
    }

    if ch == b'\''
        || ((ch == b'E' || ch == b'e')
            && next == Some(b'\'')
            && !prev_char(sql, index).is_some_and(is_identifier_char))
    {
        let backslash = ch != b'\'';
        let mut i = index + if backslash { 2 } else { 1 };
        while i < bytes.len() {
            if backslash && bytes[i] == b'\\' {
                if i + 1 < bytes.len() {
                    let next_ch = sql[i + 1..].chars().next().unwrap();
                    i += 1 + next_ch.len_utf8();
                } else {
                    i = bytes.len();
                }
                continue;
            }
            if bytes[i] == b'\'' {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                return Some(DialectToken {
                    end: i + 1,
                    closed: true,
                    kind: TokenKind::String,
                });
            }
            let c = sql[i..].chars().next().unwrap();
            i += c.len_utf8();
        }
        return Some(DialectToken {
            end: bytes.len(),
            closed: false,
            kind: TokenKind::String,
        });
    }

    if ch == b'"' {
        let mut i = index + 1;
        while i < bytes.len() {
            if bytes[i] == b'"' {
                if bytes.get(i + 1) == Some(&b'"') {
                    i += 2;
                    continue;
                }
                return Some(DialectToken {
                    end: i + 1,
                    closed: true,
                    kind: TokenKind::Name,
                });
            }
            let c = sql[i..].chars().next().unwrap();
            i += c.len_utf8();
        }
        return Some(DialectToken {
            end: bytes.len(),
            closed: false,
            kind: TokenKind::Name,
        });
    }

    if ch == b'$'
        && !prev_char(sql, index).is_some_and(is_identifier_char)
        && let Some(m) = sticky_match(&RE_DOLLAR_TAG, sql, index)
    {
        let tag = &sql[m.range()];
        return match sql[m.end()..].find(tag) {
            Some(rel) => Some(DialectToken {
                end: m.end() + rel + tag.len(),
                closed: true,
                kind: TokenKind::String,
            }),
            None => Some(DialectToken {
                end: sql.len(),
                closed: false,
                kind: TokenKind::String,
            }),
        };
    }

    None
}

fn sql_code_only(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut i = 0usize;
    while i < sql.len() {
        if let Some(tok) = generic_sql_token(sql, i) {
            out.push(' ');
            i = tok.end;
            continue;
        }
        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out.trim().to_string()
}

struct DialectScan {
    code: String,
    literals: Vec<(usize, usize)>,
    names: Vec<(usize, usize)>,
    comments: Vec<(usize, usize)>,
}

fn dialect_scan(sql: &str, dialect: Dialect) -> DialectScan {
    let mut code = String::with_capacity(sql.len());
    let mut literals = Vec::new();
    let mut names = Vec::new();
    let mut comments = Vec::new();
    let mut i = 0usize;
    while i < sql.len() {
        if let Some(tok) = dialect_token(sql, i, dialect) {
            match tok.kind {
                TokenKind::String => literals.push((i, tok.end)),
                TokenKind::Name => names.push((i, tok.end)),
                TokenKind::Comment => comments.push((i, tok.end)),
            }
            code.push(' ');
            i = tok.end;
        } else {
            let ch = sql[i..].chars().next().unwrap();
            code.push(ch);
            i += ch.len_utf8();
        }
    }
    let trimmed = code.trim();
    let code = trimmed
        .strip_suffix(';')
        .map_or_else(|| trimmed.to_string(), |s| s.trim_end().to_string());
    DialectScan {
        code,
        literals,
        names,
        comments,
    }
}

fn dialects_on(engine: SqlEngine) -> Option<&'static [Dialect]> {
    match engine {
        SqlEngine::Mysql => Some(MYSQL_DIALECTS),
        SqlEngine::Clickhouse => Some(CLICKHOUSE_DIALECTS),
        SqlEngine::Sqlserver => Some(SQLSERVER_DIALECTS),
        SqlEngine::Generic => None,
    }
}

fn replace_lone_cr_with_space(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    for i in 0..bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) != Some(&b'\n') {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| sql.to_string())
}

fn line_comment_readings(sql: &str) -> Vec<String> {
    let alt = replace_lone_cr_with_space(sql);
    if alt == sql {
        vec![sql.to_string()]
    } else {
        vec![sql.to_string(), alt]
    }
}

// ---------------------------------------------------------------------------
// Name & credential classifiers
// ---------------------------------------------------------------------------

fn is_secret_name(name: &str) -> bool {
    let nfc: String = name.nfc().collect();
    // CamelCase -> snake_case
    let mut snake = String::with_capacity(nfc.len() + 8);
    let mut last = 0usize;
    for m in RE_CAMEL_BOUNDARY.find_iter(&nfc) {
        snake.push_str(&nfc[last..m.start()]);
        if let Some(g1) = m.group(1) {
            snake.push_str(&nfc[g1]);
        }
        snake.push('_');
        if let Some(g2) = m.group(2) {
            snake.push_str(&nfc[g2]);
        }
        last = m.end();
    }
    snake.push_str(&nfc[last..]);

    let mut words = String::with_capacity(snake.len());
    let mut in_sep = false;
    for ch in snake.chars() {
        let is_word = ch.is_ascii_alphanumeric() || ch == '_' || (ch as u32) >= 0x80;
        if is_word {
            for lc in ch.to_lowercase() {
                words.push(lc);
            }
            in_sep = false;
        } else if !in_sep {
            words.push('_');
            in_sep = true;
        }
    }
    RE_SECRET_COLUMN.find(&words).is_some()
        || (RE_SECRET_CLAVE.find(&words).is_some() && RE_CODE_CLAVE.find(&words).is_none())
}

fn is_secret_key(key: &str) -> bool {
    is_secret_name(key) || RE_SECRET_KEY_SUFFIX.find(key).is_some()
}

fn follows_secret_name(sql_before: &str, declaring: bool) -> bool {
    let tail = tail_chars(sql_before, SECRET_LOOKBACK);
    if RE_CREDENTIAL_CLAUSE.find(tail).is_some() {
        return true;
    }
    if let Some(m) = RE_COMPARED_NAME.find(tail)
        && let Some(g1) = m.group(1)
        && is_secret_name(&tail[g1])
    {
        return true;
    }
    if let Some(m) = RE_DECLARED_NAME.find(tail)
        && let Some(g1) = m.group(1)
        && let Some(g2) = m.group(2)
    {
        let name = &tail[g1];
        if !is_secret_name(name) {
            return false;
        }
        let op = &tail[g2];
        return op == ":=" || name.starts_with('@') || declaring;
    }
    false
}

fn looks_like_credential(name: &str) -> bool {
    RE_KEY_PREFIX.find(name).is_some() || RE_RANDOM_NAME.find(name).is_some()
}

fn in_connection_string(sql: &str, start: usize) -> bool {
    let before_slice = slice_before_chars(sql, start, CONNECTION_REACH);
    let before = before_slice
        .rsplit(['\r', '\n'])
        .next()
        .unwrap_or(before_slice);
    if RE_CONN_BEFORE.find(before).is_none() {
        return false;
    }
    let after_slice = slice_after_chars(sql, start, CONNECTION_REACH);
    let after = after_slice
        .split(['\r', '\n'])
        .next()
        .unwrap_or(after_slice);
    let combined = format!("{before}{after}");
    RE_CONNECTION_FIELD.find(&combined).is_some()
}

// ---------------------------------------------------------------------------
// Span operations & blanking
// ---------------------------------------------------------------------------

fn merge_spans(mut spans: Vec<Span>) -> Vec<Span> {
    spans.sort_by_key(|s| s.start);
    let mut merged: Vec<Span> = Vec::with_capacity(spans.len());
    for sp in spans {
        if let Some(open) = merged.last_mut()
            && sp.start < open.end
        {
            if sp.end > open.end {
                open.end = sp.end;
            }
            if open.mask.is_some() {
                open.mask = sp.mask;
            }
            continue;
        }
        merged.push(sp);
    }
    merged
}

fn replace_spans(sql: &str, spans: &[Span]) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut at = 0usize;
    for sp in spans {
        out.push_str(&sql[at..sp.start]);
        out.push_str(sp.mask.unwrap_or("'•••'"));
        at = sp.end;
    }
    out.push_str(&sql[at..]);
    out
}

/// Blank byte ranges with an equal number of ASCII spaces so all byte offsets outside
/// those ranges remain identical to `sql`.
fn blank_ranges(sql: &str, ranges: &[(usize, usize)]) -> String {
    if ranges.is_empty() {
        return sql.to_string();
    }
    let mut bytes = sql.as_bytes().to_vec();
    for &(start, end) in ranges {
        let s = start.min(bytes.len());
        let e = end.min(bytes.len());
        for b in &mut bytes[s..e] {
            *b = b' ';
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| sql.to_string())
}

// ---------------------------------------------------------------------------
// Qualified names, codeOn, and unquoted secretPairSpans
// ---------------------------------------------------------------------------

fn qualified_name_bitmap(sql: &str) -> Vec<u8> {
    let mut in_name = vec![0u8; sql.len()];
    for m in RE_QUALIFIED_NAME.find_iter(sql) {
        if !looks_like_credential(&sql[m.range()]) {
            for b in &mut in_name[m.start()..m.end()] {
                *b = 1;
            }
        }
    }
    in_name
}

fn is_qualified_quoted_name(sql: &str, bitmap: &[u8], start: usize, end: usize) -> bool {
    end > start + 1
        && bitmap.get(start) == Some(&1)
        && bitmap.get(end - 1) == Some(&1)
        && sql.as_bytes().get(start) == Some(&b'"')
        && RE_PLAIN_NAME.find(&sql[start + 1..end - 1]).is_some()
}

struct CodeMap {
    code: String,
    strings: Vec<(usize, usize)>,
    sql_to_code: Vec<usize>,
    code_to_sql: Vec<usize>,
}

fn code_on(sql: &str, engines: &[SqlEngine]) -> CodeMap {
    let bitmap = qualified_name_bitmap(sql);
    let mut opaque = vec![0u8; sql.len()];
    let mut strings: Vec<(usize, usize)> = Vec::new();

    for text in line_comment_readings(sql) {
        for &engine in engines {
            if let Some(dialects) = dialects_on(engine) {
                for &dialect in dialects {
                    let mut i = 0usize;
                    while i < text.len() {
                        if let Some(tok) = dialect_token(&text, i, dialect) {
                            let end = tok.end;
                            if tok.kind == TokenKind::Comment {
                                for b in &mut opaque[i..end] {
                                    if *b == 0 {
                                        *b = 1;
                                    }
                                }
                            } else if !is_qualified_quoted_name(&text, &bitmap, i, end)
                                && !(tok.kind == TokenKind::Name
                                    && tok.closed
                                    && end >= i + 2
                                    && RE_PLAIN_NAME.find(&text[i + 1..end - 1]).is_some())
                            {
                                for b in &mut opaque[i..end] {
                                    *b = 2;
                                }
                                if tok.kind == TokenKind::String {
                                    strings.push((i, end));
                                }
                            }
                            i = end;
                        } else {
                            let ch = text[i..].chars().next().unwrap();
                            i += ch.len_utf8();
                        }
                    }
                }
            } else {
                let mut i = 0usize;
                while i < text.len() {
                    if let Some(tok) = generic_sql_token(&text, i) {
                        let end = tok.end;
                        if tok.kind == TokenKind::Comment {
                            for b in &mut opaque[i..end] {
                                if *b == 0 {
                                    *b = 1;
                                }
                            }
                        } else if !is_qualified_quoted_name(&text, &bitmap, i, end)
                            && !(tok.kind == TokenKind::Name
                                && tok.closed
                                && end >= i + 2
                                && RE_PLAIN_NAME.find(&text[i + 1..end - 1]).is_some())
                        {
                            for b in &mut opaque[i..end] {
                                *b = 2;
                            }
                            if tok.kind == TokenKind::String {
                                strings.push((i, end));
                            }
                        }
                        i = end;
                    } else {
                        let ch = text[i..].chars().next().unwrap();
                        i += ch.len_utf8();
                    }
                }
            }
        }
    }

    let mut code = String::with_capacity(sql.len() * 2);
    let mut sql_to_code = vec![0usize; sql.len() + 1];
    let mut code_to_sql = Vec::with_capacity(sql.len() * 2 + 1);

    for (sql_idx, ch) in sql.char_indices() {
        let code_idx = code.len();
        let ch_len = ch.len_utf8();
        for slot in &mut sql_to_code[sql_idx..sql_idx + ch_len] {
            *slot = code_idx;
        }
        let out_ch = match opaque[sql_idx] {
            1 => '\u{E000}',
            2 => '\u{E001}',
            _ => ch,
        };
        code.push(out_ch);
        for _ in 0..out_ch.len_utf8() {
            code_to_sql.push(sql_idx);
        }
    }
    sql_to_code[sql.len()] = code.len();
    code_to_sql.push(sql.len());

    strings.sort_by_key(|&(s, _)| s);
    CodeMap {
        code,
        strings,
        sql_to_code,
        code_to_sql,
    }
}

fn closing_parens(code: &str) -> HashMap<usize, usize> {
    let mut closes = HashMap::new();
    let mut open = Vec::new();
    for (i, b) in code.bytes().enumerate() {
        if b == b'(' {
            open.push(i);
        } else if b == b')'
            && let Some(o) = open.pop()
        {
            closes.insert(o, i);
        }
    }
    closes
}

fn secret_pair_spans(sql: &str, engines: &[SqlEngine]) -> Vec<Span> {
    let mut spans = Vec::new();
    let mut read: Option<(CodeMap, HashMap<usize, usize>)> = None;
    let mut next_str = 0usize;
    let all_brackets = engines
        .iter()
        .all(|&e| dialects_on(e).is_some_and(|ds| ds[0].brackets));

    for m in RE_SECRET_PAIR.find_iter(sql) {
        if read.is_none() {
            let cm = code_on(sql, engines);
            let closes = closing_parens(&cm.code);
            read = Some((cm, closes));
        }
        let (cm, closes) = read.as_ref().unwrap();
        let g1_len = m.group(1).map_or(0, |r| r.len());
        let start = m.start() + g1_len;
        let mut end = m.end();
        let code_start = cm.sql_to_code[start];
        let code_end = cm.sql_to_code[end];
        let value = &cm.code[code_start..code_end];

        let suspect = looks_like_credential(value)
            || in_connection_string(sql, start)
            || (RE_BRACKET_ONLY.find(value).is_some() && !all_brackets);

        if !suspect && sticky_match(&RE_CODE_OPERAND, &cm.code, code_start).is_some() {
            continue;
        }

        let open_code = sticky_match(&RE_CALL_NAME, &cm.code, code_start).map(|cm_m| cm_m.end());
        if let Some(open_c) = open_code
            && let Some(&close_c) = closes.get(&open_c)
        {
            let open_sql = cm.code_to_sql[open_c];
            let close_sql = cm.code_to_sql[close_c];
            while next_str < cm.strings.len() && cm.strings[next_str].0 < open_sql {
                next_str += 1;
            }
            while next_str < cm.strings.len() && cm.strings[next_str].0 < close_sql {
                let (s, e) = cm.strings[next_str];
                spans.push(Span::lit(s, e));
                next_str += 1;
            }
            let after_close_c = close_c + 1;
            if !suspect
                && sticky_match(&RE_CODE_AFTER_CALL, &cm.code, after_close_c).is_some()
                && let Some(call_m) = sticky_match(&RE_CODE_CALL, &cm.code, code_start)
                && call_m.end() >= code_end
            {
                continue;
            }
            if open_sql < end
                && let Some(glued) = sticky_match(&RE_GLUED_TEXT, sql, close_sql + 1)
            {
                end = glued.end();
            }
        }

        if end > start {
            spans.push(Span::masked(start, end, "•••"));
        }
    }
    spans
}

fn mask_secret_fragments(text: &str, engines: &[SqlEngine]) -> String {
    let mut url_spans = Vec::new();
    for m in RE_URL_CREDENTIALS.find_iter(text) {
        url_spans.push(Span::masked(m.start(), m.end(), "://•••@"));
    }
    let sql = if url_spans.is_empty() {
        text.to_string()
    } else {
        replace_spans(text, &url_spans)
    };
    let pair_spans = secret_pair_spans(&sql, engines);
    if pair_spans.is_empty() {
        sql
    } else {
        replace_spans(&sql, &merge_spans(pair_spans))
    }
}

// ---------------------------------------------------------------------------
// Literal & positional secret spans
// ---------------------------------------------------------------------------

use crate::cli::utility_engine::is_js_whitespace;

fn js_trim_sql(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for ch in s.chars() {
        if is_js_whitespace(ch) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

fn secret_spans(
    sql: &str,
    context: &str,
    literals: &[(usize, usize)],
    secret_statement: bool,
) -> Vec<Span> {
    let mut before = String::new();
    let mut last = 0usize;
    let mut declaring = false;
    let mut out = Vec::new();

    for &(start, end) in literals {
        let code = &context[last..start];
        for m in RE_DECLARE_SECTION.find_iter(code) {
            if let Some(g1) = m.group(1) {
                declaring = code[g1].eq_ignore_ascii_case("declare");
            }
        }
        let collapsed = collapse_ws(code);
        let gap_tail = tail_chars(&collapsed, SECRET_LOOKBACK);
        let gap = if let Some(pm) = RE_STRING_PREFIX.find(gap_tail) {
            &gap_tail[..pm.start()]
        } else {
            gap_tail
        };
        let combined = format!("{before}{gap}");
        before = tail_chars(&combined, SECRET_LOOKBACK).to_string();

        let token = &sql[start..end];
        let masked = secret_statement
            || RE_SECRET_LITERAL.find(token).is_some()
            || follows_secret_name(&before, declaring);

        let next_before = if masked {
            let trimmed_list = if let Some(lm) = RE_MASKED_LIST_ITEM.find(&before) {
                &before[..lm.start()]
            } else {
                &before
            };
            format!("{trimmed_list}'•••'")
        } else {
            format!("{before}{}", tail_chars(token, SECRET_LOOKBACK))
        };
        before = tail_chars(&next_before, SECRET_LOOKBACK).to_string();
        last = end;
        if masked {
            out.push(Span::lit(start, end));
        }
    }
    out
}

fn slots_by_paren(code: &str) -> Vec<(usize, Vec<(usize, usize)>)> {
    struct OpenGroup {
        open_idx: usize,
        close: u8,
        slots: Vec<(usize, usize)>,
    }
    let mut finished: HashMap<usize, Vec<(usize, usize)>> = HashMap::new();
    let mut order: Vec<usize> = Vec::new();
    let mut open: Vec<OpenGroup> = Vec::new();

    for (idx, b) in code.bytes().enumerate() {
        let close = match b {
            b'(' => Some(b')'),
            b'[' => Some(b']'),
            b'{' => Some(b'}'),
            _ => None,
        };
        if let Some(cl) = close {
            if b == b'(' {
                order.push(idx);
            }
            open.push(OpenGroup {
                open_idx: idx,
                close: cl,
                slots: vec![(idx + 1, code.len())],
            });
            continue;
        }
        if !matches!(b, b')' | b']' | b'}' | b',') {
            continue;
        }
        while b == b')' && open.last().is_some_and(|top| top.close != b')') {
            let popped = open.pop().unwrap();
            if popped.close == b')' {
                finished.insert(popped.open_idx, popped.slots);
            }
        }
        let Some(top) = open.last_mut() else {
            continue;
        };
        if b != b',' && b != top.close {
            continue;
        }
        if let Some(last_slot) = top.slots.last_mut() {
            last_slot.1 = idx;
        }
        if b == b',' {
            top.slots.push((idx + 1, code.len()));
        } else {
            let popped = open.pop().unwrap();
            if popped.close == b')' {
                finished.insert(popped.open_idx, popped.slots);
            }
        }
    }
    while let Some(popped) = open.pop() {
        if popped.close == b')' {
            finished.insert(popped.open_idx, popped.slots);
        }
    }
    order
        .into_iter()
        .filter_map(|idx| finished.remove(&idx).map(|slots| (idx, slots)))
        .collect()
}

struct SelectList {
    items: Vec<(usize, usize)>,
    union_next: Option<usize>,
}

fn select_lists(code: &str) -> HashMap<usize, SelectList> {
    struct Frame {
        list_key: Option<usize>,
        open: bool,
        union: bool,
    }
    let mut lists: HashMap<usize, SelectList> = HashMap::new();
    let mut frames = vec![Frame {
        list_key: None,
        open: false,
        union: false,
    }];
    let mut from = 0usize;

    let close_frame = |frame: &mut Frame, at: usize, lists: &mut HashMap<usize, SelectList>| {
        if frame.open
            && let Some(key) = frame.list_key
            && let Some(list) = lists.get_mut(&key)
            && let Some(last) = list.items.last_mut()
        {
            last.1 = at;
        }
        frame.open = false;
    };

    for m in RE_SELECT_PUNCTUATION.find_iter(code) {
        if m.start() < from {
            continue;
        }
        let word = code[m.range()].to_ascii_lowercase();
        if matches!(word.as_str(), "(" | "[" | "{") {
            frames.push(Frame {
                list_key: None,
                open: false,
                union: false,
            });
        } else if matches!(word.as_str(), ")" | "]" | "}") {
            let frame = frames.last_mut().unwrap();
            close_frame(frame, m.start(), &mut lists);
            if frames.len() > 1 {
                frames.pop();
            }
        } else if word == "," {
            let frame = frames.last_mut().unwrap();
            if !frame.open {
                continue;
            }
            if let Some(key) = frame.list_key
                && let Some(list) = lists.get_mut(&key)
            {
                if let Some(last) = list.items.last_mut() {
                    last.1 = m.start();
                }
                list.items.push((m.start() + 1, code.len()));
            }
        } else if word == ";" {
            for frame in &mut frames {
                close_frame(frame, m.start(), &mut lists);
            }
            frames = vec![Frame {
                list_key: None,
                open: false,
                union: false,
            }];
        } else if word == "select" {
            let frame = frames.last_mut().unwrap();
            close_frame(frame, m.start(), &mut lists);
            let lead_end =
                sticky_match(&RE_SELECT_LEAD, code, m.start()).map_or(m.end(), |lm| lm.end());
            from = lead_end;
            let prev_key = if frame.union { frame.list_key } else { None };
            lists.insert(
                m.start(),
                SelectList {
                    items: vec![(from, code.len())],
                    union_next: None,
                },
            );
            if let Some(pk) = prev_key
                && let Some(prev) = lists.get_mut(&pk)
            {
                prev.union_next = Some(m.start());
            }
            frame.list_key = Some(m.start());
            frame.open = true;
            frame.union = false;
        } else {
            let frame = frames.last_mut().unwrap();
            close_frame(frame, m.start(), &mut lists);
            frame.union = matches!(word.as_str(), "union" | "intersect" | "except")
                && frame.list_key.is_some();
        }
    }
    lists
}

fn positional_secret_spans(
    sql: &str,
    literals: &[(usize, usize)],
    quoted: &[(usize, usize)],
    comments: &[(usize, usize)],
) -> Vec<Span> {
    let context = blank_ranges(sql, comments);
    let code = blank_ranges(&context, quoted);
    let groups_ordered = slots_by_paren(&code);
    let groups_map: HashMap<usize, &[(usize, usize)]> = groups_ordered
        .iter()
        .map(|(k, v)| (*k, v.as_slice()))
        .collect();

    let mut secret = vec![0u8; sql.len()];
    let mut numbers: Vec<Span> = Vec::new();
    let mut paired: HashSet<usize> = HashSet::new();
    let mut lists: Option<HashMap<usize, SelectList>> = None;

    let named = |test: fn(&str) -> bool, start: usize, end: usize| -> bool {
        let name = js_trim_sql(&context[start..end]);
        name.chars().count() <= SECRET_LOOKBACK && test(name)
    };

    let after = |re: &Regex, at: usize| -> Option<usize> {
        if at > code.len() {
            return None;
        }
        sticky_match(re, &code, at).map(|m| m.end())
    };

    let end_of = |slots: &[(usize, usize)]| -> usize {
        slots.last().map_or(0, |&(_, e)| e.saturating_add(1))
    };

    let mask_slot = |column: (usize, usize),
                     slot: (usize, usize),
                     secret: &mut [u8],
                     numbers: &mut Vec<Span>| {
        let s = slot.0.min(secret.len());
        let e = slot.1.min(secret.len());
        for b in &mut secret[s..e] {
            *b = 1;
        }
        let value = &context[slot.0..slot.1];
        let trimmed = js_trim_sql(value);
        if RE_NUMERIC_VALUE.find(trimmed).is_none() {
            return;
        }
        let col_raw = &context[column.0..column.1];
        let name = col_raw.trim_end_matches(|c: char| {
            !(c.is_ascii_alphanumeric() || c == '_' || (c as u32) >= 0x80)
        });
        let probe = format!("{name}=1");
        if RE_SECRET_PAIR.find(&probe).is_some()
            && let Some(rel) = value.find(|c: char| !is_js_whitespace(c))
        {
            let from = slot.0 + rel;
            numbers.push(Span::masked(from, from + trimmed.len(), "•••"));
        }
    };

    let mask_tuples = |columns: &[(usize, usize)],
                       first: usize,
                       paired: &mut HashSet<usize>,
                       secret: &mut [u8],
                       numbers: &mut Vec<Span>| {
        if !paired.insert(first) {
            return;
        }
        let secrets: Vec<bool> = columns
            .iter()
            .map(|&(s, e)| named(is_secret_name, s, e))
            .collect();
        if !secrets.contains(&true) {
            return;
        }
        let mut at_opt = Some(first);
        while let Some(at) = at_opt {
            let Some(&tuple_slots) = groups_map.get(&at) else {
                break;
            };
            for (i, &slot) in tuple_slots.iter().enumerate() {
                if secrets.get(i).copied() == Some(true) {
                    mask_slot(columns[i], slot, secret, numbers);
                }
            }
            at_opt = after(&RE_TUPLE_TO_TUPLE, end_of(tuple_slots));
        }
    };

    for (open, slots) in &groups_ordered {
        if let Some(tuple) = after(&RE_COLUMNS_TO_TUPLE, end_of(slots)) {
            mask_tuples(slots, tuple, &mut paired, &mut secret, &mut numbers);
        }
        let cte = after(&RE_COLUMNS_TO_CTE_SELECT, end_of(slots));
        let select = cte.or_else(|| after(&RE_COLUMNS_TO_INSERT_SELECT, end_of(slots)));
        if let Some(sel) = select
            && (cte.is_some()
                || RE_INSERT_LEAD
                    .find(slice_before_chars(&code, *open, INSERT_LOOKBACK))
                    .is_some())
            && paired.insert(sel)
        {
            let secrets: Vec<bool> = slots
                .iter()
                .map(|&(s, e)| named(is_secret_name, s, e))
                .collect();
            if secrets.contains(&true) {
                let all_lists = lists.get_or_insert_with(|| select_lists(&code));
                let mut cur_opt = Some(sel);
                while let Some(cur) = cur_opt {
                    let Some(list) = all_lists.get(&cur) else {
                        break;
                    };
                    let star = list
                        .items
                        .iter()
                        .position(|&(s, e)| RE_STAR_ITEM.find(code[s..e].trim()).is_some());
                    for (i, &item) in list.items.iter().enumerate() {
                        if star == Some(i) {
                            continue;
                        }
                        let col_idx = match star {
                            None => Some(i),
                            Some(st) if i < st => Some(i),
                            Some(_) => (i + slots.len()).checked_sub(list.items.len()),
                        };
                        if let Some(ci) = col_idx
                            && secrets.get(ci).copied() == Some(true)
                        {
                            mask_slot(slots[ci], item, &mut secret, &mut numbers);
                        }
                    }
                    cur_opt = list.union_next;
                }
            }
        }
        if let Some(listed) = after(&RE_OPENS_VALUES, open + 1)
            && let Some(cols_open) = after(&RE_VALUES_TO_COLUMNS, end_of(slots))
            && let Some(&col_slots) = groups_map.get(&cols_open)
        {
            mask_tuples(col_slots, listed, &mut paired, &mut secret, &mut numbers);
        }
    }

    for call in RE_SET_CONFIG_OR_HEADERS.find_iter(&code) {
        let Some(&slots) = groups_map.get(&call.end()) else {
            continue;
        };
        let fn_name = call.group(1).map_or("", |r| &code[r]);
        if fn_name.eq_ignore_ascii_case("set_config") {
            if let (Some(&(s0, e0)), Some(&(s1, e1))) = (slots.first(), slots.get(1))
                && named(is_secret_key, s0, e0)
            {
                let s = s1.min(secret.len());
                let e = e1.min(secret.len());
                for b in &mut secret[s..e] {
                    *b = 1;
                }
            }
            continue;
        }
        for &(start, end) in slots {
            if let Some(eq_rel) = code[start..end].find('=')
                && named(is_secret_key, start, start + eq_rel)
            {
                let s = (start + eq_rel).min(secret.len());
                let e = end.min(secret.len());
                for b in &mut secret[s..e] {
                    *b = 1;
                }
            }
        }
    }

    let mut out: Vec<Span> = literals
        .iter()
        .filter(|&&(s, _)| secret.get(s) == Some(&1))
        .map(|&(s, e)| Span::lit(s, e))
        .collect();
    out.extend(numbers);
    out
}

fn lexer_secret_spans(sql: &str, is_body: bool) -> Vec<Span> {
    let mut literals = Vec::new();
    let mut quoted = Vec::new();
    let mut comments = Vec::new();
    let mut in_bodies = Vec::new();

    let mut i = 0usize;
    while i < sql.len() {
        if let Some(tok) = generic_sql_token(sql, i) {
            let end = tok.end;
            match tok.kind {
                TokenKind::Comment => comments.push((i, end)),
                TokenKind::String => {
                    quoted.push((i, end));
                    literals.push((i, end));
                    if sql.as_bytes()[i] == b'$'
                        && !is_body
                        && let Some(rel) = sql[i + 1..].find('$')
                    {
                        let from = i + 1 + rel + 1;
                        let body_end = if tok.closed {
                            end.saturating_sub(from - i)
                        } else {
                            end
                        };
                        if from <= body_end {
                            let body = &sql[from..body_end];
                            for sp in lexer_secret_spans(body, true) {
                                in_bodies.push(Span {
                                    start: from + sp.start,
                                    end: from + sp.end,
                                    mask: sp.mask,
                                });
                            }
                        }
                    }
                }
                TokenKind::Name => quoted.push((i, end)),
            }
            i = end;
        } else {
            let ch = sql[i..].chars().next().unwrap();
            i += ch.len_utf8();
        }
    }

    let secret_statement = !is_body && RE_SECRET_STATEMENT.find(&sql_code_only(sql)).is_some();
    let blanked = blank_ranges(sql, &comments);
    let mut out = secret_spans(sql, sql, &literals, secret_statement);
    if blanked != sql {
        out.extend(secret_spans(sql, &blanked, &literals, secret_statement));
    }
    out.extend(positional_secret_spans(sql, &literals, &quoted, &comments));
    out.extend(in_bodies);
    out
}

fn dialect_secret_spans(sql: &str, dialects: &[Dialect]) -> Vec<Span> {
    let bitmap = qualified_name_bitmap(sql);
    struct PreparedScan {
        code: String,
        literals: Vec<(usize, usize)>,
        quoted: Vec<(usize, usize)>,
        comments: Vec<(usize, usize)>,
    }
    let scans: Vec<PreparedScan> = dialects
        .iter()
        .map(|&d| {
            let scan = dialect_scan(sql, d);
            // `quoted` must include unfiltered `scan.literals` so qualified
            // `"t"."from"` names are still blanked in `code` under MySQL dialects.
            let mut quoted = scan.literals.clone();
            quoted.extend(scan.names);
            quoted.sort_by_key(|&(s, _)| s);
            let literals: Vec<(usize, usize)> = scan
                .literals
                .into_iter()
                .filter(|&(s, e)| !is_qualified_quoted_name(sql, &bitmap, s, e))
                .collect();
            PreparedScan {
                code: scan.code,
                literals,
                quoted,
                comments: scan.comments,
            }
        })
        .collect();

    let mut in_lit = vec![0u8; sql.len()];
    for scan in &scans {
        for &(s, e) in &scan.literals {
            for b in &mut in_lit[s..e] {
                *b = 1;
            }
        }
    }
    let mut merged_lits: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < sql.len() {
        if in_lit[i] == 0 {
            i += 1;
            continue;
        }
        let mut end = i;
        while end < sql.len() && in_lit[end] == 1 {
            end += 1;
        }
        merged_lits.push((i, end));
        i = end;
    }

    let secret_statement = scans
        .iter()
        .any(|s| RE_SECRET_STATEMENT.find(&s.code).is_some());

    let mut readings: Vec<&[(usize, usize)]> = vec![&merged_lits];
    for scan in &scans {
        if scan.literals != merged_lits {
            readings.push(&scan.literals);
        }
    }

    let mut contexts: Vec<String> = vec![sql.to_string()];
    for scan in &scans {
        let b = blank_ranges(sql, &scan.comments);
        if !contexts.contains(&b) {
            contexts.push(b);
        }
    }

    let mut out = Vec::new();
    for found in readings {
        for ctx in &contexts {
            out.extend(secret_spans(sql, ctx, found, secret_statement));
        }
    }
    for scan in &scans {
        out.extend(positional_secret_spans(
            sql,
            &scan.literals,
            &scan.quoted,
            &scan.comments,
        ));
    }
    out
}

fn secret_spans_on(sql: &str, engine: SqlEngine) -> Vec<Span> {
    let dialects = dialects_on(engine);
    let mut out = Vec::new();
    for text in line_comment_readings(sql) {
        if let Some(ds) = dialects {
            out.extend(dialect_secret_spans(&text, ds));
        } else {
            out.extend(lexer_secret_spans(&text, false));
        }
    }
    out
}

fn mask_spans(sql: &str, spans: Vec<Span>, engines: &[SqlEngine]) -> String {
    let replaced = if spans.is_empty() {
        sql.to_string()
    } else {
        replace_spans(sql, &merge_spans(spans))
    };
    mask_secret_fragments(&replaced, engines)
}

fn redact_sql_secrets(sql: &str, engine: SqlEngine) -> String {
    mask_spans(sql, secret_spans_on(sql, engine), &[engine])
}

fn unquoted_secret_spans(sql: &str, engines: &[SqlEngine]) -> Vec<Span> {
    let mut spans = secret_pair_spans(sql, engines);
    for m in RE_URL_CREDENTIALS.find_iter(sql) {
        spans.push(Span::masked(m.start() + 3, m.end() - 1, "•••"));
    }
    spans
}

fn dollar_quote_closes(sql: &str, start: usize) -> bool {
    let Some(m) = sticky_match(&RE_DOLLAR_TAG, sql, start) else {
        return false;
    };
    let tag = &sql[m.range()];
    sql[m.end()..].contains(tag)
}

/// Port of `redactSqlSecretsOnAnyEngine` (`src/shared/sqlStatements.ts:1126`).
pub fn redact_sql_secrets_on_any_engine(sql: &str) -> String {
    const ENGINES: [SqlEngine; 4] = [
        SqlEngine::Mysql,
        SqlEngine::Clickhouse,
        SqlEngine::Sqlserver,
        SqlEngine::Generic,
    ];
    let values = unquoted_secret_spans(sql, &ENGINES);
    let mut in_value = vec![0u8; sql.len()];
    for sp in &values {
        if sp.start == sp.end || sp.mask.is_none() {
            continue;
        }
        if in_value[sp.start] == 0 {
            in_value[sp.start] = 1;
        }
        for b in &mut in_value[sp.start + 1..sp.end] {
            *b = 2;
        }
    }

    let opens_no_quote = |sp: &Span| -> bool {
        if sql.as_bytes().get(sp.start) != Some(&b'$') {
            return false;
        }
        if sp.start > 0 && matches!(sql.as_bytes()[sp.start - 1], b'(' | b'|') {
            return false;
        }
        in_value[sp.start] == 2
            || (in_value[sp.start] == 1
                && sp.end == sql.len()
                && !dollar_quote_closes(sql, sp.start))
    };

    let mut all_spans: Vec<Span> = Vec::new();
    for engine in ENGINES {
        for sp in secret_spans_on(sql, engine) {
            if !opens_no_quote(&sp) {
                all_spans.push(sp);
            }
        }
    }
    all_spans.extend(values);

    let masked = mask_spans(sql, all_spans, &ENGINES);
    if masked == sql {
        return sql.to_string();
    }
    ENGINES
        .iter()
        .fold(masked, |text, &engine| redact_sql_secrets(&text, engine))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_key_sql_secret_patterns() {
        assert_ne!(
            redact_sql_secrets_on_any_engine("PRAGMA key = 's3cr3t';"),
            "PRAGMA key = 's3cr3t';"
        );
        assert_ne!(
            redact_sql_secrets_on_any_engine("SET app.signing = 'abc';"),
            "SET app.signing = 'abc';"
        );
        assert_ne!(
            redact_sql_secrets_on_any_engine(
                "INSERT INTO users (email, password) VALUES ('a@b.c', 'clave');"
            ),
            "INSERT INTO users (email, password) VALUES ('a@b.c', 'clave');"
        );
        assert_ne!(
            redact_sql_secrets_on_any_engine("SELECT * FROM s3('https://b', 'AKIA', 'sec');"),
            "SELECT * FROM s3('https://b', 'AKIA', 'sec');"
        );
        assert_eq!(
            redact_sql_secrets_on_any_engine("SELECT id, name FROM orders WHERE status = 'open';"),
            "SELECT id, name FROM orders WHERE status = 'open';"
        );
    }
}
