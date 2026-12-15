use std::sync::Mutex;

pub(crate) struct Lifecycle {
    requests: Mutex<Requests>,
    transition: Mutex<()>,
}

struct Requests {
    latest: u64,
    exiting: bool,
}

impl Lifecycle {
    pub(crate) const fn new() -> Self {
        Self {
            requests: Mutex::new(Requests {
                latest: 0,
                exiting: false,
            }),
            transition: Mutex::new(()),
        }
    }

    /// Publish consent and its sequence together, without waiting for an SDK transition.
    pub(crate) fn request(&self, publish: impl FnOnce()) -> Option<u64> {
        let mut requests = self.requests.lock().unwrap();
        if requests.exiting {
            return None;
        }
        publish();
        requests.latest += 1;
        Some(requests.latest)
    }

    pub(crate) fn reconcile<C>(
        &self,
        sequence: u64,
        desired_config: impl FnOnce() -> Option<C>,
        is_active: impl FnOnce() -> bool,
        apply: impl FnOnce(Option<C>),
    ) {
        let _transition = self
            .transition
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let config = {
            let requests = self.requests.lock().unwrap();
            if requests.exiting || requests.latest != sequence {
                return;
            }
            desired_config()
        };
        if config.is_some() != is_active() {
            apply(config);
        }
    }

    pub(crate) fn exit(&self, finish: impl FnOnce()) {
        // Invalidate queued requests before waiting for a transition already in progress.
        self.requests.lock().unwrap().exiting = true;
        let _transition = self
            .transition
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    const TIMEOUT: Duration = Duration::from_secs(5);

    #[test]
    fn latest_request_wins_when_workers_run_out_of_order() {
        let lifecycle = Lifecycle::new();
        let desired = Cell::new(None);
        let active = Cell::new(None);
        let first = lifecycle.request(|| desired.set(Some("old"))).unwrap();
        let second = lifecycle.request(|| desired.set(None)).unwrap();
        let latest = lifecycle.request(|| desired.set(Some("latest"))).unwrap();

        lifecycle.reconcile(
            latest,
            || desired.get(),
            || active.get().is_some(),
            |config| active.set(config),
        );
        for stale in [first, second] {
            lifecycle.reconcile::<&str>(
                stale,
                || panic!("stale request read config"),
                || active.get().is_some(),
                |_| panic!("stale request applied"),
            );
        }
        assert_eq!(active.get(), Some("latest"));
    }

    #[test]
    fn skips_redundant_start_and_stop() {
        let lifecycle = Lifecycle::new();
        let off = lifecycle.request(|| {}).unwrap();
        let on = lifecycle.request(|| {}).unwrap();
        lifecycle.reconcile(off, || None::<()>, || true, |_| panic!("intermediate stop"));
        lifecycle.reconcile(on, || Some(()), || true, |_| panic!("duplicate start"));

        let off = lifecycle.request(|| {}).unwrap();
        lifecycle.reconcile(off, || None::<()>, || false, |_| panic!("duplicate stop"));
    }

    #[test]
    fn publishes_new_consent_during_an_in_flight_transition() {
        let lifecycle = Lifecycle::new();
        let active = Mutex::new(false);
        let first = lifecycle.request(|| {}).unwrap();
        let (started, wait_for_start) = mpsc::channel();
        let (resume, wait_for_resume) = mpsc::channel();

        thread::scope(|scope| {
            let active = &active;
            let lifecycle = &lifecycle;
            let worker = scope.spawn(move || {
                lifecycle.reconcile(
                    first,
                    || Some(()),
                    || false,
                    |_| {
                        started.send(()).unwrap();
                        wait_for_resume.recv_timeout(TIMEOUT).unwrap();
                        *active.lock().unwrap() = true;
                    },
                );
            });
            wait_for_start.recv().unwrap();
            let desired = Cell::new(Some(()));
            let latest = lifecycle.request(|| desired.set(None)).unwrap();
            assert_eq!(desired.get(), None);
            resume.send(()).unwrap();
            worker.join().unwrap();

            lifecycle.reconcile(
                latest,
                || desired.get(),
                || *active.lock().unwrap(),
                |config| {
                    *active.lock().unwrap() = config.is_some();
                },
            );
        });
        assert!(!*active.lock().unwrap());
    }

    #[test]
    fn exit_waits_for_active_transition_and_cancels_other_requests() {
        let lifecycle = Lifecycle::new();
        let first = lifecycle.request(|| {}).unwrap();
        let (started, wait_for_start) = mpsc::channel();
        let (resume, wait_for_resume) = mpsc::channel();
        let (transitions, order) = mpsc::channel();

        thread::scope(|scope| {
            let lifecycle = &lifecycle;
            let init = transitions.clone();
            scope.spawn(move || {
                lifecycle.reconcile(
                    first,
                    || Some(()),
                    || false,
                    |_| {
                        started.send(()).unwrap();
                        wait_for_resume.recv_timeout(TIMEOUT).unwrap();
                        init.send("init").unwrap();
                    },
                );
            });
            wait_for_start.recv().unwrap();
            let queued = lifecycle.request(|| {}).unwrap();
            scope.spawn(move || lifecycle.exit(|| transitions.send("exit").unwrap()));
            let deadline = Instant::now() + TIMEOUT;
            while !lifecycle.requests.lock().unwrap().exiting && Instant::now() < deadline {
                thread::yield_now();
            }
            assert!(lifecycle.requests.lock().unwrap().exiting);
            assert_eq!(lifecycle.request(|| panic!("published during exit")), None);
            resume.send(()).unwrap();
            lifecycle.reconcile::<()>(
                queued,
                || panic!("read config during exit"),
                || false,
                |_| panic!("started after exit"),
            );
        });
        assert_eq!(order.into_iter().collect::<Vec<_>>(), ["init", "exit"]);
    }
}
