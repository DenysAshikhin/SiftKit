//! Puts itself in a new job with memory and process limits, then runs a program inside it.
//! The job handle is never shared, so the kernel ends everything in the job when this process ends.
use std::ffi::{c_void, OsString};
use std::io::{Error, Write};
use std::process::{exit, Command};

type Handle = *mut c_void;

#[repr(C)]
#[derive(Default)]
struct BasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
#[derive(Default)]
struct ExtendedLimitInformation {
    basic_limit_information: BasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn GetCurrentProcess() -> Handle;
}

const CONTAINMENT_FAILED: i32 = 125;
const EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
// KILL_ON_JOB_CLOSE | JOB_MEMORY | ACTIVE_PROCESS; BREAKAWAY_OK is never set.
const LIMIT_FLAGS: u32 = 0x2000 | 0x200 | 0x8;
const USAGE: &str = "usage: siftkit-agent-job --memory-gib <n> --processes <n> -- <program> [args...]";

struct Invocation {
    memory_gib: u32,
    processes: u32,
    program: OsString,
    args: Vec<OsString>,
}

fn fail(reason: &str) -> ! {
    let _ = writeln!(std::io::stderr(), "Command not run: it could not be contained. {reason}");
    exit(CONTAINMENT_FAILED);
}

fn parse_limit(flag: &str, name: Option<OsString>, value: Option<OsString>) -> Result<u32, String> {
    if name.as_ref().and_then(|name| name.to_str()) != Some(flag) {
        return Err(format!("expected {flag}; {USAGE}"));
    }
    value
        .as_ref()
        .and_then(|value| value.to_str())
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|limit| *limit >= 1)
        .ok_or_else(|| format!("{flag} needs a whole number of at least 1; {USAGE}"))
}

fn parse_invocation() -> Result<Invocation, String> {
    let mut args = std::env::args_os().skip(1);
    let memory_gib = parse_limit("--memory-gib", args.next(), args.next())?;
    let processes = parse_limit("--processes", args.next(), args.next())?;
    if args.next().as_ref().and_then(|separator| separator.to_str()) != Some("--") {
        return Err(format!("expected --; {USAGE}"));
    }
    let program = args.next().ok_or_else(|| format!("missing program; {USAGE}"))?;
    Ok(Invocation { memory_gib, processes, program, args: args.collect() })
}

fn enter_job(memory_gib: u32, processes: u32) -> Result<(), String> {
    let job_memory_limit = usize::try_from(u64::from(memory_gib) << 30).map_err(|error| error.to_string())?;
    let mut limits = ExtendedLimitInformation { job_memory_limit, ..Default::default() };
    limits.basic_limit_information.limit_flags = LIMIT_FLAGS;
    limits.basic_limit_information.active_process_limit = processes;
    let length = u32::try_from(std::mem::size_of::<ExtendedLimitInformation>()).map_err(|error| error.to_string())?;
    // SAFETY: plain Win32 calls; `limits` outlives the call and `length` is its exact size.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(Error::last_os_error().to_string());
        }
        let info: *const ExtendedLimitInformation = &limits;
        if SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION_CLASS, info.cast(), length) == 0 {
            return Err(Error::last_os_error().to_string());
        }
        if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            return Err(Error::last_os_error().to_string());
        }
    }
    Ok(())
}

fn main() {
    let invocation = parse_invocation().unwrap_or_else(|reason| fail(&reason));
    enter_job(invocation.memory_gib, invocation.processes).unwrap_or_else(|reason| fail(&reason));
    let status = Command::new(&invocation.program)
        .args(&invocation.args)
        .status()
        .unwrap_or_else(|error| fail(&format!("could not start {}: {error}", invocation.program.to_string_lossy())));
    exit(status.code().unwrap_or(1));
}
