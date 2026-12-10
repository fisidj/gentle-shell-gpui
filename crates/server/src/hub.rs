//! The host's view of every machine in its list, for the phone (`web.rs`).
//!
//! While this server is the host (`role.rs`), the hub keeps one relay
//! connection per machine it can reach: this machine through its own
//! local endpoint, as any program of its owner, and each machine of the
//! list added by its SSH or tailnet address the way the app reaches it
//! (`pi_rpc::remote::ssh`, `pi_rpc::remote::tailnet`). A paired machine is
//! skipped: its key is the app's, not this server's. A list entry whose
//! server turns out to be this one (its `hello` carries this run's
//! `instance`) is this machine, already shown. A connection that fails or
//! drops is tried again, waiting twice as long each time, up to
//! [`LAST_RETRY`].
//!
//! Each machine lists its sessions as its server announces them
//! (`sessions`). One that becomes unreachable keeps the last list it gave
//! and when it was last seen, and none of its sessions shows as working:
//! nobody can tell any more.
//!
//! A phone viewing a session ([`Hub::view`]) is one more client of that
//! machine's server, on a connection of its own, attached to the session:
//! it never starts an agent, and closing it detaches. Up to
//! [`VIEW_BACKLOG`] of its records wait for the phone; one further behind
//! is let go ([`Watching::fell_behind`]) and comes back for a fresh
//! snapshot.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Result, anyhow};
use pi_rpc::remote::relay::{self as wire, Activity, SessionInfo};
use pi_rpc::remote::{Connection, plain};
use serde_json::{Value, json};

use crate::local;
use crate::paths::Paths;

/// This machine's id among the machines.
pub const THIS: &str = "this";

/// The machine list's key for this machine (`gentle_core::remote_machines`).
const THIS_MACHINE: &str = "local://this-machine";

/// The first wait before a machine is tried again, doubled each time.
const FIRST_RETRY: Duration = Duration::from_secs(1);
/// The longest wait before a machine is tried again.
const LAST_RETRY: Duration = Duration::from_secs(60);

/// How long a machine has to answer what the phone asks.
const ANSWER_DEADLINE: Duration = Duration::from_secs(30);

/// How long a machine has to answer a private bot's start
/// (`bot_assignment_start`): a little longer than its server waits for the
/// bot's agent to boot (`host::BOT_START_DEADLINE`), so a slow boot reaches
/// the phone as the run it is, not as a machine that doesn't answer.
const BOT_START_ANSWER_DEADLINE: Duration =
    Duration::from_secs(crate::host::BOT_START_DEADLINE.as_secs() + 15);

/// The most bytes of a session's file the phone reads (`GET /api/file`):
/// its first 256 KiB.
const FILE_LIMIT: u64 = 256 * 1024;

/// Why a file of a session's folder isn't read for the phone.
const OUTSIDE: &str = "that file is outside the session's folder";
const NOT_A_NAME: &str = "that is not the name of a file in the session's folder";
const NOT_TEXT: &str = "not a text file";
const NO_SESSION: &str = "there is no such session";
const NO_FOLDER: &str = "the session's folder is not an absolute path";
const NO_FILES: &str =
    "that machine's gentle-shell-server is too old to read its files; update it there";

/// How long this machine's own server has to say `hello`.
const HELLO_DEADLINE: Duration = Duration::from_secs(10);

/// How many records may wait for a phone viewing a session.
const VIEW_BACKLOG: usize = 256;

/// How the hub reaches a machine.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Target {
    This,
    Ssh {
        destination: String,
        port: Option<u16>,
    },
    Tailnet {
        host: String,
        port: u16,
    },
}

impl Target {
    /// How to reach `entry` of the machine list, as the app saves it
    /// (`name`, `host`, `port`, `fingerprint`); none for a paired machine.
    fn of(entry: &Value) -> Option<Self> {
        let fingerprint = entry["fingerprint"].as_str()?;
        let host = entry["host"].as_str().filter(|host| !host.is_empty())?;
        let port = entry["port"].as_u64().and_then(|p| u16::try_from(p).ok())?;
        if fingerprint.starts_with("ssh://") {
            // The app saves 22 when no port was given, and puts the port in
            // the address only when one was: otherwise it is ssh's choice.
            let given = fingerprint.ends_with(&format!(":{port}"));
            Some(Self::Ssh {
                destination: host.to_string(),
                port: given.then_some(port),
            })
        } else if fingerprint.starts_with("tailscale://") || fingerprint.starts_with("ts://") {
            Some(Self::Tailnet {
                host: host.to_string(),
                port,
            })
        } else {
            None
        }
    }
}

/// Whether a machine's server answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Connecting,
    Connected,
    Unreachable,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Connected => "connected",
            Self::Unreachable => "unreachable",
        }
    }
}

/// What the hub knows of one machine.
#[derive(Debug, Clone, PartialEq)]
struct Seen {
    status: Status,
    /// When it was last known to answer (Unix ms): when it connected, and
    /// when its connection was found gone.
    last_seen: Option<u64>,
    os: Option<String>,
    /// Its sessions as it last listed them, those closed with undo left out.
    sessions: Vec<SessionInfo>,
}

impl Seen {
    fn new() -> Self {
        Self {
            status: Status::Connecting,
            last_seen: None,
            os: None,
            sessions: Vec::new(),
        }
    }

    fn connected(&mut self, now: u64, os: Option<String>) {
        self.status = Status::Connected;
        self.last_seen = Some(now);
        if os.is_some() {
            self.os = os;
        }
    }

    fn listed(&mut self, sessions: Vec<SessionInfo>) {
        self.sessions = sessions.into_iter().filter(|s| !s.closed).collect();
    }

    /// Its connection is gone, or reaching it failed: what it said last
    /// stays, as last known.
    fn lost(&mut self, now: u64) {
        if self.status == Status::Connected {
            self.last_seen = Some(now);
        }
        self.status = Status::Unreachable;
    }

    /// The phone's entry for it (`/api/events`).
    fn to_json(&self, id: &str, name: &str, host: bool) -> Value {
        let reached = self.status == Status::Connected;
        let sessions: Vec<Value> = self
            .sessions
            .iter()
            .map(|session| {
                let state = match session.activity.unwrap_or(Activity::Idle) {
                    // Out of reach, nobody can say it still runs.
                    Activity::Working if !reached => Activity::Idle,
                    state => state,
                };
                json!({
                    "id": session.id,
                    "title": session.title,
                    "cwd": session.cwd,
                    "state": state.as_str(),
                    "since": session.since,
                    "error": session.error,
                    "restored": session.restored,
                })
            })
            .collect();
        json!({
            "id": id,
            "name": name,
            "os": self.os,
            "host": host,
            "status": self.status.as_str(),
            "lastSeen": self.last_seen,
            "sessions": sessions,
        })
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

/// Who waits for the answer to a message, by its id.
type Pending = Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>;

/// Why the hub could not do what the phone asked.
#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    /// No such machine in the list, or one the hub doesn't reach.
    Unknown(String),
    /// The machine doesn't answer.
    Unreachable(String),
    /// The machine's server refused, and said why.
    Refused(String),
    /// The connection does not advertise the required private bot API.
    Unsupported(String),
}

struct Peer {
    relay: Connection,
    /// It reads its files for its owner (`fs_read`), the hub included.
    files: bool,
    bot_definitions: bool,
    bot_assignments: bool,
    bot_assignment_replies: bool,
    bot_assignment_runs: bool,
    bot_activations: bool,
    bot_delete: bool,
}

impl Peer {
    /// `relay`, past the `hello` its server answered.
    fn new(relay: Connection, hello: &Value) -> Self {
        Self {
            relay,
            files: plain::runs_files(hello),
            bot_definitions: wire::supports_bot_definitions(hello),
            bot_assignments: wire::supports_bot_assignments(hello),
            bot_assignment_replies: hello["botAssignmentReplies"] == true,
            bot_assignment_runs: wire::supports_bot_assignment_runs(hello),
            bot_activations: hello["botActivations"] == true,
            bot_delete: wire::supports_bot_delete(hello),
        }
    }
}

/// One machine the hub keeps connected.
struct Link {
    id: String,
    name: Mutex<String>,
    target: Target,
    seen: Mutex<Seen>,
    /// While connected; dropping it closes the connection.
    connection: Mutex<Option<Peer>>,
    pending: Pending,
    /// Dropped to stop it: wakes its retry wait.
    wake: Mutex<Option<mpsc::Sender<()>>>,
    stopped: AtomicBool,
    /// Its server is this one.
    itself: AtomicBool,
    /// How long it has to answer what the phone asks: [`ANSWER_DEADLINE`],
    /// shorter in tests.
    answer_wait: Duration,
    /// How long it has to answer a bot's start:
    /// [`BOT_START_ANSWER_DEADLINE`], shorter in tests.
    bot_start_wait: Duration,
}

impl Link {
    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.wake.lock().unwrap().take();
        self.connection.lock().unwrap().take();
    }

    /// That its server can't be reached now.
    fn unreachable(&self) -> Failure {
        Failure::Unreachable(format!("{} is not reachable", self.name.lock().unwrap()))
    }

    /// The folder of its session `session`, as its server lists it.
    fn folder_of(&self, session: &str) -> Result<String, Failure> {
        if self.connection.lock().unwrap().is_none() {
            return Err(self.unreachable());
        }
        self.seen
            .lock()
            .unwrap()
            .sessions
            .iter()
            .find(|listed| listed.id == session)
            .and_then(|listed| listed.cwd.clone())
            .ok_or_else(|| Failure::Refused(NO_SESSION.into()))
    }

    /// Send `message`, which carries `id`, and wait for the message
    /// answering it.
    fn ask(&self, id: &str, message: &Value) -> Result<Value, Failure> {
        let (answer, answered) = mpsc::channel();
        self.pending.lock().unwrap().insert(id.to_string(), answer);
        let sent = match self.connection.lock().unwrap().as_ref() {
            Some(peer) => {
                // Check the capabilities of the very connection used to send.
                if message["type"] == "fs_read" && !peer.files {
                    self.pending.lock().unwrap().remove(id);
                    return Err(Failure::Refused(NO_FILES.into()));
                }
                if matches!(
                    message["type"].as_str(),
                    Some("bot_assignment_reply_append" | "bot_assignment_reply_list")
                ) && !peer.bot_assignment_replies
                {
                    self.pending.lock().unwrap().remove(id);
                    return Err(Failure::Unsupported(
                        "private bot replies are not available on this connection".into(),
                    ));
                }
                if matches!(
                    message["type"].as_str(),
                    Some("bot_assignment_start" | "bot_assignment_status")
                ) && !peer.bot_assignment_runs
                {
                    self.pending.lock().unwrap().remove(id);
                    return Err(Failure::Unsupported(
                        "private bot runs are not available on this connection".into(),
                    ));
                }
                if matches!(
                    message["type"].as_str(),
                    Some("bot_activation_daily_get" | "bot_activation_daily_set")
                ) && !peer.bot_activations
                {
                    self.pending.lock().unwrap().remove(id);
                    return Err(Failure::Unsupported(
                        "private bot activations are not available on this connection".into(),
                    ));
                }
                if message["type"] == "bot_delete" && !peer.bot_delete {
                    self.pending.lock().unwrap().remove(id);
                    return Err(Failure::Unsupported(
                        "private bot deletion is not available on this connection".into(),
                    ));
                }
                let allowed = match message["type"].as_str() {
                    Some("bot_list") => peer.bot_definitions,
                    Some("bot_assignment_list" | "bot_assignment_submit") => peer.bot_assignments,
                    _ => true,
                };
                if !allowed {
                    self.pending.lock().unwrap().remove(id);
                    return Err(Failure::Unsupported(
                        "private bots are not available on this connection".into(),
                    ));
                }
                peer.relay.send(message).is_ok()
            }
            None => false,
        };
        let wait = if message["type"] == "bot_assignment_start" {
            self.bot_start_wait
        } else {
            self.answer_wait
        };
        let reply = if sent {
            answered.recv_timeout(wait).ok()
        } else {
            None
        };
        self.pending.lock().unwrap().remove(id);
        reply.ok_or_else(|| self.unreachable())
    }
}

/// The host's machines, kept connected.
pub struct Hub {
    paths: Paths,
    /// This run of the server (`hello`'s `instance`).
    instance: String,
    /// This machine's name, read once, when first asked for.
    name: OnceLock<String>,
    links: Mutex<Vec<Arc<Link>>>,
    /// Told when what `machines` says may have changed.
    watchers: Mutex<Vec<mpsc::SyncSender<()>>>,
    /// The phone's attachments, so a command reuses one already open.
    viewers: Mutex<Vec<Weak<Viewer>>>,
    counter: AtomicU64,
}

impl Hub {
    /// Start keeping this machine and those of `machines` connected.
    pub fn start(paths: Paths, instance: String, machines: &[Value]) -> Arc<Self> {
        let hub = Arc::new(Self {
            paths,
            instance,
            name: OnceLock::new(),
            links: Mutex::default(),
            watchers: Mutex::default(),
            viewers: Mutex::default(),
            counter: AtomicU64::new(0),
        });
        hub.spawn(THIS.into(), String::new(), Target::This);
        hub.set_machines(machines);
        hub
    }

    /// Follow `machines`, the host's list now: a machine no longer in it is
    /// let go, a new one is connected.
    pub fn set_machines(self: &Arc<Self>, machines: &[Value]) {
        let wanted = wanted(machines);
        let mut new = Vec::new();
        {
            let mut links = self.links.lock().unwrap();
            links.retain(|link| {
                let kept = link.target == Target::This
                    || wanted
                        .iter()
                        .any(|(id, _, target)| *id == link.id && *target == link.target);
                if !kept {
                    link.stop();
                }
                kept
            });
            for (id, name, target) in wanted {
                match links.iter().find(|link| link.id == id) {
                    Some(link) => *link.name.lock().unwrap() = name,
                    None => new.push((id, name, target)),
                }
            }
        }
        for (id, name, target) in new {
            self.spawn(id, name, target);
        }
        self.changed();
    }

    /// Let go of every machine.
    pub fn stop(&self) {
        for link in self.links.lock().unwrap().drain(..) {
            link.stop();
        }
        self.watchers.lock().unwrap().clear();
    }

    /// Every machine, as `/api/events`' `machines` says them.
    pub fn machines(&self) -> Value {
        // Out of the lock: it may run `tailscale status` and `hostname`.
        let this_name = self.name.get_or_init(host_name);
        let links = self.links.lock().unwrap();
        let list: Vec<Value> = links
            .iter()
            .filter(|link| !link.itself.load(Ordering::SeqCst))
            .map(|link| {
                let this = link.target == Target::This;
                let name = if this {
                    this_name.clone()
                } else {
                    link.name.lock().unwrap().clone()
                };
                link.seen.lock().unwrap().to_json(&link.id, &name, this)
            })
            .collect();
        Value::Array(list)
    }

    /// A receiver told when the machines may have changed; changes come
    /// together while it isn't read.
    pub fn watch(&self) -> mpsc::Receiver<()> {
        let (sender, receiver) = mpsc::sync_channel(1);
        self.watchers.lock().unwrap().push(sender);
        receiver
    }

    fn changed(&self) {
        self.watchers.lock().unwrap().retain(|watcher| {
            !matches!(
                watcher.try_send(()),
                Err(mpsc::TrySendError::Disconnected(_))
            )
        });
    }

    fn next(&self, what: &str) -> String {
        format!(
            "web-{what}-{}",
            self.counter.fetch_add(1, Ordering::Relaxed) + 1
        )
    }

    fn link(&self, machine: &str) -> Result<Arc<Link>, Failure> {
        self.links
            .lock()
            .unwrap()
            .iter()
            .find(|link| link.id == machine && !link.itself.load(Ordering::SeqCst))
            .cloned()
            .ok_or_else(|| Failure::Unknown(format!("there is no machine {machine:?}")))
    }

    /// The owner's phone sees each bot's folder and instructions, as validated
    /// from the relay's list; non-owners never reach this.
    pub fn bots(&self, machine: &str) -> Result<Value, Failure> {
        let id = self.next("bots");
        let reply = self.ask_bot(machine, &id, &wire::bot_list(&id))?;
        let Some(Ok(wire::BotReply::List(bots))) = wire::parse_bot_reply(&reply, &id) else {
            return Err(bad_bot_reply());
        };
        let bots: Vec<_> = bots
            .into_iter()
            .map(|bot| {
                json!({
                    "id": bot.id, "name": bot.spec.name,
                    "cwd": bot.spec.cwd, "instructions": bot.spec.instructions,
                })
            })
            .collect();
        Ok(json!({"machine": machine, "bots": bots}))
    }

    pub fn bot_history(&self, machine: &str, bot: &str) -> Result<Value, Failure> {
        let id = self.next("bot-history");
        let reply = self.ask_bot(
            machine,
            &id,
            &json!({"type": "bot_assignment_list", "id": id, "botId": bot}),
        )?;
        if reply["type"] != "bot_assignments" || reply["botId"] != bot {
            return Err(bad_bot_reply());
        }
        let records = reply["assignments"]
            .as_array()
            .filter(|records| records.len() <= wire::BOT_ASSIGNMENT_LIMIT)
            .ok_or_else(bad_bot_reply)?;
        let records = records
            .iter()
            .map(|record| serde_json::from_value::<wire::BotAssignment>(record.clone()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| bad_bot_reply())?;
        let (mut ids, mut submissions) = (HashSet::new(), HashSet::new());
        if !records.iter().all(|record| {
            record.valid_for(bot)
                && ids.insert(&record.id)
                && submissions.insert(&record.submission_id)
        }) {
            return Err(bad_bot_reply());
        }
        let mut history = json!({"machine": machine, "botId": bot, "assignments": records});
        // Older servers send no summaries; a malformed one is left out, not the list.
        if let Some(runs) = reply["runs"].as_object() {
            let runs: serde_json::Map<_, _> = records
                .iter()
                .filter_map(|record| {
                    let run = run_summary(runs.get(&record.id)?)?;
                    Some((record.id.clone(), Value::Object(run)))
                })
                .collect();
            history["runs"] = runs.into();
        }
        Ok(history)
    }

    pub fn submit_bot_assignment(
        &self,
        machine: &str,
        bot: &str,
        submission: &str,
        text: &str,
    ) -> Result<Value, Failure> {
        let id = self.next("bot-submit");
        let reply = self.ask_bot(
            machine,
            &id,
            &json!({
                "type": "bot_assignment_submit", "id": id, "botId": bot,
                "submissionId": submission, "text": text,
            }),
        )?;
        if reply["type"] != "bot_assignment_submitted" {
            return Err(bad_bot_reply());
        }
        let assignment: wire::BotAssignment =
            serde_json::from_value(reply["assignment"].clone()).map_err(|_| bad_bot_reply())?;
        if !assignment.valid_for(bot) || assignment.submission_id != submission {
            return Err(bad_bot_reply());
        }
        Ok(json!({"machine": machine, "assignment": assignment}))
    }

    pub fn bot_assignment_replies(
        &self,
        machine: &str,
        bot: &str,
        assignment: &str,
    ) -> Result<Value, Failure> {
        let id = self.next("bot-replies");
        let answer = self.ask_bot(
            machine,
            &id,
            &json!({"type": "bot_assignment_reply_list", "id": id, "botId": bot, "assignmentId": assignment}),
        )?;
        if answer["type"] != "bot_assignment_replies"
            || answer["botId"] != bot
            || answer["assignmentId"] != assignment
        {
            return Err(bad_bot_reply());
        }
        let records = answer["replies"]
            .as_array()
            .filter(|records| records.len() <= wire::BOT_ASSIGNMENT_REPLY_LIMIT)
            .ok_or_else(bad_bot_reply)?;
        let mut ids = HashSet::new();
        let replies = records
            .iter()
            .map(|record| {
                let reply: wire::BotAssignmentReply =
                    parse_bot_assignment_reply(record, bot, assignment)?;
                if !ids.insert(reply.reply_id.clone()) {
                    return Err(bad_bot_reply());
                }
                Ok(reply)
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(
            json!({"machine": machine, "botId": bot, "assignmentId": assignment, "replies": replies}),
        )
    }

    pub fn append_bot_assignment_reply(
        &self,
        machine: &str,
        bot: &str,
        assignment: &str,
        reply_id: &str,
        text: &str,
    ) -> Result<Value, Failure> {
        let id = self.next("bot-reply");
        let answer = self.ask_bot(
            machine,
            &id,
            &json!({"type": "bot_assignment_reply_append", "id": id, "botId": bot,
                "assignmentId": assignment, "replyId": reply_id, "text": text}),
        )?;
        if answer["type"] != "bot_assignment_reply_appended" {
            return Err(bad_bot_reply());
        }
        let reply = parse_bot_assignment_reply(&answer["reply"], bot, assignment)?;
        if reply.reply_id != reply_id {
            return Err(bad_bot_reply());
        }
        Ok(json!({"machine": machine, "reply": reply}))
    }

    pub fn bot_assignment_run(
        &self,
        machine: &str,
        bot: &str,
        assignment: &str,
        start: bool,
    ) -> Result<Value, Failure> {
        let kind = if start {
            "bot_assignment_start"
        } else {
            "bot_assignment_status"
        };
        let id = self.next("bot-run");
        let reply = self.ask_bot(
            machine,
            &id,
            &json!({"type": kind, "id": id, "botId": bot, "assignmentId": assignment}),
        )?;
        let invalid = || Failure::Unreachable("unexpected private bot run reply".into());
        let mut run = run_summary(&reply).ok_or_else(invalid)?;
        if reply["type"] != "bot_assignment_run"
            || reply["botId"] != bot
            || reply["assignmentId"] != assignment
        {
            return Err(invalid());
        }
        run.insert("machine".into(), json!(machine));
        run.insert("botId".into(), json!(bot));
        run.insert("assignmentId".into(), json!(assignment));
        Ok(Value::Object(run))
    }

    /// Delete the bot on `machine`; its conversations stay.
    pub fn bot_delete(&self, machine: &str, bot: &str) -> Result<Value, Failure> {
        let id = self.next("bot-delete");
        let reply = self.ask_bot(
            machine,
            &id,
            &json!({"type": "bot_delete", "id": id, "botId": bot}),
        )?;
        if reply != wire::bot_deleted(&id, bot) {
            return Err(bad_bot_reply());
        }
        Ok(json!({"machine": machine, "botId": bot, "deleted": true}))
    }

    /// Read the bot's daily rule (with the machine's clock, when its server
    /// tells it), or replace it with `set` (`null` turns it off).
    pub fn bot_daily(
        &self,
        machine: &str,
        bot: &str,
        set: Option<&Value>,
    ) -> Result<Value, Failure> {
        let id = self.next("bot-daily");
        let request = match set {
            Some(daily) => {
                json!({"type": "bot_activation_daily_set", "id": id, "botId": bot, "daily": daily})
            }
            None => json!({"type": "bot_activation_daily_get", "id": id, "botId": bot}),
        };
        let reply = self.ask_bot(machine, &id, &request)?;
        let daily = &reply["daily"];
        if reply["type"] != "bot_activation_daily"
            || reply["botId"] != bot
            || !(daily.is_null() || wire::BotDailyActivation::parse(daily).is_ok())
        {
            return Err(bad_bot_reply());
        }
        let mut answer = json!({"machine": machine, "botId": bot, "daily": daily});
        // A newer server's read names its clock; an older one's doesn't.
        if let Some(clock) = wire::MachineClock::parse(&reply["clock"]) {
            answer["clock"] = json!(clock);
        }
        Ok(answer)
    }

    fn ask_bot(&self, machine: &str, id: &str, message: &Value) -> Result<Value, Failure> {
        let reply = self.link(machine)?.ask(id, message)?;
        if reply["type"] == "error" && reply["message"].is_string() {
            return Err(refusal(&reply));
        }
        Ok(reply)
    }

    /// Start a session in `cwd` on `machine`: its id.
    pub fn open(&self, machine: &str, cwd: &str) -> Result<String, Failure> {
        let link = self.link(machine)?;
        let id = self.next("open");
        let reply = link.ask(&id, &wire::open(&id, cwd))?;
        match reply["type"].as_str() {
            Some("opened") => Ok(reply["session"].as_str().unwrap_or_default().to_string()),
            _ => Err(refusal(&reply)),
        }
    }

    /// `machine`'s folder `path` (empty: the home), as its server's `folder`.
    pub fn browse(&self, machine: &str, path: &str) -> Result<Value, Failure> {
        let link = self.link(machine)?;
        let id = self.next("browse");
        let reply = link.ask(&id, &wire::browse(&id, path))?;
        match reply["type"].as_str() {
            Some("folder") => Ok(reply),
            _ => Err(refusal(&reply)),
        }
    }

    /// The text file `path` of `session`'s folder on `machine`, as the phone
    /// reads it: `{type: "file", id, path, size, text, truncated}`, `path`
    /// absolute with `/`. The hub resolves `path` in the folder the
    /// machine lists for that session, by its text alone ([`session_file`]),
    /// and asks that machine's own `fs_read`, the owner's, for its first
    /// [`FILE_LIMIT`] bytes, which must be UTF-8 without NUL ([`file_text`]).
    /// The machine follows links as it opens the file: one inside the
    /// folder that points elsewhere is read there.
    pub fn read_file(&self, machine: &str, session: &str, path: &str) -> Result<Value, Failure> {
        let link = self.link(machine)?;
        let cwd = link.folder_of(session)?;
        let rules = Rules::of(link.seen.lock().unwrap().os.as_deref());
        let file = session_file(rules, &cwd, path).map_err(|why| Failure::Refused(why.into()))?;
        let id = self.next("file");
        let reply = link.ask(&id, &wire::fs_read(&id, &file, FILE_LIMIT))?;
        let mut read = match wire::parse_fs_read_answer(&reply) {
            Some(Ok(read)) => read,
            Some(Err(why)) => return Err(Failure::Refused(why)),
            None => return Err(refusal(&reply)),
        };
        // Never more than was asked, whatever the machine sent.
        if read.data.len() as u64 > FILE_LIMIT {
            read.data.truncate(FILE_LIMIT as usize);
            read.truncated = true;
        }
        let text = file_text(read.data, read.truncated)?;
        let shown = if rules.backslashed(&cwd) {
            file.replace('\\', "/")
        } else {
            file
        };
        let answer = json!({"type": "file", "id": id, "path": shown, "size": read.len,
            "text": text, "truncated": read.truncated});
        Ok(answer)
    }

    /// `view` of the repository of `session`'s folder on `machine`, as its
    /// server's `git`.
    pub fn git_read(
        &self,
        machine: &str,
        session: &str,
        view: wire::GitView,
    ) -> Result<Value, Failure> {
        let link = self.link(machine)?;
        let id = self.next("git");
        git_answer(&link.ask(&id, &wire::git_read(&id, session, view))?)
    }

    /// Attach to `session` on `machine` as one more client: its snapshot,
    /// then its records, until the returned viewer is dropped.
    pub fn view(&self, machine: &str, session: &str) -> Result<Watching, Failure> {
        let link = self.link(machine)?;
        let name = link.name.lock().unwrap().clone();
        let started = Instant::now();
        let (connection, _) = self
            .reach(&link.target)
            .map_err(|error| Failure::Unreachable(format!("{error:#}")))?;
        eprintln!(
            "timing: hub: session {session}: reached {name} in {} ms",
            started.elapsed().as_millis()
        );
        let pending = Pending::default();
        let (records, received) = mpsc::sync_channel(VIEW_BACKLOG);
        let behind = Arc::new(AtomicBool::new(false));
        {
            let incoming = connection.incoming();
            let (pending, session) = (pending.clone(), session.to_string());
            let behind = behind.clone();
            std::thread::Builder::new()
                .name("web-viewer".into())
                .spawn(move || dispatch(&incoming, &pending, &session, records, &behind))
                .map_err(|error| Failure::Unreachable(error.to_string()))?;
        }
        connection
            .send(&wire::attach(session))
            .map_err(|error| Failure::Unreachable(format!("{error:#}")))?;
        let attached = Instant::now();
        let snapshot = match received.recv_timeout(ANSWER_DEADLINE) {
            Ok(message) if message["type"] == "snapshot" => {
                eprintln!(
                    "timing: hub: session {session}: snapshot received {} ms after attach",
                    attached.elapsed().as_millis()
                );
                message
            }
            Ok(message) => return Err(refusal(&message)),
            Err(_) => {
                return Err(Failure::Unreachable(format!(
                    "{name} did not send the session"
                )));
            }
        };
        let viewer = Arc::new(Viewer {
            machine: machine.to_string(),
            session: session.to_string(),
            connection,
            pending,
            counter: AtomicU64::new(0),
        });
        let mut viewers = self.viewers.lock().unwrap();
        viewers.retain(|viewer| viewer.strong_count() > 0);
        viewers.push(Arc::downgrade(&viewer));
        Ok(Watching {
            viewer,
            snapshot,
            records: received,
            behind,
        })
    }

    /// An attachment to `session` on `machine` already open, or a new one
    /// for as long as it is held.
    fn viewer(&self, machine: &str, session: &str) -> Result<Arc<Viewer>, Failure> {
        let open = self
            .viewers
            .lock()
            .unwrap()
            .iter()
            .filter_map(Weak::upgrade)
            .find(|viewer| viewer.machine == machine && viewer.session == session);
        match open {
            Some(viewer) => Ok(viewer),
            None => Ok(self.view(machine, session)?.viewer),
        }
    }

    /// Send `command` to `session`'s agent on `machine`: its response, or
    /// the relay's refusal as a failed response.
    pub fn command(&self, machine: &str, session: &str, command: Value) -> Result<Value, Failure> {
        let kind = command["type"].clone();
        let viewer = self.viewer(machine, session)?;
        let id = format!("web-{}", viewer.counter.fetch_add(1, Ordering::Relaxed) + 1);
        let reply = viewer.ask(&id, &wire::request(session, &id, command))?;
        match reply["type"].as_str() {
            Some("response") => Ok(reply["record"].clone()),
            _ => Ok(
                json!({"type": "response", "command": kind, "success": false,
                "error": reply["message"].as_str().unwrap_or("refused")}),
            ),
        }
    }

    /// Ask Gentle Shell's extension in `session` on `machine` one Desktop
    /// request, `method` with `params`: its answer (`ok`, `data`, `error`).
    /// The relay sends it as the session's `/gentle:desktop` prompt and the
    /// widget record that answers it reaches only this attachment.
    pub fn desktop(
        &self,
        machine: &str,
        session: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, Failure> {
        let viewer = self.viewer(machine, session)?;
        let n = viewer.counter.fetch_add(1, Ordering::Relaxed) + 1;
        let (id, request) = (format!("web-{n}"), format!("web-desktop-{n}"));
        let payload = json!({
            "schema": pi_rpc::desktop_rpc::SCHEMA,
            "requestId": request,
            "method": method,
            "params": params,
        });
        let (answer, answered) = mpsc::channel();
        let waiting = desktop_key(&request);
        viewer
            .pending
            .lock()
            .unwrap()
            .insert(waiting.clone(), answer);
        let accepted = viewer.ask(&id, &wire::desktop(session, &id, &payload.to_string()));
        let reply = match accepted {
            Ok(reply) if reply["type"] == "response" && reply["record"]["success"] != false => {
                answered.recv_timeout(ANSWER_DEADLINE).map_err(|_| {
                    Failure::Unreachable("the session did not answer the request".into())
                })
            }
            Ok(reply) if reply["type"] == "response" => Err(Failure::Refused(
                reply["record"]["error"]
                    .as_str()
                    .unwrap_or("the session refused the request")
                    .to_string(),
            )),
            Ok(reply) => Err(refusal(&reply)),
            Err(failure) => Err(failure),
        };
        viewer.pending.lock().unwrap().remove(&waiting);
        reply
    }

    /// The id of the yes/no question `session` on `machine` waits on, if
    /// any: read from a snapshot of its own.
    pub fn confirm_question(&self, machine: &str, session: &str) -> Option<String> {
        let watching = self.view(machine, session).ok()?;
        watching.snapshot["questions"]
            .as_array()?
            .iter()
            .find(|question| question["method"] == "confirm")?["id"]
            .as_str()
            .map(str::to_string)
    }

    /// Approve or deny the yes/no question `id` of `session` on `machine`,
    /// while it is the one the session waits on: what a notification's
    /// Approve and Deny do, never a later question the owner hasn't seen.
    pub fn approve(
        &self,
        machine: &str,
        session: &str,
        id: &str,
        confirmed: bool,
    ) -> Result<(), Failure> {
        if self.confirm_question(machine, session).as_deref() != Some(id) {
            return Err(Failure::Refused(
                "that question was answered or replaced; open the session".into(),
            ));
        }
        self.answer(machine, session, id, &json!({"confirmed": confirmed}))
    }

    /// Close `session` on `machine`: its agent stops, whoever else follows
    /// it (a close with undo would only let go of this client while a tab
    /// on a computer follows it).
    pub fn close(&self, machine: &str, session: &str) -> Result<(), Failure> {
        let link = self.link(machine)?;
        let sent = link
            .connection
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|peer| peer.relay.send(&wire::close(session)).is_ok());
        if sent {
            return Ok(());
        }
        let name = link.name.lock().unwrap().clone();
        Err(Failure::Unreachable(format!("{name} is not reachable")))
    }

    /// Answer `session`'s question `id` on `machine` with `answer`'s
    /// `value`, `confirmed` or `cancelled`.
    pub fn answer(
        &self,
        machine: &str,
        session: &str,
        id: &str,
        answer: &Value,
    ) -> Result<(), Failure> {
        let viewer = self.viewer(machine, session)?;
        let mut message = json!({"type": "answer", "session": session, "id": id});
        for field in ["value", "confirmed", "cancelled"] {
            if let Some(given) = answer.get(field) {
                message[field] = given.clone();
            }
        }
        let reply = viewer.ask(id, &message)?;
        match reply["type"].as_str() {
            Some("resolved") => Ok(()),
            _ => Err(refusal(&reply)),
        }
    }

    /// Keep `target` connected on a thread of its own.
    fn spawn(self: &Arc<Self>, id: String, name: String, target: Target) {
        let (wake, woken) = mpsc::channel();
        let link = Arc::new(Link {
            id,
            name: Mutex::new(name),
            target,
            seen: Mutex::new(Seen::new()),
            connection: Mutex::default(),
            pending: Pending::default(),
            wake: Mutex::new(Some(wake)),
            stopped: AtomicBool::new(false),
            itself: AtomicBool::new(false),
            answer_wait: ANSWER_DEADLINE,
            bot_start_wait: BOT_START_ANSWER_DEADLINE,
        });
        self.links.lock().unwrap().push(link.clone());
        let hub = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("hub-link".into())
            .spawn(move || keep(&hub, &link, &woken));
        if let Err(error) = spawned {
            eprintln!("hub: could not follow a machine: {error}");
        }
    }

    /// Connect to `target`: the connection past `hello`, and the server's.
    fn reach(&self, target: &Target) -> Result<(Connection, Value)> {
        match target {
            Target::This => {
                let socket = local::connect(&self.paths)?;
                let connection =
                    Connection::plain(local::relay_stream(socket), "this machine".into())?;
                let hello = plain::greet(&connection, HELLO_DEADLINE)?
                    .ok_or_else(|| anyhow!("this machine's server did not answer"))?;
                Ok((connection, hello))
            }
            Target::Ssh { destination, port } => pi_rpc::remote::ssh::connect(destination, *port),
            Target::Tailnet { host, port } => pi_rpc::remote::tailnet::connect(host, *port),
        }
    }
}

/// The machines of the list the hub follows, by fingerprint: their id,
/// name and how to reach them; the first of two with one fingerprint.
fn wanted(machines: &[Value]) -> Vec<(String, String, Target)> {
    let mut wanted: Vec<(String, String, Target)> = Vec::new();
    for entry in machines {
        if entry["fingerprint"] == THIS_MACHINE {
            continue;
        }
        let (Some(target), Some(id)) = (Target::of(entry), entry["fingerprint"].as_str()) else {
            continue;
        };
        if wanted.iter().any(|(listed, _, _)| listed == id) {
            continue;
        }
        let name = entry["name"].as_str().unwrap_or(id).to_string();
        wanted.push((id.to_string(), name, target));
    }
    wanted
}

/// The fields of an assignment run a phone may see, when `run` is well formed:
/// its state, session and availability, and why it was not delivered or its
/// session can't come back; `activity` only when it names one.
fn run_summary(run: &Value) -> Option<serde_json::Map<String, Value>> {
    let session = match run.get("sessionId")? {
        Value::Null => None,
        Value::String(id) if wire::saved_id(id) => Some(id),
        _ => return None,
    };
    let available = run["sessionAvailable"].as_bool()?;
    let state = run["state"].as_str()?;
    let well_formed = match state {
        "queued" => session.is_none(),
        "notDelivered" => run["reason"].is_string(),
        "unconfirmed" | "delivered" => session.is_some(),
        _ => false,
    };
    if !well_formed || (available && session.is_none()) {
        return None;
    }
    let mut summary = serde_json::Map::new();
    summary.insert("state".into(), json!(state));
    summary.insert("sessionId".into(), json!(session));
    summary.insert("sessionAvailable".into(), json!(available));
    for field in ["reason", "unavailableReason"] {
        if let Some(reason) = run.get(field) {
            summary.insert(field.into(), json!(reason.as_str()?));
        }
    }
    if let Some(activity) = run["activity"].as_str().and_then(Activity::parse) {
        summary.insert("activity".into(), json!(activity.as_str()));
    }
    Some(summary)
}

fn parse_bot_assignment_reply(
    record: &Value,
    bot: &str,
    assignment: &str,
) -> Result<wire::BotAssignmentReply, Failure> {
    let reply: wire::BotAssignmentReply =
        serde_json::from_value(record.clone()).map_err(|_| bad_bot_reply())?;
    if !reply.valid_for(bot) || reply.assignment_id != assignment {
        return Err(bad_bot_reply());
    }
    Ok(reply)
}

fn bad_bot_reply() -> Failure {
    Failure::Unreachable("the machine did not confirm the private bot request".into())
}

/// The refusal in `reply`, an `error`.
fn refusal(reply: &Value) -> Failure {
    Failure::Refused(
        reply["message"]
            .as_str()
            .or_else(|| reply["reason"].as_str())
            .unwrap_or("refused")
            .to_string(),
    )
}

/// How a session's machine reads paths: by the system its `hello` names
/// ([`Seen::os`]), never by how one of its folders is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rules {
    /// Windows: `\` and `/` separate, letters compare in any case, and a
    /// name Windows reads as another file is refused ([`windows_name`]).
    Windows,
    /// Any other system: only `/` separates, letters compare as written.
    Unix,
    /// A server that doesn't say: the stricter of both, `\` and `/`
    /// separating, Windows' names refused, letters compared as written.
    Unknown,
}

impl Rules {
    fn of(os: Option<&str>) -> Self {
        match os {
            Some("windows") => Self::Windows,
            Some(_) => Self::Unix,
            None => Self::Unknown,
        }
    }

    /// Whether paths in the folder `cwd` are written with `\` between
    /// names: on Windows, and on a system not said unless `cwd` starts
    /// with `/`, the one separator every system reads.
    fn backslashed(self, cwd: &str) -> bool {
        match self {
            Self::Windows => true,
            Self::Unix => false,
            Self::Unknown => !cwd.starts_with('/'),
        }
    }
}

/// Where an absolute path starts, as its machine reads it ([`rooted`]).
#[derive(Debug)]
enum Root<'a> {
    /// `/`, on Unix.
    Slash,
    /// A drive (`C:`): `C:\`, or verbatim, `\\?\C:\`.
    Drive(&'a str),
    /// A share (server, share): `\\server\share\`, or verbatim,
    /// `\\?\UNC\server\share\`.
    Share(&'a str, &'a str),
    /// Any other start with two separators (`\\.\…`, `\\?\Volume{…}\…`):
    /// the same as nothing else, so only a path relative to a folder there
    /// is read.
    Device,
}

/// The absolute path `path` as `rules` read it: where it starts, and the
/// rest of it; none when it isn't absolute there (relative, rooted without
/// a drive, or relative to a drive's current folder: `C:`, `C:x`). On
/// Windows either separator may be written anywhere, the browse answer's
/// `/` included (`//?/UNC/server/share/…`); on a system not said, a Windows
/// path or one from `/`.
fn rooted(rules: Rules, path: &str) -> Option<(Root<'_>, &str)> {
    fn separator(c: char) -> bool {
        c == '/' || c == '\\'
    }
    /// `C:\…`: that drive, and what follows its root.
    fn drive(path: &str) -> Option<(Root<'_>, &str)> {
        let bytes = path.as_bytes();
        (bytes.first().is_some_and(u8::is_ascii_alphabetic)
            && bytes.get(1) == Some(&b':')
            && path[2..].starts_with(separator))
        .then(|| (Root::Drive(&path[..2]), &path[3..]))
    }
    /// `server\share\…`: that share, and what follows its root.
    fn share(path: &str) -> Option<(Root<'_>, &str)> {
        let (server, rest) = path.split_once(separator)?;
        let (share, rest) = rest.split_once(separator).unwrap_or((rest, ""));
        let named = |name: &str| !matches!(name, "" | "." | "..");
        (named(server) && named(share)).then_some((Root::Share(server, share), rest))
    }
    if rules == Rules::Unix {
        return path.strip_prefix('/').map(|rest| (Root::Slash, rest));
    }
    if let Some(found) = drive(path) {
        return Some(found);
    }
    let Some(after) = path
        .strip_prefix(separator)
        .and_then(|rest| rest.strip_prefix(separator))
    else {
        return path
            .strip_prefix('/')
            .filter(|_| rules == Rules::Unknown)
            .map(|rest| (Root::Slash, rest));
    };
    Some(match after.split_once(separator) {
        Some(("?", verbatim)) => drive(verbatim)
            .or_else(|| {
                let (unc, rest) = verbatim.split_once(separator)?;
                share(rest).filter(|_| unc.eq_ignore_ascii_case("UNC"))
            })
            .unwrap_or((Root::Device, verbatim)),
        Some((".", device)) => (Root::Device, device),
        _ => share(after).unwrap_or((Root::Device, after)),
    })
}

/// The file `path` names in the session folder `cwd`, written as `cwd`'s
/// machine writes paths, or why it is refused: `path` relative to the
/// folder, or absolute inside it in any spelling of it the machine reads as
/// it ([`rooted`]: on Windows any letter case, `\` or `/`, and a drive or
/// share written verbatim as the same), judged by its text alone before
/// any machine is asked, by the machine's [`Rules`]; a folder that isn't
/// absolute there has no file. `.` and `..` are resolved, and nothing may
/// leave the folder; what is named is always `cwd` as listed with the
/// names inside it. On Windows, and on a system not said, both `\` and `/`
/// separate, another drive or share, a `\\.\` path, a path rooted without a
/// drive and a drive-relative one (`C:x`) are refused, and so is a name
/// Windows reads as another file ([`windows_name`]).
fn session_file(rules: Rules, cwd: &str, path: &str) -> Result<String, &'static str> {
    let (root, inside) = rooted(rules, cwd).ok_or(NO_FOLDER)?;
    let windows = rules != Rules::Unix;
    let separator = move |c: char| c == '/' || (windows && c == '\\');
    let same = |a: &str, b: &str| {
        if rules == Rules::Windows {
            a.to_lowercase() == b.to_lowercase()
        } else {
            a == b
        }
    };
    let folder = resolved(inside.split(separator));
    let (start, asked) = match rooted(rules, path) {
        Some((from, asked)) => {
            let within = match (from, &root) {
                (Root::Slash, Root::Slash) => true,
                (Root::Drive(a), Root::Drive(b)) => same(a, b),
                (Root::Share(a, x), Root::Share(b, y)) => same(a, b) && same(x, y),
                _ => false,
            };
            if !within {
                return Err(OUTSIDE);
            }
            (Vec::new(), asked)
        }
        // Rooted without a drive, or relative to a drive's current folder.
        None if windows
            && (path.starts_with(separator)
                || (path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                    && path.as_bytes().get(1) == Some(&b':'))) =>
        {
            return Err(OUTSIDE);
        }
        None => (folder.clone(), path),
    };
    let parts: Vec<&str> = asked.split(separator).collect();
    if windows
        && parts
            .iter()
            .any(|part| !matches!(*part, "" | "." | "..") && !windows_name(part))
    {
        return Err(NOT_A_NAME);
    }
    let whole = resolved(start.into_iter().chain(parts));
    if whole.len() < folder.len() || !folder.iter().zip(&whole).all(|(a, b)| same(a, b)) {
        return Err(OUTSIDE);
    }
    let rest = &whole[folder.len()..];
    if rest.is_empty() {
        return Ok(cwd.to_string());
    }
    let joint = if rules.backslashed(cwd) { "\\" } else { "/" };
    Ok(format!(
        "{}{joint}{}",
        cwd.trim_end_matches(separator),
        rest.join(joint)
    ))
}

/// `parts` of a path with `.` and empty parts left out and each `..`
/// taking off the part before it.
fn resolved<'a>(parts: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut whole = Vec::new();
    for part in parts {
        match part {
            "" | "." => {}
            ".." => {
                whole.pop();
            }
            part => whole.push(part),
        }
    }
    whole
}

/// Whether Windows reads `name` as the file of that name: not an alternate
/// data stream (`name:stream`), no trailing dot or space (which it drops,
/// so `.. ` is `..`), and no device (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`9`,
/// `LPT0`-`9`, `CONIN$`, `CONOUT$`, in any case, with any extension).
fn windows_name(name: &str) -> bool {
    if name.contains(':') || name.ends_with(['.', ' ']) {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let numbered = |kind: &str| {
        stem.strip_prefix(kind).is_some_and(|number| {
            let mut digits = number.chars();
            matches!(
                (digits.next(), digits.next()),
                (Some('0'..='9' | '¹' | '²' | '³'), None)
            )
        })
    };
    !(matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered("COM")
        || numbered("LPT"))
}

/// The text of what an `fs_read` read of a file, `truncated` when the
/// limit cut it: UTF-8 without NUL, else not text; the character the limit
/// split is left out.
fn file_text(data: Vec<u8>, truncated: bool) -> Result<String, Failure> {
    let not_text = || Failure::Refused(NOT_TEXT.into());
    if data.contains(&0) {
        return Err(not_text());
    }
    match String::from_utf8(data) {
        Ok(text) => Ok(text),
        // Only the last character, split by the limit, is incomplete.
        Err(error) if truncated && error.utf8_error().error_len().is_none() => {
            let end = error.utf8_error().valid_up_to();
            let mut data = error.into_bytes();
            data.truncate(end);
            String::from_utf8(data).map_err(|_| not_text())
        }
        Err(_) => Err(not_text()),
    }
}

/// A `git_read`'s `reply` as the phone gets it: the `git`, its own fields
/// only, or the server's refusal (a server before `git_read` refuses it as
/// a type it doesn't know).
fn git_answer(reply: &Value) -> Result<Value, Failure> {
    match wire::parse_git(reply) {
        Some(read) => Ok(wire::git(reply["id"].as_str().unwrap_or_default(), &read)),
        None => Err(refusal(reply)),
    }
}

/// Keep `link` connected until it is stopped or the hub is gone.
fn keep(hub: &Weak<Hub>, link: &Arc<Link>, woken: &mpsc::Receiver<()>) {
    let mut delay = FIRST_RETRY;
    loop {
        let Some(strong) = hub.upgrade() else {
            return;
        };
        if link.stopped.load(Ordering::SeqCst) {
            return;
        }
        let reached = strong.reach(&link.target);
        let instance = strong.instance.clone();
        drop(strong);
        match reached {
            Ok((connection, hello)) => {
                if link.target != Target::This && hello["instance"] == instance.as_str() {
                    // This server, listed by another of its addresses.
                    link.itself.store(true, Ordering::SeqCst);
                    if let Some(hub) = hub.upgrade() {
                        hub.changed();
                    }
                    return;
                }
                let incoming = connection.incoming();
                let _ = connection.send(&json!({"type": "list"}));
                let os = match link.target {
                    Target::This => Some(std::env::consts::OS.to_string()),
                    _ => plain::server_os(&hello).map(str::to_string),
                };
                *link.connection.lock().unwrap() = Some(Peer::new(connection, &hello));
                if link.stopped.load(Ordering::SeqCst) {
                    link.connection.lock().unwrap().take();
                    return;
                }
                link.seen.lock().unwrap().connected(now_ms(), os);
                notify(hub);
                let since = Instant::now();
                while let Ok(message) = incoming.recv_blocking() {
                    heard(hub, link, &message);
                }
                link.connection.lock().unwrap().take();
                link.pending.lock().unwrap().clear();
                if since.elapsed() >= LAST_RETRY {
                    // It held a while: try again soon.
                    delay = FIRST_RETRY;
                }
            }
            Err(error) => {
                let name = link.name.lock().unwrap().clone();
                eprintln!("hub: could not reach {}: {error:#}", name);
            }
        }
        link.seen.lock().unwrap().lost(now_ms());
        notify(hub);
        // Stopped: its sender is gone, which ends the wait at once.
        if !matches!(
            woken.recv_timeout(delay),
            Err(mpsc::RecvTimeoutError::Timeout)
        ) {
            return;
        }
        delay = (delay * 2).min(LAST_RETRY);
    }
}

fn notify(hub: &Weak<Hub>) {
    if let Some(hub) = hub.upgrade() {
        hub.changed();
    }
}

/// Take `message` from `link`'s server: its sessions, or an answer.
fn heard(hub: &Weak<Hub>, link: &Link, message: &Value) {
    if message["type"] == "sessions" {
        link.seen
            .lock()
            .unwrap()
            .listed(wire::parse_sessions(message));
        notify(hub);
        return;
    }
    if let Some(id) = message["id"].as_str()
        && let Some(waiter) = link.pending.lock().unwrap().remove(id)
    {
        let _ = waiter.send(message.clone());
    }
}

/// What a phone viewing a session gets: its snapshot, then its records
/// (`event`, `resolved`, `detached`) until the attachment ends.
pub struct Watching {
    pub viewer: Arc<Viewer>,
    pub snapshot: Value,
    pub records: mpsc::Receiver<Value>,
    behind: Arc<AtomicBool>,
}

impl Watching {
    /// Whether `records` ended because the phone fell [`VIEW_BACKLOG`]
    /// records behind.
    pub fn fell_behind(&self) -> bool {
        self.behind.load(Ordering::SeqCst)
    }
}

/// One attachment of the phone to one session; dropping it detaches.
pub struct Viewer {
    machine: String,
    session: String,
    connection: Connection,
    pending: Pending,
    counter: AtomicU64,
}

impl Viewer {
    /// Send `message`, answered by a message with `id`, and wait for it.
    fn ask(&self, id: &str, message: &Value) -> Result<Value, Failure> {
        let (answer, answered) = mpsc::channel();
        self.pending.lock().unwrap().insert(id.to_string(), answer);
        let reply = match self.connection.send(message) {
            Ok(()) => answered.recv_timeout(ANSWER_DEADLINE).ok(),
            Err(_) => None,
        };
        self.pending.lock().unwrap().remove(id);
        reply.ok_or_else(|| Failure::Unreachable("the machine did not answer".into()))
    }
}

/// Pass what a viewer's server sends: answers to whoever waits for them,
/// and `session`'s own messages to `records`, until the connection ends.
/// With `records` full, it lets them go and says the phone is `behind`.
fn dispatch(
    incoming: &async_channel::Receiver<Value>,
    pending: &Pending,
    session: &str,
    records: mpsc::SyncSender<Value>,
    behind: &AtomicBool,
) {
    let mut records = Some(records);
    while let Ok(message) = incoming.recv_blocking() {
        let waiter = message["id"]
            .as_str()
            .and_then(|id| pending.lock().unwrap().remove(id));
        let kind = message["type"].as_str().unwrap_or_default();
        // The widget that answers a Desktop request goes to its asker.
        if kind == "event"
            && let Some((request, answer)) = desktop_answer(&message["record"])
            && let Some(waiter) = pending.lock().unwrap().remove(&desktop_key(&request))
        {
            let _ = waiter.send(answer);
            continue;
        }
        if let Some(waiter) = waiter {
            let _ = waiter.send(message.clone());
            // A question answered is news for the stream too.
            if kind != "resolved" {
                continue;
            }
        }
        let ours = message["session"] == session;
        let record = matches!(kind, "snapshot" | "event" | "resolved" | "detached")
            // Its attach refused: no `id`, its session.
            || kind == "error" && message.get("id").is_none();
        // Nobody reads them for a command's own attachment: dropped.
        if ours
            && record
            && let Some(sink) = &records
            && let Err(error) = sink.try_send(message)
        {
            if matches!(error, mpsc::TrySendError::Full(_)) {
                behind.store(true, Ordering::SeqCst);
            }
            records = None;
        }
    }
    pending.lock().unwrap().clear();
}

/// Where a Desktop request `request` waits for its answer among the
/// pending ids, apart from the relay's own message ids.
fn desktop_key(request: &str) -> String {
    format!("desktop\n{request}")
}

/// The `requestId` and inner answer a Desktop widget `record` carries.
fn desktop_answer(record: &Value) -> Option<(String, Value)> {
    if record["type"] != "extension_ui_request"
        || record["method"] != "setWidget"
        || record["widgetKey"] != pi_rpc::desktop_rpc::WIDGET_KEY
    {
        return None;
    }
    let line = record["widgetLines"].as_array()?.first()?.as_str()?;
    let answer: Value = serde_json::from_str(line).ok()?;
    let request = answer["requestId"].as_str()?.to_string();
    Some((request, answer))
}

/// This machine's name: its Tailscale machine name, else what `hostname`
/// says, without its domain.
fn host_name() -> String {
    let status = crate::tailnet::Tailscale::find().and_then(|tailscale| tailscale.status());
    named(
        status.as_ref().ok().and_then(|status| status.machine()),
        || {
            let mut command = std::process::Command::new("hostname");
            command.stdin(std::process::Stdio::null());
            pi_rpc::output_within(&mut command, Duration::from_secs(5))
                .filter(|(ok, _)| *ok)
                .and_then(|(_, out)| {
                    let name = out.trim().split('.').next()?.to_string();
                    (!name.is_empty()).then_some(name)
                })
        },
    )
}

/// `tailnet`, the Tailscale machine name, else what `hostname` reads.
fn named(tailnet: Option<&str>, hostname: impl FnOnce() -> Option<String>) -> String {
    tailnet
        .map(str::to_string)
        .or_else(hostname)
        .unwrap_or_else(|| "This machine".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use pi_rpc::remote::Stream;

    /// A machine's server the test plays, which `hub` reaches as machine
    /// `m` (`box`): it said `hello` (its system, `os`, read as [`keep`]
    /// reads another machine's), it lists `sessions`, and it answers
    /// each message with what `answer` gives (nothing for `None`). Every
    /// message it gets comes out of the receiver, in order.
    fn played(
        hello: &Value,
        sessions: Vec<SessionInfo>,
        answer: impl Fn(&Value) -> Option<Value> + Send + 'static,
    ) -> (Hub, mpsc::Receiver<Value>) {
        played_waiting(
            (ANSWER_DEADLINE, BOT_START_ANSWER_DEADLINE),
            hello,
            sessions,
            answer,
        )
    }

    /// [`played`], the hub waiting `waits` for its answers: to what the
    /// phone asks, and to a bot's start.
    fn played_waiting(
        (answer_wait, bot_start_wait): (Duration, Duration),
        hello: &Value,
        sessions: Vec<SessionInfo>,
        answer: impl Fn(&Value) -> Option<Value> + Send + 'static,
    ) -> (Hub, mpsc::Receiver<Value>) {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let socket = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let relay = Connection::plain(Stream::Tcp(socket), "box".into()).unwrap();
        let (served, _) = listener.accept().unwrap();
        let server = Connection::plain(Stream::Tcp(served), "hub".into()).unwrap();
        let (asked, questions) = mpsc::channel();
        std::thread::spawn(move || {
            let incoming = server.incoming();
            while let Ok(message) = incoming.recv_blocking() {
                let reply = answer(&message);
                if asked.send(message).is_err() {
                    return;
                }
                if let Some(reply) = reply {
                    let _ = server.send(&reply);
                }
            }
        });
        let link = Arc::new(Link {
            id: "m".into(),
            name: Mutex::new("box".into()),
            target: Target::Ssh {
                destination: "me@box".into(),
                port: None,
            },
            seen: Mutex::new(Seen::new()),
            connection: Mutex::default(),
            pending: Pending::default(),
            wake: Mutex::default(),
            stopped: AtomicBool::new(false),
            itself: AtomicBool::new(false),
            answer_wait,
            bot_start_wait,
        });
        link.seen
            .lock()
            .unwrap()
            .connected(1, plain::server_os(hello).map(str::to_string));
        link.seen.lock().unwrap().listed(sessions);
        let incoming = relay.incoming();
        *link.connection.lock().unwrap() = Some(Peer::new(relay, hello));
        // Its answers reach whoever waits for them, as `keep` passes them.
        let weak = Arc::downgrade(&link);
        std::thread::spawn(move || {
            while let Ok(message) = incoming.recv_blocking() {
                let Some(link) = weak.upgrade() else { return };
                heard(&Weak::new(), &link, &message);
            }
        });
        let hub = Hub {
            paths: Paths::in_dir(&std::env::temp_dir()),
            instance: "test".into(),
            name: OnceLock::new(),
            links: Mutex::new(vec![link]),
            watchers: Mutex::default(),
            viewers: Mutex::default(),
            counter: AtomicU64::new(0),
        };
        (hub, questions)
    }

    /// A server that reads its files (`"files": true`), with session `s1`
    /// in `cwd`, whose `fs_read` reads `data` of a file `len` bytes long,
    /// cut there when `truncated`; any other message is one it doesn't know.
    fn file_server(
        cwd: &str,
        data: &[u8],
        len: u64,
        truncated: bool,
    ) -> (Hub, mpsc::Receiver<Value>) {
        let file = wire::FsFile {
            len,
            modified: Some(1_765_000_000_000),
            data: data.to_vec(),
            truncated,
        };
        played(
            &json!({"type": "hello", "files": true}),
            vec![SessionInfo {
                cwd: Some(cwd.into()),
                ..SessionInfo::named("s1", "Notes")
            }],
            move |message| {
                Some(match message["type"].as_str() {
                    Some("fs_read") => wire::fs_read_result(message["id"].as_str()?, &file),
                    _ => wire::error(
                        message,
                        &format!("unknown message type {}", message["type"]),
                    ),
                })
            },
        )
    }

    /// The machine of `hub` says, in its `hello`, it runs `os`.
    fn runs(hub: &Hub, os: Option<&str>) {
        hub.links.lock().unwrap()[0]
            .seen
            .lock()
            .unwrap()
            .connected(2, os.map(String::from));
    }

    /// A session's file reaches the phone as a `file`, read through the
    /// machine's own `fs_read` (its first 256 KiB) at the path in the
    /// session's folder, written as that machine writes paths and shown
    /// with `/`; the fields are the ones the phone always got.
    #[test]
    fn a_session_file_is_read_through_fs_read_inside_its_folder() {
        for (os, cwd, asked, shown) in [
            (
                "linux",
                "/home/me/web",
                "/home/me/web/notes/a.md",
                "/home/me/web/notes/a.md",
            ),
            (
                "windows",
                r"C:\Users\me\web",
                r"C:\Users\me\web\notes\a.md",
                "C:/Users/me/web/notes/a.md",
            ),
        ] {
            let (hub, questions) = file_server(cwd, "hello ñ\n".as_bytes(), 9, false);
            runs(&hub, Some(os));
            assert_eq!(
                hub.read_file("m", "s1", "notes/a.md"),
                Ok(json!({"type": "file", "id": "web-file-1", "path": shown,
                    "size": 9, "text": "hello ñ\n", "truncated": false}))
            );
            assert_eq!(
                questions.recv().unwrap(),
                json!({"type": "fs_read", "id": "web-file-1", "path": asked, "limit": 262_144})
            );
        }
    }

    /// A path that leaves the session's folder, or that Windows would read
    /// as another file, is refused by its text before the machine is asked
    /// anything; the next read inside is the first thing it hears.
    #[test]
    fn a_path_out_of_the_session_folder_is_refused_before_the_machine_is_asked() {
        let unix = [
            "../outside.txt",
            "notes/../../outside.txt",
            "../web-2/c.txt",
            "/home/me/web-2/c.txt",
            "/home/me/web/../outside.txt",
            "/etc/passwd",
            "/",
        ];
        let (hub, questions) = file_server("/home/me/web", b"x", 1, false);
        runs(&hub, Some("linux"));
        for path in unix {
            assert_eq!(
                hub.read_file("m", "s1", path),
                Err(Failure::Refused(OUTSIDE.into())),
                "{path}"
            );
        }
        assert!(hub.read_file("m", "s1", "a.md").is_ok());
        assert_eq!(questions.recv().unwrap()["path"], "/home/me/web/a.md");

        let (hub, questions) = file_server(r"C:\Users\me\web", b"x", 1, false);
        runs(&hub, Some("windows"));
        for path in [
            r"..\outside.txt",
            r"D:\Users\me\web\a.md",
            r"\\server\share\a.md",
            r"\\?\C:\Users\me\web-2\a.md",
            r"\\.\pipe\x",
            "C:x",
        ] {
            assert_eq!(
                hub.read_file("m", "s1", path),
                Err(Failure::Refused(OUTSIDE.into())),
                "{path}"
            );
        }
        for path in ["a.md:secret", "a.md.", "a.md ", "CON", r"notes\nul.txt"] {
            assert_eq!(
                hub.read_file("m", "s1", path),
                Err(Failure::Refused(NOT_A_NAME.into())),
                "{path}"
            );
        }
        assert!(hub.read_file("m", "s1", "a.md").is_ok());
        assert_eq!(questions.recv().unwrap()["path"], r"C:\Users\me\web\a.md");
    }

    /// B1 (fails now): a Windows machine's folder written with `/` first keeps
    /// Windows rules, which its `hello` says it runs: `..\` can't climb out.
    #[test]
    fn a_windows_machines_folder_written_with_slashes_keeps_windows_rules() {
        for cwd in [
            "//server/share/web",
            "//?/C:/Users/me/web",
            "//./C:/Users/me/web",
        ] {
            let (hub, questions) = file_server(cwd, b"x", 1, false);
            hub.links.lock().unwrap()[0]
                .seen
                .lock()
                .unwrap()
                .connected(2, Some("windows".into()));
            for path in [
                r"..\outside.txt",
                r"notes\..\..\outside.txt",
                r"..\web-2\c.txt",
            ] {
                assert_eq!(
                    hub.read_file("m", "s1", path),
                    Err(Failure::Refused(OUTSIDE.into())),
                    "{cwd} {path}"
                );
            }
            assert!(hub.read_file("m", "s1", "a.md").is_ok(), "{cwd}");
            let asked = questions.recv().unwrap();
            assert!(asked["path"].as_str().unwrap().ends_with("a.md"), "{asked}");
        }
    }

    /// A machine that doesn't say its system gets the stricter reading:
    /// `\` separates as `/` does and `..` climbs under either, whatever its
    /// folder looks like; one that says it isn't Windows keeps `\` in names.
    #[test]
    fn a_machine_that_does_not_say_its_system_gets_the_stricter_reading() {
        for cwd in ["/home/me/web", "//server/share/web", "//?/C:/Users/me/web"] {
            let (hub, questions) = file_server(cwd, b"x", 1, false);
            for path in [
                r"..\outside.txt",
                r"notes\..\..\outside.txt",
                r"..\web-2\c.txt",
            ] {
                assert_eq!(
                    hub.read_file("m", "s1", path),
                    Err(Failure::Refused(OUTSIDE.into())),
                    "{cwd} {path}"
                );
            }
            assert_eq!(
                hub.read_file("m", "s1", r".. \outside.txt"),
                Err(Failure::Refused(NOT_A_NAME.into())),
                "{cwd}"
            );
            assert!(hub.read_file("m", "s1", r"notes\a.md").is_ok(), "{cwd}");
            assert_eq!(
                questions.recv().unwrap()["path"],
                format!("{cwd}/notes/a.md"),
                "{cwd}"
            );
        }
        let (hub, questions) = file_server("/home/me/web", b"x", 1, false);
        runs(&hub, Some("linux"));
        assert!(hub.read_file("m", "s1", r"..\x").is_ok());
        assert_eq!(questions.recv().unwrap()["path"], r"/home/me/web/..\x");
    }

    /// R3-003: the system a machine's `hello` names (`os`, which its server
    /// fills with `std::env::consts::OS`) is the one whose rules read its
    /// session's paths. `windows`: a drive folder and a share written with
    /// `/` read the Windows way (either separator, any letter case, `..\`
    /// climbing); none: the stricter reading (letters as written); `linux`:
    /// only `/` separates, a drive folder is no folder.
    #[test]
    fn the_system_a_machines_hello_names_reads_its_paths() {
        // What the machine is asked to read for `path` in the folder `cwd`,
        // its `hello` naming `os`, or why the hub refuses before asking.
        let asked = |os: Option<&str>, cwd: &str, path: &str| {
            let mut hello = json!({"type": "hello", "files": true});
            if let Some(os) = os {
                hello["os"] = json!(os);
            }
            let session = SessionInfo {
                cwd: Some(cwd.into()),
                ..SessionInfo::named("s1", "Notes")
            };
            let (hub, questions) = played(&hello, vec![session], |message| {
                let file = wire::FsFile {
                    len: 1,
                    modified: None,
                    data: b"x".to_vec(),
                    truncated: false,
                };
                Some(wire::fs_read_result(message["id"].as_str()?, &file))
            });
            hub.read_file("m", "s1", path)
                .map(|_| questions.recv().unwrap()["path"].clone())
        };
        let outside = Err(Failure::Refused(OUTSIDE.into()));
        let (drive, share) = (r"C:\Users\me\web", "//server/share/web");

        let windows = Some("windows");
        let a = Ok(json!(r"C:\Users\me\web\notes\a.md"));
        assert_eq!(asked(windows, drive, "notes/a.md"), a);
        assert_eq!(asked(windows, drive, r"c:/users/ME/web/notes\a.md"), a);
        assert_eq!(asked(windows, drive, r"..\outside.txt"), outside);
        let a = Ok(json!(r"//server/share/web\notes\a.md"));
        assert_eq!(asked(windows, share, r"notes\a.md"), a);
        assert_eq!(asked(windows, share, r"\\SERVER\Share\web\notes\a.md"), a);
        assert_eq!(asked(windows, share, r"..\outside.txt"), outside);

        let a = Ok(json!(r"C:\Users\me\web\notes\a.md"));
        assert_eq!(asked(None, drive, "notes/a.md"), a);
        assert_eq!(asked(None, drive, r"c:/users/ME/web/notes\a.md"), outside);
        assert_eq!(asked(None, drive, r"..\outside.txt"), outside);
        let a = Ok(json!("//server/share/web/notes/a.md"));
        assert_eq!(asked(None, share, r"notes\a.md"), a);
        assert_eq!(
            asked(None, share, r"\\SERVER\Share\web\notes\a.md"),
            outside
        );
        assert_eq!(asked(None, share, r"..\outside.txt"), outside);

        let linux = Some("linux");
        assert_eq!(
            asked(linux, drive, "notes/a.md"),
            Err(Failure::Refused(NO_FOLDER.into()))
        );
        // `\` is part of a name there: a file in the folder.
        assert_eq!(
            asked(linux, share, r"..\outside.txt"),
            Ok(json!(r"//server/share/web/..\outside.txt"))
        );
        assert_eq!(asked(linux, share, "//SERVER/share/web/a.md"), outside);
    }

    /// A folder its machine lists that isn't absolute there (`C:`, which is
    /// that drive's current folder, or a relative one) is no folder to read
    /// in: refused, and the machine is not asked.
    #[test]
    fn a_folder_that_is_not_absolute_is_no_folder_to_read_in() {
        for (os, cwd) in [
            (Some("windows"), "C:"),
            (Some("windows"), "C:web"),
            (Some("windows"), r"\Users\me\web"),
            (Some("windows"), "web"),
            (Some("linux"), "web"),
            (Some("linux"), r"C:\Users\me\web"),
            (None, "C:"),
            (None, r"\Users\me\web"),
            (None, "web"),
        ] {
            let (hub, questions) = file_server(cwd, b"x", 1, false);
            runs(&hub, os);
            for path in ["a.md", r"C:\a.md", "/a.md"] {
                assert_eq!(
                    hub.read_file("m", "s1", path),
                    Err(Failure::Refused(NO_FOLDER.into())),
                    "{os:?} {cwd} {path}"
                );
            }
            hub.links.lock().unwrap().clear();
            assert!(questions.recv().is_err(), "{os:?} {cwd}: it was asked");
        }
    }

    /// Item 1 on every OS: whatever the hub lets through, this system's
    /// `fs_read` reads inside the folder: never the file beside it nor a sibling's.
    /// R3-004: tested against reads that happened: the folder's own file,
    /// by its name and by its absolute path in the folder's own and `/`
    /// spellings, is let through and read.
    #[test]
    fn what_the_hub_lets_through_is_read_inside_the_folder_here() {
        let base = std::env::temp_dir().join(format!("gs-hub-inside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("web").join("notes")).unwrap();
        std::fs::create_dir_all(base.join("web-secrets")).unwrap();
        std::fs::write(base.join("web").join("a.md"), "inside").unwrap();
        std::fs::write(base.join("outside.txt"), "ESCAPED").unwrap();
        std::fs::write(base.join("web-secrets").join("secret.txt"), "ESCAPED").unwrap();
        let cwd = dunce::canonicalize(base.join("web")).unwrap();
        let cwd = cwd.to_str().unwrap();
        let mut asked: Vec<String> = [
            "..",
            "../outside.txt",
            r"..\outside.txt",
            "notes/../../outside.txt",
            r"notes\..\..\outside.txt",
            "../web-secrets/secret.txt",
            r"..\web-secrets\secret.txt",
            ".. /outside.txt",
            r".. \outside.txt",
            r"...\outside.txt",
            "..\t/outside.txt",
            "\u{FF0E}\u{FF0E}/outside.txt",
            "..\u{FF0F}outside.txt",
            "..\u{FF3C}outside.txt",
            "a.md:x",
            "a.md::$DATA",
            "NUL",
            "CON.txt",
            "",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        for root in [cwd.to_string(), cwd.replace('\\', "/"), cwd.to_uppercase()] {
            for tail in [
                "/../outside.txt",
                r"\..\outside.txt",
                "-secrets/secret.txt",
                r"-secrets\secret.txt",
            ] {
                asked.push(format!("{root}{tail}"));
            }
            asked.push(format!(r"\\?\{root}\..\outside.txt"));
            asked.push(format!("//?/{root}/../outside.txt"));
        }
        let inside = [
            "a.md".to_string(),
            format!("{cwd}{}a.md", std::path::MAIN_SEPARATOR),
            format!("{}/a.md", cwd.replace('\\', "/")),
        ];
        asked.extend(inside.iter().cloned());
        let mut read_inside = Vec::new();
        for path in &asked {
            if let Ok(file) = session_file(Rules::of(Some(std::env::consts::OS)), cwd, path)
                && let Ok(read) = crate::files::read(&file, 64)
            {
                assert_ne!(read.data, b"ESCAPED", "{path:?} read {file:?}");
                if read.data == b"inside" {
                    read_inside.push(path);
                }
            }
        }
        for path in &inside {
            assert!(
                read_inside.contains(&path),
                "{path:?} was not read: {read_inside:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A small deterministic generator of paths for the probes below.
    struct Spellings(u64);

    impl Spellings {
        fn below(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % n as u64) as usize
        }

        /// Up to six of `names` after one of `starts` (or none), separated
        /// in every way either system might read.
        fn path(&mut self, starts: &[&str], names: &[&str]) -> String {
            const SEPARATORS: [&str; 6] = ["/", "\\", "//", "\\\\", "/\\", "\\/"];
            let mut path = match self.below(3) {
                0 => String::new(),
                _ => starts[self.below(starts.len())].to_string(),
            };
            for i in 0..self.below(7) {
                if i > 0 || !path.is_empty() {
                    path.push_str(SEPARATORS[self.below(SEPARATORS.len())]);
                }
                path.push_str(names[self.below(names.len())]);
            }
            path
        }
    }

    /// Whether `sent` is `cwd` as listed, or `cwd` and names of `path` that
    /// `rules`' system reads as names in it: no separator, `.` or `..`, and
    /// on Windows (or a system not said) no name Windows reads as another
    /// file.
    fn folder_and_names(rules: Rules, cwd: &str, path: &str, sent: &str) -> bool {
        let windows = rules != Rules::Unix;
        let separator = |c: char| c == '/' || (windows && c == '\\');
        if sent == cwd {
            return true;
        }
        let joint = if rules.backslashed(cwd) { '\\' } else { '/' };
        let Some(names) = sent
            .strip_prefix(cwd.trim_end_matches(separator))
            .and_then(|rest| rest.strip_prefix(joint))
        else {
            return false;
        };
        let asked: Vec<&str> = path.split(separator).collect();
        names.split(joint).all(|name| {
            !matches!(name, "" | "." | "..")
                && !name.contains(separator)
                && (!windows || windows_name(name))
                && asked.contains(&name)
        })
    }

    /// Whatever spelling the phone sends, by every system's rules, the
    /// machine is asked for the folder as listed and plain names inside it;
    /// and a machine that doesn't say its system gets no more through than a
    /// Windows one for a folder Windows reads as absolute. (The P35
    /// verifier's probe.)
    #[test]
    fn what_the_machine_is_asked_for_is_the_folder_and_plain_names() {
        let folders = [
            "/home/me/web",
            "/home/me/web/",
            "/",
            "//web",
            r"C:\Users\me\web",
            "C:/Users/me/web",
            r"C:\",
            r"\\?\C:\Users\me\web",
            "//?/C:/Users/me/web",
            r"\\.\C:\Users\me\web",
            "//./C:/Users/me/web",
            r"\\server\share\web",
            "//server/share/web",
            r"\\?\UNC\server\share\web",
            "//?/UNC/server/share/web",
            r"\/?/C:/Users/me/web",
            r"/\server\share\web",
        ];
        let mut starts = folders.to_vec();
        starts.extend([
            "/home/me",
            "/home/me/web-2",
            "/HOME/me/web",
            "/web/../web",
            "C:",
            "c:",
            r"D:\",
            r"C:\Users\me",
            r"c:\USERS\me\WEB",
            r"\\?\c:\users\me\web",
            r"\\?\C:\Users\me\web-2",
            r"\??\C:\Users\me\web",
            r"\\?\GLOBALROOT\??\C:\Users\me\web",
            r"\\localhost\C$\Users\me\web",
            r"\\?\UNC\localhost\C$\Users\me\web",
            r"\\server\other\web",
            r"\\SERVER\Share\WEB",
            r"\",
            "//",
            r"\\?\",
            r"\\.\",
        ]);
        let names = [
            "",
            ".",
            "..",
            "...",
            ".. ",
            "..\t",
            "a.md",
            "notes",
            "web",
            "WEB",
            "web.",
            "web ",
            "web-2",
            "me",
            "outside.txt",
            "CON",
            "nul.txt",
            "COM\u{b9}",
            "CONIN$",
            "a.md:x",
            "a.md::$DATA",
            "C:",
            "D:",
            "?",
            "UNC",
            "GLOBALROOT",
            "C$",
            "server",
            "share",
            "\u{FF0E}\u{FF0E}",
            "\u{FF23}:",
            "WEB~1",
            "\0",
        ];
        let mut spellings = Spellings(0x9E37_79B9_7F4A_7C15);
        for _ in 0..15_000 {
            let path = spellings.path(&starts, &names);
            for cwd in folders {
                let read = |rules| session_file(rules, cwd, &path);
                for rules in [Rules::Windows, Rules::Unix, Rules::Unknown] {
                    if let Ok(sent) = read(rules) {
                        assert!(
                            folder_and_names(rules, cwd, &path, &sent),
                            "{rules:?} {cwd:?} {path:?} sent {sent:?}"
                        );
                    }
                }
                if read(Rules::Unknown).is_ok() && read(Rules::Windows) != Err(NO_FOLDER) {
                    assert!(read(Rules::Windows).is_ok(), "{cwd:?} {path:?}");
                }
            }
        }
    }

    /// B1 on this system's own files: a Windows machine's folder written
    /// verbatim or as a device, with `/` or `\`, lets nothing climb out,
    /// although Windows itself reads `//?/…/../` above the folder. (The P35
    /// verifier's probe.)
    #[cfg(windows)]
    #[test]
    fn a_verbatim_or_device_folder_reads_nothing_above_it_here() {
        let base = std::env::temp_dir().join(format!("gs-hub-verbatim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("web").join("notes")).unwrap();
        std::fs::write(base.join("web").join("a.md"), "inside").unwrap();
        std::fs::write(base.join("outside.txt"), "ESCAPED").unwrap();
        let web = dunce::canonicalize(base.join("web")).unwrap();
        let web = web.to_str().unwrap();
        let slashed = web.replace('\\', "/");
        let above = format!("//?/{slashed}/../outside.txt");
        assert_eq!(crate::files::read(&above, 64).unwrap().data, b"ESCAPED");
        let climbs = [
            r"..\outside.txt".to_string(),
            "..//outside.txt".to_string(),
            r"notes\..\..\outside.txt".to_string(),
            r"notes/..\../outside.txt".to_string(),
            above,
            format!(r"\\.\{web}\..\outside.txt"),
            format!(r"{web}\..\outside.txt"),
        ];
        for cwd in [
            format!("//?/{slashed}"),
            format!("//./{slashed}"),
            format!(r"\\?\{web}"),
            format!(r"\\.\{web}"),
            format!(r"\/?/{slashed}"),
        ] {
            for path in &climbs {
                assert_eq!(
                    session_file(Rules::Windows, &cwd, path),
                    Err(OUTSIDE),
                    "{cwd} {path}"
                );
            }
            let inside = session_file(Rules::Windows, &cwd, r"notes\..\a.md").unwrap();
            assert_eq!(
                crate::files::read(&inside, 64).unwrap().data,
                b"inside",
                "{cwd}"
            );
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    /// R3-001: a file inside the folder is read in every form the phone may
    /// send: its path in the folder (what Files sends: the listed names
    /// joined with `/`), or an absolute path inside it in any spelling its
    /// machine reads as that folder, the browse answer's (`/` between
    /// names, a UNC or verbatim folder as `//?/UNC/…` or `//?/C:/…`)
    /// included. On Windows letters compare in any case, `\` is `/`, and a
    /// drive or share written verbatim (`\\?\C:\`, `\\?\UNC\server\share\`)
    /// is that drive or share; on Unix a path compares as written. What is
    /// read is always the folder as listed with the names inside it; nothing
    /// outside it is let through.
    #[test]
    fn a_file_inside_is_read_in_every_spelling_of_its_folder() {
        let drive = [
            r"C:\Users\me\web",
            "C:/Users/me/web",
            r"c:\USERS\me\WEB",
            r"\\?\C:\Users\me\web",
            "//?/C:/Users/me/web",
            r"\\?\c:\users\me\web",
        ];
        let drive_outside = [
            "C:/Users/me/web-2/a.md",
            "C:/Users/me/a.md",
            "//?/C:/Users/me/web/../web-2/a.md",
            r"\\?\D:\Users\me\web\a.md",
            r"\\.\C:\Users\me\web\a.md",
            "//./C:/Users/me/web/a.md",
            "//server/share/web/a.md",
            "//?/UNC/server/share/web/a.md",
            "/Users/me/web/a.md",
        ];
        let share = [
            r"\\server\share\web",
            "//server/share/web",
            r"\\SERVER\Share\WEB",
            r"\\?\UNC\server\share\web",
            "//?/UNC/server/share/web",
            "//?/unc/Server/share/web",
        ];
        let share_outside = [
            "//server/other/web/a.md",
            "//other/share/web/a.md",
            "//server/share/a.md",
            "//?/UNC/server/share/web-2/a.md",
            r"\\.\UNC\server\share\web\a.md",
            "C:/Users/me/web/a.md",
            "/server/share/web/a.md",
        ];
        // On Windows: the folder as its machine lists it, and the spellings
        // of that folder a path may start with.
        for (cwd, spellings, outside) in [
            (r"C:\Users\me\web", &drive, &drive_outside[..]),
            (r"\\?\C:\Users\me\web", &drive, &drive_outside),
            ("//?/C:/Users/me/web", &drive, &drive_outside),
            (r"\\?\UNC\server\share\web", &share, &share_outside),
            (r"\\server\share\web", &share, &share_outside),
        ] {
            let (hub, questions) = file_server(cwd, b"x", 1, false);
            runs(&hub, Some("windows"));
            let named = format!(r"{cwd}\notes\a.md");
            let shown = named.replace('\\', "/");
            let mut asked = vec!["notes/a.md".to_string()];
            for root in spellings {
                asked.push(format!("{root}/notes/a.md"));
                asked.push(format!(r"{root}\notes\a.md"));
                asked.push(format!("{root}/../web/notes/./a.md"));
            }
            for path in &asked {
                let read = hub.read_file("m", "s1", path);
                assert_eq!(
                    read.as_ref().map(|file| &file["path"]),
                    Ok(&json!(shown)),
                    "{cwd} {path}"
                );
                assert_eq!(questions.recv().unwrap()["path"], named, "{cwd} {path}");
            }
            for path in outside {
                assert_eq!(
                    hub.read_file("m", "s1", path),
                    Err(Failure::Refused(OUTSIDE.into())),
                    "{cwd} {path}"
                );
            }
        }
        // A device folder (`\\.\`): only a path relative to it.
        let (hub, questions) = file_server("//./C:/Users/me/web", b"x", 1, false);
        runs(&hub, Some("windows"));
        for path in ["//./C:/Users/me/web/a.md", "C:/Users/me/web/a.md"] {
            assert_eq!(
                hub.read_file("m", "s1", path),
                Err(Failure::Refused(OUTSIDE.into())),
                "{path}"
            );
        }
        assert!(hub.read_file("m", "s1", "a.md").is_ok());
        assert_eq!(
            questions.recv().unwrap()["path"],
            r"//./C:/Users/me/web\a.md"
        );

        // On Unix: as written, the browse answer's spelling being the
        // folder's own.
        let (hub, questions) = file_server("/home/me/web", b"x", 1, false);
        runs(&hub, Some("linux"));
        for path in [
            "notes/a.md",
            "/home/me/web/notes/a.md",
            "//home/me/web/notes/a.md",
            "/home/me/./web/../web/notes/a.md",
        ] {
            assert!(hub.read_file("m", "s1", path).is_ok(), "{path}");
            assert_eq!(
                questions.recv().unwrap()["path"],
                "/home/me/web/notes/a.md",
                "{path}"
            );
        }
        for path in [
            "/home/me/Web/notes/a.md",
            "/HOME/me/web/notes/a.md",
            "/home/me/web-2/notes/a.md",
        ] {
            assert_eq!(
                hub.read_file("m", "s1", path),
                Err(Failure::Refused(OUTSIDE.into())),
                "{path}"
            );
        }
    }

    /// Where a path names a file, by its text alone and as the session's
    /// machine writes paths: relative to the folder or absolute inside it,
    /// `.` and `..` resolved; on Windows (as its machine says) either
    /// separator, any letter case, a drive written verbatim (`\\?\C:\`) as
    /// that drive, and never another drive or share, a `\\.\` path, a path
    /// rooted without a drive, a drive-relative one, a stream
    /// (`name:stream`), a name ending in a dot or a space, or a device name.
    #[test]
    fn a_path_names_a_file_of_the_session_folder_by_its_text_alone() {
        let unix = "/home/me/web";
        let a = "/home/me/web/notes/a.md";
        for (path, named) in [
            ("notes/a.md", a),
            ("notes/../notes/./a.md", a),
            ("./notes//a.md", a),
            ("/home/me/web/notes/a.md", a),
            ("/home/me/web/../web/notes/a.md", a),
            // A backslash is part of a name here.
            (r"notes\a.md", r"/home/me/web/notes\a.md"),
            // The folder itself, which the machine says is no file.
            (".", unix),
            ("/home/me/web/", unix),
        ] {
            assert_eq!(
                session_file(Rules::Unix, unix, path),
                Ok(named.to_string()),
                "{path}"
            );
        }
        for path in [
            "..",
            "../outside.txt",
            "notes/../../outside.txt",
            "../web-2/c.txt",
            "/home/me/web-2/c.txt",
            "/home/me/web/../outside.txt",
            "/home/me",
            "/etc/passwd",
            "/",
            // Letters compare as written.
            "/home/me/Web/a.md",
        ] {
            assert_eq!(
                session_file(Rules::Unix, unix, path),
                Err(OUTSIDE),
                "{path}"
            );
        }
        // A session at the root covers everything.
        assert_eq!(
            session_file(Rules::Unix, "/", "../etc/hosts"),
            Ok("/etc/hosts".into())
        );
        assert_eq!(
            session_file(Rules::Unix, "/", "/etc/hosts"),
            Ok("/etc/hosts".into())
        );

        let windows = r"C:\Users\me\web";
        let a = r"C:\Users\me\web\notes\a.md";
        for (path, named) in [
            ("notes/a.md", a),
            (r"notes\a.md", a),
            (r"notes\..\notes\.\a.md", a),
            ("C:/Users/me/web/notes/a.md", a),
            (r"c:\users\ME\web\notes\a.md", a),
            (r"C:\Users\me\web\..\web\notes\a.md", a),
            (r"\\?\C:\Users\me\web\notes\a.md", a),
            ("//?/c:/users/me/web/notes/a.md", a),
            (".", windows),
        ] {
            assert_eq!(
                session_file(Rules::Windows, windows, path),
                Ok(named.to_string()),
                "{path}"
            );
        }
        for path in [
            "..",
            r"..\outside.txt",
            r"notes\..\..\outside.txt",
            "../web-2/c.txt",
            r"C:\Users\me\web-2\c.txt",
            r"C:\Windows\win.ini",
            r"C:\",
            // Another drive.
            r"D:\Users\me\web\a.md",
            "d:/Users/me/web/a.md",
            // Drive-relative: that drive's current folder, wherever it is.
            "C:",
            "C:x",
            r"D:notes\a.md",
            // Rooted without a drive.
            r"\Users\me\web\a.md",
            "/Users/me/web/a.md",
            // UNC, verbatim and device forms, with either separator.
            r"\\server\share\a.md",
            "//server/share/a.md",
            r"\/server/share/a.md",
            r"/\server\share\a.md",
            r"\\?\C:\Users\me\web-2\a.md",
            r"\\?\D:\Users\me\web\a.md",
            r"\\?\UNC\server\share\a.md",
            r"\\.\pipe\x",
            r"\\.\C:\Users\me\web\a.md",
        ] {
            assert_eq!(
                session_file(Rules::Windows, windows, path),
                Err(OUTSIDE),
                "{path}"
            );
        }
        for path in [
            // Alternate data streams.
            "a.md:secret",
            "a.md::$DATA",
            r"notes:x\a.md",
            // Trailing dots and spaces, which Windows drops (`.. ` is `..`).
            "a.md.",
            "a.md ",
            r"notes.\a.md",
            r"notes \a.md",
            "...",
            r".. \outside.txt",
            " ",
            // Devices, any case, with an extension, in any folder.
            "CON",
            "con",
            "PRN",
            "aux .md",
            "nul.txt",
            r"notes\COM1",
            "LPT9.log",
            "com0",
            "CONIN$",
            "conout$",
            "COM¹",
            "lpt³.txt",
        ] {
            assert_eq!(
                session_file(Rules::Windows, windows, path),
                Err(NOT_A_NAME),
                "{path}"
            );
        }
        // Names that only look like those are names.
        for path in ["CONSOLE.md", "com10", "nul_.txt", "a.b.md", ".gitignore"] {
            assert!(
                session_file(Rules::Windows, windows, path).is_ok(),
                "{path}"
            );
        }

        // A UNC or verbatim folder: what is inside it, relative to it or
        // absolute in its own spelling.
        for cwd in [r"\\server\share\web", r"\\?\C:\Users\me\web"] {
            assert_eq!(
                session_file(Rules::Windows, cwd, "notes/a.md"),
                Ok(format!(r"{cwd}\notes\a.md")),
                "{cwd}"
            );
            assert_eq!(
                session_file(Rules::Windows, cwd, r"..\x"),
                Err(OUTSIDE),
                "{cwd}"
            );
            assert_eq!(
                session_file(Rules::Windows, cwd, &format!(r"{cwd}\a.md")),
                Ok(format!(r"{cwd}\a.md"))
            );
        }
        // A session at a drive's root covers that drive.
        assert_eq!(
            session_file(Rules::Windows, r"C:\", r"Windows\win.ini"),
            Ok(r"C:\Windows\win.ini".into())
        );
    }

    /// Only text crosses: UTF-8 without NUL in what was read; a file of
    /// exactly the limit comes whole, and the character the limit split is
    /// left out of a longer one.
    #[test]
    fn only_utf8_text_crosses_and_a_long_file_is_cut_at_a_character() {
        let limit = FILE_LIMIT as usize;
        let read = |data: &[u8], len: u64, truncated: bool| {
            let (hub, _questions) = file_server("/w", data, len, truncated);
            hub.read_file("m", "s1", "f.txt")
        };
        let not_text = Err(Failure::Refused(NOT_TEXT.into()));
        assert_eq!(read(b"text\0more", 9, false), not_text);
        assert_eq!(read(b"caf\xe9 ok", 7, false), not_text);
        // Cut inside a character only when the limit falls there.
        assert_eq!(read(b"ok \xc3", 4, false), not_text);

        // Exactly the limit: all of it.
        let full = "a".repeat(limit);
        let answer = read(full.as_bytes(), limit as u64, false).unwrap();
        assert_eq!(
            (
                &answer["size"],
                answer["text"].as_str().unwrap().len(),
                &answer["truncated"]
            ),
            (&json!(limit), limit, &json!(false))
        );
        // Past it: the first bytes, the ñ the limit split left out.
        let mut split = "a".repeat(limit - 1).into_bytes();
        split.push("ñ".as_bytes()[0]);
        let answer = read(&split, 300_000, true).unwrap();
        assert_eq!(
            (&answer["size"], &answer["text"], &answer["truncated"]),
            (&json!(300_000), &json!("a".repeat(limit - 1)), &json!(true))
        );
        // A NUL within what was read is binary, even when the file is long.
        let mut early = b"a\0".to_vec();
        early.resize(limit, b'a');
        assert_eq!(read(&early, 300_000, true), not_text);
        // More than was asked is never passed on.
        let more = "a".repeat(limit + 10);
        let answer = read(more.as_bytes(), (limit + 10) as u64, false).unwrap();
        assert_eq!(
            (answer["text"].as_str().unwrap().len(), &answer["truncated"]),
            (limit, &json!(true))
        );
    }

    /// R3-001: the real waits, pinned without waiting them out: a machine
    /// the hub follows (`Hub::spawn`) gives what the phone asks
    /// [`ANSWER_DEADLINE`] and a bot's start [`BOT_START_ANSWER_DEADLINE`]
    /// (which request takes which, the two timing tests below prove), and a
    /// start's outlasts its machine's own waits: for the bot's agent to boot
    /// (`host::BOT_START_DEADLINE`), then for it to take the prompt (`host`'s
    /// `FILE_DEADLINE`, 5 s, private there).
    #[test]
    fn a_followed_machine_waits_the_real_deadlines() {
        let hub = Arc::new(Hub {
            // Nothing there, so no server is reached.
            paths: Paths::in_dir(
                &std::env::temp_dir().join(format!("gs-hub-none-{}", std::process::id())),
            ),
            instance: "test".into(),
            name: OnceLock::new(),
            links: Mutex::default(),
            watchers: Mutex::default(),
            viewers: Mutex::default(),
            counter: AtomicU64::new(0),
        });
        hub.spawn(THIS.into(), String::new(), Target::This);
        let link = hub.links.lock().unwrap()[0].clone();
        link.stop();
        assert_eq!(
            (link.answer_wait, link.bot_start_wait),
            (ANSWER_DEADLINE, BOT_START_ANSWER_DEADLINE)
        );
        let prompt = Duration::from_secs(5);
        assert!(
            BOT_START_ANSWER_DEADLINE > crate::host::BOT_START_DEADLINE + prompt,
            "{BOT_START_ANSWER_DEADLINE:?}"
        );
    }

    /// The hub's two waits in these tests, standing for the real ones (30 s,
    /// and a little over the server's own minute for a bot's start), seconds
    /// apart so a loaded machine can't blur them.
    const USUAL: Duration = Duration::from_secs(1);
    const START: Duration = Duration::from_secs(3);

    /// A private bot's start waits for its agent to boot, longer than any
    /// other request: the phone gets the run the machine answers after the
    /// usual wait (half way to its own), not "not reachable"; and a start
    /// the machine never answers is "not reachable" once its own wait
    /// passed, not much later.
    #[test]
    fn a_bot_start_outlasts_a_slow_agent_boot() {
        let (hub, _questions) = played_waiting(
            (USUAL, START),
            &json!({"type": "hello", "botAssignmentRuns": true}),
            Vec::new(),
            move |message| {
                (message["type"] == "bot_assignment_start" && message["assignmentId"] == "a1").then(
                    || {
                        std::thread::sleep((USUAL + START) / 2);
                        json!({"type": "bot_assignment_run", "id": message["id"],
                            "botId": message["botId"], "assignmentId": message["assignmentId"],
                            "state": "delivered", "sessionId": "0123456789abcdef",
                            "sessionAvailable": true})
                    },
                )
            },
        );
        assert_eq!(
            hub.bot_assignment_run("m", "b1", "a1", true),
            Ok(json!({"machine": "m", "botId": "b1", "assignmentId": "a1",
                "state": "delivered", "sessionId": "0123456789abcdef",
                "sessionAvailable": true}))
        );
        let started = Instant::now();
        assert_eq!(
            hub.bot_assignment_run("m", "b1", "a2", true),
            Err(Failure::Unreachable("box is not reachable".into()))
        );
        let waited = started.elapsed();
        assert!(waited >= START && waited < START + USUAL * 2, "{waited:?}");
    }

    /// Every other request keeps the usual wait: a run's status the machine
    /// never answers is "not reachable" once that wait passed, long before
    /// a start's.
    #[test]
    fn other_requests_keep_the_usual_wait() {
        let (hub, _questions) = played_waiting(
            (USUAL, START),
            &json!({"type": "hello", "botAssignmentRuns": true}),
            Vec::new(),
            |_| None,
        );
        let started = Instant::now();
        assert_eq!(
            hub.bot_assignment_run("m", "b1", "a1", false),
            Err(Failure::Unreachable("box is not reachable".into()))
        );
        let waited = started.elapsed();
        assert!(waited >= USUAL && waited < START, "{waited:?}");
    }

    /// What the machine refuses, a session it doesn't list and a server too
    /// old to read files are said, never waited for; an older server is not
    /// even asked.
    #[test]
    fn a_refusal_a_session_not_listed_or_an_older_server_is_said_at_once() {
        let owner = "only this machine's owner may read its files";
        let session = || {
            vec![SessionInfo {
                cwd: Some("/w".into()),
                ..SessionInfo::named("s1", "Notes")
            }]
        };
        let (hub, _questions) = played(
            &json!({"type": "hello", "files": true}),
            session(),
            move |message| Some(wire::error(message, owner)),
        );
        assert_eq!(
            hub.read_file("m", "s1", "a.md"),
            Err(Failure::Refused(owner.into()))
        );
        assert_eq!(
            hub.read_file("m", "s2", "a.md"),
            Err(Failure::Refused(NO_SESSION.into()))
        );

        let (hub, questions) = played(
            &json!({"type": "hello", "closeUndo": true}),
            session(),
            |_| None,
        );
        let started = Instant::now();
        assert_eq!(
            hub.read_file("m", "s1", "a.md"),
            Err(Failure::Refused(NO_FILES.into()))
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        hub.links.lock().unwrap().clear();
        assert!(questions.recv().is_err(), "it was asked something");
    }

    /// R3-003: a missing file, a folder, a file that isn't regular (Unix)
    /// and one the account can't open reach the phone as the machine's
    /// `fs_read` words them, unchanged (`/api/file` answers it as a 200
    /// `{"error"}`): the full path, then why, in `fs_read`'s own words for a
    /// folder or a file that isn't regular, in the system's (its language,
    /// its error number) when it can't open one. Its answer carries only
    /// that text, so missing and unreadable can't be told apart without
    /// reading the system's words; the hub maps none of them.
    #[test]
    fn what_the_machine_says_of_a_file_it_cannot_read_reaches_the_phone_as_it_says_it() {
        let base = std::env::temp_dir().join(format!("gs-hub-unread-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("notes")).unwrap();
        std::fs::write(base.join("locked.md"), "x").unwrap();
        let cwd = dunce::canonicalize(&base).unwrap();
        let cwd = cwd.to_str().unwrap().to_string();
        // The machine answers as its server does: this system's `fs_read`.
        let (hub, _questions) = played(
            &json!({"type": "hello", "files": true}),
            vec![SessionInfo {
                cwd: Some(cwd.clone()),
                ..SessionInfo::named("s1", "Notes")
            }],
            |message| {
                let id = message["id"].as_str()?;
                let path = message["path"].as_str()?;
                Some(match crate::files::read(path, FILE_LIMIT) {
                    Ok(file) => wire::fs_read_result(id, &file),
                    Err(error) => json!({"type": "error", "id": id, "message": error}),
                })
            },
        );
        runs(&hub, Some(std::env::consts::OS));
        let joint = std::path::MAIN_SEPARATOR;
        let said = |name: &str| {
            let file = format!("{cwd}{joint}{name}");
            let why = crate::files::read(&file, FILE_LIMIT).unwrap_err();
            assert_eq!(
                hub.read_file("m", "s1", name),
                Err(Failure::Refused(why.clone())),
                "{name}"
            );
            (file, why)
        };
        let (file, why) = said("gone.md");
        assert!(
            why.starts_with(&format!("{file}: ")) && why.ends_with("(os error 2)"),
            "{why}"
        );
        let (file, why) = said("notes");
        assert_eq!(why, format!("{file} is a folder, not a file"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/dev/null", base.join("null")).unwrap();
            let (file, why) = said("null");
            assert_eq!(why, format!("{file} is not a regular file"));
        }
        // Held open by another, unshared (Windows); without permissions
        // (Unix), unless this account reads it anyway (root).
        #[cfg(windows)]
        let held = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(base.join("locked.md"))
                .unwrap()
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let none = std::fs::Permissions::from_mode(0o000);
            std::fs::set_permissions(base.join("locked.md"), none).unwrap();
        }
        let locked = format!("{cwd}{joint}locked.md");
        if cfg!(windows) || crate::files::read(&locked, FILE_LIMIT).is_err() {
            let (file, why) = said("locked.md");
            let number = if cfg!(windows) { 32 } else { 13 };
            assert!(
                why.starts_with(&format!("{file}: "))
                    && why.ends_with(&format!("(os error {number})")),
                "{why}"
            );
        }
        #[cfg(windows)]
        drop(held);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_desktop_widget_is_the_answer_to_its_request() {
        let line = json!({"schema": "gentle-shell.desktop-rpc/v1", "type": "response", "requestId": "web-desktop-3", "ok": true, "data": {"jobs": []}});
        let record = json!({
            "type": "extension_ui_request", "method": "setWidget",
            "widgetKey": "gentle-desktop-rpc", "widgetLines": [line.to_string()],
        });
        assert_eq!(
            desktop_answer(&record),
            Some(("web-desktop-3".to_string(), line))
        );
        let mut other = record.clone();
        other["widgetKey"] = json!("gentle-todo");
        assert_eq!(desktop_answer(&other), None);
        assert_eq!(desktop_answer(&json!({"type": "agent_start"})), None);
        assert_ne!(
            desktop_key("web-1"),
            "web-1",
            "apart from the relay's own ids"
        );
    }

    #[test]
    fn a_git_read_reaches_the_phone_as_its_fields_and_an_older_server_refuses() {
        let read = wire::GitRead {
            view: wire::GitView::Branches,
            branch: Some("main".into()),
            branches: vec![wire::GitBranch {
                name: "main".into(),
                current: true,
                upstream: Some("origin/main".into()),
                ahead: Some(1),
                behind: Some(0),
            }],
            commits: vec![],
            truncated: false,
        };
        let sent = wire::git("web-git-1", &read);
        assert_eq!(git_answer(&sent), Ok(sent.clone()));
        // Nothing but its fields crosses.
        let mut more = sent.clone();
        more["extra"] = json!("x");
        more["branches"][0]["path"] = json!("/home/me");
        assert_eq!(git_answer(&more), Ok(sent.clone()));
        // A server before `git_read` refuses it as a type it doesn't know.
        let older = wire::error(
            &wire::git_read("web-git-2", "s", wire::GitView::Log),
            "unknown message type \"git_read\"",
        );
        assert_eq!(
            git_answer(&older),
            Err(Failure::Refused("unknown message type \"git_read\"".into()))
        );
        // Its own refusal, and a malformed answer, are no git answer.
        let refused = wire::error(
            &wire::git_read("web-git-3", "s", wire::GitView::Log),
            "not a git repository (or any of the parent directories): .git",
        );
        assert_eq!(
            git_answer(&refused),
            Err(Failure::Refused(
                "not a git repository (or any of the parent directories): .git".into()
            ))
        );
        let mut malformed = sent.clone();
        malformed["branches"][0]["current"] = json!("yes");
        assert_eq!(
            git_answer(&malformed),
            Err(Failure::Refused("refused".into()))
        );
    }

    fn session(id: &str, activity: Activity) -> SessionInfo {
        SessionInfo {
            activity: Some(activity),
            since: Some(500),
            ..SessionInfo::named(id, id)
        }
    }

    #[test]
    fn this_machine_goes_by_its_tailscale_name_else_its_hostname() {
        let unasked = || -> Option<String> { panic!("hostname run with a tailnet name") };
        assert_eq!(named(Some("bee"), unasked), "bee");
        assert_eq!(named(None, || Some("gentleman".into())), "gentleman");
        assert_eq!(named(None, || None), "This machine");
    }

    #[test]
    fn a_machine_out_of_reach_keeps_when_it_was_last_seen_and_nothing_shows_working() {
        let mut seen = Seen::new();
        let entry = seen.to_json("ssh://me@box", "box", false);
        assert_eq!(
            (&entry["status"], &entry["lastSeen"]),
            (&json!("connecting"), &json!(null))
        );

        seen.connected(1_000, Some("linux".into()));
        seen.listed(vec![
            session("a", Activity::Working),
            session("b", Activity::Waiting),
            SessionInfo {
                closed: true,
                ..session("c", Activity::Idle)
            },
        ]);
        let entry = seen.to_json("ssh://me@box", "box", false);
        assert_eq!(entry["status"], "connected");
        assert_eq!(entry["os"], "linux");
        assert_eq!(entry["sessions"][0]["state"], "working");
        // A session closed with undo is out of every list a person sees.
        assert_eq!(entry["sessions"].as_array().unwrap().len(), 2);

        seen.lost(5_000);
        let entry = seen.to_json("ssh://me@box", "box", false);
        assert_eq!(entry["status"], "unreachable");
        assert_eq!(entry["lastSeen"], 5_000);
        assert_eq!(entry["os"], "linux");
        // Its sessions stay as last known, none of them working.
        let states: Vec<&Value> = entry["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| &s["state"])
            .collect();
        assert_eq!(states, [&json!("idle"), &json!("waiting")]);
        assert_eq!(entry["sessions"][0]["since"], 500);

        // Failing again doesn't move when it was last seen.
        seen.lost(9_000);
        assert_eq!(seen.to_json("x", "x", false)["lastSeen"], 5_000);

        // Back: as it says now.
        seen.connected(10_000, None);
        let entry = seen.to_json("x", "x", false);
        assert_eq!(
            (&entry["status"], &entry["lastSeen"], &entry["os"]),
            (&json!("connected"), &json!(10_000), &json!("linux"))
        );
        assert_eq!(entry["sessions"][0]["state"], "working");
    }

    #[test]
    fn a_fingerprint_listed_twice_is_followed_once_as_first_listed() {
        let entry = |name: &str, fingerprint: &str| json!({"name": name, "host": "me@box", "port": 22, "fingerprint": fingerprint});
        let wanted = wanted(&[
            entry("box", "ssh://me@box"),
            entry("this", THIS_MACHINE),
            entry("again", "ssh://me@box"),
            entry("other", "ssh://me@other"),
        ]);
        let listed: Vec<(&str, &str)> = wanted
            .iter()
            .map(|(id, name, _)| (id.as_str(), name.as_str()))
            .collect();
        assert_eq!(
            listed,
            [("ssh://me@box", "box"), ("ssh://me@other", "other")]
        );
    }

    #[test]
    fn a_phone_that_falls_too_far_behind_a_session_is_let_go() {
        let forward = |count: usize| {
            let (sender, incoming) = async_channel::unbounded();
            for n in 0..count {
                sender
                    .send_blocking(json!({"type": "event", "session": "s", "record": {"n": n}}))
                    .unwrap();
            }
            drop(sender);
            let (records, received) = mpsc::sync_channel(VIEW_BACKLOG);
            let behind = AtomicBool::new(false);
            dispatch(&incoming, &Pending::default(), "s", records, &behind);
            let got: Vec<Value> = received.try_iter().collect();
            assert!(matches!(
                received.try_recv(),
                Err(mpsc::TryRecvError::Disconnected)
            ));
            (got.len(), behind.load(Ordering::SeqCst))
        };
        assert_eq!(forward(VIEW_BACKLOG), (VIEW_BACKLOG, false));
        assert_eq!(forward(VIEW_BACKLOG + 50), (VIEW_BACKLOG, true));
    }

    #[test]
    fn the_hub_reaches_servers_by_ssh_or_tailnet_and_skips_paired_machines() {
        let entry = |host: &str, port: u16, fingerprint: &str| json!({"name": "n", "host": host, "port": port, "fingerprint": fingerprint});
        assert_eq!(
            Target::of(&entry("me@box", 22, "ssh://me@box")),
            Some(Target::Ssh {
                destination: "me@box".into(),
                port: None
            })
        );
        assert_eq!(
            Target::of(&entry("me@box", 2222, "ssh://me@box:2222")),
            Some(Target::Ssh {
                destination: "me@box".into(),
                port: Some(2222)
            })
        );
        assert_eq!(
            Target::of(&entry(
                "box.tail1.ts.net",
                47471,
                "tailscale://box.tail1.ts.net:47471"
            )),
            Some(Target::Tailnet {
                host: "box.tail1.ts.net".into(),
                port: 47471
            })
        );
        assert_eq!(Target::of(&entry("10.0.0.2", 47470, "SHA256:abc")), None);
        assert_eq!(Target::of(&entry("", 0, THIS_MACHINE)), None);
    }
}
