//! Decodes UTF-8 that arrives in arbitrary chunks.

use std::io::Read;
use std::sync::Mutex;

/// Holds back a character split across two chunks instead of replacing both halves.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        self.pending.extend_from_slice(chunk);
        let keep = incomplete_tail_len(&self.pending);
        let tail = self.pending.split_off(self.pending.len() - keep);
        let ready = std::mem::replace(&mut self.pending, tail);
        String::from_utf8_lossy(&ready).into_owned()
    }

    /// Whatever is left when the stream ends in the middle of a character.
    pub fn finish(&mut self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut self.pending)).into_owned()
    }
}

/// Read a pipe until it closes, handing over each piece of text as it arrives.
pub fn stream_text<R: Read>(pipe: Option<R>, mut on_text: impl FnMut(&str)) {
    let Some(mut reader) = pipe else {
        return;
    };
    let mut decoder = Utf8Stream::default();
    let mut chunk = [0u8; 4096];
    loop {
        let read = reader.read(&mut chunk).unwrap_or(0);
        let text = if read == 0 {
            decoder.finish()
        } else {
            decoder.push(&chunk[..read])
        };
        if !text.is_empty() {
            on_text(&text);
        }
        if read == 0 {
            break;
        }
    }
}

/// Append text up to `max_bytes`, never splitting a character.
pub fn append_bounded(sink: &Mutex<String>, text: &str, max_bytes: usize) {
    let mut sink = sink.lock().expect("output mutex");
    let mut end = text.len().min(max_bytes.saturating_sub(sink.len()));
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    sink.push_str(&text[..end]);
}

fn incomplete_tail_len(bytes: &[u8]) -> usize {
    match bytes.utf8_chunks().last() {
        Some(chunk) if !chunk.invalid().is_empty() => {
            let tail = chunk.invalid();
            match std::str::from_utf8(tail) {
                Err(err) if err.error_len().is_none() => tail.len(),
                _ => 0,
            }
        }
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_split_characters_and_still_replaces_invalid_bytes() {
        let text = "a\u{f1}\u{20ac}\u{1f600}z";
        let mut stream = Utf8Stream::default();
        let joined: String = text.as_bytes().chunks(1).map(|b| stream.push(b)).collect();
        assert_eq!(joined, text);
        assert_eq!(stream.finish(), "");

        assert_eq!(stream.push(b"x\xffy"), "x\u{fffd}y");
        assert_eq!(stream.push(b"\xe2\x82"), "");
        assert_eq!(stream.finish(), "\u{fffd}");
    }
}
