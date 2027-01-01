use pyo3::prelude::*;
use std::collections::HashMap;

const CM: u32 = 0xec00;
const DT: u32 = 0xeb00;
const BAM: u8 = 0x20;
const RTS: u8 = 0x10;
const ABORT: u8 = 0xff;

struct Session {
    last_activity: f64,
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
        // Expiry is relative to the last session activity (announcement or valid DT packet).
        self.sessions.retain(|_, session| {
            (timestamp - session.last_activity).partial_cmp(&self.timeout)
                != Some(std::cmp::Ordering::Greater)
        });
        let pgn = super::extract_pgn(can_id);
        let sa = can_id as u8;
        let da = (can_id >> 8) as u8;
        if pgn == CM && data.len() >= 8 {
            let length = u16::from_le_bytes([data[1], data[2]]) as usize;
            // A count that does not match the size accepts no packets. The session still
            // opens: it ends an earlier one with the same key and absorbs what follows.
            let count = match data[3] as usize {
                n if length > 8 && n == length.div_ceil(7) => n,
                _ => 0,
            };
            match data[0] {
                BAM | RTS => {
                    let (dest, protocol) = if data[0] == BAM {
                        (255, "BAM")
                    } else {
                        (da, "RTS/CTS")
                    };
                    self.sessions.insert(
                        (channel.to_owned(), sa, dest),
                        Session {
                            last_activity: timestamp,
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
        // BAM data always goes to the global address. A packet addressed to one unit never
        // belongs to the sender's open BAM, so without its own session it is ignored.
        let key = (channel.to_owned(), sa, da);
        let session = self.sessions.get_mut(&key)?;
        if session.packets.is_empty() {
            session.last_activity = timestamp;
            return None;
        }
        let index = data[0].checked_sub(1)? as usize;
        let slot = session.packets.get_mut(index)?;
        // A short packet would shift every byte after it, so it is not stored.
        if data.len() - 1 < (session.length - index * 7).min(7) {
            return None;
        }
        session.last_activity = timestamp;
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
        tp.feed("a", 1., 0xebff01, &[2, 0, 0]);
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
    fn announcement_with_wrong_packet_count_never_completes() {
        for (ctrl, cm, dt) in [(BAM, 0xecff01, 0xebff01), (RTS, 0xec0201, 0xeb0201)] {
            for (length, count) in [(22, 2), (22, 5), (14, 3), (9, 1), (8, 2), (0, 0)] {
                let mut tp = TransportReassembler::new(5.);
                // An earlier valid transfer with the same key, one packet short.
                tp.feed("a", 0., cm, &[ctrl, 14, 0, 2, 255, 4, 240, 0]);
                tp.feed("a", 0.1, dt, &[1; 8]);
                tp.feed("a", 0.2, cm, &[ctrl, length, 0, count, 255, 4, 240, 0]);
                for seq in [2, 1, 2, 3, 4, 5] {
                    assert!(tp.feed("a", 0.3, dt, &[seq; 8]).is_none());
                }
                assert_eq!(tp.pending(), 1);
                tp.feed("a", 5.31, 0, &[]);
                assert_eq!(tp.pending(), 0);
            }
        }
    }

    #[test]
    fn packets_of_a_rejected_rts_do_not_enter_a_broadcast() {
        let mut tp = TransportReassembler::new(5.);
        tp.feed("a", 0., 0xecff01, &ANNOUNCE);
        tp.feed("a", 0., 0xec0201, &[RTS, 22, 0, 2, 255, 4, 240, 0]);
        tp.feed("a", 0.1, 0xebff01, &[1, 1, 2, 3, 4, 5, 6, 7]);
        assert!(tp.feed("a", 0.2, 0xeb0201, &[2; 8]).is_none());
        let done = tp.feed("a", 0.3, 0xebff01, &[2, 8, 9]).expect("BAM");
        assert_eq!(done.5, (1..=9).collect::<Vec<u8>>());
    }

    #[test]
    fn packets_addressed_to_one_unit_never_enter_a_broadcast() {
        let mut tp = TransportReassembler::new(5.);
        tp.feed("a", 0., 0xecff01, &ANNOUNCE);
        for seq in [1, 2] {
            assert!(tp.feed("a", 0.1, 0xeb0201, &[seq; 8]).is_none());
        }
        tp.feed("a", 0.2, 0xebff01, &[1, 1, 2, 3, 4, 5, 6, 7]);
        assert!(tp.feed("a", 0.3, 0xeb0201, &[2; 8]).is_none());
        let done = tp.feed("a", 0.4, 0xebff01, &[2, 8, 9]).expect("BAM");
        assert_eq!(done.5, (1..=9).collect::<Vec<u8>>());

        // They do not keep the broadcast alive either.
        tp.feed("a", 1., 0xecff01, &ANNOUNCE);
        tp.feed("a", 5., 0xeb0201, &[1; 8]);
        tp.feed("a", 6.01, 0, &[]);
        assert_eq!(tp.pending(), 0);
    }

    #[test]
    fn packets_after_an_aborted_rts_do_not_enter_a_broadcast() {
        let mut tp = TransportReassembler::new(5.);
        tp.feed("a", 0., 0xecff01, &ANNOUNCE);
        tp.feed("a", 0.1, 0xec0201, &[RTS, 14, 0, 2, 255, 4, 240, 0]);
        tp.feed("a", 0.2, 0xec0102, &[ABORT; 8]);
        tp.feed("a", 0.3, 0xebff01, &[1, 1, 2, 3, 4, 5, 6, 7]);
        assert!(tp.feed("a", 0.4, 0xeb0201, &[2; 8]).is_none());
        assert_eq!(tp.pending(), 1);
    }

    #[test]
    fn short_data_packet_is_not_stored() {
        let mut tp = TransportReassembler::new(5.);
        tp.feed("a", 0., 0xecff01, &ANNOUNCE);
        tp.feed("a", 1., 0xebff01, &[1, 1, 2, 3, 4, 5, 6]);
        assert!(tp.feed("a", 1., 0xebff01, &[2, 8, 9]).is_none());
        tp.feed("a", 1., 0xebff01, &[2, 0]);
        let done = tp.feed("a", 2., 0xebff01, &[1, 1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(done.expect("full repeat").5, (1..=9).collect::<Vec<u8>>());

        // The last packet needs the remaining bytes, and a short one is no activity.
        tp.feed("a", 3., 0xecff01, &ANNOUNCE);
        tp.feed("a", 4., 0xebff01, &[1, 1, 2, 3, 4, 5, 6, 7]);
        assert!(tp.feed("a", 8., 0xebff01, &[2, 8]).is_none());
        tp.feed("a", 9.01, 0, &[]);
        assert_eq!(tp.pending(), 0);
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

    #[test]
    fn long_bam_with_steady_spacing_survives_past_session_timeout() {
        let mut tp = TransportReassembler::new(5.);
        let total_bytes: u16 = 182;
        let packets: u8 = 26;
        let announce = [
            BAM,
            (total_bytes & 0xff) as u8,
            (total_bytes >> 8) as u8,
            packets,
            0xff,
            0xca,
            0xfe,
            0x00,
        ];
        tp.feed("CAN1", 0., 0x1cec_ff00, &announce);
        let mut result = None;
        for seq in 1..=packets {
            let dt = [seq, seq, seq, seq, seq, seq, seq, seq];
            result = tp.feed("CAN1", f64::from(seq) * 0.2, 0x1ceb_ff00, &dt);
        }
        let (pgn, da, protocol, length, count, payload) = result.expect("long BAM should complete");
        assert_eq!(
            (pgn, da, protocol, length, count),
            (65226, 255, "BAM", 182, 26)
        );
        assert_eq!(payload.len(), 182);
        assert!(tp.sessions.is_empty());

        // Stalled session still expires when idle longer than timeout after last DT.
        tp.feed("CAN1", 10., 0x1cec_ff00, &ANNOUNCE);
        tp.feed("CAN1", 12., 0x1ceb_ff00, &[1, 1, 2, 3, 4, 5, 6, 7]);
        assert!(tp
            .feed("CAN1", 17.01, 0x1ceb_ff00, &[2, 8, 9, 0xff])
            .is_none());
        assert!(tp.sessions.is_empty());
    }
}
