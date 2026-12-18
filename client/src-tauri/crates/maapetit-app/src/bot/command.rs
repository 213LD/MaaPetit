//! Command parsing, authorization checks and command replies.
//!
//! This module deliberately has no network or channel code: both QQ and WeChat
//! loops call `plan` and execute the returned action.

use std::sync::Arc;

use maapetit_config::AppConfigState;
use maapetit_maa::{self as maa, MaaState};
use serde_json::{json, Value};

use super::i18n::Lang;
use super::note;

#[derive(Clone, Copy)]
pub enum StatsKind {
    Progress,
    Summary,
}

impl StatsKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Progress => "progress",
            Self::Summary => "summary",
        }
    }
}

pub enum CommandAction {
    Reply {
        text: String,
        keyboard: bool,
    },
    Start {
        id: String,
        name: String,
    },
    Stats(StatsKind),
}

/// Only slash-prefixed messages are commands; ordinary chat is ignored.
pub fn is_command_message(content: &str) -> bool {
    let text = content.trim_start();
    text.starts_with('/') || text.starts_with('／')
}

/// Normalize a command message into its command name and argument remainder.
fn split_command(content: &str) -> (String, String) {
    let text = content.trim().replace('／', "/");
    let text = text.trim_start_matches('/');
    let mut parts = text.splitn(2, char::is_whitespace);
    let name = parts.next().unwrap_or("").to_lowercase();
    let arg = parts.next().unwrap_or("").trim().to_string();
    (name, arg)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Menu,
    Start,
    Stop,
    Status,
    StatsProgress,
    StatsSummary,
    Unknown,
}

fn parse_name(name: &str) -> Command {
    match name {
        "菜单" | "自动流菜单" | "menu" | "帮助" | "help" | "?" | "選單" | "メニュー" | "메뉴" => {
            Command::Menu
        }
        "开始" | "开始自动流" | "启动" | "start" | "sart" | "開始" | "開始自動流" | "시작" => {
            Command::Start
        }
        "停止" | "停止自动流" | "结束" | "stop" | "終了" | "停止自動流" | "중지" => Command::Stop,
        "状态" | "status" | "狀態" | "ステータス" | "상태" => Command::Status,
        "钓鱼进度" | "进度" | "钓鱼" | "fish" | "fishing" | "釣魚進度" | "釣り進捗" | "낚시"
        | "진행" => Command::StatsProgress,
        "钓鱼小结" | "小结" | "今日小结" | "当天小结" | "钓鱼统计" | "summary" | "釣魚小結"
        | "釣り小結" | "요약" => Command::StatsSummary,
        _ => Command::Unknown,
    }
}

/// Command category for logs; never includes the original message or arguments.
pub fn command_kind(content: &str) -> &'static str {
    let (name, _) = split_command(content);
    match parse_name(&name) {
        Command::Menu => "menu",
        Command::Start => "start",
        Command::Stop => "stop",
        Command::Status => "status",
        Command::StatsProgress => "stats-progress",
        Command::StatsSummary => "stats-summary",
        Command::Unknown => "unknown",
    }
}

pub fn instances(config: &AppConfigState) -> Vec<(String, String)> {
    let snapshot = config.snapshot();
    let mut result = Vec::new();
    if let Some(list) = snapshot.value["instances"].as_array() {
        for item in list {
            let id = item["id"].as_str().unwrap_or_default().to_string();
            let name = item["name"].as_str().unwrap_or(&id).to_string();
            if !id.is_empty() {
                result.push((id, name));
            }
        }
    }
    result
}

pub(crate) fn is_running(maa_state: &MaaState, id: &str) -> bool {
    maa::get_instance_state(maa_state, id).is_ok_and(|state| state.is_running)
}

fn running_label(maa_state: &MaaState, id: &str, lang: Lang) -> &'static str {
    if is_running(maa_state, id) {
        lang.running()
    } else {
        lang.idle()
    }
}

/// Parse a 1-based instance index; non-numeric values return None.
fn resolve_instance_index(arg: &str, len: usize, lang: Lang) -> Option<Result<usize, String>> {
    let index = arg.parse::<usize>().ok()?;
    if index == 0 {
        return Some(Err(lang.index_from_one(len)));
    }
    if index > len {
        return Some(Err(lang.index_out_of_range(arg, len)));
    }
    Some(Ok(index - 1))
}

fn pick_instance(config: &AppConfigState, arg: &str, lang: Lang) -> Result<(String, String), String> {
    let list = instances(config);
    if list.is_empty() {
        return Err(lang.no_instances().to_string());
    }
    if !arg.is_empty() {
        if let Some(result) = resolve_instance_index(arg, list.len(), lang) {
            return result.map(|index| list[index].clone());
        }
        if let Some(found) = list.iter().find(|(id, name)| id == arg || name == arg) {
            return Ok(found.clone());
        }
        return Err(lang.instance_not_found(arg));
    }
    let snapshot = config.snapshot();
    if let Some(active) = snapshot.value["lastActiveInstanceId"].as_str() {
        if let Some(found) = list.iter().find(|(id, _)| id == active) {
            return Ok(found.clone());
        }
    }
    Ok(list[0].clone())
}

fn button(lang: Lang, label: &str, data: &str) -> Value {
    json!({
        "id": format!("{}-{}", label.chars().map(|c| c as u32).sum::<u32>(), data.len()),
        "render_data": {"label": label, "visited_label": label, "style": 1},
        "action": {
            "type": 2,
            "permission": {"type": 2},
            "data": data,
            "enter": true,
            "reply": false,
            "unsupport_tips": lang.upgrade_qq_tips(),
        }
    })
}

pub fn keyboard(config: &AppConfigState) -> Value {
    let lang = Lang::from_config(config);
    let allow_control = super::channel::control_enabled(config);
    let list = instances(config);
    let mut rows = Vec::new();
    if allow_control {
        let mut row_buttons = Vec::new();
        for index in 0..list.len().min(6) {
            row_buttons.push(button(
                lang,
                &lang.button_start(index + 1),
                &format!("/开始自动流 {}", index + 1),
            ));
        }
        for chunk in row_buttons.chunks(3) {
            rows.push(json!({"buttons": chunk}));
        }
        if !rows.is_empty() {
            rows.push(json!({"buttons": [
                button(lang, lang.button_stop(), "/停止自动流"),
                button(lang, lang.button_status(), "/状态"),
                button(lang, lang.button_menu(), "/菜单"),
            ]}));
        } else {
            rows.push(json!({"buttons": [
                button(lang, lang.button_status(), "/状态"),
                button(lang, lang.button_menu(), "/菜单"),
            ]}));
        }
    } else {
        rows.push(json!({"buttons": [
            button(lang, lang.button_status(), "/状态"),
            button(lang, lang.button_menu(), "/菜单"),
        ]}));
    }
    rows.push(json!({"buttons": [
        button(lang, lang.button_progress(), "/钓鱼进度"),
        button(lang, lang.button_summary(), "/钓鱼小结"),
    ]}));
    Value::Array(rows)
}

fn menu_text(config: &AppConfigState, maa_state: &MaaState, lang: Lang) -> String {
    let allow_control = super::channel::control_enabled(config);
    let mut lines = vec![
        lang.menu_header().to_string(),
        format!("{} — {}", lang.cmd_menu(), lang.desc_menu()),
        format!("{} — {}", lang.cmd_status(), lang.desc_status()),
    ];
    if allow_control {
        lines.push(format!("{} — {}", lang.cmd_start_example(), lang.desc_start()));
        lines.push(format!("{} — {}", lang.cmd_stop(), lang.desc_stop()));
    }
    lines.push(format!("{} — {}", lang.cmd_progress(), lang.desc_progress()));
    lines.push(format!("{} — {}", lang.cmd_summary(), lang.desc_summary()));
    if !allow_control {
        lines.push(lang.menu_control_disabled_note().to_string());
    }
    lines.push("".into());
    lines.push(lang.flows_header().to_string());
    for (index, (id, name)) in instances(config).iter().enumerate() {
        lines.push(format!(
            "{}. {} — {}",
            index + 1,
            name,
            running_label(maa_state, id, lang)
        ));
    }
    lines.join("\n")
}

fn status_text(config: &AppConfigState, maa_state: &MaaState, lang: Lang) -> String {
    let mut lines = vec![lang.status_header().to_string()];
    for (index, (id, name)) in instances(config).iter().enumerate() {
        lines.push(format!(
            "{}. {} — {}",
            index + 1,
            name,
            running_label(maa_state, id, lang)
        ));
    }
    lines.join("\n")
}

/// Be conservative when the controller or project is missing: a permission
/// check failure must never silently downgrade to "no administrator needed".
fn needs_admin(config: &AppConfigState, instance_id: &str) -> bool {
    let snapshot = config.snapshot();
    let Some(instance) = snapshot.value["instances"]
        .as_array()
        .and_then(|list| list.iter().find(|item| item["id"] == instance_id))
    else {
        return true;
    };
    let Some(controller_name) = instance["controllerName"].as_str() else {
        return true;
    };
    let Some(project) = config.project() else {
        return true;
    };
    let Some(controller) = project
        .controllers
        .iter()
        .find(|controller| controller["name"] == controller_name)
    else {
        return true;
    };
    controller["permission_required"] == true
}

fn stop_instance(arg: &str, config: &AppConfigState, maa_state: &MaaState, lang: Lang) -> String {
    let (id, name) = match pick_instance(config, arg, lang) {
        Ok(found) => found,
        Err(error) => return format!("❌ {error}"),
    };
    let Ok(states) = maa::get_all_states(maa_state) else {
        return lang.read_state_failed().to_string();
    };
    let Some(state) = states.instances.get(&id) else {
        return lang.instance_not_initialized(&name);
    };
    let Some(active) = &state.active_run else {
        return lang.not_running(&name);
    };
    match maa::stop_task(maa_state, &id, &active.id) {
        Ok(_) => lang.stop_sent(&name),
        Err(error) => {
            note(&format!("stop command failed: {error}"));
            lang.stop_failed(&name)
        }
    }
}

/// Parse and plan a command. Start commands return a `Start` action only after
/// the host-side checks pass; the channel layer then queues the actual request.
pub fn plan(content: &str, config: &Arc<AppConfigState>, maa_state: &Arc<MaaState>) -> CommandAction {
    let lang = Lang::from_config(config);
    let (name, arg) = split_command(content);
    match parse_name(&name) {
        Command::Menu => CommandAction::Reply {
            text: menu_text(config, maa_state, lang),
            keyboard: true,
        },
        Command::Status => CommandAction::Reply {
            text: status_text(config, maa_state, lang),
            keyboard: true,
        },
        Command::Start => {
            if !super::channel::control_enabled(config) {
                return CommandAction::Reply {
                    text: lang.control_disabled().to_string(),
                    keyboard: false,
                };
            }
            match pick_instance(config, &arg, lang) {
                Err(error) => CommandAction::Reply {
                    text: format!("❌ {error}"),
                    keyboard: false,
                },
                Ok((id, name)) => {
                    if is_running(maa_state, &id) {
                        CommandAction::Reply {
                            text: lang.already_running(&name),
                            keyboard: false,
                        }
                    } else if needs_admin(config, &id) && !maapetit_core::is_elevated() {
                        CommandAction::Reply {
                            text: lang.start_permission(&name),
                            keyboard: false,
                        }
                    } else {
                        CommandAction::Start { id, name }
                    }
                }
            }
        }
        Command::Stop => {
            if !super::channel::control_enabled(config) {
                return CommandAction::Reply {
                    text: lang.control_disabled().to_string(),
                    keyboard: false,
                };
            }
            CommandAction::Reply {
                text: stop_instance(&arg, config, maa_state, lang),
                keyboard: false,
            }
        }
        Command::StatsProgress => CommandAction::Stats(StatsKind::Progress),
        Command::StatsSummary => CommandAction::Stats(StatsKind::Summary),
        Command::Unknown => CommandAction::Reply {
            text: lang.unknown_command().into(),
            keyboard: false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_messages_require_slash_prefix() {
        for text in ["/菜单", "／菜单", "  /start", "／钓鱼小结"] {
            assert!(is_command_message(text), "{text}");
        }
        for text in ["菜单", "开始", "停止", "start", "stop", "", "   ", "你好/菜单"] {
            assert!(!is_command_message(text), "{text}");
        }
    }

    #[test]
    fn command_kind_does_not_need_arguments() {
        assert_eq!(command_kind("/菜单"), "menu");
        assert_eq!(command_kind("／开始自动流 2"), "start");
        assert_eq!(command_kind("/sart"), "start");
        assert_eq!(command_kind("/stop"), "stop");
        assert_eq!(command_kind("/状态"), "status");
        assert_eq!(command_kind("/钓鱼进度"), "stats-progress");
        assert_eq!(command_kind("/낚시"), "stats-progress");
        assert_eq!(command_kind("/钓鱼统计"), "stats-summary");
        assert_eq!(command_kind("/unknown-argument-secret"), "unknown");
    }

    #[test]
    fn localized_hint_commands_are_recognized() {
        for text in [
            "/選單", "/開始自動流", "/釣魚小結", "/メニュー", "/메뉴", "/menu",
        ] {
            assert_ne!(command_kind(text), "unknown", "{text}");
        }
    }

    #[test]
    fn split_command_keeps_spaces_in_instance_names() {
        assert_eq!(split_command("/开始自动流 钓鱼 一号"), ("开始自动流".into(), "钓鱼 一号".into()));
        assert_eq!(split_command("／start   2"), ("start".into(), "2".into()));
    }

    #[test]
    fn instance_index_is_one_based() {
        assert_eq!(resolve_instance_index("1", 3, Lang::ZhCn), Some(Ok(0)));
        assert_eq!(resolve_instance_index("3", 3, Lang::ZhCn), Some(Ok(2)));
        assert!(resolve_instance_index("0", 3, Lang::ZhCn).unwrap().is_err());
        assert!(resolve_instance_index("4", 3, Lang::ZhCn).unwrap().is_err());
        assert!(resolve_instance_index("name", 3, Lang::ZhCn).is_none());
        assert!(resolve_instance_index("", 3, Lang::ZhCn).is_none());
        assert!(resolve_instance_index("0", 3, Lang::En)
            .unwrap()
            .unwrap_err()
            .contains("start at 1"));
    }

    #[test]
    fn old_and_new_command_switch_agree() {
        // Missing switch defaults to disabled (opt-in).
        assert!(!crate::bot::channel::commands_enabled_value(&json!({})));
        assert!(crate::bot::channel::commands_enabled_value(&json!({"qqCommands": true})));
        assert!(!crate::bot::channel::commands_enabled_value(&json!({"qqCommands": false})));
        assert!(crate::bot::channel::commands_enabled_value(
            &json!({"botCommands": true, "qqCommands": false})
        ));
        assert!(!crate::bot::channel::commands_enabled_value(
            &json!({"botCommands": false, "qqCommands": true})
        ));
        // Separate remote start/stop switch defaults off and requires query switch too.
        assert!(!crate::bot::channel::control_enabled_value(&json!({})));
        assert!(!crate::bot::channel::control_enabled_value(&json!({"botCommands": true})));
        assert!(!crate::bot::channel::control_enabled_value(&json!({"botControl": true})));
        assert!(!crate::bot::channel::control_enabled_value(
            &json!({"botCommands": false, "botControl": true})
        ));
        assert!(crate::bot::channel::control_enabled_value(
            &json!({"botCommands": true, "botControl": true})
        ));
    }

    #[test]
    fn query_only_mode_blocks_start_and_stop_and_hides_control_buttons() {
        let dir = std::env::temp_dir().join(format!("maapetit-bot-query-only-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(AppConfigState::open(&dir, &dir));
        store
            .save_config(
                0,
                json!({
                    "version": "1.0",
                    "instances": [{"id": "inst-1", "name": "Flow 1"}],
                    "settings": {
                        "language": "zh-CN",
                        "externalNotification": {
                            "delivery": {"enable": true, "botCommands": true, "botControl": false},
                            "configs": []
                        }
                    }
                }),
            )
            .unwrap();
        let maa_state = Arc::new(MaaState::default());
        match plan("/start 1", &store, &maa_state) {
            CommandAction::Reply { text, keyboard } => {
                assert!(text.contains("远程启停控制未开启"), "{text}");
                assert!(!keyboard);
            }
            _ => panic!("expected start to be blocked when botControl is false"),
        }
        match plan("/stop", &store, &maa_state) {
            CommandAction::Reply { text, keyboard } => {
                assert!(text.contains("远程启停控制未开启"), "{text}");
                assert!(!keyboard);
            }
            _ => panic!("expected stop to be blocked when botControl is false"),
        }
        assert!(matches!(plan("/钓鱼小结", &store, &maa_state), CommandAction::Stats(StatsKind::Summary)));
        let kb = keyboard(&store).to_string();
        assert!(!kb.contains("/开始自动流"), "{kb}");
        assert!(!kb.contains("/停止自动流"), "{kb}");
        assert!(kb.contains("/钓鱼小结"), "{kb}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
