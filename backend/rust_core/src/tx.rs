use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBool, PyFloat, PyInt};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const SPIN_LEAD: Duration = Duration::from_micros(1500);
const YIELD_LEAD: Duration = Duration::from_micros(200);
const MIN_PERIOD_MS: u64 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TickAction {
    Continue,
    Backoff(Duration),
    Stop,
}

pub(crate) struct StopState {
    stop_flag: AtomicBool,
    mutex: Mutex<bool>,
    cvar: Condvar,
}

impl StopState {
    pub(crate) fn new() -> Self {
        Self {
            stop_flag: AtomicBool::new(false),
            mutex: Mutex::new(false),
            cvar: Condvar::new(),
        }
    }

    #[inline]
    pub(crate) fn is_stopped(&self) -> bool {
        self.stop_flag.load(Ordering::Acquire)
    }

    pub(crate) fn request_stop(&self) {
        self.stop_flag.store(true, Ordering::Release);
        let mut stopped = self.mutex.lock().unwrap_or_else(|e| e.into_inner());
        *stopped = true;
        self.cvar.notify_all();
    }
}

#[cfg(target_os = "macos")]
fn boost_thread_priority() {
    unsafe {
        let _ =
            libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
}

#[cfg(not(target_os = "macos"))]
fn boost_thread_priority() {}

/// Monotonic deadline advancement with zero cumulative drift and overrun protection (no burst flood).
/// Ensures the next slot stays aligned to the phase grid while keeping at least `period / 2`
/// spacing from `now` so a severely delayed wakeup cannot trigger back-to-back burst frames.
pub(crate) fn advance_deadline(next_deadline: Instant, period: Duration, now: Instant) -> Instant {
    let min_gap = period / 2;
    let earliest = now + min_gap;
    let candidate = next_deadline + period;
    if candidate >= earliest {
        return candidate;
    }
    let period_ns = period.as_nanos();
    if period_ns == 0 {
        return now + period;
    }
    let deficit_ns = earliest.duration_since(candidate).as_nanos();
    let skip_steps = deficit_ns.div_ceil(period_ns);
    if let Ok(steps_u32) = u32::try_from(skip_steps) {
        if let Some(delta) = period.checked_mul(steps_u32) {
            if let Some(aligned) = candidate.checked_add(delta) {
                return aligned;
            }
        }
    }
    now + period
}

/// Wait until `deadline` using Condvar for coarse waiting and bounded yield/spin for sub-ms precision.
/// Returns `true` if deadline was reached, `false` if stop was requested.
pub(crate) fn wait_until(deadline: Instant, state: &StopState) -> bool {
    if state.is_stopped() {
        return false;
    }

    loop {
        let now = Instant::now();
        if now >= deadline {
            return !state.is_stopped();
        }
        let remaining = deadline - now;
        if remaining > SPIN_LEAD {
            // Geometric step-down prevents macOS pthread_cond_timedwait timer coalescing
            // from overshooting the deadline while keeping long sleeps low-CPU.
            let coarse = (remaining - SPIN_LEAD)
                .min(remaining / 2)
                .max(Duration::from_micros(500));
            let guard = state.mutex.lock().unwrap_or_else(|e| e.into_inner());
            if *guard || state.is_stopped() {
                return false;
            }
            let (guard, _) = state
                .cvar
                .wait_timeout(guard, coarse)
                .unwrap_or_else(|e| e.into_inner());
            if *guard || state.is_stopped() {
                return false;
            }
        } else {
            loop {
                if state.is_stopped() {
                    return false;
                }
                let now_inner = Instant::now();
                if now_inner >= deadline {
                    return !state.is_stopped();
                }
                if deadline - now_inner > YIELD_LEAD {
                    thread::yield_now();
                } else {
                    std::hint::spin_loop();
                }
            }
        }
    }
}

pub(crate) fn run_periodic_loop<F>(period: Duration, state: Arc<StopState>, mut tick: F)
where
    F: FnMut() -> TickAction,
{
    boost_thread_priority();
    let mut next_deadline = Instant::now();

    loop {
        if state.is_stopped() {
            break;
        }
        match tick() {
            TickAction::Continue => {
                let now = Instant::now();
                next_deadline = advance_deadline(next_deadline, period, now);
                if !wait_until(next_deadline, &state) {
                    break;
                }
            }
            TickAction::Backoff(delay) => {
                let Some(target) = Instant::now().checked_add(delay) else {
                    break;
                };
                if !wait_until(target, &state) {
                    break;
                }
                next_deadline = Instant::now();
            }
            TickAction::Stop => break,
        }
    }
}

fn interpret_tick_result(obj: &Bound<'_, PyAny>) -> TickAction {
    if obj.is_none() {
        return TickAction::Continue;
    }
    if obj.is_instance_of::<PyBool>() {
        return if obj.extract::<bool>().unwrap_or(false) {
            TickAction::Continue
        } else {
            TickAction::Stop
        };
    }
    if obj.is_instance_of::<PyFloat>() || obj.is_instance_of::<PyInt>() {
        if let Ok(delay_s) = obj.extract::<f64>() {
            // A delay rounded to zero would retry immediately. Invalid delays
            // must exit normally so the job also publishes its finished state.
            if let Ok(delay) = Duration::try_from_secs_f64(delay_s) {
                if !delay.is_zero() {
                    return TickAction::Backoff(delay);
                }
            }
        }
    }
    TickAction::Stop
}

/// High-priority native periodic TX scheduler thread.
///
/// The Python `tick_callback` is invoked on the dedicated OS thread with the GIL held
/// only for the brief duration of the send call; all sleeps and spins execute without the GIL.
///
/// Callback return convention:
/// - `None` or `True`: continue normal monotonic periodic schedule
/// - positive `float`/`int` (seconds): interruptible backoff wait, then resume pacing
/// - `False`, nonpositive or unrepresentable delays: stop the scheduler thread
#[pyclass]
pub struct PeriodicTxJob {
    state: Arc<StopState>,
    finished: Arc<AtomicBool>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

#[pymethods]
impl PeriodicTxJob {
    #[new]
    fn new(period_ms: u64, tick_callback: Py<PyAny>) -> PyResult<Self> {
        if period_ms < MIN_PERIOD_MS {
            return Err(PyValueError::new_err(format!(
                "period_ms must be >= {MIN_PERIOD_MS}"
            )));
        }
        let period = Duration::from_millis(period_ms);
        let state = Arc::new(StopState::new());
        let finished = Arc::new(AtomicBool::new(false));
        let state_bg = Arc::clone(&state);
        let finished_bg = Arc::clone(&finished);

        let handle = thread::Builder::new()
            .name("macvector-tx".to_owned())
            .spawn(move || {
                run_periodic_loop(period, state_bg, || {
                    Python::attach(|py| match tick_callback.bind(py).call0() {
                        Ok(res) => interpret_tick_result(&res),
                        Err(err) => {
                            err.print(py);
                            TickAction::Stop
                        }
                    })
                });
                // Drop the Python callable while holding the GIL so refcount decrement is safe.
                Python::attach(|_py| {
                    drop(tick_callback);
                });
                finished_bg.store(true, Ordering::Release);
            })
            .map_err(|e| PyValueError::new_err(format!("Failed to spawn TX thread: {e}")))?;

        Ok(Self {
            state,
            finished,
            handle: Mutex::new(Some(handle)),
        })
    }

    /// Signal the TX thread to wake and stop without blocking.
    fn cancel(&self) {
        self.state.request_stop();
    }

    /// Signal the TX thread to stop and join it (releasing the GIL while waiting).
    /// Guaranteed that zero additional callbacks execute after `stop()` returns.
    fn stop(&self, py: Python<'_>) {
        self.state.request_stop();
        let handle = self.handle.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(h) = handle {
            py.detach(|| {
                let _ = h.join();
            });
        }
    }

    /// Return True if the TX thread has not yet exited.
    fn is_running(&self) -> bool {
        !self.finished.load(Ordering::Acquire)
    }
}

impl Drop for PeriodicTxJob {
    fn drop(&mut self) {
        self.state.request_stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn deadline_advancement_has_zero_drift_and_no_burst_on_overrun() {
        let t0 = Instant::now();
        let period = Duration::from_millis(5);

        // Normal slight execution time (1.2ms) -> stays phase-locked at t0 + 5ms
        let d1 = advance_deadline(t0, period, t0 + Duration::from_micros(1200));
        assert_eq!(d1, t0 + period);

        // Severe overrun (13ms elapsed) -> skips missed and too-close slots, stays phase-locked with >= period/2 gap
        let now_overrun = t0 + Duration::from_millis(13);
        let d2 = advance_deadline(t0, period, now_overrun);
        assert!(d2 >= now_overrun + period / 2);
        assert_eq!(d2, t0 + Duration::from_millis(20));

        // Near-boundary late wake (19.8ms on 20ms period) must skip t0+20ms to avoid a 0.2ms burst
        let p20 = Duration::from_millis(20);
        let now_near = t0 + Duration::from_micros(19_800);
        let d3 = advance_deadline(t0, p20, now_near);
        assert_eq!(d3, t0 + Duration::from_millis(40));
    }

    #[test]
    fn cancel_wakes_long_sleeping_job_immediately() {
        let state = Arc::new(StopState::new());
        let state_bg = Arc::clone(&state);
        let count = Arc::new(AtomicUsize::new(0));
        let count_bg = Arc::clone(&count);

        let handle = thread::spawn(move || {
            run_periodic_loop(Duration::from_secs(10), state_bg, || {
                count_bg.fetch_add(1, Ordering::SeqCst);
                TickAction::Continue
            });
        });

        // Wait until first immediate tick runs
        let deadline = Instant::now() + Duration::from_secs(1);
        while count.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(count.load(Ordering::SeqCst), 1);

        let stop_started = Instant::now();
        state.request_stop();
        handle.join().unwrap();
        let elapsed = stop_started.elapsed();
        assert!(
            elapsed < Duration::from_millis(200),
            "cancel took too long: {elapsed:?}"
        );
        assert_eq!(count.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn backoff_delays_retry_by_requested_duration() {
        let state = Arc::new(StopState::new());
        let state_bg = Arc::clone(&state);
        let timestamps = Arc::new(Mutex::new(Vec::<Instant>::new()));
        let ts_bg = Arc::clone(&timestamps);

        let handle = thread::spawn(move || {
            run_periodic_loop(Duration::from_millis(10), state_bg, || {
                let mut guard = ts_bg.lock().unwrap();
                guard.push(Instant::now());
                match guard.len() {
                    1 => TickAction::Backoff(Duration::from_millis(80)),
                    _ => TickAction::Stop,
                }
            });
        });

        handle.join().unwrap();
        let guard = timestamps.lock().unwrap();
        assert_eq!(guard.len(), 2);
        let gap = guard[1].duration_since(guard[0]);
        assert!(
            gap >= Duration::from_millis(75),
            "expected >= 75ms backoff gap, got {gap:?}"
        );
    }

    #[test]
    fn deadlines_stay_on_grid_through_repeated_stalls() {
        let start = Instant::now();
        let period = Duration::from_millis(20);
        let mut deadline = start;
        // Include the half-period boundary and delays spanning multiple slots.
        for delay_us in [0, 9_999, 10_000, 10_001, 47_591, 64_824]
            .into_iter()
            .cycle()
            .take(1000)
        {
            let now = deadline + Duration::from_micros(delay_us);
            let next = advance_deadline(deadline, period, now);
            assert_eq!((next - start).as_nanos() % period.as_nanos(), 0);
            assert!(next >= now + period / 2);
            assert!(next - period < now + period / 2);
            deadline = next;
        }
    }

    #[test]
    fn periodic_timing_stays_accurate_and_drift_free() {
        // A short scheduling stall on a shared runner can dominate five samples.
        // Use a longer median while checking every gap and every five-tick block.
        const INTERVALS: usize = 25;
        // Shared CI runners can wake a sleeping thread tens of milliseconds late,
        // so the wall-clock upper limits apply only outside CI. The lower limits
        // always apply, and the synthetic-time tests above cover the deadline grid.
        let check_upper_limits = std::env::var_os("CI").is_none();
        let state = Arc::new(StopState::new());
        let state_bg = Arc::clone(&state);
        let timestamps = Arc::new(Mutex::new(Vec::<Instant>::with_capacity(INTERVALS + 1)));
        let ts_bg = Arc::clone(&timestamps);
        let period = Duration::from_millis(20);

        let handle = thread::spawn(move || {
            run_periodic_loop(period, state_bg, || {
                let mut guard = ts_bg.lock().unwrap();
                guard.push(Instant::now());
                if guard.len() > INTERVALS {
                    TickAction::Stop
                } else {
                    TickAction::Continue
                }
            });
        });

        handle.join().unwrap();
        let guard = timestamps.lock().unwrap();
        assert_eq!(guard.len(), INTERVALS + 1);
        let mut intervals: Vec<Duration> = guard
            .windows(2)
            .map(|pair| pair[1].duration_since(pair[0]))
            .collect();
        for gap in &intervals {
            assert!(
                *gap >= Duration::from_millis(9),
                "unexpected burst interval (< period/2) for 20ms period: {gap:?}"
            );
        }
        intervals.sort();
        let median = intervals[intervals.len() / 2];
        assert!(
            median >= Duration::from_millis(18)
                && (!check_upper_limits || median <= Duration::from_millis(45)),
            "unexpected median interval for 20ms period, got {median:?} (all: {intervals:?})"
        );
        for block in guard.windows(6).step_by(5) {
            let total = block[5].duration_since(block[0]);
            assert!(
                total >= Duration::from_millis(95)
                    && (!check_upper_limits || total <= Duration::from_millis(500)),
                "unexpected total for 5x20ms ticks, got {total:?}"
            );
        }
    }
}
