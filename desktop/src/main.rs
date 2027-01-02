// The app's window. It starts the Node backend without a console, shows the
// interface it serves, and stops it when the window closes. The page is a
// plain web page: it gets no access to Tauri's commands.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    env,
    fs::File,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
};
use tauri::{webview::NewWindowResponse, AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

const LISTENING: &str = "Node backend listening on ";

// On Linux and macOS the backend stops when its input closes, which happens as
// soon as this process ends, even in a crash. Windows uses a job, see below.
#[cfg(unix)]
const START_AND_FOLLOW: &str = "process.stdin.resume().on('end', () => process.exit()); require('./dist/server.js')";

struct Backend(Mutex<Child>);

struct Log {
    file: Option<File>,
    port_in_use: bool,
}

impl Log {
    fn write(&mut self, line: &str) {
        self.port_in_use |= line.contains("EADDRINUSE");
        if let Some(file) = &mut self.file {
            let _ = writeln!(file, "{line}");
        }
    }
}

fn start_backend(root: &Path) -> std::io::Result<Child> {
    let node = root.join(if cfg!(windows) { "node/node.exe" } else { "node/bin/node" });
    // Agents and MCP servers run `node` and `npx`, which may not be installed here.
    let mut path = vec![node.with_file_name("")];
    path.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));

    let mut command = Command::new(node);
    #[cfg(windows)]
    command.arg("dist/server.js").stdin(Stdio::null());
    #[cfg(unix)]
    command.args(["-e", START_AND_FOLLOW]).stdin(Stdio::piped());
    command
        .current_dir(root.join("backend-node"))
        .env("PATH", env::join_paths(path).expect("PATH entries come from PATH itself"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn()
}

// Windows stops the backend with this process, even if this process crashes.
// Programs the agents open for the person (Word, a browser) are left alone.
#[cfg(windows)]
fn stop_with_this_process(child: &Child) -> Result<(), win32job::JobError> {
    use std::os::windows::io::AsRawHandle;
    let mut limits = win32job::ExtendedLimitInfo::new();
    limits.limit_kill_on_job_close().limit_silent_breakaway_ok();
    let job = win32job::Job::create_with_limit_info(&limits)?;
    job.assign_process(child.as_raw_handle() as isize)?;
    std::mem::forget(job); // closing it would stop the backend now
    Ok(())
}

fn is_local(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "tauri.localhost"))
}

fn open_outside(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let (for_links, for_new_windows) = (app.clone(), app.clone());
    WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Ruche Agent")
        .inner_size(1280.0, 820.0)
        .min_inner_size(480.0, 480.0)
        .center()
        .zoom_hotkeys_enabled(true)
        .disable_drag_drop_handler() // lets the page receive dropped files
        .on_navigation(move |url| {
            let local = is_local(url);
            if !local {
                open_outside(&for_links, url);
            }
            local
        })
        .on_new_window(move |url, _| {
            open_outside(&for_new_windows, &url);
            NewWindowResponse::Deny
        })
        .build()
}

// Copies the backend's output to the log, and shows the interface once the
// backend prints its address.
fn follow_backend(window: WebviewWindow, child: &mut Child, log_path: PathBuf) {
    let log = Arc::new(Mutex::new(Log { file: File::create(&log_path).ok(), port_in_use: false }));
    let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());

    let errors = log.clone();
    let errors = std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            errors.lock().unwrap().write(&line);
        }
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            log.lock().unwrap().write(&line);
            if let Some(url) = line.strip_prefix(LISTENING).and_then(|url| Url::parse(url).ok()) {
                let _ = window.navigate(url);
            }
        }
        // The output ends when the backend stops.
        let _ = errors.join();
        let port_in_use = log.lock().unwrap().port_in_use;
        let _ = window.navigate(start_page());
        std::thread::sleep(std::time::Duration::from_millis(500));
        let _ = window.eval(format!("showError({port_in_use}, {})", serde_json::json!(log_path)));
    });
}

fn start_page() -> Url {
    Url::parse(if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" }).unwrap()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        // Its script would catch the page's links and call a command the page may
        // not use: on_new_window handles them instead.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .setup(|app| {
            let root = env::current_exe()?.parent().unwrap().to_path_buf();
            let log_dir = app.path().app_log_dir()?;
            std::fs::create_dir_all(&log_dir)?;

            let window = create_window(app.handle())?;
            let mut child = start_backend(&root)?;
            #[cfg(windows)]
            stop_with_this_process(&child)?;
            follow_backend(window, &mut child, log_dir.join("backend.log"));
            app.manage(Backend(Mutex::new(child)));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while starting the window")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(backend) = app.try_state::<Backend>() {
                    let _ = backend.0.lock().unwrap().kill();
                }
            }
        });
}
