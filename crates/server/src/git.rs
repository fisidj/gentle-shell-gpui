//! A session repository's branches and latest commits for `git_read`, read
//! only: fixed git commands run in the session's folder, within a deadline
//! and reading a bounded amount of output, so a slow, locked or huge
//! repository can't hold the client that asked.

use std::io::Read as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use pi_rpc::remote::relay::{
    GIT_BRANCH_LIMIT, GIT_LOG_LIMIT, GitBranch, GitCommit, GitRead, GitView,
};

/// How long one read may take, its git runs together.
const DEADLINE: Duration = Duration::from_secs(5);

/// The most bytes read from a git run's output; past it the list is cut.
const OUTPUT_LIMIT: usize = 1024 * 1024;

/// The most bytes of git's complaints read, for their first line.
const ERROR_LIMIT: usize = 4096;

/// The longest complaint passed on, in characters.
const COMPLAINT_LIMIT: usize = 200;

/// The checked-out branch's full ref; exit 1 on a detached HEAD.
const HEAD_ARGS: &[&str] = &["symbolic-ref", "-q", "HEAD"];

/// Each local branch, a line: its name, its upstream and how far apart
/// they are (`ahead 2, behind 1`, `gone`, or empty when even), split by
/// U+001F, which a ref name can't hold.
const BRANCH_ARGS: &[&str] = &[
    "for-each-ref",
    "--format=%(refname:lstrip=2)%1f%(upstream:short)%1f%(upstream:track,nobracket)",
    "refs/heads",
];

/// The latest commits from HEAD, newest first: hash, short hash, commit
/// time, author and subject, each ended by NUL (`-z` ends each commit
/// with one), which neither a subject nor a name can hold while git keeps
/// any other character in them. `--ignore-missing` makes an unborn HEAD
/// (an empty repository) list nothing instead of failing; the trailing
/// `--` keeps a file named `HEAD` from being taken for it.
const LOG_ARGS: &[&str] = &[
    "log",
    "--max-count=50",
    "--no-show-signature",
    "--ignore-missing",
    "-z",
    "--format=%H%x00%h%x00%ct%x00%an%x00%s",
    "HEAD",
    "--",
];

/// What one git run gave: its exit code (`None` when a signal ended it),
/// its output up to the limit, `cut` when there was more, and the start of
/// its complaints.
#[derive(Debug)]
struct Ran {
    code: Option<i32>,
    out: Vec<u8>,
    cut: bool,
    err: Vec<u8>,
}

/// `view` of the repository the folder `cwd` is in. The view only picks
/// which fixed command runs; nothing a client sends reaches git.
pub fn read(cwd: &Path, view: GitView) -> Result<GitRead, String> {
    // Else git's start would fail as if git were missing.
    if !cwd.is_dir() {
        return Err("the session's folder is gone".into());
    }
    let deadline = Instant::now() + DEADLINE;
    let head = run(git(cwd, HEAD_ARGS), deadline, OUTPUT_LIMIT)?;
    let branch = match head.code {
        Some(0) => Some(head_branch(&head.out)),
        Some(1) => None,
        _ => return Err(complaint(&head.err)),
    };
    let args = match view {
        GitView::Branches => BRANCH_ARGS,
        GitView::Log => LOG_ARGS,
    };
    let ran = run(git(cwd, args), deadline, OUTPUT_LIMIT)?;
    if ran.code != Some(0) {
        return Err(complaint(&ran.err));
    }
    let (branches, commits, truncated) = match view {
        GitView::Branches => {
            let (branches, truncated) = parse_branches(&ran.out, ran.cut, branch.as_deref());
            (branches, Vec::new(), truncated)
        }
        GitView::Log => {
            let (commits, truncated) = parse_log(&ran.out, ran.cut);
            (Vec::new(), commits, truncated)
        }
    };
    Ok(GitRead {
        view,
        branch,
        branches,
        commits,
        truncated,
    })
}

/// `git` with `args` in `cwd`, read only: no pager, no optional locks, no
/// file-system monitor, no credential prompt; English words in its output
/// (`ahead`, `behind`, `gone`), and the repository the folder is in, not
/// one this server's environment names. git is found on PATH.
fn git(cwd: &Path, args: &[&str]) -> Command {
    let mut command = pi_rpc::command("git");
    command
        .current_dir(cwd)
        .args([
            "--no-pager",
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE");
    command
}

/// Run `command`, reading at most `limit` bytes of its output, and stop it
/// (with what it started, on Windows) at `deadline`. Past the limit its
/// output is closed, which ends a git run that writes more.
fn run(mut command: Command, deadline: Instant, limit: usize) -> Result<Ran, String> {
    let timeout = || format!("git did not answer within {} seconds", DEADLINE.as_secs());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "git was not found on this machine".to_string(),
        _ => format!("could not run git: {error}"),
    })?;
    pi_rpc::contain(&child);
    let (sent, read) = mpsc::channel();
    // Each pipe on a thread of its own, so neither fills while the other
    // is read; a thread outlives a run stopped at its deadline only while
    // something it started holds the pipe.
    let drain = |pipe: Option<Box<dyn std::io::Read + Send>>, out: bool, limit: usize| {
        let sent = sent.clone();
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(pipe) = pipe {
                let _ = pipe.take(limit as u64 + 1).read_to_end(&mut bytes);
            }
            let _ = sent.send((out, bytes));
        });
    };
    drain(child.stdout.take().map(|p| Box::new(p) as _), true, limit);
    drain(
        child.stderr.take().map(|p| Box::new(p) as _),
        false,
        ERROR_LIMIT,
    );
    drop(sent);
    let stop = |child: &mut std::process::Child| {
        let _ = child.kill();
        let _ = child.wait();
        Err(timeout())
    };
    // Both pipes end when git ends, or once the output reached its limit.
    let (mut out, mut err) = (None, None);
    while out.is_none() || err.is_none() {
        match read.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok((true, bytes)) => out = Some(bytes),
            Ok((false, bytes)) => err = Some(bytes),
            Err(_) => return stop(&mut child),
        }
    }
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => return stop(&mut child),
        }
    };
    let mut out = out.unwrap_or_default();
    let cut = out.len() > limit;
    out.truncate(limit);
    Ok(Ran {
        code: status.code(),
        out,
        cut,
        err: err.unwrap_or_default(),
    })
}

/// The branch name in `symbolic-ref`'s full ref.
fn head_branch(out: &[u8]) -> String {
    let full = String::from_utf8_lossy(out);
    let full = full.trim_end();
    full.strip_prefix("refs/heads/").unwrap_or(full).to_string()
}

/// [`BRANCH_ARGS`]' output: at most [`GIT_BRANCH_LIMIT`] branches, `current`
/// the one named so; `true` when the list was cut, here or by the output
/// limit (`cut`), whose last, partial line is left out.
fn parse_branches(out: &[u8], cut: bool, current: Option<&str>) -> (Vec<GitBranch>, bool) {
    let out = String::from_utf8_lossy(out);
    let whole = if cut {
        out.rfind('\n').map_or("", |end| &out[..end])
    } else {
        &out
    };
    let mut branches: Vec<GitBranch> = whole
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(3, '\x1f');
            let name = fields.next().filter(|name| !name.is_empty())?;
            let upstream = fields.next().filter(|upstream| !upstream.is_empty());
            let (ahead, behind) = match (upstream, fields.next().unwrap_or_default()) {
                (None, _) | (_, "gone") => (None, None),
                (Some(_), track) => {
                    let count = |word: &str| {
                        track
                            .split(", ")
                            .find_map(|part| part.strip_prefix(word)?.parse().ok())
                            .unwrap_or(0)
                    };
                    (Some(count("ahead ")), Some(count("behind ")))
                }
            };
            Some(GitBranch {
                name: name.to_string(),
                current: current == Some(name),
                upstream: upstream.map(str::to_string),
                ahead,
                behind,
            })
        })
        .collect();
    let more = branches.len() > GIT_BRANCH_LIMIT;
    branches.truncate(GIT_BRANCH_LIMIT);
    (branches, cut || more)
}

/// [`LOG_ARGS`]' output: at most [`GIT_LOG_LIMIT`] commits; `true` when the
/// list was cut, here, by the output limit (`cut`, the commit it splits
/// left out) or at something that is no commit.
fn parse_log(out: &[u8], cut: bool) -> (Vec<GitCommit>, bool) {
    let out = String::from_utf8_lossy(out);
    // Every field ends with NUL: what follows the last one is partial.
    let whole = out.rfind('\0').map_or("", |end| &out[..end]);
    let fields: Vec<&str> = if whole.is_empty() {
        Vec::new()
    } else {
        whole.split('\0').collect()
    };
    let hex = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_hexdigit());
    let mut commits = Vec::new();
    let mut stopped = false;
    for chunk in fields.chunks(5) {
        let [hash, short, time, author, subject] = chunk else {
            stopped = true;
            break;
        };
        let (Some(time), true) = (time.parse().ok(), hex(hash) && hex(short)) else {
            stopped = true;
            break;
        };
        commits.push(GitCommit {
            hash: hash.to_string(),
            short: short.to_string(),
            subject: subject.to_string(),
            author: author.to_string(),
            time,
        });
    }
    let more = commits.len() > GIT_LOG_LIMIT;
    commits.truncate(GIT_LOG_LIMIT);
    (commits, cut || stopped || more)
}

/// git's complaint, short: its first line without `fatal: ` or `error: `.
fn complaint(err: &[u8]) -> String {
    let err = String::from_utf8_lossy(err);
    let line = err.lines().map(str::trim).find(|line| !line.is_empty());
    match line {
        Some(line) => {
            let line = ["fatal: ", "error: "]
                .iter()
                .find_map(|prefix| line.strip_prefix(prefix))
                .unwrap_or(line);
            line.chars().take(COMPLAINT_LIMIT).collect()
        }
        None => "git failed".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pi_rpc::remote::relay::{GIT_BRANCH_LIMIT, GIT_LOG_LIMIT};
    use std::path::PathBuf;

    fn branch(name: &str, current: bool, track: Option<(&str, Option<(u64, u64)>)>) -> GitBranch {
        GitBranch {
            name: name.into(),
            current,
            upstream: track.map(|(upstream, _)| upstream.into()),
            ahead: track.and_then(|(_, counts)| counts).map(|(ahead, _)| ahead),
            behind: track
                .and_then(|(_, counts)| counts)
                .map(|(_, behind)| behind),
        }
    }

    #[test]
    fn branches_read_with_their_upstream_and_how_far_apart_they_are() {
        let out = "función-ñ\x1forigin/función-ñ\x1fahead 2, behind 1\n\
                   main\x1f\x1f\n\
                   old\x1forigin/old\x1fgone\n\
                   synced\x1forigin/synced\x1f\n\
                   up\x1forigin/up\x1fbehind 3\n\
                   wip\x1fmain\x1fahead 4\n";
        assert_eq!(
            parse_branches(out.as_bytes(), false, Some("main")),
            (
                vec![
                    branch("función-ñ", false, Some(("origin/función-ñ", Some((2, 1))))),
                    branch("main", true, None),
                    branch("old", false, Some(("origin/old", None))),
                    branch("synced", false, Some(("origin/synced", Some((0, 0))))),
                    branch("up", false, Some(("origin/up", Some((0, 3))))),
                    branch("wip", false, Some(("main", Some((4, 0))))),
                ],
                false
            )
        );
        // A detached HEAD: no branch is current. No branches yet: none.
        let (branches, _) = parse_branches(b"main\x1f\x1f\n", false, None);
        assert_eq!(branches, vec![branch("main", false, None)]);
        assert_eq!(parse_branches(b"", false, Some("main")), (vec![], false));

        // Output cut at the limit: its last, partial line is left out.
        assert_eq!(
            parse_branches(b"main\x1f\x1f\nfeat", true, Some("main")),
            (vec![branch("main", true, None)], true)
        );
        // More branches than an answer carries: the first ones.
        let many = "b\x1f\x1f\n".repeat(GIT_BRANCH_LIMIT + 1);
        let (branches, truncated) = parse_branches(many.as_bytes(), false, None);
        assert_eq!((branches.len(), truncated), (GIT_BRANCH_LIMIT, true));
    }

    #[test]
    fn commits_read_whole_whatever_their_subject_and_author_hold() {
        let (a, b) = ("a".repeat(40), "b".repeat(64));
        // git keeps separators and spaces in a subject or a name as they
        // are, so fields end with NUL, which neither can hold.
        let out = format!(
            "{a}\0aaaaaaa\x001700000001\0Ann Lee\0Fix \x1f the \x1e bug\0\
             {b}\0bbbbbbb\x001700000000\0José Núñez\0Primer commit ñ\0"
        );
        let commits = vec![
            GitCommit {
                hash: a.clone(),
                short: "aaaaaaa".into(),
                subject: "Fix \x1f the \x1e bug".into(),
                author: "Ann Lee".into(),
                time: 1_700_000_001,
            },
            GitCommit {
                hash: b.clone(),
                short: "bbbbbbb".into(),
                subject: "Primer commit ñ".into(),
                author: "José Núñez".into(),
                time: 1_700_000_000,
            },
        ];
        assert_eq!(parse_log(out.as_bytes(), false), (commits.clone(), false));
        // An empty repository has no commits.
        assert_eq!(parse_log(b"", false), (vec![], false));
        // Cut at the limit: the commit it splits is left out.
        let cut = &out.as_bytes()[..out.len() - 4];
        assert_eq!(parse_log(cut, true), (commits[..1].to_vec(), true));
        // Something that is no commit stops the list there.
        let odd = format!(
            "{a}\0aaaaaaa\x001700000001\0Ann Lee\0Fix \x1f the \x1e bug\0nothex\0x\x001\0B\0Two\0"
        );
        assert_eq!(
            parse_log(odd.as_bytes(), false),
            (commits[..1].to_vec(), true)
        );
        // More commits than an answer carries: the newest ones.
        let many = format!("{a}\0aaaaaaa\x001700000001\0Ann Lee\0Fix \x1f the \x1e bug\0")
            .repeat(GIT_LOG_LIMIT + 1);
        let (listed, truncated) = parse_log(many.as_bytes(), false);
        assert_eq!((listed.len(), truncated), (GIT_LOG_LIMIT, true));
    }

    #[test]
    fn the_checked_out_branch_and_git_complaints_read_short() {
        assert_eq!(head_branch(b"refs/heads/main\n"), "main");
        assert_eq!(
            head_branch("refs/heads/función/ñ\n".as_bytes()),
            "función/ñ"
        );
        assert_eq!(
            complaint(b"fatal: not a git repository (or any of the parent directories): .git\n"),
            "not a git repository (or any of the parent directories): .git"
        );
        assert_eq!(complaint(b"\n  error: bad thing\nmore\n"), "bad thing");
        assert_eq!(complaint(b""), "git failed");
        // The log lists as many commits as an answer carries.
        assert!(LOG_ARGS.contains(&format!("--max-count={GIT_LOG_LIMIT}").as_str()));
        assert_eq!(complaint("x".repeat(500).as_bytes()).chars().count(), 200);
    }

    #[test]
    fn a_run_past_its_deadline_is_stopped_and_says_so() {
        #[cfg(windows)]
        let mut slow = Command::new("ping");
        #[cfg(windows)]
        slow.args(["-n", "30", "127.0.0.1"]);
        #[cfg(not(windows))]
        let mut slow = Command::new("sleep");
        #[cfg(not(windows))]
        slow.arg("30");
        let started = Instant::now();
        let ran = run(
            slow,
            Instant::now() + Duration::from_millis(300),
            OUTPUT_LIMIT,
        );
        assert_eq!(
            ran.map(|ran| ran.code),
            Err("git did not answer within 5 seconds".to_string())
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );

        let missing = Command::new("gentle-shell-no-such-git");
        assert_eq!(
            run(missing, Instant::now() + DEADLINE, OUTPUT_LIMIT).map(|ran| ran.code),
            Err("git was not found on this machine".to_string())
        );
    }

    /// A folder in the system's temp folder, removed when dropped.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("gss-git-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        /// Run git in the scratch folder with a fixed identity and date,
        /// whatever this machine's own configuration and hooks.
        fn git(&self, args: &[&str], date: u32) -> String {
            let date = format!("{} +0000", 1_700_000_000 + date);
            let out = Command::new("git")
                .current_dir(&self.0)
                .args([
                    "-c",
                    "user.name=Ann Lee",
                    "-c",
                    "user.email=ann@example.com",
                ])
                .args([
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "core.hooksPath=no-hooks",
                ])
                .args(args)
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_DATE", &date)
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {out:?}");
            String::from_utf8(out.stdout).unwrap()
        }

        fn commit(&self, subject: &str, date: u32) -> String {
            self.git(
                &[
                    "commit",
                    "-q",
                    "--no-verify",
                    "--allow-empty",
                    "-m",
                    subject,
                ],
                date,
            );
            self.git(&["rev-parse", "HEAD"], 0).trim().to_string()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn has_git() -> bool {
        let found = Command::new("git").arg("--version").output();
        if !found.is_ok_and(|out| out.status.success()) {
            eprintln!("git is not on PATH here: the repository cases were not checked");
            return false;
        }
        true
    }

    #[test]
    fn a_repository_answers_its_branches_and_latest_commits() {
        if !has_git() {
            return;
        }
        let repo = Scratch::new("repo");
        repo.git(&["init", "-q", "-b", "main"], 0);
        let first = repo.commit("First", 1);
        let second = repo.commit("Second, with spaces", 2);
        repo.git(&["branch", "función-ñ"], 0);
        repo.git(&["branch", "-q", "--set-upstream-to=main", "función-ñ"], 0);
        repo.commit("Third on main", 3);
        repo.git(&["checkout", "-q", "función-ñ"], 0);
        let fourth = repo.commit("Fix \u{1f} it \u{1e} now", 4);

        let branches = read(&repo.0, GitView::Branches).unwrap();
        assert_eq!(
            branches,
            GitRead {
                view: GitView::Branches,
                branch: Some("función-ñ".into()),
                branches: vec![
                    branch("función-ñ", true, Some(("main", Some((1, 1))))),
                    branch("main", false, None),
                ],
                commits: vec![],
                truncated: false,
            }
        );

        let log = read(&repo.0, GitView::Log).unwrap();
        let listed: Vec<_> = log
            .commits
            .iter()
            .map(|c| {
                (
                    c.hash.as_str(),
                    c.subject.as_str(),
                    c.author.as_str(),
                    c.time,
                )
            })
            .collect();
        assert_eq!(
            listed,
            vec![
                (
                    fourth.as_str(),
                    "Fix \u{1f} it \u{1e} now",
                    "Ann Lee",
                    1_700_000_004
                ),
                (
                    second.as_str(),
                    "Second, with spaces",
                    "Ann Lee",
                    1_700_000_002
                ),
                (first.as_str(), "First", "Ann Lee", 1_700_000_001),
            ]
        );
        assert!(fourth.starts_with(&log.commits[0].short));
        assert_eq!(
            (log.branch.as_deref(), log.branches.len(), log.truncated),
            (Some("función-ñ"), 0, false)
        );

        // Its output past a limit is cut there.
        let ran = run(
            git(&repo.0, &["log", "--format=%H"]),
            Instant::now() + DEADLINE,
            50,
        )
        .unwrap();
        assert_eq!((ran.code, ran.out.len(), ran.cut), (Some(0), 50, true));

        // A detached HEAD has no branch; its commits still read.
        repo.git(&["checkout", "-q", "--detach"], 0);
        let detached = read(&repo.0, GitView::Log).unwrap();
        assert_eq!((detached.branch, detached.commits.len()), (None, 3));
        let detached = read(&repo.0, GitView::Branches).unwrap();
        assert_eq!(detached.branch, None);
        assert!(detached.branches.iter().all(|b| !b.current));
    }

    #[test]
    fn an_empty_repository_reads_empty_and_a_plain_folder_says_why() {
        if !has_git() {
            return;
        }
        let empty = Scratch::new("empty");
        empty.git(&["init", "-q", "-b", "main"], 0);
        for view in [GitView::Branches, GitView::Log] {
            assert_eq!(
                read(&empty.0, view),
                Ok(GitRead {
                    view,
                    branch: Some("main".into()),
                    branches: vec![],
                    commits: vec![],
                    truncated: false,
                })
            );
        }

        let plain = Scratch::new("plain");
        let refused = read(&plain.0, GitView::Log).unwrap_err();
        assert!(refused.contains("not a git repository"), "{refused}");
        assert_eq!(
            read(&plain.0.join("gone"), GitView::Branches),
            Err("the session's folder is gone".to_string())
        );
    }
}
