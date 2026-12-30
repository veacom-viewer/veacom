//! The system's archive reader (system_archive.rs), confined from before its first instruction: no network, no window
//! manager, and of the files and registry keys only those Windows grants every less privileged AppContainer, and its
//! own.
//!
//! Windows creates the reader suspended and already inside its job (PROC_THREAD_ATTRIBUTE_JOB_LIST), in an AppContainer
//! of its own, with its calls into the window manager turned off, and with no handle of the engine's but the three it
//! is given (PROC_THREAD_ATTRIBUTE_HANDLE_LIST). Its first thread runs only once Windows says the reader is in that job.
//!
//! - The AppContainer (AppContainer isolation, in the Windows security documentation) has no capability, so the reader
//!   has no network, file shares included. It is a less privileged one, outside ALL APPLICATION PACKAGES: of the files
//!   and registry keys it opens only those granted to all restricted application packages, by default the Windows and
//!   Program Files folders and parts of the machine's registry, and its own profile's folder and registry key, which it
//!   may also write until it ends. None of the user's files, registry or folders is granted to it, nor any folder that
//!   lets the Users group in, as a new drive's do by default. Volumes without access lists (FAT, exFAT, discs) were not
//!   checked. It runs at low integrity, made from a token that holds no privilege but bypassing traverse checking.
//! - It makes no call into the window manager or its graphics (win32k): Windows refuses them all, from its start
//!   (PROCESS_CREATION_MITIGATION_POLICY_WIN32K_SYSTEM_CALL_DISABLE_ALWAYS_ON). It opens no desktop, so it reads no
//!   screen. The user's desktop lets all restricted application packages read it, and from a desktop of its own the
//!   reader could still open the user's. The system's reader makes no such call to read an archive.
//! - The job ends the reader with the engine, lets it start no program, shows no error window for it, keeps it from
//!   other programs' windows, the clipboard, other desktops and the computer's settings, and bounds its memory.
//! - It starts with no console, so no console host runs beside it.
//!
//! Windows keeps an AppContainer's profile in the user's registry and local application data. The reader's is made for
//! it and removed once it has ended. A marker, which the engine holds open while the profile lives, lets the next
//! engine to start remove a profile left behind by an engine that stopped abruptly (remove_left_profiles).

use std::{
    ffi::OsStr,
    fs::{self, File},
    io, iter,
    marker::PhantomData,
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{HANDLE, HANDLE_FLAG_INHERIT, S_OK, SetHandleInformation, WAIT_OBJECT_0},
    Security::{
        CopySid, CreateRestrictedToken, DISABLE_MAX_PRIVILEGE, FreeSid,
        Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile},
        PSID, SECURITY_CAPABILITIES, SECURITY_MAX_SID_SIZE, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE,
        TOKEN_QUERY,
    },
    Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
    System::{
        JobObjects::{
            CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
            JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_UILIMIT, JOB_OBJECT_UILIMIT_DESKTOP,
            JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS,
            JOB_OBJECT_UILIMIT_GLOBALATOMS, JOB_OBJECT_UILIMIT_HANDLES,
            JOB_OBJECT_UILIMIT_READCLIPBOARD, JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
            JOB_OBJECT_UILIMIT_WRITECLIPBOARD, JOBOBJECT_BASIC_UI_RESTRICTIONS,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicUIRestrictions,
            JobObjectExtendedLimitInformation, SetInformationJobObject,
        },
        Pipes::CreatePipe,
        Threading::{
            CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, DETACHED_PROCESS,
            DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
            GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList, OpenProcessToken,
            PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
            PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
            TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
        },
    },
};

/// The memory the reader may take: RAR's own dictionary is at most a quarter of this in common archives.
const MEMORY: usize = 1 << 30;
/// The job's limits: it ends what is in it when its last handle closes (the engine's, with the engine), holds one
/// process, bounds that process's memory and shows no error window for it.
const LIMITS: JOB_OBJECT_LIMIT = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
    | JOB_OBJECT_LIMIT_PROCESS_MEMORY
    | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
/// What the job keeps from the reader: other programs' windows and handles, global atoms, the clipboard, other
/// desktops, the display's and the computer's settings, and logging off or shutting down.
const SCREEN: JOB_OBJECT_UILIMIT = JOB_OBJECT_UILIMIT_DESKTOP
    | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
    | JOB_OBJECT_UILIMIT_EXITWINDOWS
    | JOB_OBJECT_UILIMIT_GLOBALATOMS
    | JOB_OBJECT_UILIMIT_HANDLES
    | JOB_OBJECT_UILIMIT_READCLIPBOARD
    | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
    | JOB_OBJECT_UILIMIT_WRITECLIPBOARD;
/// PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT (winbase.h): the AppContainer is a less privileged one.
const LESS_PRIVILEGED: u32 = 1;
/// PROCESS_CREATION_MITIGATION_POLICY_WIN32K_SYSTEM_CALL_DISABLE_ALWAYS_ON (winbase.h): Windows refuses the reader every
/// call into the window manager and its graphics.
const NO_WINDOW_MANAGER: u64 = 1 << 28;
/// How every reader's profile is named: this, then 24 random hexadecimal digits.
const PROFILE: &str = "VEAcom.ArchiveReader.";
/// How long a reader that has been ended is waited for before its profile goes, in ms.
const ENDING: u32 = 5_000;

/// The reader's process, its job and its profile. Dropped, it ends the reader, then removes its profile.
pub(crate) struct Reader {
    process: OwnedHandle,
    thread: OwnedHandle,
    /// The engine's handle to the job, the only one: the job ends the reader when it closes.
    job: OwnedHandle,
    #[allow(
        dead_code,
        reason = "held until the reader has ended, then removed when dropped"
    )]
    profile: Profile,
}

impl Reader {
    /// Lets the reader run, once Windows says it is in its job. Until then not one of its instructions has run.
    pub(crate) fn start(&self) -> io::Result<()> {
        let mut inside = 0;
        // SAFETY: both handles are open, and `inside` is the BOOL the call writes.
        let confined = unsafe {
            IsProcessInJob(
                self.process.as_raw_handle(),
                self.job.as_raw_handle(),
                &mut inside,
            )
        } != 0
            && inside != 0;
        // A thread created suspended has been suspended once, and by nothing else.
        // SAFETY: the thread's handle is open.
        if !confined || unsafe { ResumeThread(self.thread.as_raw_handle()) } != 1 {
            self.end();
            return Err(io::Error::other("The archive reader is not confined"));
        }
        Ok(())
    }

    /// Ends the reader. It may have ended already, which is all a failure here says.
    pub(crate) fn end(&self) {
        // SAFETY: the process's handle is open.
        unsafe { TerminateProcess(self.process.as_raw_handle(), 1) };
    }

    /// Waits for the reader to end, and gives its exit code; None where Windows cannot say.
    pub(crate) fn wait(&self) -> Option<u32> {
        let mut code = 0;
        // SAFETY: the process's handle is open, and `code` is the u32 the call writes.
        let ended = unsafe {
            WaitForSingleObject(self.process.as_raw_handle(), INFINITE) == WAIT_OBJECT_0
                && GetExitCodeProcess(self.process.as_raw_handle(), &mut code) != 0
        };
        ended.then_some(code)
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        // The fields drop after this, in their order: the job, then the profile, both once the reader has ended.
        self.end();
        // SAFETY: the process's handle is open.
        unsafe { WaitForSingleObject(self.process.as_raw_handle(), ENDING) };
    }
}

/// Creates the reader suspended, in its job and AppContainer and with no window manager, with `input` as its standard
/// input and the other two as its standard output and error, which are all it inherits. The engine's copies of the
/// three close on return.
pub(crate) fn create(
    program: &Path,
    args: &[&str],
    input: File,
    output: OwnedHandle,
    errors: OwnedHandle,
) -> io::Result<Reader> {
    let folder = program
        .parent()
        .ok_or_else(|| io::Error::other("The archive reader has no folder"))?;
    let environment = environment()?;
    let profile = Profile::new()?;
    let job = job()?;
    let token = token(&own_token()?)?;
    let given: [HANDLE; 3] = [
        input.as_raw_handle(),
        output.as_raw_handle(),
        errors.as_raw_handle(),
    ];
    // The list of handles to inherit takes only inheritable ones. No other handle of the engine's is inherited, and
    // the engine starts no other program that could take these.
    for handle in given {
        // SAFETY: each handle is open, owned by the arguments above.
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    let jobs = [job.as_raw_handle()];
    // No capability: no network, no library, no device.
    let container = [SECURITY_CAPABILITIES {
        AppContainerSid: profile.container.sid(),
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    }];
    let less_privileged = [LESS_PRIVILEGED];
    let no_window_manager = [NO_WINDOW_MANAGER];
    let mut attributes = Attributes::new(5)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &given)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &container)?;
    attributes.set(
        PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
        &less_privileged,
    )?;
    attributes.set(PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, &no_window_manager)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
        startup.StartupInfo.hStdError,
    ] = given;
    startup.lpAttributeList = attributes.list();
    let (application, mut line, folder) = (
        wide(program.as_os_str()),
        command_line(program, args),
        wide(folder.as_os_str()),
    );
    let mut created = PROCESS_INFORMATION::default();
    // SAFETY: the strings are NUL-terminated, the environment ends with its empty string, the startup information is
    // whole and its list holds values that live through the call, and the token is open for assigning.
    let made = unsafe {
        CreateProcessAsUserW(
            token.as_raw_handle(),
            application.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED
                | DETACHED_PROCESS
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT,
            environment.as_ptr().cast(),
            folder.as_ptr(),
            (&raw const startup).cast(),
            &mut created,
        )
    };
    if made == 0 {
        return Err(io::Error::last_os_error());
    }
    drop(attributes);
    // SAFETY: Windows opened both handles for the engine, which owns them from here.
    let (process, thread) = unsafe {
        (
            OwnedHandle::from_raw_handle(created.hProcess),
            OwnedHandle::from_raw_handle(created.hThread),
        )
    };
    Ok(Reader {
        process,
        thread,
        job,
        profile,
    })
}

/// A pipe whose buffer holds `bytes`; Windows' own default holds a few KiB.
pub(crate) fn pipe(bytes: u32) -> io::Result<(io::PipeReader, io::PipeWriter)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    // SAFETY: `read` and `write` receive handles the engine owns; with no attributes neither is inheritable.
    if unsafe { CreatePipe(&mut read, &mut write, null(), bytes) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: Windows opened both handles for the engine, which owns them from here.
    let (read, write) = unsafe {
        (
            OwnedHandle::from_raw_handle(read),
            OwnedHandle::from_raw_handle(write),
        )
    };
    Ok((read.into(), write.into()))
}

/// Removes the profiles of readers whose engine stopped before they ended: those whose marker no engine holds open.
/// Gives how many it removed. A marker it cannot read or remove is left for the next start.
pub fn remove_left_profiles() -> io::Result<usize> {
    let entries = match fs::read_dir(markers()?) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let Some(name) = entry
            .file_name()
            .to_str()
            .filter(|name| is_profile(name))
            .map(str::to_owned)
        else {
            continue;
        };
        // An engine holds the marker of a profile in use, and it cannot be opened.
        let Ok(marker) = File::options()
            .read(true)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(entry.path())
        else {
            continue;
        };
        let name = wide(OsStr::new(&name));
        // SAFETY: the name is NUL-terminated. Windows reports a profile that is not there as removed.
        if unsafe { DeleteAppContainerProfile(name.as_ptr()) } == S_OK {
            removed += 1;
            drop(marker);
            // An engine starting at the same moment may have opened the marker since; it removes it then.
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(removed)
}

/// Where the markers of live profiles are: one file for each, named as its profile. They are kept in the local
/// application data folder, which a clean-up of temporary files leaves alone: a marker removed there would leave its
/// profile for good.
fn markers() -> io::Result<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| io::Error::other("LOCALAPPDATA is not set"))?;
    Ok(PathBuf::from(local)
        .join("VEAcom")
        .join("archive-reader-profiles"))
}

/// Whether `name` is a reader's profile's: no other AppContainer profile is ever removed.
fn is_profile(name: &str) -> bool {
    name.strip_prefix(PROFILE)
        .is_some_and(|rest| rest.len() == 24 && rest.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// One reader's AppContainer profile, made for it and removed when dropped.
struct Profile {
    name: Vec<u16>,
    /// The AppContainer's SID.
    container: Sid,
    /// The profile's marker, open, and so locked, as long as the profile lives.
    marker: Option<File>,
    path: PathBuf,
}

impl Profile {
    fn new() -> io::Result<Self> {
        let folder = markers()?;
        fs::create_dir_all(&folder)?;
        let name = format!(
            "{PROFILE}{}",
            crate::random::hex(&crate::random::bytes::<12>())
        );
        let path = folder.join(&name);
        // The marker comes first and stays open while the profile lives: an engine that stops abruptly leaves it for
        // the next engine to find.
        let marker = File::options()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(&path)?;
        let (name, description) = (
            wide(OsStr::new(&name)),
            wide(OsStr::new("Reads one RAR archive for VEAcom")),
        );
        let mut sid = null_mut();
        // SAFETY: the strings are NUL-terminated, there is no capability, and `sid` receives a SID freed when dropped.
        let made = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                description.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if made != S_OK {
            drop(marker);
            // No profile was made: its marker stands for nothing, and a marker left here is removed at the next start.
            let _ = fs::remove_file(&path);
            return Err(io::Error::other(format!(
                "The archive reader's profile could not be made ({made:#x})"
            )));
        }
        let mut profile = Self {
            name,
            container: Sid::empty(),
            marker: Some(marker),
            path,
        };
        // SAFETY: the SID came from CreateAppContainerProfile; it is copied into storage that holds any SID, then freed
        // once.
        let failure = unsafe {
            let copied = CopySid(
                SECURITY_MAX_SID_SIZE,
                profile.container.0.as_mut_ptr().cast(),
                sid,
            );
            let failure = (copied == 0).then(io::Error::last_os_error);
            FreeSid(sid);
            failure
        };
        match failure {
            // Dropping the profile removes it again.
            Some(error) => Err(error),
            None => Ok(profile),
        }
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        // SAFETY: the name is NUL-terminated.
        let removed = unsafe { DeleteAppContainerProfile(self.name.as_ptr()) };
        drop(self.marker.take());
        if removed == S_OK {
            // The profile is gone, and so is what its marker stood for. A marker that stays is removed at the next
            // start, which finds no profile behind it.
            let _ = fs::remove_file(&self.path);
        } else {
            eprintln!(
                "A RAR reader's profile could not be removed ({removed:#x}); the next start removes it"
            );
        }
    }
}

/// The reader's job, its limits set.
fn job() -> io::Result<OwnedHandle> {
    // SAFETY: the job's handle is checked and owned at once.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the job's handle was just created, and nothing else owns it.
    let job = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = LIMITS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    limits.ProcessMemoryLimit = MEMORY;
    let screen = JOBOBJECT_BASIC_UI_RESTRICTIONS {
        UIRestrictionsClass: SCREEN,
    };
    // SAFETY: each structure is passed with its own size, and the job's handle is open.
    let set = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ) != 0
            && SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicUIRestrictions,
                (&raw const screen).cast(),
                size_of_val(&screen) as u32,
            ) != 0
    };
    if !set {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

/// The engine's own token, open for making the reader's from it.
fn own_token() -> io::Result<OwnedHandle> {
    let mut own = null_mut();
    // SAFETY: the pseudo-handle of this process needs no closing, and `own` receives a handle the engine owns.
    if unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY,
            &mut own,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the token's handle was just opened, and nothing else owns it.
    Ok(unsafe { OwnedHandle::from_raw_handle(own) })
}

/// The token the reader's AppContainer is made from: the engine's, with no privilege but bypassing traverse checking.
fn token(own: &OwnedHandle) -> io::Result<OwnedHandle> {
    let mut token = null_mut();
    // SAFETY: the engine's token is open for duplicating, and `token` receives a handle the engine owns.
    if unsafe {
        CreateRestrictedToken(
            own.as_raw_handle(),
            DISABLE_MAX_PRIVILEGE,
            0,
            null(),
            0,
            null(),
            0,
            null(),
            &mut token,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the token's handle was just created, and nothing else owns it.
    Ok(unsafe { OwnedHandle::from_raw_handle(token) })
}

/// A SID, in storage of the largest size.
struct Sid([usize; (SECURITY_MAX_SID_SIZE as usize).div_ceil(size_of::<usize>())]);

impl Sid {
    fn empty() -> Self {
        Self([0; (SECURITY_MAX_SID_SIZE as usize).div_ceil(size_of::<usize>())])
    }

    fn sid(&self) -> PSID {
        self.0.as_ptr().cast_mut().cast()
    }
}

/// Attributes for creating a process, each pointing at a value that lives as long as `'a`. Deleted when dropped.
struct Attributes<'a>(Vec<usize>, PhantomData<&'a ()>);

impl<'a> Attributes<'a> {
    fn new(count: u32) -> io::Result<Self> {
        let mut size = 0;
        // SAFETY: with no list the call only says how large one must be.
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        // SAFETY: the storage holds at least `size` bytes.
        if unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut size)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(storage, PhantomData))
    }

    fn set<T>(&mut self, attribute: u32, value: &'a [T]) -> io::Result<()> {
        // SAFETY: the list was initialised above, and the value is passed with its size and outlives the list.
        if unsafe {
            UpdateProcThreadAttribute(
                self.list(),
                0,
                attribute as usize,
                value.as_ptr().cast(),
                size_of_val(value),
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn list(&mut self) -> *mut core::ffi::c_void {
        self.0.as_mut_ptr().cast()
    }
}

impl Drop for Attributes<'_> {
    fn drop(&mut self) {
        // SAFETY: the list was initialised when it was made.
        unsafe { DeleteProcThreadAttributeList(self.list()) };
    }
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(iter::once(0)).collect()
}

/// `program` and `args` as one command line, each quoted the way the C runtime splits a command line again (Parsing
/// C Command-Line Arguments, in the C runtime documentation).
fn command_line(program: &Path, args: &[&str]) -> Vec<u16> {
    let (space, quote, backslash) = (u16::from(b' '), u16::from(b'"'), u16::from(b'\\'));
    let mut line = Vec::new();
    for (index, arg) in iter::once(program.as_os_str())
        .chain(args.iter().map(OsStr::new))
        .enumerate()
    {
        if index > 0 {
            line.push(space);
        }
        let units: Vec<u16> = arg.encode_wide().collect();
        if !units.is_empty()
            && !units
                .iter()
                .any(|&unit| [space, u16::from(b'\t'), quote].contains(&unit))
        {
            line.extend(units);
            continue;
        }
        // Inside quotes, backslashes are doubled before a quote of the argument and before the closing one.
        line.push(quote);
        let mut backslashes = 0;
        for unit in units {
            if unit == backslash {
                backslashes += 1;
            } else {
                if unit == quote {
                    line.extend(iter::repeat_n(backslash, backslashes + 1));
                }
                backslashes = 0;
            }
            line.push(unit);
        }
        line.extend(iter::repeat_n(backslash, backslashes));
        line.push(quote);
    }
    line.push(0);
    line
}

/// The reader's environment: the system folder's two names, which Windows' own programs read, and the local
/// application data folder, without which Windows starts no AppContainer process (ERROR_ENVVAR_NOT_FOUND).
fn environment() -> io::Result<Vec<u16>> {
    let mut block = Vec::new();
    // CreateProcessAsUserW requires Unicode environment blocks to be sorted alphabetically (case-insensitively).
    for name in ["LOCALAPPDATA", "SystemRoot", "windir"] {
        let Some(value) = std::env::var_os(name) else {
            if name == "LOCALAPPDATA" {
                return Err(io::Error::other("LOCALAPPDATA is not set"));
            }
            continue;
        };
        block.extend(OsStr::new(name).encode_wide());
        block.push(u16::from(b'='));
        block.extend(value.encode_wide());
        block.push(0);
    }
    // The block ends with an empty string.
    block.push(0);
    Ok(block)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system_archive::{READ, reader, tests::stored_rar};
    use std::io::Read;
    use windows_sys::Win32::{
        Foundation::{
            ERROR_ACCESS_DENIED, ERROR_NETWORK_ACCESS_DENIED, ERROR_SUCCESS, INVALID_HANDLE_VALUE,
            LUID, LocalFree,
        },
        NetworkManagement::WindowsFirewall::{
            INET_FIREWALL_APP_CONTAINER, NetworkIsolationEnumAppContainers,
            NetworkIsolationFreeAppContainers,
        },
        Security::{
            ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AccessCheck, AddAccessAllowedAceEx,
            AddMandatoryAce,
            Authorization::{ConvertStringSidToSidW, SE_FILE_OBJECT, SetNamedSecurityInfoW},
            CONTAINER_INHERIT_ACE, CreateWellKnownSid, DACL_SECURITY_INFORMATION, DuplicateTokenEx,
            EqualSid, GENERIC_MAPPING, GROUP_SECURITY_INFORMATION, GetFileSecurityW, GetLengthSid,
            GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, InitializeAcl,
            LABEL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW,
            OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
            SYSTEM_MANDATORY_LABEL_ACE, SecurityImpersonation, TOKEN_APPCONTAINER_INFORMATION,
            TOKEN_GROUPS, TOKEN_IMPERSONATE, TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL,
            TOKEN_PRIVILEGES, TOKEN_USER, TokenAppContainerSid, TokenCapabilities,
            TokenImpersonation, TokenIntegrityLevel, TokenIsAppContainer, TokenPrivileges,
            TokenUser, WELL_KNOWN_SID_TYPE, WinBuiltinUsersSid, WinLowLabelSid, WinWorldSid,
        },
        Storage::FileSystem::{
            FILE_ALL_ACCESS, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        },
        System::{
            IO::{CreateIoCompletionPort, GetQueuedCompletionStatus},
            JobObjects::{
                JOBOBJECT_ASSOCIATE_COMPLETION_PORT, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
                JobObjectAssociateCompletionPortInformation, JobObjectBasicAccountingInformation,
                QueryInformationJobObject,
            },
            LibraryLoader::{GetProcAddress, LoadLibraryW},
            Registry::{
                HKEY_CURRENT_USER, KEY_ALL_ACCESS, KEY_EXECUTE, KEY_READ, KEY_WRITE,
                RegGetKeySecurity,
            },
            SystemServices::{
                JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT, PROCESS_MITIGATION_SYSTEM_CALL_DISABLE_POLICY,
                SECURITY_MANDATORY_LOW_RID, SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
            },
            Threading::{GetProcessMitigationPolicy, ProcessSystemCallDisablePolicy},
        },
    };

    /// What `class` says of `token`, in storage aligned for the structure Windows writes there.
    fn token_information(
        token: &OwnedHandle,
        class: TOKEN_INFORMATION_CLASS,
    ) -> io::Result<Vec<usize>> {
        let mut length = 0;
        // SAFETY: with no buffer the call only says how long one must be.
        unsafe { GetTokenInformation(token.as_raw_handle(), class, null_mut(), 0, &mut length) };
        let mut storage = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
        // SAFETY: the storage holds at least `length` bytes.
        if unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                class,
                storage.as_mut_ptr().cast(),
                length,
                &mut length,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(storage)
    }

    impl Sid {
        /// A SID Windows knows by name.
        fn known(kind: WELL_KNOWN_SID_TYPE) -> io::Result<Self> {
            let mut sid = Self::empty();
            let mut length = SECURITY_MAX_SID_SIZE;
            // SAFETY: the storage holds SECURITY_MAX_SID_SIZE bytes, the length the call is given.
            if unsafe {
                CreateWellKnownSid(kind, null_mut(), sid.0.as_mut_ptr().cast(), &mut length)
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(sid)
        }
    }

    /// The reader asked to do `args` with a RAR archive of `files` as its standard input, created and not started,
    /// with its standard output and error.
    fn created(
        program: &Path,
        args: &[&str],
        files: &[(&str, &[u8])],
    ) -> (Reader, io::PipeReader, io::PipeReader) {
        let source = crate::test_dir::tempdir().unwrap();
        let path = source.path().join("study.rar");
        std::fs::write(&path, stored_rar(files)).unwrap();
        let (stream, output) = io::pipe().unwrap();
        let (complaints, errors) = io::pipe().unwrap();
        let reader = create(
            program,
            args,
            File::open(path).unwrap(),
            output.into(),
            errors.into(),
        )
        .unwrap();
        (reader, stream, complaints)
    }

    /// What the reader wrote and said, once it has ended, and its exit code.
    fn finished(
        reader: &Reader,
        mut stream: io::PipeReader,
        mut complaints: io::PipeReader,
    ) -> (Vec<u8>, String, Option<u32>) {
        std::thread::scope(|scope| {
            let said = scope.spawn(move || {
                let mut text = Vec::new();
                complaints.read_to_end(&mut text).unwrap();
                String::from_utf8_lossy(&text).into_owned()
            });
            let mut written = Vec::new();
            stream.read_to_end(&mut written).unwrap();
            (written, said.join().unwrap(), reader.wait())
        })
    }

    fn holds(bytes: &[u8], part: &[u8]) -> bool {
        bytes.windows(part.len()).any(|window| window == part)
    }

    /// What Windows says of `job` in a structure of type `T`.
    fn job_information<T: Default>(
        job: &OwnedHandle,
        class: windows_sys::Win32::System::JobObjects::JOBOBJECTINFOCLASS,
    ) -> T {
        let mut information = T::default();
        // SAFETY: the structure is passed with its own size, and the job's handle is open.
        let read = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                class,
                (&raw mut information).cast(),
                size_of::<T>() as u32,
                null_mut(),
            )
        };
        assert_ne!(read, 0, "{}", io::Error::last_os_error());
        information
    }

    /// The token Windows gave the reader's process, open for querying and duplicating.
    fn token_of(reader: &Reader) -> OwnedHandle {
        let mut token = null_mut();
        // SAFETY: the process's handle is open, and `token` receives a handle owned below.
        let opened = unsafe {
            OpenProcessToken(
                reader.process.as_raw_handle(),
                TOKEN_DUPLICATE | TOKEN_QUERY,
                &mut token,
            )
        };
        assert_ne!(opened, 0, "{}", io::Error::last_os_error());
        // SAFETY: the token's handle was just opened, and nothing else owns it.
        unsafe { OwnedHandle::from_raw_handle(token) }
    }

    /// Whether `token` is let `desired` of what `descriptor` (owner, group and access list) guards.
    fn may(
        token: &OwnedHandle,
        descriptor: &[usize],
        desired: u32,
        mapping: &GENERIC_MAPPING,
    ) -> bool {
        let mut acting = null_mut();
        // SAFETY: the token's handle is open with TOKEN_DUPLICATE, and `acting` receives a handle owned below.
        let duplicated = unsafe {
            DuplicateTokenEx(
                token.as_raw_handle(),
                TOKEN_QUERY | TOKEN_IMPERSONATE,
                null(),
                SecurityImpersonation,
                TokenImpersonation,
                &mut acting,
            )
        };
        assert_ne!(duplicated, 0, "{}", io::Error::last_os_error());
        // SAFETY: the token's handle was just made, and nothing else owns it.
        let acting = unsafe { OwnedHandle::from_raw_handle(acting) };
        let mut privileges = [0usize; 64];
        let mut length = size_of_val(&privileges) as u32;
        let (mut granted, mut allowed) = (0, 0);
        // SAFETY: the descriptor is a whole self-relative one, and the buffers are of the sizes given.
        let checked = unsafe {
            AccessCheck(
                descriptor.as_ptr().cast_mut().cast(),
                acting.as_raw_handle(),
                desired,
                mapping,
                privileges.as_mut_ptr().cast(),
                &mut length,
                &mut granted,
                &mut allowed,
            )
        };
        assert_ne!(checked, 0, "{}", io::Error::last_os_error());
        allowed != 0
    }

    const OWNER_GROUP_LIST: u32 =
        OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    const FILES: GENERIC_MAPPING = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    const KEYS: GENERIC_MAPPING = GENERIC_MAPPING {
        GenericRead: KEY_READ,
        GenericWrite: KEY_WRITE,
        GenericExecute: KEY_EXECUTE,
        GenericAll: KEY_ALL_ACCESS,
    };

    /// The owner, group and access list of the file or folder at `path`.
    fn file_descriptor(path: &Path) -> Vec<usize> {
        let name = wide(path.as_os_str());
        let mut length = 0;
        // SAFETY: with no buffer the call only says how long one must be.
        unsafe { GetFileSecurityW(name.as_ptr(), OWNER_GROUP_LIST, null_mut(), 0, &mut length) };
        let mut descriptor = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
        // SAFETY: the buffer holds at least `length` bytes.
        let read = unsafe {
            GetFileSecurityW(
                name.as_ptr(),
                OWNER_GROUP_LIST,
                descriptor.as_mut_ptr().cast(),
                length,
                &mut length,
            )
        };
        assert_ne!(read, 0, "{}", io::Error::last_os_error());
        descriptor
    }

    /// The owner, group and access list of the user's registry, HKEY_CURRENT_USER.
    fn registry_descriptor() -> Vec<usize> {
        let mut length = 0;
        // SAFETY: with no buffer the call only says how long one must be.
        unsafe { RegGetKeySecurity(HKEY_CURRENT_USER, OWNER_GROUP_LIST, null_mut(), &mut length) };
        let mut descriptor = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
        // SAFETY: the buffer holds at least `length` bytes.
        let read = unsafe {
            RegGetKeySecurity(
                HKEY_CURRENT_USER,
                OWNER_GROUP_LIST,
                descriptor.as_mut_ptr().cast(),
                &mut length,
            )
        };
        assert_eq!(read, ERROR_SUCCESS);
        descriptor
    }

    /// A new folder `name` in `parent` whose own access list, not inherited, lets in `whom` with `access` and no one
    /// else.
    fn folder(parent: &Path, name: &str, whom: &[(PSID, u32)]) -> PathBuf {
        let folder = parent.join(name);
        std::fs::create_dir(&folder).unwrap();
        let_in(&folder, whom);
        folder
    }

    /// Gives what is at `path` an access list of its own, not inherited, that lets in `whom` with `access` and no one
    /// else.
    fn let_in(path: &Path, whom: &[(PSID, u32)]) {
        let length = size_of::<ACL>() as u32
            + whom
                .iter()
                .map(|&(sid, _)| {
                    // SAFETY: each SID is valid.
                    (size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>()) as u32
                        + unsafe { GetLengthSid(sid) }
                })
                .sum::<u32>();
        let mut storage = vec![0u32; (length as usize).div_ceil(size_of::<u32>())];
        let list: *mut ACL = storage.as_mut_ptr().cast();
        let path = wide(path.as_os_str());
        // SAFETY: the list's storage holds `length` bytes, every entry counted in; the name is NUL-terminated.
        let set = unsafe {
            InitializeAcl(list, length, ACL_REVISION) != 0
                && whom.iter().all(|&(sid, access)| {
                    AddAccessAllowedAceEx(
                        list,
                        ACL_REVISION,
                        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
                        access,
                        sid,
                    ) != 0
                })
                && SetNamedSecurityInfoW(
                    path.as_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    list,
                    null_mut(),
                ) == ERROR_SUCCESS
        };
        assert!(set);
    }

    /// Gives what is at `path`, and what is made in it, a low integrity label: a process at low integrity may write
    /// there where the access list lets it.
    fn label_low(path: &Path) {
        let low = Sid::known(WinLowLabelSid).unwrap();
        // SAFETY: the SID is valid.
        let length = size_of::<ACL>() as u32
            + (size_of::<SYSTEM_MANDATORY_LABEL_ACE>() - size_of::<u32>()) as u32
            + unsafe { GetLengthSid(low.sid()) };
        let mut storage = vec![0u32; (length as usize).div_ceil(size_of::<u32>())];
        let list: *mut ACL = storage.as_mut_ptr().cast();
        let path = wide(path.as_os_str());
        // SAFETY: the list's storage holds `length` bytes, its one entry counted in; the name is NUL-terminated.
        let set = unsafe {
            InitializeAcl(list, length, ACL_REVISION) != 0
                && AddMandatoryAce(
                    list,
                    ACL_REVISION,
                    OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
                    SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
                    low.sid(),
                ) != 0
                && SetNamedSecurityInfoW(
                    path.as_ptr(),
                    SE_FILE_OBJECT,
                    LABEL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    list,
                ) == ERROR_SUCCESS
        };
        assert!(set);
    }

    /// ALL RESTRICTED APPLICATION PACKAGES, which a less privileged AppContainer is one of.
    fn all_restricted_packages() -> Sid {
        let name = wide(OsStr::new("S-1-15-2-2"));
        let mut converted = null_mut();
        // SAFETY: the name is NUL-terminated, and `converted` receives a SID freed below.
        assert_ne!(
            unsafe { ConvertStringSidToSidW(name.as_ptr(), &mut converted) },
            0
        );
        let mut sid = Sid::empty();
        // SAFETY: the storage holds any SID; the converted one is copied there, then freed once.
        let copied = unsafe {
            let copied = CopySid(SECURITY_MAX_SID_SIZE, sid.0.as_mut_ptr().cast(), converted);
            LocalFree(converted);
            copied
        };
        assert_ne!(copied, 0);
        sid
    }

    /// The user's own SID, from the engine's token.
    fn user_of(own: &OwnedHandle) -> Vec<usize> {
        token_information(own, TokenUser).unwrap()
    }

    /// Whether Windows lists an AppContainer profile named `name` (its names are kept in lower case).
    fn listed(name: &str) -> bool {
        let (mut count, mut profiles): (u32, *mut INET_FIREWALL_APP_CONTAINER) = (0, null_mut());
        // SAFETY: Windows writes the count and a list freed below.
        assert_eq!(
            unsafe { NetworkIsolationEnumAppContainers(0, &mut count, &mut profiles) },
            0
        );
        let found = (0..count as usize).any(|index| {
            // SAFETY: the list holds `count` entries, each with a NUL-terminated name.
            let listed = unsafe {
                let profile = &*profiles.add(index);
                let length = (0..)
                    .take_while(|&at| *profile.appContainerName.add(at) != 0)
                    .count();
                String::from_utf16_lossy(std::slice::from_raw_parts(
                    profile.appContainerName,
                    length,
                ))
            };
            listed.eq_ignore_ascii_case(name)
        });
        // SAFETY: the list came from the enumeration above, and is freed once.
        unsafe { NetworkIsolationFreeAppContainers(profiles) };
        found
    }

    fn name_of(profile: &Profile) -> String {
        String::from_utf16_lossy(&profile.name[..profile.name.len() - 1])
    }

    #[test]
    fn the_reader_is_in_its_job_and_its_appcontainer_before_its_first_instruction() {
        let Some(program) = reader() else {
            eprintln!("skipped: this system has no bsdtar");
            return;
        };
        let (reader, stream, complaints) = created(&program, READ, &[("a.dcm", b"first file")]);
        // Created, not started: in its job,
        let mut inside = 0;
        // SAFETY: both handles are open.
        unsafe {
            IsProcessInJob(
                reader.process.as_raw_handle(),
                reader.job.as_raw_handle(),
                &mut inside,
            )
        };
        assert_ne!(inside, 0);
        // which had its limits before the reader existed,
        let limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION =
            job_information(&reader.job, JobObjectExtendedLimitInformation);
        assert_eq!(limits.BasicLimitInformation.LimitFlags, LIMITS);
        assert_eq!(limits.BasicLimitInformation.ActiveProcessLimit, 1);
        assert_eq!(limits.ProcessMemoryLimit, MEMORY);
        let screen: JOBOBJECT_BASIC_UI_RESTRICTIONS =
            job_information(&reader.job, JobObjectBasicUIRestrictions);
        assert_eq!(screen.UIRestrictionsClass, SCREEN);
        // with every call into the window manager refused,
        let mut policy = PROCESS_MITIGATION_SYSTEM_CALL_DISABLE_POLICY::default();
        // SAFETY: the structure is passed with its own size, and the process's handle is open.
        let read = unsafe {
            GetProcessMitigationPolicy(
                reader.process.as_raw_handle(),
                ProcessSystemCallDisablePolicy,
                (&raw mut policy).cast(),
                size_of_val(&policy),
            )
        };
        assert_ne!(read, 0, "{}", io::Error::last_os_error());
        // SAFETY: the policy's flags are a u32 whichever way they are read; DisallowWin32kSystemCalls is the first bit.
        assert_eq!(unsafe { policy.Anonymous.Flags } & 1, 1);
        // in its own AppContainer, with no capability, at low integrity, holding no privilege but bypassing traverse
        // checking. That it is a less privileged one, the access checks below show.
        let token = token_of(&reader);
        assert_eq!(
            token_information(&token, TokenIsAppContainer).unwrap()[0],
            1
        );
        let container = token_information(&token, TokenAppContainerSid).unwrap();
        // SAFETY: Windows wrote a TOKEN_APPCONTAINER_INFORMATION there, whose SID points into the storage.
        let same = unsafe {
            EqualSid(
                (*container.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>()).TokenAppContainer,
                reader.profile.container.sid(),
            )
        };
        assert_ne!(same, 0);
        let capabilities = token_information(&token, TokenCapabilities).unwrap();
        // SAFETY: Windows wrote a TOKEN_GROUPS there.
        assert_eq!(
            unsafe { (*capabilities.as_ptr().cast::<TOKEN_GROUPS>()).GroupCount },
            0
        );
        let label = token_information(&token, TokenIntegrityLevel).unwrap();
        // SAFETY: Windows wrote a TOKEN_MANDATORY_LABEL there, whose SID points into the storage.
        let level = unsafe {
            let sid = (*label.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
            *GetSidSubAuthority(sid, u32::from(*GetSidSubAuthorityCount(sid)) - 1)
        };
        assert_eq!(level, SECURITY_MANDATORY_LOW_RID as u32);
        let mut traverse = LUID::default();
        let name = wide(OsStr::new("SeChangeNotifyPrivilege"));
        // SAFETY: the name is NUL-terminated, and `traverse` is the LUID the call writes.
        assert_ne!(
            unsafe { LookupPrivilegeValueW(null(), name.as_ptr(), &mut traverse) },
            0
        );
        let privileges = token_information(&token, TokenPrivileges).unwrap();
        // SAFETY: Windows wrote a TOKEN_PRIVILEGES there, whose entries run on from the first in the same storage.
        let privileges = unsafe {
            let held = privileges.as_ptr().cast::<TOKEN_PRIVILEGES>();
            std::slice::from_raw_parts(
                (&raw const (*held).Privileges).cast::<LUID_AND_ATTRIBUTES>(),
                (*held).PrivilegeCount as usize,
            )
        };
        assert!(
            privileges.iter().all(
                |privilege| (privilege.Luid.LowPart, privilege.Luid.HighPart)
                    == (traverse.LowPart, traverse.HighPart)
            ),
            "{} privileges",
            privileges.len()
        );
        // Its thread had been suspended once and run no instruction: start resumes it from there.
        reader.start().unwrap();
        let (written, _, code) = finished(&reader, stream, complaints);
        assert_eq!(code, Some(0));
        assert!(holds(&written, b"first file"));
    }

    #[test]
    fn a_program_the_reader_starts_is_refused_by_its_job() {
        let Some(program) = reader() else {
            eprintln!("skipped: this system has no bsdtar");
            return;
        };
        // bsdtar starts the program it is given to compress what it writes: here a second copy of itself.
        let args = ["-cf", "-", "--use-compress-program=tar.exe", "@-"];
        let (reader, stream, complaints) = created(&program, &args, &[("a.dcm", b"first file")]);
        // A port the job reports to, set while the reader is still suspended.
        // SAFETY: a new port, checked and owned at once.
        let port = unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, null_mut(), 0, 1) };
        assert!(!port.is_null());
        // SAFETY: the port was just created, and nothing else owns it.
        let port = unsafe { OwnedHandle::from_raw_handle(port) };
        let reports = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: null_mut(),
            CompletionPort: port.as_raw_handle(),
        };
        // SAFETY: the structure is passed with its own size, and both handles are open.
        let set = unsafe {
            SetInformationJobObject(
                reader.job.as_raw_handle(),
                JobObjectAssociateCompletionPortInformation,
                (&raw const reports).cast(),
                size_of_val(&reports) as u32,
            )
        };
        assert_ne!(set, 0);
        reader.start().unwrap();
        let (written, said, code) = finished(&reader, stream, complaints);
        assert_ne!(code, Some(0));
        assert!(written.is_empty());
        assert!(said.contains("tar.exe"), "{said}");
        // The job refused the program: Windows reported its one process to be taken.
        let mut messages = Vec::new();
        loop {
            let (mut message, mut key, mut overlapped) = (0, 0, null_mut());
            // SAFETY: the port's handle is open, and each output is the type the call writes.
            if unsafe {
                GetQueuedCompletionStatus(
                    port.as_raw_handle(),
                    &mut message,
                    &mut key,
                    &mut overlapped,
                    0,
                )
            } == 0
            {
                break;
            }
            messages.push(message);
        }
        assert!(
            messages.contains(&JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT),
            "{messages:?}"
        );
        let accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION =
            job_information(&reader.job, JobObjectBasicAccountingInformation);
        assert_eq!(accounting.TotalProcesses, 1);
    }

    #[test]
    fn the_reader_writes_only_where_windows_lets_its_confinement() {
        let Some(program) = reader() else {
            eprintln!("skipped: this system has no bsdtar");
            return;
        };
        let own = own_token().unwrap();
        let user = user_of(&own);
        // SAFETY: Windows wrote a TOKEN_USER there, whose SID points into the storage.
        let user = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let (users, everyone, packages) = (
            Sid::known(WinBuiltinUsersSid).unwrap(),
            Sid::known(WinWorldSid).unwrap(),
            all_restricted_packages(),
        );
        // An import's extraction folder, which lets in the user and the system alone (archive_temp.rs); a folder the
        // Users group may read, as a new drive's folders are; one that lets everyone do everything; and one that lets
        // all restricted application packages write, at low integrity.
        let private = crate::archive_temp::create("veacom-import-").unwrap();
        let parent = crate::test_dir::tempdir().unwrap();
        let shared = folder(
            parent.path(),
            "users",
            &[
                (user, FILE_ALL_ACCESS),
                (users.sid(), FILE_GENERIC_READ | FILE_GENERIC_EXECUTE),
            ],
        );
        let open = folder(parent.path(), "open", &[(everyone.sid(), FILE_ALL_ACCESS)]);
        let granted = folder(
            parent.path(),
            "packages",
            &[
                (user, FILE_ALL_ACCESS),
                (
                    packages.sid(),
                    FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE,
                ),
            ],
        );
        label_low(&granted);
        let run = |args: &[&str]| {
            let (reader, stream, complaints) = created(&program, args, &[("a.dcm", b"first file")]);
            reader.start().unwrap();
            finished(&reader, stream, complaints)
        };
        // Asked to write the archive's files where Windows lets it, the reader writes them;
        let (_, said, code) = run(&["-xf", "-", "-C", granted.to_str().unwrap()]);
        assert_eq!(code, Some(0), "{said}");
        assert_eq!(std::fs::read(granted.join("a.dcm")).unwrap(), b"first file");
        // asked to write them into any of the other three, it writes nothing there.
        for at in [private.path(), shared.as_path(), open.as_path()] {
            let (_, said, code) = run(&["-xf", "-", "-C", at.to_str().unwrap()]);
            assert_ne!(code, Some(0), "{said}");
            assert!(!at.join("a.dcm").exists());
        }
    }

    #[test]
    #[allow(
        clippy::print_stdout,
        reason = "run in the reader's confinement, the test answers its own first run on its standard output"
    )]
    fn the_reader_opens_no_file_of_this_users() {
        if in_an_appcontainer() {
            // This test, started by itself below in the reader's confinement, with one path a line as its standard
            // input: it reads each, and says how it went.
            let mut paths = String::new();
            io::stdin().read_to_string(&mut paths).unwrap();
            for path in paths.lines() {
                match fs::read(path) {
                    Ok(bytes) => println!("probe: read {} bytes of {path}", bytes.len()),
                    Err(error) => println!(
                        "probe: error {} for {path}",
                        error.raw_os_error().unwrap_or(0)
                    ),
                }
            }
            return;
        }
        let Some(program) = reader() else {
            eprintln!("skipped: this system has no bsdtar");
            return;
        };
        let own = own_token().unwrap();
        let user = user_of(&own);
        // SAFETY: Windows wrote a TOKEN_USER there, whose SID points into the storage.
        let user = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let users = Sid::known(WinBuiltinUsersSid).unwrap();
        // A file in an import's extraction folder, which lets in the user and the system alone (archive_temp.rs), and
        // one in a folder the Users group may read, as a new drive's folders are.
        let private = crate::archive_temp::create("veacom-import-").unwrap();
        let parent = crate::test_dir::tempdir().unwrap();
        let shared = folder(
            parent.path(),
            "users",
            &[
                (user, FILE_ALL_ACCESS),
                (users.sid(), FILE_GENERIC_READ | FILE_GENERIC_EXECUTE),
            ],
        );
        let files = [private.path().join("own.dcm"), shared.join("own.dcm")];
        for file in &files {
            fs::write(file, b"a file of this user's").unwrap();
        }
        let paths = [files[0].as_path(), files[1].as_path(), program.as_path()];
        let input: Vec<&str> = paths.iter().map(|path| path.to_str().unwrap()).collect();
        let told = run_confined(
            "archive_reader_windows::tests::the_reader_opens_no_file_of_this_users",
            input.join("\n").as_bytes(),
        );
        // Run in the reader's confinement, the test may open neither of the user's files,
        for file in &files {
            let refused = format!("probe: error {ERROR_ACCESS_DENIED} for {}", file.display());
            assert!(told.contains(&refused), "{told}");
        }
        // while it reads the system's archive reader, which Windows lets all restricted application packages read.
        let size = fs::metadata(&program).unwrap().len();
        let read = format!("probe: read {size} bytes of {}", program.display());
        assert!(told.contains(&read), "{told}");
        // The engine itself reads all three.
        for path in paths {
            fs::read(path).unwrap();
        }
    }

    #[test]
    fn windows_lets_the_readers_token_into_no_registry_or_folder_of_this_users() {
        let Some(program) = reader() else {
            eprintln!("skipped: this system has no bsdtar");
            return;
        };
        let own = own_token().unwrap();
        let user = user_of(&own);
        // SAFETY: Windows wrote a TOKEN_USER there, whose SID points into the storage.
        let user = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let (users, everyone) = (
            Sid::known(WinBuiltinUsersSid).unwrap(),
            Sid::known(WinWorldSid).unwrap(),
        );
        let private = crate::archive_temp::create("veacom-import-").unwrap();
        let parent = crate::test_dir::tempdir().unwrap();
        let shared = folder(
            parent.path(),
            "users",
            &[
                (user, FILE_ALL_ACCESS),
                (users.sid(), FILE_GENERIC_READ | FILE_GENERIC_EXECUTE),
            ],
        );
        let open = folder(parent.path(), "open", &[(everyone.sid(), FILE_ALL_ACCESS)]);
        let (registry, private_folder, shared_folder, open_folder, program_file) = (
            registry_descriptor(),
            file_descriptor(private.path()),
            file_descriptor(&shared),
            file_descriptor(&open),
            file_descriptor(&program),
        );
        // The token the reader runs with from its first instruction, taken before it starts.
        let (reader, _, _) = created(&program, READ, &[("a.dcm", b"first file")]);
        let token = token_of(&reader);
        // The user's registry lets all application packages read it; a less privileged AppContainer is not one of them.
        assert!(!may(&token, &registry, KEY_READ, &KEYS));
        assert!(!may(&token, &private_folder, FILE_GENERIC_READ, &FILES));
        assert!(!may(&token, &shared_folder, FILE_GENERIC_READ, &FILES));
        assert!(!may(&token, &open_folder, FILE_GENERIC_WRITE, &FILES));
        // Its own program it may run.
        assert!(may(
            &token,
            &program_file,
            FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
            &FILES
        ));
        // The engine's own token is let into all of them.
        assert!(may(&own, &registry, KEY_READ, &KEYS));
        assert!(may(&own, &private_folder, FILE_GENERIC_READ, &FILES));
        assert!(may(&own, &shared_folder, FILE_GENERIC_READ, &FILES));
        assert!(may(&own, &open_folder, FILE_GENERIC_WRITE, &FILES));
    }

    /// Whether this test program runs in an AppContainer: in the reader's confinement, where `run_confined` starts it.
    fn in_an_appcontainer() -> bool {
        let mut token = null_mut();
        // SAFETY: the pseudo-handle of this process needs no closing, and `token` receives a handle owned below.
        assert_ne!(
            unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) },
            0
        );
        // SAFETY: the token's handle was just opened, and nothing else owns it.
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        token_information(&token, TokenIsAppContainer).unwrap()[0] != 0
    }

    #[test]
    #[allow(
        clippy::print_stdout,
        reason = "run in the reader's confinement, the test answers its own first run on its standard output"
    )]
    fn the_reader_reaches_no_network() {
        if in_an_appcontainer() {
            // This test, started by itself below in the reader's confinement, with an address on this computer as its
            // standard input: it tries to connect there, and says how it went.
            let mut address = String::new();
            io::stdin().read_to_string(&mut address).unwrap();
            let address = address.trim().parse().unwrap();
            let attempt = std::panic::catch_unwind(|| {
                std::net::TcpStream::connect_timeout(&address, std::time::Duration::from_secs(3))
            });
            match attempt {
                Ok(Ok(_)) => println!("probe: connected"),
                Ok(Err(error)) => println!("probe: not connected ({error})"),
                // The standard library asserts that Windows Sockets start (library/std/src/sys/pal/windows/winsock.rs).
                Err(_) => println!("probe: not connected (Windows Sockets did not start)"),
            }
            return;
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let reached = || listener.accept().map(|_| ()).map_err(|error| error.kind());
        let told = run_confined(
            "archive_reader_windows::tests::the_reader_reaches_no_network",
            listener.local_addr().unwrap().to_string().as_bytes(),
        );
        // Run in the reader's confinement, the test could not connect: nothing reached the port. Windows closes this
        // computer's own addresses to every AppContainer; what keeps the reader off every other network is that it holds
        // no capability (the_reader_is_in_its_job_and_its_appcontainer_before_its_first_instruction).
        assert!(told.contains("probe: not connected"), "{told}");
        assert_eq!(reached(), Err(io::ErrorKind::WouldBlock));
        // From the engine itself, the port is reached.
        std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        assert_eq!(reached(), Ok(()));
    }

    /// A file on a share this computer does not have: its file server tells the engine it has no such share.
    const NO_SUCH_SHARE: &str = r"\\localhost\VEAcomNoSuchShare\file";

    /// Windows' error code for asking for `NO_SUCH_SHARE`.
    fn share_error() -> i32 {
        fs::metadata(NO_SUCH_SHARE)
            .err()
            .and_then(|error| error.raw_os_error())
            .unwrap_or(0)
    }

    #[test]
    #[allow(
        clippy::print_stdout,
        reason = "run in the reader's confinement, the test answers its own first run on its standard output"
    )]
    fn the_reader_reaches_no_file_share() {
        let refused = ERROR_NETWORK_ACCESS_DENIED as i32;
        if in_an_appcontainer() {
            // This test, started by itself below in the reader's confinement: it asks for a file on a share.
            println!("probe: error {}", share_error());
            return;
        }
        let told = run_confined(
            "archive_reader_windows::tests::the_reader_reaches_no_file_share",
            b"",
        );
        // Run in the reader's confinement, the test is refused network access before any file server is asked;
        assert!(told.contains(&format!("probe: error {refused}")), "{told}");
        // the engine itself is answered, by the file server or for want of one.
        assert_ne!(share_error(), refused);
    }

    /// DESKTOP_READOBJECTS (winuser.h): what reading a desktop, and the screen it shows, starts with.
    const READ_DESKTOP: u32 = 0x0001;

    /// Opens the desktop named `name` in this process's window station to read it, and closes it again. The window
    /// manager's library is loaded for this alone: this test program does not load it as it starts, so that it can
    /// start where the window manager is turned off.
    fn open_desktop(name: &str) -> Result<(), String> {
        type Open = unsafe extern "system" fn(*const u16, u32, i32, u32) -> *mut core::ffi::c_void;
        type Close = unsafe extern "system" fn(*mut core::ffi::c_void) -> i32;
        let library = wide(OsStr::new("user32.dll"));
        // SAFETY: the name is NUL-terminated.
        let user32 = unsafe { LoadLibraryW(library.as_ptr()) };
        if user32.is_null() {
            return Err(format!(
                "user32.dll did not load: {}",
                io::Error::last_os_error()
            ));
        }
        // SAFETY: the library is loaded, and both names are NUL-terminated.
        let (Some(open), Some(close)) = (unsafe {
            (
                GetProcAddress(user32, c"OpenDesktopW".as_ptr().cast()),
                GetProcAddress(user32, c"CloseDesktop".as_ptr().cast()),
            )
        }) else {
            return Err("user32.dll has no OpenDesktopW".into());
        };
        // SAFETY: these are OpenDesktopW and CloseDesktop (winuser.h), given their own signatures.
        let (open, close) = unsafe {
            (
                std::mem::transmute::<unsafe extern "system" fn() -> isize, Open>(open),
                std::mem::transmute::<unsafe extern "system" fn() -> isize, Close>(close),
            )
        };
        let name = wide(OsStr::new(name));
        // SAFETY: the name is NUL-terminated, and a desktop opened is closed once.
        unsafe {
            let desktop = open(name.as_ptr(), 0, 0, READ_DESKTOP);
            if desktop.is_null() {
                return Err(format!("OpenDesktopW: {}", io::Error::last_os_error()));
            }
            close(desktop);
        }
        Ok(())
    }

    #[test]
    #[allow(
        clippy::print_stdout,
        reason = "run in the reader's confinement, the test answers its own first run on its standard output"
    )]
    fn the_reader_opens_no_desktop_of_this_users() {
        if in_an_appcontainer() {
            // This test, started by itself below in the reader's confinement: it tries to open the user's desktop.
            match open_desktop("Default") {
                Ok(()) => println!("probe: desktop opened"),
                Err(error) => println!("probe: no desktop ({error})"),
            }
            return;
        }
        let told = run_confined(
            "archive_reader_windows::tests::the_reader_opens_no_desktop_of_this_users",
            b"",
        );
        // Run in the reader's confinement, the test could not open the desktop, whose screen it would then read.
        assert!(told.contains("probe: no desktop"), "{told}");
        // The engine itself opens it.
        open_desktop("Default").unwrap();
    }

    /// This test program, copied where the reader's AppContainer may run it, run in the reader's confinement to run the
    /// test `name` alone, with `input` as its standard input. Gives what it wrote, then what it said.
    fn run_confined(name: &str, input: &[u8]) -> String {
        // All restricted application packages may read and run the copy.
        let folder = crate::test_dir::tempdir().unwrap();
        let probe = folder.path().join("probe.exe");
        fs::copy(std::env::current_exe().unwrap(), &probe).unwrap();
        let own = own_token().unwrap();
        let user = user_of(&own);
        // SAFETY: Windows wrote a TOKEN_USER there, whose SID points into the storage.
        let user = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let_in(
            &probe,
            &[
                (user, FILE_ALL_ACCESS),
                (
                    all_restricted_packages().sid(),
                    FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
                ),
            ],
        );
        let given = folder.path().join("input");
        fs::write(&given, input).unwrap();
        let (stream, output) = io::pipe().unwrap();
        let (complaints, errors) = io::pipe().unwrap();
        let reader = create(
            &probe,
            &["--exact", name, "--nocapture", "--test-threads=1"],
            File::open(&given).unwrap(),
            output.into(),
            errors.into(),
        )
        .unwrap();
        reader.start().unwrap();
        let (written, said, _) = finished(&reader, stream, complaints);
        format!("{}{said}", String::from_utf8_lossy(&written))
    }

    #[test]
    fn a_readers_profile_lives_as_long_as_the_reader() {
        let Some(program) = reader() else {
            eprintln!("skipped: this system has no bsdtar");
            return;
        };
        let (reader, stream, complaints) = created(&program, READ, &[("a.dcm", b"first file")]);
        let (name, marker) = (name_of(&reader.profile), reader.profile.path.clone());
        assert!(is_profile(&name), "{name}");
        assert!(listed(&name));
        assert!(marker.is_file());
        // A live profile's marker is held: the removal of profiles left behind passes it by.
        remove_left_profiles().unwrap();
        assert!(listed(&name));
        reader.start().unwrap();
        finished(&reader, stream, complaints);
        drop(reader);
        assert!(!listed(&name));
        assert!(!marker.exists());
    }

    #[test]
    fn a_profile_its_engine_left_behind_is_removed_at_the_next_start() {
        // What an engine that stopped abruptly leaves: a profile, and its marker, which no engine holds any more.
        let name = format!(
            "{PROFILE}{}",
            crate::random::hex(&crate::random::bytes::<12>())
        );
        let profile_name = wide(OsStr::new(&name));
        let mut sid = null_mut();
        // SAFETY: the strings are NUL-terminated, there is no capability, and `sid` is freed below.
        let made = unsafe {
            CreateAppContainerProfile(
                profile_name.as_ptr(),
                profile_name.as_ptr(),
                profile_name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        assert_eq!(made, S_OK);
        // SAFETY: the SID came from CreateAppContainerProfile, and is freed once.
        unsafe { FreeSid(sid) };
        assert!(listed(&name));
        let markers = markers().unwrap();
        fs::create_dir_all(&markers).unwrap();
        fs::write(markers.join(&name), b"").unwrap();
        remove_left_profiles().unwrap();
        assert!(!listed(&name));
        assert!(!markers.join(&name).exists());
    }

    #[test]
    fn only_a_readers_profile_name_is_taken_for_one() {
        assert!(is_profile("VEAcom.ArchiveReader.0123456789abcdef01234567"));
        for name in [
            "VEAcom.ArchiveReader.0123456789abcdef0123456",
            "VEAcom.ArchiveReader.0123456789abcdef012345678",
            "VEAcom.ArchiveReader.0123456789abcdef0123456g",
            "Microsoft.Windows.Photos_8wekyb3d8bbwe",
            "VEAcom.ArchiveReader.",
        ] {
            assert!(!is_profile(name), "{name}");
        }
    }

    #[test]
    fn each_argument_is_quoted_as_the_c_runtime_reads_it() {
        let line = command_line(
            Path::new(r"C:\Windows\System32\tar.exe"),
            &[
                "-cf",
                "-",
                "a b",
                "",
                r#"say "hi""#,
                r"C:\with space\",
                r"back\\slash",
            ],
        );
        let text = String::from_utf16(&line[..line.len() - 1]).unwrap();
        assert_eq!(
            text,
            r#"C:\Windows\System32\tar.exe -cf - "a b" "" "say \"hi\"" "C:\with space\\" back\\slash"#
        );
    }
}
