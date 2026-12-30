// Windows job object around a test command: catches the command and everything it starts, so that nothing
// keeps running unnoticed after the test.
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::os::windows::io::AsRawHandle;
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM};
use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Threading::{
    OpenProcess, TerminateProcess, PROCESS_QUERY_INFORMATION, PROCESS_TERMINATE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible};

/// Spawn the command with this flag and pass it to `Job::start`: it must not start anything before it is in the job.
pub const CREATE_SUSPENDED: u32 = 0x0000_0004;
const MAX_PROCESSES: usize = 1024;

#[link(name = "ntdll")]
extern "system" {
    fn NtResumeProcess(process: HANDLE) -> i32;
}

pub struct Job {
    handle: HANDLE,
    stopped: AtomicBool,
}

// The handle is only passed to thread-safe Windows calls.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    /// Windows kills the processes in the job when the last handle closes, also if the service crashes.
    pub fn new() -> Result<Job, String> {
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(last_error());
        }
        let job = Job { handle, stopped: AtomicBool::new(false) };
        if !job.kill_on_close(true) {
            return Err(last_error());
        }
        Ok(job)
    }

    fn kill_on_close(&self, on: bool) -> bool {
        unsafe {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = if on { JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } else { 0 };
            SetInformationJobObject(
                self.handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of_val(&info) as u32,
            ) != 0
        }
    }

    /// Puts a child spawned with CREATE_SUSPENDED into the job and lets it run.
    pub fn start(&self, child: &mut Child) -> Result<(), String> {
        let process = child.as_raw_handle() as HANDLE;
        if unsafe { AssignProcessToJobObject(self.handle, process) } == 0 {
            let err = last_error();
            let _ = child.kill();
            return Err(err);
        }
        if self.stopped() {
            self.stop();   // stopped before the command was in the job
            return Ok(());
        }
        unsafe { NtResumeProcess(process) };
        Ok(())
    }

    pub fn stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    /// Ends everything in the job.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        unsafe { TerminateJobObject(self.handle, 1) };
    }

    /// Ends everything that runs in the background. Programs with a window on the screen (and their helper
    /// processes) stay: the user sees them and may have unsaved work in them.
    pub fn stop_background(&self) {
        let pids = self.pids();
        let windows = pids_with_window();
        let parents = parents();
        let visible = |pid: u32| {
            let mut pid = pid;
            for _ in 0..pids.len() {
                if windows.contains(&pid) {
                    return true;
                }
                match parents.get(&pid) {
                    Some(parent) if pids.contains(parent) => pid = *parent,
                    _ => return false,
                }
            }
            false
        };
        let (keep, end): (Vec<u32>, Vec<u32>) = pids.iter().copied().partition(|pid| visible(*pid));
        if keep.is_empty() {
            return self.stop();
        }
        self.stopped.store(true, Ordering::SeqCst);
        self.kill_on_close(false);
        for pid in end {
            unsafe {
                let process = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_INFORMATION, 0, pid);
                if process.is_null() {
                    continue;
                }
                // the pid may belong to another program by now
                let mut ours = 0;
                if IsProcessInJob(process, self.handle, &mut ours) != 0 && ours != 0 {
                    TerminateProcess(process, 1);
                }
                CloseHandle(process);
            }
        }
    }

    fn pids(&self) -> Vec<u32> {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: two u32 counters, then one usize per process
        let header = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) / std::mem::size_of::<usize>();
        let mut buf = vec![0usize; header + MAX_PROCESSES];
        unsafe {
            QueryInformationJobObject(
                self.handle,
                JobObjectBasicProcessIdList,
                buf.as_mut_ptr() as *mut c_void,
                std::mem::size_of_val(&buf[..]) as u32,
                std::ptr::null_mut(),
            );
            let count = (*(buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST)).NumberOfProcessIdsInList as usize;
            buf[header..].iter().take(count).map(|pid| *pid as u32).collect()
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.handle) };
    }
}

fn last_error() -> String {
    std::io::Error::last_os_error().to_string()
}

fn pids_with_window() -> HashSet<u32> {
    unsafe extern "system" fn add(window: HWND, pids: LPARAM) -> i32 {
        if IsWindowVisible(window) != 0 {
            let mut pid = 0;
            GetWindowThreadProcessId(window, &mut pid);
            (*(pids as *mut HashSet<u32>)).insert(pid);
        }
        1
    }
    let mut pids = HashSet::new();
    unsafe { EnumWindows(Some(add), &mut pids as *mut HashSet<u32> as LPARAM) };
    pids
}

/// pid -> parent pid of every process.
fn parents() -> HashMap<u32, u32> {
    let mut parents = HashMap::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return parents;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    parents
}
