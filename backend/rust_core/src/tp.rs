use pyo3::prelude::*;
use std::collections::HashMap;

const CM: u32 = 0xec00;
const DT: u32 = 0xeb00;
const BAM: u8 = 0x20;
const RTS: u8 = 0x10;
const ABORT: u8 = 0xff;

struct Session {
    started: f64,
    pgn: u32,
    protocol: &'static str,
    length: usize,
    packets: Vec<Option<Vec<u8>>>,
    missing: usize,
}

// Target PGN, destination, protocol, advertised length/count, assembled bytes.
type Completed = (u32, u8, &'static str, usize, usize, Vec<u8>);

#[pyclass(module = "macvector_rust_core")]
pub struct TransportReassembler {
    timeout: f64,
    sessions: HashMap<(String, u8, u8), Session>,
}

impl TransportReassembler {
    pub fn pending(&self) -> usize {
        self.sessions.len()
    }
}

#[pymethods]
impl TransportReassembler {
    fn pending_count(&self) -> usize {
        self.pending()
    }
    #[new]
    pub fn new(timeout: f64) -> Self {
        Self {
            timeout,
            sessions: HashMap::new(),
        }
    }

    fn reset(&mut self) {
        self.sessions.clear();
    }

    pub fn feed(
        &mut self,
        channel: &str,
        timestamp: f64,
        can_id: u32,
        data: &[u8],
    ) -> Option<Completed> {
        // Expiry is relative to the announcement, including on unrelated traffic.
        self.sessions.retain(|_, session| {
            (timestamp - session.started).partial_cmp(&self.timeout)
                != Some(std::cmp::Ordering::Greater)
        });
        let pgn = super::extract_pgn(can_id);
        let sa = can_id as u8;
        let da = (can_id >> 8) as u8;
        if pgn == CM && data.len() >= 8 {
            let length = u16::from_le_bytes([data[1], data[2]]) as usize;
            let count = data[3] as usize;
            match data[0] {
                BAM | RTS if length > 8 && count >= 2 => {
                    let (dest, protocol) = if data[0] == BAM {
                        (255, "BAM")
                    } else {
                        (da, "RTS/CTS")
                    };
                    self.sessions.insert(
                        (channel.to_owned(), sa, dest),
                        Session {
                            started: timestamp,
                            pgn: u32::from_le_bytes([data[5], data[6], data[7], 0]),
                            protocol,
                            length,
                            packets: vec![None; count],
                            missing: count,
                        },
                    );
                }
                ABORT => {
                    self.sessions.remove(&(channel.to_owned(), sa, da));
                    self.sessions.remove(&(channel.to_owned(), da, sa));
                }
                // Passive capture: CTS and EOM ACK do not gate DT reception.
                _ => {}
            }
            return None;
        }
        if pgn != DT || data.len() < 2 {
            return None;
        }
        let mut key = (channel.to_owned(), sa, da);
        if da != 255 && !self.sessions.contains_key(&key) {
            key.2 = 255;
        }
        let session = self.sessions.get_mut(&key)?;
        let index = data[0].checked_sub(1)? as usize;
        let slot = session.packets.get_mut(index)?;
        if slot.replace(data[1..data.len().min(8)].to_vec()).is_none() {
            session.missing -= 1;
        }
        if session.missing != 0 {
            return None;
        }
        let completed = self.sessions.remove(&key)?;
        let count = completed.packets.len();
        let payload = completed
            .packets
            .into_iter()
            .flatten()
            .flatten()
            .take(completed.length)
            .collect();
        Some((
            completed.pgn,
            key.2,
            completed.protocol,
            completed.length,
            count,
            payload,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ANNOUNCE: [u8; 8] = [BAM, 9, 0, 2, 255, 4, 240, 0];
    #[test]
    fn broadcast_duplicate_and_timeout_boundary() {
        let mut tp = TransportReassembler::new(5.);
        tp.feed("a", 0., 0xecff01, &ANNOUNCE);
        tp.feed("a", 1., 0xeb0201, &[2, 0]);
        tp.feed("a", 2., 0xebff01, &[2, 8, 9, 10]);
        assert!(tp.feed("b", 3., 0xebff01, &[1, 1]).is_none());
        assert_eq!(
            tp.feed("a", 5., 0xebff01, &[1, 1, 2, 3, 4, 5, 6, 7]),
            Some((0xf004, 255, "BAM", 9, 2, (1..=9).collect()))
        );
        tp.feed("a", 6., 0xecff01, &ANNOUNCE);
        tp.feed("a", 11.01, 0, &[]);
        assert!(tp.sessions.is_empty());
    }

    #[test]
    fn reverse_abort_is_peer_specific() {
        let mut tp = TransportReassembler::new(5.);
        let mut rts = ANNOUNCE;
        rts[0] = RTS;
        tp.feed("a", 0., 0xec0201, &rts);
        tp.feed("a", 0., 0xec0301, &rts);
        tp.feed("a", 1., 0xec0102, &[ABORT; 8]);
        assert_eq!(tp.sessions.len(), 1);
        assert!(tp.sessions.contains_key(&("a".into(), 1, 3)));
        tp.reset();
        assert!(tp.sessions.is_empty());
    }
}
