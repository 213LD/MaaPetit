//! Read-only fishing evidence for one host submission, across local journals.
use crate::fishing_stats::{collect_stats_keys, fishing_run_active, stats_file_path};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

/// Return counts only when the journal can substantiate the report's scope.
/// Progress refers to one live session; a final report needs every requested job.
pub async fn fishing_report_totals(
    root: &Path,
    run: &str,
    tasks: &[i64],
    progress_mode: Option<&'static str>,
) -> Option<(u64, u64)> {
    let root = root.to_owned();
    let run = run.to_owned();
    let tasks = tasks.iter().copied().collect();
    let read = tokio::task::spawn_blocking(move || read_totals(&root, &run, &tasks, progress_mode));
    tokio::time::timeout(std::time::Duration::from_secs(1), read)
        .await
        .ok()?
        .ok()?
}

fn read_totals(
    root: &Path,
    run: &str,
    tasks: &BTreeSet<i64>,
    mode: Option<&str>,
) -> Option<(u64, u64)> {
    let lock = std::fs::File::open(root.join("config/fishing_stats/store.lock")).ok()?;
    lock.try_lock_shared().ok()?;
    let mut journals = Vec::new();
    for key in collect_stats_keys(root) {
        let path = stats_file_path(root, &key).ok()?;
        if let Some(doc) = maapetit_storage::read_json(&path).ok()? {
            journals.push(doc);
        }
    }
    drop(lock);
    if mode.is_some() && !fishing_run_active(run) {
        return None;
    }
    totals(&journals, run, tasks, mode)
}

#[derive(Debug, PartialEq, Eq)]
struct Session<'a> {
    task: i64,
    mode: &'a str,
    status: &'a str,
    counts: (u64, u64),
}

fn totals(
    journals: &[Value],
    run: &str,
    tasks: &BTreeSet<i64>,
    mode: Option<&str>,
) -> Option<(u64, u64)> {
    let mut sessions = BTreeMap::new();
    for doc in journals {
        if doc["schema_version"] != 1 {
            continue;
        }
        for day in doc["days"].as_object()?.values() {
            for entry in day
                .get("sessions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let meta = &entry["meta"];
                let Some(task) = meta["maa_task_id"].as_i64() else {
                    continue;
                };
                if meta["maa_run_id"] != run || !tasks.contains(&task) {
                    continue;
                }
                let session = Session {
                    task,
                    mode: entry["mode"].as_str()?,
                    status: entry["status"].as_str()?,
                    counts: (entry["casts"].as_u64()?, entry["catches"].as_u64()?),
                };
                let id = entry["session_id"].as_str().filter(|id| !id.is_empty())?;
                match sessions.entry(id) {
                    std::collections::btree_map::Entry::Vacant(slot) => {
                        slot.insert(session);
                    }
                    std::collections::btree_map::Entry::Occupied(slot)
                        if *slot.get() != session =>
                    {
                        return None;
                    }
                    _ => (),
                }
            }
        }
    }

    if let Some(mode) = mode {
        let mut live = sessions
            .values()
            .filter(|s| s.status == "running" && s.mode == mode);
        let found = live.next()?;
        return live.next().is_none().then_some(found.counts);
    }

    if sessions.is_empty() || sessions.values().map(|s| s.task).collect::<BTreeSet<_>>() != *tasks {
        return None;
    }
    sessions
        .values()
        .try_fold((0u64, 0u64), |(casts, catches), s| {
            if !matches!(s.status, "completed" | "stopped" | "interrupted" | "failed") {
                return None;
            }
            Some((
                casts.checked_add(s.counts.0)?,
                catches.checked_add(s.counts.1)?,
            ))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(run: &str, task: i64, id: &str, status: &str, casts: u64) -> Value {
        json!({
            "session_id": id, "status": status, "mode": "coastal",
            "started_at": "2026-12-15T02:00:00Z", "updated_at": "2026-12-15T02:04:00Z",
            "casts": casts, "catches": 1, "meta": {"maa_run_id": run, "maa_task_id": task},
        })
    }

    fn journal(sessions: Vec<Value>) -> Value {
        json!({"schema_version":1,"days":{"today":{"sessions":sessions}}})
    }

    #[test]
    fn progress_uses_native_job_within_run_even_after_observer_restarts() {
        let mut legacy = row("run", 7, "legacy", "running", 50);
        legacy["meta"].as_object_mut().unwrap().remove("maa_run_id");
        let other_journal = journal(vec![
            row("other-instance", 7, "simultaneous", "running", 99),
            legacy,
        ]);
        let live = row("run", 7, "live", "running", 3);
        let journals = [
            other_journal,
            journal(vec![
                row("run", 8, "same-queue-retry", "running", 51),
                row("previous-run", 7, "earlier", "running", 52),
                live.clone(),
            ]),
            journal(vec![live]),
        ];
        let tasks = BTreeSet::from([7]);
        assert_eq!(
            totals(&journals, "run", &tasks, Some("coastal")),
            Some((3, 1))
        );
        assert_eq!(totals(&journals, "run", &tasks, Some("inland_lake")), None);
        assert_eq!(totals(&journals, "unknown", &tasks, Some("coastal")), None);
    }

    #[test]
    fn final_sums_owned_segments_once_and_omits_incomplete_totals() {
        let first = row("run", 7, "day-one", "completed", 3);
        let journals = [
            journal(vec![
                first.clone(),
                row("run", 7, "day-two", "stopped", 4),
                row("next-run", 7, "next", "completed", 90),
                row("run", 8, "second-job", "completed", 2),
                row("run", 99, "unrequested", "completed", 50),
            ]),
            journal(vec![first]),
        ];
        assert_eq!(
            totals(&journals, "run", &BTreeSet::from([7, 8]), None),
            Some((9, 3))
        );
        assert_eq!(
            totals(&journals, "run", &BTreeSet::from([7, 8, 9]), None),
            None
        );

        let mut conflicting = journals.to_vec();
        conflicting.push(journal(vec![row("run", 7, "day-one", "completed", 99)]));
        assert_eq!(
            totals(&conflicting, "run", &BTreeSet::from([7, 8]), None),
            None
        );
        let mut unfinished = journals.to_vec();
        unfinished.push(journal(vec![row("run", 7, "unfinished", "running", 1)]));
        assert_eq!(
            totals(&unfinished, "run", &BTreeSet::from([7, 8]), None),
            None
        );
    }
}
