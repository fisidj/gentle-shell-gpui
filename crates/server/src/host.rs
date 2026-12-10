//! The server proper: agent sessions with no window, served to clients over
//! the session relay (`pi_rpc::remote::relay`).
//!
//! A session is one `gentle-shell --mode rpc` the server started in a
//! folder a client chose (`open`). It runs until a client closes it, its
//! agent exits or the server stops; clients come and go meanwhile. The
//! server is the only reader of each agent's stream: it keeps the dialogs
//! the agent is waiting on (so the first answer, from any client, wins and
//! one that times out is resolved for everyone) and logs its stderr.
//!
//! Clients attach the way devices attach to a window's tab: a tap on the
//! agent's records (`PiProcess::tap`), a snapshot made of `get_messages`
//! and `get_state`, then every record in order, each through a forwarder
//! thread per attachment that never makes the agent or another client
//! wait. A client [`BACKLOG`] records behind is dropped. Requests go to the
//! agent with ids it numbers itself (`PiProcess::relay`), and each response
//! goes back to its client under the client's id.
//!
//! Who may connect is who can open its local endpoint (`local.rs`): a
//! socket in a folder that is the owner's alone, or on Windows a loopback
//! port whose token only the owner can read. SSH clients arrive through
//! `stdio` as that same account. With `--tailnet`, or switched on from
//! this machine (`tailnet`), the server also listens on its machine's
//! tailnet addresses and lets in whom the machine's Tailscale says the
//! caller is, when [`crate::tailnet`]'s policy allows it. A client admitted
//! as the machine's owner (this machine's programs, SSH, a paired device,
//! the owner over the tailnet) may also run a program here ([`crate::exec`])
//! and, on Unix, open a terminal here ([`crate::terminal`]), read this
//! machine's Engram the way the app's Memory does ([`crate::engram`]), and
//! list and read its files, read-only, the way the app's Files does
//! ([`crate::files`]), and sign in to model providers here, on this
//! machine's `auth.json`, the way the app's Sign in does ([`crate::login`]);
//! anyone else is refused all of them
//! ([`Via::runs_programs`]). Made host
//! (`make_host`), it keeps the owner's machine list ([`crate::role`]),
//! keeps those machines connected ([`crate::hub`]) and, switched on
//! (`--web`, or `web` from this machine), serves the phone on loopback
//! ([`crate::web`]).

use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context as _, Result, bail};
use gentle_core::sessions::{TitleSource, retitle};
use pi_rpc::remote::relay::{self as wire, Activity, DeviceMessage, Launch, SessionInfo};
use pi_rpc::remote::{Connection, Stream, plain};
use pi_rpc::{Incoming, LaunchSpec, PiProcess, UiAnswer, UiRequest};
use serde_json::{Value, json};

use crate::activations;
use crate::assignments::{self, Outcome, Run};
use crate::hub::Hub;
use crate::local;
use crate::pairing::Pairing;
use crate::paths::{self, Paths};
use crate::role::Role;
use crate::saved::{self, Saved};
use crate::tailnet::{self, Tailscale};
use crate::web;

/// How the server listens besides its socket.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Options {
    /// Listen on the machine's tailnet addresses on this port.
    pub tailnet: Option<u16>,
    /// Let in anyone Tailscale identifies, not only the machine's owner.
    pub allow_identified: bool,
    /// Serve the phone on this loopback port while this machine is host.
    pub web: Option<u16>,
    /// Serve the phone requests without `Tailscale-User-Login` too.
    pub web_local: bool,
}

impl Options {
    /// Parse options for `run`, `start` and `install`, in any order.
    pub fn parse(args: &[String]) -> Result<Self> {
        let mut options = Self::default();
        let port = |arg: &str, port: &str| {
            let port = port.parse::<u16>().ok().filter(|port| *port > 0);
            port.with_context(|| format!("{arg}: not a port"))
        };
        for arg in args {
            match arg.as_str() {
                "--tailnet" => options.tailnet = Some(pi_rpc::remote::tailnet::DEFAULT_PORT),
                "--tailnet-allow-identified" => options.allow_identified = true,
                "--web" => options.web = Some(web::DEFAULT_PORT),
                "--web-local" => options.web_local = true,
                other => {
                    if let Some(given) = other.strip_prefix("--tailnet=") {
                        options.tailnet = Some(port(other, given)?);
                    } else if let Some(given) = other.strip_prefix("--web=") {
                        options.web = Some(port(other, given)?);
                    } else {
                        bail!("unknown option {other:?}; see gentle-shell-server help");
                    }
                }
            }
        }
        if options.allow_identified && options.tailnet.is_none() {
            bail!("--tailnet-allow-identified needs --tailnet");
        }
        Ok(options)
    }

    /// The arguments that give these options again.
    pub fn args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(port) = self.tailnet {
            args.push(format!("--tailnet={port}"));
        }
        if self.allow_identified {
            args.push("--tailnet-allow-identified".into());
        }
        if let Some(port) = self.web {
            args.push(format!("--web={port}"));
        }
        if self.web_local {
            args.push("--web-local".into());
        }
        args
    }
}

/// Why phone access is off although it is switched on.
const NOT_HOST: &str = "this machine isn't the host: make it the host to serve phone access";

/// How often phone access switched on, on the host, but not serving (its
/// port taken) is tried again, until it serves, is switched off, the
/// machine steps down or the server stops.
const WEB_RETRY: Duration = Duration::from_secs(30);

/// How many of a session's records may wait for one client. One that falls
/// this far behind is dropped: its connection closes.
const BACKLOG: usize = 256;

/// Bytes a client may have unread before its forwarder waits for it.
const WINDOW: usize = 1024 * 1024;

/// How often a forwarder waiting on its client looks again.
const WAIT_STEP: Duration = Duration::from_millis(20);

/// How long a tailnet listener sleeps with nothing to accept: its stop's wait.
const ACCEPT_PAUSE: Duration = Duration::from_millis(50);

/// How often a tailnet switched on but not listening at start (Tailscale
/// not running yet) is tried again, at first and then after
/// [`TAILNET_RETRY_FAST_FOR`].
const TAILNET_RETRY: Duration = Duration::from_secs(5);
const TAILNET_RETRY_FAST_FOR: Duration = Duration::from_secs(180);
const TAILNET_RETRY_SLOW: Duration = Duration::from_secs(60);

/// How long a client has to say `hello`.
const HELLO_DEADLINE: Duration = Duration::from_secs(10);

/// How long an agent has to exit after it is asked to.
const STOP_GRACE: Duration = Duration::from_secs(5);

const NOT_ATTACHED: &str = "this client is not attached to that session";
const NO_SESSION: &str = "there is no such session";
const OUTSIDE: &str = "that file is outside the session's folder";
const NOT_TEXT: &str = "not a text file";
const NOT_REGULAR: &str = "that is not a regular file";
const NOT_OWNER_EXEC: &str = "only this machine's owner may run commands on it";
const NOT_OWNER_ENGRAM: &str = "only this machine's owner may read its memory";
const NOT_OWNER_FILES: &str = "only this machine's owner may read its files";
const NOT_OWNER_LOGIN: &str = "only this machine's owner may sign in to its providers";

/// How long an agent has to say which conversation file it writes.
const FILE_DEADLINE: Duration = Duration::from_secs(5);

/// How long a bot's agent has to say which conversation it writes when it
/// starts ([`Server::spawn_bot`]) before its start counts as failed: as long
/// as a slow boot takes. On a slow PC Gentle Shell answers in about 5 s
/// alone and 20-30 s when several start together; an ordinary session's
/// agent is never waited for, its clients see it starting.
const BOT_START_DEADLINE: Duration = Duration::from_secs(60);

/// Serve at the endpoint in `paths`, and on the tailnet when `options` say
/// so, until a client asks the server to stop.
pub fn serve(paths: &Paths, options: &Options) -> Result<()> {
    paths.create()?;
    // With --tailnet it listens there or doesn't start; else as this
    // machine's programs last switched it.
    let mut switch = tailnet::Switch::load(&paths.dir);
    let tailnet = match options.tailnet {
        Some(port) => {
            let bound = listen_on_tailnet(port, options.allow_identified)?;
            // Its port is kept, for when the switch is turned on later.
            if switch.port != port {
                let kept = tailnet::Switch { port, ..switch };
                if let Err(error) = kept.save(&paths.dir) {
                    eprintln!("could not save the tailnet switch: {error:#}");
                }
            }
            switch = tailnet::Switch {
                enabled: true,
                port,
            };
            Some(bound)
        }
        None => None,
    };
    // With --web it serves the phone while host; else as last switched.
    let web_file = paths.dir.join("web.json");
    let mut web_switch = tailnet::Switch::read(&web_file, web::DEFAULT_PORT);
    if let Some(port) = options.web {
        web_switch = tailnet::Switch {
            enabled: true,
            port,
        };
        if let Err(error) = web_switch.write(&web_file) {
            eprintln!("could not save the phone access switch: {error:#}");
        }
    }
    let listener = local::Listener::bind(paths)?;
    eprintln!(
        "gentle-shell-server {} listening at {}",
        crate::VERSION,
        listener.describe()
    );
    // Without them it still serves everything else, and says it has none.
    #[cfg(unix)]
    let terminals = crate::terminal::Terminals::start()
        .inspect_err(|error| eprintln!("serving without terminals: {error}"))
        .ok();
    #[cfg(unix)]
    let has_terminals = terminals.is_some();
    #[cfg(not(unix))]
    let has_terminals = false;
    let server = Arc::new(Server {
        paths: paths.clone(),
        state: Mutex::default(),
        assignment_writes: Mutex::default(),
        counter: AtomicU64::new(0),
        pairing: Mutex::new(Pairing::load(&paths.dir, hello(has_terminals))),
        tailnet: Mutex::new(Tailnet {
            switch,
            allow_identified: options.allow_identified,
            listening: None,
            error: None,
        }),
        role: Mutex::new(Role::load(&paths.dir)),
        instance: saved::new_id(),
        hub: Mutex::default(),
        #[cfg(unix)]
        terminals,
        logins: Arc::default(),
        web: Mutex::new(Web {
            switch: web_switch,
            local: options.web_local,
            running: None,
            error: None,
            retry: None,
        }),
        spawn: Server::spawn_agent,
        bot_start: BOT_START_DEADLINE,
        started: std::sync::Condvar::new(),
    });
    server.restore();
    // Recover due intake before admitting clients, after the restore so a
    // session it starts is not started again. What it queues starts once,
    // through the owner's start path.
    server.reconcile_activations();
    server.apply_hosting(None);
    // Its own endpoint listens: the hub reaches this machine there.
    server.apply_web(None, None);
    match tailnet {
        Some(bound) => {
            let listening = server.run_tailnet(bound);
            server.tailnet.lock().unwrap().listening = Some(listening);
        }
        None if switch.enabled => {
            server.apply_tailnet(None);
            if server.tailnet.lock().unwrap().listening.is_none() {
                server.retry_tailnet();
            }
        }
        None => {}
    }
    let (activation_stop, activation_wait) = mpsc::channel::<()>();
    let activation_server = server.clone();
    let activation_task = std::thread::Builder::new()
        .name("bot-activations".into())
        .spawn(move || {
            while activation_wait.recv_timeout(Duration::from_secs(60))
                == Err(mpsc::RecvTimeoutError::Timeout)
            {
                activation_server.reconcile_activations();
            }
        })
        .inspect_err(|error| eprintln!("could not start daily bot activation checks: {error}"));
    let token: Option<Arc<str>> = listener.token().map(Arc::from);
    loop {
        let socket = listener.accept();
        if server.stopping() {
            drop(activation_stop);
            if let Ok(task) = activation_task {
                let _ = task.join();
            }
            server.stop();
            break;
        }
        let Ok(socket) = socket else {
            continue;
        };
        let (server, token) = (server.clone(), token.clone());
        let spawned = std::thread::Builder::new()
            .name("client".into())
            .spawn(move || {
                let Ok(connection) = Connection::plain(local::relay_stream(socket), "local".into())
                else {
                    return;
                };
                // Windows: the token first, or nothing.
                if let Some(token) = token {
                    let first = plain::first_message(&connection, HELLO_DEADLINE);
                    if !first.is_some_and(|first| local::presents(&first, &token)) {
                        return;
                    }
                }
                server.admit(connection, Via::Local, None);
            });
        if let Err(error) = spawned {
            eprintln!("could not serve a client: {error}");
        }
    }
    // Dropping the listener removes the endpoint.
    drop(listener);
    eprintln!("stopped");
    Ok(())
}

/// The `hello` the server answers every client with: its version, what it
/// does (`terminals`: whether it has terminals) and the system it runs on.
/// Its pairing host answers paired devices with it as it is (`pairing.rs`);
/// the other clients' adds the machine list's role and this run's id, which
/// a paired device may not read.
pub fn hello(terminals: bool) -> Value {
    let mut hello = plain::hello();
    hello["server"] = json!(crate::VERSION);
    // `close` with `undo` keeps the agent that long (plain::closes_with_undo).
    hello["closeUndo"] = json!(true);
    // It runs `exec` for the machine's owner (plain::runs_exec), reads its
    // Engram (plain::runs_engram) and its files (plain::runs_files) for the
    // same clients, and when it has terminals (Unix) opens them for them
    // too (plain::supports_terminal_sessions).
    hello["exec"] = json!(true);
    hello["engram"] = json!(true);
    hello["files"] = json!(true);
    // It signs in to providers here for the same clients (plain::runs_login).
    hello["login"] = json!(true);
    if terminals {
        hello["terminalSessions"] = json!(true);
    }
    hello["os"] = json!(std::env::consts::OS);
    hello
}

/// The tailnet listeners bound, with who may come in that way and, when
/// MagicDNS names the machine, its address there.
type Bound = (Tailscale, tailnet::Policy, Vec<TcpListener>, Option<String>);

/// Bind `port` on each of this machine's tailnet addresses, and read who
/// may come in that way and, when MagicDNS names the machine, its address
/// there (`tailscale://<name>:<port>`).
fn listen_on_tailnet(port: u16, allow_identified: bool) -> Result<Bound> {
    let tailscale = Tailscale::find()?;
    let status = tailscale.status()?;
    let policy = tailnet::Policy::new(&status, allow_identified)?;
    let mut listeners = Vec::new();
    for ip in &status.addresses {
        let listener = TcpListener::bind((*ip, port))
            .with_context(|| format!("could not listen on {ip} port {port}"))?;
        eprintln!("listening on the tailnet at {}", listener.local_addr()?);
        // Polled, so a stop needs no caller to wake it.
        listener.set_nonblocking(true)?;
        listeners.push(listener);
    }
    eprintln!("{}", policy.describe());
    let reached = status
        .name
        .as_ref()
        .map(|name| format!("tailscale://{name}:{port}"));
    Ok((tailscale, policy, listeners, reached))
}

struct Server {
    /// Where it listens, to wake the accept loop when it stops.
    paths: Paths,
    state: Mutex<State>,
    /// Serialize assignment and reply writes and consistent reply reads without session state.
    /// It holds the assignments whose launch is in flight: reserved, not yet a session.
    assignment_writes: Mutex<HashSet<String>>,
    /// Numbers clients and attachments; sessions have saved ids.
    counter: AtomicU64,
    /// Its pairing host, for devices that pair with a code.
    pairing: Mutex<Pairing>,
    tailnet: Mutex<Tailnet>,
    /// Whether it keeps the machine list.
    role: Mutex<Role>,
    /// This run of the server, in `hello`: a host tells itself by it.
    instance: String,
    /// While host, its machines kept connected.
    hub: Mutex<Option<Arc<Hub>>>,
    /// Phone access.
    web: Mutex<Web>,
    /// How it starts an agent: [`Server::spawn_agent`], a stand-in in tests.
    spawn: Spawn,
    /// How long a bot's agent has to answer when it starts:
    /// [`BOT_START_DEADLINE`], shorter in tests.
    bot_start: Duration,
    /// Woken, with `state`, each time a start of a session's agent ends
    /// ([`Session::starting`]).
    started: std::sync::Condvar,
    /// Terminals ([`crate::terminal`]), for whoever may run a program here;
    /// `None` when they couldn't start.
    #[cfg(unix)]
    terminals: Option<crate::terminal::Terminals>,
    /// Sign-in helpers ([`crate::login`]), for the same clients.
    logins: Arc<crate::login::Logins>,
}

/// What starting an agent gives: it, and its stream.
type Spawned = Result<(Arc<PiProcess>, async_channel::Receiver<Incoming>), String>;

/// Start an agent in a folder, by a local tab's launch, resuming a
/// conversation file.
type Spawn = fn(&std::path::Path, Option<&Launch>, Option<&str>) -> Spawned;

/// Phone access: how it is switched, and while it serves, where.
struct Web {
    switch: tailnet::Switch,
    /// `--web-local`.
    local: bool,
    running: Option<web::Running>,
    /// Why it doesn't serve although it is switched on.
    error: Option<String>,
    /// While it is tried again ([`WEB_RETRY`]); dropped to stop that.
    retry: Option<mpsc::Sender<()>>,
}

/// The tailnet listener: how it is switched, and while it listens, where.
struct Tailnet {
    switch: tailnet::Switch,
    /// `--tailnet-allow-identified`.
    allow_identified: bool,
    listening: Option<Listening>,
    /// Why it isn't listening although it is switched on.
    error: Option<String>,
}

/// A tailnet listener running: a thread per address.
struct Listening {
    /// Where the tailnet reaches it, with MagicDNS.
    address: Option<String>,
    /// Tells its threads to stop, which they check between callers.
    stop: Arc<AtomicBool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

impl Listening {
    /// Stop listening: once this returns, nothing listens on its port.
    fn stop(self) {
        self.stop.store(true, Ordering::SeqCst);
        for thread in self.threads {
            let _ = thread.join();
        }
    }
}

/// How a client came in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Via {
    /// The local endpoint: a program of this account on this machine (the
    /// app, or `stdio` over SSH).
    Local,
    /// The tailnet listener, as whom its policy lets in: the machine's
    /// owner in Tailscale, or not (`--tailnet-allow-identified`).
    Tailnet { owner: bool },
    /// The pairing host, as a paired device.
    Paired,
}

impl Via {
    fn is_owner(self) -> bool {
        matches!(self, Self::Local | Self::Tailnet { owner: true })
    }

    /// Whether it may run a program here (`exec`), open a terminal, read
    /// this machine's Engram or files, or sign in to providers here: this
    /// machine's own programs
    /// (SSH comes in as one), a device the owner paired and confirmed, and
    /// the owner over the tailnet; not someone let in only by
    /// `--tailnet-allow-identified`.
    fn runs_programs(self) -> bool {
        matches!(
            self,
            Self::Local | Self::Paired | Self::Tailnet { owner: true }
        )
    }
}

#[derive(Default)]
struct State {
    sessions: Vec<Session>,
    /// A verified conversation before publication, or a saved bot session
    /// whose agent could not be restored. Keep both in the normal store.
    parked_bots: Vec<(Saved, Option<&'static str>)>,
    clients: Vec<Client>,
    stopping: bool,
}

struct Session {
    id: String,
    title: String,
    /// Where `title` came from; see [`gentle_core::sessions::retitle`].
    title_source: TitleSource,
    cwd: PathBuf,
    /// Its agent; none for one brought back after a restart that no client
    /// has opened since ([`Server::ensure_started`]).
    process: Option<Arc<PiProcess>>,
    /// Its agent is being started ([`Server::ensure_started`]) or restarted
    /// ([`Server::restart`]), out of the state's lock: one at a time per
    /// session, so two agents never run on its conversation file, and
    /// another session's start holds up nothing here.
    starting: bool,
    /// Bumped each time the agent is replaced (`restart`), so the follower
    /// of an agent that was replaced leaves the session alone.
    generation: u64,
    /// How its agent was started, when a client on this machine chose
    /// (`open` with `launch`): a restart starts it the same way.
    launch: Option<Launch>,
    /// Selects the dedicated launch profile on restart, not session access.
    bot_id: Option<String>,
    /// The dialogs the agent waits on, oldest first.
    questions: Vec<UiRequest>,
    /// A run is going: from `agent_start` to `agent_settled`.
    running: bool,
    /// Subagents and background jobs it started that still run (`agent:` or
    /// `job:` and their id): it works on while they do, its turn over.
    background: std::collections::BTreeSet<String>,
    /// Why the agent stopped on its own, failing. The session stays listed
    /// with it until a client closes it.
    ended: Option<String>,
    /// A client closed it, so its agent's exit is no failure.
    closing: bool,
    /// A client closed it with an undo window: its agent runs on, listed
    /// `closed` and not saved, until the close is undone by an attach or
    /// its window ends ([`Server::close_later`]). Dropping it (an undo, a
    /// newer close, the session gone) ends that close's timer at once.
    closed: Option<mpsc::Sender<()>>,
    /// What the list last said it was doing, and since when (Unix ms).
    activity: Activity,
    since: u64,
    /// Its conversation file, as `get_state` last said: what a restart
    /// resumes.
    session_file: Option<String>,
    /// Brought back after a restart, and no run since.
    restored: bool,
}

impl Session {
    /// Take the name its agent gave it (`get_state`'s `sessionName`), by
    /// [`retitle`]'s rule; whether the title changed. An empty name keeps
    /// the title it has.
    fn rename(&mut self, name: &str) -> bool {
        if name.trim().is_empty() {
            return false;
        }
        let folder = folder_title(&self.cwd);
        retitle(
            &json!({"type": "session_info_changed", "name": name}),
            &mut self.title,
            &mut self.title_source,
            &folder,
        )
    }

    /// What it is doing now: a failure, then a question, then a run or
    /// work it left running in the background.
    fn current(&self) -> Activity {
        if self.ended.is_some() {
            Activity::Error
        } else if !self.questions.is_empty() {
            Activity::Waiting
        } else if self.running || !self.background.is_empty() {
            Activity::Working
        } else {
            Activity::Idle
        }
    }
}

/// Keep `background` up to date with a tool result's or notice's `details`:
/// a Gentle Agents subagent (`gentleAgents`, by `taskId`) or a background
/// job (`gentleJobs`, by `jobId`) runs while its status says so. Whether it
/// changed.
fn note_background(background: &mut std::collections::BTreeSet<String>, details: &Value) -> bool {
    let (key, live) = if let Some(agent) = details.get("gentleAgents") {
        let Some(id) = agent["taskId"].as_str() else {
            return false;
        };
        let status = agent["status"].as_str().unwrap_or_default();
        (
            format!("agent:{id}"),
            matches!(
                status,
                "running" | "queued" | "starting" | "started" | "pending"
            ),
        )
    } else if let Some(job) = details.get("gentleJobs") {
        let Some(id) = job["jobId"].as_str() else {
            return false;
        };
        (format!("job:{id}"), job["status"] == "running")
    } else {
        return false;
    };
    if live {
        background.insert(key)
    } else {
        background.remove(&key)
    }
}

/// An assignment's run as its owner sees it: the stored outcome, whether its
/// session is live now or why it could not be brought back, and, while it
/// is live, its activity as the sessions list reports it.
fn run_summary(state: &State, run: Option<&Run>) -> (Value, Option<Activity>) {
    let session_id = run.and_then(|run| run.session_id.as_deref());
    let (outcome, reason) = run.map_or(("queued", None), |run| run.outcome.status());
    let live = session_id.and_then(|id| {
        state.sessions.iter().find(|session| {
            session.id == id
                && !session.closing
                && session.ended.is_none()
                && session
                    .process
                    .as_ref()
                    .is_none_or(|process| !process.ended())
        })
    });
    let unavailable = session_id.and_then(|id| {
        state
            .parked_bots
            .iter()
            .find(|(saved, _)| saved.id == id)
            .and_then(|(_, reason)| *reason)
    });
    let mut summary = json!({"state": outcome, "sessionId": session_id,
        "sessionAvailable": live.is_some()});
    if let Some(reason) = reason {
        summary["reason"] = json!(reason);
    }
    if let Some(reason) = unavailable {
        summary["unavailableReason"] = json!(reason);
    }
    (summary, live.map(|session| session.activity))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

struct Client {
    number: u64,
    connection: Arc<Connection>,
    attached: Vec<Attachment>,
    /// Only one that came in through the local endpoint may choose how an
    /// agent starts; a paired device may not touch the machine list.
    via: Via,
    /// Held by an exec's, an Engram read's or a file read's answer from
    /// waiting for the client to catch up
    /// until it is sent, so answers go one at a time: however many end
    /// together, at most one large answer is queued beyond [`WINDOW`].
    exec_turn: Arc<Mutex<()>>,
}

/// What starting a session's agent takes.
struct Start {
    id: String,
    title: String,
    cwd: PathBuf,
    launch: Option<Launch>,
    bot_id: Option<String>,
    resume: Option<String>,
    restored: bool,
}

struct Attachment {
    session: String,
    number: u64,
    /// The client's id of each request in flight, by the agent's.
    pending: Pending,
    gate: Gate,
    process: Weak<PiProcess>,
    /// Its forwarder's records: closed when it ends, so a forwarder waiting
    /// on a quiet agent stops now and lets go of the client's connection.
    records: async_channel::Receiver<Value>,
}

impl Drop for Attachment {
    fn drop(&mut self) {
        self.gate.close();
        self.records.close();
    }
}

type Pending = Arc<Mutex<HashMap<String, String>>>;

/// Whether an attachment's forwarder may still send. A send holds it, and
/// it is closed before the client is told it was detached, so nothing the
/// forwarder sends follows that message.
#[derive(Clone, Default)]
struct Gate(Arc<Mutex<bool>>);

impl Gate {
    fn close(&self) {
        *self.0.lock().unwrap() = true;
    }

    fn send(&self, connection: &Connection, message: &Value) -> Result<(), End> {
        let closed = self.0.lock().unwrap();
        if *closed {
            return Err(End::Detached);
        }
        connection.send(message).map_err(|_| End::Behind)
    }
}

/// Why a forwarder stopped.
enum End {
    /// The client fell [`BACKLOG`] records behind, or its connection closed.
    Behind,
    /// The session's agent stopped.
    Stopped,
    /// The attachment is gone: its gate closed.
    Detached,
}

impl State {
    fn client(&mut self, number: u64) -> Option<&mut Client> {
        self.clients
            .iter_mut()
            .find(|client| client.number == number)
    }

    /// Session `id` while generation `generation` of its agent runs.
    fn live(&mut self, id: &str, generation: u64) -> Option<&mut Session> {
        self.session(id)
            .filter(|session| session.generation == generation)
    }

    /// Whether session `id` runs and can be attached to.
    fn available(&self, id: &str) -> bool {
        self.sessions.iter().any(|session| {
            session.id == id
                && !session.closing
                && session.ended.is_none()
                && session
                    .process
                    .as_ref()
                    .is_none_or(|process| !process.ended())
        })
    }

    fn session(&mut self, id: &str) -> Option<&mut Session> {
        self.sessions.iter_mut().find(|session| session.id == id)
    }

    fn sessions(&self) -> Value {
        let list: Vec<SessionInfo> = self
            .sessions
            .iter()
            .map(|s| SessionInfo {
                id: s.id.clone(),
                title: s.title.clone(),
                cwd: Some(s.cwd.display().to_string()),
                activity: Some(s.activity),
                since: Some(s.since),
                error: s.ended.clone(),
                restored: s.restored,
                closed: s.closed.is_some(),
            })
            .collect();
        wire::sessions(&list)
    }

    /// Bring session `id`'s listed activity up to date; whether it changed,
    /// so the list must be sent again.
    fn refresh(&mut self, id: &str) -> bool {
        let Some(session) = self.session(id) else {
            return false;
        };
        let now = session.current();
        if now == session.activity {
            return false;
        }
        session.activity = now;
        session.since = now_ms();
        true
    }

    /// [`Self::refresh`], then send the list when it changed.
    fn touched(&mut self, id: &str) {
        if self.refresh(id) {
            self.announce();
        }
    }

    /// Send every client the session list, after it changed.
    fn announce(&self) {
        let sessions = self.sessions();
        for client in &self.clients {
            let _ = client.connection.send(&sessions);
        }
    }

    /// Save the sessions to bring back after a restart, at `path`. Not
    /// while stopping: they are taken out then, and must stay saved.
    fn persist(&self, path: &Path) {
        if let Err(error) = self.save(path) {
            eprintln!("could not save the sessions: {error:#}");
        }
    }

    fn save(&self, path: &Path) -> Result<()> {
        if self.stopping {
            return Ok(());
        }
        // One closed and waiting to stop doesn't come back after a restart.
        let list: Vec<Saved> = self
            .sessions
            .iter()
            .filter(|s| s.closed.is_none())
            .map(|s| Saved {
                id: s.id.clone(),
                title: s.title.clone(),
                cwd: s.cwd.display().to_string(),
                session_file: s.session_file.clone(),
                launch: s.launch.clone(),
                bot_id: s.bot_id.clone(),
            })
            .chain(self.parked_bots.iter().map(|(saved, _)| saved.clone()))
            .collect();
        saved::write(path, &list)
    }
}

impl Server {
    fn next(&self) -> u64 {
        self.counter.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Where the sessions to bring back after a restart are saved.
    fn saved_path(&self) -> PathBuf {
        self.paths.dir.join("sessions.json")
    }

    /// Bring back the sessions saved by a previous run, with their ids and
    /// conversations: listed at once, each agent started when a client first
    /// opens it ([`Self::ensure_started`]), so they don't all start together.
    /// One whose folder is gone is dropped, and the log says why. A bot
    /// conversation starts now, after them, so every save made while its
    /// agent starts holds them; one that fails is retained so a later
    /// server run can still resume it. Listed and saved in their order.
    fn restore(self: &Arc<Self>) {
        let saved = match saved::read(&self.saved_path()) {
            Ok(saved) => saved,
            Err(error) => {
                eprintln!("no sessions restored: {error:#}");
                return;
            }
        };
        // A save by another restoration must not discard a bot entry that
        // has not yet been attempted or that failed this time.
        self.state.lock().unwrap().parked_bots.extend(
            saved
                .iter()
                .filter(|entry| entry.bot_id.is_some())
                .cloned()
                .map(|entry| (entry, None)),
        );
        let order: Vec<String> = saved.iter().map(|entry| entry.id.clone()).collect();
        let (bots, ordinary): (Vec<_>, Vec<_>) =
            saved.into_iter().partition(|entry| entry.bot_id.is_some());
        for entry in ordinary.into_iter().chain(bots) {
            let cwd = PathBuf::from(&entry.cwd);
            // Ordinary sessions can start afresh. Bot sessions must resume
            // their own conversation.
            let resume = entry
                .session_file
                .filter(|file| entry.bot_id.is_some() || Path::new(file).is_file());
            let bot = entry.bot_id.is_some();
            let listed = if bot && resume.is_none() {
                Err(
                    "the bot conversation file is unavailable; assignment input was not replayed"
                        .into(),
                )
            } else if cwd.is_dir() {
                let start = Start {
                    id: entry.id.clone(),
                    title: entry.title,
                    cwd,
                    launch: entry.launch,
                    bot_id: entry.bot_id,
                    resume,
                    restored: true,
                };
                if bot {
                    self.start(start)
                } else {
                    self.add(start, None)
                }
            } else {
                Err(format!("its folder {} is gone", entry.cwd))
            };
            match listed {
                Ok(()) if bot => eprintln!("session {}: restored", entry.id),
                Ok(()) => eprintln!(
                    "session {}: restored, its agent starts when a client opens it",
                    entry.id
                ),
                Err(why) => {
                    eprintln!("session {}: not restored: {why}", entry.id);
                    if let Some((_, reason)) = self
                        .state
                        .lock()
                        .unwrap()
                        .parked_bots
                        .iter_mut()
                        .find(|(saved, _)| saved.id == entry.id)
                    {
                        *reason = Some(
                            "could not restore the bot session; its saved conversation was retained",
                        );
                    }
                }
            }
        }
        let mut state = self.state.lock().unwrap();
        state
            .sessions
            .sort_by_key(|session| order.iter().position(|id| *id == session.id));
        state.persist(&self.saved_path());
    }

    /// Ask session `id`'s agent for its conversation file, on a thread of
    /// its own, and save it when it changed.
    fn remember_file_later(self: &Arc<Self>, id: &str) {
        let server = Arc::downgrade(self);
        let id = id.to_string();
        let _ = std::thread::Builder::new()
            .name("session-file".into())
            .spawn(move || {
                if let Some(server) = server.upgrade() {
                    server.remember_file(&id);
                }
            });
    }

    /// [`Self::remember_file_later`], waiting for the answer here.
    fn remember_file(&self, id: &str) {
        let process = {
            let mut state = self.state.lock().unwrap();
            let Some(session) = state.session(id) else {
                return;
            };
            // Not started: the file it was saved with stands.
            let Some(process) = session.process.clone() else {
                return;
            };
            process
        };
        let (file, name) =
            match process.request_blocking(json!({"type": "get_state"}), FILE_DEADLINE) {
                Ok(response) => (
                    response.data["sessionFile"].as_str().map(str::to_string),
                    response.data["sessionName"].as_str().map(str::to_string),
                ),
                Err(error) => {
                    eprintln!("session {id}: could not read its conversation file: {error:#}");
                    return;
                }
            };
        let mut state = self.state.lock().unwrap();
        let Some(session) = state.session(id) else {
            return;
        };
        let renamed = name.is_some_and(|name| session.rename(&name));
        if file.is_some() && session.session_file != file {
            session.session_file = file;
        } else if !renamed {
            return;
        }
        state.persist(&self.saved_path());
        if renamed {
            state.announce();
        }
    }

    fn stopping(&self) -> bool {
        self.state.lock().unwrap().stopping
    }

    /// Listen on the tailnet listeners `bound`, a thread each.
    fn run_tailnet(self: &Arc<Self>, bound: Bound) -> Listening {
        let (tailscale, policy, listeners, address) = bound;
        let tailscale = Arc::new(tailscale);
        let stop = Arc::new(AtomicBool::new(false));
        let mut threads = Vec::new();
        for listener in listeners {
            let (server, tailscale, stop) = (self.clone(), tailscale.clone(), stop.clone());
            match std::thread::Builder::new()
                .name("tailnet".into())
                .spawn(move || server.serve_tailnet(&listener, &tailscale, policy, &stop))
            {
                Ok(thread) => threads.push(thread),
                Err(error) => eprintln!("could not listen on the tailnet: {error}"),
            }
        }
        Listening {
            address,
            stop,
            threads,
        }
    }

    /// Switched on but not listening at start: try again in the background,
    /// every [`TAILNET_RETRY`] and after [`TAILNET_RETRY_FAST_FOR`] every
    /// [`TAILNET_RETRY_SLOW`], until it listens, the switch is turned off or
    /// the server stops. Each try tells this machine's clients how it stands.
    fn retry_tailnet(self: &Arc<Self>) {
        let server = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("tailnet-retry".into())
            .spawn(move || {
                let started = Instant::now();
                loop {
                    std::thread::sleep(if started.elapsed() < TAILNET_RETRY_FAST_FOR {
                        TAILNET_RETRY
                    } else {
                        TAILNET_RETRY_SLOW
                    });
                    let Some(server) = server.upgrade() else {
                        return;
                    };
                    let waiting = {
                        let tailnet = server.tailnet.lock().unwrap();
                        tailnet.switch.enabled && tailnet.listening.is_none()
                    };
                    if !waiting || server.stopping() {
                        return;
                    }
                    server.apply_tailnet(None);
                }
            });
        if let Err(error) = spawned {
            eprintln!("could not try the tailnet again: {error}");
        }
    }

    /// Listen on the tailnet as `enabled` switches it (saved), or as it is
    /// switched; how it stands then. Switched off, the listener stops and
    /// whoever came in that way is let go. Every local client is told.
    fn apply_tailnet(self: &Arc<Self>, enabled: Option<bool>) -> wire::Hosting {
        let (on, stopped) = {
            let mut tailnet = self.tailnet.lock().unwrap();
            if let Some(enabled) = enabled {
                tailnet.switch.enabled = enabled;
                if let Err(error) = tailnet.switch.save(&self.paths.dir) {
                    eprintln!("could not save the tailnet switch: {error:#}");
                }
            }
            let mut stopped = None;
            if !tailnet.switch.enabled {
                tailnet.error = None;
                stopped = tailnet.listening.take();
            } else if tailnet.listening.is_none() {
                match listen_on_tailnet(tailnet.switch.port, tailnet.allow_identified) {
                    Ok(bound) => {
                        tailnet.error = None;
                        tailnet.listening = Some(self.run_tailnet(bound));
                    }
                    Err(error) => {
                        eprintln!("could not listen on the tailnet: {error:#}");
                        tailnet.error = Some(format!("{error:#}"));
                    }
                }
            }
            (tailnet.switch.enabled, stopped)
        };
        // Out of the lock: how it stands is read meanwhile.
        if let Some(listening) = stopped {
            listening.stop();
            eprintln!("stopped listening on the tailnet");
        }
        if !on {
            for client in &self.state.lock().unwrap().clients {
                if matches!(client.via, Via::Tailnet { .. }) {
                    client.connection.finish();
                }
            }
        }
        let status = self.hosting();
        self.tell_local(&self.hosting_message());
        status
    }

    /// Take tailnet callers on `listener`: each is served once the
    /// machine's Tailscale names it and `policy` lets it in, and refused
    /// with why otherwise. Ends within a pause of `stop`.
    fn serve_tailnet(
        self: Arc<Self>,
        listener: &TcpListener,
        tailscale: &Arc<Tailscale>,
        policy: tailnet::Policy,
        stop: &AtomicBool,
    ) {
        while !stop.load(Ordering::SeqCst) {
            let Ok((socket, _)) = listener.accept() else {
                std::thread::sleep(ACCEPT_PAUSE);
                continue;
            };
            // Accepted sockets may inherit the listener's non-blocking mode.
            if socket.set_nonblocking(false).is_err() {
                continue;
            }
            let (server, tailscale) = (self.clone(), tailscale.clone());
            let _ = std::thread::Builder::new()
                .name("tailnet-client".into())
                .spawn(move || {
                    let Ok(peer) = socket.peer_addr() else {
                        return;
                    };
                    let caller = tailscale.whois(peer);
                    let refusal = match &caller {
                        Ok(caller) => policy.admits(caller).err(),
                        Err(error) => {
                            Some(format!("Tailscale could not say who {peer} is: {error:#}"))
                        }
                    };
                    let owner = caller.as_ref().is_ok_and(|caller| policy.is_owner(caller));
                    let label = match &caller {
                        Ok(caller) => format!("{} on {}", caller.login, caller.node),
                        Err(_) => peer.to_string(),
                    };
                    eprintln!(
                        "tailnet: {label} {}",
                        refusal
                            .as_deref()
                            .map_or("connected".into(), |why| format!("refused: {why}"))
                    );
                    if let Ok(connection) = Connection::plain(Stream::Tcp(socket), label) {
                        server.admit(connection, Via::Tailnet { owner }, refusal);
                    }
                });
        }
    }

    /// Serve `connection` until it closes: `hello`, then its messages in
    /// order. With a `refusal`, it is told why after its `hello`, and closed.
    fn admit(self: Arc<Self>, connection: Connection, via: Via, refusal: Option<String>) {
        let hello = plain::first_message(&connection, HELLO_DEADLINE);
        if hello
            .as_ref()
            .is_none_or(|hello| plain::check_hello(hello).is_err())
        {
            let _ = connection.send(&wire::refused("a client starts with hello in version 1"));
            connection.finish();
            return;
        }
        if let Some(refusal) = refusal {
            let _ = connection.send(&wire::refused(&refusal));
            connection.finish();
            return;
        }
        #[cfg(unix)]
        let mut hello = self::hello(self.terminals.is_some());
        #[cfg(not(unix))]
        let mut hello = self::hello(false);
        let role = wire::machine_list(self.role.lock().unwrap().list());
        hello["host"] = role["host"].clone();
        hello["hostMoved"] = role["hostMoved"].clone();
        hello["instance"] = json!(self.instance);
        if via.is_owner() {
            hello["botDefinitions"] = json!(true);
            hello["botAssignments"] = json!(true);
            hello["botAssignmentReplies"] = json!(true);
            hello["botAssignmentRuns"] = json!(true);
            hello["botActivations"] = json!(true);
            hello["botDelete"] = json!(true);
        }
        if connection.send(&hello).is_err() {
            return;
        }
        self.serve_client(connection, via);
    }

    /// Serve `connection`, past `hello`, until it closes: its messages in
    /// order.
    fn serve_client(self: Arc<Self>, connection: Connection, via: Via) {
        let local = via == Via::Local;
        let messages = connection.incoming();
        let number = self.next();
        self.state.lock().unwrap().clients.push(Client {
            number,
            connection: Arc::new(connection),
            attached: Vec::new(),
            via,
            exec_turn: Arc::default(),
        });
        while let Ok(message) = messages.recv_blocking() {
            // Only this machine's own programs stop the server.
            if message["type"] == "stop_server" && local {
                self.state.lock().unwrap().stopping = true;
                // The accept loop is blocked: one more connection wakes it,
                // and it stops the server.
                let _ = local::connect(&self.paths);
                break;
            }
            if !self.handle(number, &message) {
                break;
            }
        }
        #[cfg(unix)]
        if let Some(terminals) = &self.terminals {
            terminals.detach(number);
        }
        // Its sign-in helpers stop with it.
        self.logins.detach(number);
        self.state
            .lock()
            .unwrap()
            .clients
            .retain(|client| client.number != number);
    }

    /// Listen for paired devices as `setting` says (saved), or as the saved
    /// setting does; how the pairing host stands then. Every local client
    /// is told.
    fn apply_hosting(self: &Arc<Self>, setting: Option<wire::HostSetting>) -> wire::Hosting {
        let incoming = self.pairing.lock().unwrap().apply(setting);
        let status = self.hosting();
        if let Some((incoming, requests)) = incoming {
            let server = Arc::downgrade(self);
            let _ = std::thread::Builder::new()
                .name("pairing-requests".into())
                .spawn(move || {
                    // A device asks to pair, or its request ends: this
                    // machine's clients show it, or stop.
                    while requests.recv_blocking().is_ok() {
                        let Some(server) = server.upgrade() else {
                            return;
                        };
                        server.tell_local(&server.hosting_message());
                    }
                });
            let server = Arc::downgrade(self);
            let _ = std::thread::Builder::new()
                .name("paired".into())
                .spawn(move || {
                    // Ends when the listener goes (a new setting, or off).
                    while let Ok(connection) = incoming.recv_blocking() {
                        let Some(server) = server.upgrade() else {
                            return;
                        };
                        // A device that just paired is in the list now.
                        server.announce_devices();
                        let _ = std::thread::Builder::new()
                            .name("device".into())
                            .spawn(move || server.serve_client(connection, Via::Paired));
                    }
                });
        }
        self.tell_local(&self.hosting_message());
        status
    }

    /// `hosting`, with how phone access stands (`web`).
    fn hosting_message(&self) -> Value {
        let mut message = wire::hosting(&self.hosting());
        let web = self.web.lock().unwrap();
        message["web"] = wire::WebStatus {
            on: web.switch.enabled,
            port: web.switch.port,
            error: web.error.clone(),
            prefix: web
                .running
                .as_ref()
                .map(|running| running.prefix.clone())
                .unwrap_or_default(),
        }
        .to_json();
        message
    }

    /// Keep the hub as the role and phone access (`on`) say: while host with
    /// phone access on, it follows the machine list; otherwise it doesn't run,
    /// so no machine is connected (and its server started again) for a phone
    /// that can't come. The hub, while it runs.
    fn apply_role(&self, on: bool) -> Option<Arc<Hub>> {
        let list = self.role.lock().unwrap().list().clone();
        let stale = {
            let mut hub = self.hub.lock().unwrap();
            match hub.as_ref() {
                Some(hub) if list.host && on => {
                    hub.set_machines(&list.machines);
                    None
                }
                None if list.host && on => {
                    let started =
                        Hub::start(self.paths.clone(), self.instance.clone(), &list.machines);
                    *hub = Some(started);
                    None
                }
                _ => hub.take(),
            }
        };
        if let Some(hub) = stale {
            hub.stop();
        }
        self.hub.lock().unwrap().clone()
    }

    /// Serve the phone as `enabled` and `port` switch it (saved), or as it
    /// is switched, while this machine is the host. Its hub runs only while
    /// it serves; failing to (its port taken), it is tried again every
    /// [`WEB_RETRY`]. Every local client is told how it stands.
    fn apply_web(self: &Arc<Self>, enabled: Option<bool>, port: Option<u16>) {
        let stopped = {
            let mut web = self.web.lock().unwrap();
            let before = web.switch;
            if let Some(enabled) = enabled {
                web.switch.enabled = enabled;
            }
            if let Some(port) = port {
                web.switch.port = port;
            }
            if web.switch != before
                && let Err(error) = web.switch.write(&self.paths.dir.join("web.json"))
            {
                eprintln!("could not save the phone access switch: {error:#}");
            }
            let (port, local) = (web.switch.port, web.local);
            let host = self.role.lock().unwrap().list().host;
            if !(web.switch.enabled && host) {
                self.apply_role(false);
                web.retry = None;
                web.error = web.switch.enabled.then(|| NOT_HOST.to_string());
                web.running.take()
            } else if web
                .running
                .as_ref()
                .is_some_and(|running| running.port == port)
            {
                self.apply_role(true);
                None
            } else {
                let stale = web.running.take();
                // The port first: the hub starts only once it is taken.
                let started = web::bind(port, &self.paths.dir).and_then(|bound| {
                    let hub = self
                        .apply_role(true)
                        .ok_or_else(|| anyhow::anyhow!(NOT_HOST))?;
                    bound.serve(hub, local)
                });
                match started {
                    Ok(running) => {
                        web.running = Some(running);
                        web.error = None;
                        web.retry = None;
                    }
                    Err(error) => {
                        eprintln!("phone access: {error:#}");
                        self.apply_role(false);
                        web.error = Some(format!("{error:#}"));
                        if web.retry.is_none() {
                            web.retry = self.retry_web();
                        }
                    }
                }
                stale
            }
        };
        // Out of the lock: how it stands is read meanwhile.
        if let Some(stopped) = stopped {
            stopped.stop();
            eprintln!("phone access: stopped");
        }
        self.tell_local(&self.hosting_message());
    }

    /// Try phone access again every [`WEB_RETRY`] until the sender returned
    /// is dropped (it serves, is switched off, or this machine steps down)
    /// or the server stops.
    fn retry_web(self: &Arc<Self>) -> Option<mpsc::Sender<()>> {
        let (cancel, cancelled) = mpsc::channel::<()>();
        let server = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("web-retry".into())
            .spawn(move || {
                while let Err(mpsc::RecvTimeoutError::Timeout) = cancelled.recv_timeout(WEB_RETRY) {
                    let Some(server) = server.upgrade() else {
                        return;
                    };
                    if server.stopping() {
                        return;
                    }
                    server.apply_web(None, None);
                }
            });
        match spawned {
            Ok(_) => Some(cancel),
            Err(error) => {
                eprintln!("could not try phone access again: {error}");
                None
            }
        }
    }

    /// How its pairing host stands, and its tailnet listener.
    fn hosting(&self) -> wire::Hosting {
        let tailnet = self.tailnet.lock().unwrap();
        wire::Hosting {
            tailnet: tailnet.switch.enabled.then(|| wire::TailnetStatus {
                address: tailnet
                    .listening
                    .as_ref()
                    .and_then(|listening| listening.address.clone()),
                error: tailnet.error.clone(),
            }),
            ..self.pairing.lock().unwrap().status()
        }
    }

    /// Send `message` to every client on this machine.
    fn tell_local(&self, message: &Value) {
        self.tell(message, |via| via == Via::Local);
    }

    /// Send `message` to every client that came in a way `to` takes.
    fn tell(&self, message: &Value, to: impl Fn(Via) -> bool) {
        for client in &self.state.lock().unwrap().clients {
            if to(client.via) {
                let _ = client.connection.send(message);
            }
        }
    }

    /// Change the machine list with `change`; every client but paired
    /// devices hears the list that follows, and the hub follows it.
    fn change_role(
        self: &Arc<Self>,
        change: impl FnOnce(&mut Role) -> Result<(), String>,
    ) -> Result<Option<Value>, String> {
        let list = {
            let mut role = self.role.lock().unwrap();
            change(&mut role)?;
            wire::machine_list(role.list())
        };
        self.tell(&list, |via| via != Via::Paired);
        self.apply_web(None, None);
        Ok(None)
    }

    /// The paired devices, to every client on this machine.
    fn announce_devices(&self) {
        let devices = self.pairing.lock().unwrap().devices();
        match devices {
            Ok(devices) => self.tell_local(&wire::devices(&devices)),
            Err(error) => eprintln!("could not read the paired devices: {error}"),
        }
    }

    /// Stop every session, once the server is stopping: clients are told,
    /// and the agents asked to exit. The sessions stay saved, with their
    /// latest conversation files, for the next run. The accept loop runs it
    /// before `serve` returns, so the process outlives it: `stop` (the
    /// command) wakes that loop again each time it checks whether the server
    /// is gone.
    fn stop(&self) {
        #[cfg(unix)]
        if let Some(terminals) = &self.terminals {
            terminals.stop();
        }
        // Before the local endpoint closes and `stop` (the command) returns,
        // so a server started next can listen on the same port.
        self.pairing.lock().unwrap().close();
        let serving = {
            let mut web = self.web.lock().unwrap();
            web.retry = None;
            web.running.take()
        };
        if let Some(serving) = serving {
            serving.stop();
        }
        let hub = self.hub.lock().unwrap().take();
        if let Some(hub) = hub {
            hub.stop();
        }
        let ids: Vec<String> = {
            let state = self.state.lock().unwrap();
            state.sessions.iter().map(|s| s.id.clone()).collect()
        };
        for id in &ids {
            self.remember_file(id);
        }
        let (sessions, clients) = {
            let mut state = self.state.lock().unwrap();
            (
                std::mem::take(&mut state.sessions),
                std::mem::take(&mut state.clients),
            )
        };
        for client in &clients {
            for attachment in &client.attached {
                attachment.gate.close();
                let _ = client
                    .connection
                    .send(&wire::detached(&attachment.session, "the server stopped"));
            }
            client.connection.finish();
        }
        // One never started has nothing to stop.
        let processes: Vec<_> = sessions.iter().filter_map(|s| s.process.clone()).collect();
        for process in &processes {
            process.shutdown(STOP_GRACE);
        }
        // Wait for them, so a service manager stopping the server next
        // finds nothing left to kill.
        for process in &processes {
            for _ in 0..(STOP_GRACE.as_millis() / 50 + 20) {
                if process.ended() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        // `finish` only queues what the clients were told: it goes out on
        // each connection's writer thread, which ends with this process.
        let until = Instant::now() + STOP_GRACE;
        for client in &clients {
            while client.connection.unsent() > 0 && Instant::now() < until {
                std::thread::sleep(WAIT_STEP);
            }
        }
    }

    /// A failed checkpoint/history must not stop other bots or the session relay.
    fn reconcile_activations(self: &Arc<Self>) {
        let bots = match crate::bots::list(&self.paths.bots()) {
            Ok(bots) => bots,
            Err(error) => {
                eprintln!("could not check daily bot activations: {error}");
                return;
            }
        };
        let clock = activations::Clock::now();
        let mut queued = Vec::new();
        for bot in bots {
            if self.stopping() {
                break;
            }
            let launching = self.assignment_writes.lock().unwrap();
            let running = self.running_assignment(&launching);
            if let Err(error) =
                activations::reconcile(&self.paths, &bot.id, clock, &mut queued, &running)
            {
                eprintln!(
                    "could not reconcile daily activation for bot {}: {error}",
                    bot.id
                );
            }
        }
        for assignment in queued {
            if self.stopping() {
                break;
            }
            self.start_activated(&assignment.bot_id, &assignment.id);
        }
    }

    /// Whether a bot assignment must stay in its history: its launch is in
    /// flight or its session runs. Called under the assignment lock.
    fn running_assignment<'a>(
        &'a self,
        launching: &'a HashSet<String>,
    ) -> impl Fn(&str, Option<&str>) -> bool + 'a {
        move |assignment, session| {
            launching.contains(assignment)
                || session.is_some_and(|id| self.state.lock().unwrap().available(id))
        }
    }

    /// Start activated work as its owner's `bot_assignment_start` would, once:
    /// work that already has a run (started, or refused with its reason) is
    /// left as it is, so a failure is never retried on its own.
    fn start_activated(self: &Arc<Self>, bot_id: &str, assignment_id: &str) {
        let history = self.paths.bot_assignments(bot_id);
        let untried = {
            let _write = self.assignment_writes.lock().unwrap();
            assignments::run(&history, assignment_id).map(|run| run.is_none())
        };
        if untried == Ok(true)
            && let Err(error) = self.assignment_run(bot_id, assignment_id, true)
        {
            eprintln!("bot {bot_id}: assignment {assignment_id} was not started: {error}");
        }
    }

    /// Act on one message from client `number` and answer it: an error, and
    /// nothing changed, when it is malformed or can't be done. `false` once
    /// the client is gone.
    fn handle(self: &Arc<Self>, number: u64, message: &Value) -> bool {
        if self.state.lock().unwrap().client(number).is_none() {
            return false;
        }
        let reply = match DeviceMessage::parse(message) {
            Ok(parsed) => self.act(number, parsed),
            Err(reason) => Err(reason),
        };
        let reply = match reply {
            Ok(None) => return true,
            Ok(Some(reply)) => reply,
            Err(reason) => wire::error(message, &reason),
        };
        if let Some(client) = self.state.lock().unwrap().client(number) {
            let _ = client.connection.send(&reply);
        }
        true
    }

    fn act(self: &Arc<Self>, number: u64, message: DeviceMessage) -> Result<Option<Value>, String> {
        // How an agent starts is for this machine's own programs to choose.
        let via = || {
            let mut state = self.state.lock().unwrap();
            state.client(number).map(|client| client.via)
        };
        let local = || via() == Some(Via::Local);
        // The machine list is the owner's: read by any client but a
        // paired device, changed only by this machine's programs or its
        // owner over the tailnet.
        let unpaired = |what: &str| {
            if via() == Some(Via::Paired) {
                Err(format!("a paired device may not {what}"))
            } else {
                Ok(())
            }
        };
        let owner = |what: &str| {
            unpaired(what)?;
            if via().is_some_and(Via::is_owner) {
                Ok(())
            } else {
                Err(format!("only this machine's owner may {what}"))
            }
        };
        let choose = |launch: &Option<Launch>, resume: &Option<String>| {
            if (launch.is_some() || resume.is_some()) && !local() {
                Err("only a client on this machine may choose how an agent starts".to_string())
            } else {
                Ok(())
            }
        };
        let only_here = |what: &str| {
            if local() {
                Ok(())
            } else {
                Err(format!("only a client on this machine may {what}"))
            }
        };
        match message {
            DeviceMessage::List => Ok(Some(self.state.lock().unwrap().sessions())),
            DeviceMessage::BotCreate { id, mut bot } => {
                owner("create a private bot")?;
                let cwd = folder(&bot.cwd)
                    .map_err(|_| "cwd must name an existing folder on this machine")?;
                bot.cwd = wire::bot_workspace(cwd.to_str().unwrap_or_default())?;
                let created = {
                    // Hold the server state lock across read and atomic save
                    // so two clients can't each overwrite the other's create.
                    let _state = self.state.lock().unwrap();
                    crate::bots::create(&self.paths.bots(), bot)?
                };
                Ok(Some(wire::bot_created(&id, &created)))
            }
            DeviceMessage::BotList { id } => {
                owner("list private bots")?;
                let bots = {
                    let _state = self.state.lock().unwrap();
                    crate::bots::list(&self.paths.bots())?
                };
                Ok(Some(wire::bots(&id, &bots)))
            }
            DeviceMessage::BotDelete { id, bot_id } => {
                owner("delete a private bot")?;
                // The assignment lock first, as every other writer takes it:
                // no launch can begin while the checks and the removal run.
                let launching = self.assignment_writes.lock().unwrap();
                assignments::check_deletable(&self.paths, &bot_id, &launching)?;
                // The definition goes first, in one atomic save: from then on
                // the bot is gone for every request, and a crash leaves only
                // files no request can reach, never a bot missing its records.
                {
                    let _state = self.state.lock().unwrap();
                    crate::bots::remove(&self.paths.bots(), &bot_id)?;
                }
                // Best effort: an orphan left by a failure here is never read,
                // but it is logged. Sessions and their conversations are not
                // the bot's to remove.
                match self.paths.bot_files(&bot_id) {
                    Ok(files) => {
                        for file in files {
                            if let Err(error) = std::fs::remove_file(&file) {
                                eprintln!(
                                    "could not remove {} of deleted private bot {bot_id}: {error}",
                                    file.display()
                                );
                            }
                        }
                    }
                    Err(error) => eprintln!(
                        "could not list the state folder to clean up deleted private bot {bot_id}: {error:#}"
                    ),
                }
                Ok(Some(wire::bot_deleted(&id, &bot_id)))
            }
            DeviceMessage::BotActivationDailySet { id, bot_id, daily } => {
                owner("configure private bot activations")?;
                let _write = self.assignment_writes.lock().unwrap();
                activations::configure(
                    &self.paths,
                    &bot_id,
                    daily.as_ref(),
                    activations::Clock::now(),
                )?;
                Ok(Some(
                    json!({"type":"bot_activation_daily", "id":id, "botId":bot_id, "daily":daily}),
                ))
            }
            DeviceMessage::BotActivationDailyGet { id, bot_id } => {
                owner("read private bot activations")?;
                let daily = {
                    let _write = self.assignment_writes.lock().unwrap();
                    activations::current(&self.paths, &bot_id)?
                };
                // The machine's clock, so the owner reads the rule's times on it.
                Ok(Some(
                    json!({"type":"bot_activation_daily", "id":id, "botId":bot_id, "daily":daily,
                        "clock":activations::Clock::now().wire()}),
                ))
            }
            DeviceMessage::BotActivationEvent {
                id,
                bot_id,
                work_key,
                occurrence_id,
                text,
            } => {
                owner("admit a private bot activation event")?;
                let assignment = {
                    let launching = self.assignment_writes.lock().unwrap();
                    activations::admit_event(
                        &self.paths,
                        &bot_id,
                        &work_key,
                        &occurrence_id,
                        text,
                        &self.running_assignment(&launching),
                    )?
                };
                self.start_activated(&bot_id, &assignment.id);
                Ok(Some(
                    json!({"type":"bot_activation_queued", "id":id, "assignment":assignment}),
                ))
            }
            DeviceMessage::BotAssignmentSubmit {
                id,
                bot_id,
                submission_id,
                text,
            } => {
                owner("submit a private bot assignment")?;
                let path = crate::assignments::history_path(&self.paths, &bot_id)?;
                let assignment = {
                    let launching = self.assignment_writes.lock().unwrap();
                    crate::assignments::submit(
                        &path,
                        bot_id,
                        submission_id,
                        text,
                        &self.running_assignment(&launching),
                    )?
                };
                Ok(Some(wire::bot_assignment_submitted(&id, &assignment)))
            }
            DeviceMessage::BotAssignmentList { id, bot_id } => {
                owner("list private bot assignments")?;
                let path = crate::assignments::history_path(&self.paths, &bot_id)?;
                let assignments = crate::assignments::list(&path, &bot_id)?;
                // Only read: a run that can't be read is left out, not the list.
                let runs: Vec<_> = {
                    let _read = self.assignment_writes.lock().unwrap();
                    assignments
                        .iter()
                        .filter_map(|record| {
                            Some((&record.id, assignments::run(&path, &record.id).ok()?))
                        })
                        .collect()
                };
                let state = self.state.lock().unwrap();
                let runs: serde_json::Map<_, _> = runs
                    .into_iter()
                    .map(|(id, run)| {
                        let (mut summary, activity) = run_summary(&state, run.as_ref());
                        if let Some(activity) = activity {
                            summary["activity"] = json!(activity.as_str());
                        }
                        (id.clone(), summary)
                    })
                    .collect();
                let mut reply = wire::bot_assignments(&id, &bot_id, &assignments);
                reply["runs"] = runs.into();
                Ok(Some(reply))
            }
            DeviceMessage::BotAssignmentRun {
                id,
                bot_id,
                assignment_id,
                start,
            } => {
                owner(if start {
                    "start a private bot assignment"
                } else {
                    "read a private bot assignment run"
                })?;
                // What a refused start is answered to, as `handle` would.
                let asked = json!({"type": "bot_assignment_start", "id": id});
                let server = self.clone();
                let answer = move || {
                    let run = server.assignment_run(&bot_id, &assignment_id, start)?;
                    let (mut reply, _) = run_summary(&server.state.lock().unwrap(), run.as_ref());
                    reply["type"] = json!("bot_assignment_run");
                    reply["id"] = json!(id);
                    reply["botId"] = json!(bot_id);
                    reply["assignmentId"] = json!(assignment_id);
                    Ok::<_, String>(reply)
                };
                if !start {
                    return answer().map(Some);
                }
                // Its agent may take a while to boot ([`BOT_START_DEADLINE`]):
                // the client's other requests go on meanwhile.
                self.answer_apart(number, "bot-start", move |_| {
                    answer().unwrap_or_else(|reason| wire::error(&asked, &reason))
                })
                .map(|()| None)
                .map_err(|error| format!("could not start it: {error}"))
            }
            DeviceMessage::BotAssignmentReplyAppend { id, reply } => {
                owner("append a private bot assignment reply")?;
                let path = crate::assignments::history_path(&self.paths, &reply.bot_id)?;
                let reply = {
                    let _write = self.assignment_writes.lock().unwrap();
                    crate::assignments::append_reply(&path, reply)?
                };
                Ok(Some(wire::bot_assignment_reply_appended(&id, &reply)))
            }
            DeviceMessage::BotAssignmentReplyList {
                id,
                bot_id,
                assignment_id,
            } => {
                owner("list private bot assignment replies")?;
                let path = crate::assignments::history_path(&self.paths, &bot_id)?;
                let replies = {
                    let _read = self.assignment_writes.lock().unwrap();
                    crate::assignments::list_replies(&path, &bot_id, &assignment_id)?
                };
                Ok(Some(wire::bot_assignment_replies(
                    &id,
                    &bot_id,
                    &assignment_id,
                    &replies,
                )))
            }
            DeviceMessage::TerminalList { .. }
            | DeviceMessage::TerminalOpen { .. }
            | DeviceMessage::TerminalAttach { .. }
            | DeviceMessage::TerminalInput { .. }
            | DeviceMessage::TerminalResize { .. }
            | DeviceMessage::TerminalClose { .. } => {
                // A shell runs programs: whoever may `exec`, refused alike.
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_EXEC.into());
                }
                #[cfg(unix)]
                if let Some(terminals) = &self.terminals {
                    let connection = self
                        .state
                        .lock()
                        .unwrap()
                        .client(number)
                        .map(|client| client.connection.clone())
                        .ok_or("terminal connection is closed")?;
                    return terminals.act(number, &connection, message);
                }
                Err("terminal sessions are unavailable".into())
            }
            DeviceMessage::Host { setting } => {
                only_here("change how devices pair")?;
                if let Some(setting) = setting {
                    self.apply_hosting(Some(setting));
                }
                Ok(Some(self.hosting_message()))
            }
            DeviceMessage::Pair { id, reach } => {
                only_here("change how devices pair")?;
                let link = self.pairing.lock().unwrap().pair(&reach)?;
                Ok(Some(wire::pairing(&id, &link)))
            }
            DeviceMessage::Devices => {
                only_here("change how devices pair")?;
                let devices = self.pairing.lock().unwrap().devices()?;
                Ok(Some(wire::devices(&devices)))
            }
            DeviceMessage::Revoke { key } => {
                only_here("change how devices pair")?;
                self.pairing.lock().unwrap().revoke(&key)?;
                self.announce_devices();
                Ok(None)
            }
            // Every local client hears the `hosting` that follows.
            DeviceMessage::Decide { key, confirmed } => {
                only_here("change how devices pair")?;
                self.pairing.lock().unwrap().decide(&key, confirmed)?;
                Ok(None)
            }
            DeviceMessage::Open {
                id,
                cwd,
                launch,
                resume,
            } => {
                choose(&launch, &resume)?;
                let session = self.open(&cwd, launch, resume)?;
                Ok(Some(wire::opened(&id, &session)))
            }
            DeviceMessage::Restart {
                session,
                cwd,
                launch,
                resume,
            } => {
                choose(&launch, &resume)?;
                self.restart(&session, &cwd, launch, resume).map(|()| None)
            }
            DeviceMessage::Browse { id, path } => {
                let (path, entries) = browse(&path)?;
                Ok(Some(wire::folder(&id, &path, &entries)))
            }
            // Whoever may browse this machine, within a session's folder.
            DeviceMessage::ReadFile { id, session, path } => {
                let cwd = {
                    let mut state = self.state.lock().unwrap();
                    state.session(&session).ok_or(NO_SESSION)?.cwd.clone()
                };
                let read = read_session_file(&cwd, &path)?;
                Ok(Some(wire::file(&id, &read)))
            }
            // As `read_file`: whoever may browse this machine.
            DeviceMessage::GitRead { id, session, view } => {
                let cwd = {
                    let mut state = self.state.lock().unwrap();
                    state.session(&session).ok_or(NO_SESSION)?.cwd.clone()
                };
                let read = crate::git::read(&cwd, view)?;
                Ok(Some(wire::git(&id, &read)))
            }
            DeviceMessage::Close { session, undo } => {
                let mut state = self.state.lock().unwrap();
                // Another client still follows it: a close it could undo
                // only lets go of this client, as a detach.
                let followed = state.clients.iter().any(|client| {
                    client.number != number && client.attached.iter().any(|a| a.session == session)
                });
                let found = state.session(&session).ok_or(NO_SESSION)?;
                if found.ended.is_some() || (undo.is_none() && found.process.is_none()) {
                    // Its agent is gone already, or never started: closing
                    // only unlists it.
                    state.sessions.retain(|s| s.id != session);
                    state.persist(&self.saved_path());
                    state.announce();
                } else if undo.is_some() && followed {
                    drop(state);
                    return Ok(self.detach(number, &session).unwrap_or(None));
                } else if let Some(secs) = undo {
                    // A newer close replaces the timer of an older one.
                    let (pending, cancelled) = mpsc::channel();
                    found.closed = Some(pending);
                    state.persist(&self.saved_path());
                    state.announce();
                    drop(state);
                    eprintln!("session {session}: closed, undoable for {secs} s");
                    self.close_later(&session, cancelled, Duration::from_secs(secs));
                } else if let Some(process) = &found.process {
                    found.closing = true;
                    process.shutdown(STOP_GRACE);
                }
                Ok(None)
            }
            DeviceMessage::Attach { session } => self.attach(number, session).map(|()| None),
            DeviceMessage::Detach { session } => self.detach(number, &session),
            DeviceMessage::Request {
                session,
                id,
                command,
            } => self.request(number, &session, id, |tag| {
                wire::tagged_command(command, tag)
            }),
            // Tagged with the attachment, so its answer reaches only it.
            DeviceMessage::Desktop {
                session,
                id,
                payload,
            } => self.request(number, &session, id, |tag| {
                wire::desktop_command(&payload, tag)
            }),
            DeviceMessage::Answer {
                session,
                id,
                answer,
            } => {
                let mut state = self.state.lock().unwrap();
                let attached = state
                    .client(number)
                    .is_some_and(|client| client.attached.iter().any(|a| a.session == session));
                if !attached {
                    return Err(NOT_ATTACHED.into());
                }
                let found = state.session(&session).ok_or(NO_SESSION)?;
                answer_question(found, &id, answer)?;
                state.touched(&session);
                Ok(None)
            }
            DeviceMessage::Tailnet { enabled } => {
                only_here("switch listening on the tailnet")?;
                match enabled {
                    // Every local client hears the `hosting` that follows.
                    Some(enabled) => {
                        self.apply_tailnet(Some(enabled));
                        Ok(None)
                    }
                    None => Ok(Some(self.hosting_message())),
                }
            }
            DeviceMessage::Web { enabled, port } => {
                only_here("switch phone access")?;
                if enabled.is_none() && port.is_none() {
                    return Ok(Some(self.hosting_message()));
                }
                // Every local client hears the `hosting` that follows.
                self.apply_web(enabled, port);
                Ok(None)
            }
            DeviceMessage::MakeHost { machines } => {
                owner("make this machine the host")?;
                self.change_role(|role| role.make_host(machines))
            }
            DeviceMessage::Machines => {
                unpaired("read the machine list")?;
                Ok(Some(wire::machine_list(self.role.lock().unwrap().list())))
            }
            DeviceMessage::PutMachines { machines } => {
                owner("change the machine list")?;
                self.change_role(|role| role.put(machines))
            }
            DeviceMessage::StepDown { host } => {
                owner("change which machine is the host")?;
                self.change_role(|role| role.step_down(host))
            }
            // An ntfy topic's URL is as good as a password: read only by
            // whoever may change it.
            DeviceMessage::Notify { ntfy } => {
                owner("change its notifications")?;
                let dir = &self.paths.dir;
                let mut channels = crate::notify::Channels::load(dir);
                if let Some(ntfy) = ntfy {
                    channels = channels.with_ntfy(ntfy);
                    channels.save(dir).map_err(|error| format!("{error:#}"))?;
                }
                let phones = crate::push::Store::load(dir).list().len();
                Ok(Some(wire::notify_status(&channels.status(phones))))
            }
            // Running a program here is the owner's (`Via::runs_programs`).
            DeviceMessage::Exec { id, exec } => {
                if via().is_some_and(Via::runs_programs) {
                    Ok(self.exec(number, id, exec))
                } else {
                    Ok(Some(wire::exec_error(&id, NOT_OWNER_EXEC)))
                }
            }
            // This machine's memory is its owner's, as running a program
            // here is; read on a thread of its own, as an exec runs.
            DeviceMessage::Engram { id, read } => {
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_ENGRAM.into());
                }
                self.answer_apart(number, "engram", move |_| {
                    match crate::engram::read(&read) {
                        Ok(answer) => wire::engram_result(&id, &answer),
                        Err(error) => json!({"type": "error", "id": id, "message": error}),
                    }
                })
                .map(|()| None)
                .map_err(|error| format!("could not read Engram: {error}"))
            }
            // This machine's files are its owner's too: listed and read,
            // never written, on a thread of their own.
            DeviceMessage::FsList {
                id,
                path,
                show_ignored,
            } => {
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_FILES.into());
                }
                self.answer_apart(number, "fs-list", move |_| {
                    match crate::files::list(&path, show_ignored) {
                        Ok(entries) => wire::fs_list_result(&id, &entries),
                        Err(error) => json!({"type": "error", "id": id, "message": error}),
                    }
                })
                .map(|()| None)
                .map_err(|error| format!("could not list it: {error}"))
            }
            DeviceMessage::FsRead { id, path, limit } => {
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_FILES.into());
                }
                self.answer_apart(number, "fs-read", move |_| {
                    match crate::files::read(&path, limit) {
                        Ok(file) => wire::fs_read_result(&id, &file),
                        Err(error) => json!({"type": "error", "id": id, "message": error}),
                    }
                })
                .map(|()| None)
                .map_err(|error| format!("could not read it: {error}"))
            }
            // Signing in to a provider here writes this machine's
            // credentials: the owner's, as running a program here is.
            DeviceMessage::LoginOpen { id } => {
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_LOGIN.into());
                }
                let connection = self
                    .state
                    .lock()
                    .unwrap()
                    .client(number)
                    .map(|client| client.connection.clone())
                    .ok_or("the client's connection is closed")?;
                self.logins.open(number, &id, connection).map(|()| None)
            }
            DeviceMessage::LoginInput { id, request } => {
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_LOGIN.into());
                }
                self.logins.input(number, &id, &request).map(|()| None)
            }
            DeviceMessage::LoginClose { id } => {
                if !via().is_some_and(Via::runs_programs) {
                    return Err(NOT_OWNER_LOGIN.into());
                }
                self.logins.close(number, &id).map(|()| None)
            }
            // Sent on a thread of its own: a slow service holds up nothing
            // else this client asked for.
            DeviceMessage::NotifyTest { channel } => {
                owner("change its notifications")?;
                let server = self.clone();
                std::thread::Builder::new()
                    .name("notify-test".into())
                    .spawn(move || {
                        let outcome = crate::notify::test(&server.paths.dir, channel);
                        let reply = wire::notify_tested(channel, &outcome);
                        if let Some(client) = server.state.lock().unwrap().client(number) {
                            let _ = client.connection.send(&reply);
                        }
                    })
                    .map_err(|error| format!("could not send a test: {error}"))?;
                Ok(None)
            }
        }
    }

    /// Run `exec` for client `number` on a thread of its own, so its other
    /// messages go on meanwhile, and answer it under `id` once it ends;
    /// `exec_error` now when no thread can run it. It is stopped when the
    /// client's connection closes (it left, or was revoked).
    fn exec(self: &Arc<Self>, number: u64, id: String, exec: wire::Exec) -> Option<Value> {
        let answer_id = id.clone();
        let spawned = self.answer_apart(number, "exec", move |connection| {
            let gone = || connection.incoming().is_closed();
            match crate::exec::run(&exec, gone) {
                Ok(output) => wire::exec_result(&answer_id, &output),
                Err(error) => wire::exec_error(&answer_id, &error),
            }
        });
        match spawned {
            Ok(()) => None,
            Err(error) => Some(wire::exec_error(&id, &format!("could not run it: {error}"))),
        }
    }

    /// Make client `number`'s answer with `work` on a thread named `name`,
    /// so its other messages go on meanwhile, and send it once made; why
    /// not when no thread can make it. Nothing when the client is gone.
    fn answer_apart(
        self: &Arc<Self>,
        number: u64,
        name: &str,
        work: impl FnOnce(&Connection) -> Value + Send + 'static,
    ) -> std::io::Result<()> {
        let client = {
            let mut state = self.state.lock().unwrap();
            state
                .client(number)
                .map(|client| (client.connection.clone(), client.exec_turn.clone()))
        };
        let Some((connection, turn)) = client else {
            return Ok(());
        };
        std::thread::Builder::new()
            .name(name.into())
            .spawn(move || {
                let reply = work(&connection);
                // Its turn, then once the client caught up, as a forwarder
                // waits: answers ending together never pile up unread
                // past the connection's bound, which would close it.
                let _turn = turn.lock().unwrap();
                while connection.unsent() > WINDOW && !connection.incoming().is_closed() {
                    std::thread::sleep(WAIT_STEP);
                }
                let _ = connection.send(&reply);
            })
            .map(drop)
    }

    /// Write client `number`'s command to attached `session`'s agent, its
    /// response to come back under the client's `id`; `command` is given
    /// the attachment's number.
    fn request(
        &self,
        number: u64,
        session: &str,
        id: String,
        command: impl FnOnce(u64) -> Result<Value, String>,
    ) -> Result<Option<Value>, String> {
        let mut state = self.state.lock().unwrap();
        let attachment = state
            .client(number)
            .and_then(|client| client.attached.iter().find(|a| a.session == session))
            .ok_or(NOT_ATTACHED)?;
        let command = command(attachment.number)?;
        let process = attachment
            .process
            .upgrade()
            .ok_or("that session's agent stopped")?;
        // Held while the command is written, so its response can't reach
        // the forwarder before its id is known.
        let mut pending = attachment.pending.lock().unwrap();
        let ours = process.relay(command).map_err(|err| format!("{err:#}"))?;
        pending.insert(ours, id);
        Ok(None)
    }

    /// Start an agent in `cwd` (`~` is this account's home), by `launch`
    /// when given, resuming `resume`; list it and save it.
    fn open(
        self: &Arc<Self>,
        cwd: &str,
        launch: Option<Launch>,
        resume: Option<String>,
    ) -> Result<String, String> {
        let cwd = folder(cwd)?;
        let title = folder_title(&cwd);
        let id = saved::new_id();
        eprintln!("session {id}: started in {}", cwd.display());
        self.start(Start {
            id: id.clone(),
            title,
            cwd,
            launch,
            bot_id: None,
            resume,
            restored: false,
        })?;
        Ok(id)
    }

    fn assignment_run(
        self: &Arc<Self>,
        bot_id: &str,
        assignment_id: &str,
        start: bool,
    ) -> Result<Option<Run>, String> {
        let bot = assignments::definition(&self.paths, bot_id)?;
        let history = self.paths.bot_assignments(bot_id);
        let (assignment, mut run, cwd, spec) = {
            let mut launching = self.assignment_writes.lock().unwrap();
            let assignment = assignments::list(&history, bot_id)?
                .into_iter()
                .find(|record| record.id == assignment_id)
                .ok_or("private bot assignment not found")?;
            let stored = assignments::run(&history, assignment_id)?;
            if !start || stored.as_ref().is_some_and(|run| run.session_id.is_some()) {
                return Ok(stored);
            }
            let prepare = || {
                let cwd = folder(&bot.spec.cwd)
                    .map_err(|_| "the bot workspace is unavailable".to_owned())?;
                let spec = bot_backend(&cwd)?;
                Ok::<_, String>((cwd, spec))
            };
            let (cwd, spec) = match prepare() {
                Ok(prepared) => prepared,
                Err(reason) => {
                    assignments::save_run(
                        &history,
                        assignment_id,
                        &Run {
                            session_id: None,
                            outcome: Outcome::NotDelivered(reason.clone()),
                        },
                    )?;
                    return Err(reason);
                }
            };
            let run = Run {
                session_id: Some(saved::new_id()),
                outcome: Outcome::NotDelivered("the assignment prompt was not sent".into()),
            };
            assignments::save_run(&history, assignment_id, &run)?;
            launching.insert(assignment_id.to_owned());
            (assignment, run, cwd, spec)
        };
        // Until it is a session or has failed, rotation keeps it.
        let result = self.launch_assignment(bot, &history, assignment, &mut run, cwd, spec);
        self.assignment_writes.lock().unwrap().remove(assignment_id);
        result.map(|()| Some(run))
    }

    fn launch_assignment(
        self: &Arc<Self>,
        bot: wire::BotDefinition,
        history: &Path,
        assignment: wire::BotAssignment,
        run: &mut Run,
        cwd: PathBuf,
        spec: LaunchSpec,
    ) -> Result<(), String> {
        let (bot_id, assignment_id) = (bot.id.as_str(), assignment.id.as_str());
        let session_id = run.session_id.clone().expect("the launch is reserved");
        let save_outcome = |run: &mut Run, outcome| {
            run.outcome = outcome;
            let _write = self.assignment_writes.lock().unwrap();
            assignments::save_run(history, assignment_id, run)
        };
        let launch = || {
            let (process, incoming, file) = self.spawn_bot(&spec, bot_id, None)?;
            let start = Start {
                id: session_id,
                title: bot.spec.name,
                cwd,
                launch: None,
                bot_id: Some(bot_id.to_owned()),
                resume: Some(file),
                restored: false,
            };
            self.save_bot_conversation(&start)?;
            Ok::<_, String>((start, process, incoming))
        };
        let (start, process, incoming) = match launch() {
            Ok(launch) => launch,
            Err(reason) => {
                save_outcome(run, Outcome::NotDelivered(reason.clone()))?;
                return Err(reason);
            }
        };
        // First save the native conversation path, then mark the send as
        // uncertain before touching stdin.
        save_outcome(run, Outcome::Unconfirmed)?;
        if self.stopping() {
            let reason = "the server is stopping";
            save_outcome(run, Outcome::NotDelivered(reason.into()))?;
            return Err(reason.into());
        }
        let message = format!(
            "Bot instructions:\n{}\n\nAssignment:\n{}",
            bot.spec.instructions, assignment.text
        );
        let delivered = process
            .request_blocking(json!({"type":"prompt", "message":message}), FILE_DEADLINE)
            .is_ok();
        self.register(start, process, incoming)?;
        if delivered {
            save_outcome(run, Outcome::Delivered)?;
        }
        Ok(())
    }

    /// Where an earlier version kept this bot's conversations.
    fn legacy_bot_sessions(&self, bot_id: &str) -> Option<PathBuf> {
        let state = dunce::canonicalize(&self.paths.dir).ok()?;
        Some(state.join(format!("bot-profiles/{bot_id}/agent/sessions")))
    }

    fn save_bot_conversation(&self, start: &Start) -> Result<(), String> {
        let path = self.saved_path();
        let mut state = self.state.lock().unwrap();
        if state.stopping {
            return Err("the server is stopping".into());
        }
        state.parked_bots.push((
            Saved {
                id: start.id.clone(),
                title: start.title.clone(),
                cwd: start.cwd.display().to_string(),
                session_file: start.resume.clone(),
                launch: None,
                bot_id: start.bot_id.clone(),
            },
            None,
        ));
        if let Err(error) = state.save(&path).and_then(|()| saved::sync_parent(&path)) {
            state.parked_bots.pop();
            eprintln!("could not save the bot conversation: {error:#}");
            return Err("could not save the bot conversation before delivery".into());
        }
        Ok(())
    }

    /// Start the agent from `spec`, the account's ordinary launch, in the
    /// permission mode any session of the account starts in, and check its
    /// conversation file, which it has [`Server::bot_start`] to name,
    /// before exposing it or sending any assignment text.
    fn spawn_bot(
        &self,
        spec: &LaunchSpec,
        bot_id: &str,
        resume: Option<&str>,
    ) -> Result<(Arc<PiProcess>, async_channel::Receiver<Incoming>, String), String> {
        let legacy = resume.and_then(|_| self.legacy_bot_sessions(bot_id));
        let mut spec = spec.clone();
        if let Some(file) = resume {
            if !bot_conversation(legacy.as_deref(), file, true) {
                return Err(
                    "the bot conversation file is unavailable in this account's sessions folder"
                        .into(),
                );
            }
            spec.args.extend(["--session".into(), file.to_owned()]);
        }
        let (process, incoming) = PiProcess::spawn(&spec).map_err(|err| format!("{err:#}"))?;
        let file_error =
            "the bot session did not report a conversation in this account's sessions folder";
        let state = process
            .request_blocking(json!({"type":"get_state"}), self.bot_start)
            .map_err(|_| file_error)?;
        let file = state.data["sessionFile"]
            .as_str()
            .filter(|file| {
                bot_conversation(legacy.as_deref(), file, resume.is_some())
                    && resume.is_none_or(|want| want == *file)
            })
            .ok_or(file_error)?;
        Ok((process, incoming, file.to_owned()))
    }

    /// Start an agent in `cwd` as the server resolves `gentle-shell`, with
    /// what a local tab's `launch` adds (its allowed variables, the app's
    /// instructions, extensions and toolchain folders), resuming the
    /// conversation in `resume`.
    fn spawn_agent(
        cwd: &std::path::Path,
        launch: Option<&Launch>,
        resume: Option<&str>,
    ) -> Spawned {
        let mut spec = match launch {
            Some(launch) => pi_rpc::resolve_backend_with(cwd, &launch.options()),
            None => pi_rpc::resolve_backend(cwd),
        }
        .map_err(|err| format!("{err:#}"))?;
        if let Some(launch) = launch {
            spec.env.extend(
                launch
                    .env
                    .iter()
                    .map(|(key, value)| (key.clone(), value.into())),
            );
        }
        if let Some(file) = resume {
            spec.args.push("--session".into());
            spec.args.push(file.to_string());
        }
        PiProcess::spawn(&spec).map_err(|err| format!("{err:#}"))
    }

    /// Start a session's agent as `start` says, then list and save it and
    /// follow its agent.
    fn start(self: &Arc<Self>, mut start: Start) -> Result<(), String> {
        let (process, incoming) = if let Some(bot_id) = &start.bot_id {
            let spec = bot_backend(&start.cwd)?;
            let (process, incoming, file) =
                self.spawn_bot(&spec, bot_id, start.resume.as_deref())?;
            start.resume = Some(file);
            (process, incoming)
        } else {
            (self.spawn)(&start.cwd, start.launch.as_ref(), start.resume.as_deref())?
        };
        self.register(start, process, incoming)
    }

    /// List and save the session `start` describes, whose agent `process`
    /// runs already, and follow it.
    fn register(
        self: &Arc<Self>,
        start: Start,
        process: Arc<PiProcess>,
        incoming: async_channel::Receiver<Incoming>,
    ) -> Result<(), String> {
        let id = start.id.clone();
        self.add(start, Some(process))?;
        self.follow_later(&id, 0, incoming)?;
        self.remember_file_later(&id);
        Ok(())
    }

    /// List and save the session `start` describes, with its agent
    /// `process`, or none until a client opens it.
    fn add(&self, start: Start, process: Option<Arc<PiProcess>>) -> Result<(), String> {
        let id = start.id;
        {
            let mut state = self.state.lock().unwrap();
            if state.stopping {
                if let Some(process) = process {
                    process.shutdown(STOP_GRACE);
                }
                return Err("the server is stopping".into());
            }
            // A title saved unlike its folder is one the conversation gave
            // it before the restart: it stays until the agent names it.
            let title_source = if start.title == folder_title(&start.cwd) {
                TitleSource::Folder
            } else {
                TitleSource::Restored
            };
            state.sessions.push(Session {
                id: id.clone(),
                title: start.title,
                title_source,
                cwd: start.cwd,
                process,
                starting: false,
                generation: 0,
                launch: start.launch,
                bot_id: start.bot_id,
                questions: Vec::new(),
                running: false,
                background: Default::default(),
                ended: None,
                closing: false,
                closed: None,
                activity: Activity::Idle,
                since: now_ms(),
                session_file: start.resume,
                restored: start.restored,
            });
            state.parked_bots.retain(|(saved, _)| saved.id != id);
            state.persist(&self.saved_path());
            state.announce();
        }
        Ok(())
    }

    /// Wait, with the state's lock `state`, until no start of session `id`'s
    /// agent is under way ([`Session::starting`]).
    fn wait_start<'a>(
        &self,
        mut state: std::sync::MutexGuard<'a, State>,
        id: &str,
    ) -> Result<std::sync::MutexGuard<'a, State>, String> {
        while state.session(id).ok_or(NO_SESSION)?.starting {
            state = self.started.wait(state).unwrap();
        }
        Ok(state)
    }

    /// Start session `id`'s agent if it was brought back after a restart and
    /// no client opened it since, or its start failed, resuming its
    /// conversation file. Out of the state's lock, finding `gentle-shell`
    /// may read the login PATH; one start at a time for the session
    /// ([`Session::starting`]). One that fails lists the session as `error`,
    /// with why, until a later call starts it.
    fn ensure_started(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let (cwd, launch, bot_id, resume, generation) = {
            let state = self.state.lock().unwrap();
            let mut state = self.wait_start(state, id)?;
            let session = state.session(id).ok_or(NO_SESSION)?;
            if session.process.is_some() {
                return Ok(());
            }
            session.starting = true;
            (
                session.cwd.clone(),
                session.launch.clone(),
                session.bot_id.clone(),
                session.session_file.clone(),
                session.generation,
            )
        };
        let guard = StartGuard { server: self, id };
        // A bot resumes only its own conversation, as its restore does.
        let spawned = match &bot_id {
            Some(bot_id) => bot_backend(&cwd)
                .and_then(|spec| self.spawn_bot(&spec, bot_id, resume.as_deref()))
                .map(|(process, incoming, _)| (process, incoming)),
            None => (self.spawn)(&cwd, launch.as_ref(), resume.as_deref()),
        };
        drop(guard);
        let incoming = {
            let mut state = self.state.lock().unwrap();
            let stopping = state.stopping;
            if let Some(session) = state.live(id, generation) {
                session.starting = false;
            }
            self.started.notify_all();
            match (state.live(id, generation).filter(|_| !stopping), spawned) {
                (Some(session), Ok((process, incoming))) => {
                    session.process = Some(process);
                    session.ended = None;
                    state.touched(id);
                    incoming
                }
                (Some(session), Err(why)) => {
                    session.ended = Some(format!("could not start the agent: {why}"));
                    state.touched(id);
                    return Err(why);
                }
                // Closed or the server stopping meanwhile.
                (None, Ok((process, _))) => {
                    process.shutdown(STOP_GRACE);
                    return Ok(());
                }
                (None, Err(why)) => return Err(why),
            }
        };
        eprintln!("session {id}: its agent started for a client");
        self.follow_later(id, generation, incoming)?;
        self.remember_file_later(id);
        Ok(())
    }

    /// Follow generation `generation` of session `id`'s agent on a thread.
    fn follow_later(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        incoming: async_channel::Receiver<Incoming>,
    ) -> Result<(), String> {
        let server = self.clone();
        let session = id.to_string();
        std::thread::Builder::new()
            .name(format!("session-{id}"))
            .spawn(move || server.follow(&session, generation, &incoming))
            .map(|_| ())
            .map_err(|err| err.to_string())
    }

    /// Stop session `id`'s agent and start it again in `cwd`, by `launch`
    /// (else as it was started), resuming `resume`, under the same id.
    /// Every client attached is told `detached` once the new agent runs, so
    /// it attaches again to it; one that failed to start leaves the session
    /// listed as `error`, with why.
    fn restart(
        self: &Arc<Self>,
        id: &str,
        cwd: &str,
        launch: Option<Launch>,
        resume: Option<String>,
    ) -> Result<(), String> {
        let cwd = folder(cwd)?;
        // Out of the way first: the attachments end quietly, and the old
        // agent's exit is no failure.
        let (old, launch, bot, resume, attached) = {
            // After a start under way, whose agent is then the old one.
            let state = self.state.lock().unwrap();
            let mut state = self.wait_start(state, id)?;
            let session = state.session(id).ok_or(NO_SESSION)?;
            let (bot, resume) = if let Some(bot_id) = session.bot_id.clone() {
                if launch.is_some() {
                    return Err("a bot session does not accept a launch override".into());
                }
                let file = session
                    .session_file
                    .as_ref()
                    .ok_or("the bot conversation file is unavailable")?;
                if cwd != session.cwd || resume.as_ref().is_some_and(|resume| resume != file) {
                    return Err(
                        "a bot session restarts in its original workspace and conversation".into(),
                    );
                }
                if !bot_conversation(self.legacy_bot_sessions(&bot_id).as_deref(), file, true) {
                    return Err(
                        "the bot conversation file is unavailable in this account's sessions folder"
                            .into(),
                    );
                }
                (Some((bot_backend(&cwd)?, bot_id)), Some(file.clone()))
            } else {
                (None, resume)
            };
            session.starting = true;
            session.closing = true;
            // Restarted: a close waiting to stop it is undone.
            session.closed = None;
            session.generation += 1;
            let launch = if bot.is_some() {
                None
            } else {
                launch.or_else(|| session.launch.clone())
            };
            // None when it never started: it just starts now.
            let old = session.process.clone();
            let mut attached = Vec::new();
            for client in &mut state.clients {
                client.attached.retain(|attachment| {
                    if attachment.session != id {
                        return true;
                    }
                    attachment.gate.close();
                    attached.push(client.connection.clone());
                    false
                });
            }
            (old, launch, bot, resume, attached)
        };
        // The conversation file is written by one agent at a time.
        if let Some(old) = old {
            old.shutdown(STOP_GRACE);
            for _ in 0..(STOP_GRACE.as_millis() / 50 + 20) {
                if old.ended() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let guard = StartGuard { server: self, id };
        let spawned = match bot {
            Some((spec, bot_id)) => self
                .spawn_bot(&spec, &bot_id, resume.as_deref())
                .map(|(process, incoming, _)| (process, incoming)),
            None => (self.spawn)(&cwd, launch.as_ref(), resume.as_deref()),
        };
        drop(guard);
        let mut state = self.state.lock().unwrap();
        if let Some(session) = state.session(id) {
            session.starting = false;
        }
        self.started.notify_all();
        let Some(session) = state.session(id) else {
            // Closed meanwhile.
            if let Ok((process, _)) = spawned {
                process.shutdown(STOP_GRACE);
            }
            return Err(NO_SESSION.into());
        };
        session.closing = false;
        session.questions.clear();
        session.running = false;
        session.restored = false;
        session.cwd = cwd;
        session.launch = launch;
        let generation = session.generation;
        let started = match spawned {
            Ok((process, incoming)) => {
                session.process = Some(process);
                session.ended = None;
                session.session_file = resume;
                Some(incoming)
            }
            Err(why) => {
                session.ended = Some(format!("could not start the agent again: {why}"));
                None
            }
        };
        state.refresh(id);
        state.persist(&self.saved_path());
        state.announce();
        for connection in attached {
            let _ = connection.send(&wire::detached(id, "the session's agent restarted"));
        }
        drop(state);
        eprintln!("session {id}: restarted");
        if let Some(incoming) = started {
            self.follow_later(id, generation, incoming)?;
            self.remember_file_later(id);
        }
        Ok(())
    }

    /// Read session `id`'s agent stream until it exits: its dialogs, its
    /// stderr to the log, and its end.
    fn follow(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        incoming: &async_channel::Receiver<Incoming>,
    ) {
        let mut exit = None;
        while let Ok(item) = incoming.recv_blocking() {
            match item {
                Incoming::Ui(request) if request.method.is_dialog() => {
                    if let Some(timeout) = request.timeout {
                        self.expire_later(id, request.id.clone(), timeout);
                    }
                    let mut state = self.state.lock().unwrap();
                    if let Some(session) = state.live(id, generation) {
                        session.questions.push(request);
                        state.touched(id);
                    }
                }
                Incoming::Event(event) => {
                    let mut state = self.state.lock().unwrap();
                    if let Some(session) = state.live(id, generation) {
                        // Its name or first prompt: what the desktop's tab
                        // calls it, so the list says the same.
                        let folder = folder_title(&session.cwd);
                        if retitle(
                            &event,
                            &mut session.title,
                            &mut session.title_source,
                            &folder,
                        ) {
                            state.persist(&self.saved_path());
                            state.announce();
                            continue;
                        }
                        match event["type"].as_str() {
                            Some("agent_start") => {
                                session.running = true;
                                // It runs again: no longer just restored.
                                // The list goes out below, as it starts
                                // working.
                                session.restored = false;
                            }
                            // A subagent or job it started, or one ending:
                            // its tool's result, then its notice.
                            Some("tool_execution_end")
                                if note_background(
                                    &mut session.background,
                                    &event["result"]["details"],
                                ) => {}
                            Some("message_end")
                                if event["message"]["role"] == "custom"
                                    && note_background(
                                        &mut session.background,
                                        &event["message"]["details"],
                                    ) => {}
                            Some("agent_settled") => {
                                session.running = false;
                                // An aborted run ends its dialogs, as the
                                // taps take it (`PiProcess::tap`).
                                if event["aborted"] == true {
                                    session.questions.clear();
                                }
                                // A run may have started its conversation
                                // file, or another one (`/new`, `/resume`).
                                self.remember_file_later(id);
                            }
                            _ => continue,
                        }
                        state.touched(id);
                    }
                }
                Incoming::Stderr(line) => eprintln!("session {id}: {line}"),
                Incoming::Exited(code) => {
                    eprintln!("session {id}: agent exited ({code:?})");
                    exit = Some(code);
                    break;
                }
                Incoming::Ui(_) => {}
            }
        }
        let mut state = self.state.lock().unwrap();
        let stopping = state.stopping;
        // Gone already when the server stops.
        let Some(session) = state.live(id, generation) else {
            return;
        };
        match ended_by(exit, session.closing || stopping) {
            None => {
                state.sessions.retain(|session| session.id != id);
                state.persist(&self.saved_path());
            }
            Some(why) => {
                session.ended = Some(why);
                session.running = false;
                session.background.clear();
                session.questions.clear();
                state.refresh(id);
            }
        }
        state.announce();
    }

    /// Client `number` stops following `session`, which runs on.
    fn detach(&self, number: u64, session: &str) -> Result<Option<Value>, String> {
        let mut state = self.state.lock().unwrap();
        let client = state.client(number).ok_or(NOT_ATTACHED)?;
        let at = client
            .attached
            .iter()
            .position(|attachment| attachment.session == session)
            .ok_or(NOT_ATTACHED)?;
        client.attached.remove(at);
        Ok(Some(wire::detached(session, "the client detached")))
    }

    /// Stop session `id`'s agent once `after` passes, unless its close was
    /// undone meanwhile (an attach, a restart), replaced, or overtaken by a
    /// close without undo. Undone or replaced, the close's sender is
    /// dropped, which wakes this timer to end at once.
    fn close_later(self: &Arc<Self>, id: &str, cancelled: mpsc::Receiver<()>, after: Duration) {
        let server = Arc::downgrade(self);
        let id = id.to_string();
        std::thread::spawn(move || {
            if !matches!(
                cancelled.recv_timeout(after),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                return;
            }
            let Some(server) = server.upgrade() else {
                return;
            };
            let mut state = server.state.lock().unwrap();
            // Still its close: undone or replaced since, the sender is gone.
            let current = matches!(cancelled.try_recv(), Err(mpsc::TryRecvError::Empty));
            let pending = state.session(&id).filter(|s| current && !s.closing);
            let Some(session) = pending else {
                return;
            };
            eprintln!("session {id}: closed");
            match session.process.clone().filter(|_| session.ended.is_none()) {
                Some(process) => {
                    session.closing = true;
                    process.shutdown(STOP_GRACE);
                }
                // Its agent stopped on its own meanwhile, or never started.
                None => {
                    state.sessions.retain(|s| s.id != id);
                    state.announce();
                }
            }
        });
    }

    /// Resolve the dialog `question` of session `id` as unanswered once its
    /// `timeout` (ms) passes, as the agent itself does then.
    fn expire_later(self: &Arc<Self>, id: &str, question: String, timeout: u64) {
        let server = Arc::downgrade(self);
        let id = id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(timeout));
            let Some(server) = server.upgrade() else {
                return;
            };
            let mut state = server.state.lock().unwrap();
            if let Some(session) = state.session(&id) {
                let open = session.questions.len();
                session.questions.retain(|q| q.id != question);
                if session.questions.len() < open {
                    if let Some(process) = &session.process {
                        process.expire_ui(&question);
                    }
                    state.touched(&id);
                }
            }
        });
    }

    /// Attach client `number` to `session`: a tap on its agent, and the
    /// requests whose answers make the snapshot, before any record goes.
    /// An agent that has written nothing yet is still starting (its answers
    /// wait until it is up), as is one restored after a restart and started
    /// by this attach: the client gets [`starting_snapshot`] at once.
    fn attach(self: &Arc<Self>, number: u64, session: String) -> Result<(), String> {
        let started = Instant::now();
        self.ensure_started(&session)?;
        let mut state = self.state.lock().unwrap();
        let (process, file) = match state.session(&session) {
            None => return Err(NO_SESSION.into()),
            Some(found) => match (&found.ended, &found.process) {
                (Some(why), _) => return Err(format!("that session's agent stopped: {why}")),
                (None, None) => return Err("that session's agent is starting again".into()),
                (None, Some(process)) => (process.clone(), found.session_file.clone()),
            },
        };
        let starting = process.first_record().is_none();
        let client = state.client(number).ok_or(NOT_ATTACHED)?;
        if client.attached.iter().any(|a| a.session == session) {
            return Err("this client is already attached to that session".into());
        }
        let (sink, records) = async_channel::bounded(BACKLOG);
        process.tap(sink);
        let asked = (|| {
            let messages = process.relay(json!({"type": "get_messages"}))?;
            anyhow::Ok((messages, process.relay(json!({"type": "get_state"}))?))
        })();
        let (messages, state_id) = asked.map_err(|err| format!("{err:#}"))?;
        let serial = self.next();
        let pending = Pending::default();
        let gate = Gate::default();
        let forwarder = Forwarder {
            session: session.clone(),
            tag: serial,
            connection: client.connection.clone(),
            records: records.clone(),
            pending: pending.clone(),
            gate: gate.clone(),
            process: Arc::downgrade(&process),
            started,
        };
        client.attached.push(Attachment {
            session: session.clone(),
            number: serial,
            pending,
            gate,
            process: Arc::downgrade(&process),
            records,
        });
        // Attached again: a close waiting to stop it is undone.
        if let Some(found) = state.session(&session)
            && found.closed.take().is_some()
        {
            eprintln!("session {session}: close undone");
            state.persist(&self.saved_path());
            state.announce();
        }
        drop(state);
        let server = self.clone();
        std::thread::Builder::new()
            .name("forward".into())
            .spawn(move || {
                let early =
                    starting.then(|| starting_snapshot(&forwarder.session, file.as_deref()));
                let end = forwarder.run(early, &messages, &state_id);
                server.ended(number, serial, end);
            })
            .map(|_| ())
            .map_err(|err| err.to_string())
    }

    /// Attachment `serial` of client `number` stopped forwarding: a client
    /// that fell behind is dropped, one whose agent stopped is told.
    fn ended(&self, number: u64, serial: u64, end: End) {
        let mut state = self.state.lock().unwrap();
        let Some(client) = state.client(number) else {
            return;
        };
        let Some(at) = client.attached.iter().position(|a| a.number == serial) else {
            return;
        };
        let attachment = client.attached.remove(at);
        match end {
            End::Stopped => {
                let detached = wire::detached(&attachment.session, "the session's agent stopped");
                let _ = client.connection.send(&detached);
            }
            End::Behind => state.clients.retain(|client| client.number != number),
            End::Detached => {}
        }
    }
}

/// The snapshot of `session` while its agent starts, marked `starting`: the
/// conversation its file holds (one restored after a restart), or none (a
/// new one, or a file that can't be read as a session), and no state or
/// questions yet. The agent's own snapshot follows once it answers.
fn starting_snapshot(session: &str, file: Option<&str>) -> Value {
    let messages = file.and_then(saved_conversation).unwrap_or_default();
    let mut snapshot = wire::snapshot(session, Value::from(messages), json!({}), Vec::new());
    snapshot["starting"] = Value::Bool(true);
    snapshot
}

/// The messages the session file at `path` holds, as `get_messages` will
/// list them once its agent resumes it; `None` past
/// [`gentle_core::sessions::MAX_SCAN_BYTES`] or when unreadable.
fn saved_conversation(path: &str) -> Option<Vec<Value>> {
    use std::io::Read as _;
    let limit = gentle_core::sessions::MAX_SCAN_BYTES;
    let mut bytes = Vec::new();
    // Still bounded if the file grows while it is read.
    std::fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > limit {
        return None;
    }
    gentle_core::sessions::branch::messages(&String::from_utf8_lossy(&bytes))
}

/// Clears session `id`'s [`Session::starting`] and wakes its waiters if the
/// start panics before it clears it itself, so later opens don't hang.
struct StartGuard<'a> {
    server: &'a Server,
    id: &'a str,
}

impl Drop for StartGuard<'_> {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            return;
        }
        let mut state = self
            .server
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(session) = state.session(self.id) {
            session.starting = false;
        }
        self.server.started.notify_all();
    }
}

/// What a session in `cwd` is called until its conversation says more: the
/// folder's name, or the whole path for a root.
fn folder_title(cwd: &std::path::Path) -> String {
    cwd.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| cwd.display().to_string())
}

/// `cwd` as typed, `~` expanded, if it is a folder.
pub(super) fn folder(cwd: &str) -> Result<PathBuf, String> {
    wire::resolve_folder(cwd, paths::home().as_deref())
}

/// A bot starts as `open` starts an agent with no launch of its own: the
/// account's `gentle-shell`, with its home and sign-ins.
fn bot_backend(cwd: &Path) -> Result<LaunchSpec, String> {
    pi_rpc::resolve_backend(cwd).map_err(|err| format!("{err:#}"))
}

/// [`bot_session_file`] in the account's sessions folder or, for a saved
/// conversation, in `legacy`.
fn bot_conversation(legacy: Option<&Path>, file: &str, existing: bool) -> bool {
    let sessions = pi_rpc::resolve_homes().agent.join("sessions");
    bot_session_file(&sessions, file, existing)
        || legacy.is_some_and(|root| bot_session_file(root, file, existing))
}

/// `file` is inside the `sessions` folder. The launcher may report a
/// not-yet-written file for a fresh conversation. No fallback to another
/// folder or a fresh conversation on resume.
fn bot_session_file(sessions: &Path, file: &str, existing: bool) -> bool {
    let mut path = sessions.to_path_buf();
    let Ok(relative) = Path::new(file).strip_prefix(&path) else {
        return false;
    };
    if relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return false;
    }
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        path.push(part.as_os_str());
        let last = parts.peek().is_none();
        match std::fs::symlink_metadata(&path) {
            Ok(m) if if last { m.is_file() } else { m.is_dir() } => (),
            Err(error) if !existing && error.kind() == std::io::ErrorKind::NotFound => return true,
            _ => return false,
        }
    }
    true
}

/// What `browse` answers for `path` (empty is the home).
fn browse(path: &str) -> Result<(String, Vec<wire::FolderEntry>), String> {
    wire::read_folder(path, paths::home().as_deref())
}

/// What `read_file` answers for `path` in a session whose folder is `cwd`:
/// its first [`wire::FILE_LIMIT`] bytes, when it is a regular file inside
/// that folder once every link and junction is followed, and they are
/// UTF-8 text without NUL (cut at a character the limit splits).
///
/// An absolute `path` (a drive, a UNC or device path, a root) must name
/// the folder before anything is looked at, so a network share or a
/// device elsewhere is never touched; then the canonical path must be
/// inside the canonical folder. Only a regular file is opened, so a FIFO
/// or device never holds up the client waiting for it.
fn read_session_file(cwd: &std::path::Path, path: &str) -> Result<wire::FileText, String> {
    use std::io::Read as _;
    use std::path::Component;
    let root = std::fs::canonicalize(cwd).map_err(|_| "the session's folder is gone")?;
    let asked = std::path::Path::new(path);
    let absolute = matches!(
        asked.components().next(),
        Some(Component::Prefix(_) | Component::RootDir)
    );
    if absolute && !(asked.starts_with(&root) || asked.starts_with(dunce::simplified(&root))) {
        return Err(OUTSIDE.into());
    }
    let real = std::fs::canonicalize(root.join(asked)).map_err(|e| unreadable(&e))?;
    if !real.starts_with(&root) {
        return Err(OUTSIDE.into());
    }
    let kind = std::fs::metadata(&real).map_err(|e| unreadable(&e))?;
    if kind.is_dir() {
        return Err("that is a folder, not a file".into());
    }
    if !kind.is_file() {
        return Err(NOT_REGULAR.into());
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    // Something put in its place since: opened without waiting (O_NONBLOCK,
    // which a regular file's reads ignore), and refused below.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(if cfg!(target_os = "linux") {
            0o4000
        } else {
            0x0004
        });
    }
    let mut file = options.open(&real).map_err(|e| unreadable(&e))?;
    let opened = file.metadata().map_err(|e| unreadable(&e))?;
    if !opened.is_file() {
        return Err(NOT_REGULAR.into());
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(wire::FILE_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| unreadable(&e))?;
    let size = opened.len().max(bytes.len() as u64);
    let truncated = bytes.len() > wire::FILE_LIMIT;
    bytes.truncate(wire::FILE_LIMIT);
    if bytes.contains(&0) {
        return Err(NOT_TEXT.into());
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        // Only the last character, split by the limit, is incomplete.
        Err(error) if truncated && error.utf8_error().error_len().is_none() => {
            let end = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(end);
            String::from_utf8(bytes).map_err(|_| NOT_TEXT)?
        }
        Err(_) => return Err(NOT_TEXT.into()),
    };
    let shown = dunce::simplified(&real).to_string_lossy();
    let shown = if cfg!(windows) {
        shown.replace('\\', "/")
    } else {
        shown.into_owned()
    };
    Ok(wire::FileText {
        path: shown,
        size,
        text,
        truncated,
    })
}

/// Why a file can't be read, short.
fn unreadable(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => "there is no such file".into(),
        std::io::ErrorKind::PermissionDenied => "this account may not read that file".into(),
        _ => format!("could not read that file: {error}"),
    }
}

/// Why an agent that stopped failed, or `None` when its end is no failure:
/// a client closed it, the server is stopping, or it exited with 0.
fn ended_by(exit: Option<Option<i32>>, asked: bool) -> Option<String> {
    match exit {
        _ if asked => None,
        Some(Some(0)) => None,
        Some(Some(code)) => Some(format!("the agent exited with code {code}")),
        Some(None) => Some("the agent was stopped by a signal".into()),
        None => Some("the agent's output ended".into()),
    }
}
/// Answer `session`'s open question `id`, when `answer` fits it.
fn answer_question(session: &mut Session, id: &str, answer: UiAnswer) -> Result<(), String> {
    let index = session
        .questions
        .iter()
        .position(|question| question.id == id)
        .ok_or("that question was already answered, or it expired")?;
    if !session.questions[index].method.accepts(&answer) {
        return Err("that answer does not fit the question".into());
    }
    // Only a started agent asks.
    let process = session
        .process
        .clone()
        .ok_or("that session's agent is not running")?;
    session.questions.remove(index);
    process
        .respond_ui(id, answer)
        .map_err(|err| format!("{err:#}"))
}

/// Moves one session's records to one client, on a thread of its own.
struct Forwarder {
    session: String,
    /// The attachment's number: its Desktop requests' tag.
    tag: u64,
    connection: Arc<Connection>,
    records: async_channel::Receiver<Value>,
    pending: Pending,
    gate: Gate,
    process: Weak<PiProcess>,
    /// When the attach began: the snapshot's timing lines count from it.
    started: Instant,
}

impl Forwarder {
    /// Send the snapshot, then every record, until the client falls behind
    /// or the agent stops. `messages` and `state` are the ids of the
    /// `get_messages` and `get_state` requests sent after the tap began;
    /// `early`, a snapshot to send before their answers.
    fn run(self, early: Option<Value>, messages: &str, state: &str) -> End {
        if let Some(early) = early
            && let Err(end) = self.send(&early)
        {
            return end;
        }
        if let Err(end) = self.join(messages, state) {
            return end;
        }
        loop {
            let sent = match self.next() {
                Ok(record) => self.forward(record),
                Err(end) => Err(end),
            };
            if let Err(end) = sent {
                return end;
            }
        }
    }

    /// Records before the `get_messages` answer are in it, except the
    /// questions, which go in the snapshot; those after it wait until the
    /// `get_state` answer completes the snapshot, then follow it.
    fn join(&self, messages: &str, state: &str) -> Result<(), End> {
        let mut questions: Vec<Value> = Vec::new();
        let mut conversation = None;
        let mut held = Vec::new();
        loop {
            let record = self.next()?;
            let answers = |id: &str| record["type"] == "response" && record["id"] == id;
            match &conversation {
                None if answers(messages) => {
                    eprintln!(
                        "timing: session {}: get_messages answered {} ms after attach",
                        self.session,
                        self.started.elapsed().as_millis()
                    );
                    conversation = Some(record["data"]["messages"].clone());
                }
                None if is_question(&record) => questions.push(record),
                None if record["type"] == "extension_ui_response" => {
                    questions.retain(|question| question["id"] != record["id"]);
                }
                None if record["type"] != "response" => {}
                Some(conversation) if answers(state) => {
                    let snapshot = wire::snapshot(
                        &self.session,
                        conversation.clone(),
                        record["data"].clone(),
                        questions,
                    );
                    let count = conversation.as_array().map_or(0, Vec::len);
                    let bytes = snapshot.to_string().len();
                    self.send(&snapshot)?;
                    eprintln!(
                        "timing: session {}: snapshot sent {} ms after attach, {bytes} bytes, {count} messages",
                        self.session,
                        self.started.elapsed().as_millis()
                    );
                    for record in held {
                        self.forward(record)?;
                    }
                    return Ok(());
                }
                _ if held.len() == BACKLOG => return Err(End::Behind),
                _ => held.push(record),
            }
        }
    }

    /// The next record, or why there is none: a tap closed while its agent
    /// runs was full.
    fn next(&self) -> Result<Value, End> {
        if self.records.is_closed() && !self.stopped() {
            return Err(End::Behind);
        }
        self.records.recv_blocking().map_err(|_| {
            if self.stopped() {
                End::Stopped
            } else {
                End::Behind
            }
        })
    }

    fn stopped(&self) -> bool {
        self.process.upgrade().is_none_or(|process| process.ended())
    }

    /// Send `record` as the relay message it makes: a response to one of
    /// this client's requests with its id back, an answer as `resolved`,
    /// anything else as an event. Other clients' responses are not sent.
    fn forward(&self, record: Value) -> Result<(), End> {
        let message = match record["type"].as_str() {
            Some("response") => {
                let ours = record["id"].as_str().unwrap_or_default();
                let Some(id) = self.pending.lock().unwrap().remove(ours) else {
                    return Ok(());
                };
                wire::response(&self.session, &id, record)
            }
            Some("extension_ui_response") => {
                wire::resolved(&self.session, record["id"].as_str().unwrap_or_default())
            }
            // A Desktop answer, or an Agent UI event's outcome, reaches only
            // the attachment that asked.
            Some("extension_ui_request") => match wire::desktop_record(record, self.tag)
                .and_then(|record| wire::ui_outcome_record(record, self.tag))
            {
                Some(record) => wire::event(&self.session, record),
                None => return Ok(()),
            },
            _ => wire::event(&self.session, record),
        };
        self.send(&message)
    }

    /// Send `message` once the client has caught up to [`WINDOW`], unless
    /// its backlog overflows or its connection closes first.
    fn send(&self, message: &Value) -> Result<(), End> {
        while self.connection.unsent() > WINDOW {
            if self.connection.incoming().is_closed()
                || (self.records.is_closed() && !self.stopped())
            {
                return Err(End::Behind);
            }
            std::thread::sleep(WAIT_STEP);
        }
        self.gate.send(&self.connection, message)
    }
}

/// Whether `record` is a question the agent waits on: a dialog request.
fn is_question(record: &Value) -> bool {
    record["type"] == "extension_ui_request"
        && serde_json::from_value::<UiRequest>(record.clone())
            .is_ok_and(|request| request.method.is_dialog())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_works_while_a_subagent_or_job_it_started_runs() {
        let mut background = std::collections::BTreeSet::new();
        let agent = |status: &str| json!({"gentleAgents": {"taskId": "t1", "agent": "gentle-ai-worker", "status": status, "mode": "background"}});
        let job = |status: &str| json!({"gentleJobs": {"jobId": "job-1", "kind": "command", "status": status, "exitCode": null}});
        assert!(note_background(&mut background, &agent("running")));
        assert!(note_background(&mut background, &job("running")));
        assert!(
            !note_background(&mut background, &job("running")),
            "no change"
        );
        assert_eq!(background.len(), 2);
        assert!(note_background(&mut background, &agent("completed")));
        assert!(note_background(&mut background, &job("exited")));
        assert!(background.is_empty());
        // A subagent run to its end in the turn is never counted.
        assert!(!note_background(&mut background, &agent("failed")));
        assert!(!note_background(&mut background, &json!({"other": 1})));
    }

    #[test]
    fn a_folder_is_absolute_existing_and_may_start_at_home() {
        let temp = std::env::temp_dir();
        assert_eq!(
            folder(temp.to_str().unwrap()),
            Ok(dunce::canonicalize(&temp).unwrap())
        );
        assert!(folder("relative/dir").is_err());
        assert!(folder("/definitely/not/here/gentle").is_err());
        if let Some(home) = paths::home() {
            let home = dunce::canonicalize(home).unwrap();
            assert_eq!(folder("~"), Ok(home.clone()));
            assert_eq!(folder(" ~/ "), Ok(home));
        }
        // `~user` is not expanded.
        assert!(folder("~root-nobody-here").is_err());
    }

    /// A session folder `project` with `notes/a.md`, next to `outside.txt`
    /// and the folder `elsewhere`, in a fresh folder of the system's temp
    /// folder removed when dropped.
    struct Files(PathBuf);

    impl Files {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("gss-read-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("project/notes")).unwrap();
            std::fs::create_dir_all(dir.join("elsewhere")).unwrap();
            std::fs::write(dir.join("project/notes/a.md"), "hello ñ\n").unwrap();
            std::fs::write(dir.join("outside.txt"), "secret").unwrap();
            std::fs::write(dir.join("elsewhere/b.txt"), "secret").unwrap();
            Self(dunce::canonicalize(dir).unwrap())
        }

        fn project(&self) -> PathBuf {
            self.0.join("project")
        }

        /// `path` as `file` shows it: absolute, with `/`.
        fn shown(&self, path: &str) -> String {
            let shown = self.project().join(path).to_string_lossy().into_owned();
            if cfg!(windows) {
                shown.replace('\\', "/")
            } else {
                shown
            }
        }
    }

    impl Drop for Files {
        fn drop(&mut self) {
            // An agent the test let go of may still be exiting there, which
            // keeps the folder on Windows.
            let deadline = Instant::now() + Duration::from_secs(5);
            while std::fs::remove_dir_all(&self.0).is_err()
                && self.0.exists()
                && Instant::now() < deadline
            {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }

    #[test]
    fn a_text_file_inside_the_session_folder_reads_by_relative_or_absolute_path() {
        let files = Files::new("inside");
        let project = files.project();
        let read = wire::FileText {
            path: files.shown("notes/a.md"),
            size: 9,
            text: "hello ñ\n".into(),
            truncated: false,
        };
        assert_eq!(read_session_file(&project, "notes/a.md"), Ok(read.clone()));
        assert_eq!(
            read_session_file(&project, "notes/../notes/./a.md"),
            Ok(read.clone())
        );
        // As `folder` shows it, and as this system writes it.
        assert_eq!(read_session_file(&project, &read.path), Ok(read.clone()));
        let native = project.join("notes").join("a.md");
        assert_eq!(
            read_session_file(&project, native.to_str().unwrap()),
            Ok(read.clone())
        );
        #[cfg(windows)]
        assert_eq!(read_session_file(&project, r"notes\a.md"), Ok(read.clone()));
        // An empty file is text too.
        std::fs::write(project.join("empty.txt"), "").unwrap();
        assert_eq!(
            read_session_file(&project, "empty.txt").map(|read| (read.size, read.text)),
            Ok((0, String::new()))
        );
    }

    #[test]
    fn a_path_that_leaves_the_session_folder_is_refused() {
        let files = Files::new("outside");
        let project = files.project();
        let outside = files.0.join("outside.txt");
        for path in [
            "../outside.txt",
            "notes/../../outside.txt",
            "../elsewhere/b.txt",
            outside.to_str().unwrap(),
            &outside.to_string_lossy().replace('\\', "/"),
            // An absolute path elsewhere is not looked at, there or not.
            "/definitely/not/here/gentle.txt",
        ] {
            assert_eq!(
                read_session_file(&project, path),
                Err(OUTSIDE.to_string()),
                "{path}"
            );
        }
        // A folder that only starts with the session folder's name.
        std::fs::create_dir_all(files.0.join("project-2")).unwrap();
        std::fs::write(files.0.join("project-2/c.txt"), "secret").unwrap();
        let sibling = files.0.join("project-2").join("c.txt");
        assert_eq!(
            read_session_file(&project, sibling.to_str().unwrap()),
            Err(OUTSIDE.to_string())
        );
        assert_eq!(
            read_session_file(&project, "../project-2/c.txt"),
            Err(OUTSIDE.to_string())
        );
        assert!(read_session_file(&project, "../not-there.txt").is_err());
        #[cfg(windows)]
        for path in [
            r"\\localhost\c$\Windows\win.ini",
            r"\\.\pipe\x",
            r"C:Windows\win.ini",
        ] {
            assert_eq!(
                read_session_file(&project, path),
                Err(OUTSIDE.to_string()),
                "{path}"
            );
        }
    }

    #[test]
    fn a_link_is_followed_and_read_only_when_it_stays_inside() {
        let files = Files::new("links");
        let project = files.project();
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(files.0.join("outside.txt"), project.join("out"))
            .and_then(|()| {
                std::os::unix::fs::symlink(files.0.join("elsewhere"), project.join("dir"))
            })
            .and_then(|()| std::os::unix::fs::symlink("notes/a.md", project.join("in")));
        #[cfg(windows)]
        let made = {
            // A junction needs no privilege; a symbolic link may.
            let junction = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(project.join("dir"))
                .arg(files.0.join("elsewhere"))
                .output();
            match junction {
                Ok(out) if out.status.success() => {}
                other => panic!("no junction: {other:?}"),
            }
            std::os::windows::fs::symlink_file(files.0.join("outside.txt"), project.join("out"))
                .and_then(|()| {
                    std::os::windows::fs::symlink_file(r"notes\a.md", project.join("in"))
                })
        };
        assert_eq!(
            read_session_file(&project, "dir/b.txt"),
            Err(OUTSIDE.to_string()),
            "through a link or junction to a folder outside"
        );
        if let Err(error) = made {
            eprintln!("no symbolic links here ({error}): only the junction was checked");
            return;
        }
        assert_eq!(read_session_file(&project, "out"), Err(OUTSIDE.to_string()));
        // A link to a file inside reads it, under its real path.
        assert_eq!(
            read_session_file(&project, "in").map(|read| (read.path, read.text)),
            Ok((files.shown("notes/a.md"), "hello ñ\n".to_string()))
        );
    }

    #[test]
    fn a_folder_a_missing_file_or_a_special_file_is_no_text_file() {
        let files = Files::new("kinds");
        let project = files.project();
        let folder = Err("that is a folder, not a file".to_string());
        assert_eq!(read_session_file(&project, "notes"), folder);
        assert_eq!(read_session_file(&project, "."), folder);
        assert_eq!(
            read_session_file(&project, "nope.txt"),
            Err("there is no such file".to_string())
        );
        // The session's folder itself gone.
        let gone = files.0.join("gone");
        assert!(read_session_file(&gone, "a.md").is_err());
        #[cfg(windows)]
        for device in ["NUL", "CON", "notes/COM1"] {
            assert!(read_session_file(&project, device).is_err(), "{device}");
        }
        #[cfg(unix)]
        {
            let fifo = std::process::Command::new("mkfifo")
                .arg(project.join("pipe"))
                .status();
            if fifo.is_ok_and(|status| status.success()) {
                // Refused without opening it, which would wait for a writer.
                assert_eq!(
                    read_session_file(&project, "pipe"),
                    Err("that is not a regular file".to_string())
                );
            } else {
                eprintln!("no mkfifo here: the FIFO case was not checked");
            }
        }
    }

    #[test]
    fn only_utf8_text_crosses_and_a_long_file_is_cut_at_a_character() {
        let files = Files::new("text");
        let project = files.project();
        let not_text = Err(NOT_TEXT.to_string());
        std::fs::write(project.join("nul.bin"), b"text\0more").unwrap();
        assert_eq!(read_session_file(&project, "nul.bin"), not_text);
        std::fs::write(project.join("latin1.txt"), b"caf\xe9 ok").unwrap();
        assert_eq!(read_session_file(&project, "latin1.txt"), not_text);
        // Cut inside a character only when the limit falls there.
        std::fs::write(project.join("cut.txt"), b"ok \xc3").unwrap();
        assert_eq!(read_session_file(&project, "cut.txt"), not_text);

        // Exactly the limit: all of it.
        let full = "a".repeat(wire::FILE_LIMIT);
        std::fs::write(project.join("full.txt"), &full).unwrap();
        let read = read_session_file(&project, "full.txt").unwrap();
        assert_eq!(
            (read.size, read.text.len(), read.truncated),
            (wire::FILE_LIMIT as u64, wire::FILE_LIMIT, false)
        );
        // Past it: the first bytes, the ñ the limit splits left out.
        let long = format!("{}ñ{}", "a".repeat(wire::FILE_LIMIT - 1), "b".repeat(1000));
        std::fs::write(project.join("long.txt"), &long).unwrap();
        let read = read_session_file(&project, "long.txt").unwrap();
        assert_eq!((read.size, read.truncated), (long.len() as u64, true));
        assert_eq!(read.text, "a".repeat(wire::FILE_LIMIT - 1));
        // Binary past the limit is not looked at: what was read is text.
        let mut tail = "a".repeat(wire::FILE_LIMIT).into_bytes();
        tail.extend_from_slice(b"\0\xff");
        std::fs::write(project.join("tail.txt"), &tail).unwrap();
        let read = read_session_file(&project, "tail.txt").unwrap();
        assert_eq!(
            (read.size, read.text.len(), read.truncated),
            (tail.len() as u64, wire::FILE_LIMIT, true)
        );
        // A NUL within the limit is binary, even when the file is long.
        let mut early = b"a\0".to_vec();
        early.extend(std::iter::repeat_n(b'a', wire::FILE_LIMIT));
        std::fs::write(project.join("early.bin"), &early).unwrap();
        assert_eq!(read_session_file(&project, "early.bin"), not_text);
    }

    /// The next message `client` gets, waiting a few seconds at most.
    fn received(client: &Connection) -> Value {
        let incoming = client.incoming();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(message) = incoming.try_recv() {
                return message;
            }
            assert!(Instant::now() < deadline, "nothing came");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_client_attaching_before_the_agent_answers_sees_the_session_at_once_then_the_agents_snapshot()
     {
        let files = Files::new("starting");
        let saved = [
            json!({"role": "user", "content": [{"type": "text", "text": "hi"}], "timestamp": 1}),
            json!({"role": "assistant", "content": [{"type": "text", "text": "hello"}], "timestamp": 2}),
        ];
        let file = files.0.join("session.jsonl");
        let lines = [
            json!({"type": "session", "version": 3, "id": "p1", "timestamp": "2026-01-01T00:00:00.000Z", "cwd": "/w"}),
            json!({"type": "message", "id": "a", "parentId": null, "timestamp": "2026-01-01T00:00:01.000Z", "message": saved[0]}),
            json!({"type": "message", "id": "b", "parentId": "a", "timestamp": "2026-01-01T00:00:02.000Z", "message": saved[1]}),
        ];
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
        std::fs::write(&file, text).unwrap();
        let file = file.to_str().unwrap();

        // Restored: its saved conversation, marked as starting, before the
        // agent answers anything.
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let socket = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let client = Connection::plain(Stream::Tcp(socket), "client".into()).unwrap();
        let (served, _) = listener.accept().unwrap();
        let server = Connection::plain(Stream::Tcp(served), "server".into()).unwrap();
        let (agent, records) = async_channel::bounded(BACKLOG);
        let forwarder = Forwarder {
            session: "s1".into(),
            tag: 1,
            connection: Arc::new(server),
            records,
            pending: Pending::default(),
            gate: Gate::default(),
            process: Weak::new(),
            started: Instant::now(),
        };
        let early = starting_snapshot("s1", Some(file));
        let forwarding = std::thread::spawn(move || forwarder.run(Some(early), "m1", "m2"));
        assert_eq!(
            received(&client),
            json!({"type": "snapshot", "session": "s1", "messages": saved, "state": {},
                "questions": [], "starting": true})
        );

        // The agent answers: its own snapshot, unmarked, then its records.
        let messages = json!([saved[0], saved[1], {"role": "user", "content": "more"}]);
        for record in [
            json!({"type": "response", "id": "m1", "data": {"messages": messages}}),
            json!({"type": "agent_start"}),
            json!({"type": "response", "id": "m2", "data": {"sessionId": "p1"}}),
        ] {
            agent.send_blocking(record).unwrap();
        }
        assert_eq!(
            received(&client),
            wire::snapshot("s1", messages, json!({"sessionId": "p1"}), Vec::new())
        );
        assert_eq!(
            received(&client),
            wire::event("s1", json!({"type": "agent_start"}))
        );
        drop(agent);
        assert!(matches!(forwarding.join().unwrap(), End::Stopped));

        // New, or its file unreadable or not a session: none.
        std::fs::write(files.0.join("other.jsonl"), "not a session\n").unwrap();
        for file in [
            None,
            Some(files.0.join("gone.jsonl")),
            Some(files.0.join("other.jsonl")),
        ] {
            let file = file.as_deref().map(|file| file.to_str().unwrap());
            assert_eq!(
                starting_snapshot("s2", file),
                json!({"type": "snapshot", "session": "s2", "messages": [], "state": {},
                    "questions": [], "starting": true}),
                "{file:?}"
            );
        }
    }

    /// A server whose state is in `dir`, starting agents with `spawn`, that
    /// has just brought back `saved` from its previous run.
    fn restored_server(dir: &std::path::Path, spawn: Spawn, saved: &[Saved]) -> Arc<Server> {
        let server = unrestored_server(dir, spawn, saved, BOT_START_DEADLINE);
        server.restore();
        server
    }

    /// [`restored_server`] before it brings `saved` back, giving a bot's
    /// agent `bot_start` to answer.
    fn unrestored_server(
        dir: &std::path::Path,
        spawn: Spawn,
        saved: &[Saved],
        bot_start: Duration,
    ) -> Arc<Server> {
        let paths = Paths::in_dir(dir);
        std::fs::create_dir_all(dir).unwrap();
        saved::write(&dir.join("sessions.json"), saved).unwrap();
        let off = tailnet::Switch {
            enabled: false,
            port: web::DEFAULT_PORT,
        };
        Arc::new(Server {
            state: Mutex::default(),
            assignment_writes: Mutex::default(),
            counter: AtomicU64::new(0),
            pairing: Mutex::new(Pairing::load(dir, hello(false))),
            tailnet: Mutex::new(Tailnet {
                switch: off,
                allow_identified: false,
                listening: None,
                error: None,
            }),
            role: Mutex::new(Role::load(dir)),
            instance: saved::new_id(),
            hub: Mutex::default(),
            #[cfg(unix)]
            terminals: None,
            logins: Arc::default(),
            web: Mutex::new(Web {
                switch: off,
                local: false,
                running: None,
                error: None,
                retry: None,
            }),
            spawn,
            bot_start,
            started: std::sync::Condvar::new(),
            paths,
        })
    }

    /// A client of `server` on this machine: its number, and its end.
    fn connect(server: &Server) -> (u64, Connection) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let socket = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let client = Connection::plain(Stream::Tcp(socket), "client".into()).unwrap();
        let (served, _) = listener.accept().unwrap();
        let served = Connection::plain(Stream::Tcp(served), "server".into()).unwrap();
        let number = server.next();
        server.state.lock().unwrap().clients.push(Client {
            number,
            connection: Arc::new(served),
            attached: Vec::new(),
            via: Via::Local,
            exec_turn: Arc::default(),
        });
        (number, client)
    }

    /// The next message of type `kind` `client` gets, skipping others.
    fn received_of(client: &Connection, kind: &str) -> Value {
        loop {
            let message = received(client);
            if message["type"] == kind {
                return message;
            }
        }
    }

    /// The sessions `client` of `server` is listed, `since` left out.
    fn listed(server: &Arc<Server>, number: u64, client: &Connection) -> Value {
        assert!(server.handle(number, &json!({"type": "list"})));
        let mut list = received_of(client, "sessions")["sessions"].take();
        for entry in list.as_array_mut().unwrap() {
            assert!(entry["since"].is_u64(), "{entry}");
            entry.as_object_mut().unwrap().remove("since");
        }
        list
    }

    /// Wait a few seconds at most for `done`.
    fn wait_until(mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "it never happened");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// For a restored session's agent that must not start.
    fn no_agent(_: &std::path::Path, _: Option<&Launch>, _: Option<&str>) -> Spawned {
        panic!("an agent was started");
    }

    /// A stand-in agent in `cwd` that reads its commands and never answers.
    fn quiet_agent(cwd: &std::path::Path) -> Spawned {
        #[cfg(windows)]
        let (program, args) = (
            PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join(r"System32\findstr.exe"),
            vec!["/L".to_string(), "/C:__never__".to_string()],
        );
        #[cfg(unix)]
        let (program, args) = (
            PathBuf::from("/bin/sh"),
            vec!["-c".to_string(), "cat >/dev/null".to_string()],
        );
        let spec = pi_rpc::LaunchSpec {
            launcher: program.clone(),
            program,
            args,
            cwd: cwd.to_path_buf(),
            env: Vec::new(),
            bundled: None,
        };
        PiProcess::spawn(&spec).map_err(|err| format!("{err:#}"))
    }

    /// A stand-in, in Node, for the account's `gentle-shell --mode rpc` as a
    /// bot starts it ([`bot_backend`]): it notes each start in its folder's
    /// `bot-launches` (`resume` with `--session`, else `launch`), answers
    /// `get_state` with that conversation, else a new one in the account's
    /// sessions, the first time after the milliseconds its folder's
    /// `bot-delay` holds and never with a `bot-silent` there, and every
    /// other command with success.
    const BOT_AGENT: &str = r#"import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const at = args.indexOf('--session');
const home = join(fileURLToPath(new URL('.', import.meta.url)), 'account', 'agent');
const file = at >= 0 ? args[at + 1] : join(home, 'sessions', 'new', 'fresh.jsonl');
appendFileSync('bot-launches', at >= 0 ? 'resume\n' : 'launch\n');
const delay = existsSync('bot-delay') ? Number(readFileSync('bot-delay', 'utf8')) : 0;
const silent = existsSync('bot-silent');
let first = true;
const answer = (id, data) =>
  process.stdout.write(`${JSON.stringify({ type: 'response', id, command: 'x', success: true, data })}\n`);
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    if (silent) return;
    const wait = first ? delay : 0;
    first = false;
    setTimeout(() => answer(command.id, { isStreaming: false, sessionFile: file }), wait);
  } else {
    answer(command.id, command.type === 'get_messages' ? { messages: [] } : {});
  }
});
"#;

    /// Which account a bot starts in is this process's environment: the
    /// tests that start one take turns.
    static BOT_TURN: Mutex<()> = Mutex::new(());

    /// A test's folder as the account bots start in, until dropped:
    /// [`BOT_AGENT`] as its `gentle-shell` and `account/agent` as its home.
    struct BotAccount {
        home: PathBuf,
        before: Vec<(&'static str, Option<std::ffi::OsString>)>,
        _turn: std::sync::MutexGuard<'static, ()>,
    }

    impl BotAccount {
        const VARIABLES: [&str; 3] = [
            "GENTLE_SHELL_BIN",
            "GENTLE_SHELL_CONFIG",
            "GENTLE_SHELL_ARGS",
        ];

        fn new(files: &Files) -> Self {
            let turn = BOT_TURN
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let home = files.0.join("account/agent");
            std::fs::create_dir_all(home.join("sessions")).unwrap();
            // The launcher's config names the home: its sessions folder is
            // where a bot's conversation must be.
            let config = files.0.join("account/config.json");
            std::fs::write(&config, json!({"home": home}).to_string()).unwrap();
            std::fs::write(files.0.join("bot-agent.mjs"), BOT_AGENT).unwrap();
            #[cfg(windows)]
            let launcher = files.0.join("gentle-shell.cmd");
            #[cfg(windows)]
            std::fs::write(&launcher, "@node \"%~dp0bot-agent.mjs\" %*\r\n").unwrap();
            #[cfg(unix)]
            let launcher = files.0.join("gentle-shell");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                let script = "#!/bin/sh\nexec node \"$(dirname \"$0\")/bot-agent.mjs\" \"$@\"\n";
                std::fs::write(&launcher, script).unwrap();
                let executable = std::fs::Permissions::from_mode(0o755);
                std::fs::set_permissions(&launcher, executable).unwrap();
            }
            let before = Self::VARIABLES
                .map(|key| (key, std::env::var_os(key)))
                .to_vec();
            // SAFETY: only the tests that start a bot read these, and they
            // take turns under `BOT_TURN`.
            unsafe {
                std::env::set_var("GENTLE_SHELL_BIN", &launcher);
                std::env::set_var("GENTLE_SHELL_CONFIG", &config);
                std::env::remove_var("GENTLE_SHELL_ARGS");
            }
            Self {
                home,
                before,
                _turn: turn,
            }
        }

        /// An empty conversation `name` in its sessions folder.
        fn conversation(&self, name: &str) -> String {
            let file = self.home.join("sessions").join(name);
            std::fs::write(&file, "").unwrap();
            file.display().to_string()
        }
    }

    impl Drop for BotAccount {
        fn drop(&mut self) {
            for (key, value) in &self.before {
                // SAFETY: as in `new`, under the same turn.
                unsafe {
                    match value {
                        Some(value) => std::env::set_var(key, value),
                        None => std::env::remove_var(key),
                    }
                }
            }
        }
    }

    /// What a bot's session saved in `cwd`, resuming `file`, is brought back
    /// from.
    fn saved_bot(id: &str, cwd: &std::path::Path, file: &str) -> Saved {
        Saved {
            bot_id: Some("1234567890abcdef".into()),
            ..saved_session(id, "Notes", cwd, Some(file))
        }
    }

    /// What a session saved in `cwd` with `file` is brought back from.
    fn saved_session(id: &str, title: &str, cwd: &std::path::Path, file: Option<&str>) -> Saved {
        Saved {
            id: id.into(),
            title: title.into(),
            cwd: cwd.display().to_string(),
            session_file: file.map(str::to_string),
            launch: None,
            bot_id: None,
        }
    }

    #[test]
    fn a_restored_session_is_listed_at_once_and_stays_saved_without_starting_its_agent() {
        let files = Files::new("lazy-list");
        let project = files.project();
        let file = files.0.join("session.jsonl");
        std::fs::write(&file, "").unwrap();
        let file = file.to_str().unwrap();
        let launch = Launch {
            env: Vec::new(),
            system_prompt: None,
            extensions: Vec::new(),
            path: vec![project.display().to_string()],
        };
        let saved = vec![
            Saved {
                launch: Some(launch),
                ..saved_session("a1", "Fix the bug", &project, Some(file))
            },
            saved_session("b2", "project", &project, None),
        ];
        let state = files.0.join("state");
        let server = restored_server(&state, no_agent, &saved);
        let (number, client) = connect(&server);
        let cwd = project.display().to_string();
        assert_eq!(
            listed(&server, number, &client),
            json!([
                {"id": "a1", "title": "Fix the bug", "cwd": cwd, "state": "idle", "restored": true},
                {"id": "b2", "title": "project", "cwd": cwd, "state": "idle", "restored": true},
            ])
        );
        // Saved as it was, and still once another session's change saves
        // the list, and once the server stops: nothing to stop.
        let path = state.join("sessions.json");
        assert_eq!(saved::read(&path).unwrap(), saved);
        assert!(server.handle(number, &json!({"type": "close", "session": "b2"})));
        assert_eq!(saved::read(&path).unwrap(), saved[..1]);
        server.stop();
        assert_eq!(saved::read(&path).unwrap(), saved[..1]);
    }

    /// A bot's saved session that can't come back (its conversation file is
    /// unknown) stays saved, with why, beside the ordinary sessions listed
    /// without starting: their saves never drop it.
    #[test]
    fn a_bot_session_that_cannot_come_back_stays_saved_beside_restored_ones() {
        let files = Files::new("lazy-bot");
        let project = files.project();
        let bot = Saved {
            bot_id: Some("1234567890abcdef".into()),
            ..saved_session("b1", "Notes", &project, None)
        };
        let ordinary = saved_session("a1", "project", &project, None);
        let state = files.0.join("state");
        let server = restored_server(&state, no_agent, &[bot.clone(), ordinary.clone()]);
        let (number, client) = connect(&server);
        let cwd = project.display().to_string();
        assert_eq!(
            listed(&server, number, &client),
            json!([{"id": "a1", "title": "project", "cwd": cwd, "state": "idle", "restored": true}])
        );
        assert_eq!(
            server.state.lock().unwrap().parked_bots,
            [(
                bot.clone(),
                Some("could not restore the bot session; its saved conversation was retained")
            )]
        );
        let path = state.join("sessions.json");
        assert_eq!(saved::read(&path).unwrap(), [ordinary, bot.clone()]);
        assert!(server.handle(number, &json!({"type": "close", "session": "a1"})));
        assert_eq!(saved::read(&path).unwrap(), [bot]);
    }

    /// While a bot's agent resumes at startup, however long it takes to say
    /// which conversation it writes, the saved file holds every session
    /// saved: the ordinary ones are listed first. All are listed and saved
    /// in the order they were saved in.
    #[test]
    fn every_saved_session_stays_saved_while_a_bot_resumes_at_startup() {
        let files = Files::new("bot-restore");
        let account = BotAccount::new(&files);
        let project = files.project();
        let conversation = account.conversation("restore.jsonl");
        std::fs::write(project.join("bot-delay"), "2000").unwrap();
        let saved = vec![
            saved_session("a1", "one", &project, None),
            saved_bot("b2", &project, &conversation),
            saved_session("c3", "three", &project, None),
        ];
        let state = files.0.join("state");
        let path = state.join("sessions.json");
        let server = unrestored_server(&state, no_agent, &saved, BOT_START_DEADLINE);
        let during = std::thread::scope(|scope| {
            let restoring = scope.spawn(|| server.restore());
            // Its agent runs, and answers two seconds from now.
            wait_until(|| project.join("bot-launches").exists());
            let mut ids: Vec<String> = saved::read(&path)
                .unwrap()
                .into_iter()
                .map(|entry| entry.id)
                .collect();
            ids.sort();
            restoring.join().unwrap();
            ids
        });
        let parked = server.state.lock().unwrap().parked_bots.clone();
        let after = saved::read(&path).unwrap();
        let (number, client) = connect(&server);
        let listed = listed(&server, number, &client);
        server.stop();
        assert_eq!(during, ["a1", "b2", "c3"], "while the bot resumed");
        assert!(parked.is_empty(), "{parked:?}");
        assert_eq!(
            std::fs::read_to_string(project.join("bot-launches")).unwrap(),
            "resume\n"
        );
        assert_eq!(after, saved);
        let ids: Vec<&Value> = listed
            .as_array()
            .unwrap()
            .iter()
            .map(|s| &s["id"])
            .collect();
        assert_eq!(ids, ["a1", "b2", "c3"]);
    }

    /// A bot whose agent takes longer than a lone boot to say which
    /// conversation it resumes, as when several agents start together on a
    /// slow PC, is waited for: listed, not parked.
    #[test]
    fn a_bot_whose_agent_answers_late_resumes_instead_of_being_parked() {
        let files = Files::new("bot-late");
        let account = BotAccount::new(&files);
        let project = files.project();
        // Past the 5 s it was given before.
        std::fs::write(project.join("bot-delay"), "6000").unwrap();
        let bot = saved_bot("b1", &project, &account.conversation("late.jsonl"));
        let state = files.0.join("state");
        let server = restored_server(&state, no_agent, std::slice::from_ref(&bot));
        let parked = server.state.lock().unwrap().parked_bots.clone();
        let saved = saved::read(&state.join("sessions.json")).unwrap();
        let (number, client) = connect(&server);
        let listed = listed(&server, number, &client);
        server.stop();
        assert!(parked.is_empty(), "{parked:?}");
        assert_eq!(saved, [bot]);
        let cwd = project.display().to_string();
        assert_eq!(
            listed,
            json!([{"id": "b1", "title": "Notes", "cwd": cwd, "state": "idle", "restored": true}])
        );
    }

    /// One whose agent never says is parked once its deadline passes, with
    /// why, and stays saved for a later run.
    #[test]
    fn a_bot_whose_agent_never_answers_is_parked_with_why_once_its_deadline_passes() {
        let files = Files::new("bot-silent");
        let account = BotAccount::new(&files);
        let project = files.project();
        std::fs::write(project.join("bot-silent"), "").unwrap();
        let bot = saved_bot("b1", &project, &account.conversation("silent.jsonl"));
        let state = files.0.join("state");
        let deadline = Duration::from_secs(1);
        let server = unrestored_server(&state, no_agent, std::slice::from_ref(&bot), deadline);
        let asked = Instant::now();
        server.restore();
        let waited = asked.elapsed();
        assert!(
            waited >= deadline && waited < deadline + Duration::from_secs(3),
            "{waited:?}"
        );
        let state_now = server.state.lock().unwrap();
        assert!(state_now.sessions.is_empty());
        assert_eq!(
            state_now.parked_bots,
            [(
                bot.clone(),
                Some("could not restore the bot session; its saved conversation was retained")
            )]
        );
        drop(state_now);
        assert_eq!(saved::read(&state.join("sessions.json")).unwrap(), [bot]);
        assert_eq!(
            std::fs::read_to_string(project.join("bot-launches")).unwrap(),
            "resume\n"
        );
    }

    /// A device starting a bot's work while its agent boots has its other
    /// requests answered meanwhile, and the start once the work is
    /// delivered.
    #[test]
    fn a_bot_start_is_answered_once_delivered_while_the_devices_other_requests_go_on() {
        let files = Files::new("bot-start");
        let _account = BotAccount::new(&files);
        let project = files.project();
        std::fs::write(project.join("bot-delay"), "2000").unwrap();
        let server = restored_server(&files.0.join("state"), no_agent, &[]);
        let (number, client) = connect(&server);
        let create = json!({"type": "bot_create", "id": "c",
            "bot": {"name": "Notes", "instructions": "Sum up.", "cwd": project}});
        assert!(server.handle(number, &create));
        let bot = received_of(&client, "bot_created")["bot"]["id"].clone();
        let submit = json!({"type": "bot_assignment_submit", "id": "s", "botId": bot,
            "submissionId": "one", "text": "Do it."});
        assert!(server.handle(number, &submit));
        let assignment =
            received_of(&client, "bot_assignment_submitted")["assignment"]["id"].clone();
        let start = json!({"type": "bot_assignment_start", "id": "start", "botId": bot,
            "assignmentId": assignment});
        let asked = Instant::now();
        assert!(server.handle(number, &start));
        let returned = asked.elapsed();
        assert!(server.handle(number, &json!({"type": "bot_list", "id": "list"})));
        // Both answers as they come, the sessions list left out.
        let incoming = client.incoming();
        let mut answers = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        while answers.len() < 2 && Instant::now() < deadline {
            match incoming.try_recv() {
                Ok(message) if message["type"] != "sessions" => answers.push(message),
                Ok(_) => {}
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
        server.stop();
        assert!(returned < Duration::from_secs(1), "{returned:?}");
        let kinds: Vec<&Value> = answers.iter().map(|answer| &answer["type"]).collect();
        assert_eq!(kinds, ["bots", "bot_assignment_run"], "{answers:?}");
        assert_eq!(answers[1]["id"], "start");
        assert_eq!(answers[1]["state"], "delivered", "{answers:?}");
        assert_eq!(answers[1]["sessionAvailable"], true, "{answers:?}");
        assert_eq!(
            std::fs::read_to_string(project.join("bot-launches")).unwrap(),
            "launch\n"
        );
    }

    #[test]
    fn every_bot_request_is_refused_to_a_paired_device_and_a_tailnet_non_owner() {
        let files = Files::new("bot-gate");
        let server = restored_server(&files.0.join("state"), no_agent, &[]);
        let (b, a) = ("1234567890abcdef", "abcdef1234567890");
        let requests = [
            (
                json!({"type":"bot_create","id":"1","bot":{"name":"N","instructions":"I","cwd":files.project()}}),
                "create a private bot",
            ),
            (json!({"type":"bot_list","id":"2"}), "list private bots"),
            (
                json!({"type":"bot_delete","id":"3","botId":b}),
                "delete a private bot",
            ),
            (
                json!({"type":"bot_activation_daily_set","id":"4","botId":b,"daily":null}),
                "configure private bot activations",
            ),
            (
                json!({"type":"bot_activation_daily_get","id":"5","botId":b}),
                "read private bot activations",
            ),
            (
                json!({"type":"bot_activation_event","id":"6","botId":b,"workKey":"k","occurrenceId":"o","text":"t"}),
                "admit a private bot activation event",
            ),
            (
                json!({"type":"bot_assignment_submit","id":"7","botId":b,"submissionId":"s","text":"t"}),
                "submit a private bot assignment",
            ),
            (
                json!({"type":"bot_assignment_list","id":"8","botId":b}),
                "list private bot assignments",
            ),
            (
                json!({"type":"bot_assignment_start","id":"9","botId":b,"assignmentId":a}),
                "start a private bot assignment",
            ),
            (
                json!({"type":"bot_assignment_status","id":"10","botId":b,"assignmentId":a}),
                "read a private bot assignment run",
            ),
            (
                json!({"type":"bot_assignment_reply_append","id":"11","botId":b,"assignmentId":a,"replyId":"r","text":"t"}),
                "append a private bot assignment reply",
            ),
            (
                json!({"type":"bot_assignment_reply_list","id":"12","botId":b,"assignmentId":a}),
                "list private bot assignment replies",
            ),
        ];
        for (via, refusal) in [
            (Via::Paired, "a paired device may not"),
            (
                Via::Tailnet { owner: false },
                "only this machine's owner may",
            ),
        ] {
            let (number, client) = connect(&server);
            server.state.lock().unwrap().client(number).unwrap().via = via;
            for (request, action) in &requests {
                assert!(server.handle(number, request));
                assert_eq!(
                    received(&client),
                    json!({"type":"error","id":request["id"],"message":format!("{refusal} {action}")}),
                    "{via:?}"
                );
            }
        }
        assert!(!server.paths.bots().exists());
    }

    #[test]
    fn a_never_started_session_closes_at_once_or_when_its_undo_ends() {
        let files = Files::new("lazy-close");
        let project = files.project();
        let saved = vec![
            saved_session("a1", "one", &project, None),
            saved_session("b2", "two", &project, None),
        ];
        let state = files.0.join("state");
        let server = restored_server(&state, no_agent, &saved);
        let (number, client) = connect(&server);
        let path = state.join("sessions.json");

        assert!(server.handle(number, &json!({"type": "close", "session": "a1"})));
        assert_eq!(
            received_of(&client, "sessions")["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["id"].clone())
                .collect::<Vec<_>>(),
            [json!("b2")]
        );
        assert_eq!(saved::read(&path).unwrap(), saved[1..]);

        // With undo: listed closed and no longer saved, then gone.
        assert!(server.handle(
            number,
            &json!({"type": "close", "session": "b2", "undo": 1})
        ));
        assert_eq!(
            received_of(&client, "sessions")["sessions"][0]["closed"],
            true
        );
        assert_eq!(saved::read(&path).unwrap(), []);
        assert_eq!(received_of(&client, "sessions")["sessions"], json!([]));
        assert_eq!(listed(&server, number, &client), json!([]));
    }

    #[test]
    fn attaching_to_a_restored_session_starts_its_agent_once_resuming_its_conversation() {
        static STARTED: Mutex<Vec<(PathBuf, Option<String>, bool)>> = Mutex::new(Vec::new());
        fn counted(
            cwd: &std::path::Path,
            launch: Option<&Launch>,
            resume: Option<&str>,
        ) -> Spawned {
            let started = (
                cwd.to_path_buf(),
                resume.map(str::to_string),
                launch.is_some(),
            );
            STARTED.lock().unwrap().push(started);
            quiet_agent(cwd)
        }
        let files = Files::new("lazy-attach");
        let project = files.project();
        let said =
            json!({"role": "user", "content": [{"type": "text", "text": "hi"}], "timestamp": 1});
        let lines = [
            json!({"type": "session", "version": 3, "id": "p1", "timestamp": "2026-01-01T00:00:00.000Z", "cwd": "/w"}),
            json!({"type": "message", "id": "a", "parentId": null, "timestamp": "2026-01-01T00:00:01.000Z", "message": said}),
        ];
        let file = files.0.join("session.jsonl");
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
        std::fs::write(&file, text).unwrap();
        let file = file.to_str().unwrap();
        let saved = vec![saved_session("a1", "Fix the bug", &project, Some(file))];
        let server = restored_server(&files.0.join("state"), counted, &saved);
        assert!(STARTED.lock().unwrap().is_empty(), "started on restore");

        // Two clients open it together: one agent, resuming its file, and
        // each sees the saved conversation at once.
        let (first, one) = connect(&server);
        let (second, two) = connect(&server);
        std::thread::scope(|scope| {
            for number in [first, second] {
                let server = &server;
                scope.spawn(move || {
                    assert!(server.handle(number, &json!({"type": "attach", "session": "a1"})));
                });
            }
        });
        assert_eq!(
            *STARTED.lock().unwrap(),
            [(project.clone(), Some(file.to_string()), false)]
        );
        for client in [&one, &two] {
            assert_eq!(
                received_of(client, "snapshot"),
                json!({"type": "snapshot", "session": "a1", "messages": [said], "state": {},
                    "questions": [], "starting": true})
            );
        }
        // Attached again later: the same agent.
        assert!(server.handle(first, &json!({"type": "detach", "session": "a1"})));
        assert!(server.handle(first, &json!({"type": "attach", "session": "a1"})));
        assert_eq!(STARTED.lock().unwrap().len(), 1);
        // Its title and id as before; still restored until it runs.
        let cwd = project.display().to_string();
        assert_eq!(
            listed(&server, first, &one),
            json!([{"id": "a1", "title": "Fix the bug", "cwd": cwd, "state": "idle", "restored": true}])
        );
        assert!(server.handle(first, &json!({"type": "close", "session": "a1"})));
        wait_until(|| server.state.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn restarting_a_never_started_session_starts_its_agent() {
        static STARTED: AtomicU64 = AtomicU64::new(0);
        fn counted(cwd: &std::path::Path, _: Option<&Launch>, _: Option<&str>) -> Spawned {
            STARTED.fetch_add(1, Ordering::SeqCst);
            quiet_agent(cwd)
        }
        let files = Files::new("lazy-restart");
        let project = files.project();
        let saved = vec![saved_session("a1", "Fix the bug", &project, None)];
        let server = restored_server(&files.0.join("state"), counted, &saved);
        assert_eq!(STARTED.load(Ordering::SeqCst), 0, "started on restore");
        let (number, client) = connect(&server);
        let cwd = project.display().to_string();
        let restart = json!({"type": "restart", "session": "a1", "cwd": cwd});
        assert!(server.handle(number, &restart));
        assert_eq!(STARTED.load(Ordering::SeqCst), 1);
        assert_eq!(
            listed(&server, number, &client),
            json!([{"id": "a1", "title": "Fix the bug", "cwd": cwd, "state": "idle"}])
        );
        assert!(server.handle(number, &json!({"type": "close", "session": "a1"})));
        wait_until(|| server.state.lock().unwrap().sessions.is_empty());
    }

    /// Holds a stand-in agent's start until a test lets it go on.
    struct Hold {
        entered: AtomicBool,
        open: Mutex<bool>,
        opened: std::sync::Condvar,
    }

    impl Hold {
        const fn new() -> Self {
            Self {
                entered: AtomicBool::new(false),
                open: Mutex::new(false),
                opened: std::sync::Condvar::new(),
            }
        }

        /// The first start to come waits here until [`Self::open`].
        fn first_waits(&self) {
            if self.entered.swap(true, Ordering::SeqCst) {
                return;
            }
            let mut open = self.open.lock().unwrap();
            while !*open {
                open = self.opened.wait(open).unwrap();
            }
        }

        fn wait_entered(&self) {
            wait_until(|| self.entered.load(Ordering::SeqCst));
        }

        fn open(&self) {
            *self.open.lock().unwrap() = true;
            self.opened.notify_all();
        }
    }

    #[test]
    fn attaching_to_a_running_session_never_waits_on_another_sessions_start() {
        static HOLD: Hold = Hold::new();
        fn held(cwd: &std::path::Path, _: Option<&Launch>, _: Option<&str>) -> Spawned {
            if cwd.ends_with("elsewhere") {
                HOLD.first_waits();
            }
            quiet_agent(cwd)
        }
        let files = Files::new("lazy-other");
        let project = files.project();
        let saved = vec![
            saved_session("a1", "one", &project, None),
            saved_session("b2", "two", &files.0.join("elsewhere"), None),
        ];
        let server = restored_server(&files.0.join("state"), held, &saved);
        let (first, _one) = connect(&server);
        assert!(server.handle(first, &json!({"type": "attach", "session": "a1"})));
        let (second, _two) = connect(&server);
        let (third, three) = connect(&server);
        let server = &server;
        std::thread::scope(|scope| {
            // b2's agent takes its time to start.
            let starting = scope
                .spawn(move || server.handle(second, &json!({"type": "attach", "session": "b2"})));
            HOLD.wait_entered();
            let (done, finished) = mpsc::channel();
            scope.spawn(move || {
                let _ =
                    done.send(server.handle(third, &json!({"type": "attach", "session": "a1"})));
            });
            let at_once = finished.recv_timeout(Duration::from_secs(3));
            HOLD.open();
            assert_eq!(
                at_once,
                Ok(true),
                "the attach waited on another session's start"
            );
            assert!(starting.join().unwrap());
        });
        assert_eq!(received_of(&three, "snapshot")["session"], "a1");
        for session in ["a1", "b2"] {
            assert!(server.handle(first, &json!({"type": "close", "session": session})));
        }
        wait_until(|| server.state.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn a_restart_and_an_attach_together_leave_one_agent_running_and_none_orphaned() {
        static HOLD: Hold = Hold::new();
        static AGENTS: Mutex<Vec<Arc<PiProcess>>> = Mutex::new(Vec::new());
        fn held(cwd: &std::path::Path, _: Option<&Launch>, _: Option<&str>) -> Spawned {
            HOLD.first_waits();
            let (process, incoming) = quiet_agent(cwd)?;
            AGENTS.lock().unwrap().push(process.clone());
            Ok((process, incoming))
        }
        let alive = || {
            let agents = AGENTS.lock().unwrap();
            agents
                .iter()
                .filter(|agent| !agent.ended())
                .cloned()
                .collect::<Vec<_>>()
        };
        let files = Files::new("lazy-race");
        let project = files.project();
        let saved = vec![saved_session("a1", "Fix the bug", &project, None)];
        let server = restored_server(&files.0.join("state"), held, &saved);
        let (first, _one) = connect(&server);
        let (second, two) = connect(&server);
        let cwd = project.display().to_string();
        let server = &server;
        std::thread::scope(|scope| {
            // The restart's agent takes its time to start; a client opens
            // the session meanwhile.
            let restart = json!({"type": "restart", "session": "a1", "cwd": cwd});
            let restarting = scope.spawn(move || server.handle(first, &restart));
            HOLD.wait_entered();
            let attaching = scope
                .spawn(move || server.handle(second, &json!({"type": "attach", "session": "a1"})));
            // Time for an attach that doesn't wait to start an agent.
            let deadline = Instant::now() + Duration::from_secs(1);
            while AGENTS.lock().unwrap().is_empty() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            HOLD.open();
            assert!(restarting.join().unwrap());
            assert!(attaching.join().unwrap());
        });
        // One agent runs, the session's own; none left behind.
        wait_until(|| alive().len() <= 1);
        let running = alive();
        assert_eq!(running.len(), 1, "no agent runs");
        {
            let mut state = server.state.lock().unwrap();
            let process = state.session("a1").unwrap().process.clone().unwrap();
            assert!(Arc::ptr_eq(&process, &running[0]));
        }
        assert_eq!(received_of(&two, "snapshot")["session"], "a1");
        assert!(server.handle(first, &json!({"type": "close", "session": "a1"})));
        wait_until(|| server.state.lock().unwrap().sessions.is_empty());
        wait_until(|| alive().is_empty());
    }

    #[test]
    fn an_agent_that_fails_to_start_on_attach_is_listed_with_why_and_tried_again_on_the_next() {
        static CALLS: AtomicU64 = AtomicU64::new(0);
        fn failing_once(cwd: &std::path::Path, _: Option<&Launch>, _: Option<&str>) -> Spawned {
            if CALLS.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err("no gentle-shell here".into());
            }
            quiet_agent(cwd)
        }
        let files = Files::new("lazy-fail");
        let project = files.project();
        let saved = vec![saved_session("a1", "Fix the bug", &project, None)];
        let server = restored_server(&files.0.join("state"), failing_once, &saved);
        let (number, client) = connect(&server);
        let attach = json!({"type": "attach", "session": "a1"});
        assert!(server.handle(number, &attach));
        assert_eq!(
            received_of(&client, "error"),
            json!({"type": "error", "session": "a1", "message": "no gentle-shell here"})
        );
        let cwd = project.display().to_string();
        assert_eq!(
            listed(&server, number, &client),
            json!([{"id": "a1", "title": "Fix the bug", "cwd": cwd, "state": "error",
                "error": "could not start the agent: no gentle-shell here", "restored": true}])
        );
        // The next attach tries again, and the error goes once it runs.
        assert!(server.handle(number, &attach));
        assert_eq!(received_of(&client, "snapshot")["session"], "a1");
        assert_eq!(CALLS.load(Ordering::SeqCst), 2);
        assert_eq!(
            listed(&server, number, &client),
            json!([{"id": "a1", "title": "Fix the bug", "cwd": cwd, "state": "idle", "restored": true}])
        );
        assert!(server.handle(number, &json!({"type": "close", "session": "a1"})));
        wait_until(|| server.state.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn a_start_that_panics_leaves_the_session_openable() {
        static CALLS: AtomicU64 = AtomicU64::new(0);
        fn panicking_once(cwd: &std::path::Path, _: Option<&Launch>, _: Option<&str>) -> Spawned {
            if CALLS.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("the spawn crashed");
            }
            quiet_agent(cwd)
        }
        let files = Files::new("lazy-panic");
        let project = files.project();
        let saved = vec![saved_session("a1", "Fix the bug", &project, None)];
        let server = restored_server(&files.0.join("state"), panicking_once, &saved);
        let crashed =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| server.ensure_started("a1")));
        assert!(crashed.is_err());
        assert!(!server.state.lock().unwrap().sessions[0].starting);
        // The next open is not stuck behind the crashed start.
        let (number, client) = connect(&server);
        assert!(server.handle(number, &json!({"type": "attach", "session": "a1"})));
        assert_eq!(received_of(&client, "snapshot")["session"], "a1");
        assert_eq!(CALLS.load(Ordering::SeqCst), 2);
        assert!(server.handle(number, &json!({"type": "close", "session": "a1"})));
        wait_until(|| server.state.lock().unwrap().sessions.is_empty());
    }

    /// A server for tests in `gss-<name>-<pid>`, with `terminals`.
    #[cfg(unix)]
    fn test_server(name: &str, terminals: Option<crate::terminal::Terminals>) -> Arc<Server> {
        let paths =
            Paths::in_dir(&std::env::temp_dir().join(format!("gss-{name}-{}", std::process::id())));
        Arc::new(Server {
            state: Mutex::default(),
            assignment_writes: Mutex::default(),
            counter: AtomicU64::default(),
            pairing: Mutex::new(Pairing::load(&paths.dir, hello(terminals.is_some()))),
            tailnet: Mutex::new(Tailnet {
                switch: tailnet::Switch::load(&paths.dir),
                allow_identified: true,
                listening: None,
                error: None,
            }),
            role: Mutex::new(Role::load(&paths.dir)),
            instance: "test".into(),
            hub: Mutex::default(),
            terminals,
            logins: Arc::default(),
            web: Mutex::new(Web {
                switch: tailnet::Switch::read(&paths.dir.join("web.json"), web::DEFAULT_PORT),
                local: false,
                running: None,
                error: None,
                retry: None,
            }),
            spawn: Server::spawn_agent,
            bot_start: BOT_START_DEADLINE,
            started: std::sync::Condvar::new(),
            paths,
        })
    }

    /// A client admitted to `server` as `via`: its connection, the `hello`
    /// it got and the task serving it.
    #[cfg(unix)]
    fn join(server: &Arc<Server>, via: Via) -> (Connection, Value, std::thread::JoinHandle<()>) {
        let (peer, accepted) = std::os::unix::net::UnixStream::pair().unwrap();
        let client = Connection::plain(Stream::Unix(peer), "test".into()).unwrap();
        let accepted = Connection::plain(Stream::Unix(accepted), "test".into()).unwrap();
        let server = server.clone();
        let task = std::thread::spawn(move || server.admit(accepted, via, None));
        let hello = plain::greet(&client, HELLO_DEADLINE).unwrap().unwrap();
        (client, hello, task)
    }

    #[cfg(unix)]
    #[test]
    fn private_bot_activation_is_for_the_machine_owner() {
        let server = test_server("activation-via", None);
        let daily = json!({"type":"bot_activation_daily_set", "id":"daily",
            "botId":"1234567890abcdef", "daily":null});
        let event = json!({"type":"bot_activation_event", "id":"event", "botId":"1234567890abcdef",
            "workKey":"notes", "occurrenceId":"revision-3", "text":"Review the notes."});
        let read = json!({"type":"bot_activation_daily_get", "id":"read",
            "botId":"1234567890abcdef"});
        for (via, refusal) in [
            (Via::Paired, "a paired device may not"),
            (
                Via::Tailnet { owner: false },
                "only this machine's owner may",
            ),
        ] {
            let (client, hello, task) = join(&server, via);
            assert!(hello.get("botActivations").is_none());
            for (request, action) in [
                (&daily, "configure private bot activations"),
                (&event, "admit a private bot activation event"),
                (&read, "read private bot activations"),
            ] {
                client.send(request).unwrap();
                assert_eq!(
                    plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                    json!({"type":"error", "id":request["id"], "message":format!("{refusal} {action}")})
                );
            }
            client.send(&json!({"type":"list"})).unwrap();
            assert_eq!(
                plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                json!({"type":"sessions", "sessions":[]})
            );
            drop(client);
            task.join().unwrap();
        }
        let (client, hello, task) = join(&server, Via::Tailnet { owner: true });
        assert_eq!(hello["botActivations"], true);
        drop(client);
        task.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn private_bots_and_assignments_are_for_the_owner_not_every_session_client() {
        let server = test_server("bots-via", None);
        let list = json!({"type": "bot_list", "id": "list"});
        let create = json!({"type": "bot_create", "id": "create", "bot": {
            "name": "Notes", "instructions": "Summarize notes.",
            "cwd": std::env::temp_dir(),
        }});
        let assignment_list = json!({"type": "bot_assignment_list", "id": "history",
            "botId": "1234567890abcdef"});
        let submit = json!({"type": "bot_assignment_submit", "id": "submit",
            "botId": "1234567890abcdef", "submissionId": "manual-1", "text": "Summarize notes."});
        let start = json!({"type": "bot_assignment_start", "id": "start",
            "botId": "1234567890abcdef", "assignmentId": "abcdef1234567890"});
        let status = json!({"type": "bot_assignment_status", "id": "status",
            "botId": "1234567890abcdef", "assignmentId": "abcdef1234567890"});
        let delete = json!({"type": "bot_delete", "id": "delete", "botId": "1234567890abcdef"});
        for (via, refusal) in [
            (Via::Paired, "a paired device may not"),
            (
                Via::Tailnet { owner: false },
                "only this machine's owner may",
            ),
        ] {
            let (client, hello, task) = join(&server, via);
            for (request, action) in [
                (&list, "list private bots"),
                (&create, "create a private bot"),
                (&assignment_list, "list private bot assignments"),
                (&submit, "submit a private bot assignment"),
                (&start, "start a private bot assignment"),
                (&status, "read a private bot assignment run"),
                (&delete, "delete a private bot"),
            ] {
                client.send(request).unwrap();
                assert_eq!(
                    plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                    json!({"type": "error", "id": request["id"],
                        "message": format!("{refusal} {action}")}),
                    "{via:?}"
                );
            }
            assert!(hello.get("botDefinitions").is_none());
            assert!(hello.get("botAssignments").is_none());
            assert!(hello.get("botDelete").is_none());
            assert!(!wire::supports_bot_assignment_runs(&hello));
            client.send(&json!({"type": "list"})).unwrap();
            assert_eq!(
                plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                json!({"type": "sessions", "sessions": []})
            );
            drop(client);
            task.join().unwrap();
        }

        for via in [Via::Local, Via::Tailnet { owner: true }] {
            let (client, hello, task) = join(&server, via);
            client.send(&list).unwrap();
            assert_eq!(
                plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                json!({"type": "bots", "id": "list", "bots": []})
            );
            assert_eq!(hello["botDefinitions"], true, "{via:?}");
            assert_eq!(hello["botAssignments"], true, "{via:?}");
            assert_eq!(hello["botDelete"], true, "{via:?}");
            assert!(wire::supports_bot_assignment_runs(&hello));
            drop(client);
            task.join().unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn private_bot_replies_are_for_the_owner_not_every_session_client() {
        let server = test_server("replies-via", None);
        server.paths.create().unwrap();
        struct Cleanup<'a>(&'a std::path::Path);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(self.0);
            }
        }
        let _cleanup = Cleanup(&server.paths.dir);
        let (owner, hello, owner_task) = join(&server, Via::Tailnet { owner: true });
        let send = |client: &Connection, request: &Value| {
            client.send(request).unwrap();
            plain::first_message(client, HELLO_DEADLINE).unwrap()
        };
        let bot = send(
            &owner,
            &json!({"type": "bot_create", "id": "bot", "bot": {
                "name": "Notes", "instructions": "Summarize notes.", "cwd": server.paths.dir,
            }}),
        );
        let bot = &bot["bot"]["id"];
        let assignment = send(
            &owner,
            &json!({"type": "bot_assignment_submit", "id": "submit",
            "botId": bot, "submissionId": "manual-1", "text": "Summarize notes."}),
        );
        let assignment_id = &assignment["assignment"]["id"];
        assert!(assignment_id.is_string(), "{assignment}");
        let list = json!({"type": "bot_assignment_reply_list", "id": "replies",
            "botId": bot, "assignmentId": assignment_id});
        let append = json!({"type": "bot_assignment_reply_append", "id": "append",
            "botId": bot, "assignmentId": assignment_id, "replyId": "continue", "text": "More notes."});

        for (via, refusal) in [
            (Via::Paired, "a paired device may not"),
            (
                Via::Tailnet { owner: false },
                "only this machine's owner may",
            ),
        ] {
            let (client, hello, task) = join(&server, via);
            for (request, action) in [
                (&list, "list private bot assignment replies"),
                (&append, "append a private bot assignment reply"),
            ] {
                assert_eq!(
                    send(&client, request),
                    json!({"type": "error", "id": request["id"],
                        "message": format!("{refusal} {action}")}),
                    "{via:?}"
                );
            }
            assert!(hello.get("botAssignmentReplies").is_none());
            drop(client);
            task.join().unwrap();

            assert_eq!(
                send(&owner, &list),
                json!({"type": "bot_assignment_replies", "id": "replies",
                "botId": bot, "assignmentId": assignment_id, "replies": []})
            );
            assert_eq!(
                send(
                    &owner,
                    &json!({"type": "bot_assignment_list", "id": "history", "botId": bot})
                ),
                json!({"type": "bot_assignments", "id": "history", "botId": bot,
                    "assignments": [assignment["assignment"]], "runs": {assignment_id.as_str().unwrap():
                    {"state": "queued", "sessionId": null, "sessionAvailable": false}}})
            );
        }
        assert_eq!(hello["botAssignmentReplies"], true);
        let reply = json!({"botId": bot, "assignmentId": assignment_id,
            "replyId": "continue", "text": "More notes."});
        assert_eq!(
            send(&owner, &append),
            json!({"type": "bot_assignment_reply_appended", "id": "append", "reply": reply})
        );
        assert_eq!(
            send(&owner, &list),
            json!({"type": "bot_assignment_replies", "id": "replies",
            "botId": bot, "assignmentId": assignment_id, "replies": [reply]})
        );
        drop(owner);
        owner_task.join().unwrap();
    }

    /// Every terminal request, for a terminal nobody has.
    #[cfg(unix)]
    fn terminal_requests() -> [Value; 6] {
        [
            json!({"type":"terminal_list", "id":"list"}),
            json!({"type":"terminal_open", "id":"open", "cwd":"/", "rows":24, "cols":80}),
            json!({"type":"terminal_attach", "id":"attach", "terminal":"missing"}),
            json!({"type":"terminal_input", "id":"input", "terminal":"missing", "data":"Cg=="}),
            json!({"type":"terminal_resize", "id":"resize", "terminal":"missing", "rows":30, "cols":90}),
            json!({"type":"terminal_close", "id":"close", "terminal":"missing"}),
        ]
    }

    /// Terminals are for whoever may run a program here (`exec`): this
    /// machine's programs, a paired device, the owner over the tailnet;
    /// someone let in only by `--tailnet-allow-identified` is refused as
    /// `exec` refuses them. Every client's `hello` says the server has them.
    #[cfg(unix)]
    #[test]
    fn terminal_sessions_are_for_whoever_may_run_a_program_here() {
        let server = test_server(
            "terminal-via",
            Some(crate::terminal::Terminals::start().unwrap()),
        );

        {
            let (client, hello, task) = join(&server, Via::Tailnet { owner: false });
            assert_eq!(hello["terminalSessions"], true, "as `exec`: {hello}");
            for message in terminal_requests() {
                client.send(&message).unwrap();
                assert_eq!(
                    plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                    json!({"type":"error", "id":message["id"], "message":NOT_OWNER_EXEC})
                );
            }
            drop(client);
            task.join().unwrap();
        }

        for via in [Via::Local, Via::Paired, Via::Tailnet { owner: true }] {
            let (owner, hello, task) = join(&server, via);
            assert_eq!(hello["terminalSessions"], true);
            owner
                .send(&json!({"type":"terminal_list", "id":"list"}))
                .unwrap();
            assert_eq!(
                plain::first_message(&owner, HELLO_DEADLINE).unwrap(),
                json!({"type":"terminals", "id":"list", "terminals":[]}),
                "{via:?}"
            );
            drop(owner);
            task.join().unwrap();
        }
    }

    /// Reading this machine's Engram is for whoever may run a program here:
    /// someone let in only by `--tailnet-allow-identified` is refused before
    /// anything is read. Every client's `hello` says the server reads it.
    #[cfg(unix)]
    #[test]
    fn engram_reads_are_for_whoever_may_run_a_program_here() {
        let server = test_server("engram-via", None);
        let (client, hello, task) = join(&server, Via::Tailnet { owner: false });
        assert_eq!(hello["engram"], true, "{hello}");
        let read = json!({"type":"engram", "id":"m1", "read":{"kind":"recent", "limit":5}});
        client.send(&read).unwrap();
        assert_eq!(
            plain::first_message(&client, HELLO_DEADLINE).unwrap(),
            json!({"type":"error", "id":"m1",
                "message":"only this machine's owner may read its memory"})
        );
        drop(client);
        task.join().unwrap();
    }

    /// Reading this machine's files is for whoever may run a program here:
    /// someone let in only by `--tailnet-allow-identified` is refused before
    /// anything is read. Every client's `hello` says the server reads them.
    #[cfg(unix)]
    #[test]
    fn file_reads_are_for_whoever_may_run_a_program_here() {
        let server = test_server("files-via", None);
        let (client, hello, task) = join(&server, Via::Tailnet { owner: false });
        assert_eq!(hello["files"], true, "{hello}");
        for read in [
            wire::fs_list("l1", "/", true),
            wire::fs_read("r1", "/etc/hosts", 10),
        ] {
            client.send(&read).unwrap();
            assert_eq!(
                plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                json!({"type":"error", "id":read["id"],
                    "message":"only this machine's owner may read its files"})
            );
        }
        drop(client);
        task.join().unwrap();
        for via in [Via::Local, Via::Paired, Via::Tailnet { owner: true }] {
            let (owner, _, task) = join(&server, via);
            owner.send(&wire::fs_read("r1", "/", 10)).unwrap();
            let answer = plain::first_message(&owner, HELLO_DEADLINE).unwrap();
            assert_eq!(
                (&answer["type"], &answer["id"]),
                (&json!("error"), &json!("r1")),
                "{via:?}: a folder isn't read, but it was asked: {answer}"
            );
            assert_ne!(
                answer["message"],
                "only this machine's owner may read its files"
            );
            drop(owner);
            task.join().unwrap();
        }
    }

    /// Signing in to providers on this machine is for whoever may run a
    /// program here: someone let in only by `--tailnet-allow-identified` is
    /// refused every sign-in message before any helper starts. Every
    /// client's `hello` says the server signs in.
    #[cfg(unix)]
    #[test]
    fn sign_ins_are_for_whoever_may_run_a_program_here() {
        let server = test_server("login-via", None);
        let requests = [
            wire::login_open("s1"),
            wire::login_input("s1", &pi_rpc::LoginRequest::List),
            wire::login_close("s1"),
        ];
        let (client, hello, task) = join(&server, Via::Tailnet { owner: false });
        assert_eq!(hello["login"], true, "{hello}");
        for message in &requests {
            client.send(message).unwrap();
            assert_eq!(
                plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                json!({"type":"error", "id":"s1",
                    "message":"only this machine's owner may sign in to its providers"})
            );
        }
        drop(client);
        task.join().unwrap();
        // The owner is past the gate: no helper is open by that name.
        for via in [Via::Local, Via::Paired, Via::Tailnet { owner: true }] {
            let (owner, hello, task) = join(&server, via);
            assert_eq!(hello["login"], true, "{via:?}");
            for message in &requests[1..] {
                owner.send(message).unwrap();
                assert_eq!(
                    plain::first_message(&owner, HELLO_DEADLINE).unwrap(),
                    json!({"type":"error", "id":"s1", "message":"there is no such sign-in helper"}),
                    "{via:?}"
                );
            }
            drop(owner);
            task.join().unwrap();
        }
    }

    /// A Unix server whose terminals couldn't start serves without them:
    /// its `hello` doesn't say it has them, and every terminal request is
    /// refused as on Windows.
    #[cfg(unix)]
    #[test]
    fn a_server_whose_terminals_could_not_start_serves_without_them() {
        assert!(hello(false).get("terminalSessions").is_none());
        let server = test_server("terminal-none", None);
        let (client, hello, task) = join(&server, Via::Local);
        assert!(hello.get("terminalSessions").is_none(), "{hello}");
        assert_eq!(hello["exec"], true, "{hello}");
        for message in terminal_requests() {
            client.send(&message).unwrap();
            assert_eq!(
                plain::first_message(&client, HELLO_DEADLINE).unwrap(),
                json!({"type":"error", "id":message["id"], "message":"terminal sessions are unavailable"})
            );
        }
        drop(client);
        task.join().unwrap();
    }

    #[test]
    fn tailnet_options_parse_and_give_back_the_same_arguments() {
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        assert_eq!(Options::parse(&[]).unwrap(), Options::default());
        let default = Options::parse(&args(&["--tailnet"])).unwrap();
        assert_eq!(default.tailnet, Some(pi_rpc::remote::tailnet::DEFAULT_PORT));
        let open =
            Options::parse(&args(&["--tailnet-allow-identified", "--tailnet=7297"])).unwrap();
        assert_eq!(Options::parse(&open.args()).unwrap(), open);
        assert_eq!(
            Options::parse(&args(&["--web"])).unwrap().web,
            Some(web::DEFAULT_PORT)
        );
        let phone = Options::parse(&args(&["--web-local", "--web=8080", "--tailnet"])).unwrap();
        assert_eq!((phone.web, phone.web_local), (Some(8080), true));
        assert_eq!(Options::parse(&phone.args()).unwrap(), phone);
        for wrong in [
            &["--web=0"][..],
            &["--tailnet=0"],
            &["--tailnet=x"],
            &["--tailnet-allow-identified"],
            &["--listen"],
        ] {
            assert!(Options::parse(&args(wrong)).is_err(), "{wrong:?}");
        }
    }
    /// P20 merge: the name `get_state` gives (`sessionName`, read by
    /// `remember_file`) titles a session by the desktop's rule, an empty one
    /// keeps the title, and a later prompt never replaces the name; a title
    /// restored unlike its folder stays until the agent names it.
    #[test]
    fn a_name_read_from_get_state_titles_a_session_and_holds_against_prompts() {
        let files = Files::new("rename");
        let project = files.project();
        let folder = folder_title(&project);
        let server = restored_server(
            &files.0.join("state"),
            no_agent,
            &[
                saved_session("a1", &folder, &project, None),
                saved_session("b2", "Fix the bug", &project, None),
            ],
        );
        let prompt = json!({"type": "message_start",
            "message": {"role": "user", "content": [{"type": "text", "text": "Something else"}]}});
        let mut state = server.state.lock().unwrap();
        let a1 = state.session("a1").unwrap();
        assert!(!a1.rename("  "));
        assert_eq!(a1.title, folder);
        assert!(a1.rename(" Auth fixes "));
        assert_eq!(a1.title, "Auth fixes");
        assert!(!a1.rename("Auth fixes"));
        assert!(!retitle(
            &prompt,
            &mut a1.title,
            &mut a1.title_source,
            &folder
        ));
        assert_eq!(a1.title, "Auth fixes");
        // A long or multi-line name lists on one line, cut as Pi's listing is.
        assert!(a1.rename(&format!("{}\nmore", "n".repeat(130))));
        assert_eq!(a1.title, format!("{}…", "n".repeat(120)));
        let b2 = state.session("b2").unwrap();
        assert!(!retitle(
            &prompt,
            &mut b2.title,
            &mut b2.title_source,
            &folder
        ));
        assert_eq!(b2.title, "Fix the bug");
        assert!(b2.rename("Named"));
        assert_eq!(b2.title, "Named");
    }
}
