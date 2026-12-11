use super::MARKER;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io,
};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
pub(super) struct Identity {
    pub(super) pid: u32,
    born: u64,
}

impl Identity {
    /// The kernel birth stamp, for a caller re-verifying a pid it recorded.
    pub(super) fn born(&self) -> u64 {
        self.born
    }
}

pub(super) struct Process {
    pub(super) identity: Identity,
    pub(super) sid: u32,
    parent: u32,
    tty: bool,
    zombie: bool,
}

/// Caches the host's process metadata for one ownership walk.
pub(super) fn snapshot() -> io::Result<HashMap<u32, Process>> {
    Ok(os::pids()?
        .into_iter()
        .filter_map(|pid| Some((pid, read(pid)?)))
        .collect())
}

/// Finds nested PTY leaders still joined by a verified parent chain.
pub(super) fn nested_ptys(
    table: &HashMap<u32, Process>,
    owned: &[Identity],
    sid: u32,
) -> Vec<Identity> {
    let roots: HashSet<_> = owned.iter().copied().collect();
    table
        .values()
        .filter(|p| p.tty && !p.zombie && p.sid != sid && p.sid == p.identity.pid)
        .filter(|p| descends_from(p, table, &roots, sid))
        .map(|p| p.identity)
        .collect()
}

/// Captures birth identities while the nested PTY still has its verified leader.
pub(super) fn nested_members(
    table: &HashMap<u32, Process>,
    root: Identity,
) -> Option<Vec<Identity>> {
    let members = table
        .values()
        .filter(|p| {
            p.sid == root.pid && p.identity.born >= root.born && matches(p.identity, root.pid)
        })
        .map(|p| p.identity)
        .collect();
    matches(root, root.pid).then_some(members)
}

fn descends_from<'a>(
    mut child: &'a Process,
    table: &'a HashMap<u32, Process>,
    roots: &HashSet<Identity>,
    sid: u32,
) -> bool {
    for _ in 0..128 {
        let Some(parent) = table.get(&child.parent) else {
            return false;
        };
        if parent.zombie || parent.identity.born > child.identity.born {
            return false;
        }
        if !read(child.identity.pid)
            .is_some_and(|p| p.identity == child.identity && p.parent == parent.identity.pid)
            || !matches(parent.identity, parent.sid)
        {
            return false;
        }
        if roots.contains(&parent.identity) {
            return true;
        }
        if parent.sid != sid
            && !table.get(&parent.sid).is_some_and(|leader| {
                leader.sid == parent.sid && leader.tty && matches(leader.identity, parent.sid)
            })
        {
            return false;
        }
        child = parent;
    }
    false
}

pub(super) struct Members {
    pub(super) identities: Vec<Identity>,
    pub(super) unreadable: bool,
}

pub(super) fn members(sid: u32) -> io::Result<Members> {
    let mut members = Members {
        identities: Vec::new(),
        unreadable: false,
    };
    for pid in os::pids()? {
        // SAFETY: getsid is a read-only query for this PID.
        if unsafe { libc::getsid(pid as libc::pid_t) } != sid as libc::pid_t {
            continue;
        }
        match read(pid) {
            Some(p) if p.sid == sid && !p.zombie => members.identities.push(p.identity),
            Some(_) => {}
            None => members.unreadable = true,
        }
    }
    Ok(members)
}

pub(super) fn occupied_sessions() -> io::Result<HashSet<u32>> {
    let mut occupied = HashSet::new();
    for pid in os::pids()?.into_iter().filter(|&pid| pid != 0) {
        // SAFETY: getsid is a read-only query for this PID.
        let sid = unsafe { libc::getsid(pid as libc::pid_t) };
        if sid >= 0 {
            occupied.insert(sid as u32);
        } else {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        }
    }
    Ok(occupied)
}

pub(super) fn boot() -> io::Result<String> {
    os::boot()
}

pub(super) fn read(pid: u32) -> Option<Process> {
    os::read(pid)
}

pub(super) fn has_marker(p: Identity, sid: u32, token: &str) -> bool {
    let expected = format!("{MARKER}={token}");
    os::has_env(p.pid, expected.as_bytes()) && matches(p, sid)
}

fn matches(p: Identity, sid: u32) -> bool {
    read(p.pid)
        .is_some_and(|current| current.identity == p && current.sid == sid && !current.zombie)
}

pub(super) fn signal(p: Identity, sid: u32, how: i32) -> bool {
    if p.pid == 0 || p.pid == std::process::id() {
        return false;
    }
    os::signal(p, sid, how)
}

/// Signals the process `pid` only if it is still the one `born` describes,
/// with the identity check inside the signal path itself (audit token on
/// macOS, pidfd on Linux) rather than a caller-side check-then-kill race.
pub(super) fn signal_birth(pid: u32, born: u64, how: i32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    let Some(p) = read(pid) else { return false };
    p.identity.born == born && signal(p.identity, p.sid, how)
}

/// Whether this host can signal a descendant by its kernel identity.
pub(super) fn scoped_signals_available() -> bool {
    #[cfg(target_os = "macos")]
    return os::audit_signal().is_some();
    #[cfg(target_os = "linux")]
    true
}

#[cfg(target_os = "macos")]
mod os {
    use super::*;
    use std::mem::{size_of, MaybeUninit};

    unsafe extern "C" {
        fn proc_listallpids(buffer: *mut libc::c_void, bytes: libc::c_int) -> libc::c_int;
        fn task_name_for_pid(
            task: libc::mach_port_t,
            pid: libc::pid_t,
            port: *mut libc::mach_port_t,
        ) -> libc::kern_return_t;
        fn mach_port_deallocate(
            task: libc::mach_port_t,
            port: libc::mach_port_t,
        ) -> libc::kern_return_t;
    }

    pub(super) fn boot() -> io::Result<String> {
        let mut stamp = [0u8; 64];
        let mut size = stamp.len();
        // SAFETY: sysctl writes at most the supplied buffer size.
        let rc = unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
                stamp.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc < 0 {
            return Err(io::Error::last_os_error());
        }
        let stamp = std::ffi::CStr::from_bytes_until_nul(&stamp)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        Ok(stamp.to_string_lossy().into_owned())
    }

    pub(super) fn pids() -> io::Result<Vec<u32>> {
        // SAFETY: a null buffer asks for an approximate count.
        let count = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = vec![0u32; count as usize + 128];
        for _ in 0..3 {
            // SAFETY: the size is the number of writable bytes in the vector.
            let n = unsafe {
                proc_listallpids(
                    buffer.as_mut_ptr().cast(),
                    (buffer.len() * size_of::<u32>()) as i32,
                )
            };
            if n <= 0 {
                return Err(io::Error::last_os_error());
            }
            if (n as usize) < buffer.len() {
                buffer.truncate(n as usize);
                return Ok(buffer);
            }
            buffer.resize(buffer.len() * 2, 0);
        }
        Err(io::Error::other("process list grew while reading it"))
    }

    pub(super) fn read(pid: u32) -> Option<Process> {
        let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let size = size_of::<libc::proc_bsdinfo>() as i32;
        // SAFETY: proc_pidinfo receives the actual size of the out buffer.
        let n = unsafe {
            libc::proc_pidinfo(
                pid as i32,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        if n != size {
            return None;
        }
        // SAFETY: proc_pidinfo filled the buffer. The other calls read scalar IDs.
        let (info, sid, uid) = unsafe {
            (
                info.assume_init(),
                libc::getsid(pid as i32),
                libc::geteuid(),
            )
        };
        if sid <= 0 || info.pbi_pid != pid || info.pbi_uid != uid {
            return None;
        }
        Some(Process {
            identity: Identity {
                pid,
                born: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
            },
            sid: sid as u32,
            parent: info.pbi_ppid,
            tty: info.pbi_flags & 0x80 != 0, // PROC_FLAG_CONTROLT
            zombie: info.pbi_status == 5,    // SZOMB in sys/proc.h
        })
    }

    pub(super) fn has_env(pid: u32, expected: &[u8]) -> bool {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as i32];
        let mut size = 0;
        // SAFETY: a null out buffer asks for the size, capped below.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                3,
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || !(size_of::<i32>()..=2 * 1024 * 1024).contains(&size) {
            return false;
        }
        let mut data = vec![0u8; size];
        // SAFETY: the out buffer has size bytes and sysctl takes that limit.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                3,
                data.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        rc == 0 && size <= data.len() && env_in_args(&data[..size], expected)
    }

    fn env_in_args(data: &[u8], expected: &[u8]) -> bool {
        let Some(argc) = data
            .get(..4)
            .and_then(|n| n.try_into().ok())
            .map(i32::from_ne_bytes)
        else {
            return false;
        };
        if argc <= 0 {
            return false;
        }
        let Some(program_end) = data[4..].iter().position(|&b| b == 0) else {
            return false;
        };
        let args_and_env = &data[4 + program_end..];
        let Some(first_arg) = args_and_env.iter().position(|&b| b != 0) else {
            return false;
        };
        let mut args = args_and_env[first_arg..].split(|&b| b == 0);
        args.nth(argc as usize - 1).is_some()
            && args
                .take_while(|entry| !entry.is_empty())
                .any(|entry| entry == expected)
    }

    // Darwin's audit token carries the kernel's PID generation across exec/exit races.
    type AuditToken = [u32; 8];
    type SignalWithToken = unsafe extern "C" fn(*mut AuditToken, libc::c_int) -> libc::c_int;

    fn audit_token(pid: u32) -> Option<AuditToken> {
        let mut port = 0;
        let mut token = [0; 8];
        let mut size = token.len() as u32;
        // SAFETY: the returned name port grants metadata access. Release it after the query.
        #[allow(deprecated)]
        unsafe {
            let task = libc::mach_task_self();
            if task_name_for_pid(task, pid as libc::pid_t, &mut port) != 0 || port == 0 {
                return None;
            }
            let result = libc::task_info(port, 15, token.as_mut_ptr().cast(), &mut size); // TASK_AUDIT_TOKEN
            mach_port_deallocate(task, port);
            (result == 0 && size as usize == token.len() && token[5] == pid).then_some(token)
        }
    }

    pub(super) fn audit_signal() -> Option<SignalWithToken> {
        static SIGNAL: std::sync::OnceLock<Option<SignalWithToken>> = std::sync::OnceLock::new();
        *SIGNAL.get_or_init(|| {
            // SAFETY: declared by libproc.h. An absent symbol means this OS cannot bind the signal.
            let symbol =
                unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"proc_signal_with_audittoken".as_ptr()) };
            (!symbol.is_null()).then(|| unsafe {
                std::mem::transmute::<*mut libc::c_void, SignalWithToken>(symbol)
            })
        })
    }

    fn signal_with_token(token: &mut AuditToken, how: i32) -> bool {
        // SAFETY: the kernel checks the token's PID generation before delivering the signal.
        audit_signal().is_some_and(|send| unsafe { send(token, how) == 0 })
    }

    pub(super) fn signal(p: Identity, sid: u32, how: i32) -> bool {
        let Some(mut token) = audit_token(p.pid) else {
            return false;
        };
        matches(p, sid) && signal_with_token(&mut token, how)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{os::unix::process::ExitStatusExt, process::Command};

        #[test]
        fn stale_audit_token_cannot_signal_a_live_pid() {
            if audit_signal().is_none() {
                return;
            }
            let mut child = Command::new("/bin/sleep").arg("2").spawn().unwrap();
            let mut token = audit_token(child.id()).unwrap();
            let mut stale = token;
            stale[7] = stale[7].wrapping_add(1);
            let rejected = !signal_with_token(&mut stale, libc::SIGTERM);
            let alive = child.try_wait().unwrap().is_none();
            let delivered = signal_with_token(&mut token, libc::SIGTERM);
            let status = child.wait().unwrap();
            assert!(rejected && alive && delivered);
            assert_eq!(status.signal(), Some(libc::SIGTERM));
        }
    }
}

#[cfg(target_os = "linux")]
mod os {
    use super::*;
    use std::{fs, os::unix::fs::MetadataExt};

    pub(super) fn boot() -> io::Result<String> {
        Ok(fs::read_to_string("/proc/sys/kernel/random/boot_id")?
            .trim()
            .to_string())
    }

    pub(super) fn pids() -> io::Result<Vec<u32>> {
        Ok(fs::read_dir("/proc")?
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
            .collect())
    }

    pub(super) fn read(pid: u32) -> Option<Process> {
        let dir = format!("/proc/{pid}");
        // SAFETY: read the effective user of this process.
        if fs::metadata(&dir).ok()?.uid() != unsafe { libc::geteuid() } {
            return None;
        }
        let stat = fs::read_to_string(format!("{dir}/stat")).ok()?;
        let (_, fields) = stat.rsplit_once(')')?;
        let mut fields = fields.split_whitespace();
        let zombie = matches!(fields.next()?, "Z" | "X");
        let parent = fields.next()?.parse().ok()?;
        let sid = fields.nth(1)?.parse().ok()?;
        let tty = fields.next()?.parse::<i32>().ok()? != 0;
        let born = fields.nth(14)?.parse().ok()?;
        Some(Process {
            identity: Identity { pid, born },
            sid,
            parent,
            tty,
            zombie,
        })
    }

    pub(super) fn has_env(pid: u32, expected: &[u8]) -> bool {
        fs::read(format!("/proc/{pid}/environ"))
            .is_ok_and(|data| data.split(|&b| b == 0).any(|entry| entry == expected))
    }

    pub(super) fn signal(p: Identity, sid: u32, how: i32) -> bool {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

        // SAFETY: pidfd_open receives a scalar PID and no flags.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, p.pid as libc::pid_t, 0u32) };
        if fd < 0 {
            return false;
        }
        // SAFETY: successful pidfd_open transfers ownership of the descriptor.
        let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
        matches(p, sid) && {
            // SAFETY: send to this particular process, even if its PID is reused.
            (unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    fd.as_raw_fd(),
                    how,
                    std::ptr::null::<libc::siginfo_t>(),
                    0u32,
                )
            }) == 0
        }
    }
}
