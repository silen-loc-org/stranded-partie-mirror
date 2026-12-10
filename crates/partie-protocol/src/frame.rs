//! Binary frame layouts. All integers and floats are little-endian.
//!
//! Client → relay:
//!
//! ```text
//! [flags u8] [target u16, only for ROUTE_DIRECT] [payload ...]
//! flags = route (bits 0-1) | FLAG_PERSIST (bit 2)
//! ```
//!
//! Relay → client, first byte is the kind:
//!
//! ```text
//! KIND_LIVE    [0] [from u16] [payload ...]
//! KIND_EVENT   [1] [from u16] [seq u64] [at f64] [payload ...]
//! KIND_HISTORY [2] [count u32] { [from u16] [seq u64] [at f64] [len u32] [payload] } * count
//! KIND_LIVE_AT [3] [from u16] [at f64] [payload ...]
//! ```
//!
//! `KIND_LIVE_AT` replaces `KIND_LIVE` for clients that asked for it in their
//! `hello` (`stamps: true`): the same ephemeral event plus the relay's receive
//! time, so clients can measure how long events take to reach them.

use thiserror::Error;

use crate::PeerId;

/// Mask selecting the route bits of the client flags byte.
pub const ROUTE_MASK: u8 = 0b0000_0011;
/// Deliver to everyone in the room except the sender.
pub const ROUTE_OTHERS: u8 = 0;
/// Deliver to everyone in the room, the sender included.
pub const ROUTE_ALL: u8 = 1;
/// Deliver to one peer; a `u16` target follows the flags byte.
pub const ROUTE_DIRECT: u8 = 2;
/// Store the event in the room history (only with `ROUTE_OTHERS` / `ROUTE_ALL`).
pub const FLAG_PERSIST: u8 = 0b0000_0100;

/// Relay → client: an ephemeral event.
pub const KIND_LIVE: u8 = 0;
/// Relay → client: a persisted event with sequence number and timestamp.
pub const KIND_EVENT: u8 = 1;
/// Relay → client: a batch of persisted events replayed from history.
pub const KIND_HISTORY: u8 = 2;
/// Relay → client: an ephemeral event with the relay's receive time (opt-in, see the module docs).
pub const KIND_LIVE_AT: u8 = 3;

const EVENT_HEADER: usize = 1 + 2 + 8 + 8;
const HISTORY_ENTRY_HEADER: usize = 2 + 8 + 8 + 4;

/// Where a client event should go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    /// Everyone in the room but the sender.
    Others,
    /// Everyone in the room.
    All,
    /// A single peer in the same room.
    Direct(PeerId),
}

/// A decoded client binary frame borrowing its payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClientFrame<'a> {
    /// Destination.
    pub route: Route,
    /// Whether to keep the event in the room history.
    pub persist: bool,
    /// Opaque game payload.
    pub payload: &'a [u8],
}

/// A persisted event, as stored and replayed.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredEvent {
    /// Per-room sequence number, starting at 1.
    pub seq: u64,
    /// Time the relay received it, in Unix milliseconds.
    pub at: f64,
    /// Sender's peer id at the time.
    pub from: PeerId,
    /// Opaque game payload.
    pub payload: Vec<u8>,
}

/// Why a client frame was rejected.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrameError {
    /// The frame had no flags byte.
    #[error("empty frame")]
    Empty,
    /// The frame exceeds [`crate::MAX_FRAME_BYTES`].
    #[error("frame too large ({0} bytes)")]
    TooLarge(usize),
    /// Unknown route bits or flags.
    #[error("invalid flags {0:#04x}")]
    BadFlags(u8),
    /// A direct frame without its target.
    #[error("direct frame without target")]
    MissingTarget,
}

/// Decode a binary frame sent by a client.
///
/// # Errors
///
/// Returns a [`FrameError`] for empty or oversized frames, unknown flags,
/// persisted direct messages, and direct frames without a target.
///
/// # Examples
///
/// ```
/// use partie_protocol::{parse_client_frame, Route, FLAG_PERSIST, ROUTE_ALL};
/// let frame = parse_client_frame(&[ROUTE_ALL | FLAG_PERSIST, 9, 9]).unwrap();
/// assert_eq!(frame.route, Route::All);
/// assert!(frame.persist);
/// assert_eq!(frame.payload, &[9, 9]);
/// ```
pub fn parse_client_frame(buf: &[u8]) -> Result<ClientFrame<'_>, FrameError> {
    let (&flags, rest) = buf.split_first().ok_or(FrameError::Empty)?;
    if buf.len() > crate::MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge(buf.len()));
    }
    if flags & !(ROUTE_MASK | FLAG_PERSIST) != 0 {
        return Err(FrameError::BadFlags(flags));
    }
    let persist = flags & FLAG_PERSIST != 0;
    match flags & ROUTE_MASK {
        ROUTE_OTHERS => Ok(ClientFrame {
            route: Route::Others,
            persist,
            payload: rest,
        }),
        ROUTE_ALL => Ok(ClientFrame {
            route: Route::All,
            persist,
            payload: rest,
        }),
        ROUTE_DIRECT if !persist => {
            let (target, payload) = rest.split_at_checked(2).ok_or(FrameError::MissingTarget)?;
            let target = PeerId(u16::from_le_bytes([target[0], target[1]]));
            Ok(ClientFrame {
                route: Route::Direct(target),
                persist,
                payload,
            })
        }
        _ => Err(FrameError::BadFlags(flags)),
    }
}

/// Encode an ephemeral event for delivery.
#[must_use]
pub fn encode_live(from: PeerId, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(3 + payload.len());
    out.push(KIND_LIVE);
    out.extend_from_slice(&from.0.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// Encode an ephemeral event with the time the relay received it (Unix ms).
#[must_use]
pub fn encode_live_at(from: PeerId, at: f64, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(11 + payload.len());
    out.push(KIND_LIVE_AT);
    out.extend_from_slice(&from.0.to_le_bytes());
    out.extend_from_slice(&at.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// Encode a persisted event for live delivery.
#[must_use]
pub fn encode_event(event: &StoredEvent) -> Vec<u8> {
    let mut out = Vec::with_capacity(EVENT_HEADER + event.payload.len());
    out.push(KIND_EVENT);
    out.extend_from_slice(&event.from.0.to_le_bytes());
    out.extend_from_slice(&event.seq.to_le_bytes());
    out.extend_from_slice(&event.at.to_le_bytes());
    out.extend_from_slice(&event.payload);
    out
}

/// Encode replayed events into history frames of at most about `max_bytes`
/// each (a single oversized event still gets its own frame).
#[must_use]
pub fn encode_history(events: &[StoredEvent], max_bytes: usize) -> Vec<Vec<u8>> {
    let mut frames = Vec::new();
    let mut start = 0;
    while start < events.len() {
        let mut size = 5;
        let mut end = start;
        while end < events.len() {
            let entry = HISTORY_ENTRY_HEADER + events[end].payload.len();
            if end > start && size + entry > max_bytes {
                break;
            }
            size += entry;
            end += 1;
        }
        frames.push(encode_history_frame(&events[start..end], size));
        start = end;
    }
    frames
}

fn encode_history_frame(events: &[StoredEvent], size: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(size);
    out.push(KIND_HISTORY);
    let count = u32::try_from(events.len()).expect("history batches are far below u32::MAX");
    out.extend_from_slice(&count.to_le_bytes());
    for event in events {
        out.extend_from_slice(&event.from.0.to_le_bytes());
        out.extend_from_slice(&event.seq.to_le_bytes());
        out.extend_from_slice(&event.at.to_le_bytes());
        let len =
            u32::try_from(event.payload.len()).expect("payloads are bounded by MAX_FRAME_BYTES");
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&event.payload);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(seq: u64, payload: &[u8]) -> StoredEvent {
        StoredEvent {
            seq,
            at: 1.5,
            from: PeerId(3),
            payload: payload.to_vec(),
        }
    }

    #[test]
    fn parses_direct_frames_with_target() {
        let frame = parse_client_frame(&[ROUTE_DIRECT, 0x34, 0x12, 7]).unwrap();
        assert_eq!(frame.route, Route::Direct(PeerId(0x1234)));
        assert_eq!(frame.payload, &[7]);
    }

    #[test]
    fn rejects_persisted_direct_frames_and_unknown_flags() {
        assert_eq!(
            parse_client_frame(&[ROUTE_DIRECT | FLAG_PERSIST, 1, 0]),
            Err(FrameError::BadFlags(6))
        );
        assert_eq!(parse_client_frame(&[3]), Err(FrameError::BadFlags(3)));
        assert_eq!(parse_client_frame(&[0x80]), Err(FrameError::BadFlags(0x80)));
        assert_eq!(parse_client_frame(&[]), Err(FrameError::Empty));
        assert_eq!(
            parse_client_frame(&[ROUTE_DIRECT, 1]),
            Err(FrameError::MissingTarget)
        );
    }

    #[test]
    fn encodes_live_and_event_headers() {
        assert_eq!(encode_live(PeerId(0x0102), &[9]), vec![KIND_LIVE, 2, 1, 9]);
        let stamped = encode_live_at(PeerId(0x0102), 2.5, &[9]);
        assert_eq!(&stamped[..3], &[KIND_LIVE_AT, 2, 1]);
        assert_eq!(
            f64::from_le_bytes(stamped[3..11].try_into().unwrap()).to_bits(),
            2.5f64.to_bits()
        );
        assert_eq!(&stamped[11..], &[9]);
        let bytes = encode_event(&event(5, &[1, 2]));
        assert_eq!(bytes[0], KIND_EVENT);
        assert_eq!(u64::from_le_bytes(bytes[3..11].try_into().unwrap()), 5);
        assert_eq!(
            f64::from_le_bytes(bytes[11..19].try_into().unwrap()).to_bits(),
            1.5f64.to_bits()
        );
        assert_eq!(&bytes[19..], &[1, 2]);
    }

    #[test]
    fn splits_history_into_bounded_frames() {
        let events: Vec<_> = (1..=10).map(|s| event(s, &[0; 100])).collect();
        let frames = encode_history(&events, 300);
        assert_eq!(frames.len(), 5);
        let total: u32 = frames
            .iter()
            .map(|f| u32::from_le_bytes(f[1..5].try_into().unwrap()))
            .sum();
        assert_eq!(total, 10);
        assert!(encode_history(&[], 300).is_empty());
    }
}
