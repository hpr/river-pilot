//! The programs a daemon that is gone had created but never let run.
//!
//! On Windows a child is created paused and runs only once it is in its Job
//! Object (`river_pilot_process`). A daemon killed in between leaves it paused
//! for good, holding the output it inherited open, so whoever reads that output
//! to its end waits forever. The daemon's supervisor outlives it and ends
//! them (`end_unstarted_children`).

#[cfg(windows)]
use std::{
    ffi::c_void,
    io,
    mem::offset_of,
    os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle},
    process::Child,
    ptr::{null, null_mut},
};

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{FILETIME, GetLastError, HANDLE},
    System::{
        Diagnostics::Debug::ReadProcessMemory,
        Diagnostics::ProcessSnapshotting::{
            PSS_CAPTURE_THREADS, PSS_PROCESS_INFORMATION, PSS_QUERY_PROCESS_INFORMATION,
            PSS_QUERY_THREAD_INFORMATION, PSS_THREAD_ENTRY, PSS_THREAD_INFORMATION,
            PSS_WALK_THREADS, PssCaptureSnapshot, PssFreeSnapshot, PssQuerySnapshot,
            PssWalkMarkerCreate, PssWalkMarkerFree, PssWalkSnapshot,
        },
        Threading::{
            GetCurrentProcess, OpenProcess, PEB, PROCESS_QUERY_INFORMATION, PROCESS_TERMINATE,
            PROCESS_VM_READ, TerminateProcess,
        },
    },
};

/// A process as Windows describes it.
#[derive(Clone, Copy, Debug)]
struct Seen {
    parent: u32,
    created: u64,
    /// Kernel-mode processor time in 100 ns units (logged only: a
    /// `CREATE_SUSPENDED` child's initial thread still runs kernel startup
    /// before suspending and can be charged a ~15 ms clock tick).
    #[expect(dead_code, reason = "included in Debug diagnostics only")]
    kernel_time: u64,
    /// User-mode processor time in 100 ns units (logged only: Windows can also
    /// charge a ~15.6 ms startup clock tick to user time on a `CREATE_SUSPENDED`
    /// child).
    #[expect(dead_code, reason = "included in Debug diagnostics only")]
    user_time: u64,
    threads: u32,
    /// How many times its first thread is suspended: 0 once it was let run,
    /// unless something paused it again.
    suspended: u16,
    /// Whether Windows began to load it, which comes before any code of its own.
    loading: bool,
}

/// Why a candidate child process was left alone rather than ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LeftAlone {
    Win32 { op: &'static str, code: u32 },
    ParentMismatch { actual: u32, expected: u32 },
    OlderThanParent { created: u64, parent_created: u64 },
    ThreadCount(u32),
    NotSuspended,
    AlreadyLoading,
}

impl LeftAlone {
    #[cfg(windows)]
    fn win32(op: &'static str, code: u32) -> Self {
        Self::Win32 { op, code }
    }
}

impl Seen {
    /// Checks whether `parent`, itself created at `parent_created`, created
    /// this process and never let it run.
    fn check(&self, parent: u32, parent_created: u64) -> Result<(), LeftAlone> {
        if self.parent != parent {
            return Err(LeftAlone::ParentMismatch {
                actual: self.parent,
                expected: parent,
            });
        }
        if self.created < parent_created {
            return Err(LeftAlone::OlderThanParent {
                created: self.created,
                parent_created,
            });
        }
        if self.threads != 1 {
            return Err(LeftAlone::ThreadCount(self.threads));
        }
        if self.suspended == 0 {
            return Err(LeftAlone::NotSuspended);
        }
        if self.loading {
            return Err(LeftAlone::AlreadyLoading);
        }
        Ok(())
    }

    /// Reads what Windows says of `process`, which goes on undisturbed.
    #[cfg(windows)]
    fn look(process: HANDLE) -> Result<Self, LeftAlone> {
        let time =
            |time: FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
        let mut all = PSS_PROCESS_INFORMATION::default();
        let mut threads = PSS_THREAD_INFORMATION::default();
        let mut first = PSS_THREAD_ENTRY::default();
        let (mut snapshot, mut marker) = (null_mut(), null_mut());
        let mut loader: *mut c_void = null_mut();
        let pss = |code, op| {
            if code == 0 {
                Ok(())
            } else {
                Err(LeftAlone::win32(op, code))
            }
        };
        // SAFETY: each buffer is as large as Windows is told, and what is
        // captured and created here is freed here.
        unsafe {
            pss(
                PssCaptureSnapshot(process, PSS_CAPTURE_THREADS, 0, &raw mut snapshot),
                "PssCaptureSnapshot",
            )?;
            let queried = (|| {
                pss(
                    PssQuerySnapshot(
                        snapshot,
                        PSS_QUERY_PROCESS_INFORMATION,
                        (&raw mut all).cast(),
                        size_of_val(&all) as u32,
                    ),
                    "PssQuerySnapshot(process)",
                )?;
                pss(
                    PssQuerySnapshot(
                        snapshot,
                        PSS_QUERY_THREAD_INFORMATION,
                        (&raw mut threads).cast(),
                        size_of_val(&threads) as u32,
                    ),
                    "PssQuerySnapshot(threads)",
                )?;
                pss(
                    PssWalkMarkerCreate(null(), &raw mut marker),
                    "PssWalkMarkerCreate",
                )?;
                pss(
                    PssWalkSnapshot(
                        snapshot,
                        PSS_WALK_THREADS,
                        marker,
                        (&raw mut first).cast(),
                        size_of_val(&first) as u32,
                    ),
                    "PssWalkSnapshot(threads)",
                )
            })();
            if !marker.is_null() {
                PssWalkMarkerFree(marker);
            }
            PssFreeSnapshot(GetCurrentProcess(), snapshot);
            queried?;
            // Null until its first thread starts loading the program.
            let at = all.PebBaseAddress.wrapping_byte_add(offset_of!(PEB, Ldr));
            let size = size_of_val(&loader);
            if ReadProcessMemory(process, at, (&raw mut loader).cast(), size, null_mut()) == 0 {
                return Err(LeftAlone::win32("ReadProcessMemory", GetLastError()));
            }
        }
        Ok(Self {
            parent: all.ParentProcessId,
            created: time(all.CreateTime),
            kernel_time: time(all.KernelTime),
            user_time: time(all.UserTime),
            threads: threads.ThreadsCaptured,
            suspended: first.SuspendCount,
            loading: !loader.is_null(),
        })
    }
}

/// Formats why a candidate child was left alone for debug and supervisor logs.
fn left_alone_line(pid: u32, reason: LeftAlone, seen: Option<Seen>) -> String {
    match seen {
        Some(seen) => format!("left daemon child {pid} alone: {reason:?} ({seen:?})"),
        None => format!("left daemon child {pid} alone: {reason:?}"),
    }
}

#[cfg(windows)]
pub(crate) struct Sweep {
    pub(crate) ended: usize,
    pub(crate) left_alone: Vec<String>,
}

/// Ends the children that `gone`, a process that has exited, had created but
/// never let run, and reports what was ended and why any other child was left
/// alone. No other process can have `gone`'s id while it is held.
#[cfg(windows)]
pub(crate) fn end_unstarted_children(gone: &Child) -> io::Result<Sweep> {
    let created = crate::owner::process_creation_time(gone.as_raw_handle())
        .ok_or_else(io::Error::last_os_error)?;
    let parents = crate::owner::windows_parents().ok_or_else(io::Error::last_os_error)?;
    let mut sweep = Sweep {
        ended: 0,
        left_alone: Vec::new(),
    };
    for (&pid, &parent) in &parents {
        if parent != gone.id() {
            continue;
        }
        match end_unstarted(pid, gone.id(), created) {
            Ok(()) => sweep.ended += 1,
            Err((reason, seen)) => {
                tracing::debug!(
                    pid,
                    parent = gone.id(),
                    ?reason,
                    ?seen,
                    "leaving daemon child alone"
                );
                sweep.left_alone.push(left_alone_line(pid, reason, seen));
            }
        }
    }
    Ok(sweep)
}

/// Ends the process `pid` if `parent`, itself created at `parent_created`,
/// created it and never let it run; otherwise returns why it was left alone.
#[cfg(windows)]
fn end_unstarted(
    pid: u32,
    parent: u32,
    parent_created: u64,
) -> Result<(), (LeftAlone, Option<Seen>)> {
    let rights = PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_TERMINATE;
    // SAFETY: a handle, owned here when there is one, on whichever process
    // has the id by now: the one looked at is the one ended.
    unsafe {
        let process = OpenProcess(rights, 0, pid);
        if process.is_null() {
            return Err((LeftAlone::win32("OpenProcess", GetLastError()), None));
        }
        let process = OwnedHandle::from_raw_handle(process);
        let seen = Seen::look(process.as_raw_handle()).map_err(|reason| (reason, None))?;
        seen.check(parent, parent_created)
            .map_err(|reason| (reason, Some(seen)))?;
        if TerminateProcess(process.as_raw_handle(), 1) == 0 {
            return Err((
                LeftAlone::win32("TerminateProcess", GetLastError()),
                Some(seen),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_paused_child_that_never_ran_counts() {
        let paused = Seen {
            parent: 7,
            created: 100,
            kernel_time: 0,
            user_time: 0,
            threads: 1,
            suspended: 1,
            loading: false,
        };
        assert_eq!(paused.check(7, 100), Ok(()));
        // A ~15.6 ms clock tick charged to kernel or user time during
        // `CREATE_SUSPENDED` startup does not mean the child was resumed.
        assert_eq!(
            Seen {
                kernel_time: 156_250,
                ..paused
            }
            .check(7, 100),
            Ok(())
        );
        assert_eq!(
            Seen {
                kernel_time: 156_250,
                user_time: 156_250,
                loading: false,
                ..paused
            }
            .check(7, 100),
            Ok(())
        );
        for (why, other, expected) in [
            (
                "another parent",
                Seen {
                    parent: 8,
                    ..paused
                },
                LeftAlone::ParentMismatch {
                    actual: 8,
                    expected: 7,
                },
            ),
            (
                "older than the parent",
                Seen {
                    created: 99,
                    ..paused
                },
                LeftAlone::OlderThanParent {
                    created: 99,
                    parent_created: 100,
                },
            ),
            (
                "two threads",
                Seen {
                    threads: 2,
                    ..paused
                },
                LeftAlone::ThreadCount(2),
            ),
            (
                "it was let run",
                Seen {
                    suspended: 0,
                    ..paused
                },
                LeftAlone::NotSuspended,
            ),
            (
                "it began to load",
                Seen {
                    loading: true,
                    ..paused
                },
                LeftAlone::AlreadyLoading,
            ),
        ] {
            assert_eq!(other.check(7, 100), Err(expected), "{why}");
        }
        let win32 = LeftAlone::Win32 {
            op: "PssCaptureSnapshot",
            code: 5,
        };
        let with_seen = left_alone_line(42, win32, Some(paused));
        assert!(
            with_seen.contains("PssCaptureSnapshot")
                && with_seen.contains("kernel_time: 0")
                && with_seen.contains("user_time: 0"),
            "{with_seen}"
        );
        let without_seen = left_alone_line(42, win32, None);
        assert!(
            without_seen.contains("PssCaptureSnapshot") && !without_seen.contains("Seen"),
            "{without_seen}"
        );
    }

    #[cfg(windows)]
    #[link(name = "ntdll", kind = "raw-dylib")]
    unsafe extern "system" {
        fn NtSuspendProcess(process: HANDLE) -> i32;
        fn NtResumeProcess(process: HANDLE) -> i32;
    }

    /// `ping`, paused before it ran.
    #[cfg(windows)]
    fn paused() -> Child {
        use std::os::windows::process::CommandExt as _;

        std::process::Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_SUSPENDED)
            .spawn()
            .unwrap()
    }

    /// Whether `end_unstarted` ends `child`, which is gone after this either way.
    #[cfg(windows)]
    fn is_ended(mut child: Child) -> bool {
        // SAFETY: always this process.
        let created = crate::owner::process_creation_time(unsafe { GetCurrentProcess() });
        let ended = end_unstarted(child.id(), std::process::id(), created.unwrap()).is_ok();
        child.kill().unwrap();
        child.wait().unwrap();
        ended
    }

    /// A program let run for a moment and paused again, before it has a second
    /// thread, is left alone.
    #[cfg(windows)]
    #[test]
    fn a_program_paused_again_is_left_alone() {
        assert!(is_ended(paused()), "one that never ran");
        let mut caught = false;
        for _ in 0..200 {
            let child = paused();
            let seen = loop {
                // SAFETY: `child` holds the handle open.
                unsafe {
                    NtResumeProcess(child.as_raw_handle());
                    std::thread::yield_now();
                    NtSuspendProcess(child.as_raw_handle());
                }
                let seen = Seen::look(child.as_raw_handle()).unwrap();
                if seen.loading {
                    break seen;
                }
            };
            assert!(!is_ended(child), "{seen:?}");
            if (seen.threads, seen.suspended) == (1, 1) {
                caught = true;
                break;
            }
        }
        assert!(caught, "none looked like one that never ran");
    }
}
