use super::*;
use sentry::protocol::{EnvelopeItem, ItemContainer, Log, LogLevel};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

struct InMemoryTransport {
    envelopes: Arc<Mutex<Vec<sentry::Envelope>>>,
}

impl sentry::Transport for InMemoryTransport {
    fn send_envelope(&self, envelope: sentry::Envelope) {
        self.envelopes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(envelope);
    }
}

struct IntegrityTagGuard;

impl Drop for IntegrityTagGuard {
    fn drop(&mut self) {
        *INTEGRITY_TAGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
        sentry::Hub::run(sentry::Hub::main(), || {
            sentry::configure_scope(|scope| {
                scope.remove_tag("integrity.status");
                scope.remove_tag("integrity.reason");
            });
        });
        sentry::Hub::main().bind_client(None);
    }
}

#[test]
fn integrity_tags_attach_to_sentry_events_logs_and_worker_transactions_offline() {
    let _guard = IntegrityTagGuard;
    let envelopes = Arc::new(Mutex::new(Vec::new()));
    let transport: Arc<dyn sentry::Transport> = Arc::new(InMemoryTransport {
        envelopes: Arc::clone(&envelopes),
    });

    let mut options = sentry::ClientOptions::new()
        .dsn("https://public@example.invalid/1")
        .traces_sample_rate(1.0)
        .enable_logs(true)
        .before_send(attach_integrity_tags_to_event)
        .before_send_log(logs::preserve_trace);
    options.transport = Some(Arc::new(move |_: &sentry::ClientOptions| Arc::clone(&transport)));

    let client = Arc::new(sentry::Client::from_config(options));
    sentry::Hub::main().bind_client(Some(Arc::clone(&client)));

    // Spawn a worker thread that touches Hub::current() BEFORE integrity tags are set,
    // reproducing Tauri/Tokio/MaaFW worker thread-local Hub cloning.
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let (go_tx, go_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let _ = sentry::Hub::current();
        ready_tx.send(()).expect("notify main");
        go_rx.recv().expect("wait for tags");

        // 1. Event on worker thread
        sentry::capture_message("worker diagnostic event", sentry::Level::Warning);

        // 2. Log on worker thread
        sentry::Hub::current().capture_log(Log {
            level: LogLevel::Warn,
            body: "worker diagnostic log".into(),
            trace_id: None,
            timestamp: std::time::SystemTime::now(),
            severity_number: None,
            attributes: BTreeMap::new(),
        });

        // 3. Transaction finished on worker thread via the same scope pattern as finish_run
        let tx = sentry::start_transaction(sentry::TransactionContext::new("task.run", "maa.run"));
        sentry::with_scope(
            |scope| {
                if let Some((status, reason)) = current_integrity_tags() {
                    scope.set_tag("integrity.status", status);
                    scope.set_tag("integrity.reason", reason);
                }
            },
            || tx.finish(),
        );
    });

    ready_rx.recv().expect("worker initialized");
    set_integrity_tags("official_modified", "files_tampered");
    go_tx.send(()).expect("resume worker");
    worker.join().expect("worker finished");

    // Flush batched logs and events into the in-memory transport (no network call).
    client.flush(Some(std::time::Duration::from_secs(2)));

    let captured = envelopes.lock().unwrap_or_else(|e| e.into_inner());
    let mut saw_event = false;
    let mut saw_log = false;
    let mut saw_tx = false;

    for envelope in captured.iter() {
        for item in envelope.items() {
            match item {
                EnvelopeItem::Event(ev) => {
                    assert_eq!(
                        ev.tags.get("integrity.status").map(String::as_str),
                        Some("official_modified")
                    );
                    assert_eq!(
                        ev.tags.get("integrity.reason").map(String::as_str),
                        Some("files_tampered")
                    );
                    saw_event = true;
                }
                EnvelopeItem::Transaction(tx) => {
                    assert_eq!(
                        tx.tags.get("integrity.status").map(String::as_str),
                        Some("official_modified")
                    );
                    assert_eq!(
                        tx.tags.get("integrity.reason").map(String::as_str),
                        Some("files_tampered")
                    );
                    saw_tx = true;
                }
                EnvelopeItem::ItemContainer(ItemContainer::Logs(batch)) => {
                    for log in batch {
                        assert_eq!(
                            log.attributes
                                .get("integrity.status")
                                .and_then(|v| v.0.as_str()),
                            Some("official_modified")
                        );
                        assert_eq!(
                            log.attributes
                                .get("integrity.reason")
                                .and_then(|v| v.0.as_str()),
                            Some("files_tampered")
                        );
                        saw_log = true;
                    }
                }
                _ => {}
            }
        }
    }

    assert!(saw_event, "expected Sentry Event envelope");
    assert!(saw_log, "expected Sentry Log envelope");
    assert!(saw_tx, "expected Sentry Transaction envelope");
    drop(captured);

    // Updating tags overwrites stale values (e.g. after user fixes files and rechecks).
    set_integrity_tags("official_clean", "ok");
    let updated = attach_integrity_tags_to_event(sentry::protocol::Event::new())
        .expect("event should not be dropped");
    assert_eq!(
        updated.tags.get("integrity.status").map(String::as_str),
        Some("official_clean")
    );
    assert_eq!(
        updated.tags.get("integrity.reason").map(String::as_str),
        Some("ok")
    );
}
