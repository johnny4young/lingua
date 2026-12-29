//! Decodes UTF-8 that arrives in arbitrary chunks.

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
