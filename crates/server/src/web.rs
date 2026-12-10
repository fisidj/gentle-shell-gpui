//! Phone access: the host's web client and its API, over plain HTTP/1.1 on
//! loopback (`127.0.0.1`, and `::1` when the machine has it), for
//! `tailscale serve --bg http://127.0.0.1:<port>/<prefix>` to put HTTPS in
//! front of on the owner's tailnet. One request per connection; the event
//! streams stay open. Every path below is served only under `/<prefix>`
//! ([`prefix`]); anything else is 404.
//!
//! - `GET /`, `/app.js`, `/app.css`, `/manifest.webmanifest`, `/sw.js`,
//!   `/icon.svg`: the client, built into the server (`crates/server/web`).
//! - `GET /api/events`: Server-Sent Events, `machines` with every machine
//!   of the hub (`hub.rs`) on connect and on every change, and `theme`, as
//!   `GET /api/theme` answers it, when this computer's desktop theme
//!   changes (looked at every [`THEME_POLL`]).
//! - `GET /api/session?machine=<id>&session=<id>[&full=1]`: Server-Sent
//!   Events, `snapshot` `{messages,state,questions,earlier,gentleTodo?}`
//!   (its latest turns, lightened, unless `full=1`: [`first_snapshot`];
//!   one marked `starting` while the agent starts, then the agent's own),
//!   then `record` per Pi record,
//!   `resolved` `{id}`, and `ended` `{reason}` last.
//! - `POST /api/command` `{machine,session,command}`: the Pi response.
//! - `POST /api/answer` `{machine,session,id,value|confirmed|cancelled}`:
//!   `{ok:true}`, or `{error}`.
//! - `GET /api/browse?machine=<id>&path=<path>`: the server's `folder`.
//! - `GET /api/file?machine=<id>&session=<id>&path=<path>`: `file`
//!   `{type,id,path,size,text,truncated}`, a text file of that session's
//!   folder (its first 256 KiB), read through the machine's own `fs_read`
//!   once the hub found the path inside that folder (`Hub::read_file`), or
//!   `{error}`.
//! - `GET /api/git?machine=<id>&session=<id>&view=branches|log`: the
//!   server's `git`, that session repository's branches or latest commits,
//!   or `{error}`; any other view is 400.
//! - `POST /api/open` `{machine,cwd}`: `{session}`.
//! - `GET /api/workspaces`: `{machine, workspaces: [{name, root, icon?,
//!   color}]}`, this computer's desktop workspaces (`workspaces.rs`) for
//!   the sessions of `machine`, this one ([`crate::hub::THIS`]).
//! - `GET /api/favourites`: `{machine, folders}`, this computer's
//!   Favourites (`favourites.rs`), or `{error}` (409) when they don't read.
//! - `POST /api/favourites` `{machine: "this", folder, starred}`: one
//!   folder starred or unstarred there; the list as `GET` answers it, or
//!   `{error, reason}` (`favourites::Refused`).
//! - `GET /api/theme`: `{name, light, vars, note?}`, this computer's desktop
//!   theme as the phone's colour tokens (`theme.rs`).
//! - `GET /api/bots?machine=<id>`: the machine's private bot names and ids.
//! - `GET /api/bot-assignments?machine=<id>&botId=<id>`: the bot's history.
//! - `POST /api/bot-assignments` `{machine,botId,submissionId,text}`: the
//!   recorded assignment, not a session or running work.
//! - `GET /api/bot-assignment-replies?machine=<id>&botId=<id>&assignmentId=<id>`:
//!   queued replies in append order for one assignment.
//! - `POST /api/bot-assignment-replies` `{machine,botId,assignmentId,replyId,text}`:
//!   the recorded reply, not delivered input or running work.
//! - `GET /api/bot-assignment-run?machine=<id>&botId=<id>&assignmentId=<id>`:
//!   read delivery and session availability without starting anything.
//! - `POST /api/bot-assignment-run` `{machine,botId,assignmentId}`: explicitly
//!   start that assignment and return the same run status projection.
//! - `POST /api/bot-delete` `{machine,botId}`: delete that bot (its
//!   conversations stay) and answer `{machine,botId,deleted:true}`.
//! - `GET /api/bot-daily?machine=<id>&botId=<id>`: `{machine,botId,daily}`,
//!   the bot's daily rule (`{workKey,text}`, with `time` and `days` when
//!   chosen) or `null`, and `clock` (`{time,utcOffsetMinutes}`) when the
//!   machine's server reports it.
//! - `POST /api/bot-daily` `{machine,botId,daily}`: set that rule, or turn it
//!   off with `null`; the same answer.
//!
//! Who gets in ([`admit`]): only connections from this machine, naming it
//! (`127.0.0.1`, `localhost`, `::1`) or its own MagicDNS name as the host,
//! so a web page elsewhere can't reach it by renaming itself to loopback.
//! `tailscale serve` adds `Tailscale-User-Login`, which must be this
//! machine's owner in Tailscale; a request without it is served only with
//! `--web-local`, for testing on this machine. That is read from Tailscale
//! again after [`MACHINE_FOR`]. No CORS, and no change a page of another
//! site asks for ([`same_site`], any method but `GET`): `Sec-Fetch-Site:
//! cross-site`, or an `Origin` other than this server's own, gets 403, and a `POST` must be
//! `application/json` (415), which a page elsewhere can't send without
//! CORS. API answers are never cached. Any process on this machine can
//! send those headers, so the prefix, which only the owner and `tailscale
//! serve` know, is what keeps another account out.
//!
//! Limits: [`CONNECTIONS`] at once (one more is closed at once), a request's
//! head and body within [`READ_DEADLINE`] in all, its head read and let in
//! before its body is, up to [`HEADERS`] headers (431 past them), and a body
//! only with a `Content-Length` (411).

use std::collections::{BTreeMap, HashMap};
use std::io::{Read as _, Write as _};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};
use pi_rpc::desktop_rpc::{
    BackgroundPolicy, MAX_SESSION_ID_UNITS, MAX_SESSIONS_LIMIT, PermissionMode, ReviewScope,
};
use pi_rpc::remote::relay::GitView;
use serde_json::{Value, json};

use crate::hub::{Failure, Hub};
use crate::tailnet::Tailscale;

/// The port phone access listens on unless told another.
pub const DEFAULT_PORT: u16 = 47472;

/// How often an idle event stream gets a comment, so proxies keep it and a
/// phone that left is noticed.
const KEEP_ALIVE: Duration = Duration::from_secs(15);

/// How often the machines stream looks for a change of the desktop theme
/// (`theme::Places::stamp`), as the app looks for theme files.
const THEME_POLL: Duration = Duration::from_secs(2);

/// The longest request head, and body.
const HEAD_LIMIT: usize = 16 * 1024;
const BODY_LIMIT: usize = 1024 * 1024;
/// A message to the agent may carry images the phone already shrank: its
/// body may be larger, and take longer to arrive over a phone's network.
const COMMAND_LIMIT: usize = 24 * 1024 * 1024;
const COMMAND_DEADLINE: Duration = Duration::from_secs(120);
/// At most this many bodies larger than [`BODY_LIMIT`] are read at once;
/// another gets 503, so memory stays bounded.
const LARGE_BODIES: usize = 2;
static LARGE_READING: AtomicUsize = AtomicUsize::new(0);

/// The Desktop requests the phone may make of a session: what it reads, and
/// the few changes the composer offers (cancel a subagent or a job, refresh
/// the subscription usage, apply a profile to the session, clear the
/// session's profile). Of the modes, the phone changes this session's
/// permission mode (never the default), this repository's review mode (never
/// the machine-wide one) and the background-subagents policy. Of the saved
/// sessions, the phone lists the conversations of the session's own project
/// and resumes one of them in the session, by its id; nothing else about
/// sessions. Of the session feed's snapshot, the phone reads the activity
/// section alone (the phase label the desktop shows). Settings (`set_config`),
/// telemetry and credentials stay with the computer.
const DESKTOP_METHODS: [&str; 26] = [
    "get_subscription_usage",
    "refresh_subscription_usage",
    "get_usage_stats",
    "list_subagents",
    "cancel_subagent",
    "list_jobs",
    "get_job_output",
    "cancel_job",
    "get_changes",
    "get_change_diff",
    "get_config",
    "apply_profile",
    "get_profile_binding",
    "get_status",
    "get_permission_mode",
    "get_review_mode",
    "get_subagent_thread",
    "list_agent_definitions",
    "list_sessions",
    "switch_session",
    "set_permission_mode",
    "set_review_mode",
    "get_background_subagents",
    "set_background_subagents",
    "clear_profile_binding",
    "get_snapshot",
];

/// The longest `list_sessions` cursor the phone may pass on, in bytes. The
/// extension's cursor is opaque and short (an encoded time and session id);
/// this bounds it with room for the longest id the protocol allows.
const CURSOR_LIMIT: usize = 4096;

/// The longest profile name and confirmation token the phone may pass on, in
/// UTF-16 units: the 1 to 128 the protocol documents for `apply_profile`'s
/// `profile` and `confirmation` and the `confirmationToken` of
/// `set_review_mode` and `set_background_subagents`.
const CONFIRMATION_UNITS: usize = 128;

/// The most headers a request may have.
const HEADERS: usize = 64;

/// How long a request, head and body, may take to arrive in all, and a
/// write to be taken.
const READ_DEADLINE: Duration = Duration::from_secs(10);
const WRITE_DEADLINE: Duration = Duration::from_secs(30);

/// How long a listener sleeps with nothing to accept: its stop's wait.
const ACCEPT_PAUSE: Duration = Duration::from_millis(50);

/// The most connections served at once, event streams included.
const CONNECTIONS: usize = 64;

/// How long what Tailscale says of this machine (its owner, its name) is
/// kept before it is read again.
const MACHINE_FOR: Duration = Duration::from_secs(5 * 60);

/// The client, by path: its type and its bytes, from `crates/server/web/`,
/// which is committed with the server and built into it (no build step).
const FILES: [(&str, &str, &[u8]); 13] = [
    (
        "/",
        "text/html; charset=utf-8",
        include_bytes!("../web/index.html"),
    ),
    (
        "/app.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../web/app.js"),
    ),
    (
        "/dom.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../web/dom.js"),
    ),
    (
        "/rich.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../web/rich.js"),
    ),
    (
        "/surfaces.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../web/surfaces.js"),
    ),
    (
        "/i18n.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../web/i18n.js"),
    ),
    (
        "/app.css",
        "text/css; charset=utf-8",
        include_bytes!("../web/app.css"),
    ),
    (
        "/manifest.webmanifest",
        "application/manifest+json",
        include_bytes!("../web/manifest.webmanifest"),
    ),
    (
        "/sw.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../web/sw.js"),
    ),
    (
        "/icon.svg",
        "image/svg+xml",
        include_bytes!("../web/icon.svg"),
    ),
    // PNG for what can't read SVG: Android's notification icons (the badge,
    // a white silhouette on transparent), iOS's home screen.
    (
        "/icon-192.png",
        "image/png",
        include_bytes!("../web/icon-192.png"),
    ),
    (
        "/icon-512.png",
        "image/png",
        include_bytes!("../web/icon-512.png"),
    ),
    (
        "/badge.png",
        "image/png",
        include_bytes!("../web/badge.png"),
    ),
];

/// Give the offline-capable shell only the static catalog text it uses, not
/// private bot data. Keep both languages in the shell for browser selection.
fn localized_index(template: &[u8]) -> &[u8] {
    static INDEX: OnceLock<String> = OnceLock::new();
    INDEX
        .get_or_init(|| {
            let catalogs = [
                ("en", include_str!("../../core/locales/en.json")),
                ("es", include_str!("../../core/locales/es.json")),
            ]
            .into_iter()
            .map(|(language, catalog)| {
                let mut catalog: BTreeMap<String, String> =
                    serde_json::from_str(catalog).expect("valid interface catalog");
                catalog.retain(|key, _| {
                    key.starts_with("phone.bots.")
                        || key.starts_with("phone.ui.")
                        || key.starts_with("bots.status.")
                        || matches!(
                            key.as_str(),
                            "bots.title"
                                | "bots.reload"
                                | "bots.unavailable"
                                | "bots.loading"
                                | "bots.list_failed"
                                | "bots.empty"
                        )
                });
                (language, catalog)
            })
            .collect::<BTreeMap<_, _>>();
            let json = serde_json::to_string(&catalogs)
                .expect("interface texts serialize")
                .replace('<', "\\u003c");
            std::str::from_utf8(template)
                .expect("index is UTF-8")
                .replace("<!--BOT_TEXT-->", &json)
        })
        .as_bytes()
}

/// Phone access listening.
pub struct Running {
    pub port: u16,
    /// The secret first path segment it serves under.
    pub prefix: String,
    stop: Arc<AtomicBool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

impl Running {
    /// Stop listening: once this returns, nothing listens on its port. Event
    /// streams end at their next keep-alive.
    pub fn stop(self) {
        self.stop.store(true, Ordering::SeqCst);
        for thread in self.threads {
            let _ = thread.join();
        }
    }
}

/// Phone access bound to its port, not serving yet.
pub struct Bound {
    port: u16,
    prefix: String,
    listeners: Vec<TcpListener>,
    state: std::path::PathBuf,
}

/// Take loopback `port` for the phone, with the prefix kept in `state`.
pub fn bind(port: u16, state: &Path) -> Result<Bound> {
    let prefix = prefix(state)?;
    let mut listeners = vec![
        TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .with_context(|| format!("could not listen on 127.0.0.1 port {port}"))?,
    ];
    match TcpListener::bind((Ipv6Addr::LOCALHOST, port)) {
        Ok(listener) => listeners.push(listener),
        Err(error) => eprintln!("phone access: not on [::1]:{port}: {error}"),
    }
    for listener in &listeners {
        // Polled, so a stop needs no caller to wake it.
        listener.set_nonblocking(true)?;
    }
    Ok(Bound {
        port,
        prefix,
        listeners,
        state: state.to_path_buf(),
    })
}

impl Bound {
    /// Serve `hub`'s machines; `local`: without `Tailscale-User-Login` too
    /// (`--web-local`). Failing, nothing it started is left listening.
    pub fn serve(self, hub: Arc<Hub>, local: bool) -> Result<Running> {
        // Notifications: a phone that subscribed hears of what needs its
        // owner while phone access serves; one sender per hub, however
        // often serving starts again.
        let push = notifications(&hub, &self.state);
        let auth = Arc::new(Auth {
            local,
            prefix: self.prefix.clone(),
            machine: Mutex::default(),
            push,
            workspaces: crate::workspaces::file(),
            favourites: crate::favourites::file(),
            theme: crate::theme::Places::this_computer(),
        });
        let open = Arc::new(AtomicUsize::new(0));
        let mut running = Running {
            port: self.port,
            prefix: self.prefix,
            stop: Arc::new(AtomicBool::new(false)),
            threads: Vec::new(),
        };
        for listener in self.listeners {
            let (hub, auth, stop, open) = (
                hub.clone(),
                auth.clone(),
                running.stop.clone(),
                open.clone(),
            );
            let spawned = std::thread::Builder::new()
                .name("web".into())
                .spawn(move || accept(&listener, &hub, &auth, &stop, &open));
            match spawned {
                Ok(thread) => running.threads.push(thread),
                Err(error) => {
                    running.stop();
                    return Err(error).context("could not serve phone access");
                }
            }
        }
        eprintln!("phone access: listening on 127.0.0.1 port {}", running.port);
        Ok(running)
    }
}

/// One connection served, counted while it is held.
struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn accept(
    listener: &TcpListener,
    hub: &Arc<Hub>,
    auth: &Arc<Auth>,
    stop: &Arc<AtomicBool>,
    open: &Arc<AtomicUsize>,
) {
    while !stop.load(Ordering::SeqCst) {
        let Ok((socket, peer)) = listener.accept() else {
            std::thread::sleep(ACCEPT_PAUSE);
            continue;
        };
        // Past the cap, closed at once.
        let slot = Slot(open.clone());
        if open.fetch_add(1, Ordering::SeqCst) >= CONNECTIONS {
            continue;
        }
        if socket.set_nonblocking(false).is_err() {
            continue;
        }
        let (hub, auth, stop) = (hub.clone(), auth.clone(), stop.clone());
        let _ = std::thread::Builder::new()
            .name("web-request".into())
            .spawn(move || {
                let _slot = slot;
                serve(socket, peer, &hub, &auth, &stop);
            });
    }
}

/// Who may use phone access.
struct Auth {
    /// `--web-local`: requests without `Tailscale-User-Login` too.
    local: bool,
    prefix: String,
    /// What Tailscale says of this machine, and when it was read.
    machine: Mutex<Option<(Instant, Machine)>>,
    /// Web Push, when its key could be read or made.
    push: Option<Arc<crate::push::Sender>>,
    /// This computer's desktop `workspaces.json` (`workspaces.rs`).
    workspaces: Option<std::path::PathBuf>,
    /// This computer's desktop `favourite-folders.json` (`favourites.rs`).
    favourites: Option<std::path::PathBuf>,
    /// Where this computer's desktop theme is read from (`theme.rs`).
    theme: crate::theme::Places,
}

/// This machine as Tailscale says it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Machine {
    /// Its owner's login; empty for a tagged machine.
    owner: String,
    /// Its MagicDNS name, without the trailing dot.
    name: Option<String>,
}

impl Auth {
    fn machine(&self) -> Result<Machine, String> {
        self.machine_at(Instant::now(), || {
            let status = Tailscale::find()
                .and_then(|tailscale| tailscale.status())
                .map_err(|error| format!("{error:#}"))?;
            Ok(Machine {
                owner: status.owner_login,
                name: status.name,
            })
        })
    }

    /// What was read within [`MACHINE_FOR`] of `now`, else what `read` says.
    fn machine_at(
        &self,
        now: Instant,
        read: impl FnOnce() -> Result<Machine, String>,
    ) -> Result<Machine, String> {
        if let Some((at, machine)) = self.machine.lock().unwrap().as_ref()
            && now.saturating_duration_since(*at) < MACHINE_FOR
        {
            return Ok(machine.clone());
        }
        let machine = read()?;
        *self.machine.lock().unwrap() = Some((now, machine.clone()));
        Ok(machine)
    }
}

/// The secret path prefix, 64 hex digits, owner-only in `<state>/web-prefix`;
/// made on first use, and again once that file is deleted.
fn prefix(state: &Path) -> Result<String> {
    let file = state.join("web-prefix");
    if let Ok(saved) = std::fs::read_to_string(&file) {
        let saved = saved.trim();
        if saved.len() == 64 && saved.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(saved.to_string());
        }
    }
    let prefix = crate::local::token()?;
    crate::saved::write_private(&file, &prefix).context("could not save the phone prefix")?;
    Ok(prefix)
}

/// `path` within `/<prefix>` (`/` for the prefix itself); none outside it.
fn under<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    use subtle::ConstantTimeEq as _;
    let (head, rest) = path.strip_prefix('/')?.split_at_checked(prefix.len())?;
    let rest = if rest.is_empty() { "/" } else { rest };
    let secret = bool::from(head.as_bytes().ct_eq(prefix.as_bytes()));
    (secret && rest.starts_with('/')).then_some(rest)
}

/// Whether a request from `peer` naming `host`, with the
/// `Tailscale-User-Login` `login`, is served; why not. `machine` reads this
/// machine as Tailscale says it.
fn admit(
    peer: IpAddr,
    host: Option<&str>,
    login: Option<&str>,
    local: bool,
    machine: impl Fn() -> Result<Machine, String>,
) -> Result<(), String> {
    if !peer.is_loopback() {
        return Err("phone access answers only on this machine".into());
    }
    let name = host.map(host_name).unwrap_or_default();
    let named = match name.as_str() {
        "127.0.0.1" | "localhost" | "::1" => true,
        "" => false,
        name => machine().is_ok_and(|machine| {
            machine
                .name
                .is_some_and(|own| own.eq_ignore_ascii_case(name))
        }),
    };
    if !named {
        return Err("phone access answers only as this machine or its own tailnet name".into());
    }
    match login {
        Some(login) => {
            let owner = machine()?.owner;
            if owner.is_empty() {
                Err("this machine is tagged in Tailscale, so it has no owner to let in".into())
            } else if owner == login {
                Ok(())
            } else {
                Err(format!("{login} is not this machine's owner in Tailscale"))
            }
        }
        None if local => Ok(()),
        None => Err("phone access answers through tailscale serve, to this machine's owner".into()),
    }
}

/// The name in `host` (a `Host` header: a name, an IPv4 or a bracketed IPv6
/// address, and maybe a port), lowercase.
fn host_name(host: &str) -> String {
    let name = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split(']').next().unwrap_or_default(),
        None => match host.rsplit_once(':') {
            Some((name, port)) if port.chars().all(|c| c.is_ascii_digit()) => name,
            _ => host,
        },
    };
    name.to_ascii_lowercase()
}

/// Why `request` looks sent by a page of another site, which isn't
/// served: the browser says so (`Sec-Fetch-Site`), or names an `Origin`
/// that isn't this server's own (`http` or `https` with its `Host`).
fn same_site(request: &Request) -> Result<(), String> {
    let refused = || Err("phone access answers only its own pages".to_string());
    if request
        .header("sec-fetch-site")
        .is_some_and(|site| site.trim().eq_ignore_ascii_case("cross-site"))
    {
        return refused();
    }
    let Some(origin) = request.header("origin") else {
        return Ok(());
    };
    let host = request.header("host").unwrap_or_default().trim();
    let own = origin
        .trim()
        .split_once("://")
        .is_some_and(|(scheme, authority)| {
            ["http", "https"].contains(&scheme.to_ascii_lowercase().as_str())
                && !host.is_empty()
                && authority.eq_ignore_ascii_case(host)
        });
    if own { Ok(()) } else { refused() }
}

/// Whether `request`'s body is JSON, as its `Content-Type` says.
fn is_json(request: &Request) -> bool {
    request
        .header("content-type")
        .and_then(|kind| kind.split(';').next())
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"))
}

/// A request as read.
struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn query(&self, name: &str) -> Option<&str> {
        self.query.get(name).map(String::as_str)
    }
}

/// The request head at the start of `buffer`: its length and the request,
/// without its body; none while it is cut short.
fn parse_head(buffer: &[u8]) -> Result<Option<(usize, Request)>, (u16, String)> {
    let bad = |why: &str| (400, why.to_string());
    let mut headers = [httparse::EMPTY_HEADER; HEADERS];
    let mut parsed = httparse::Request::new(&mut headers);
    let head = match parsed.parse(buffer) {
        Ok(httparse::Status::Complete(head)) => head,
        Ok(httparse::Status::Partial) if buffer.len() < HEAD_LIMIT => return Ok(None),
        Ok(httparse::Status::Partial) => {
            return Err((431, "the request head is too long".into()));
        }
        Err(httparse::Error::TooManyHeaders) => {
            return Err((431, format!("a request may have at most {HEADERS} headers")));
        }
        Err(_) => return Err(bad("not an HTTP request")),
    };
    let target = parsed.path.unwrap_or_default();
    let (path, query) = split_target(target).ok_or_else(|| bad("a bad request path"))?;
    let request = Request {
        method: parsed.method.unwrap_or_default().to_string(),
        path,
        query,
        headers: parsed
            .headers
            .iter()
            .map(|header| {
                let value = String::from_utf8_lossy(header.value).into_owned();
                (header.name.to_string(), value)
            })
            .collect(),
        body: Vec::new(),
    };
    Ok(Some((head, request)))
}

/// Read what comes next on `stream` into `chunk`, by `deadline`.
fn receive(
    stream: &mut TcpStream,
    chunk: &mut [u8],
    deadline: Instant,
) -> Result<usize, (u16, String)> {
    let late = || (408, "the request took too long".to_string());
    let left = deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
        .ok_or_else(late)?;
    stream.set_read_timeout(Some(left)).map_err(|_| late())?;
    match stream.read(chunk) {
        Ok(0) => Err((400, "the request ended early".into())),
        Ok(read) => Ok(read),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            Err(late())
        }
        Err(_) => Err((400, "the request did not arrive".into())),
    }
}

/// Read one request's head from `stream` by `deadline`: the request, and
/// what came after its head; the status and why, when it can't be.
fn read_head(
    stream: &mut TcpStream,
    deadline: Instant,
) -> Result<(Request, Vec<u8>), (u16, String)> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let read = receive(stream, &mut chunk, deadline)?;
        buffer.extend_from_slice(&chunk[..read]);
        if let Some((head, request)) = parse_head(&buffer)? {
            return Ok((request, buffer.split_off(head)));
        }
    }
}

/// Read `request`'s body, which starts with `body`, from `stream` by
/// `deadline`.
fn read_body(
    stream: &mut TcpStream,
    deadline: Instant,
    request: &Request,
    mut body: Vec<u8>,
    limit: usize,
) -> Result<Vec<u8>, (u16, String)> {
    if request.header("transfer-encoding").is_some() {
        return Err((411, "a body must come with a Content-Length".into()));
    }
    let length = match request.header("content-length") {
        None => 0,
        Some(length) => length
            .trim()
            .parse::<usize>()
            .map_err(|_| (400, "a bad Content-Length".to_string()))?,
    };
    if length > limit {
        return Err((413, format!("a body may be at most {limit} bytes")));
    }
    let _large = if length > BODY_LIMIT {
        Some(Large::take().ok_or((503, "too many large requests at once".to_string()))?)
    } else {
        None
    };
    let mut chunk = [0u8; 4096];
    while body.len() < length {
        let read = receive(stream, &mut chunk, deadline)?;
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(length);
    Ok(body)
}

/// One of the [`LARGE_BODIES`] bodies being read, until dropped.
struct Large;

impl Large {
    fn take() -> Option<Self> {
        let mut reading = LARGE_READING.load(Ordering::SeqCst);
        loop {
            if reading >= LARGE_BODIES {
                return None;
            }
            match LARGE_READING.compare_exchange_weak(
                reading,
                reading + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return Some(Self),
                Err(now) => reading = now,
            }
        }
    }
}

impl Drop for Large {
    fn drop(&mut self) {
        LARGE_READING.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A request target's path and its query's fields, decoded.
fn split_target(target: &str) -> Option<(String, HashMap<String, String>)> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut fields = HashMap::new();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        fields.insert(decode(key)?, decode(value)?);
    }
    Some((decode(path)?, fields))
}

/// `text` with its `%XX` escapes and `+` decoded; none when they aren't
/// UTF-8 or are cut short.
fn decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                at += 3;
            }
            b'+' => {
                out.push(b' ');
                at += 1;
            }
            byte => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// Answer one request on `stream`.
fn serve(mut stream: TcpStream, peer: SocketAddr, hub: &Hub, auth: &Auth, stop: &AtomicBool) {
    let _ = stream.set_write_timeout(Some(WRITE_DEADLINE));
    let deadline = Instant::now() + READ_DEADLINE;
    let failed = |stream: &mut TcpStream, (status, why): (u16, String)| {
        let _ = reply(stream, status, &json!({"error": why}));
    };
    let (mut request, rest) = match read_head(&mut stream, deadline) {
        Ok(read) => read,
        Err(error) => return failed(&mut stream, error),
    };
    let Some(path) = under(&request.path, &auth.prefix).map(str::to_string) else {
        return failed(&mut stream, (404, "not found".into()));
    };
    let path = path.as_str();
    // Let in from the head, before its body is read.
    let admitted = admit(
        peer.ip(),
        request.header("host"),
        request.header("tailscale-user-login"),
        auth.local,
        || auth.machine(),
    )
    // Only what changes something needs to come from its own pages: a GET
    // from a link elsewhere (the URL in a chat) opens the app, and another
    // site can't read what a GET answers without CORS.
    .and_then(|()| match request.method.as_str() {
        "GET" => Ok(()),
        _ => same_site(&request),
    });
    if let Err(why) = admitted {
        eprintln!("phone access: refused {} {path}: {why}", request.method);
        return failed(&mut stream, (403, why));
    }
    if request.method == "POST" && !is_json(&request) {
        let why = "a request body must be application/json".to_string();
        return failed(&mut stream, (415, why));
    }
    // Only a message to the agent, which may carry images, may be large.
    let (limit, deadline) = match (request.method.as_str(), path) {
        ("POST", "/api/command") => (COMMAND_LIMIT, Instant::now() + COMMAND_DEADLINE),
        _ => (BODY_LIMIT, deadline),
    };
    match read_body(&mut stream, deadline, &request, rest, limit) {
        Ok(body) => request.body = body,
        Err(error) => return failed(&mut stream, error),
    }
    // `/<prefix>` alone: the client's relative URLs need the trailing slash.
    if request.path.len() == auth.prefix.len() + 1 {
        let _ = stream.write_all(
            format!(
                "HTTP/1.1 308 Permanent Redirect\r\nLocation: /{}/\r\nContent-Length: 0\r\n\
                 Connection: close\r\n\r\n",
                auth.prefix
            )
            .as_bytes(),
        );
        return;
    }
    let answered = match (request.method.as_str(), path) {
        ("GET", "/api/events") => {
            events(stream, hub, &auth.theme, stop);
            return;
        }
        ("GET", "/api/session") => {
            session(stream, hub, &request, stop);
            return;
        }
        ("POST", "/api/command") => command(hub, &request),
        ("POST", "/api/answer") => answer(hub, &request),
        ("GET", "/api/browse") => browse(hub, &request),
        ("GET", "/api/file") => read_file(hub, &request),
        ("GET", "/api/git") => git(hub, &request),
        ("GET", "/api/workspaces") => Ok(workspaces(auth)),
        ("GET", "/api/favourites") => favourites(auth),
        ("GET", "/api/theme") => Ok(crate::theme::current(&auth.theme)),
        ("POST", "/api/favourites") => {
            let _ = match star(auth, &request) {
                Ok(body) => reply(&mut stream, 200, &body),
                Err(refused) => {
                    let mut body = json!({"error": refused.why});
                    if let Some(reason) = refused.reason {
                        body["reason"] = reason.into();
                    }
                    reply(&mut stream, refused.status, &body)
                }
            };
            return;
        }
        ("GET", "/api/bots") => bots(hub, &request),
        ("GET", "/api/bot-assignments") => bot_history(hub, &request),
        ("POST", "/api/bot-assignments") => submit_bot_assignment(hub, &request),
        ("GET", "/api/bot-assignment-replies") => bot_assignment_replies(hub, &request),
        ("POST", "/api/bot-assignment-replies") => append_bot_assignment_reply(hub, &request),
        ("GET", "/api/bot-assignment-run") => bot_assignment_run(hub, &request),
        ("POST", "/api/bot-assignment-run") => start_bot_assignment(hub, &request),
        ("GET", "/api/bot-daily") => bot_daily(hub, &request),
        ("POST", "/api/bot-daily") => set_bot_daily(hub, &request),
        ("POST", "/api/bot-delete") => delete_bot(hub, &request),
        ("POST", "/api/open") => open(hub, &request),
        ("POST", "/api/desktop") => desktop(hub, &request),
        ("POST", "/api/approve") => approve(hub, &request),
        ("GET", "/api/push") => push_state(auth, &request),
        ("POST", "/api/push") => push_change(auth, &request),
        ("POST", "/api/close") => close(hub, &request),
        (_, "/api/events" | "/api/session" | "/api/browse" | "/api/file" | "/api/git")
        | (_, "/api/bots" | "/api/bot-assignments" | "/api/bot-assignment-replies")
        | (_, "/api/bot-assignment-run" | "/api/bot-daily" | "/api/bot-delete")
        | (_, "/api/command" | "/api/answer" | "/api/open" | "/api/desktop")
        | (_, "/api/approve" | "/api/push" | "/api/close" | "/api/workspaces")
        | (_, "/api/favourites" | "/api/theme") => {
            Err((405, "that method is not served there".into()))
        }
        (_, path) if path.starts_with("/api/") => Err((404, "no such API".into())),
        ("GET", path) => {
            let _ = match FILES.iter().find(|(served, _, _)| *served == path) {
                Some(("/", kind, bytes)) => {
                    send(&mut stream, 200, kind, localized_index(bytes), false)
                }
                Some((_, kind, bytes)) => send(&mut stream, 200, kind, bytes, false),
                None => send(
                    &mut stream,
                    404,
                    "text/plain; charset=utf-8",
                    b"not found",
                    false,
                ),
            };
            return;
        }
        _ => Err((405, "that method is not served there".into())),
    };
    let _ = match answered {
        Ok(body) => reply(&mut stream, 200, &body),
        Err((status, why)) => reply(&mut stream, status, &json!({"error": why})),
    };
}

type Answer = Result<Value, (u16, String)>;

/// `request`'s body as a JSON object.
fn body(request: &Request) -> Result<Value, (u16, String)> {
    serde_json::from_slice::<Value>(&request.body)
        .ok()
        .filter(Value::is_object)
        .ok_or((400, "the body must be a JSON object".into()))
}

/// `value[field]`, text.
fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str, (u16, String)> {
    value[field]
        .as_str()
        .ok_or_else(|| (400, format!("{field} must be text")))
}

/// What a failure answers: a refusal is the machine's answer.
fn failed(failure: Failure) -> Answer {
    match failure {
        Failure::Unknown(why) => Err((404, why)),
        Failure::Unreachable(why) => Err((502, why)),
        Failure::Refused(why) => Ok(json!({"error": why})),
        Failure::Unsupported(why) => Err((501, why)),
    }
}

fn bots(hub: &Hub, request: &Request) -> Answer {
    let machine = request
        .query("machine")
        .ok_or((400, "machine is required".into()))?;
    hub.bots(machine).or_else(failed)
}

fn bot_history(hub: &Hub, request: &Request) -> Answer {
    let machine = request
        .query("machine")
        .ok_or((400, "machine is required".into()))?;
    let bot = request
        .query("botId")
        .ok_or((400, "botId is required".into()))?;
    hub.bot_history(machine, bot).or_else(failed)
}

fn submit_bot_assignment(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    if body.as_object().is_none_or(|fields| fields.len() != 4) {
        return Err((
            400,
            "expected only machine, botId, submissionId and text".into(),
        ));
    }
    hub.submit_bot_assignment(
        text(&body, "machine")?,
        text(&body, "botId")?,
        text(&body, "submissionId")?,
        text(&body, "text")?,
    )
    .or_else(failed)
}

fn bot_assignment_replies(hub: &Hub, request: &Request) -> Answer {
    let machine = request
        .query("machine")
        .ok_or((400, "machine is required".into()))?;
    let bot = request
        .query("botId")
        .ok_or((400, "botId is required".into()))?;
    let assignment = request
        .query("assignmentId")
        .ok_or((400, "assignmentId is required".into()))?;
    hub.bot_assignment_replies(machine, bot, assignment)
        .or_else(failed)
}

fn append_bot_assignment_reply(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    if body.as_object().is_none_or(|fields| fields.len() != 5) {
        return Err((
            400,
            "expected only machine, botId, assignmentId, replyId and text".into(),
        ));
    }
    hub.append_bot_assignment_reply(
        text(&body, "machine")?,
        text(&body, "botId")?,
        text(&body, "assignmentId")?,
        text(&body, "replyId")?,
        text(&body, "text")?,
    )
    .or_else(failed)
}

fn bot_assignment_run(hub: &Hub, request: &Request) -> Answer {
    let machine = request
        .query("machine")
        .ok_or((400, "machine is required".into()))?;
    let bot = request
        .query("botId")
        .ok_or((400, "botId is required".into()))?;
    let assignment = request
        .query("assignmentId")
        .ok_or((400, "assignmentId is required".into()))?;
    hub.bot_assignment_run(machine, bot, assignment, false)
        .or_else(failed)
}

fn start_bot_assignment(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    if body.as_object().is_none_or(|fields| fields.len() != 3) {
        return Err((400, "expected only machine, botId and assignmentId".into()));
    }
    hub.bot_assignment_run(
        text(&body, "machine")?,
        text(&body, "botId")?,
        text(&body, "assignmentId")?,
        true,
    )
    .or_else(failed)
}

fn bot_daily(hub: &Hub, request: &Request) -> Answer {
    let machine = request
        .query("machine")
        .ok_or((400, "machine is required".into()))?;
    let bot = request
        .query("botId")
        .ok_or((400, "botId is required".into()))?;
    hub.bot_daily(machine, bot, None).or_else(failed)
}

fn set_bot_daily(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    let Some(daily) = body
        .get("daily")
        .filter(|_| body.as_object().is_some_and(|fields| fields.len() == 3))
    else {
        return Err((400, "expected only machine, botId and daily".into()));
    };
    hub.bot_daily(text(&body, "machine")?, text(&body, "botId")?, Some(daily))
        .or_else(failed)
}

fn delete_bot(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    if body.as_object().is_none_or(|fields| fields.len() != 2) {
        return Err((400, "expected only machine and botId".into()));
    }
    hub.bot_delete(text(&body, "machine")?, text(&body, "botId")?)
        .or_else(failed)
}

fn command(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    let (machine, session) = (text(&body, "machine")?, text(&body, "session")?);
    if !body["command"].is_object() {
        return Err((400, "command must be a JSON object".into()));
    }
    hub.command(machine, session, body["command"].clone())
        .or_else(failed)
}

fn answer(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    let (machine, session) = (text(&body, "machine")?, text(&body, "session")?);
    match hub.answer(machine, session, text(&body, "id")?, &body) {
        Ok(()) => Ok(json!({"ok": true})),
        Err(failure) => failed(failure),
    }
}

/// The hub's notification sender, started with it the first time.
fn notifications(hub: &Arc<Hub>, state: &Path) -> Option<Arc<crate::push::Sender>> {
    type Started = Option<(std::sync::Weak<Hub>, Arc<crate::push::Sender>)>;
    static STARTED: Mutex<Started> = Mutex::new(None);
    let mut started = STARTED.lock().unwrap();
    if let Some((watched, sender)) = started.as_ref()
        && watched
            .upgrade()
            .is_some_and(|watched| Arc::ptr_eq(&watched, hub))
    {
        return Some(sender.clone());
    }
    let sender = crate::push::Sender::new(state)
        .map(Arc::new)
        .map_err(|error| eprintln!("phone access: no notifications: {error:#}"))
        .ok()?;
    if let Err(error) = crate::push::start(hub.clone(), sender.clone(), state.to_path_buf()) {
        eprintln!("phone access: no notifications: {error:#}");
        return None;
    }
    *started = Some((Arc::downgrade(hub), sender.clone()));
    Some(sender)
}

/// `POST /api/approve` `{machine, session, id, confirmed}`: answer the
/// yes/no question `id` a notification named, from its Approve or Deny.
fn approve(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    let (machine, session) = (text(&body, "machine")?, text(&body, "session")?);
    let id = text(&body, "id")?;
    let confirmed = body["confirmed"]
        .as_bool()
        .ok_or((400, "confirmed must be true or false".to_string()))?;
    match hub.approve(machine, session, id, confirmed) {
        Ok(()) => Ok(json!({"ok": true})),
        Err(failure) => failed(failure),
    }
}

/// `GET /api/push?endpoint=…`: the key to subscribe with, and whether that
/// subscription is kept.
fn push_state(auth: &Auth, request: &Request) -> Answer {
    let push = auth
        .push
        .as_ref()
        .ok_or((503, "notifications are not available".to_string()))?;
    let subscribed = request.query("endpoint").is_some_and(|e| push.store.has(e));
    Ok(json!({"key": push.vapid.public(), "subscribed": subscribed}))
}

/// `POST /api/push` `{subscribe: <PushSubscription>}`, `{unsubscribe:
/// <endpoint>}` or `{test: <endpoint>}`.
fn push_change(auth: &Auth, request: &Request) -> Answer {
    let push = auth
        .push
        .as_ref()
        .ok_or((503, "notifications are not available".to_string()))?;
    let body = body(request)?;
    if body["subscribe"].is_object() {
        let subscription = crate::push::Subscription::parse(&body["subscribe"])
            .map_err(|error| (400, format!("{error:#}")))?;
        push.store
            .add(subscription)
            .map_err(|error| (500, format!("{error:#}")))?;
        return Ok(json!({"ok": true}));
    }
    if let Some(endpoint) = body["unsubscribe"].as_str() {
        push.store
            .remove(endpoint)
            .map_err(|error| (500, format!("{error:#}")))?;
        return Ok(json!({"ok": true}));
    }
    if let Some(endpoint) = body["test"].as_str() {
        let message = json!({"title": "Gentle Shell", "body": "Notifications work on this phone.", "state": "test"});
        return match push.send_to(endpoint, &message) {
            Ok(()) => Ok(json!({"ok": true})),
            Err(why) => Err((502, why)),
        };
    }
    Err((400, "say subscribe, unsubscribe or test".into()))
}

/// `POST /api/desktop`: one of [`DESKTOP_METHODS`] for a session, answered
/// with the extension's answer. `get_config` reads the profiles only,
/// `get_subagent_thread` a subagent by its id alone, `list_sessions` the
/// project's conversations and `switch_session` one by its id alone; the
/// mode setters change this session and this repository only, and a profile
/// applies to the session only (see [`desktop_allowed`]).
fn desktop(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    let (machine, session) = (text(&body, "machine")?, text(&body, "session")?);
    let method = text(&body, "method")?;
    desktop_allowed(method, &body["params"])?;
    let params = match &body["params"] {
        Value::Null => json!({}),
        params => params.clone(),
    };
    hub.desktop(machine, session, method, params)
        .or_else(failed)
}

/// Whether `params`, an object or none, holds no key but `keys`.
fn only_keys(params: &Value, keys: &[&str]) -> bool {
    params
        .as_object()
        .is_none_or(|object| object.keys().all(|key| keys.contains(&key.as_str())))
}

/// Whether `params` has no `key`, or a confirmation token within
/// [`CONFIRMATION_UNITS`] there.
fn token(params: &Value, key: &str) -> bool {
    params
        .get(key)
        .is_none_or(|token| token.as_str().is_some_and(within_units))
}

/// Whether `text` is 1 to [`CONFIRMATION_UNITS`] UTF-16 units.
fn within_units(text: &str) -> bool {
    (1..=CONFIRMATION_UNITS).contains(&text.encode_utf16().count())
}

/// Whether the phone may make the Desktop request `method` with `params`.
fn desktop_allowed(method: &str, params: &Value) -> Result<(), (u16, String)> {
    if !DESKTOP_METHODS.contains(&method) {
        return Err((403, format!("{method} is not offered to the phone")));
    }
    if !(params.is_null() || params.is_object()) {
        return Err((400, "params must be a JSON object".into()));
    }
    if method == "get_config" && params["store"] != "profiles" {
        return Err((403, "the phone reads only the profiles".into()));
    }
    // The session feed's activity section alone, exactly so: no other
    // section, no other key, and never the legacy snapshot (no params).
    if method == "get_snapshot" && *params != json!({"sections": ["activity"]}) {
        return Err((403, "the phone reads the session's activity only".into()));
    }
    // A profile applies to this session only, never as the default: its
    // name, `mode: "session"` and, when resent after the person approved the
    // extension's confirmation, its token (`confirmation`); nothing else.
    if method == "apply_profile" {
        let session = only_keys(params, &["profile", "mode", "confirmation"])
            && params["mode"] == "session"
            && params["profile"].as_str().is_some_and(within_units)
            && token(params, "confirmation");
        if !session {
            return Err((
                403,
                "the phone applies a profile to its session only".into(),
            ));
        }
    }
    // This session's permission mode, one of the four, and never `persist`:
    // the default a new session starts from stays the computer's.
    if method == "set_permission_mode" {
        let session = only_keys(params, &["mode"])
            && params["mode"]
                .as_str()
                .is_some_and(|mode| mode.parse::<PermissionMode>().is_ok());
        if !session {
            return Err((
                403,
                "the phone changes this session's permission mode only".into(),
            ));
        }
    }
    // This repository's review mode (`scope: "clone"`), never the
    // machine-wide one, with the token of an approved confirmation.
    if method == "set_review_mode" {
        let clone = only_keys(params, &["enabled", "scope", "confirmationToken"])
            && params["enabled"].is_boolean()
            && params["scope"] == ReviewScope::Clone.as_str()
            && token(params, "confirmationToken");
        if !clone {
            return Err((
                403,
                "the phone changes this repository's review mode only".into(),
            ));
        }
    }
    // The background-subagents policy, on or off, with the token of an
    // approved confirmation; the extension takes no scope or path for it.
    if method == "set_background_subagents" {
        let policy = only_keys(params, &["policy", "confirmationToken"])
            && params["policy"]
                .as_str()
                .is_some_and(|policy| policy.parse::<BackgroundPolicy>().is_ok())
            && token(params, "confirmationToken");
        if !policy {
            return Err((
                403,
                "the phone sets the background-subagents policy only".into(),
            ));
        }
    }
    if matches!(method, "get_background_subagents" | "clear_profile_binding")
        && !only_keys(params, &[])
    {
        return Err((403, format!("the phone asks {method} with no params")));
    }
    // A thread is read by the subagent's id alone, as `list_subagents` names
    // it: no paging and no other key, and an id that is empty or holds `/`
    // or `\` is refused. The extension resolves the id in its own in-memory
    // registry of this session's subagents (gentle-pi 5.2.0), so refusing
    // those characters is defense in depth.
    if method == "get_subagent_thread" {
        let id_only = params.as_object().is_some_and(|keys| keys.len() == 1)
            && params["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && !id.contains(['/', '\\']));
        if !id_only {
            return Err((
                403,
                "the phone reads a subagent's thread by its id only".into(),
            ));
        }
    }
    // The conversations of the session's own project (`scope: "project"`,
    // never `all`), a page of 1 to 50 after an opaque cursor of bounded
    // length, and no other key: no session path or folder reaches the
    // extension. The extension answers no path either (pi-rpc's
    // `desktop_rpc::sessions`).
    if method == "list_sessions" {
        let project = params.as_object().is_some_and(|keys| {
            keys.keys()
                .all(|key| matches!(key.as_str(), "scope" | "limit" | "cursor"))
        }) && params["scope"] == "project"
            && params.get("limit").is_none_or(|limit| {
                limit
                    .as_u64()
                    .is_some_and(|n| (1..=u64::from(MAX_SESSIONS_LIMIT)).contains(&n))
            })
            && params.get("cursor").is_none_or(|cursor| {
                cursor
                    .as_str()
                    .is_some_and(|c| !c.is_empty() && c.len() <= CURSOR_LIMIT)
            });
        if !project {
            return Err((
                403,
                "the phone lists the conversations of the session's project only".into(),
            ));
        }
    }
    // A conversation is resumed by its id alone, as `list_sessions` names it:
    // no `scope`, so the extension resolves it in the project's sessions.
    if method == "switch_session" {
        let id_only = params.as_object().is_some_and(|keys| keys.len() == 1)
            && params["id"]
                .as_str()
                .is_some_and(|id| (1..=MAX_SESSION_ID_UNITS).contains(&id.encode_utf16().count()));
        if !id_only {
            return Err((
                403,
                "the phone resumes a conversation by its id only".into(),
            ));
        }
    }
    Ok(())
}

/// `POST /api/close` `{machine, session}`: end the session; its agent stops.
fn close(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    match hub.close(text(&body, "machine")?, text(&body, "session")?) {
        Ok(()) => Ok(json!({"ok": true})),
        Err(failure) => failed(failure),
    }
}

fn browse(hub: &Hub, request: &Request) -> Answer {
    let machine = request
        .query("machine")
        .ok_or((400, "machine is missing".to_string()))?;
    hub.browse(machine, request.query("path").unwrap_or_default())
        .or_else(failed)
}

/// `GET /api/file?machine&session&path`: a text file of the session's folder.
fn read_file(hub: &Hub, request: &Request) -> Answer {
    let field = |name: &str| {
        request
            .query(name)
            .ok_or((400, format!("{name} is missing")))
    };
    hub.read_file(field("machine")?, field("session")?, field("path")?)
        .or_else(failed)
}

/// `GET /api/git?machine&session&view`: the branches or the latest commits
/// of the session's repository; any other view is refused before any
/// machine is asked.
fn git(hub: &Hub, request: &Request) -> Answer {
    let field = |name: &str| {
        request
            .query(name)
            .ok_or((400, format!("{name} is missing")))
    };
    let (machine, session) = (field("machine")?, field("session")?);
    let view = GitView::parse(&json!(field("view")?))
        .ok_or((400, "view must be \"branches\" or \"log\"".to_string()))?;
    hub.git_read(machine, session, view).or_else(failed)
}

/// `GET /api/workspaces`: this computer's desktop workspaces, read again
/// now, for the sessions of this machine.
fn workspaces(auth: &Auth) -> Value {
    let workspaces = auth
        .workspaces
        .as_deref()
        .map(crate::workspaces::read)
        .unwrap_or_default();
    json!({"machine": crate::hub::THIS, "workspaces": workspaces})
}

/// This computer's `favourite-folders.json`, when it has a home folder.
fn favourites_file(auth: &Auth) -> Result<&Path, (u16, String)> {
    auth.favourites
        .as_deref()
        .ok_or((404, "this computer has no favourites folder".to_string()))
}

/// `GET /api/favourites`: this computer's Favourites, read again now, for
/// the machine the phone knows as this one; why not, when they don't read.
fn favourites(auth: &Auth) -> Answer {
    let folders = crate::favourites::read(favourites_file(auth)?).map_err(|why| (409, why))?;
    Ok(json!({"machine": crate::hub::THIS, "folders": folders}))
}

/// `POST /api/favourites` `{machine: "this", folder, starred}`: star or
/// unstar one folder of this computer; the list now, as `GET` answers it.
/// A body that isn't such a change is refused as `invalid`.
fn star(auth: &Auth, request: &Request) -> Result<Value, crate::favourites::Refused> {
    use crate::favourites::Refused;
    let invalid = |(status, why): (u16, String)| Refused::new(status, "invalid", why);
    let body = body(request).map_err(invalid)?;
    if text(&body, "machine").map_err(invalid)? != crate::hub::THIS {
        return Err(invalid((
            400,
            "favourites are kept for this computer only".into(),
        )));
    }
    let folder = text(&body, "folder").map_err(invalid)?;
    let starred = body["starred"]
        .as_bool()
        .ok_or_else(|| invalid((400, "starred must be true or false".to_string())))?;
    let file = favourites_file(auth).map_err(|(status, why)| Refused {
        status,
        reason: None,
        why,
    })?;
    let folders = crate::favourites::star(file, folder, starred)?;
    Ok(json!({"machine": crate::hub::THIS, "folders": folders}))
}

fn open(hub: &Hub, request: &Request) -> Answer {
    let body = body(request)?;
    match hub.open(text(&body, "machine")?, text(&body, "cwd")?) {
        Ok(session) => Ok(json!({"session": session})),
        Err(failure) => failed(failure),
    }
}

/// `GET /api/events`: the machines now, then again on every change; and
/// the desktop theme on each change of it (the phone reads the one it
/// starts with, `GET /api/theme`).
fn events(mut stream: TcpStream, hub: &Hub, theme: &crate::theme::Places, stop: &AtomicBool) {
    let changes = hub.watch();
    if open_stream(&mut stream).is_err() {
        return;
    }
    let mut sent = Value::Null;
    let mut stamp = theme.stamp();
    let mut shown = crate::theme::current(theme);
    let mut written = Instant::now();
    loop {
        let machines = hub.machines();
        if machines != sent {
            if event(&mut stream, "machines", &machines).is_err() {
                return;
            }
            sent = machines;
            written = Instant::now();
        }
        // Only a change of the files it is read from reads the theme again,
        // and only another theme is sent.
        let now = theme.stamp();
        if now != stamp {
            stamp = now;
            let current = crate::theme::current(theme);
            if current != shown {
                if event(&mut stream, "theme", &current).is_err() {
                    return;
                }
                shown = current;
                written = Instant::now();
            }
        }
        match changes.recv_timeout(THEME_POLL) {
            Ok(()) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if written.elapsed() >= KEEP_ALIVE {
                    if keep_alive(&mut stream).is_err() {
                        return;
                    }
                    written = Instant::now();
                }
            }
            // The hub stopped: this machine stepped down.
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
        if stop.load(Ordering::SeqCst) {
            return;
        }
    }
}

/// `GET /api/session`: one session's snapshot, then its records, until it
/// ends, the phone leaves or phone access stops.
fn session(mut stream: TcpStream, hub: &Hub, request: &Request, stop: &AtomicBool) {
    let started = Instant::now();
    let (Some(machine), Some(session)) = (request.query("machine"), request.query("session"))
    else {
        let _ = reply(
            &mut stream,
            400,
            &json!({"error": "machine and session are needed"}),
        );
        return;
    };
    if open_stream(&mut stream).is_err() {
        return;
    }
    let ended = |stream: &mut TcpStream, reason: &str| {
        let _ = event(stream, "ended", &json!({"reason": reason}));
    };
    let watching = match hub.view(machine, session) {
        Ok(watching) => watching,
        Err(
            Failure::Unknown(why)
            | Failure::Unreachable(why)
            | Failure::Refused(why)
            | Failure::Unsupported(why),
        ) => {
            ended(&mut stream, &why);
            return;
        }
    };
    let full = request.query("full") == Some("1");
    let first = first_snapshot(&watching.snapshot, full);
    let Ok(bytes) = event(&mut stream, "snapshot", &first) else {
        return;
    };
    eprintln!(
        "timing: web: session {session}: first event {bytes} bytes, sent {} ms after the request",
        started.elapsed().as_millis()
    );
    loop {
        let sent = match watching.records.recv_timeout(KEEP_ALIVE) {
            Ok(message) => match message["type"].as_str() {
                // The agent's own, after one taken while it started.
                Some("snapshot") => {
                    event(&mut stream, "snapshot", &first_snapshot(&message, full)).map(drop)
                }
                Some("event") => event(&mut stream, "record", &message["record"]).map(drop),
                Some("resolved") => {
                    event(&mut stream, "resolved", &json!({"id": message["id"]})).map(drop)
                }
                Some("detached") => {
                    ended(
                        &mut stream,
                        message["reason"].as_str().unwrap_or("detached"),
                    );
                    return;
                }
                Some("error") => {
                    ended(
                        &mut stream,
                        message["message"].as_str().unwrap_or("refused"),
                    );
                    return;
                }
                _ => Ok(()),
            },
            Err(mpsc::RecvTimeoutError::Timeout) => keep_alive(&mut stream),
            // Too far behind: closed without `ended`, so the client comes
            // back for a fresh snapshot.
            Err(mpsc::RecvTimeoutError::Disconnected) if watching.fell_behind() => {
                let _ = stream.write_all(b": fell behind, reconnect for a fresh snapshot\n\n");
                return;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                ended(&mut stream, "the connection to the machine closed");
                return;
            }
        };
        if sent.is_err() || stop.load(Ordering::SeqCst) {
            return;
        }
    }
}

/// The bytes of JSON the messages of the phone's first snapshot hold at
/// most, unless the latest turn alone takes more.
const SNAPSHOT_BUDGET: usize = 256 * 1024;
/// The bytes of a tool's or a shell command's output that snapshot keeps.
const OUTPUT_CAP: usize = 8 * 1024;
/// The bytes of JSON a plan left out of that snapshot takes at most to be
/// carried in it; a larger one is dropped.
const PLAN_CAP: usize = 16 * 1024;
/// How a wake-up the agent gets on its own begins: a user message that is
/// not the reader's (`AGENT_WAKE` in `web/app.js`).
const AGENT_WAKE: &str = "[System-generated Gentle Agents notification, not written by the user]";

/// The phone's first snapshot of a session: with `full`, the host's as it
/// came; else the latest whole turns (from a user message on) within
/// [`SNAPSHOT_BUDGET`], the latest one at least, with no image data and each
/// output cut to [`OUTPUT_CAP`] (marked `cut`), and `earlier`: the messages
/// left out, the reader's messages among them, and the payloads cut; and
/// `gentleTodo`, the latest plan left out (within [`PLAN_CAP`]) when none
/// kept is newer. One taken while the agent starts keeps its `starting` mark.
fn first_snapshot(snapshot: &Value, full: bool) -> Value {
    let mut first = json!({"messages": snapshot["messages"], "state": snapshot["state"],
        "questions": snapshot["questions"]});
    if snapshot["starting"] == true {
        first["starting"] = Value::Bool(true);
    }
    if full {
        return first;
    }
    let messages = snapshot["messages"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let mut kept = Vec::new();
    let (mut start, mut size, mut cut) = (messages.len(), 0, 0);
    let mut turn = Vec::new();
    let (mut turn_size, mut turn_cut) = (0, 0);
    for (i, message) in messages.iter().enumerate().rev() {
        let (light, cuts) = lighter(message);
        turn_size += light.to_string().len() + 1;
        turn_cut += cuts;
        turn.push(light);
        if message["role"] != "user" && i > 0 {
            continue;
        }
        if !kept.is_empty() && size + turn_size > SNAPSHOT_BUDGET {
            break;
        }
        kept.append(&mut turn);
        (start, size, cut) = (i, size + turn_size, cut + turn_cut);
        (turn_size, turn_cut) = (0, 0);
    }
    kept.reverse();
    let users = messages[..start]
        .iter()
        .filter(|m| m["role"] == "user" && !first_text(m).starts_with(AGENT_WAKE))
        .count();
    first["messages"] = Value::from(kept);
    first["earlier"] = json!({"messages": start, "users": users, "cut": cut});
    if latest_plan(&messages[start..]).is_none()
        && let Some(plan) =
            latest_plan(&messages[..start]).filter(|p| p.to_string().len() <= PLAN_CAP)
    {
        first["gentleTodo"] = plan.clone();
    }
    first
}

/// The plan of the latest `todo` result among `messages`: its
/// `details.gentleTodo`, as the phone reads it (`todoTasks` in `web/app.js`).
fn latest_plan(messages: &[Value]) -> Option<&Value> {
    messages.iter().rev().find_map(|m| {
        let plan = &m["details"]["gentleTodo"];
        (m["role"] == "toolResult" && m["toolName"] == "todo" && plan["tasks"].is_array())
            .then_some(plan)
    })
}

/// A message's first text, as the phone reads a user message's.
fn first_text(message: &Value) -> &str {
    match &message["content"] {
        Value::String(text) => text,
        Value::Array(blocks) => blocks
            .iter()
            .find(|b| b["type"] == "text")
            .and_then(|b| b["text"].as_str())
            .unwrap_or_default(),
        _ => "",
    }
}

/// `message` with no image data (an image keeps its `mimeType`) and its
/// outputs and thoughts cut to [`OUTPUT_CAP`], marked `cut` (a thought on
/// its block too); and how many were.
fn lighter(message: &Value) -> (Value, usize) {
    fn cap(text: &mut Value) -> usize {
        let Some(s) = text.as_str().filter(|s| s.len() > OUTPUT_CAP) else {
            return 0;
        };
        let mut end = OUTPUT_CAP;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        *text = Value::from(&s[..end]);
        1
    }
    let mut light = message.clone();
    let mut cuts = 0;
    match message["role"].as_str() {
        Some("bashExecution") => cuts += light.get_mut("output").map_or(0, cap),
        Some(role @ ("user" | "toolResult")) => {
            let blocks = light.get_mut("content").and_then(Value::as_array_mut);
            for block in blocks.into_iter().flatten() {
                if block["type"] == "image" {
                    if let Some(block) = block.as_object_mut() {
                        cuts += usize::from(block.remove("data").is_some());
                    }
                } else if role == "toolResult" && block["type"] == "text" {
                    cuts += block.get_mut("text").map_or(0, cap);
                }
            }
        }
        Some("assistant") => {
            let blocks = light.get_mut("content").and_then(Value::as_array_mut);
            for block in blocks.into_iter().flatten() {
                if block["type"] == "thinking" && block.get_mut("thinking").map_or(0, cap) > 0 {
                    block["cut"] = Value::Bool(true);
                    cuts += 1;
                }
            }
        }
        _ => {}
    }
    if cuts > 0 {
        light["cut"] = Value::Bool(true);
    }
    (light, cuts)
}

fn open_stream(stream: &mut TcpStream) -> std::io::Result<()> {
    stream.write_all(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n\
          Connection: close\r\n\r\n",
    )?;
    stream.flush()
}

/// One Server-Sent Event: `name` with `data` as one line of JSON. Its
/// length in bytes.
fn event(stream: &mut TcpStream, name: &str, data: &Value) -> std::io::Result<usize> {
    let text = format!("event: {name}\ndata: {data}\n\n");
    stream.write_all(text.as_bytes())?;
    stream.flush()?;
    Ok(text.len())
}

fn keep_alive(stream: &mut TcpStream) -> std::io::Result<()> {
    stream.write_all(b": keep-alive\n\n")?;
    stream.flush()
}

/// Answer with `body` as JSON, never cached.
fn reply(stream: &mut TcpStream, status: u16, body: &Value) -> std::io::Result<()> {
    send(
        stream,
        status,
        "application/json",
        body.to_string().as_bytes(),
        true,
    )
}

fn send(
    stream: &mut TcpStream,
    status: u16,
    kind: &str,
    body: &[u8],
    no_store: bool,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        _ => "Bad Gateway",
    };
    let cache = if no_store {
        "Cache-Control: no-store\r\n"
    } else {
        ""
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\n{cache}\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use pi_rpc::desktop_rpc::{DesktopMethod, SessionSection};

    use super::*;

    fn machine(owner: &str) -> Result<Machine, String> {
        Ok(Machine {
            owner: owner.into(),
            name: Some("box.tail1.ts.net".into()),
        })
    }

    #[test]
    fn only_this_machine_named_as_itself_or_its_own_tailnet_name_gets_in() {
        let loopback: IpAddr = "127.0.0.1".parse().unwrap();
        let owner = || machine("me@example.com");
        let local = Some("127.0.0.1:47472");
        // The owner through tailscale serve.
        assert!(
            admit(
                loopback,
                Some("Box.Tail1.ts.net"),
                Some("me@example.com"),
                false,
                owner
            )
            .is_ok()
        );
        assert!(
            admit(
                "::1".parse().unwrap(),
                Some("[::1]:47472"),
                Some("me@example.com"),
                false,
                owner
            )
            .is_ok()
        );
        // Another machine of the tailnet is not this one.
        assert_eq!(
            admit(
                loopback,
                Some("other.tail1.ts.net"),
                Some("me@example.com"),
                false,
                owner
            ),
            Err("phone access answers only as this machine or its own tailnet name".into())
        );
        // Someone else, or nobody without --web-local.
        assert_eq!(
            admit(loopback, local, Some("you@example.com"), true, owner),
            Err("you@example.com is not this machine's owner in Tailscale".into())
        );
        assert!(admit(loopback, local, None, false, owner).is_err());
        assert!(admit(loopback, Some("localhost:47472"), None, true, owner).is_ok());
        // Not from this machine, or a page renamed to loopback.
        assert!(admit("100.64.0.2".parse().unwrap(), local, None, true, owner).is_err());
        assert!(admit(loopback, Some("evil.example:47472"), None, true, owner).is_err());
        assert!(admit(loopback, None, None, true, owner).is_err());
        // Tailscale can't say who owns the machine, or it is tagged: nobody.
        let unknown = || Err("tailscale is not running".to_string());
        assert!(admit(loopback, local, Some("me@example.com"), false, unknown).is_err());
        assert!(admit(loopback, Some("box.tail1.ts.net"), None, true, unknown).is_err());
        let tagged = || machine("");
        assert!(admit(loopback, local, Some(""), false, tagged).is_err());
    }

    #[test]
    fn what_tailscale_says_of_this_machine_is_read_again_after_five_minutes() {
        let auth = Auth {
            local: false,
            prefix: String::new(),
            machine: Mutex::default(),
            push: None,
            workspaces: None,
            favourites: None,
            theme: Default::default(),
        };
        let start = Instant::now();
        let reads = std::cell::Cell::new(0);
        let read = |owner: &'static str| {
            let reads = &reads;
            move || {
                reads.set(reads.get() + 1);
                machine(owner)
            }
        };
        assert_eq!(auth.machine_at(start, read("a@x")).unwrap().owner, "a@x");
        let later = start + MACHINE_FOR - Duration::from_secs(1);
        assert_eq!(auth.machine_at(later, read("b@x")).unwrap().owner, "a@x");
        assert_eq!(reads.get(), 1);
        let stale = start + MACHINE_FOR;
        assert_eq!(auth.machine_at(stale, read("b@x")).unwrap().owner, "b@x");
        assert_eq!(reads.get(), 2);
        // A failed read keeps nothing.
        let failed = stale + MACHINE_FOR;
        assert!(auth.machine_at(failed, || Err("down".to_string())).is_err());
        assert_eq!(auth.machine_at(failed, read("c@x")).unwrap().owner, "c@x");
    }

    fn request(headers: &[(&str, &str)]) -> Request {
        Request {
            method: "POST".into(),
            path: "/api/open".into(),
            query: HashMap::new(),
            headers: headers
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
            body: Vec::new(),
        }
    }

    #[test]
    fn a_request_a_page_of_another_site_sends_is_refused() {
        let host = ("Host", "box.tail1.ts.net");
        assert!(same_site(&request(&[host])).is_ok());
        assert!(same_site(&request(&[host, ("Origin", "https://box.tail1.ts.net")])).is_ok());
        assert!(same_site(&request(&[host, ("Sec-Fetch-Site", "same-origin")])).is_ok());
        let local = [
            ("Host", "127.0.0.1:47472"),
            ("Origin", "http://127.0.0.1:47472"),
        ];
        assert!(same_site(&request(&local)).is_ok());
        for refused in [
            [host, ("Origin", "https://evil.example")],
            [host, ("Origin", "null")],
            [host, ("Origin", "https://box.tail1.ts.net:8443")],
            [host, ("Sec-Fetch-Site", "cross-site")],
        ] {
            assert_eq!(
                same_site(&request(&refused)),
                Err("phone access answers only its own pages".into()),
                "{refused:?}"
            );
        }
        assert!(is_json(&request(&[(
            "Content-Type",
            "application/json; charset=utf-8"
        )])));
        assert!(!is_json(&request(&[("Content-Type", "text/plain")])));
        assert!(!is_json(&request(&[])));
    }

    #[test]
    fn a_request_head_has_at_most_its_headers() {
        let head = |count: usize| {
            let mut head = "GET /x HTTP/1.1\r\n".to_string();
            for n in 0..count {
                head.push_str(&format!("X-{n}: y\r\n"));
            }
            head + "\r\n"
        };
        let (length, parsed) = parse_head(head(HEADERS).as_bytes()).unwrap().unwrap();
        assert_eq!(
            (length, parsed.headers.len()),
            (head(HEADERS).len(), HEADERS)
        );
        assert_eq!(
            parse_head(head(HEADERS + 1).as_bytes()).err().map(|e| e.0),
            Some(431)
        );
        assert!(parse_head(b"GET /x HTTP/1.1\r\n").unwrap().is_none());
    }

    #[test]
    fn a_request_target_is_decoded_into_its_path_and_fields() {
        let (path, query) =
            split_target("/api/session?machine=ssh%3A%2F%2Fme%40box&session=a1+b").unwrap();
        assert_eq!(path, "/api/session");
        assert_eq!(query["machine"], "ssh://me@box");
        assert_eq!(query["session"], "a1 b");
        assert_eq!(split_target("/").unwrap().1.len(), 0);
        assert!(split_target("/api/browse?path=%E2%28").is_none());
        assert!(split_target("/api/browse?path=%4").is_none());
    }

    #[test]
    fn the_client_is_built_in_and_asks_for_its_files_under_the_prefix() {
        for (path, _, bytes) in FILES {
            assert!(!bytes.is_empty(), "{path} is empty");
        }
        let index = String::from_utf8(FILES[0].2.to_vec()).unwrap();
        assert!(index.contains("src=\"app.js\""), "{index}");
        assert!(index.contains("href=\"app.css\""), "{index}");
        // The modules app.js imports are served too.
        let app = String::from_utf8(FILES[1].2.to_vec()).unwrap();
        for module in ["dom.js", "rich.js", "surfaces.js", "i18n.js"] {
            assert!(app.contains(&format!("'./{module}'")), "{module}");
            assert!(
                FILES
                    .iter()
                    .any(|(path, _, _)| *path == format!("/{module}")),
                "{module}"
            );
        }
    }

    /// `request` as phone access serves it: the answer's status and JSON
    /// body.
    fn served(hub: &Hub, auth: &Auth, request: &str) -> (u16, Value) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut phone = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        phone.write_all(request.as_bytes()).unwrap();
        let (socket, peer) = listener.accept().unwrap();
        serve(socket, peer, hub, auth, &AtomicBool::new(false));
        let mut answer = String::new();
        phone.read_to_string(&mut answer).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        assert!(head.contains("Cache-Control: no-store"), "{head}");
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        (status, serde_json::from_str(body).unwrap())
    }

    #[test]
    fn the_desktop_workspaces_answer_this_machines_owner_only() {
        let dir = std::env::temp_dir().join(format!("gss-web-workspaces-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("workspaces.json");
        let saved = json!({"workspaces": [
            {"name": "gentle-shell-gpui", "root": "/dev/gs", "badge": {"icon": "rocket"}},
            {"name": "web", "root": "/dev/web", "badge": {"color": "purple"}, "tabs": []},
        ], "recent_folders": ["/private"]});
        std::fs::write(&file, saved.to_string()).unwrap();
        let hub = Hub::start(
            crate::paths::Paths::in_dir(&dir.join("state")),
            "test".into(),
            &[],
        );
        let auth = Auth {
            local: false,
            prefix: "secret".into(),
            machine: Mutex::new(Some((Instant::now(), machine("me@example.com").unwrap()))),
            push: None,
            workspaces: Some(file.clone()),
            favourites: None,
            theme: Default::default(),
        };
        let get = |target: &str, login: Option<&str>| {
            let login = login
                .map(|login| format!("Tailscale-User-Login: {login}\r\n"))
                .unwrap_or_default();
            served(
                &hub,
                &auth,
                &format!("GET /secret{target} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{login}\r\n"),
            )
        };

        // Refused as every other route refuses it: without tailscale serve's
        // owner, or as someone else.
        for login in [None, Some("you@example.com")] {
            let refused = get("/api/workspaces", login);
            assert_eq!(refused.0, 403, "{login:?}");
            assert_eq!(refused, get("/api/browse?machine=this", login), "{login:?}");
        }
        // The owner: this machine's workspaces, for the sessions of the
        // machine the phone knows as `this`.
        let owner = Some("me@example.com");
        assert_eq!(
            get("/api/workspaces", owner),
            (
                200,
                json!({"machine": "this", "workspaces": [
                    {"name": "gentle-shell-gpui", "root": "/dev/gs", "icon": "rocket", "color": "info"},
                    {"name": "web", "root": "/dev/web", "color": "purple"},
                ]})
            )
        );
        // Read again on each request: a change on the desktop shows next time.
        std::fs::write(&file, r#"{"workspaces": []}"#).unwrap();
        assert_eq!(
            get("/api/workspaces", owner),
            (200, json!({"machine": "this", "workspaces": []}))
        );
        // Only read: any other method is not served there.
        let posted = served(
            &hub,
            &auth,
            "POST /secret/api/workspaces HTTP/1.1\r\nHost: box.tail1.ts.net\r\n\
             Tailscale-User-Login: me@example.com\r\nContent-Type: application/json\r\n\
             Content-Length: 0\r\n\r\n",
        );
        assert_eq!(posted.0, 405);
        hub.stop();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A scratch app folder and Pi agent folder for the desktop theme,
    /// served to the owner `me@example.com`; removed when dropped.
    struct Themed {
        dir: std::path::PathBuf,
        hub: Arc<Hub>,
        auth: Arc<Auth>,
    }

    impl Themed {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("gss-web-theme-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("app")).unwrap();
            std::fs::create_dir_all(dir.join("agent")).unwrap();
            let hub = Hub::start(
                crate::paths::Paths::in_dir(&dir.join("state")),
                "test".into(),
                &[],
            );
            let auth = Arc::new(Auth {
                local: false,
                prefix: "secret".into(),
                machine: Mutex::new(Some((Instant::now(), machine("me@example.com").unwrap()))),
                push: None,
                workspaces: None,
                favourites: None,
                theme: crate::theme::Places {
                    settings: Some(dir.join("app").join("settings.json")),
                    app_themes: Some(dir.join("app").join("themes")),
                    agent: Some(dir.join("agent")),
                },
            });
            Self { dir, hub, auth }
        }

        /// The desktop app chooses `theme` (its settings file, as it writes it).
        fn choose(&self, theme: &str) {
            let settings = json!({"theme": theme, "interfaceScale": 1.0});
            std::fs::write(
                self.dir.join("app").join("settings.json"),
                settings.to_string(),
            )
            .unwrap();
        }

        fn get(&self, target: &str, login: Option<&str>) -> (u16, Value) {
            get_as(&self.hub, &self.auth, target, login)
        }
    }

    impl Drop for Themed {
        fn drop(&mut self) {
            self.hub.stop();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// S16: the phone takes the colours of the theme chosen in the desktop
    /// app on this computer, light ones too; read by the owner alone.
    #[test]
    fn the_desktop_theme_answers_this_machines_owner_only() {
        let pc = Themed::new("get");
        for login in [None, Some("you@example.com")] {
            let refused = pc.get("/api/theme", login);
            assert_eq!(refused.0, 403, "{login:?}");
            assert_eq!(
                refused,
                pc.get("/api/browse?machine=this", login),
                "{login:?}"
            );
        }
        let owner = Some("me@example.com");
        // Nothing chosen: Gentleman-Cute, as in the app.
        let (status, answer) = pc.get("/api/theme", owner);
        assert_eq!(status, 200);
        assert_eq!(answer["name"], "Gentleman-Cute");
        assert_eq!(answer["light"], false);
        assert_eq!(answer["vars"]["--fg"], "#f6eff3");
        assert!(answer.get("note").is_none(), "{answer}");
        // Read again on each request: a light theme chosen on the desktop.
        pc.choose("Clay Light");
        let (_, answer) = pc.get("/api/theme", owner);
        assert_eq!(
            (answer["name"].as_str(), answer["light"].as_bool()),
            (Some("Clay Light"), Some(true))
        );
        // One the phone can't show: the default, and why.
        pc.choose("Nord");
        let (status, answer) = pc.get("/api/theme", owner);
        assert_eq!(status, 200);
        assert_eq!(answer["name"], "Gentleman-Cute");
        assert!(
            answer["note"].as_str().unwrap().contains("\"Nord\""),
            "{answer}"
        );
        // Only read.
        let posted = served(
            &pc.hub,
            &pc.auth,
            "POST /secret/api/theme HTTP/1.1\r\nHost: box.tail1.ts.net\r\n\
             Tailscale-User-Login: me@example.com\r\nContent-Type: application/json\r\n\
             Content-Length: 0\r\n\r\n",
        );
        assert_eq!(posted.0, 405);
    }

    /// S16: a theme changed on the computer reaches a phone that is
    /// connected within seconds, on the stream it already holds.
    #[test]
    fn a_theme_changed_on_the_desktop_is_sent_on_the_events_stream() {
        use std::io::{BufRead as _, BufReader};

        let pc = Themed::new("events");
        pc.choose("Gentleman-Cute");
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut phone = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        phone
            .write_all(
                b"GET /secret/api/events HTTP/1.1\r\nHost: box.tail1.ts.net\r\n\
                  Tailscale-User-Login: me@example.com\r\n\r\n",
            )
            .unwrap();
        let (socket, peer) = listener.accept().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let serving = {
            let (hub, auth, stop) = (pc.hub.clone(), pc.auth.clone(), stop.clone());
            std::thread::spawn(move || serve(socket, peer, &hub, &auth, &stop))
        };
        phone
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut lines = BufReader::new(phone.try_clone().unwrap()).lines();
        // The events up to `wanted`, each as its name and data.
        let mut until = |wanted: &str| {
            let mut seen = Vec::new();
            loop {
                let line = lines
                    .next()
                    .expect("the stream ended")
                    .expect("no event in time");
                if let Some(name) = line.strip_prefix("event: ") {
                    let data = lines.next().unwrap().unwrap();
                    let data: Value =
                        serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap();
                    seen.push(name.to_string());
                    if name == wanted {
                        return (seen, data);
                    }
                }
            }
        };
        // The machines first; the theme as it was is the phone's to read
        // (`GET /api/theme`), so nothing is sent for it.
        let (seen, _) = until("machines");
        assert_eq!(seen, ["machines"]);
        let started = Instant::now();
        pc.choose("Studio Light");
        let (seen, theme) = until("theme");
        assert_eq!(seen, ["theme"], "only the theme changed");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(
            theme,
            get_as(&pc.hub, &pc.auth, "/api/theme", Some("me@example.com")).1
        );
        assert_eq!(
            (theme["name"].as_str(), theme["light"].as_bool()),
            (Some("Studio Light"), Some(true))
        );
        // Settings saved with the same theme send nothing new: the next
        // theme event is the next theme.
        std::fs::write(
            pc.dir.join("app").join("settings.json"),
            json!({"theme": "Studio Light", "transparency": 0.2}).to_string(),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(2500));
        pc.choose("EGDEV Pulso");
        let (seen, theme) = until("theme");
        assert_eq!(seen, ["theme"]);
        assert_eq!(theme["name"], "EGDEV Pulso");
        stop.store(true, Ordering::SeqCst);
        serving.join().unwrap();
    }

    /// A scratch app folder with this computer's `favourite-folders.json`
    /// (not made yet) and the folders `a` and `b` to star, served to the
    /// owner `me@example.com`; removed when dropped.
    struct Starring {
        dir: std::path::PathBuf,
        hub: Arc<Hub>,
        auth: Auth,
    }

    impl Starring {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("gss-web-favourites-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            for folder in ["app", "a", "b"] {
                std::fs::create_dir_all(dir.join(folder)).unwrap();
            }
            let hub = Hub::start(
                crate::paths::Paths::in_dir(&dir.join("state")),
                "test".into(),
                &[],
            );
            let auth = Auth {
                local: false,
                prefix: "secret".into(),
                machine: Mutex::new(Some((Instant::now(), machine("me@example.com").unwrap()))),
                push: None,
                workspaces: None,
                favourites: Some(dir.join("app").join("favourite-folders.json")),
                theme: Default::default(),
            };
            Self { dir, hub, auth }
        }

        fn file(&self) -> std::path::PathBuf {
            self.dir.join("app").join("favourite-folders.json")
        }

        /// A folder of the scratch, as the phone names it.
        fn folder(&self, name: &str) -> String {
            self.dir.join(name).to_string_lossy().into_owned()
        }

        /// What the file holds now; none when it is missing.
        fn saved(&self) -> Option<Vec<u8>> {
            std::fs::read(self.file()).ok()
        }

        /// The names in the app folder: nothing left beside the file.
        fn beside(&self) -> Vec<String> {
            std::fs::read_dir(self.dir.join("app"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect()
        }

        fn get(&self, login: Option<&str>) -> (u16, Value) {
            let login = login
                .map(|login| format!("Tailscale-User-Login: {login}\r\n"))
                .unwrap_or_default();
            served(
                &self.hub,
                &self.auth,
                &format!(
                    "GET /secret/api/favourites HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{login}\r\n"
                ),
            )
        }

        /// `POST /api/favourites` with `body`, its headers past `Host` as
        /// `head` says.
        fn post_as(&self, head: &str, body: &str) -> (u16, Value) {
            served(
                &self.hub,
                &self.auth,
                &format!(
                    "POST /secret/api/favourites HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{head}\
                     Content-Length: {}\r\n\r\n{body}",
                    body.len()
                ),
            )
        }

        /// The owner's star on `folder` (`starred`: on or off).
        fn star(&self, folder: &str, starred: bool) -> (u16, Value) {
            self.post(&json!({"machine": "this", "folder": folder, "starred": starred}))
        }

        fn post(&self, body: &Value) -> (u16, Value) {
            self.post_as(
                "Tailscale-User-Login: me@example.com\r\nContent-Type: application/json\r\n",
                &body.to_string(),
            )
        }
    }

    impl Drop for Starring {
        fn drop(&mut self) {
            self.hub.stop();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// S15: one Favourites list for the computer and the phone, kept in the
    /// desktop's own file, read and changed by this machine's owner alone.
    #[test]
    fn favourites_are_read_and_starred_by_this_machines_owner_only() {
        let s = Starring::new("owner");
        let (a, b) = (s.folder("a"), s.folder("b"));
        let star = json!({"machine": "this", "folder": a, "starred": true}).to_string();

        // Refused as every other route refuses it, reading or writing.
        for login in [None, Some("you@example.com")] {
            let refused = s.get(login);
            assert_eq!(refused.0, 403, "{login:?}");
            assert_eq!(
                refused,
                get_as(&s.hub, &s.auth, "/api/browse?machine=this", login),
                "{login:?}"
            );
            let head = login
                .map(|login| format!("Tailscale-User-Login: {login}\r\n"))
                .unwrap_or_default();
            let posted = s.post_as(&format!("{head}Content-Type: application/json\r\n"), &star);
            assert_eq!(posted, refused, "{login:?}");
        }
        // A page of another site, or a body that isn't JSON: refused too.
        let owner = "Tailscale-User-Login: me@example.com\r\n";
        let json = "Content-Type: application/json\r\n";
        assert_eq!(
            s.post_as(
                &format!("{owner}{json}Sec-Fetch-Site: cross-site\r\n"),
                &star
            )
            .0,
            403
        );
        assert_eq!(
            s.post_as(
                &format!("{owner}{json}Origin: https://evil.example\r\n"),
                &star
            )
            .0,
            403
        );
        assert_eq!(
            s.post_as(&format!("{owner}Content-Type: text/plain\r\n"), &star)
                .0,
            415
        );
        assert_eq!(s.saved(), None, "nothing was written");

        // The owner: none yet, then each star changes one folder.
        let owner = Some("me@example.com");
        assert_eq!(
            s.get(owner),
            (200, json!({"machine": "this", "folders": []}))
        );
        let listed = |folders: &[&str]| (200, json!({"machine": "this", "folders": folders}));
        assert_eq!(s.star(&a, true), listed(&[&a]));
        assert_eq!(s.star(&b, true), listed(&[&a, &b]));
        assert_eq!(s.get(owner), listed(&[&a, &b]));
        // The desktop's own file, as the app writes and reads it.
        let text = String::from_utf8(s.saved().unwrap()).unwrap();
        assert_eq!(
            text,
            gentle_core::favourite_folders::serialize(&[a.clone(), b.clone()])
        );
        // Starring a starred folder changes nothing; unstarring it however
        // it is spelled removes it.
        assert_eq!(s.star(&a, true), listed(&[&a, &b]));
        let spelled = format!("{a}{}", std::path::MAIN_SEPARATOR);
        assert_eq!(s.star(&spelled, false), listed(&[&b]));
        assert_eq!(s.star(&a, false), listed(&[&b]));
        // A starred folder that is gone since can still be unstarred.
        std::fs::remove_dir(&b).unwrap();
        assert_eq!(s.star(&b, false), listed(&[]));
        assert_eq!(s.get(owner), listed(&[]));
        // Read again on each request: a star on the desktop shows next time.
        std::fs::write(
            s.file(),
            gentle_core::favourite_folders::serialize(std::slice::from_ref(&a)),
        )
        .unwrap();
        assert_eq!(s.get(owner), listed(&[&a]));
        assert_eq!(s.beside(), ["favourite-folders.json"]);

        // Only GET and POST are served there.
        let put = served(
            &s.hub,
            &s.auth,
            "PUT /secret/api/favourites HTTP/1.1\r\nHost: box.tail1.ts.net\r\n\
             Tailscale-User-Login: me@example.com\r\nContent-Type: application/json\r\n\
             Content-Length: 0\r\n\r\n",
        );
        assert_eq!(put.0, 405);
    }

    /// Every change that isn't one folder of this machine, by its absolute
    /// path, is refused before the file is touched.
    #[test]
    fn a_star_that_is_not_one_folder_of_this_machine_leaves_the_file_as_it_was() {
        let s = Starring::new("invalid");
        let a = s.folder("a");
        std::fs::write(
            s.file(),
            gentle_core::favourite_folders::serialize(std::slice::from_ref(&a)),
        )
        .unwrap();
        let before = s.saved();
        let a_file = s.dir.join("app").join("favourite-folders.json");
        let long = format!("{a}{}", "x".repeat(4097 - a.len()));
        // Each refusal says why in words and, for the phone, whether it is
        // for good (`invalid`, `network`) or may pass later (`missing`).
        let cases = [
            (json!({"folder": a, "starred": false}), "invalid"),
            (
                json!({"machine": "ssh://me@box", "folder": a, "starred": false}),
                "invalid",
            ),
            (
                json!({"machine": 7, "folder": a, "starred": false}),
                "invalid",
            ),
            (json!({"machine": "this", "starred": false}), "invalid"),
            (
                json!({"machine": "this", "folder": 7, "starred": false}),
                "invalid",
            ),
            (json!({"machine": "this", "folder": a}), "invalid"),
            (
                json!({"machine": "this", "folder": a, "starred": "no"}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": "", "starred": true}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": "relative/a", "starred": true}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": format!("{a}\n"), "starred": false}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": format!("{a}\u{0}"), "starred": false}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": long, "starred": false}),
                "invalid",
            ),
            // Starring needs a folder that is there on this machine now, and
            // never a network or device path, which isn't looked at.
            // Gone from a drive that is there: for good.
            (
                json!({"machine": "this", "folder": s.folder("gone"), "starred": true}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": a_file, "starred": true}),
                "invalid",
            ),
            (
                json!({"machine": "this", "folder": r"\\server\share", "starred": true}),
                // Elsewhere not even an absolute path.
                if cfg!(windows) { "network" } else { "invalid" },
            ),
            (
                json!({"machine": "this", "folder": "//server/share", "starred": true}),
                "network",
            ),
        ];
        // On a drive that isn't there now (unplugged): may pass later.
        #[cfg(windows)]
        let cases = {
            let mut cases = cases.to_vec();
            if let Some(drive) = ('D'..='Z')
                .rev()
                .map(|letter| format!("{letter}:\\"))
                .find(|root| !std::path::Path::new(root).exists())
            {
                cases.push((
                    json!({"machine": "this", "folder": format!("{drive}Work"), "starred": true}),
                    "missing",
                ));
            }
            cases
        };
        for (body, reason) in cases {
            let (status, answer) = s.post(&body);
            assert_eq!(status, 400, "{body}: {answer}");
            assert!(answer["error"].is_string(), "{body}: {answer}");
            assert_eq!(answer["reason"], reason, "{body}: {answer}");
            assert_eq!(s.saved(), before, "{body}");
        }
        for body in ["[]", "not json", "\"x\""] {
            assert_eq!(
                s.post_as(
                    "Tailscale-User-Login: me@example.com\r\nContent-Type: application/json\r\n",
                    body
                )
                .0,
                400,
                "{body}"
            );
        }
        assert_eq!(s.saved(), before);

        // A full list takes no more, and says so; one can still go.
        let full: Vec<String> = (0..gentle_core::favourite_folders::MAX)
            .map(|n| format!("{a}{n}"))
            .collect();
        std::fs::write(s.file(), gentle_core::favourite_folders::serialize(&full)).unwrap();
        let before = s.saved();
        let (status, answer) = s.star(&s.folder("b"), true);
        assert_eq!(status, 409, "{answer}");
        assert_eq!(
            answer,
            json!({"error": "Favourites already holds 50 folders", "reason": "full"})
        );
        assert_eq!(s.saved(), before);
        assert_eq!(
            s.star(&full[0], false).1["folders"]
                .as_array()
                .unwrap()
                .len(),
            49
        );
        assert_eq!(s.beside(), ["favourite-folders.json"]);
    }

    /// B1: a network or device path is refused whatever its separators,
    /// before anything is looked at (no SMB contact, no device opened), and
    /// the file stays as it was.
    #[cfg(windows)]
    #[test]
    fn a_network_or_device_path_in_any_separators_is_never_starred() {
        let s = Starring::new("device");
        let a = s.folder("a");
        std::fs::write(
            s.file(),
            gentle_core::favourite_folders::serialize(std::slice::from_ref(&a)),
        )
        .unwrap();
        let before = s.saved();
        for folder in [
            r"\/?/C:/Windows",
            r"/\?\C:\Windows",
            r"\/./C:/Windows",
            r"/\.\C:\Windows",
            r"\/?/GLOBALROOT/SystemRoot",
            r"/\nohost\share",
            r"\/nohost/share",
        ] {
            let (status, answer) = s.star(folder, true);
            assert_eq!(status, 400, "{folder}: {answer}");
            assert_eq!(
                answer,
                json!({"error": "a network or device path can't be starred", "reason": "network"}),
                "{folder}"
            );
            assert_eq!(s.saved(), before, "{folder}");
        }
        // A drive's folder, either separator, still stars.
        let spelled = s.folder("b").replace('\\', "/");
        assert_eq!(s.star(&spelled, true).0, 200);
    }

    /// R3-003: a folder already starred answers the list as it is without
    /// being looked at, even one gone from the disk since.
    #[test]
    fn re_starring_a_starred_folder_answers_the_list_unchanged() {
        let s = Starring::new("restar");
        let a = s.folder("a");
        assert_eq!(s.star(&a, true).0, 200);
        let before = s.saved();
        std::fs::remove_dir(&a).unwrap();
        assert_eq!(
            s.star(&a, true),
            (200, json!({"machine": "this", "folders": [a]}))
        );
        assert_eq!(s.saved(), before);
    }

    /// A file the desktop wrote that this server can't read is never
    /// replaced: reading and starring say why and leave it as it is.
    #[test]
    fn a_favourites_file_that_does_not_read_is_kept_and_says_why() {
        let s = Starring::new("unreadable");
        let a = s.folder("a");
        let huge = format!(
            "{{\"v\":1,\"folders\":[],\"pad\":\"{}\"}}",
            "x".repeat(1024 * 1024)
        );
        for text in ["{ not json", r#"{"v":2,"folders":["/a"]}"#, huge.as_str()] {
            std::fs::write(s.file(), text).unwrap();
            let (status, answer) = s.get(Some("me@example.com"));
            assert_eq!(status, 409, "{answer}");
            let why = answer["error"].as_str().unwrap();
            assert!(
                why.starts_with("this computer's favourites do not read"),
                "{why}"
            );
            let (status, answer) = s.star(&a, true);
            assert_eq!(status, 409, "{answer}");
            assert_eq!(answer["error"].as_str(), Some(why));
            assert_eq!(answer["reason"], "unreadable", "{answer}");
            assert_eq!(s.saved().unwrap(), text.as_bytes());
            assert_eq!(s.beside(), ["favourite-folders.json"]);
        }
        // A folder where the file should be: the same.
        std::fs::remove_file(s.file()).unwrap();
        std::fs::create_dir(s.file()).unwrap();
        assert_eq!(s.get(Some("me@example.com")).0, 409);
        assert_eq!(s.star(&a, true).0, 409);
        assert!(s.file().is_dir());
    }

    /// `GET target` as phone access serves it, from `login`.
    fn get_as(hub: &Hub, auth: &Auth, target: &str, login: Option<&str>) -> (u16, Value) {
        let login = login
            .map(|login| format!("Tailscale-User-Login: {login}\r\n"))
            .unwrap_or_default();
        served(
            hub,
            auth,
            &format!("GET /secret{target} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{login}\r\n"),
        )
    }

    #[test]
    fn a_file_is_read_behind_the_same_guard_as_browsing() {
        let dir = std::env::temp_dir().join(format!("gss-web-file-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // No server answers for this machine here: the hub can't reach it.
        let hub = Hub::start(
            crate::paths::Paths::in_dir(&dir.join("state")),
            "test".into(),
            &[],
        );
        let auth = Auth {
            local: false,
            prefix: "secret".into(),
            machine: Mutex::new(Some((Instant::now(), machine("me@example.com").unwrap()))),
            push: None,
            workspaces: None,
            favourites: None,
            theme: Default::default(),
        };
        let get = |target: &str, login: Option<&str>| {
            let login = login
                .map(|login| format!("Tailscale-User-Login: {login}\r\n"))
                .unwrap_or_default();
            served(
                &hub,
                &auth,
                &format!("GET /secret{target} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{login}\r\n"),
            )
        };
        let file = "/api/file?machine=this&session=s1&path=notes%2Fa.md";

        // Refused exactly as browsing is: without tailscale serve's owner,
        // or as someone else.
        for login in [None, Some("you@example.com")] {
            let refused = get(file, login);
            assert_eq!(refused.0, 403, "{login:?}");
            assert_eq!(refused, get("/api/browse?machine=this", login), "{login:?}");
        }
        // The owner: the machine's answer, or why there is none.
        let owner = Some("me@example.com");
        assert_eq!(
            get("/api/file?machine=nope&session=s1&path=a.md", owner),
            (404, json!({"error": "there is no machine \"nope\""}))
        );
        let (status, unreachable) = get(file, owner);
        assert_eq!(status, 502);
        assert!(unreachable["error"].is_string(), "{unreachable}");
        for (target, missing) in [
            ("/api/file?session=s1&path=a.md", "machine"),
            ("/api/file?machine=this&path=a.md", "session"),
            ("/api/file?machine=this&session=s1", "path"),
        ] {
            assert_eq!(
                get(target, owner),
                (400, json!({"error": format!("{missing} is missing")})),
                "{target}"
            );
        }
        // Only read: any other method is not served there.
        let posted = served(
            &hub,
            &auth,
            &format!(
                "POST /secret{file} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n\
                 Tailscale-User-Login: me@example.com\r\nContent-Type: application/json\r\n\
                 Content-Length: 0\r\n\r\n"
            ),
        );
        assert_eq!(posted.0, 405);
        hub.stop();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_repository_is_read_behind_the_same_guard_as_a_file() {
        let dir = std::env::temp_dir().join(format!("gss-web-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // No server answers for this machine here: the hub can't reach it.
        let hub = Hub::start(
            crate::paths::Paths::in_dir(&dir.join("state")),
            "test".into(),
            &[],
        );
        let auth = Auth {
            local: false,
            prefix: "secret".into(),
            machine: Mutex::new(Some((Instant::now(), machine("me@example.com").unwrap()))),
            push: None,
            workspaces: None,
            favourites: None,
            theme: Default::default(),
        };
        let get = |target: &str, login: Option<&str>| {
            let login = login
                .map(|login| format!("Tailscale-User-Login: {login}\r\n"))
                .unwrap_or_default();
            served(
                &hub,
                &auth,
                &format!("GET /secret{target} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{login}\r\n"),
            )
        };

        // Refused exactly as a file is: without tailscale serve's owner, or
        // as someone else.
        for login in [None, Some("you@example.com")] {
            for view in ["branches", "log"] {
                let refused = get(
                    &format!("/api/git?machine=this&session=s1&view={view}"),
                    login,
                );
                assert_eq!(refused.0, 403, "{login:?}");
                assert_eq!(
                    refused,
                    get("/api/file?machine=this&session=s1&path=a.md", login),
                    "{login:?}"
                );
            }
        }
        // The owner: the machine's answer, or why there is none, as a file.
        let owner = Some("me@example.com");
        for view in ["branches", "log"] {
            assert_eq!(
                get(
                    &format!("/api/git?machine=nope&session=s1&view={view}"),
                    owner
                ),
                (404, json!({"error": "there is no machine \"nope\""}))
            );
            let (status, unreachable) = get(
                &format!("/api/git?machine=this&session=s1&view={view}"),
                owner,
            );
            assert_eq!(status, 502, "{view}");
            assert!(unreachable["error"].is_string(), "{unreachable}");
        }
        for (target, missing) in [
            ("/api/git?session=s1&view=log", "machine"),
            ("/api/git?machine=this&view=log", "session"),
            ("/api/git?machine=this&session=s1", "view"),
        ] {
            assert_eq!(
                get(target, owner),
                (400, json!({"error": format!("{missing} is missing")})),
                "{target}"
            );
        }
        // Any other view is refused before any machine is asked: even one
        // that isn't there.
        for target in [
            "/api/git?machine=this&session=s1&view=status",
            "/api/git?machine=nope&session=s1&view=Log",
            "/api/git?machine=this&session=s1&view=",
        ] {
            assert_eq!(
                get(target, owner),
                (
                    400,
                    json!({"error": "view must be \"branches\" or \"log\""})
                ),
                "{target}"
            );
        }
        // Only read: any other method is not served there.
        let posted = served(
            &hub,
            &auth,
            "POST /secret/api/git?machine=this&session=s1&view=log HTTP/1.1\r\n\
             Host: box.tail1.ts.net\r\nTailscale-User-Login: me@example.com\r\n\
             Content-Type: application/json\r\nContent-Length: 0\r\n\r\n",
        );
        assert_eq!(posted.0, 405);
        hub.stop();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Every private bot route, reading or changing, is behind the guard
    /// browsing is behind, and refuses what a page elsewhere sends; the
    /// shell carries the bots' texts.
    #[test]
    fn every_bot_route_sits_behind_the_same_guard_as_browsing() {
        let dir = std::env::temp_dir().join(format!("gss-web-bots-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // No server answers for this machine here: the hub can't reach it.
        let hub = Hub::start(
            crate::paths::Paths::in_dir(&dir.join("state")),
            "test".into(),
            &[],
        );
        let auth = Auth {
            local: false,
            prefix: "secret".into(),
            machine: Mutex::new(Some((Instant::now(), machine("me@example.com").unwrap()))),
            push: None,
            workspaces: None,
            favourites: None,
            theme: Default::default(),
        };
        let send = |method: &str, target: &str, head: &str, body: &str| {
            served(
                &hub,
                &auth,
                &format!(
                    "{method} /secret{target} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{head}\
                     Content-Length: {}\r\n\r\n{body}",
                    body.len()
                ),
            )
        };
        let reads = [
            ("/api/bots", vec!["machine"]),
            ("/api/bot-assignments", vec!["machine", "botId"]),
            (
                "/api/bot-assignment-replies",
                vec!["machine", "botId", "assignmentId"],
            ),
            (
                "/api/bot-assignment-run",
                vec!["machine", "botId", "assignmentId"],
            ),
            ("/api/bot-daily", vec!["machine", "botId"]),
        ];
        let query = |fields: &[&str], machine: &str| {
            fields
                .iter()
                .map(|field| match *field {
                    "machine" => format!("machine={machine}"),
                    field => format!("{field}=x"),
                })
                .collect::<Vec<_>>()
                .join("&")
        };
        let writes = [
            (
                "/api/bot-assignments",
                json!({"machine": "this", "botId": "b", "submissionId": "s", "text": "t"}),
            ),
            (
                "/api/bot-assignment-replies",
                json!({"machine": "this", "botId": "b", "assignmentId": "a", "replyId": "r",
                    "text": "t"}),
            ),
            (
                "/api/bot-assignment-run",
                json!({"machine": "this", "botId": "b", "assignmentId": "a"}),
            ),
            (
                "/api/bot-daily",
                json!({"machine": "this", "botId": "b", "daily": null}),
            ),
            ("/api/bot-delete", json!({"machine": "this", "botId": "b"})),
        ];
        let owner = "Tailscale-User-Login: me@example.com\r\n";
        let json = "Content-Type: application/json\r\n";

        // Refused exactly as browsing is: without tailscale serve's owner,
        // or as someone else.
        for login in [None, Some("you@example.com")] {
            let browse = get_as(&hub, &auth, "/api/browse?machine=this", login);
            assert_eq!(browse.0, 403, "{login:?}");
            for (path, fields) in &reads {
                let target = format!("{path}?{}", query(fields, "this"));
                assert_eq!(get_as(&hub, &auth, &target, login), browse, "{target}");
            }
            let head = login
                .map(|login| format!("Tailscale-User-Login: {login}\r\n{json}"))
                .unwrap_or_else(|| json.to_string());
            for (path, body) in &writes {
                let posted = send("POST", path, &head, &body.to_string());
                assert_eq!(posted, browse, "{path} {login:?}");
            }
        }

        // The owner: a machine not in the list is not there; this one does
        // not answer here.
        let me = Some("me@example.com");
        let nope = (404, json!({"error": "there is no machine \"nope\""}));
        for (path, fields) in &reads {
            let unknown = format!("{path}?{}", query(fields, "nope"));
            assert_eq!(get_as(&hub, &auth, &unknown, me), nope, "{unknown}");
            let target = format!("{path}?{}", query(fields, "this"));
            let (status, unreachable) = get_as(&hub, &auth, &target, me);
            assert_eq!(status, 502, "{target}");
            assert!(unreachable["error"].is_string(), "{unreachable}");
            // Each field it reads is asked for.
            for missing in fields {
                let rest: Vec<&str> = fields.iter().copied().filter(|f| f != missing).collect();
                let target = format!("{path}?{}", query(&rest, "this"));
                assert_eq!(
                    get_as(&hub, &auth, &target, me),
                    (400, json!({"error": format!("{missing} is required")})),
                    "{target}"
                );
            }
        }
        for (path, body) in &writes {
            let as_owner = |head: &str, body: &Value| send("POST", path, head, &body.to_string());
            let mut unknown = body.clone();
            unknown["machine"] = json!("nope");
            assert_eq!(
                as_owner(&format!("{owner}{json}"), &unknown),
                nope,
                "{path}"
            );
            assert_eq!(as_owner(&format!("{owner}{json}"), body).0, 502, "{path}");
            // Only its fields.
            let mut extra = body.clone();
            extra["more"] = json!(1);
            assert_eq!(as_owner(&format!("{owner}{json}"), &extra).0, 400, "{path}");
            // JSON only, from its own pages only.
            let text = "Content-Type: text/plain\r\n";
            assert_eq!(as_owner(&format!("{owner}{text}"), body).0, 415, "{path}");
            for elsewhere in [
                "Sec-Fetch-Site: cross-site\r\n",
                "Origin: https://evil.example\r\n",
            ] {
                let refused = as_owner(&format!("{owner}{json}{elsewhere}"), body);
                assert_eq!(refused.0, 403, "{path} {elsewhere}");
            }
            // A body past the limit is refused before it is read.
            let large = served(
                &hub,
                &auth,
                &format!(
                    "POST /secret{path} HTTP/1.1\r\nHost: box.tail1.ts.net\r\n{owner}{json}\
                     Content-Length: {}\r\n\r\n",
                    BODY_LIMIT + 1
                ),
            );
            assert_eq!(large.0, 413, "{path}");
        }

        // Any other method is not served, there or on the other routes.
        for path in [
            "/api/bots",
            "/api/bot-assignments",
            "/api/bot-assignment-replies",
            "/api/bot-assignment-run",
            "/api/bot-daily",
            "/api/bot-delete",
            "/api/file",
            "/api/git",
            "/api/workspaces",
            "/api/favourites",
            "/api/theme",
        ] {
            assert_eq!(send("PUT", path, owner, "").0, 405, "PUT {path}");
        }
        assert_eq!(get_as(&hub, &auth, "/api/bot-delete", me).0, 405);
        for path in ["/api/bots", "/api/file", "/api/git", "/api/theme"] {
            let posted = send("POST", path, &format!("{owner}{json}"), "{}");
            assert_eq!(posted.0, 405, "POST {path}");
        }

        // A machine whose server has no bots says so.
        assert_eq!(
            failed(Failure::Unsupported("no bots here".into())),
            Err((501, "no bots here".into()))
        );
        // The shell carries the bots' texts where its placeholder was.
        let index = std::str::from_utf8(localized_index(FILES[0].2)).unwrap();
        assert!(!index.contains("<!--BOT_TEXT-->"));
        assert!(index.contains("\"phone.bots."), "no bot texts");
        hub.stop();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_phone_makes_only_the_desktop_requests_offered_to_it() {
        for method in [
            "list_subagents",
            "list_jobs",
            "get_changes",
            "get_change_diff",
            "cancel_job",
            "get_subscription_usage",
            "get_profile_binding",
            "get_permission_mode",
            "get_review_mode",
            "list_agent_definitions",
        ] {
            assert_eq!(desktop_allowed(method, &json!({})), Ok(()), "{method}");
        }
        // A subagent's thread, by its id alone.
        assert_eq!(
            desktop_allowed("get_subagent_thread", &json!({"id": "m3a1-worker"})),
            Ok(())
        );
        assert_eq!(
            desktop_allowed("apply_profile", &json!({"profile": "x", "mode": "session"})),
            Ok(())
        );
        assert_eq!(
            desktop_allowed("get_config", &json!({"store": "profiles"})),
            Ok(())
        );
        for (method, params) in [
            ("set_config", json!({})),
            ("set_telemetry", json!({})),
            ("reload_credentials", json!({})),
            ("switch_session", json!({})),
            ("clear_profile_binding", json!({"profile": "deep"})),
            (
                "set_permission_mode",
                json!({"mode": "yolo", "persist": true}),
            ),
            (
                "set_review_mode",
                json!({"enabled": false, "scope": "global"}),
            ),
            ("get_config", json!({"store": "settings"})),
            ("get_config", json!({})),
            (
                "apply_profile",
                json!({"profile": "deep", "mode": "default"}),
            ),
            ("apply_profile", json!({"profile": "deep"})),
            // No id, an id that is not one, paging, any other key, or an id
            // shaped like a path.
            ("get_subagent_thread", json!(null)),
            ("get_subagent_thread", json!({})),
            ("get_subagent_thread", json!({"id": ""})),
            ("get_subagent_thread", json!({"id": 7})),
            ("get_subagent_thread", json!({"id": null})),
            ("get_subagent_thread", json!({"id": ["m3a1-worker"]})),
            (
                "get_subagent_thread",
                json!({"id": "m3a1-worker", "sinceVersion": 41}),
            ),
            (
                "get_subagent_thread",
                json!({"id": "m3a1-worker", "session": "another"}),
            ),
            (
                "get_subagent_thread",
                json!({"id": "m3a1-worker", "path": "/home/me/.pi/agent/sessions/s.jsonl"}),
            ),
            ("get_subagent_thread", json!({"id": "../sessions/s.jsonl"})),
            (
                "get_subagent_thread",
                json!({"id": "C:\\Users\\me\\.pi\\s.jsonl"}),
            ),
        ] {
            assert_eq!(
                desktop_allowed(method, &params).map_err(|(status, _)| status),
                Err(403),
                "{method} {params}"
            );
        }
        assert_eq!(
            desktop_allowed("list_jobs", &json!([1])).map_err(|(status, _)| status),
            Err(400)
        );
    }

    #[test]
    fn of_every_desktop_method_the_phone_may_make_only_the_offered_ones_and_any_other_gets_403() {
        let status =
            |method: &str, params: &Value| desktop_allowed(method, params).map_err(|e| e.0);
        // The params an offered method needs to pass the guard.
        let needs = |method: &str| match method {
            "get_config" => json!({"store": "profiles"}),
            "apply_profile" => json!({"profile": "x", "mode": "session"}),
            "get_subagent_thread" => json!({"id": "a1"}),
            "list_sessions" => json!({"scope": "project"}),
            "switch_session" => json!({"id": "a1"}),
            "set_permission_mode" => json!({"mode": "normal"}),
            "set_review_mode" => json!({"enabled": true, "scope": "clone"}),
            "set_background_subagents" => json!({"policy": "on"}),
            "get_snapshot" => json!({"sections": ["activity"]}),
            _ => json!({}),
        };
        let methods = DesktopMethod::ALL.map(DesktopMethod::as_str);
        let accepted: BTreeSet<&str> = methods
            .into_iter()
            .filter(|method| desktop_allowed(method, &needs(method)).is_ok())
            .collect();
        assert_eq!(accepted, BTreeSet::from(DESKTOP_METHODS));
        assert_eq!(accepted.len(), 26);
        // The machine-wide settings stay with the computer.
        for method in ["set_config", "set_telemetry", "reload_credentials"] {
            assert!(!accepted.contains(method), "{method}");
        }
        // Every other method is refused, with no params and with params that
        // would make sense for it or let an offered one through.
        for method in methods.into_iter().filter(|m| !accepted.contains(m)) {
            for params in [
                json!({}),
                json!({"mode": "yolo"}),
                json!({"enabled": true, "scope": "global"}),
                json!({"store": "profiles"}),
                json!({"profile": "x", "mode": "session"}),
                json!({"id": "a1"}),
                json!({"sections": ["activity"]}),
            ] {
                assert_eq!(status(method, &params), Err(403), "{method} {params}");
            }
        }
        // No params is the same as `{}`; params that are not an object get
        // 400 for an offered method and 403 for any other.
        for method in methods {
            assert_eq!(
                desktop_allowed(method, &Value::Null),
                desktop_allowed(method, &json!({})),
                "{method}"
            );
            let refused = if accepted.contains(method) { 400 } else { 403 };
            for params in [json!([1]), json!("a1"), json!(7), json!(true)] {
                assert_eq!(status(method, &params), Err(refused), "{method} {params}");
            }
        }
        // A thread is read with `{"id": <a non-empty string without / or \>}`
        // and nothing else.
        for (params, passes) in [
            (json!({"id": "a1"}), true),
            (json!({"id": "m3a1-worker"}), true),
            (json!({"id": ""}), false),
            (json!({"id": "a1/b"}), false),
            (json!({"id": "a1\\b"}), false),
            (json!({"id": 7}), false),
            (json!({"id": true}), false),
            (json!({"id": null}), false),
            (json!({"id": ["a1"]}), false),
            (json!({"id": {"id": "a1"}}), false),
            (json!({"ID": "a1"}), false),
            (json!({"id": "a1", "sinceVersion": 1}), false),
            (json!({}), false),
        ] {
            let expected = if passes { Ok(()) } else { Err(403) };
            assert_eq!(status("get_subagent_thread", &params), expected, "{params}");
        }
    }

    #[test]
    fn the_phone_reads_the_session_feeds_activity_section_and_nothing_else_of_the_snapshot() {
        let status = |params: &Value| desktop_allowed("get_snapshot", params).map_err(|e| e.0);
        // Exactly `{"sections": ["activity"]}`: the phase label the desktop
        // shows, no other section, and never the legacy snapshot (no params).
        assert_eq!(status(&json!({"sections": ["activity"]})), Ok(()));
        for params in [
            Value::Null,
            json!({}),
            json!({"sections": []}),
            json!({"sections": null}),
            json!({"sections": "activity"}),
            json!({"sections": ["ACTIVITY"]}),
            json!({"sections": ["activity", "activity"]}),
            json!({"sections": [["activity"]]}),
            json!({"sections": [null]}),
            json!({"sections": [7]}),
            json!({"sections": {"activity": true}}),
            json!({"section": ["activity"]}),
            json!({"sections": ["activity"], "session": "other"}),
            json!({"sections": ["activity"], "sequence": 3}),
        ] {
            assert_eq!(status(&params), Err(403), "{params}");
        }
        // Every other section, alone or beside the activity, in either order.
        for section in SessionSection::ALL
            .iter()
            .filter(|section| **section != SessionSection::Activity)
        {
            let name = section.as_str();
            for sections in [
                json!([name]),
                json!(["activity", name]),
                json!([name, "activity"]),
            ] {
                assert_eq!(
                    status(&json!({ "sections": sections })),
                    Err(403),
                    "{sections}"
                );
            }
        }
        // Params that are not an object: 400, as for every offered method.
        for params in [
            json!([{"sections": ["activity"]}]),
            json!("activity"),
            json!(7),
        ] {
            assert_eq!(status(&params), Err(400), "{params}");
        }
    }

    #[test]
    fn the_phone_lists_the_projects_conversations_and_resumes_one_by_its_id_alone() {
        let status =
            |method: &str, params: &Value| desktop_allowed(method, params).map_err(|e| e.0);
        let cursor = "WzE3OTM0OTEyMDAwMDAsIjVlMjFmMGFhIl0";
        // The session's own project, a page of 1 to 50, after a cursor of at
        // most CURSOR_LIMIT bytes; never every project, and no other key.
        for (params, passes) in [
            (json!({"scope": "project"}), true),
            (json!({"scope": "project", "limit": 1}), true),
            (json!({"scope": "project", "limit": 50}), true),
            (
                json!({"scope": "project", "limit": 20, "cursor": cursor}),
                true,
            ),
            (
                json!({"scope": "project", "cursor": "c".repeat(CURSOR_LIMIT)}),
                true,
            ),
            (json!({"scope": "all"}), false),
            (
                json!({"scope": "all", "limit": 20, "cursor": cursor}),
                false,
            ),
            (json!({}), false),
            (json!({"limit": 20}), false),
            (json!({"cursor": cursor}), false),
            (json!({"scope": "PROJECT"}), false),
            (json!({"scope": null}), false),
            (json!({"scope": ["project"]}), false),
            (json!({"scope": "project", "limit": 0}), false),
            (json!({"scope": "project", "limit": 51}), false),
            (json!({"scope": "project", "limit": -1}), false),
            (json!({"scope": "project", "limit": 2.5}), false),
            (json!({"scope": "project", "limit": 20.0}), false),
            (json!({"scope": "project", "limit": "20"}), false),
            (json!({"scope": "project", "limit": null}), false),
            (json!({"scope": "project", "cursor": ""}), false),
            (json!({"scope": "project", "cursor": 7}), false),
            (json!({"scope": "project", "cursor": null}), false),
            (
                json!({"scope": "project", "cursor": "c".repeat(CURSOR_LIMIT + 1)}),
                false,
            ),
            (json!({"scope": "project", "id": "a1"}), false),
            (json!({"scope": "project", "cwd": "/home/me"}), false),
        ] {
            let expected = if passes { Ok(()) } else { Err(403) };
            assert_eq!(status("list_sessions", &params), expected, "{params}");
        }
        // A conversation is resumed by its id alone: a non-empty string of at
        // most 256 UTF-16 units, resolved in the project's sessions.
        for (params, passes) in [
            (json!({"id": "5e21f0aa-3b7c-4d18-8f6e-91c2d4b7a053"}), true),
            (json!({"id": "x".repeat(256)}), true),
            (json!({"id": "é".repeat(256)}), true),
            (json!({"id": "😀".repeat(128)}), true),
            (json!({"id": "😀".repeat(129)}), false),
            (json!({"id": "x".repeat(257)}), false),
            (json!({"id": ""}), false),
            (json!({"id": 7}), false),
            (json!({"id": null}), false),
            (json!({"id": ["a1"]}), false),
            (json!({}), false),
            (json!({"ID": "a1"}), false),
            (json!({"id": "a1", "scope": "project"}), false),
            (json!({"id": "a1", "scope": "all"}), false),
            (
                json!({"id": "a1", "path": "/home/me/.pi/agent/sessions/s.jsonl"}),
                false,
            ),
        ] {
            let expected = if passes { Ok(()) } else { Err(403) };
            assert_eq!(status("switch_session", &params), expected, "{params}");
        }
        assert_eq!(status("list_sessions", &Value::Null), Err(403));
        assert_eq!(status("switch_session", &Value::Null), Err(403));
        assert_eq!(status("list_sessions", &json!([1])), Err(400));
    }

    #[test]
    fn the_phone_changes_this_sessions_modes_but_never_the_computers_defaults() {
        let status =
            |method: &str, params: &Value| desktop_allowed(method, params).map_err(|e| e.0);
        let token = "t".repeat(CONFIRMATION_UNITS);
        let long = "t".repeat(CONFIRMATION_UNITS + 1);
        let check = |method: &str, cases: Vec<(Value, bool)>| {
            for (params, passes) in cases {
                let expected = if passes { Ok(()) } else { Err(403) };
                assert_eq!(status(method, &params), expected, "{method} {params}");
            }
            assert_eq!(status(method, &Value::Null), status(method, &json!({})));
            assert_eq!(status(method, &json!([1])), Err(400), "{method}");
        };
        // The session's permission mode, one of the four, and never `persist`:
        // the default a new session starts from stays the computer's.
        check(
            "set_permission_mode",
            vec![
                (json!({"mode": "normal"}), true),
                (json!({"mode": "auto"}), true),
                (json!({"mode": "yolo"}), true),
                (json!({"mode": "super-yolo"}), true),
                (json!({"mode": "yolo", "persist": true}), false),
                (json!({"mode": "yolo", "persist": false}), false),
                (json!({"mode": "yolo", "persist": null}), false),
                (json!({"mode": "YOLO"}), false),
                (json!({"mode": "super_yolo"}), false),
                (json!({"mode": ""}), false),
                (json!({"mode": null}), false),
                (json!({"mode": ["yolo"]}), false),
                (json!({"mode": "normal", "session": "other"}), false),
                (json!({}), false),
            ],
        );
        // This repository's review mode only, with the token of a confirmation
        // the person approved; never the machine-wide switch.
        check(
            "set_review_mode",
            vec![
                (json!({"enabled": true, "scope": "clone"}), true),
                (json!({"enabled": false, "scope": "clone"}), true),
                (
                    json!({"enabled": false, "scope": "clone", "confirmationToken": "c1"}),
                    true,
                ),
                (
                    json!({"enabled": true, "scope": "clone", "confirmationToken": token}),
                    true,
                ),
                (json!({"enabled": true, "scope": "global"}), false),
                (
                    json!({"enabled": true, "scope": "global", "confirmationToken": "c1"}),
                    false,
                ),
                (json!({"enabled": true}), false),
                (json!({"scope": "clone"}), false),
                (json!({"enabled": "true", "scope": "clone"}), false),
                (json!({"enabled": 1, "scope": "clone"}), false),
                (json!({"enabled": true, "scope": "CLONE"}), false),
                (
                    json!({"enabled": true, "scope": "clone", "confirmationToken": ""}),
                    false,
                ),
                (
                    json!({"enabled": true, "scope": "clone", "confirmationToken": long}),
                    false,
                ),
                (
                    json!({"enabled": true, "scope": "clone", "confirmationToken": 7}),
                    false,
                ),
                (
                    json!({"enabled": true, "scope": "clone", "confirmation": "c1"}),
                    false,
                ),
                (json!({}), false),
            ],
        );
        // The background-subagents policy, on or off, with an approved token.
        check(
            "set_background_subagents",
            vec![
                (json!({"policy": "on"}), true),
                (json!({"policy": "off"}), true),
                (json!({"policy": "on", "confirmationToken": "c1"}), true),
                (json!({"policy": "off", "confirmationToken": token}), true),
                (json!({"policy": "ON"}), false),
                (json!({"policy": true}), false),
                (json!({"policy": null}), false),
                (json!({"policy": "on", "confirmationToken": ""}), false),
                (json!({"policy": "on", "confirmationToken": long}), false),
                (json!({"policy": "on", "scope": "project"}), false),
                (json!({"policy": "on", "path": "/home/me/.pi"}), false),
                (json!({}), false),
            ],
        );
        // Reading the policy and clearing this session's profile take nothing.
        for method in ["get_background_subagents", "clear_profile_binding"] {
            check(
                method,
                vec![
                    (json!({}), true),
                    (json!({"profile": "deep"}), false),
                    (json!({"session": "other"}), false),
                ],
            );
        }
        // A profile applies to this session, with the token of a confirmation
        // the person approved; never as the default.
        check(
            "apply_profile",
            vec![
                (json!({"profile": "deep", "mode": "session"}), true),
                (
                    json!({"profile": "deep", "mode": "session", "confirmation": "c1"}),
                    true,
                ),
                (
                    json!({"profile": "deep", "mode": "session", "confirmation": token}),
                    true,
                ),
                (
                    json!({"profile": "deep", "mode": "default", "confirmation": "c1"}),
                    false,
                ),
                (
                    json!({"profile": "deep", "mode": "session", "confirmation": ""}),
                    false,
                ),
                (
                    json!({"profile": "deep", "mode": "session", "confirmation": long}),
                    false,
                ),
                (
                    json!({"profile": "deep", "mode": "session", "confirmationToken": "c1"}),
                    false,
                ),
                (
                    json!({"profile": "deep", "mode": "session", "scope": "global"}),
                    false,
                ),
                (json!({"profile": "", "mode": "session"}), false),
                (json!({"profile": 7, "mode": "session"}), false),
                (json!({"mode": "session"}), false),
            ],
        );
    }

    /// One turn: the reader's message, a tool call with its result of
    /// `output` bytes, and the agent's answer.
    fn turn(n: usize, output: usize) -> Vec<Value> {
        vec![
            json!({"role": "user", "content": [{"type": "text", "text": format!("ask {n}")}]}),
            json!({"role": "assistant", "content": [{"type": "toolCall", "id": format!("t{n}"),
                "name": "read", "arguments": {"path": "a.rs"}}]}),
            json!({"role": "toolResult", "toolCallId": format!("t{n}"), "toolName": "read",
                "content": [{"type": "text", "text": "x".repeat(output)}], "isError": false}),
            json!({"role": "assistant", "content": [{"type": "text", "text": format!("done {n}")}]}),
        ]
    }

    fn snapshot_of(messages: Vec<Value>) -> Value {
        json!({"messages": messages, "state": {"isStreaming": false, "model": {"id": "m"}},
            "questions": [{"id": "q1", "method": "confirm"}]})
    }

    #[test]
    fn the_phones_first_snapshot_holds_the_latest_whole_turns_within_its_budget() {
        let messages: Vec<Value> = (0..200).flat_map(|n| turn(n, 6 * 1024)).collect();
        let first = first_snapshot(&snapshot_of(messages.clone()), false);
        let kept = first["messages"].as_array().unwrap();
        let earlier = messages.len() - kept.len();
        // The latest messages, as they came (nothing heavy here), from a
        // reader's message on.
        assert_eq!(kept[..], messages[earlier..]);
        assert_eq!(kept[0]["role"], "user");
        assert!(kept.len() < messages.len(), "older turns are left out");
        // Within the budget, and one turn more would not be.
        let size = |m: &[Value]| Value::from(m.to_vec()).to_string().len();
        assert!(size(kept) <= SNAPSHOT_BUDGET, "{} bytes", size(kept));
        assert!(size(&messages[earlier - 4..]) > SNAPSHOT_BUDGET);
        // Every call kept has its result.
        for call in kept.iter().filter(|m| m["role"] == "assistant") {
            for block in call["content"].as_array().unwrap() {
                if block["type"] == "toolCall" {
                    assert!(
                        kept.iter().any(|m| m["toolCallId"] == block["id"]),
                        "{block}"
                    );
                }
            }
        }
        // What was left out, the reader's messages among them; state and
        // questions as they came.
        assert_eq!(
            first["earlier"],
            json!({"messages": earlier, "users": earlier / 4, "cut": 0})
        );
        assert_eq!(
            first["state"],
            json!({"isStreaming": false, "model": {"id": "m"}})
        );
        assert_eq!(
            first["questions"],
            json!([{"id": "q1", "method": "confirm"}])
        );
    }

    #[test]
    fn the_last_turn_is_kept_whole_even_past_the_budget_and_wake_ups_are_no_readers_messages() {
        let wake = json!({"role": "user", "content": [{"type": "text",
            "text": "[System-generated Gentle Agents notification, not written by the user] done"}]});
        let big = json!({"role": "assistant", "content": [{"type": "text", "text": "y".repeat(400 * 1024)}]});
        let mut messages = turn(0, 10);
        messages.push(wake.clone());
        messages.push(json!({"role": "assistant", "content": "ok"}));
        messages.push(json!({"role": "user", "content": "last"}));
        messages.push(big.clone());
        let first = first_snapshot(&snapshot_of(messages.clone()), false);
        assert_eq!(
            first["messages"],
            json!([{"role": "user", "content": "last"}, big])
        );
        // Of the six left out, one is the reader's: the wake-up is not.
        assert_eq!(
            first["earlier"],
            json!({"messages": 6, "users": 1, "cut": 0})
        );
        // Nothing to leave out: all of it, and `earlier` says none.
        let small = turn(0, 10);
        let first = first_snapshot(&snapshot_of(small.clone()), false);
        assert_eq!(first["messages"], Value::from(small));
        assert_eq!(
            first["earlier"],
            json!({"messages": 0, "users": 0, "cut": 0})
        );
    }

    #[test]
    fn the_first_snapshot_leaves_image_data_and_long_outputs_out_and_says_so() {
        let data = "A".repeat(300 * 1024);
        let long = "é".repeat(10 * 1024);
        let messages = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "look"},
                {"type": "image", "mimeType": "image/png", "data": data}]}),
            json!({"role": "assistant", "content": [{"type": "toolCall", "id": "t1", "name": "bash", "arguments": {}},
                {"type": "toolCall", "id": "t2", "name": "read", "arguments": {}}]}),
            json!({"role": "toolResult", "toolCallId": "t1", "content": [{"type": "text", "text": long}], "isError": false}),
            json!({"role": "toolResult", "toolCallId": "t2", "content": [{"type": "text", "text": "short"},
                {"type": "image", "mimeType": "image/jpeg", "data": data}], "isError": false}),
            json!({"role": "bashExecution", "command": "ls", "output": long, "exitCode": 0}),
            json!({"role": "bashExecution", "command": "pwd", "output": "/w", "exitCode": 0}),
        ];
        let first = first_snapshot(&snapshot_of(messages.clone()), false);
        let kept = first["messages"].as_array().unwrap();
        // The image's type stays, its data doesn't.
        assert_eq!(
            kept[0]["content"],
            json!([{"type": "text", "text": "look"}, {"type": "image", "mimeType": "image/png"}])
        );
        assert_eq!(kept[1], messages[1]);
        // A long output keeps its first bytes, whole characters, and is
        // marked cut.
        let head = kept[2]["content"][0]["text"].as_str().unwrap();
        assert!(
            head.len() <= OUTPUT_CAP && head.len() > OUTPUT_CAP - 4,
            "{}",
            head.len()
        );
        assert!(long.starts_with(head));
        assert_eq!(kept[2]["cut"], true);
        assert_eq!(
            kept[3]["content"],
            json!([{"type": "text", "text": "short"}, {"type": "image", "mimeType": "image/jpeg"}])
        );
        assert_eq!(kept[3]["cut"], true);
        let output = kept[4]["output"].as_str().unwrap();
        assert!(output.len() <= OUTPUT_CAP && long.starts_with(output));
        assert_eq!(kept[4]["cut"], true);
        // A short one is as it came, unmarked.
        assert_eq!(kept[5], messages[5]);
        assert_eq!(
            first["earlier"],
            json!({"messages": 0, "users": 0, "cut": 4})
        );
    }

    #[test]
    fn the_first_snapshot_cuts_a_long_thought_like_an_output_and_the_full_one_keeps_it() {
        let long = "é".repeat(10 * 1024);
        let answer = "y".repeat(10 * 1024);
        let messages = vec![
            json!({"role": "user", "content": "why"}),
            json!({"role": "assistant", "content": [
                {"type": "thinking", "thinking": long, "thinkingSignature": "sig"},
                {"type": "thinking", "thinking": "short"},
                {"type": "text", "text": answer}]}),
        ];
        let first = first_snapshot(&snapshot_of(messages.clone()), false);
        let said = &first["messages"][1];
        // A long thought keeps its first bytes, whole characters, and it and
        // its message are marked cut.
        let head = said["content"][0]["thinking"].as_str().unwrap();
        assert!(
            head.len() <= OUTPUT_CAP && head.len() > OUTPUT_CAP - 4,
            "{}",
            head.len()
        );
        assert!(long.starts_with(head));
        assert_eq!(said["content"][0]["cut"], true);
        assert_eq!(said["content"][0]["thinkingSignature"], "sig");
        assert_eq!(said["cut"], true);
        // A short thought and the answer's own text, however long, as they came.
        assert_eq!(said["content"][1], messages[1]["content"][1]);
        assert_eq!(said["content"][2], messages[1]["content"][2]);
        assert_eq!(first["messages"][0], messages[0]);
        assert_eq!(
            first["earlier"],
            json!({"messages": 0, "users": 0, "cut": 1})
        );
        // The whole conversation asked for keeps it whole.
        assert_eq!(
            first_snapshot(&snapshot_of(messages.clone()), true)["messages"],
            Value::from(messages)
        );
    }

    #[test]
    fn the_full_snapshot_asked_for_is_the_hosts_untouched() {
        let mut messages: Vec<Value> = (0..200).flat_map(|n| turn(n, 20 * 1024)).collect();
        messages.push(json!({"role": "user", "content": [{"type": "image", "mimeType": "image/png", "data": "AAAA"}]}));
        let snapshot = snapshot_of(messages);
        assert_eq!(
            first_snapshot(&snapshot, true),
            json!({"messages": snapshot["messages"], "state": snapshot["state"],
                "questions": snapshot["questions"]})
        );
    }

    #[test]
    fn a_snapshot_taken_while_the_agent_starts_reaches_the_phone_marked_so() {
        let mut snapshot = snapshot_of(turn(0, 10));
        snapshot["starting"] = Value::Bool(true);
        for full in [false, true] {
            let first = first_snapshot(&snapshot, full);
            assert_eq!(first["starting"], true, "full: {full}");
            assert_eq!(first["messages"], snapshot["messages"], "full: {full}");
        }
        // The agent's own carries no mark.
        let snapshot = snapshot_of(turn(0, 10));
        assert!(first_snapshot(&snapshot, false).get("starting").is_none());
    }

    /// P28: a plan older than the window still reaches the phone's pill.
    #[test]
    fn the_first_snapshot_keeps_the_latest_plan_when_it_is_older_than_the_window() {
        let plan = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "plan it"}]}),
            json!({"role": "assistant", "content": [{"type": "toolCall", "id": "plan1", "name": "todo", "arguments": {"action": "write"}}]}),
            json!({"role": "toolResult", "toolCallId": "plan1", "toolName": "todo", "content": [{"type": "text", "text": "Todo list written"}], "isError": false,
                "details": {"gentleTodo": {"tasks": [{"title": "Ship it", "status": "in_progress"}]}}}),
        ];
        let messages: Vec<Value> = plan
            .into_iter()
            .chain((0..200).flat_map(|n| turn(n, 6 * 1024)))
            .collect();
        let first = first_snapshot(&snapshot_of(messages), false);
        assert!(first["earlier"]["messages"].as_u64().unwrap() > 0);
        let carried = first.to_string();
        assert!(carried.contains("\"gentleTodo\"") && carried.contains("Ship it"));
    }

    /// A turn whose `todo` call wrote a plan of one task, `title`.
    fn planned(id: &str, title: &str) -> Vec<Value> {
        vec![
            json!({"role": "user", "content": [{"type": "text", "text": "plan it"}]}),
            json!({"role": "assistant", "content": [{"type": "toolCall", "id": id, "name": "todo",
                "arguments": {"action": "write"}}]}),
            json!({"role": "toolResult", "toolCallId": id, "toolName": "todo",
                "content": [{"type": "text", "text": "Todo list written"}], "isError": false,
                "details": {"gentleTodo": {"tasks": [{"title": title, "status": "in_progress"}]}}}),
        ]
    }

    #[test]
    fn the_plan_carried_is_the_latest_left_out_and_only_when_none_kept_is_newer() {
        let long = || (0..200).flat_map(|n| turn(n, 6 * 1024));
        let first = |messages: Vec<Value>| first_snapshot(&snapshot_of(messages), false);
        let tasks = |title: &str| json!({"tasks": [{"title": title, "status": "in_progress"}]});
        // Two plans left out: the later one, as the todo result carried it.
        let two = planned("p1", "First")
            .into_iter()
            .chain(planned("p2", "Second"))
            .chain(long());
        assert_eq!(first(two.collect())["gentleTodo"], tasks("Second"));
        // A newer plan in the window: nothing carried, the window's stands.
        let newer: Vec<Value> = planned("p1", "Old")
            .into_iter()
            .chain(long())
            .chain(planned("p2", "New"))
            .collect();
        let kept = first(newer);
        assert!(kept["earlier"]["messages"].as_u64().unwrap() > 0);
        assert!(kept.get("gentleTodo").is_none(), "{}", kept["gentleTodo"]);
        // No plan anywhere, or nothing left out: no field.
        assert!(first(long().collect()).get("gentleTodo").is_none());
        assert!(first(planned("p1", "All in")).get("gentleTodo").is_none());
        // An absurdly large latest plan is dropped, not swapped for an older one.
        let huge: Vec<Value> = planned("p1", "Small")
            .into_iter()
            .chain(planned("p2", &"x".repeat(PLAN_CAP)))
            .chain(long())
            .collect();
        assert!(first(huge).get("gentleTodo").is_none());
        // The whole conversation asked for carries none: its messages hold it.
        let full = first_snapshot(
            &snapshot_of(planned("p1", "Old").into_iter().chain(long()).collect()),
            true,
        );
        assert!(full.get("gentleTodo").is_none());
    }
    /// The body as `desktop()` parses it, then the prompt the relay makes.
    fn routed(raw: &str) -> Result<Value, u16> {
        let request = Request {
            method: "POST".into(),
            path: "/api/desktop".into(),
            query: HashMap::new(),
            headers: vec![],
            body: raw.as_bytes().to_vec(),
        };
        let body = body(&request).map_err(|e| e.0)?;
        let method = text(&body, "method").map_err(|e| e.0)?;
        desktop_allowed(method, &body["params"]).map_err(|e| e.0)?;
        let payload = json!({"schema": pi_rpc::desktop_rpc::SCHEMA, "requestId": "web-desktop-1", "method": method, "params": body["params"]});
        let prompt = pi_rpc::remote::relay::desktop_command(&payload.to_string(), 7).unwrap();
        let line = prompt["message"].as_str().unwrap();
        let doc: Value = serde_json::from_str(
            line.strip_prefix(pi_rpc::desktop_rpc::PROMPT_COMMAND)
                .unwrap()
                .trim_start(),
        )
        .unwrap();
        Ok(json!({"method": doc["method"], "params": doc["params"]}))
    }

    #[test]
    fn a_feed_read_reaches_the_extension_as_checked_whatever_the_bodys_spelling() {
        let bs = char::from(92u8);
        let head = r#"{"machine":"m","session":"s","#;
        let want = Ok(json!({"method": "get_snapshot", "params": {"sections": ["activity"]}}));
        for raw in [
            format!(
                r#"{head}"method":"get_snapshot","params":{{"sections":["context"],"sections":["activity"]}}}}"#
            ),
            format!(
                r#"{head}"method":"get_snapshot","params":{{"sections":["context"]}},"params":{{"sections":["activity"]}}}}"#
            ),
            format!(
                r#"{head}"method":"get{bs}u005fsnapshot","params":{{"{bs}u0073ections":["{bs}u0061ctivity"]}}}}"#
            ),
            format!(
                r#"{head}"method":"get_config","method":"get_snapshot","params":{{"sections":["activity"]}}}}"#
            ),
        ] {
            assert_eq!(routed(&raw), want, "{raw}");
        }
        for raw in [
            format!(
                r#"{head}"method":"get_snapshot","params":{{"sections":["activity"],"sections":["context"]}}}}"#
            ),
            format!(
                r#"{head}"method":"get_snapshot","params":{{"sections":["activity"]}},"params":{{"sections":["context"]}}}}"#
            ),
            format!(
                r#"{head}"method":"get_snapshot","params":{{"sections":["activity{bs}u0000"]}}}}"#
            ),
            format!(r#"{head}"method":"get_snapshot ","params":{{"sections":["activity"]}}}}"#),
            format!(r#"{head}"method":"GET_SNAPSHOT","params":{{"sections":["activity"]}}}}"#),
        ] {
            assert_eq!(routed(&raw), Err(403), "{raw}");
        }
    }

    #[test]
    fn a_thought_is_cut_on_a_character_boundary_and_odd_shapes_pass_untouched() {
        let straddle = format!("{}😀", "a".repeat(OUTPUT_CAP - 2));
        let message = json!({"role": "assistant", "content": ["x", 7, null, [], {"type": "thinking"},
            {"type": "thinking", "thinking": 7}, {"type": "thinking", "thinking": "b".repeat(OUTPUT_CAP)},
            {"type": "thinking", "thinking": straddle}]});
        let (light, cuts) = lighter(&message);
        assert_eq!(cuts, 1);
        assert!(light["content"][6].get("cut").is_none());
        assert_eq!(light["content"][7]["cut"], true);
        assert_eq!(
            light["content"][7]["thinking"].as_str().unwrap().len(),
            OUTPUT_CAP - 2
        );
        assert_eq!(
            &light["content"].as_array().unwrap()[..6],
            &message["content"].as_array().unwrap()[..6]
        );
        for odd in [
            json!({"role": "assistant", "content": "s"}),
            json!({"role": "assistant", "content": {"type": "thinking", "thinking": "c".repeat(9000)}}),
            json!("x"),
            json!([1]),
        ] {
            assert_eq!(lighter(&odd), (odd.clone(), 0));
        }
    }
}
