//! Resolve saved MaaPetit options in project, resource, controller and task order.
use maapetit_maa::TaskConfig;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

/// A task can narrow its controller and resource scope.
fn compatible(item: &Value, controller: &Value, resource: &Value) -> bool {
    [("controller", controller), ("resource", resource)]
        .into_iter()
        .all(|(key, definition)| {
            let allowed = items(&item[key]);
            allowed.is_empty() || allowed.contains(&definition["name"])
        })
}

/// Merge nested custom action parameters before Maa's shallow node replacement.
fn merge(current: &mut Value, new: &Value) {
    if let (Some(object), Some(fields)) = (current.as_object_mut(), new.as_object()) {
        for (key, value) in fields {
            merge(object.entry(key).or_insert(Value::Null), value);
        }
    } else {
        current.clone_from(new);
    }
}

fn substitute(value: &mut Value, inputs: &HashMap<String, Value>) {
    match value {
        Value::String(text) => {
            if let Some(replacement) = inputs.get(text) {
                value.clone_from(replacement);
                return;
            }
            let mut rest = text.as_str();
            let mut out = String::new();
            while let Some((before, after)) = rest.split_once('{') {
                out.push_str(before);
                let Some((name, tail)) = after.split_once('}') else {
                    out.push('{');
                    rest = after;
                    break;
                };
                let token = format!("{{{name}}}");
                match inputs.get(&token) {
                    Some(Value::String(s)) => out.push_str(s),
                    Some(v) => out.push_str(&v.to_string()),
                    None => out.push_str(&token),
                }
                rest = tail;
            }
            out.push_str(rest);
            *text = out;
        }
        Value::Object(map) => {
            for node in map.values_mut() {
                substitute(node, inputs);
            }
        }
        Value::Array(list) => {
            for node in list {
                substitute(node, inputs);
            }
        }
        _ => {}
    }
}

/// Preparation and native submission use the same resolved options.
pub(super) struct Queue {
    pub tasks: Vec<TaskConfig>,
    pub launch: Option<u16>,
}

/// Borrow immutable declarations while compiling a single instance.
pub(super) struct Options<'a> {
    pub project: maapetit_config::Project<'a>,
    pub controller: &'a Value,
    pub resource: &'a Value,
    pub global: &'a Value,
}
impl Options<'_> {
    fn collect(
        &self,
        keys: &Value,
        values: &Value,
        out: &mut Vec<Value>,
        depth: u8,
    ) -> Result<(), String> {
        if depth > 32 {
            return Err("嵌套选项过深".into());
        }
        for key in items(keys) {
            let key = key.as_str().ok_or("无效选项名称")?;
            let option = &self.project.options[key];
            if !compatible(option, self.controller, self.resource) {
                continue;
            }
            let saved = &values[key];
            let default = &option["default_case"];
            match option["type"].as_str().unwrap_or("select") {
                "input" => {
                    let mut parameters = HashMap::new();
                    let required = option["min_filled"].as_u64();
                    let mut filled = 0;
                    for input in items(&option["inputs"]) {
                        let name = input["name"].as_str().ok_or("输入项缺少名称")?;
                        let secret = saved["encryptedValues"][name]
                            .as_str()
                            .map(|encoded| {
                                maapetit_config::input_secret(self.project.name, key, name, encoded)
                                    .map_err(|_| format!("无法读取 {key}.{name}"))
                            })
                            .transpose()?;
                        let text = secret
                            .as_deref()
                            .or_else(|| saved["values"][name].as_str())
                            .or_else(|| input["default"].as_str())
                            .unwrap_or_default();
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            filled += 1;
                        }
                        let value = match input["pipeline_type"].as_str() {
                            // A partially filled group uses zero for each unused limit.
                            Some("int") if trimmed.is_empty() && required.is_some() => json!(0),
                            Some("int") => {
                                let number = if trimmed.is_empty() {
                                    input["default"].as_str().unwrap_or_default().trim()
                                } else {
                                    trimmed
                                };
                                json!(number
                                    .parse::<i64>()
                                    .map_err(|_| format!("无效整数 {key}.{name}"))?)
                            }
                            Some("bool") => json!(matches!(
                                text.to_ascii_lowercase().as_str(),
                                "1" | "true" | "yes" | "y"
                            )),
                            _ => json!(text),
                        };
                        parameters.insert(format!("{{{name}}}"), value);
                    }
                    if required.is_some_and(|min| filled < min) {
                        return Err(format!("选项 {key} 填写项不足"));
                    }
                    if let Some(template) = option.get("pipeline_override") {
                        let mut node = template.clone();
                        substitute(&mut node, &parameters);
                        out.push(node);
                    }
                }
                "checkbox" => {
                    let selected = saved.get("caseNames").unwrap_or(default);
                    for case in items(&option["cases"]) {
                        if items(selected).contains(&case["name"]) {
                            out.extend(case.get("pipeline_override").cloned());
                        }
                    }
                }
                "switch" | "select" => {
                    let cases = items(&option["cases"]);
                    let choice = if let Some(on) = saved["value"].as_bool() {
                        Some(if on { "Yes" } else { "No" })
                    } else {
                        saved["caseName"]
                            .as_str()
                            .or_else(|| default.as_str())
                            .or_else(|| cases.first()?.get("name")?.as_str())
                    };
                    let case = cases
                        .iter()
                        .find(|c| c["name"].as_str() == choice)
                        .ok_or_else(|| format!("无效选项 {key}"))?;
                    out.extend(case.get("pipeline_override").cloned());
                    self.collect(&case["option"], values, out, depth + 1)?;
                }
                other => return Err(format!("不支持的选项类型 {other}")),
            }
        }
        Ok(())
    }

    /// Resolve only project-declared tasks. Unknown actions require local attention.
    pub fn compile(&self, instance: &Value, selected: Option<&[String]>) -> Result<Queue, String> {
        let mut launch = None;
        let mut tasks = Vec::new();
        let background = self.global["FocusLostBehavior"]["caseName"]
            .as_str()
            .or_else(|| self.project.options["FocusLostBehavior"]["default_case"].as_str())
            == Some("Background");
        let mut remaining = selected.map(|ids| {
            ids.iter()
                .map(String::as_str)
                .collect::<std::collections::HashSet<_>>()
        });
        if selected.map(<[String]>::len) != remaining.as_ref().map(|ids| ids.len()) {
            return Err("重复选择任务".into());
        }
        for saved in items(&instance["tasks"]) {
            let name = saved["taskName"].as_str().ok_or("缺少任务名")?;
            let enabled = self.controller["name"]
                .as_str()
                .and_then(|key| saved["enabledByController"][key].as_bool())
                .unwrap_or(saved["enabled"] == true);
            // A single task or the first task of a manual suffix may be unchecked.
            if let Some(ids) = &mut remaining {
                if !saved["id"].as_str().is_some_and(|id| ids.remove(id)) {
                    continue;
                }
            } else if !enabled {
                continue;
            }
            if background
                && !name.starts_with("__MXU_")
                && !matches!(
                    name,
                    "claim_mail"
                        | "claim_events"
                        | "claim_footprints"
                        | "claim_encyclopedia"
                        | "redeem_codes"
                        | "close_game"
                )
            {
                continue;
            }
            let pre_task = name.strip_prefix("__MXU_PRETASK__");
            let entry = pre_task.unwrap_or(name);
            let definitions = if pre_task.is_some() {
                self.project.pre_tasks
            } else {
                self.project.tasks
            };
            let def = definitions
                .iter()
                .find(|v| v["name"] == entry)
                .ok_or_else(|| format!("需要桌面端处理的任务 {name}"))?;
            if pre_task.is_some() && entry != "start_game" {
                return Err(format!("未知预任务 {name}"));
            }
            if !compatible(def, self.controller, self.resource) {
                continue;
            }
            let mut overrides = Vec::new();
            overrides.extend(def.get("pipeline_override").cloned());
            self.collect(self.project.global, self.global, &mut overrides, 0)?;
            for scope in [self.resource, self.controller, def] {
                self.collect(&scope["option"], &saved["optionValues"], &mut overrides, 0)?;
            }
            let mut parameters = HashMap::<String, Value>::new();
            for item in &mut overrides {
                let nodes = item.as_object_mut().ok_or("无效的任务覆盖项")?;
                for (name, node) in nodes {
                    if let Some(params) = node.get_mut("custom_action_param") {
                        let merged = parameters.entry(name.clone()).or_default();
                        merge(merged, params);
                        params.clone_from(merged);
                    }
                }
            }
            let entry = def["entry"].as_str().ok_or("缺少入口")?;
            if pre_task.is_some() && launch.is_none() {
                let seconds = parameters
                    .get(entry)
                    .and_then(|params| params.get("timeout"));
                launch = Some(match seconds {
                    None => 900,
                    Some(value) => value
                        .as_u64()
                        .and_then(|n| u16::try_from(n).ok())
                        .ok_or("无效启动等待时间")?,
                });
            }
            tasks.push(TaskConfig {
                entry: entry.to_owned(),
                task_name: Some(name.to_owned()),
                selected_task_id: saved["id"].as_str().map(str::to_owned),
                pipeline_override: serde_json::to_string(&overrides).map_err(|e| e.to_string())?,
                options: None,
            });
        }
        if selected.is_some_and(|ids| ids.len() != tasks.len()) {
            return Err("所选任务已变化或不兼容".into());
        }
        // Launch entries must precede ordinary pipeline tasks, regardless of list order.
        tasks.sort_by_key(|t| {
            !t.task_name
                .as_deref()
                .is_some_and(|name| name.starts_with("__MXU_PRETASK__"))
        });
        Ok(Queue { tasks, launch })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fishing_limits_allow_either_input_but_require_one() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let store = maapetit_config::AppConfigState::open(
            &root,
            &std::env::temp_dir().join("maapetit-empty-fixture"),
        );
        let pi = store.project().unwrap();
        let options = Options {
            project: pi,
            controller: &pi.controllers[0],
            resource: &pi.resources[0],
            global: &Value::Null,
        };
        for prefix in ["CoastalFishing", "InlandLakeFishing"] {
            let key = format!("{prefix}_CustomStopLimits");
            for (count, minutes) in [("7", ""), ("", "9"), ("", ""), ("bad", "1")] {
                let mut nodes = Vec::new();
                let saved = json!({&key:{"values":{"target_catches":count,"max_duration_minutes":minutes}}});
                let result = options.collect(&json!([key]), &saved, &mut nodes, 0);
                if count == "bad" || (count.is_empty() && minutes.is_empty()) {
                    assert!(result.is_err());
                    continue;
                }
                result.unwrap();
                let params = &nodes[0][format!("MaaPetit_{prefix}")]["custom_action_param"];
                assert_eq!(
                    params["custom_target_catches"],
                    count.parse::<u64>().unwrap_or(0)
                );
                assert_eq!(
                    params["custom_max_duration_minutes"],
                    minutes.parse::<u64>().unwrap_or(0)
                );
            }
        }
    }

    #[test]
    fn real_project_defaults_compile_with_imported_global_options() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let store = maapetit_config::AppConfigState::open(
            &root,
            &std::env::temp_dir().join("maapetit-empty-fixture"),
        );
        let pi = store.project().unwrap();
        assert!(!items(pi.global).is_empty());
        let options = Options {
            project: pi,
            controller: &pi.controllers[0],
            resource: &pi.resources[0],
            global: &Value::Null,
        };
        let instance = json!({"tasks":[
            {"id":"launch", "enabled":true, "taskName":"__MXU_PRETASK__start_game"},
            {"id":"manual", "enabled":false, "taskName":"fishing_coastal"}
        ]});
        let manual = options
            .compile(&instance, Some(&["manual".into()]))
            .unwrap();
        assert_eq!(manual.launch, None);
        assert_eq!(manual.tasks.len(), 1);
        assert!(options.compile(&instance, Some(&["gone".into()])).is_err());
        assert!(options
            .compile(&instance, Some(&["manual".into(), "manual".into()]))
            .is_err());
        assert_eq!(options.compile(&instance, None).unwrap().tasks.len(), 1);
        let tasks = pi
            .tasks
            .iter()
            .map(|def| json!({"taskName":def["name"],"enabled":true}))
            .collect::<Vec<_>>();
        let pretask = options
            .compile(
                &json!({"tasks":[{"taskName":"__MXU_PRETASK__start_game","enabled":true,
                "optionValues":{"StartGameTimeout":{"values":{"seconds":""}}}}]}),
                None,
            )
            .unwrap();
        assert_eq!(pretask.tasks[0].entry, "MaaPetit_StartGame");
        assert_eq!(pretask.launch, Some(900));
        let custom = options
            .compile(
                &json!({"tasks":[{"taskName":"__MXU_PRETASK__start_game",
            "enabled":true,"optionValues":{"StartGameTimeout":{"values":{"seconds":"120"}}}}]}),
                None,
            )
            .unwrap();
        assert_eq!(custom.launch, Some(120));
        let planned = options.compile(&json!({"tasks":tasks}), None).unwrap();
        assert!(planned
            .tasks
            .iter()
            .any(|t| t.pipeline_override.contains("max_quality")));
    }
}
