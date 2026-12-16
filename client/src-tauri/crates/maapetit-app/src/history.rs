//! Durable, bounded history of completed submissions. Arguments and secrets are never recorded.
use maapetit_maa::{TaskGroup, TaskStatus};
use serde::{Deserialize, Serialize};
use std::{io, path::Path};

pub(crate) use maapetit_maa::RunTrigger as Trigger;

/// Result of the submitted group, including errors that occurred before any job was posted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Outcome {
    Completed,
    Failed,
    Stopped,
    Rejected,
    Skipped,
}

impl Outcome {
    /// Notification delivery preference associated with this result.
    pub(crate) fn preference(self) -> &'static str {
        match self {
            Self::Completed => "sendWhenComplete",
            Self::Stopped => "sendWhenStopped",
            _ => "sendWhenError",
        }
    }
}

/// Stable wire identity shared across history, trigger and delivery.
#[derive(Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(transparent)]
struct RunId(String);

/// An attempt owns its identity before discovery, including failed discovery.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Run {
    id: RunId,
    instance: String,
    pub(super) trigger: Trigger,
    #[serde(skip)]
    pub(super) weixin: Option<String>,
    pub(super) started_at: i64,
}

/// A completed run contains only immutable evidence from this submission.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(flatten)]
    pub(super) run: Run,
    pub(super) finished_at: i64,
    pub(crate) outcome: Outcome,
    pub(super) expected: usize,
    pub(super) tasks: Box<[(i64, TaskStatus)]>,
}

impl Run {
    pub(super) fn id(&self) -> &str {
        &self.id.0
    }

    pub(crate) fn new(instance: &str, trigger: Trigger) -> Self {
        Self {
            id: RunId(uuid::Uuid::new_v4().to_string()),
            instance: instance.into(),
            trigger,
            weixin: maapetit_notification::weixin::automatic_recipient(),
            started_at: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Expose a copy of the identity without user-supplied task parameters.
    pub(super) fn active(&self, policy: Option<Box<str>>) -> maapetit_maa::ActiveRun {
        maapetit_maa::ActiveRun {
            id: self.id.0.clone(),
            trigger: self.trigger,
            started_at: self.started_at,
            policy,
        }
    }

    /// Consume exactly one run. Missing jobs are never counted as successes.
    pub(crate) fn finish(self, result: Result<&TaskGroup, Outcome>) -> Record {
        let (expected, tasks, outcome) = match result {
            Ok(group) => {
                let statuses = group.statuses();
                let outcome = if group.stopped() {
                    Outcome::Stopped
                } else if group.expected() == statuses.len()
                    && statuses.iter().all(|s| matches!(s, TaskStatus::Succeeded))
                {
                    Outcome::Completed
                } else {
                    Outcome::Failed
                };
                (
                    group.expected(),
                    group.ids().iter().copied().zip(statuses).collect(),
                    outcome,
                )
            }
            Err(outcome) => (0, Box::default(), outcome),
        };
        Record {
            run: self,
            finished_at: chrono::Utc::now().timestamp_millis(),
            expected,
            tasks,
            outcome,
        }
    }
}

/// Load newest first. Corruption must never silently reset the file.
pub fn records(data: &Path) -> io::Result<Vec<Record>> {
    match std::fs::read(data.join("config/runs.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// Serialize read-modify-write even when two instances finish simultaneously.
fn append(data: &Path, record: Record) -> io::Result<()> {
    let dir = data.join("config");
    std::fs::create_dir_all(&dir)?;
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(dir.join("runs.lock"))?;
    lock.lock()?;
    let mut recent = records(data)?;
    recent.truncate(199);
    recent.insert(0, record);
    maapetit_storage::write_atomic(&dir.join("runs.json"), serde_json::to_vec(&recent)?)
}

impl Record {
    /// Formatting and delivery failures cannot change an already persisted outcome.
    pub(crate) async fn save(self, data: &Path) {
        let path = data.to_owned();
        match tokio::task::spawn_blocking(move || append(&path, self)).await {
            Ok(Ok(())) => (),
            Ok(Err(e)) => log::error!("Run history write failed: {e}"),
            Err(e) => log::error!("History worker failed: {e}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_completions_preserve_both_records() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::thread::scope(|scope| {
            for instance in ["a", "b"] {
                let data = &dir;
                scope.spawn(move || {
                    append(
                        data,
                        Run::new(instance, Trigger::Schedule).finish(Err(Outcome::Rejected)),
                    )
                    .unwrap()
                });
            }
        });
        let read = records(&dir).unwrap();
        assert_eq!(read.len(), 2);
        assert_ne!(read[0].run.id, read[1].run.id);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
