//! Requests for local chat models. Keep the schema out of the text context and
//! constrain references at generation time. All proposals still go through QA.
use super::{Config, PROMPT};
use serde::Serialize;
use serde_json::{json, Value};

// The server builds a grammar in object order. Emit each operation's
// discriminator before the arguments shared by several different operations.
pub(super) struct TypeFirst<'a>(pub(super) &'a Value);

impl Serialize for TypeFirst<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            Value::Object(obj) => serializer.collect_map(
                obj.iter()
                    .filter(|(k, _)| *k == "type")
                    .chain(obj.iter().filter(|(k, _)| *k != "type"))
                    .map(|(k, v)| (k, TypeFirst(v))),
            ),
            Value::Array(items) => serializer.collect_seq(items.iter().map(TypeFirst)),
            v => v.serialize(serializer),
        }
    }
}

pub(super) fn body(config: &Config, prompt: &str, system: &str) -> Value {
    // A byte per token is deliberately conservative for common local tokenizers.
    // Keep room for the template and output. Ask the daemon to reject overflow.
    let requested = system
        .len()
        .saturating_add(prompt.len())
        .saturating_add(config.max_tokens as usize + 512);
    let context = requested.clamp(4096, 32768).next_multiple_of(1024);
    let mut body = json!({"model":config.model,"stream":false,"keep_alive":0,"truncate":false,
        "messages":[{"role":"system","content":system},{"role":"user","content":prompt}],
        "options":{"temperature":0,"num_predict":config.max_tokens,"num_ctx":context}});
    if config.model.split(':').next() == Some("qwen3") {
        body["think"] = json!(false);
    }
    body
}

fn edit_schema(mut schema: Value, prompt: &str) -> Value {
    let Ok(input) = serde_json::from_str::<Value>(prompt) else {
        return schema;
    };
    let context = &input["untrustedProjectContext"];
    let defs = &mut schema["definitions"];
    if let (Some(id), Some(rev)) = (
        context["projectId"]
            .as_str()
            .and_then(|s| uuid::Uuid::parse_str(s).ok()),
        context["revision"].as_u64(),
    ) {
        let props = &mut defs["Edl"]["properties"];
        props["projectId"] = json!({"type":"string","enum":[id]});
        props["baseRevision"] = json!({"type":"integer","enum":[rev]});
        props["version"] = json!({"type":"integer","enum":[1]});
    }
    // Revisions can refer to new clips introduced by the prior proposal.
    if input.get("previousProposal").is_some() {
        return schema;
    }
    let ids: Vec<_> = context["tracks"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|track| track["clips"].as_array().into_iter().flatten())
        .filter_map(|clip| clip["id"].as_str()?.parse::<uuid::Uuid>().ok())
        .take(200)
        .collect();
    if !ids.is_empty() {
        defs["ExistingClip"] = json!({"type":"string","enum":ids});
        for op in defs["Operation"]["oneOf"]
            .as_array_mut()
            .into_iter()
            .flatten()
        {
            if let Some(target) = op["properties"].get_mut("clip_id") {
                *target = json!({"$ref":"#/definitions/ExistingClip"});
            }
        }
    }
    schema
}

fn edit_system(schema: &Value) -> String {
    // Show the model operation signatures without repeating the full grammar and UUID lists.
    let mut system = format!("{PROMPT}\nThe edl fields are version (1), projectId, baseRevision (the context revision), summary and operations. \
        Use exactly the operations needed. Pick the type first, then copy the target clip_id from the supplied clips. \
        Changing one linked clip automatically moves, trims, splits or deletes both halves. Stop after the requested changes. \
        Never add another operation to keep a link. \
        jCut and lCut BREAK links, use them only for an explicit request to unlink sound. \
        Keep summary under 20 words. Available operation types and arguments:");
    for op in schema["definitions"]["Operation"]["oneOf"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let Some(name) = op["properties"]["type"]["enum"][0].as_str() else {
            continue;
        };
        let params = op["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|&key| key != "type")
            .collect::<Vec<_>>();
        system.push_str(&format!("\n{name}({})", params.join(", ")));
    }
    system
}

pub(super) fn edit(config: &Config, prompt: &str, schema: Value) -> Value {
    let format = edit_schema(schema, prompt);
    let mut request = body(config, prompt, &edit_system(&format));
    request["format"] = format;
    request
}
