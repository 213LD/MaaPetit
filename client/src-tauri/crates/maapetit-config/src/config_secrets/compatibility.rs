use super::*;

mod multi_account_tests {
    use super::*;
    use crate::keychain::CredentialStore;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemStore {
        entries: Mutex<HashMap<String, String>>,
        fail_msg: Option<String>,
    }

    impl MemStore {
        fn failing(msg: &str) -> Self {
            Self {
                entries: Mutex::new(HashMap::new()),
                fail_msg: Some(msg.to_string()),
            }
        }
    }

    impl CredentialStore for MemStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            if let Some(msg) = &self.fail_msg {
                return Err(msg.clone());
            }
            Ok(self.entries.lock().unwrap().get(account).cloned())
        }

        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            if let Some(msg) = &self.fail_msg {
                return Err(msg.clone());
            }
            self.entries
                .lock()
                .unwrap()
                .insert(account.to_string(), secret.to_string());
            Ok(())
        }

        fn delete(&self, account: &str) -> Result<(), String> {
            if let Some(msg) = &self.fail_msg {
                return Err(msg.clone());
            }
            self.entries.lock().unwrap().remove(account);
            Ok(())
        }

        fn list_accounts(&self) -> Result<Vec<String>, String> {
            if let Some(msg) = &self.fail_msg {
                return Err(msg.clone());
            }
            Ok(self.entries.lock().unwrap().keys().cloned().collect())
        }
    }

    fn sample_rich_config() -> Value {
        serde_json::json!({
            "version": "1.0",
            "settings": {
                "theme": "light",
                "externalNotification": {
                    "delivery": { "enable": true },
                    "configs": [
                        {
                            "id": "ch-1",
                            "type": "customWebhook",
                            "enabled": true,
                            "url": "https://hook.example/secret-1",
                            "headers": "Authorization: Bearer tok-1",
                            "body": "{\"msg\":\"hi\"}"
                        },
                        {
                            "type": "customWebhook",
                            "enabled": true,
                            "url": "https://hook.example/legacy-no-id"
                        }
                    ]
                }
            },
            "globalOptionValues": {
                "GlobalAuth": {
                    "values": {},
                    "encryptedValues": { "apiKey": "global-secret-123" }
                }
            },
            "instances": [
                {
                    "id": "inst-1",
                    "name": "Main",
                    "preAction": {
                        "program": "legacy.exe",
                        "args": "--legacy-token=abc"
                    },
                    "preActions": [
                        { "id": "pa-1", "program": "a.exe", "args": "--pwd=111" },
                        { "program": "b.exe", "args": "--pwd=222" }
                    ],
                    "tasks": [
                        {
                            "id": "t-hook",
                            "taskName": "__MXU_WEBHOOK__",
                            "optionValues": {
                                "__MXU_WEBHOOK_OPTION__": {
                                    "values": { "url": "https://task.example/wh" }
                                }
                            }
                        },
                        {
                            "id": "t-launch",
                            "taskName": "__MXU_LAUNCH__",
                            "optionValues": {
                                "__MXU_LAUNCH_OPTION__": {
                                    "values": { "program": "game.exe", "args": "--auth=xyz" }
                                },
                                "__MXU_LAUNCH_CMD_OPTION__": { "value": false }
                            }
                        },
                        {
                            "id": "t-pw",
                            "taskName": "DailyTask",
                            "optionValues": {
                                "LoginOpt": {
                                    "values": {},
                                    "encryptedValues": { "pass": "hunter2" }
                                }
                            }
                        }
                    ]
                }
            ],
            "recentlyClosed": [
                {
                    "id": "inst-closed",
                    "name": "Closed",
                    "preActions": [
                        { "id": "pa-closed", "program": "c.exe", "args": "--closed-secret" }
                    ],
                    "tasks": []
                }
            ]
        })
    }

    #[test]
    fn multi_account_degraded_open_save_preserves_ciphertexts_for_original_account() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = sample_rich_config();
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        // Account B opens leniently: locked fields are blanked, ordinary settings remain intact
        let opened_b = open_lenient_with_store(&store_b, "MaaPetit", stored.clone());
        assert_eq!(opened_b.config["settings"]["theme"], "light");
        assert!(!opened_b.locked_secrets.is_empty());
        assert!(opened_b
            .locked_secrets
            .iter()
            .all(|e| e.reason == SecretErrorKind::KeyMissing));
        // Locked notification url blanked, legacy no-id channel keeps no id
        assert_eq!(
            opened_b.config["settings"]["externalNotification"]["configs"][0]["url"],
            ""
        );
        assert!(
            opened_b.config["settings"]["externalNotification"]["configs"][1]
                .get("id")
                .is_none()
        );
        assert_eq!(opened_b.config["instances"][0]["preAction"]["args"], "");
        assert_eq!(opened_b.config["instances"][0]["preActions"][0]["args"], "");
        assert_eq!(opened_b.config["instances"][0]["preActions"][1]["args"], "");
        assert_eq!(
            opened_b.config["instances"][0]["tasks"][0]["optionValues"]["__MXU_WEBHOOK_OPTION__"]
                ["values"]["url"],
            ""
        );
        assert!(
            opened_b.config["instances"][0]["tasks"][2]["optionValues"]["LoginOpt"]
                .get("encryptedValues")
                .is_none()
        );
        assert!(opened_b.config["globalOptionValues"]["GlobalAuth"]
            .get("encryptedValues")
            .is_none());
        assert_eq!(
            opened_b.config["recentlyClosed"][0]["preActions"][0]["args"],
            ""
        );

        // Account B edits a non-secret setting and saves -> original ciphertexts preserved bit-for-bit
        let mut edited_b = opened_b.config.clone();
        edited_b["settings"]["theme"] = serde_json::json!("dark");
        let SealPreservingOutcome {
            config: saved_b,
            status: status_b,
            ..
        } = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            edited_b,
            Operation::Seal,
            true,
        )
        .unwrap();
        assert_eq!(saved_b["settings"]["theme"], "dark");
        assert_eq!(status_b.locked_secrets.len(), opened_b.locked_secrets.len());
        assert_eq!(
            saved_b["settings"]["externalNotification"]["configs"][0]["url"],
            stored["settings"]["externalNotification"]["configs"][0]["url"]
        );
        assert_eq!(
            saved_b["settings"]["externalNotification"]["configs"][1]["url"],
            stored["settings"]["externalNotification"]["configs"][1]["url"]
        );
        assert_eq!(
            saved_b["instances"][0]["preAction"]["args"],
            stored["instances"][0]["preAction"]["args"]
        );
        assert_eq!(
            saved_b["recentlyClosed"][0]["preActions"][0]["args"],
            stored["recentlyClosed"][0]["preActions"][0]["args"]
        );

        // Account A re-opens and recovers every original plaintext
        let opened_a = open_lenient_with_store(&store_a, "MaaPetit", saved_b);
        assert!(opened_a.locked_secrets.is_empty());
        assert_eq!(opened_a.config["settings"]["theme"], "dark");
        assert_eq!(
            opened_a.config["settings"]["externalNotification"]["configs"][0]["url"],
            "https://hook.example/secret-1"
        );
        assert_eq!(
            opened_a.config["settings"]["externalNotification"]["configs"][1]["url"],
            "https://hook.example/legacy-no-id"
        );
        assert_eq!(
            opened_a.config["instances"][0]["preAction"]["args"],
            "--legacy-token=abc"
        );
        assert_eq!(
            opened_a.config["instances"][0]["preActions"][1]["args"],
            "--pwd=222"
        );
        assert_eq!(
            opened_a.config["instances"][0]["tasks"][2]["optionValues"]["LoginOpt"]["values"]
                ["pass"],
            "hunter2"
        );
        assert_eq!(
            opened_a.config["globalOptionValues"]["GlobalAuth"]["values"]["apiKey"],
            "global-secret-123"
        );
    }

    #[test]
    fn single_kek_guard_rejects_mixed_key_writes_and_webui_locked_deletes() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = sample_rich_config();
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        let opened_b = open_lenient_with_store(&store_b, "MaaPetit", stored.clone());

        // Attempt 1: overwrite a locked field -> MixedKeyRejected
        let mut overwrite_locked = opened_b.config.clone();
        overwrite_locked["instances"][0]["preActions"][0]["args"] = serde_json::json!("--new");
        let err = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            overwrite_locked,
            Operation::Seal,
            true,
        )
        .unwrap_err();
        assert_eq!(err.kind, SecretErrorKind::MixedKeyRejected);

        // Attempt 2: add a brand-new secret while locked v2 exists -> MixedKeyRejected
        let mut add_new_secret = opened_b.config.clone();
        add_new_secret["settings"]["externalNotification"]["configs"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "id": "ch-new",
                "type": "customWebhook",
                "enabled": true,
                "url": "https://new.example/hook"
            }));
        let err2 = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            add_new_secret,
            Operation::Seal,
            true,
        )
        .unwrap_err();
        assert_eq!(err2.kind, SecretErrorKind::MixedKeyRejected);

        // Attempt 3: WebUI (allow_delete_locked = false) tries to delete a locked instance -> LockedDeleteForbidden
        let mut web_delete = stored.clone();
        web_delete["recentlyClosed"] = serde_json::json!([]);
        let err3 = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            web_delete,
            Operation::Seal,
            false,
        )
        .unwrap_err();
        assert_eq!(err3.kind, SecretErrorKind::LockedDeleteForbidden);
    }

    #[test]
    fn migrate_stored_allows_cdk_metadata_update_while_preserving_locked_v2() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = sample_rich_config();
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        let mut incoming = stored.clone();
        incoming["settings"]["mirrorChyan"] = serde_json::json!({
            "cdkConfigured": true,
            "cdkLast4": "9999"
        });
        let SealPreservingOutcome {
            config: saved,
            status,
            ..
        } = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            incoming,
            Operation::MigrateStored,
            true,
        )
        .unwrap();
        assert_eq!(saved["settings"]["mirrorChyan"]["cdkLast4"], "9999");
        assert!(!status.locked_secrets.is_empty());
    }

    #[test]
    fn store_unavailable_records_store_error_without_blocking_open() {
        let store_a = MemStore::default();
        let broken_store = MemStore::failing("DBus Secret Service locked");
        let mut stored = sample_rich_config();
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        let opened = open_lenient_with_store(&broken_store, "MaaPetit", stored);
        assert!(!opened.locked_secrets.is_empty());
        assert_eq!(
            opened.store_error.as_deref(),
            Some("DBus Secret Service locked")
        );
        assert!(opened
            .locked_secrets
            .iter()
            .all(|e| e.reason == SecretErrorKind::StoreUnavailable));
    }

    #[test]
    fn reset_locked_clears_v2_disables_cleared_channel_and_allows_new_kek() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = sample_rich_config();
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        let opened = reset_locked_with_store(&store_b, "MaaPetit", &mut stored);
        assert!(opened.locked_secrets.is_empty());
        assert_eq!(
            stored["settings"]["externalNotification"]["configs"][0]["enabled"],
            false
        );
        assert_eq!(
            stored["settings"]["externalNotification"]["configs"][0]["url"],
            ""
        );

        // Account B can now seal new secrets with its own KEK
        let mut fresh = opened.config;
        fresh["instances"][0]["preActions"][0]["args"] = serde_json::json!("--b-secret");
        let SealPreservingOutcome {
            config: sealed_b,
            status,
            ..
        } = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            fresh,
            Operation::Seal,
            true,
        )
        .unwrap();
        assert!(status.locked_secrets.is_empty());
        assert!(sealed_b["instances"][0]["preActions"][0]["args"]
            .as_str()
            .unwrap()
            .starts_with(PREFIX));
    }

    #[test]
    fn coexisting_plaintext_secret_is_preserved_but_not_reported_locked() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = sample_rich_config();
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();
        stored["instances"][0]["preActions"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "id": "pa-plain",
                "program": "c.exe",
                "args": "--plain-arg"
            }));

        let opened = open_lenient_with_store(&store_b, "MaaPetit", stored.clone());
        assert!(
            opened.locked_secrets.iter().all(|entry| !matches!(
                &entry.scope,
                LockedSecretScope::PreAction { action_key, .. } if action_key == "pa-plain"
            )),
            "plaintext coexisting value must not be reported as locked: {:?}",
            opened.locked_secrets
        );
        assert_eq!(
            opened.config["instances"][0]["preActions"][2]["args"],
            "--plain-arg"
        );

        let mut incoming = opened.config.clone();
        incoming["settings"]["theme"] = serde_json::json!("dark");
        let outcome = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            incoming,
            Operation::Seal,
            true,
        )
        .expect("plaintext coexisting secret must not trigger mixedKeyRejected");
        assert_eq!(
            outcome.config["instances"][0]["preActions"][2]["args"],
            "--plain-arg"
        );

        let mut reopened = outcome.config;
        transform_with_store(&store_a, "MaaPetit", &mut reopened, Operation::Open).unwrap();
        assert!(
            reopened["settings"]["externalNotification"]["configs"][0]["url"]
                .as_str()
                .unwrap()
                .starts_with("https://")
        );
    }

    #[test]
    fn reject_sealed_payload_blocks_only_leading_ciphertext() {
        assert!(reject_sealed_payload("enc:v2:abc").is_err());
        assert!(reject_sealed_payload("{\"url\":\"enc:v2:abc\"}").is_err());
        assert!(reject_sealed_payload("--note=enc:v2:abc").is_ok());
        assert!(reject_sealed_payload("{\"url\":\"https://example/enc:v2:abc\"}").is_ok());
    }

    #[test]
    fn synthetic_legacy_channel_id_preserves_ciphertext_after_deleting_preceding_channel() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = serde_json::json!({
            "version": "1.0",
            "settings": {
                "externalNotification": {
                    "delivery": { "enable": true },
                    "configs": [
                        { "id": "", "type": "customWebhook", "name": "LegacyA", "url": "https://a.example/hook" },
                        { "id": "", "type": "customWebhook", "name": "LegacyB", "url": "https://b.example/hook" }
                    ]
                }
            },
            "instances": []
        });
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        // Account B opens in degraded mode; frontend assigns synthetic IDs `__legacy_channel_idx_0__`
        // and `__legacy_channel_idx_1__`, then user deletes LegacyA (index 0).
        let mut incoming = serde_json::json!({
            "version": "1.0",
            "settings": {
                "externalNotification": {
                    "delivery": { "enable": true },
                    "configs": [
                        { "id": "__legacy_channel_idx_1__", "type": "customWebhook", "name": "LegacyB", "url": "" }
                    ]
                }
            },
            "instances": []
        });

        let outcome = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            incoming.take(),
            Operation::Seal,
            true,
        )
        .expect("deleting LegacyA must preserve LegacyB via synthetic key");
        assert!(outcome.deleted_locked_secrets);
        assert_eq!(outcome.status.locked_secrets.len(), 1);
        assert_eq!(
            outcome.config["settings"]["externalNotification"]["configs"][0]["id"],
            ""
        );

        // Switching back to Account A must decrypt LegacyB's exact URL (not LegacyA's!)
        let mut reopened_a = outcome.config;
        transform_with_store(&store_a, "MaaPetit", &mut reopened_a, Operation::Open).unwrap();
        assert_eq!(
            reopened_a["settings"]["externalNotification"]["configs"][0]["url"],
            "https://b.example/hook"
        );
    }

    #[test]
    fn stale_degraded_view_blocks_overwrite_after_store_recovery_and_coexisting_legacy() {
        let store_a = MemStore::default();
        let mut stored = serde_json::json!({
            "version": "1.0",
            "instances": [{
                "id": "inst-1",
                "preActions": [{ "id": "pa-1", "program": "a.exe", "args": "--secret" }],
                "tasks": []
            }],
            "settings": { "theme": "light" }
        });
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        // Client last loaded a sanitized degraded view (args: "") while store was unavailable,
        // then store_a recovered and baseline is now decryptable.
        let mut incoming = stored.clone();
        incoming["instances"][0]["preActions"][0]["args"] = serde_json::json!("");
        incoming["settings"]["theme"] = serde_json::json!("dark");

        let err = seal_preserving_locked_with_store_and_view(
            &store_a,
            "MaaPetit",
            &stored,
            incoming,
            Operation::Seal,
            true,
            true,
        )
        .expect_err("must refuse overwriting recovered secrets from stale degraded view");
        assert_eq!(err.kind, SecretErrorKind::StaleDegradedView);

        // Coexisting legacy secret path: deleting last locked enc:v2: leaves a legacy plaintext
        // secret on disk; a subsequent stale degraded save with "" must also return StaleDegradedView.
        let store_b = MemStore::default();
        let mut mixed = stored.clone();
        mixed["instances"][0]["preActions"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "id": "pa-legacy",
                "program": "b.exe",
                "args": "--legacy-secret"
            }));
        let mut save1_in = open_lenient_with_store(&store_b, "MaaPetit", mixed.clone()).config;
        save1_in["instances"][0]["preActions"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        let save1 = seal_preserving_locked_with_store_and_view(
            &store_b,
            "MaaPetit",
            &mixed,
            save1_in.clone(),
            Operation::Seal,
            true,
            true,
        )
        .expect("deleting last locked v2 preserves coexisting legacy secret");
        assert!(save1.status.locked_secrets.is_empty());
        assert!(save1.had_legacy_coexisting);
        assert_eq!(
            save1.config["instances"][0]["preActions"][0]["args"],
            "--legacy-secret"
        );

        let err_legacy = seal_preserving_locked_with_store_and_view(
            &store_b,
            "MaaPetit",
            &save1.config,
            save1_in,
            Operation::Seal,
            true,
            true,
        )
        .expect_err("stale degraded save must not wipe coexisting legacy secret");
        assert_eq!(err_legacy.kind, SecretErrorKind::StaleDegradedView);
    }

    #[test]
    fn seal_preserving_handles_non_object_encrypted_values_container_priority_and_omitted_option_keys(
    ) {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = serde_json::json!({
            "version": "1.0",
            "instances": [{
                "id": "shared-id",
                "tasks": [{
                    "id": "t-1",
                    "taskName": "Login",
                    "optionValues": {
                        "AuthOpt": {
                            "type": "input",
                            "values": { "pwd": "" },
                            "encryptedValues": { "pwd": "active-secret" }
                        }
                    }
                }]
            }],
            "recentlyClosed": [{
                "id": "shared-id",
                "tasks": [{
                    "id": "t-1",
                    "taskName": "Login",
                    "optionValues": {
                        "AuthOpt": {
                            "type": "input",
                            "values": { "pwd": "" },
                            "encryptedValues": { "pwd": "closed-secret" }
                        }
                    }
                }]
            }],
            "globalOptionValues": {
                "GlobalAuth": {
                    "type": "input",
                    "values": { "token": "" },
                    "encryptedValues": { "token": "global-secret" }
                }
            },
            "settings": { "theme": "light" }
        });
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        // 1. Client omits AuthOpt and GlobalAuth after open masked them -> must restore both, not delete
        let incoming_omitted = serde_json::json!({
            "version": "1.0",
            "instances": [{
                "id": "shared-id",
                "tasks": [{ "id": "t-1", "taskName": "Login", "optionValues": {} }]
            }],
            "recentlyClosed": [{
                "id": "shared-id",
                "tasks": [{ "id": "t-1", "taskName": "Login", "optionValues": {} }]
            }],
            "globalOptionValues": {},
            "settings": { "theme": "dark" }
        });
        let outcome = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            incoming_omitted,
            Operation::Seal,
            false,
        )
        .expect("omitted optionValues/globalOptionValues keys must be restored");
        assert!(!outcome.deleted_locked_secrets);
        let mut reopened_a = outcome.config;
        transform_with_store(&store_a, "MaaPetit", &mut reopened_a, Operation::Open).unwrap();
        assert_eq!(
            reopened_a["instances"][0]["tasks"][0]["optionValues"]["AuthOpt"]["values"]["pwd"],
            "active-secret"
        );
        assert_eq!(
            reopened_a["recentlyClosed"][0]["tasks"][0]["optionValues"]["AuthOpt"]["values"]["pwd"],
            "closed-secret"
        );
        assert_eq!(
            reopened_a["globalOptionValues"]["GlobalAuth"]["values"]["token"],
            "global-secret"
        );

        // 2. Non-object encryptedValues: null must NOT mark locked secret as preserved
        let incoming_null = serde_json::json!({
            "version": "1.0",
            "instances": [{
                "id": "shared-id",
                "tasks": [{
                    "id": "t-1",
                    "taskName": "Login",
                    "optionValues": {
                        "AuthOpt": { "type": "input", "values": { "pwd": "" }, "encryptedValues": null }
                    }
                }]
            }],
            "recentlyClosed": [{
                "id": "shared-id",
                "tasks": [{ "id": "t-1", "taskName": "Login", "optionValues": {} }]
            }],
            "globalOptionValues": {},
            "settings": { "theme": "dark" }
        });
        let err = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            incoming_null,
            Operation::Seal,
            false,
        )
        .expect_err("encryptedValues: null must trigger LockedDeleteForbidden in WebUI");
        assert_eq!(err.kind, SecretErrorKind::LockedDeleteForbidden);
    }

    #[test]
    fn coexisting_plaintext_secrets_do_not_trigger_mixed_key_rejected() {
        let store_a = MemStore::default();
        let store_b = MemStore::default();
        let mut stored = serde_json::json!({
            "version": "1.0",
            "instances": [{
                "id": "inst-1",
                "preActions": [{ "id": "pa-1", "program": "a.exe", "args": "--secret" }],
                "tasks": []
            }],
            "settings": { "theme": "light" }
        });
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();
        // Inject a historical plaintext preAction alongside the locked enc:v2: preAction
        stored["instances"][0]["preActions"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "id": "pa-legacy",
                "program": "b.exe",
                "args": "--historical-plaintext"
            }));

        let opened_b = open_lenient_with_store(&store_b, "MaaPetit", stored.clone());
        let mut incoming = opened_b.config;
        incoming["settings"]["theme"] = serde_json::json!("dark");

        let outcome = seal_preserving_locked_with_store(
            &store_b,
            "MaaPetit",
            &stored,
            incoming,
            Operation::Seal,
            true,
        )
        .expect("coexisting historical plaintext must not block ordinary settings save");
        assert!(outcome.had_legacy_coexisting);
        assert_eq!(
            outcome.config["instances"][0]["preActions"][1]["args"],
            "--historical-plaintext"
        );
    }

    #[test]
    fn corrupt_kek_in_store_reports_store_unavailable() {
        let store_a = MemStore::default();
        let mut stored = serde_json::json!({
            "version": "1.0",
            "instances": [{
                "id": "inst-1",
                "preActions": [{ "id": "pa-1", "program": "a.exe", "args": "--secret" }],
                "tasks": []
            }]
        });
        transform_with_store(&store_a, "MaaPetit", &mut stored, Operation::Seal).unwrap();

        let corrupt_store = MemStore::default();
        let acct = format!(
            "config-v2:{}",
            crate::keychain::normalize_project("MaaPetit")
        );
        corrupt_store.set(&acct, "not-valid-base64!!!").unwrap();
        let status = inspect_locked_with_store(&corrupt_store, "MaaPetit", &stored);
        assert!(status.store_error.is_some());
        assert_eq!(
            status.locked_secrets[0].reason,
            SecretErrorKind::StoreUnavailable
        );
    }
}
