use super::MARKER;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, io};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
pub(super) struct Identity {
    pub(super) pid: u32,
    born: u64,
}

pub(super) struct Process {
    pub(super) identity: Identity,
    pub(super) sid: u32,
    zombie: bool,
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

pub(super) fn signal(p: Identity, sid: u32, how: i32) {
    if p.pid == 0 || p.pid == std::process::id() {
        return;
    }
    os::signal(p, sid, how);
}

#[cfg(target_os = "macos")]
mod os {
    use super::*;
    use std::mem::{size_of, MaybeUninit};

    unsafe extern "C" {
        fn proc_listallpids(buffer: *mut libc::c_void, bytes: libc::c_int) -> libc::c_int;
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
            zombie: info.pbi_status == 5, // SZOMB in sys/proc.h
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

    pub(super) fn signal(p: Identity, sid: u32, how: i32) {
        if matches(p, sid) {
            // SAFETY: immediately revalidated the PID and limited the signal to it.
            unsafe { libc::kill(p.pid as i32, how) };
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
        let sid = fields.nth(2)?.parse().ok()?;
        let born = fields.nth(15)?.parse().ok()?;
        Some(Process {
            identity: Identity { pid, born },
            sid,
            zombie,
        })
    }

    pub(super) fn has_env(pid: u32, expected: &[u8]) -> bool {
        fs::read(format!("/proc/{pid}/environ"))
            .is_ok_and(|data| data.split(|&b| b == 0).any(|entry| entry == expected))
    }

    pub(super) fn signal(p: Identity, sid: u32, how: i32) {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

        // SAFETY: pidfd_open receives a scalar PID and no flags.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, p.pid as libc::pid_t, 0u32) };
        if fd < 0 {
            return;
        }
        // SAFETY: successful pidfd_open transfers ownership of the descriptor.
        let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
        if matches(p, sid) {
            // SAFETY: send to this particular process, even if its PID is reused.
            unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    fd.as_raw_fd(),
                    how,
                    std::ptr::null::<libc::siginfo_t>(),
                    0u32,
                )
            };
        }
    }
}
