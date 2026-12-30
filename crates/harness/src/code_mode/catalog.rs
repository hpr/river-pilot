use std::path::Path;

use serde_json::{Map, Value};

use super::protocol::{SkillCatalogEntry, ToolCatalogEntry};
use crate::{context::is_repo_local_path, skills::Skill, tools::Spec};

const GROUP_ORDER: &[&str] = &[
    "workspace",
    "prs",
    "threads & warps",
    "human & records",
    "skills & sharing",
    "other",
];

pub fn group_of(name: &str) -> &'static str {
    match name {
        "bash" | "read_file" | "edit_file" | "write_file" | "search" | "view_image"
        | "create_worktree" | "switch_workspace" | "worktrees" | "commit" => "workspace",
        "pr_status" | "watch_pr" | "pr_check_log" | "merge_pr" | "attach_pr" | "detach_pr" => "prs",
        "read_thread"
        | "read_activity"
        | "warp"
        | "watch"
        | "state"
        | "delegate"
        | "set_thread_instructions"
        | "scratchpad"
        | "persist"
        | "sleep_thread"
        | "wake_thread"
        | "ui" => "threads & warps",
        "ask_question" | "answer_question" | "notify_user" | "board" | "resolve_need"
        | "create_plan" | "update_plan" | "create_brief" | "update_brief" | "read_brief"
        | "record_milestone" => "human & records",
        "skill_use" | "share_artifact" | "team" | "team_share" | "private_thread" => {
            "skills & sharing"
        }
        _ => "other",
    }
}

pub fn build_tool_catalog(specs: &[Spec]) -> Vec<ToolCatalogEntry> {
    let mut entries: Vec<ToolCatalogEntry> = specs
        .iter()
        .filter(|spec| !matches!(spec.name.as_str(), "exec" | "cancel_tool" | "compact"))
        .map(|spec| {
            let group = group_of(&spec.name).to_owned();
            let signature = one_line_signature(spec);
            let summary = first_sentence(&spec.description);
            let description = expanded_declaration(spec);
            ToolCatalogEntry {
                name: spec.name.clone(),
                group,
                signature,
                summary,
                description,
            }
        })
        .collect();
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    entries
}

pub fn build_skill_catalog(cwd: &Path, skills: &[Skill]) -> Vec<SkillCatalogEntry> {
    skills
        .iter()
        .map(|skill| {
            let scope = if skill.path.starts_with("river-pilot://") {
                "builtin"
            } else if is_repo_local_path(cwd, Path::new(&skill.path)) {
                "repo"
            } else {
                "user"
            };
            SkillCatalogEntry {
                name: skill.name.clone(),
                scope: scope.to_owned(),
                description: skill.description.clone(),
                path: skill.path.clone(),
            }
        })
        .collect()
}

pub fn exec_description(top_level_names: &[&str], catalog: &[ToolCatalogEntry]) -> String {
    let mut text = String::from(
        "Execute a JavaScript ES module in an isolated QuickJS subprocess to compose and filter tool calls.\n\
         \n\
         - Top-level `await`, standard JS built-ins, `setTimeout`, and `clearTimeout` are supported. No imports, `require`, or Node APIs.\n\
         - Variables do not persist between `exec` calls. Every registered tool is callable as `await tools.<name>(args)`.\n\
         - Output is explicit: the final expression is ignored. Emit text with `text(value)` or `console.log(...)`, and images with `image(dataUrl)`.\n\
         - Inside `exec`, `tools.read_file`, `tools.bash`, and host tools return full untruncated payloads (up to 20 MiB); filter in JS and emit only what you need.\n\
         - `tools.bash(args)` resolves to `{ output: string, exit_code: number | null }` and does NOT throw on nonzero exit (e.g. `rg` exit 1).\n\
         - `tools.view_image(args)` resolves to `{ media_type, image_url }`; pass `image_url` to `image()` rather than `text()`.\n\
         - JSON-returning tools (`search`, `read_thread`, `pr_status`, `warp`, etc.) resolve directly to parsed JS objects/arrays.\n\
         - Ordinary tool errors reject with `ToolError`. Stop, user cancellation, and denied approvals halt the cell uncatchably.\n\
         - `ALL_TOOLS` holds full descriptions and multi-line TypeScript declarations (`ALL_TOOLS.find(t => t.name === \"warp\")`).\n\
         - `ALL_SKILLS` holds `{ name, scope, description, path }` for every discovered skill; load any skill with `await tools.skill_use({ name })`.\n",
    );

    let mut deferred_sections = Vec::new();
    for &group in GROUP_ORDER {
        let sigs: Vec<&str> = catalog
            .iter()
            .filter(|entry| entry.group == group && !top_level_names.contains(&entry.name.as_str()))
            .map(|entry| entry.signature.as_str())
            .collect();
        if !sigs.is_empty() {
            deferred_sections.push(format!("// {group}\n{}", sigs.join("\n")));
        }
    }
    if !deferred_sections.is_empty() {
        text.push_str("\nDeferred tools callable inside `exec` (top-level tools are also callable via `tools.*`):\n```ts\n");
        text.push_str(&deferred_sections.join("\n"));
        text.push_str("\n```");
    }
    text
}

fn return_type_for(name: &str) -> &'static str {
    match name {
        "bash" => "{ output: string; exit_code: number | null }",
        "read_file" | "skill_use" => "string",
        "view_image" => "{ media_type: string; image_url: string }",
        _ => "unknown",
    }
}

pub fn one_line_signature(spec: &Spec) -> String {
    let args_ts = compact_schema(&spec.parameters, 0);
    let optional = schema_allows_empty(&spec.parameters);
    let ret = return_type_for(&spec.name);
    if args_ts == "{}" {
        format!("tools.{}(): Promise<{ret}>;", spec.name)
    } else if optional {
        format!("tools.{}(args?: {args_ts}): Promise<{ret}>;", spec.name)
    } else {
        format!("tools.{}(args: {args_ts}): Promise<{ret}>;", spec.name)
    }
}

fn expanded_declaration(spec: &Spec) -> String {
    let args_ts = multiline_schema(&spec.parameters, 1);
    let ret = return_type_for(&spec.name);
    let decl = format!(
        "declare const tools: {{\n  {}(args: {args_ts}): Promise<{ret}>;\n}};",
        spec.name
    );
    format!(
        "### `{}`\n{}\n```ts\n{decl}\n```",
        spec.name,
        spec.description.trim()
    )
}

fn first_sentence(text: &str) -> String {
    let trimmed = text.trim();
    if let Some(pos) = trimmed.find(". ") {
        return trimmed[..=pos].to_owned();
    }
    trimmed.lines().next().unwrap_or("").trim().to_owned()
}

fn schema_allows_empty(schema: &Value) -> bool {
    let Some(obj) = schema.as_object() else {
        return true;
    };
    obj.get("required")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty)
}

fn compact_schema(schema: &Value, depth: usize) -> String {
    if depth > 3 {
        return "unknown".into();
    }
    let Value::Object(obj) = schema else {
        return if *schema == Value::Bool(false) {
            "never"
        } else {
            "unknown"
        }
        .into();
    };
    if let Some(value) = obj.get("const") {
        return value.to_string();
    }
    if let Some(Value::Array(values)) = obj.get("enum")
        && !values.is_empty()
    {
        return values
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join(" | ");
    }
    if let Some(variants) = ["anyOf", "oneOf"]
        .into_iter()
        .filter_map(|k| obj.get(k)?.as_array())
        .find(|v| !v.is_empty())
    {
        return variants
            .iter()
            .map(|v| compact_schema(v, depth + 1))
            .collect::<Vec<_>>()
            .join(" | ");
    }
    match obj.get("type") {
        Some(Value::Array(types)) => types
            .iter()
            .map(|t| compact_type(obj, t, depth))
            .collect::<Vec<_>>()
            .join(" | "),
        Some(t @ Value::String(_)) => compact_type(obj, t, depth),
        _ if obj.contains_key("properties") => compact_object(obj, depth),
        _ => "unknown".into(),
    }
}

fn compact_type(obj: &Map<String, Value>, kind: &Value, depth: usize) -> String {
    match kind.as_str() {
        Some("string") => "string".into(),
        Some("number" | "integer") => "number".into(),
        Some("boolean") => "boolean".into(),
        Some("null") => "null".into(),
        Some("array") => {
            let item = compact_schema(obj.get("items").unwrap_or(&Value::Null), depth + 1);
            if item.contains(' ') {
                format!("Array<{item}>")
            } else {
                format!("{item}[]")
            }
        }
        Some("object") => compact_object(obj, depth),
        _ => "unknown".into(),
    }
}

fn compact_object(obj: &Map<String, Value>, depth: usize) -> String {
    let Some(Value::Object(props)) = obj.get("properties") else {
        if let Some(add) = obj.get("additionalProperties")
            && add.is_object()
        {
            return format!("Record<string, {}>", compact_schema(add, depth + 1));
        }
        return "Record<string, unknown>".into();
    };
    if props.is_empty() {
        return "{}".into();
    }
    let required = obj.get("required").and_then(Value::as_array);
    let fields: Vec<String> = props
        .iter()
        .map(|(name, prop)| {
            let opt = if required.is_some_and(|req| req.iter().any(|r| r == name)) {
                ""
            } else {
                "?"
            };
            let key = ts_key(name);
            format!("{key}{opt}: {}", compact_schema(prop, depth + 1))
        })
        .collect();
    format!("{{ {} }}", fields.join("; "))
}

fn multiline_schema(schema: &Value, indent: usize) -> String {
    let Value::Object(obj) = schema else {
        return if *schema == Value::Bool(false) {
            "never"
        } else {
            "unknown"
        }
        .into();
    };
    if let Some(value) = obj.get("const") {
        return value.to_string();
    }
    if let Some(Value::Array(values)) = obj.get("enum")
        && !values.is_empty()
    {
        return values
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join(" | ");
    }
    if let Some(variants) = ["anyOf", "oneOf"]
        .into_iter()
        .filter_map(|k| obj.get(k)?.as_array())
        .find(|v| !v.is_empty())
    {
        return variants
            .iter()
            .map(|v| multiline_schema(v, indent))
            .collect::<Vec<_>>()
            .join(" | ");
    }
    match obj.get("type") {
        Some(Value::Array(types)) => types
            .iter()
            .map(|t| multiline_type(obj, t, indent))
            .collect::<Vec<_>>()
            .join(" | "),
        Some(t @ Value::String(_)) => multiline_type(obj, t, indent),
        _ if obj.contains_key("properties") => multiline_object(obj, indent),
        _ => "unknown".into(),
    }
}

fn multiline_type(obj: &Map<String, Value>, kind: &Value, indent: usize) -> String {
    match kind.as_str() {
        Some("string") => "string".into(),
        Some("number" | "integer") => "number".into(),
        Some("boolean") => "boolean".into(),
        Some("null") => "null".into(),
        Some("array") => format!(
            "Array<{}>",
            multiline_schema(obj.get("items").unwrap_or(&Value::Null), indent)
        ),
        Some("object") => multiline_object(obj, indent),
        _ => "unknown".into(),
    }
}

fn multiline_object(obj: &Map<String, Value>, indent: usize) -> String {
    let Some(Value::Object(props)) = obj.get("properties") else {
        if let Some(add) = obj.get("additionalProperties")
            && add.is_object()
        {
            return format!("Record<string, {}>", multiline_schema(add, indent));
        }
        return "Record<string, unknown>".into();
    };
    if props.is_empty() {
        return "{}".into();
    }
    let required = obj.get("required").and_then(Value::as_array);
    let prefix = "  ".repeat(indent + 1);
    let fields: Vec<String> = props
        .iter()
        .map(|(name, prop)| {
            let mut lines: Vec<String> = prop
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .lines()
                .map(|line| format!("{prefix}// {line}"))
                .collect();
            let opt = if required.is_some_and(|req| req.iter().any(|r| r == name)) {
                ""
            } else {
                "?"
            };
            lines.push(format!(
                "{prefix}{}{opt}: {};",
                ts_key(name),
                multiline_schema(prop, indent + 1)
            ));
            lines.join("\n")
        })
        .collect();
    format!("{{\n{}\n{}}}", fields.join("\n"), "  ".repeat(indent))
}

fn ts_key(name: &str) -> String {
    let valid = name
        .chars()
        .next()
        .is_some_and(|first| !first.is_ascii_digit())
        && name
            .chars()
            .all(|c| matches!(c, '_' | '$') || c.is_ascii_alphanumeric());
    if valid {
        name.to_owned()
    } else {
        Value::from(name).to_string()
    }
}
