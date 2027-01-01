//! What an agent can do with the IDE besides files and commands: the connections to databases,
//! Kubernetes, Docker and clouds, the terminals, the browser and the window. Here is what there
//! is, and how much care each thing needs; the server does it.

use super::api::Ability;
use serde_json::{json, Value};

pub fn abilities() -> Vec<Ability> {
    let object = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
    let text = |d: &str| json!({ "type": "string", "description": d });
    let words = |d: &str| json!({ "type": "array", "items": { "type": "string" }, "description": d });
    let one = |of: &[&str], d: &str| json!({ "type": "string", "enum": of, "description": d });
    vec![
        Ability { name: "ide_overview", about: "What the user has set up in the IDE: databases and other connections (SQL, Kafka, MongoDB, Redis, Elasticsearch, JMS) with the operations each one takes, Kubernetes clusters, Docker contexts, cloud programs and terminals. Look here first to know the names.", input: object(json!({}), &[]) },
        Ability { name: "ide_database", about: "Uses one of the connections of the user, already signed in. `op` and `args` are those that ide_overview gives for its kind, such as op `query` with args {\"sql\": \"select …\"}. One statement at a time.", input: object(json!({ "connection": text("Its name or its id"), "op": text("The operation"), "args": { "type": "object", "description": "What the operation takes" } }), &["connection", "op"]) },
        Ability { name: "ide_kubernetes", about: "Runs kubectl on a cluster of the user, with their access. Do not give flags for the cluster or the file: `context` says it. It cannot be interactive; end `logs` and `get` without following.", input: object(json!({ "context": text("The context, as ide_overview gives it"), "args": words("The arguments of kubectl, one in each element, such as [\"get\", \"pods\", \"-n\", \"web\"]"), "input": text("What it reads, for `apply -f -`") }), &["context", "args"]) },
        Ability { name: "ide_docker", about: "Runs docker, also compose, in the project root. It cannot be interactive nor follow.", input: object(json!({ "context": text("The Docker context; the usual one if missing"), "args": words("The arguments of docker, one in each element, such as [\"ps\", \"-a\"]") }), &["args"]) },
        Ability { name: "ide_cloud", about: "Runs the program of a cloud (az, aws or gcloud) with the session of the user, and gives JSON.", input: object(json!({ "cloud": one(&["azure", "aws", "google"], "Which one"), "account": text("Subscription, profile or project; the usual one if missing"), "region": text("Region, where it applies"), "command": text("What goes after the name of the program, such as `group list`") }), &["cloud", "command"]) },
        Ability { name: "ide_terminal", about: "The terminals of the IDE, that the user also sees. For programs that go on, such as servers: `open` one with a command, and `read` what it writes. `write` types into it: end with \\n to press Enter.", input: object(json!({ "do": one(&["list", "open", "read", "write", "stop", "close"], "What to do"), "id": { "type": "integer", "description": "Which terminal; not for `list` nor `open`" }, "command": text("For `open`: what to run; a shell if missing"), "title": text("For `open`: its name"), "text": text("For `write`") }), &["do"]) },
        Ability { name: "ide_browser", about: "The browser inside the IDE, to see and try web pages, such as that of the project. `open` goes to an address; `read` gives the text and the elements, each with a number that `click` and `type` take as `element`; `evaluate` runs JavaScript and gives its value; `console` gives the messages and errors of the page.", input: object(json!({ "do": one(&["open", "read", "click", "type", "press", "evaluate", "screenshot", "console"], "What to do"), "url": text("For `open`"), "element": { "type": "integer", "description": "For `click` and `type`: its number in the last `read`" }, "selector": text("For `click` and `type`, instead of `element`: a CSS selector"), "text": text("For `type`: what to write, in place of what there was"), "key": text("For `press`: Enter, Tab, Escape, ArrowDown…"), "script": text("For `evaluate`") }), &["do"]) },
        Ability { name: "ide_window", about: "The window of the IDE. `editor` says what the user is looking at and what is selected; `open_file` shows them a file; `problems` gives the errors and warnings of the files that are open, as the language servers and SonarLint see them; `configurations` gives the ways to run the project, and `run` starts one.", input: object(json!({ "do": one(&["editor", "open_file", "problems", "configurations", "run"], "What to do"), "path": text("For `open_file`, and to get only its `problems`"), "line": { "type": "integer", "description": "For `open_file`" }, "name": text("For `run`") }), &["do"]) },
    ]
}

/// How much care something needs.
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd)]
pub enum Risk {
    Look,
    Change,
    /// It takes something away, and it may not come back.
    Delete,
    /// It only looks, but at passwords or keys, and the model would get them.
    Secret,
}
use Risk::*;

fn words(v: &Value) -> Vec<&str> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}
fn one_of(w: &str, list: &str) -> bool {
    list.split(' ').any(|x| x == w)
}

/// What is not known to only look is taken as a change. `kind` is that of the connection.
pub fn risk(name: &str, input: &Value, kind: &str) -> Risk {
    let does = input["do"].as_str().unwrap_or_default();
    match name {
        "ide_overview" => Look,
        "ide_database" => database(kind, input["op"].as_str().unwrap_or_default(), &input["args"]),
        "ide_kubernetes" => kubernetes(&words(&input["args"])),
        "ide_docker" => docker(&words(&input["args"])),
        "ide_cloud" => cloud(input["command"].as_str().unwrap_or_default()),
        "ide_terminal" if one_of(does, "list read") => Look,
        "ide_browser" if one_of(does, "read screenshot console") => Look,
        "ide_window" if does != "run" => Look,
        _ => Change,
    }
}

/// What the permission to always do it is about, and how it is shown.
pub fn target(name: &str, input: &Value) -> String {
    let t = |k: &str| input[k].as_str().unwrap_or_default();
    match name {
        "ide_database" => t("connection").into(),
        "ide_kubernetes" => t("context").into(),
        "ide_docker" => if t("context").is_empty() { "Docker".into() } else { format!("Docker · {}", t("context")) },
        "ide_cloud" => [match t("cloud") { "azure" => "Azure", "aws" => "AWS", _ => "Google Cloud" }, t("account")].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · "),
        "ide_terminal" => "Terminal".into(),
        "ide_browser" => "Navegador".into(),
        _ => "IDE".into(),
    }
}

/// What it is going to do, in a few words.
pub fn summary(name: &str, input: &Value) -> String {
    let t = |k: &str| input[k].as_str().unwrap_or_default();
    match name {
        "ide_database" => {
            let a = &input["args"];
            // The rest of what it takes matters too, and is seen whole.
            match ["sql", "path"].iter().find_map(|k| a[k].as_str()) {
                Some("") => t("op").into(),
                Some(s) => [a["method"].as_str().unwrap_or_default(), s, a["body"].as_str().unwrap_or_default()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" "),
                None if t("op") == "run" && a["text"].is_string() => [a["db"].as_str().unwrap_or_default(), a["text"].as_str().unwrap_or_default()].join(" ").trim().into(),
                None if t("op") == "command" => words(&a["args"]).join(" "),
                None => if a.as_object().is_some_and(|o| !o.is_empty()) { format!("{} {a}", t("op")) } else { t("op").into() },
            }
        }
        "ide_kubernetes" => { let c = format!("kubectl {}", words(&input["args"]).join(" ")); if t("input").is_empty() { c } else { format!("{c}\n{}", t("input")) } }
        "ide_docker" => format!("docker {}", words(&input["args"]).join(" ")),
        "ide_cloud" => t("command").into(),
        "ide_terminal" | "ide_browser" | "ide_window" => {
            let id = input["id"].as_u64().or(input["element"].as_u64()).map(|n| n.to_string()).unwrap_or_default();
            [t("do"), &id, t("command"), t("url"), t("selector"), t("script"), t("text"), t("key"), t("path"), t("name")].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ")
        }
        _ => String::new(),
    }
}

/// What each kind of connection takes, for the model.
pub fn operations(kind: &str) -> &'static str {
    match kind {
        "kafka" => "topics {}; brokers {}; partitions {topic}; configs {topic}; groups {}; group {group}; messages {topic, from: start|end, max}; produce {topic, key, value}; createTopic {topic, partitions, replicas}; addPartitions {topic, total}; purge {topic}; deleteTopic {topic}; deleteGroup {group}",
        "mongodb" => "run {db, text} with what would be written in mongosh, such as db.users.find({age: {$gt: 30}}).limit(5); databases {}; collections {db}; indexes {db, collection}",
        "redis" => "command {args: [\"GET\", \"key\"], db}; scan {match, db}; databases {}",
        "elastic" => "request {method, path, body} where body is text, such as method GET and path /_cat/indices?format=json",
        "jms" => "destinations {}; browse {name, max}; send {name, text}; purge {name}",
        _ => "query {sql}; schemas {}; tables {catalog, schema}; columns {catalog, schema, table}",
    }
}

fn database(kind: &str, op: &str, a: &Value) -> Risk {
    let t = |k: &str| a[k].as_str().unwrap_or_default();
    match (kind, op) {
        ("kafka", _) if one_of(op, "brokers topics partitions configs groups group messages follow message") => Look,
        ("kafka", "deleteTopic" | "purge" | "deleteGroup") | ("jms", "purge" | "delete") | ("mongodb", "delete" | "dropCollection") => Delete,
        ("jms", "destinations" | "browse") | ("redis", "databases" | "scan" | "get") => Look,
        ("mongodb", _) if one_of(op, "databases collections indexes count find document") => Look,
        ("mongodb", "run") => mongo(t("text")),
        ("redis", "command") => redis(&words(&a["args"])),
        ("elastic", "request") => elastic(t("method"), t("path")),
        ("kafka" | "jms" | "mongodb" | "redis" | "elastic", _) => Change,
        (_, "schemas" | "tables" | "columns" | "names") => Look,
        (_, "query") => sql(t("sql")),
        _ => Change,
    }
}

/// The words of SQL, without what is in comments and quotes; `;` is one too.
fn sql_words(text: &str) -> Vec<String> {
    let (b, mut i, mut out, mut word) = (text.as_bytes(), 0, Vec::new(), String::new());
    while i < b.len() {
        let rest = &b[i..];
        let skip = |end: &[u8], from: usize| rest[from..].windows(end.len()).position(|w| w == end).map_or(rest.len(), |p| from + p + end.len());
        let jump = match b[i] {
            b'-' if rest.starts_with(b"--") => skip(b"\n", 2),
            // What MySQL runs although it looks like a comment stays.
            b'/' if rest.starts_with(b"/*") && !rest.starts_with(b"/*!") && !rest.starts_with(b"/*M!") => skip(b"*/", 2),
            q @ (b'\'' | b'"' | b'`') => skip(&[q], 1),
            _ => 0,
        };
        if jump == 0 && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] >= 128) {
            word.push(b[i].to_ascii_lowercase() as char);
            i += 1;
            continue;
        }
        if !word.is_empty() { out.push(std::mem::take(&mut word)); }
        if b[i] == b';' { out.push(";".into()); }
        i += jump.max(1);
    }
    if !word.is_empty() { out.push(word); }
    out
}

fn sql(text: &str) -> Risk {
    // Where a text or a comment ends depends on the database. Then it is read as if nothing were hidden.
    if text.contains(['\\', '#', '$']) || text.matches("/*").count() > 1 {
        let all = text.to_lowercase();
        return if ["drop", "truncate", "delete", "purge"].iter().any(|w| all.contains(w)) { Delete } else { Change };
    }
    let all = sql_words(text);
    let has = |list: &str| all.iter().any(|w| one_of(w, list));
    if has("drop truncate delete purge") { return Delete; }
    // Without saying which rows, it is all of them.
    if has("update") && !has("where") { return Delete; }
    let looks = all.split(|w| w == ";").filter(|s| !s.is_empty()).all(|s| one_of(&s[0], "select with show describe desc explain values table"));
    let writes = has("insert update merge replace into create alter grant revoke call exec execute do copy load set lock rename vacuum attach detach reindex refresh comment analyze import export unload install nextval setval lo_import lo_export lo_unlink dblink dblink_exec pg_terminate_backend pg_cancel_backend pg_read_file pg_write_file pg_reload_conf load_file load_extension xp_cmdshell openrowset sp_executesql sleep pg_sleep kill");
    // `pragma x` tells and `pragma x = y` changes.
    let pragma = all.first().is_some_and(|w| w == "pragma") && !text.contains('=') && !all.contains(&";".to_owned());
    if !all.is_empty() && (looks && !writes || pragma) { Look } else { Change }
}

fn mongo(text: &str) -> Risk {
    let t = text.trim();
    if t.starts_with("show ") { return Look; }
    let calls: Vec<String> = t.match_indices('(').filter_map(|(at, _)| {
        let w: String = t[..at].chars().rev().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
        let w: String = w.chars().rev().collect();
        t[..at - w.len()].ends_with('.').then(|| w.to_lowercase())
    }).collect();
    if calls.iter().any(|c| c.starts_with("drop") || c.starts_with("delete") || c.starts_with("remove") || c == "findoneanddelete") { return Delete; }
    let looks = calls.iter().all(|c| one_of(c, "find findone aggregate distinct count countdocuments estimateddocumentcount getindexes getcollectionnames getcollection stats sort limit skip projection hint explain pretty toarray"));
    if !calls.is_empty() && looks && !t.contains("$out") && !t.contains("$merge") { Look } else { Change }
}

fn redis(args: &[&str]) -> Risk {
    let c = args.first().map(|a| a.to_lowercase()).unwrap_or_default();
    if one_of(&c, "del unlink flushdb flushall") { return Delete; }
    if c == "config" { return if args.get(1).is_some_and(|a| a.eq_ignore_ascii_case("get")) { Secret } else { Change }; }
    if one_of(&c, "get mget strlen getrange exists type ttl pttl keys scan randomkey dbsize hget hmget hgetall hkeys hvals hlen hexists hscan lrange llen lindex smembers scard sismember sscan srandmember zrange zrevrange zrangebyscore zcard zscore zrank zcount zscan xrange xrevrange xlen xinfo object info time ping echo bitcount getbit pfcount geopos geodist memory") { Look } else { Change }
}

fn elastic(method: &str, path: &str) -> Risk {
    let (m, p) = (method.to_uppercase(), path.split('?').next().unwrap_or_default().trim_end_matches('/'));
    let last = p.rsplit('/').next().unwrap_or_default();
    if m == "DELETE" || last == "_delete_by_query" { return Delete; }
    if p.contains("_security") { return Secret; }
    if ["GET", "HEAD"].contains(&m.as_str()) || (m == "POST" && one_of(last, "_search _count _msearch _mget _analyze _explain _field_caps _sql")) { Look } else { Change }
}

/// Flags that would go to another place than the one that has been said.
pub fn strays(name: &str, args: &[&str]) -> Option<String> {
    let bad: &[&str] = match name {
        "ide_kubernetes" => &["--kubeconfig", "--context", "--cluster", "--server", "--user", "--token", "--as", "--as-group", "--as-uid", "-s"],
        // Those go before the order, and nothing else should.
        "ide_docker" => return args.first().filter(|a| a.starts_with('-')).map(|a| a.to_string()),
        _ => return None,
    };
    args.iter().take_while(|a| **a != "--").find(|a| bad.contains(&a.split('=').next().unwrap_or_default()) || (a.starts_with("-s") && !a.starts_with("--"))).map(|a| a.to_string())
}

fn kubernetes(args: &[&str]) -> Risk {
    // The namespace is often said first.
    let mut a = args;
    while let Some(f) = a.first() {
        if ["-n", "--namespace"].contains(f) { a = a.get(2..).unwrap_or_default(); } else if f.starts_with("--namespace=") || ["-A", "--all-namespaces"].contains(f) { a = &a[1..]; } else { break; }
    }
    let (verb, next) = (a.first().copied().unwrap_or_default(), a.get(1).copied().unwrap_or_default());
    // To run something inside: what comes after is of another program.
    let own: Vec<&str> = a.iter().take_while(|x| **x != "--").copied().collect();
    if one_of(verb, "delete drain") || (verb == "replace" && own.contains(&"--force")) { return Delete; }
    let secrets = own.iter().any(|x| x.to_lowercase().split([',', '/', '.']).any(|p| one_of(p, "secret secrets"))) || own.iter().any(|x| x.starts_with("--raw"));
    match verb {
        "get" if secrets => Secret,
        "config" if one_of(next, "get-contexts current-context get-clusters") => Look,
        "config" if next == "view" => if secrets { Secret } else { Look },
        "cluster-info" if next != "dump" => Look,
        "rollout" if one_of(next, "status history") => Look,
        "auth" if one_of(next, "can-i whoami") => Look,
        _ if one_of(verb, "get describe logs top explain api-resources api-versions version events wait") => Look,
        _ => Change,
    }
}

fn docker(args: &[&str]) -> Risk {
    let (a, b) = (args.first().copied().unwrap_or_default(), args.get(1).copied().unwrap_or_default());
    let group = one_of(a, "container image volume network compose system context builder buildx stack service node");
    let (verb, next) = if group { (b, args.get(2).copied().unwrap_or_default()) } else { (a, b) };
    // `compose -f x down`: wherever it is.
    let away = "rm rmi prune down remove leave";
    if one_of(verb, away) || (group && verb.starts_with('-') && args.iter().any(|x| one_of(x, away))) || (a == "buildx" && next == "prune") { return Delete; }
    let looks = match a {
        "container" => one_of(verb, "ls list ps inspect logs stats top port diff"),
        "image" => one_of(verb, "ls list inspect history"),
        "volume" | "network" | "context" | "node" => one_of(verb, "ls list inspect ps"),
        "compose" => one_of(verb, "ps ls logs images top version port"),
        "stack" | "service" => one_of(verb, "ls ps services inspect logs"),
        "system" => one_of(verb, "df info"),
        _ => one_of(a, "ps images logs inspect stats top port diff history version info search"),
    };
    if looks { Look } else { Change }
}

fn cloud(command: &str) -> Risk {
    let t = command.to_lowercase();
    let all: Vec<&str> = t.split_whitespace().skip_while(|w| one_of(w, "az aws gcloud")).take_while(|w| !w.starts_with('-')).collect();
    let parts = |w: &str, list: &str| w.split('-').any(|p| one_of(p, list));
    if all.iter().any(|w| parts(w, "delete remove purge terminate destroy rm rb deregister")) { return Delete; }
    let verb = |w: &str| one_of(w, "list show describe ls exists version") || ["list-", "describe-", "show-", "get-"].iter().any(|p| w.starts_with(p));
    // In AWS the names of things may come after; in the others the order is the last word.
    if !all.iter().take(8).any(|w| verb(w)) { return Change; }
    let keys = ["secret", "password", "credential", "token", "key", "connection-string", "decrypt", "get-object", "access", "kubeconfig", "ssm", "user-data", "appsettings"];
    if keys.iter().any(|k| t.contains(k)) { return Secret; }
    // Something that changes as well: better to ask.
    if all.iter().any(|w| parts(w, "create update set put add start stop restart run deploy reset invoke apply import enable disable attach detach copy cp mv sync")) { Change } else { Look }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(name: &str, kind: &str, make: impl Fn(&str) -> Value, cases: &[(Risk, &[&str])]) {
        for (want, list) in cases {
            for c in *list { assert_eq!(risk(name, &make(c), kind), *want, "{c}"); }
        }
    }

    #[test]
    fn sql_that_only_looks() {
        all("ide_database", "jdbc", |c| json!({ "op": "query", "args": { "sql": c } }), &[
            (Delete, &["select '\\'' ; drop table x -- '", "select $$'$$; truncate t; select '", "/* /* */ ' */ delete from t where a = 1 -- '"]),
            (Change, &["select 1 # '\n; update t set a = 1 where b = 2 -- '"]),
            (Look, &["select * from a", "SELECT 'drop table x' -- delete\n", "/* update */ with x as (select 1) select * from x;", "show tables", "explain select 1", "pragma table_info(a)", "select \"delete\" from t"]),
            (Change, &["insert into a values (1)", "update a set b=1 where c=2", "create table a(b int)", "select * into b from a", "with x as (insert into a values (1) returning *) select * from x", "select nextval('s')", "explain analyze insert into a select 1", "pragma foreign_keys = on", "", "begin", "/*! set global x=1 */", "select 1; call f()", "select pg_read_file('/etc/passwd')"]),
            (Delete, &["delete from a where b=1", "drop table a", "update a set b=1", "select 1; truncate a", "with d as (delete from a returning *) select * from d"]),
        ]);
    }

    #[test]
    fn other_databases() {
        all("ide_database", "mongodb", |c| json!({ "op": "run", "args": { "text": c } }), &[
            (Look, &["db.a.find({b: 1}).sort({c: 1}).limit(3)", "show collections", "db.a.aggregate([{$match: {}}])", "db.getCollectionNames()"]),
            (Change, &["db.a.insertOne({b: 1})", "db.a.aggregate([{$out: 'x'}])", "db.runCommand({ping: 1})", "db.a.updateMany({}, {$set: {b: 1}})", ""]),
            (Delete, &["db.a.deleteMany({})", "db.dropDatabase()", "db.a.drop()", "db.a.findOneAndDelete({})"]),
        ]);
        all("ide_database", "redis", |c| json!({ "op": "command", "args": { "args": c.split(' ').collect::<Vec<_>>() } }), &[(Look, &["GET a", "scan 0"]), (Change, &["SET a 1", "eval x", "config set a b"]), (Delete, &["FLUSHALL", "del a"]), (Secret, &["CONFIG GET requirepass"])]);
        all("ide_database", "elastic", |c| { let (m, p) = c.split_once(' ').unwrap(); json!({ "op": "request", "args": { "method": m, "path": p } }) }, &[(Look, &["GET /_cat/indices", "post /a/_search?size=1"]), (Change, &["PUT /a", "POST /a/_doc"]), (Delete, &["DELETE /a", "POST /a/_delete_by_query"]), (Secret, &["GET /_security/user"])]);
        all("ide_database", "kafka", |c| json!({ "op": c }), &[(Look, &["topics", "messages"]), (Change, &["produce", "createTopic", "x"]), (Delete, &["deleteTopic", "purge"])]);
    }

    #[test]
    fn programs() {
        let args = |c: &str| json!({ "args": c.split(' ').collect::<Vec<_>>() });
        all("ide_kubernetes", "", args, &[
            (Look, &["get pods -n web", "-n web get pods", "describe pod a", "logs a", "rollout status deploy/a", "config view", "get deploy my-secret-app"]),
            (Change, &["apply -f -", "scale deploy/a --replicas=3", "exec a -- cat /x", "exec a -- delete", "rollout restart deploy/a", "x", "", "cluster-info dump --output-directory=/x"]),
            (Delete, &["delete pod a", "-n web delete pod a", "drain node"]),
            (Secret, &["get secret a -o yaml", "get secrets/a", "get pods,secrets", "config view --raw", "get --raw /api"]),
        ]);
        all("ide_docker", "", args, &[
            (Look, &["ps -a", "compose ps", "image ls", "logs a", "system df"]),
            (Change, &["run a", "compose up -d", "exec a ls", "compose -f x ps", "stop a", "compose config"]),
            (Delete, &["rm a", "system prune -af", "compose down", "compose -f x down", "volume rm a", "builder prune"]),
        ]);
        all("ide_cloud", "", |c| json!({ "command": c }), &[
            (Look, &["az group list", "ec2 describe-instances", "s3 ls", "compute instances list", "vm show -g a -n b"]),
            (Change, &["group create -n a", "s3 cp a b", "vm start -g a -n b", "rest --url x"]),
            (Delete, &["group delete -n a", "ec2 terminate-instances --x", "s3 rm x"]),
            (Secret, &["keyvault secret show --name a", "secretsmanager get-secret-value --x", "aks get-credentials -n a", "storage account keys list"]),
        ]);
        let stray = |n: &str, c: &str| strays(n, &c.split(' ').collect::<Vec<_>>()).is_some();
        assert!(stray("ide_kubernetes", "get pods --context=x") && stray("ide_kubernetes", "--server http://x get pods") && stray("ide_kubernetes", "-shttp://x get pods") && stray("ide_docker", "-H tcp://x ps"));
        assert!(!stray("ide_kubernetes", "exec a -- curl -s x") && !stray("ide_kubernetes", "get pods --selector=a") && !stray("ide_docker", "ps -a"));
    }

    #[test]
    fn what_is_shown() {
        assert_eq!(summary("ide_database", &json!({ "connection": "a", "op": "query", "args": { "sql": "select 1" } })), "select 1");
        assert_eq!(summary("ide_kubernetes", &json!({ "args": ["delete", "pod", "a"] })), "kubectl delete pod a");
        assert_eq!(summary("ide_terminal", &json!({ "do": "stop", "id": 3 })), "stop 3");
    }
}
