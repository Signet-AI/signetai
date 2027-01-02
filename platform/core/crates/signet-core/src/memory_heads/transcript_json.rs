use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;

pub(crate) const SURROGATE: char = '\u{fdd0}';
pub(crate) const ESCAPED: &str = "\u{fdd0}n";
const SURROGATE_OFFSET: u16 = 0x800;

enum Node {
    Object(HashMap<String, usize>),
    Array(Vec<usize>),
    String(String),
    True,
    Null,
    Other,
}

#[derive(Clone, Copy)]
pub(crate) struct Json<'a> {
    nodes: &'a [Node],
    index: usize,
}

impl<'a> Json<'a> {
    fn node(self) -> &'a Node {
        &self.nodes[self.index]
    }

    pub(crate) fn get(self, key: &str) -> Option<Self> {
        match self.node() {
            Node::Object(fields) => Some(Self {
                index: *fields.get(key)?,
                ..self
            }),
            _ => None,
        }
    }

    pub(crate) fn array(self) -> Option<impl ExactSizeIterator<Item = Self> + 'a> {
        match self.node() {
            Node::Array(values) => Some(values.iter().map(move |index| Self {
                index: *index,
                ..self
            })),
            _ => None,
        }
    }

    pub(crate) fn text(self) -> Option<&'a str> {
        match self.node() {
            Node::String(value) => Some(value),
            _ => None,
        }
    }

    pub(crate) fn decoded(self) -> Option<Cow<'a, str>> {
        let text = self.text()?;
        if !text.contains(SURROGATE) {
            return Some(text.into());
        }
        let units: Vec<u16> = units(text, true).collect();
        Some(String::from_utf16_lossy(&units).into())
    }

    pub(crate) fn is_object(self) -> bool {
        matches!(self.node(), Node::Object(_))
    }
    pub(crate) fn is_null(self) -> bool {
        matches!(self.node(), Node::Null)
    }
    pub(crate) fn is_true(self) -> bool {
        matches!(self.node(), Node::True)
    }
}

#[derive(Clone, Copy)]
enum State {
    ArrayFirst,
    ArrayValue,
    ArrayAfter,
    ObjectFirst,
    ObjectKey,
    ObjectAfter,
}

pub(crate) struct Document(Vec<Node>);

impl Document {
    pub(crate) fn root(&self) -> Json<'_> {
        Json {
            nodes: &self.0,
            index: 0,
        }
    }
}

pub(crate) fn parse(mut input: &str) -> Option<Document> {
    let mut stack = Vec::new();
    let mut nodes = Vec::new();
    value(&mut input, &mut nodes, &mut stack)?;
    while let Some(&(parent, state)) = stack.last() {
        input = whitespace(input);
        match state {
            State::ArrayFirst | State::ArrayValue => {
                if matches!(state, State::ArrayFirst) && take(&mut input, "]") {
                    stack.pop();
                    continue;
                }
                let index = nodes.len();
                let Node::Array(children) = &mut nodes[parent] else {
                    return None;
                };
                children.push(index);
                *stack.last_mut()? = (parent, State::ArrayAfter);
                value(&mut input, &mut nodes, &mut stack)?;
            }
            State::ObjectFirst | State::ObjectKey => {
                if matches!(state, State::ObjectFirst) && take(&mut input, "}") {
                    stack.pop();
                    continue;
                }
                let key = string(&mut input)?;
                input = whitespace(input);
                if !take(&mut input, ":") {
                    return None;
                }
                let index = nodes.len();
                let Node::Object(fields) = &mut nodes[parent] else {
                    return None;
                };
                fields.insert(key, index);
                *stack.last_mut()? = (parent, State::ObjectAfter);
                value(&mut input, &mut nodes, &mut stack)?;
            }
            State::ArrayAfter | State::ObjectAfter => {
                let array = matches!(state, State::ArrayAfter);
                if take(&mut input, if array { "]" } else { "}" }) {
                    stack.pop();
                } else if take(&mut input, ",") {
                    *stack.last_mut()? = (
                        parent,
                        if array {
                            State::ArrayValue
                        } else {
                            State::ObjectKey
                        },
                    );
                } else {
                    return None;
                }
            }
        }
    }
    whitespace(input).is_empty().then_some(Document(nodes))
}

fn whitespace(input: &str) -> &str {
    input.trim_start_matches([' ', '\t', '\r', '\n'])
}

fn take(input: &mut &str, prefix: &str) -> bool {
    if let Some(rest) = input.strip_prefix(prefix) {
        *input = rest;
        true
    } else {
        false
    }
}

fn value(input: &mut &str, nodes: &mut Vec<Node>, stack: &mut Vec<(usize, State)>) -> Option<()> {
    *input = whitespace(input);
    let node = match input.as_bytes().first()? {
        b'{' => {
            *input = &input[1..];
            stack.push((nodes.len(), State::ObjectFirst));
            Node::Object(HashMap::new())
        }
        b'[' => {
            *input = &input[1..];
            stack.push((nodes.len(), State::ArrayFirst));
            Node::Array(Vec::new())
        }
        b'"' => Node::String(string(input)?),
        b't' if take(input, "true") => Node::True,
        b'f' if take(input, "false") => Node::Other,
        b'n' if take(input, "null") => Node::Null,
        b'-' | b'0'..=b'9' => {
            static NUMBER: OnceLock<Regex> = OnceLock::new();
            let number = NUMBER.get_or_init(|| {
                Regex::new(r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
                    .expect("JSON number grammar")
            });
            *input = &input[number.find(input)?.end()..];
            Node::Other
        }
        _ => return None,
    };
    nodes.push(node);
    Some(())
}

fn hex(input: &mut &str) -> Option<u16> {
    let digits = input.get(..4)?.as_bytes();
    let mut value = 0;
    for digit in digits {
        value = (value << 4) | u16::try_from(char::from(*digit).to_digit(16)?).ok()?;
    }
    *input = &input[4..];
    Some(value)
}

fn push(output: &mut String, value: char) {
    if value == SURROGATE {
        output.push_str(ESCAPED);
    } else {
        output.push(value);
    }
}

fn string(input: &mut &str) -> Option<String> {
    if !take(input, "\"") {
        return None;
    }
    let mut output = String::new();
    loop {
        let length =
            input.find(|ch: char| ch == '"' || ch == '\\' || ch < ' ' || ch == SURROGATE)?;
        output.push_str(&input[..length]);
        *input = &input[length..];
        if take(input, "\"") {
            return Some(output);
        }
        if take(input, "\u{fdd0}") {
            output.push_str(ESCAPED);
            continue;
        }
        if !take(input, "\\") {
            return None;
        }
        let escaped = match input.as_bytes().first()? {
            b'"' => '"',
            b'\\' => '\\',
            b'/' => '/',
            b'b' => '\u{8}',
            b'f' => '\u{c}',
            b'n' => '\n',
            b'r' => '\r',
            b't' => '\t',
            b'u' => {
                *input = &input[1..];
                let unit = hex(input)?;
                if let Some(decoded) = char::from_u32(u32::from(unit)) {
                    push(&mut output, decoded);
                    continue;
                }
                if (0xd800..=0xdbff).contains(&unit)
                    && let Some(mut rest) = input.strip_prefix("\\u")
                {
                    let next = hex(&mut rest)?;
                    if (0xdc00..=0xdfff).contains(&next) {
                        let pair = 0x10000
                            + ((u32::from(unit) - 0xd800) << 10)
                            + (u32::from(next) - 0xdc00);
                        push(&mut output, char::from_u32(pair)?);
                        *input = rest;
                        continue;
                    }
                }
                output.push(SURROGATE);
                output.push(char::from_u32(u32::from(unit + SURROGATE_OFFSET))?);
                continue;
            }
            _ => return None,
        };
        *input = &input[1..];
        output.push(escaped);
    }
}

pub(crate) fn units(evidence: &str, encoded: bool) -> impl Iterator<Item = u16> + '_ {
    let mut scalars = evidence.chars();
    std::iter::from_fn(move || {
        let scalar = scalars.next()?;
        if encoded && scalar == SURROGATE {
            let escape = scalars.next()?;
            if ('\u{e000}'..='\u{e7ff}').contains(&escape) {
                return Some(([escape as u16 - SURROGATE_OFFSET, 0], 1));
            }
        }
        let mut units = [0; 2];
        let len = scalar.encode_utf16(&mut units).len();
        Some((units, len))
    })
    .flat_map(|(units, len)| units.into_iter().take(len))
}
