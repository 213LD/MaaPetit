use super::*;

#[test]
fn plain_test_notifications_keep_the_source_in_every_locale() {
    for locale in ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR", "vi-VN"] {
        for kind in ["customWebhook", "qqBot"] {
            let mut config = delivery_config(kind);
            let before = chrono::Local::now().format("%m-%d").to_string();
            let (title, body) = test_message(&mut config, Some(locale));
            let after = chrono::Local::now().format("%m-%d").to_string();
            assert!(title.starts_with(&before) || title.starts_with(&after));
            assert!(body.contains("MaaPetit"));
            assert!(config.qq_markdown.is_none());
        }
    }
}

#[test]
fn markdown_keeps_paragraphs_inside_messages_only() {
    let body = "\n标题\n\n🎣 钓鱼小结\n用时\n\nMaaPetit敬上\n";
    assert_eq!(
        markdown_chunks(body).unwrap(),
        ["标题\n\n🎣 钓鱼小结  \n用时\n\nMaaPetit敬上"]
    );
    let full = "x".repeat(1800);
    assert_eq!(markdown_chunks(&full).unwrap(), [full.as_str()]);
    assert!(markdown_chunks(&format!("{full}\n\n🎣 钓鱼小结")).is_err());
    let first = "🐟".repeat(896);
    let chunks = markdown_chunks(&format!("{first}\n\n🎣 钓鱼小结")).unwrap();
    assert_eq!(
        chunks,
        [
            format!("（1/2）  \n{first}"),
            "（2/2）  \n🎣 钓鱼小结".into()
        ]
    );
    assert_eq!(
        markdown_chunks(&format!("{}\n\nA", "x".repeat(1797)))
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn qq_formats_and_line_boundaries() {
    let plain = qq_payload(false, "test".into());
    assert_eq!(plain["msg_type"], 0);
    assert_eq!(plain["content"], "test");
    assert!(plain.get("markdown").is_none());
    let body = format!("**{}**\n{}", "🐟".repeat(800), "x".repeat(201));
    let chunks = markdown_chunks(&body).unwrap();
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[0], format!("（1/2）  \n**{}**", "🐟".repeat(800)));
    assert_eq!(chunks[1], format!("（2/2）  \n{}", "x".repeat(201)));
    let md = qq_payload(true, chunks[0].clone());
    assert_eq!(md["msg_type"], 2);
    assert_eq!(md["markdown"]["content"], chunks[0]);
    assert!(md.get("content").is_none());
    assert!(markdown_chunks(&"🐟".repeat(901)).is_err());
}

#[test]
fn markdown_recounts_prefixes_when_nine_segments_become_ten() {
    let mut lines = vec!["🐟".repeat(895); 8];
    lines.extend(["a".repeat(900), "b".repeat(897)]);
    let body = lines.join("\n");
    assert_eq!(
        split_markdown_lines(&body, QQ_MARKDOWN_LIMIT)
            .unwrap()
            .len(),
        9
    );
    let chunks = markdown_chunks(&body).unwrap();
    assert_eq!(chunks.len(), 10);
    for (i, chunk) in chunks.iter().enumerate() {
        assert!(chunk.encode_utf16().count() <= QQ_MARKDOWN_LIMIT);
        assert_eq!(*chunk, format!("（{}/10）  \n{}", i + 1, lines[i]));
    }
}

fn delivery_config(kind: &str) -> NotificationConfig {
    serde_json::from_value(serde_json::json!({ "id": "channel", "type": kind })).unwrap()
}

#[test]
fn weixin_rejection_and_missing_ack_have_distinct_feedback() {
    let config = delivery_config("clawbotLive");
    for (code, status) in [
        (DeliveryCode::WeixinRejected, DeliveryStatus::Failed),
        (DeliveryCode::WeixinUnconfirmed, DeliveryStatus::Unknown),
    ] {
        let mut progress = DeliveryProgress::default();
        progress.prepare(1, 1, DeliveryPhase::Connect);
        progress.advance(DeliveryPhase::Send);
        progress.finish(Err((code, "fixture".into())));
        let result = progress.snapshot(&config, false);
        assert_eq!(result.status, status);
        assert!(result.legacy.error.unwrap().contains("fixture"));
    }
}

#[test]
fn legacy_test_cannot_supply_arbitrary_weixin_content() {
    let result = run_async(test_external_notification(
        delivery_config("clawbotLive"), "title".into(), "custom content".into(),
    ));
    assert_eq!(result.unwrap_err(), "请使用微信渠道的发送测试按钮。");
}

#[test]
fn clawbot_offline_cases_never_claim_delivery() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../../../tests/fixtures/clawbot/delivery.json"
    )).unwrap();
    for case in cases {
        let mut config = delivery_config("clawbotOffline");
        config.id = case["id"].as_str().unwrap().to_owned();
        let result = run_async(test_external_notification_v2(config, None));
        let json = serde_json::to_value(result).unwrap();
        assert_eq!(json["status"], case["expected"]);
        assert_eq!(json["success"], false);
        assert_eq!(json["acceptedSegments"], 0);
    }
    let invalid = offline_clawbot_test(&delivery_config("clawbotOffline"));
    assert_eq!(invalid.status, DeliveryStatus::Failed);
}

#[test]
fn delivery_snapshot_keeps_legacy_shape_and_prioritizes_in_flight() {
    let config = delivery_config("qqBot");
    let mut progress = DeliveryProgress {
        total: Some(2),
        ..Default::default()
    };
    progress.prepare(1, 2, DeliveryPhase::Response);
    progress.accept();
    progress.prepare(2, 2, DeliveryPhase::Token);
    assert_eq!(
        progress.snapshot(&config, true).status,
        DeliveryStatus::Partial
    );

    progress.advance(DeliveryPhase::Send);
    let result = progress.snapshot(&config, true);
    assert_eq!(result.status, DeliveryStatus::Unknown);
    assert_eq!(result.accepted_segments, 1);
    assert_eq!(result.current_segment.state, SegmentState::Unknown);
    assert_eq!(
        serde_json::to_value(&result.legacy).unwrap(),
        serde_json::json!({
            "id": "channel", "type": "qqBot", "success": false,
            "error": "投递结果未知，请先确认是否收到，以免重复发送。"
        })
    );
    let wire = serde_json::to_value(&result).unwrap();
    assert_eq!(wire["acceptedSegments"], 1);
    assert_eq!(wire["totalSegments"], 2);
    assert_eq!(
        wire["currentSegment"],
        serde_json::json!({ "index": 2, "state": "unknown" })
    );
    assert_eq!(wire["safeErrorCode"], "deadline");

    progress.accept();
    assert_eq!(
        progress.snapshot(&config, true).status,
        DeliveryStatus::Accepted
    );
}

#[test]
fn expired_deadline_never_polls_a_request() {
    run_async(async {
        let result =
            before_deadline(Deadline::now(), async { panic!("expired request started") }).await;
        assert!(matches!(result, Err((DeliveryCode::Deadline, _))));
        let result = deliver_batch(
            vec![delivery_config("qqBot")],
            "test".into(),
            "test".into(),
            false,
            Deadline::now(),
        )
        .await;
        assert_eq!(result[0].status, DeliveryStatus::NotAttempted);
    });
}

#[test]
fn validates_channel_config_before_sending() {
    run_async(async {
        let mut webhook = delivery_config("customWebhook");
        webhook.url = Some("http://".into());
        let results = send_external_notifications_v2(
            vec![delivery_config("qqBot"), webhook, delivery_config("legacyWebhook")],
            "test".into(),
            "test".into(),
        )
        .await;
        for result in &results {
            assert_eq!(result.status, DeliveryStatus::Failed);
            assert!(matches!(result.phase, DeliveryPhase::Validation));
        }
        assert!(matches!(
            results[0].safe_error_code,
            Some(DeliveryCode::InvalidConfig)
        ));
        assert!(matches!(
            results[1].safe_error_code,
            Some(DeliveryCode::InvalidUrl)
        ));
        assert!(matches!(results[2].safe_error_code, Some(DeliveryCode::InvalidConfig)));
    });
}

#[test]
fn qq_mock_covers_receipt_and_stops_on_ambiguous_response() {
    use std::io::Write;
    let cases: &[(&str, u16, &[u8], DeliveryStatus)] = &[
        (
            "receipt",
            200,
            br#"{"id":"mock-id","timestamp":"1710000000"}"#,
            DeliveryStatus::Accepted,
        ),
        ("empty", 200, b"", DeliveryStatus::Unknown),
        ("invalid", 200, b"invalid JSON", DeliveryStatus::Unknown),
        (
            "missing",
            200,
            br#"{"timestamp":1710000000}"#,
            DeliveryStatus::Unknown,
        ),
        ("auth", 401, br#"{"code":11200}"#, DeliveryStatus::Failed),
        ("forbidden", 403, b"", DeliveryStatus::Unknown),
        (
            "auth_with_invalid_id",
            200,
            br#"{"id":123,"code":"11201"}"#,
            DeliveryStatus::Failed,
        ),
        (
            "friend",
            400,
            br#"{"code":40054004}"#,
            DeliveryStatus::Failed,
        ),
        (
            "friend_after_receipt",
            400,
            br#"{"code":40054004}"#,
            DeliveryStatus::Partial,
        ),
        (
            "conflicting_code",
            200,
            br#"{"id":"mock-id","timestamp":"1710000000","code":0,"retcode":11200}"#,
            DeliveryStatus::Unknown,
        ),
        (
            "malformed_code",
            200,
            br#"{"id":"mock-id","timestamp":"1710000000","code":{}}"#,
            DeliveryStatus::Unknown,
        ),
        (
            "duplicate_code",
            200,
            br#"{"id":"mock-id","timestamp":"1710000000","code":11200,"code":0}"#,
            DeliveryStatus::Unknown,
        ),
        (
            "invalid_utf8",
            200,
            b"{\"id\":\"\xff\",\"timestamp\":\"1710000000\"}",
            DeliveryStatus::Unknown,
        ),
        ("url", 400, br#"{"code":40054010}"#, DeliveryStatus::Unknown),
        ("token_failure", 403, b"", DeliveryStatus::Failed),
    ];
    for (markdown, &(case, status, body, expected)) in [false, true]
        .into_iter()
        .flat_map(|md| cases.iter().map(move |case| (md, case)))
    {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut token =
                accept_with_timeout(listener.try_clone().unwrap()).expect("token request");
            assert!(read_full_http_request(&mut token).starts_with(b"POST /token "));
            let (token_status, token_body) = if case == "token_failure" {
                (403, "{}")
            } else {
                (200, r#"{"access_token":"mock-token","expires_in":3600}"#)
            };
            write!(token, "HTTP/1.1 {token_status} Mock\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{token_body}", token_body.len()).unwrap();
            drop(token);

            let requests = match expected {
                DeliveryStatus::Accepted | DeliveryStatus::Partial => 2,
                _ if case == "token_failure" => 0,
                _ => 1,
            };
            for index in 0..requests {
                let mut request = accept_with_timeout(listener.try_clone().unwrap())
                    .expect("message request");
                let message = read_full_http_request(&mut request);
                assert!(message.starts_with(b"POST /v2/users/mock-user/messages "));
                let raw = std::str::from_utf8(&message)
                    .unwrap()
                    .split_once("\r\n\r\n")
                    .unwrap()
                    .1;
                let payload: serde_json::Value = serde_json::from_str(raw).unwrap();
                assert_eq!(payload["msg_type"], if markdown { 2 } else { 0 });
                if markdown {
                    let text = payload["markdown"]["content"].as_str().unwrap();
                    assert!(text.encode_utf16().count() <= QQ_MARKDOWN_LIMIT);
                    assert!(text.ends_with(if index == 0 { "first" } else { "second" }));
                    assert!(payload.get("content").is_none());
                }
                let (status, body) = if case == "friend_after_receipt" && index == 0 {
                    (
                        200,
                        br#"{"id":"mock-id","timestamp":"1710000000"}"#.as_slice(),
                    )
                } else {
                    (status, body)
                };
                write!(
                    request,
                    "HTTP/1.1 {status} Mock\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .unwrap();
                request.write_all(body).unwrap();
            }
            listener.set_nonblocking(true).unwrap();
            (listener, case)
        });
        let service = QqService {
            token_url: &format!("{url}/token"),
            api_url: &url,
        };
        let config = NotificationConfig {
            format: markdown.then(|| "markdown".into()),
            qq_markdown: markdown.then(|| format!("{}first\nsecond", "x".repeat(1787))),
            app_id: Some(format!("mock-{case}-{markdown}")),
            app_secret: Some("mock-secret".into()),
            user_openid: Some("mock-user".into()),
            ..delivery_config("qqBot")
        };
        let long_message = "a".repeat(QQ_TEXT_CHUNK_LIMIT + 1);
        // A confirmed receipt advances the batch; ambiguity stops replay and the next segment.
        let content = long_message.as_str();
        let progress = Progress::default();
        run_async(async {
            let result = send_qq_bot(
                &config,
                "test",
                content,
                Deadline::now() + Duration::from_secs(3),
                &progress,
                service,
            )
            .await;
            progress.lock().unwrap().finish(result);
        });
        let (listener, case) = server.join().unwrap();
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
        );
        let result = progress.lock().unwrap().snapshot(&config, false);
        assert_eq!(result.status, expected, "{case}");
        if matches!(case, "friend" | "friend_after_receipt") {
            assert_eq!(result.current_segment.state, SegmentState::Rejected);
            assert!(result.legacy.error.unwrap().contains("添加机器人为好友"));
            assert!(matches!(
                result.safe_error_code,
                Some(DeliveryCode::QqRejected)
            ));
        }
        if matches!(
            case,
            "auth" | "auth_with_invalid_id" | "conflicting_code" | "forbidden"
        ) {
            assert!(QQ_TOKEN_CACHE
                .lock()
                .unwrap()
                .as_ref()
                .is_none_or(|(app, _, _)| { Some(app.as_str()) != config.app_id.as_deref() }));
        }
    }
}

#[test]
fn token_deadline_leaves_message_unattempted() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        use std::io::Read;
        let mut socket =
            accept_with_timeout(listener.try_clone().unwrap()).expect("token request");
        assert!(read_full_http_request(&mut socket).starts_with(b"POST /token "));
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        assert_eq!(
            socket.read(&mut [0]).unwrap(),
            0,
            "deadline closes token request"
        );
        listener.set_nonblocking(true).unwrap();
        assert!(
            matches!(listener.accept(), Err(err) if err.kind() == std::io::ErrorKind::WouldBlock)
        );
    });
    let config = NotificationConfig {
        app_id: Some("mock-token-timeout".into()),
        app_secret: Some("mock-secret".into()),
        user_openid: Some("mock-user".into()),
        ..delivery_config("qqBot")
    };
    let progress = Progress::default();
    run_async(async {
        let service = QqService {
            token_url: &format!("{url}/token"),
            api_url: &url,
        };
        let result = send_qq_bot(
            &config,
            "test",
            "test",
            Deadline::now() + Duration::from_secs(1),
            &progress,
            service,
        )
        .await;
        progress.lock().unwrap().finish(result);
    });
    server.join().unwrap();
    let result = progress.lock().unwrap().snapshot(&config, false);
    assert_eq!(result.status, DeliveryStatus::NotAttempted);
    assert!(matches!(result.phase, DeliveryPhase::Token));
    assert!(matches!(
        result.safe_error_code,
        Some(DeliveryCode::Deadline)
    ));
}

#[test]
fn batch_deadline_keeps_completed_webhook_and_drops_in_flight_request() {
    use std::io::{Read, Write};
    let slow = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let fast = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let configs = [&slow, &fast].map(|socket| NotificationConfig {
        url: Some(format!("http://{}/notify", socket.local_addr().unwrap())),
        body: Some(r#"{"content":"{content}"}"#.into()),
        ..delivery_config("customWebhook")
    });
    let slow_server = std::thread::spawn(move || {
        let mut socket = accept_with_timeout(slow).expect("slow webhook request");
        assert!(read_full_http_request(&mut socket).starts_with(b"POST /notify "));
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        assert_eq!(
            socket.read(&mut [0]).unwrap(),
            0,
            "batch must drop the pending request"
        );
    });
    let fast_server = std::thread::spawn(move || {
        let mut socket = accept_with_timeout(fast).expect("fast webhook request");
        read_full_http_request(&mut socket);
        socket
            .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
            .unwrap();
    });
    let results = run_async(async {
        deliver_batch(
            configs.into(),
            "test".into(),
            "a b".into(),
            false,
            Deadline::now() + Duration::from_secs(1),
        )
        .await
    });
    slow_server.join().unwrap();
    fast_server.join().unwrap();
    assert_eq!(results[0].status, DeliveryStatus::Unknown);
    assert_eq!(results[1].status, DeliveryStatus::Accepted);
}

#[test]
fn escape_preserves_chinese_and_quotes() {
    assert_eq!(escape_json_string("标题\"测试\""), "标题\\\"测试\\\"");
}

#[test]
fn escape_backslash_not_doubled_wrongly() {
    assert_eq!(escape_json_string("a\\b"), "a\\\\b");
}

#[test]
fn escape_keeps_cr_and_lf_semantics() {
    // CRLF 应转义为 \r\n 字面量，而不是丢弃 \r
    assert_eq!(escape_json_string("a\r\nb"), "a\\r\\nb");
    assert_eq!(escape_json_string("a\nb"), "a\\nb");
}

#[test]
fn escape_tab_and_control_chars() {
    assert_eq!(escape_json_string("a\tb"), "a\\tb");
    assert_eq!(escape_json_string("a\u{1}b"), "a\\u0001b");
}

#[test]
fn render_body_valid_json_with_special_chars() {
    let body = render_custom_body(
        "{\"title\":\"{title}\",\"content\":\"{content}\"}",
        "含\"引号\"",
        "第一行\r\n第二行\t制表",
        "2026-12-07 15:00:00",
    )
    .expect("应生成合法 JSON");
    let value: serde_json::Value = serde_json::from_str(&body).expect("应可解析");
    assert_eq!(value["title"], "含\"引号\"");
    assert_eq!(value["content"], "第一行\r\n第二行\t制表");
}

#[test]
fn render_body_rejects_placeholder_outside_string() {
    let result = render_custom_body("{\"count\":{title}}", "3", "x", "t");
    assert!(result.is_err());
}

#[test]
fn render_body_rejects_invalid_template() {
    let result = render_custom_body("not json {title}", "x", "y", "t");
    assert!(result.is_err());
}

#[test]
fn headers_parse_ok_and_skip_blank_lines() {
    let parsed =
        parse_custom_headers("Authorization: Bearer xxx\n\nX-Env: prod").expect("应解析成功");
    assert_eq!(parsed.len(), 2);
}

#[test]
fn headers_reject_line_without_colon() {
    assert!(parse_custom_headers("Authorization Bearer xxx").is_err());
}

#[test]
fn headers_reject_duplicate_names_case_insensitive() {
    assert!(parse_custom_headers("X-Token: a\nx-token: b").is_err());
}

#[test]
fn qq_secret_decrypt_roundtrip() {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    use base64::{engine::general_purpose::STANDARD, Engine};

    let key = [3u8; 32];
    let nonce = Nonce::from_slice(&[7u8; 12]);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    let combined = cipher
        .encrypt(nonce, b"test-client-secret".as_ref())
        .expect("加密应成功");
    let mut raw = nonce.to_vec();
    raw.extend_from_slice(&combined);
    let encoded = STANDARD.encode(raw);
    assert_eq!(
        decrypt_qq_client_secret(&encoded, &key).expect("解密应成功"),
        "test-client-secret"
    );
    // 密钥错误时必须失败而不是返回乱码
    assert!(decrypt_qq_client_secret(&encoded, &[9u8; 32]).is_err());
}

#[test]
fn chunk_text_short_text_unchanged() {
    assert_eq!(
        chunk_text("一小段文字", 3800),
        vec!["一小段文字".to_string()]
    );
}

#[test]
fn chunk_text_long_text_lossless() {
    let text = "第一行日志\n".repeat(500) + &"尾".repeat(100);
    let chunks = chunk_text(&text, 100);
    assert!(chunks.len() > 1);
    assert!(chunks.iter().all(|c| c.chars().count() <= 100));
    assert_eq!(chunks.concat(), text);
}

#[test]
fn render_body_does_not_re_substitute_inserted_values() {
    // 标题里恰好含有 {time} 字样时不得被二次替换
    let body = render_custom_body(
        "{\"t\":\"{title}\",\"c\":\"{content}\"}",
        "标题 {time} 字面量",
        "正文",
        "2026-12-07 12:00:00",
    )
    .expect("渲染应成功");
    let parsed: serde_json::Value = serde_json::from_str(&body).expect("应为合法 JSON");
    assert_eq!(parsed["t"], "标题 {time} 字面量");
    assert_eq!(parsed["c"], "正文");
}

#[test]
fn render_body_rejects_placeholder_in_key() {
    assert!(render_custom_body("{\"{title}\":\"x\"}", "t", "c", "now").is_err());
}

fn run_async<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("测试运行时创建失败")
        .block_on(future)
}

/// 限时接受一个连接，避免客户端提前失败时测试线程永久阻塞在 accept 上。
fn accept_with_timeout(listener: std::net::TcpListener) -> Option<std::net::TcpStream> {
    listener.set_nonblocking(true).ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                // Windows (Winsock) 上从非阻塞 TcpListener accept 得到的 TcpStream 会继承非阻塞模式，
                // 显式恢复阻塞模式并配置超时，避免后续 read/write 偶发 WouldBlock (10035) 或无限阻塞。
                stream.set_nonblocking(false).ok()?;
                stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
                stream.set_write_timeout(Some(Duration::from_secs(5))).ok()?;
                return Some(stream);
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    }
}

/// 读取完整 HTTP 请求（含按 Content-Length 声明的正文），用于确认服务端已收到请求。
fn read_full_http_request(stream: &mut std::net::TcpStream) -> Vec<u8> {
    use std::io::Read;

    let mut data = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        let read = match stream.read(&mut buffer) {
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => panic!("读取请求失败: {error}"),
        };
        if read == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..read]);
        if let Some(header_end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&data[..header_end]).to_ascii_lowercase();
            let content_length = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if data.len() >= header_end + 4 + content_length {
                break;
            }
        }
    }
    data
}

#[test]
fn custom_post_keeps_headers_and_expands_json_strings_once() {
    use std::io::Write;

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let mut stream = accept_with_timeout(listener).expect("missing POST request");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let request = String::from_utf8(read_full_http_request(&mut stream)).unwrap();
        stream
            .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
            .unwrap();
        request
    });
    let config: NotificationConfig = serde_json::from_value(serde_json::json!({
        "id": "mock",
        "type": "customWebhook",
        "url": format!("http://{address}/notify"),
        "headers": "X-Existing: old-value",
        "body": r#"{"title":"{title}","content":"{content}","time":"{time}"}"#,
    }))
    .unwrap();
    let title = "\"header\" 🦀";
    let content = "line one\nline two\\{time} {title} {content}";
    run_async(async {
        let progress = Progress::default();
        send_webhook(
            &config,
            title,
            content,
            Deadline::now() + Duration::from_secs(15),
            &progress,
        )
        .await
        .unwrap();
        assert_eq!(
            progress.lock().unwrap().snapshot(&config, false).status,
            DeliveryStatus::Accepted
        );
    });

    let request = server.join().unwrap();
    let (headers, body) = request.split_once("\r\n\r\n").unwrap();
    assert!(headers.starts_with("POST /notify HTTP/1.1\r\n"));
    assert!(headers
        .to_ascii_lowercase()
        .contains("\r\nx-existing: old-value"));
    let body: serde_json::Value = serde_json::from_str(body).unwrap();
    assert_eq!(body["title"], title);
    assert_eq!(body["content"], content);
    assert!(body["time"]
        .as_str()
        .is_some_and(|time| !time.is_empty() && time != "{time}"));
}

fn test_diagnostic(
    operation: NotificationOperation,
    stage: RequestStage,
    is_timeout: bool,
    is_connect: bool,
    is_request: bool,
) -> NetworkDiagnostic {
    NetworkDiagnostic {
        operation,
        stage,
        is_timeout,
        is_connect,
        is_request,
        io_kind: None,
        os_error: None,
        http_status: None,
    }
}

#[test]
fn network_error_messages_are_actionable_and_do_not_claim_tls() {
    let timeout = test_diagnostic(
        NotificationOperation::QqBindPoll,
        RequestStage::RequestSend,
        true,
        false,
        false,
    );
    assert_eq!(timeout.user_message(), "请求超时，请检查网络后重试。");

    let connect = test_diagnostic(
        NotificationOperation::QqBindStart,
        RequestStage::RequestSend,
        false,
        true,
        false,
    );
    assert_eq!(
        connect.user_message(),
        "无法建立网络连接，请检查网络或代理设置。"
    );

    // 连接失败可能是 DNS、TCP、TLS、代理等任一原因，提示不得推断为证书问题。
    for diagnostic in [&timeout, &connect] {
        let message = diagnostic.user_message();
        assert!(!message.contains("证书"));
        assert!(!message.contains("TLS"));
        assert!(!message.contains("SSL"));
    }

    let read = test_diagnostic(
        NotificationOperation::QqSend,
        RequestStage::ResponseRead,
        false,
        false,
        true,
    );
    assert_eq!(
        read.user_message(),
        "读取服务响应失败，具体诊断信息已记录到日志。"
    );

    let unknown = test_diagnostic(
        NotificationOperation::CustomWebhook,
        RequestStage::RequestSend,
        false,
        false,
        false,
    );
    assert_eq!(
        unknown.user_message(),
        "请求发送失败，具体诊断信息已记录到日志。"
    );

    let build = test_diagnostic(
        NotificationOperation::CustomWebhook,
        RequestStage::ClientBuild,
        false,
        false,
        false,
    );
    assert_eq!(
        build.user_message(),
        "无法初始化网络请求，具体诊断信息已记录到日志。"
    );
}

#[test]
fn diagnostic_log_line_is_whitelisted_and_has_status() {
    let diagnostic = NetworkDiagnostic {
        operation: NotificationOperation::QqSend,
        stage: RequestStage::ResponseRead,
        is_timeout: false,
        is_connect: false,
        is_request: true,
        io_kind: Some("UnexpectedEof".to_string()),
        os_error: Some(10054),
        http_status: Some(503),
    };
    assert_eq!(
        diagnostic.log_line(7),
        "notification_network_error operation=qq_send stage=response_read is_timeout=false is_connect=false is_request=true io_kind=UnexpectedEof os_error=10054 http_status=503 suppressed=7"
    );
}

#[test]
fn unknown_request_error_uses_generic_prompt() {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .no_proxy()
        .build()
        .expect("构建客户端失败");
    // 相对 URL 无法构造请求，但既不是超时也不是连接失败，必须保留为未知原因。
    let error = run_async(async { client.get("not-a-valid-url").send().await })
        .expect_err("非法 URL 应失败");
    let diagnostic = NetworkDiagnostic::from_reqwest(
        NotificationOperation::CustomWebhook,
        RequestStage::RequestSend,
        &error,
        None,
    );
    assert!(!diagnostic.is_timeout);
    assert!(!diagnostic.is_connect);
    assert_eq!(
        diagnostic.user_message(),
        "请求发送失败，具体诊断信息已记录到日志。"
    );
    let line = diagnostic.log_line(0);
    assert!(line.contains("stage=request_send"));
    assert!(line.contains("is_timeout=false"));
    assert!(line.contains("is_connect=false"));
    assert!(!line.contains("not-a-valid-url"));
}

#[test]
fn local_connect_failure_uses_connect_prompt_without_leaking_url() {
    // 先占用再释放一个本地端口，随后连接该端口：不依赖外部 DNS，也不依赖公网。
    // Windows 上拒绝连接可能耗时约 2 秒，所以请求超时留足余量；connect_timeout 单独限制建连。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
    let addr = listener.local_addr().expect("读取本地端口失败");
    drop(listener);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .no_proxy()
        .build()
        .expect("构建客户端失败");
    let error = run_async(async {
        client
            .get(format!(
                "http://{addr}/super-secret-token?openid=secret-openid"
            ))
            .send()
            .await
    })
    .expect_err("本地关闭端口应连接失败");

    let diagnostic = NetworkDiagnostic::from_reqwest(
        NotificationOperation::QqBindStart,
        RequestStage::RequestSend,
        &error,
        None,
    );
    assert!(
        diagnostic.is_connect,
        "本地连接失败应标记 is_connect: {}",
        diagnostic.log_line(0)
    );
    assert!(!diagnostic.is_timeout, "不应把连接失败标记为超时");
    assert_eq!(
        diagnostic.user_message(),
        "无法建立网络连接，请检查网络或代理设置。"
    );
    let line = diagnostic.log_line(0);
    assert!(line.contains("stage=request_send"));
    assert!(!line.contains("super-secret-token"));
    assert!(!line.contains("secret-openid"));
    assert!(!line.contains(&format!("{addr}")));
    assert!(!line.contains("证书"));
    assert!(!line.contains("TLS"));
}

#[test]
fn local_timeout_is_classified_as_timeout() {
    use std::io::Read;

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
    let addr = listener.local_addr().expect("读取本地端口失败");
    let server = std::thread::spawn(move || {
        if let Some(mut stream) = accept_with_timeout(listener) {
            let mut buffer = [0u8; 512];
            let _ = stream.read(&mut buffer);
            // 保持连接但不发响应，触发客户端请求超时。
            std::thread::sleep(Duration::from_millis(500));
        }
    });

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(100))
        .no_proxy()
        .build()
        .expect("构建客户端失败");
    let error = run_async(async {
        client
            .get(format!("http://{addr}/super-secret-token"))
            .send()
            .await
    })
    .expect_err("服务端不响应应超时");
    server.join().expect("服务线程失败");

    let diagnostic = NetworkDiagnostic::from_reqwest(
        NotificationOperation::QqToken,
        RequestStage::RequestSend,
        &error,
        None,
    );
    assert!(diagnostic.is_timeout, "应标记 is_timeout");
    assert_eq!(diagnostic.user_message(), "请求超时，请检查网络后重试。");
    let line = diagnostic.log_line(0);
    assert!(line.contains("operation=qq_token"));
    assert!(!line.contains("super-secret-token"));
}

#[test]
fn qq_send_timeout_after_full_request_is_uncertain() {
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
    let addr = listener.local_addr().expect("读取本地端口失败");
    let accepted = Arc::new(AtomicUsize::new(0));
    let accepted_server = accepted.clone();
    let server = std::thread::spawn(move || {
        if let Some(mut stream) = accept_with_timeout(listener) {
            accepted_server.fetch_add(1, Ordering::SeqCst);
            let request = read_full_http_request(&mut stream);
            assert!(
                String::from_utf8_lossy(&request).contains("super-secret-body"),
                "服务端应在超时前收到完整请求"
            );
            // 已收到完整请求，但延迟返回响应头：此时客户端无法判断消息是否已处理。
            std::thread::sleep(Duration::from_millis(1000));
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            let _ = stream.flush();
        }
    });

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(300))
        .no_proxy()
        .build()
        .expect("构建客户端失败");
    let error = run_async(async {
        client
            .post(format!("http://{addr}/v2/users/secret-openid/messages"))
            .header("Authorization", "QQBot super-secret-token")
            .json(&serde_json::json!({ "content": "super-secret-body" }))
            .send()
            .await
    })
    .expect_err("服务端延迟响应应超时");
    server.join().expect("服务线程失败");
    assert_eq!(accepted.load(Ordering::SeqCst), 1, "超时后不得自动重发");

    assert!(error.is_timeout());
}

#[test]
fn truncated_response_is_classified_as_response_read() {
    use std::io::{Read, Write};

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
    let addr = listener.local_addr().expect("读取本地端口失败");
    let server = std::thread::spawn(move || {
        if let Some(mut stream) = accept_with_timeout(listener) {
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\nshort",
            );
            let _ = stream.flush();
        }
    });

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .no_proxy()
        .build()
        .expect("构建客户端失败");
    let status = run_async(async {
        let response = client
            .post(format!("http://{addr}/super-secret-path"))
            .header("Authorization", "Bearer super-secret-header")
            .body("super-secret-body")
            .send()
            .await
            .expect("响应头应成功");
        let status = response.status().as_u16();
        let error = response.text().await.expect_err("截断的响应体应读取失败");
        (status, error)
    });
    server.join().expect("服务线程失败");

    let diagnostic = NetworkDiagnostic::from_reqwest(
        NotificationOperation::CustomWebhook,
        RequestStage::ResponseRead,
        &status.1,
        Some(status.0),
    );
    assert!(!diagnostic.is_timeout);
    assert!(!diagnostic.is_connect);
    assert_eq!(
        diagnostic.user_message(),
        "读取服务响应失败，具体诊断信息已记录到日志。"
    );
    let line = diagnostic.log_line(0);
    assert!(line.contains("stage=response_read"));
    assert!(line.contains("http_status=200"));
    for secret in [
        "super-secret-path",
        "super-secret-header",
        "super-secret-body",
    ] {
        assert!(!line.contains(secret), "日志不应包含 {secret}");
        assert!(!diagnostic.user_message().contains(secret));
    }
}

#[test]
fn poll_log_throttle_limits_repeats_and_respects_reset() {
    let start = Instant::now();
    let mut throttle = PollErrorLogThrottle::default();
    assert_eq!(throttle.allow(start), Some(0));
    assert_eq!(throttle.allow(start + Duration::from_secs(1)), None);
    assert_eq!(throttle.allow(start + Duration::from_secs(2)), None);
    // 到达间隔后放行一条摘要，并带上此前被抑制的 2 条。
    assert_eq!(throttle.allow(start + Duration::from_secs(30)), Some(2));
    assert_eq!(throttle.allow(start + Duration::from_secs(31)), None);

    throttle.reset();
    assert_eq!(throttle.allow(start + Duration::from_secs(31)), Some(0));
}

#[test]
fn poll_log_throttle_is_isolated_per_session() {
    let start = Instant::now();
    let session_a = Mutex::new(PollErrorLogThrottle::default());
    let session_b = Mutex::new(PollErrorLogThrottle::default());

    // 两个会话各自的首条失败都必须可见，不能互相压制。
    assert_eq!(session_a.lock().unwrap().allow(start), Some(0));
    assert_eq!(session_b.lock().unwrap().allow(start), Some(0));
    assert_eq!(
        session_a
            .lock()
            .unwrap()
            .allow(start + Duration::from_secs(1)),
        None
    );
    assert_eq!(
        session_b
            .lock()
            .unwrap()
            .allow(start + Duration::from_secs(1)),
        None
    );

    // A 恢复只重置 A；B 的持续失败仍保持静默，不会被 A 的成功意外放行。
    reset_poll_error_log_throttle(&session_a);
    assert_eq!(
        session_a
            .lock()
            .unwrap()
            .allow(start + Duration::from_secs(2)),
        Some(0)
    );
    assert_eq!(
        session_b
            .lock()
            .unwrap()
            .allow(start + Duration::from_secs(2)),
        None
    );

    // B 到达间隔后仍输出自己的摘要，包含此前被抑制的条数。
    assert_eq!(
        session_b
            .lock()
            .unwrap()
            .allow(start + Duration::from_secs(30)),
        Some(2)
    );
}

#[test]
#[ignore = "manual: point MAA_TLS_TEST_ENDPOINT at a local HTTPS server with an untrusted certificate"]
fn tls_failure_is_not_misreported_as_certificate_error() {
    let endpoint = std::env::var("MAA_TLS_TEST_ENDPOINT")
        .expect("请设置 MAA_TLS_TEST_ENDPOINT 指向使用不受信任证书的本地 HTTPS 服务");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .no_proxy()
        .build()
        .expect("构建客户端失败");
    let error = run_async(async { client.get(&endpoint).send().await })
        .expect_err("不受信任证书应导致 TLS 失败");

    let diagnostic = NetworkDiagnostic::from_reqwest(
        NotificationOperation::QqBindStart,
        RequestStage::RequestSend,
        &error,
        None,
    );
    let line = diagnostic.log_line(0);
    assert!(line.contains("stage=request_send"));
    // 平台无法可靠区分证书、握手、代理等具体 TLS 原因时，只能保留为未知 / 连接失败，
    // 提示与日志都不得声称是证书问题。
    assert!(!diagnostic.user_message().contains("证书"));
    assert!(!diagnostic.user_message().contains("TLS"));
    assert!(!line.contains("证书"));
    assert!(!line.contains("TLS"));
    assert!(!line.contains("https://"));
    eprintln!("TLS diagnostic (sanitized): {line}");
}
