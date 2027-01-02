use serde::{Deserialize, Serialize};
use std::{
    env,
    ffi::OsStr,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const MAX_IMAGE_BASE64: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 1024 * 1024;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(90);
const STARTUP_RETRY_DELAY: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
enum OcrEngine {
    #[serde(rename = "rapidocr")]
    Rapidocr,
    #[serde(rename = "pix2text")]
    Pix2text,
    #[serde(rename = "rapid-latex-ocr")]
    RapidLatexOcr,
    #[serde(rename = "auto")]
    Auto,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum OcrMode {
    Auto,
    Formula,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MathEvalResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exact: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    numeric: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approximate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    eval_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    eval_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRequest {
    cluster_id: String,
    engine: OcrEngine,
    image_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<OcrMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evaluate: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResponse {
    cluster_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    engine: Option<OcrEngine>,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evaluated: Option<MathEvalResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    eval_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    eval_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    available: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum WorkerResponse {
    Error { error: String },
    Transcription(Box<OcrResponse>),
}

struct OcrWorker {
    child: Child,
    input: ChildStdin,
    replies: mpsc::Receiver<String>,
    has_responded: bool,
}

impl OcrWorker {
    fn start(app: &AppHandle) -> Result<Self, String> {
        let mut command = worker_command(app)?;
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("Local OCR worker unavailable: {err}"))?;
        let input = child.stdin.take().expect("OCR worker stdin is piped");
        let output = child.stdout.take().expect("OCR worker stdout is piped");
        let (sender, replies) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            loop {
                let mut line = String::new();
                match reader
                    .by_ref()
                    .take(MAX_RESPONSE_BYTES)
                    .read_line(&mut line)
                {
                    Ok(0) | Err(_) => break,
                    Ok(_) if !line.ends_with('\n') => break,
                    Ok(_) => {
                        if sender.send(line).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Ok(Self {
            child,
            input,
            replies,
            has_responded: false,
        })
    }

    fn exchange(&mut self, request: &OcrRequest) -> Result<WorkerResponse, String> {
        serde_json::to_writer(&mut self.input, request).map_err(|err| err.to_string())?;
        self.input.write_all(b"\n").map_err(|err| err.to_string())?;
        self.input.flush().map_err(|err| err.to_string())?;
        let line = self
            .replies
            .recv_timeout(RESPONSE_TIMEOUT)
            .map_err(|err| match err {
                mpsc::RecvTimeoutError::Timeout => "Local OCR worker timed out".to_owned(),
                mpsc::RecvTimeoutError::Disconnected => "Local OCR worker exited".to_owned(),
            })?;
        serde_json::from_str(&line).map_err(|err| format!("Invalid local OCR response: {err}"))
    }
}

impl Drop for OcrWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn is_windows_store_python_alias(path: &Path) -> bool {
    let mut previous = "";
    let path = path.to_string_lossy();
    for component in path.split(['\\', '/']).filter(|part| !part.is_empty()) {
        if previous.eq_ignore_ascii_case("Microsoft")
            && component.eq_ignore_ascii_case("WindowsApps")
        {
            return true;
        }
        previous = component;
    }
    false
}

fn is_usable_python(path: &Path) -> bool {
    if is_windows_store_python_alias(path) {
        return false;
    }
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    let usable = metadata.is_file() && metadata.len() > 0;
    #[cfg(unix)]
    let usable = {
        use std::os::unix::fs::PermissionsExt;
        usable && metadata.permissions().mode() & 0o111 != 0
    };
    usable
}

fn resolve_python_executable(
    override_path: Option<&Path>,
    search_path: Option<&OsStr>,
) -> Option<PathBuf> {
    if let Some(path) = override_path.filter(|path| path.is_absolute()) {
        let candidate = if cfg!(windows) && path.extension().is_none() {
            path.with_extension("exe")
        } else {
            path.to_path_buf()
        };
        if is_usable_python(&candidate) {
            return Some(candidate);
        }
    }

    let names: &[&str] = if cfg!(windows) {
        &["python.exe", "python3.exe"]
    } else {
        &["python3"]
    };
    env::split_paths(search_path?)
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .filter_map(|candidate| std::path::absolute(candidate).ok())
        .find(|path| is_usable_python(path))
}

fn worker_command(app: &AppHandle) -> Result<Command, String> {
    let resource = app
        .path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("sidecar"));
    let local = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("sidecar"));
    let development =
        cfg!(debug_assertions).then(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../sidecar"));
    let directories = [resource.as_ref(), local.as_ref(), development.as_ref()];
    let binary_name = format!("inkos-ocr-worker{}", env::consts::EXE_SUFFIX);
    let binary = directories
        .iter()
        .flatten()
        .map(|dir| dir.join(&binary_name))
        .find(|path| path.is_file());
    let mut command = if let Some(binary) = binary {
        Command::new(binary)
    } else {
        let script = directories
            .iter()
            .flatten()
            .map(|dir| dir.join("ocr_worker.py"))
            .find(|path| path.is_file())
            .ok_or_else(|| "Local OCR worker is unavailable".to_owned())?;
        let python = resolve_python_executable(
            env::var_os("INKOS_OCR_PYTHON").as_deref().map(Path::new),
            env::var_os("PATH").as_deref(),
        )
        .ok_or_else(|| "Local OCR Python runtime is unavailable".to_owned())?;
        let mut python_command = Command::new(python);
        python_command.arg("-u").arg(script);
        python_command
    };
    if env::var_os("INKOS_OCR_MODEL_DIR").is_none() {
        if let Some(models) = directories
            .iter()
            .flatten()
            .map(|dir| dir.join("models"))
            .find(|path| path.is_dir())
        {
            command.env("INKOS_OCR_MODEL_DIR", models);
        }
    }
    Ok(command)
}

struct StartupFailure {
    error: String,
    retry_after: Instant,
}

#[derive(Default)]
struct LocalOcrState {
    worker: Option<OcrWorker>,
    startup_failure: Option<StartupFailure>,
}

impl LocalOcrState {
    fn record_startup_failure(&mut self, now: Instant, error: &str) {
        self.startup_failure = Some(StartupFailure {
            error: error.to_owned(),
            retry_after: now + STARTUP_RETRY_DELAY,
        });
    }

    fn worker_or_start(
        &mut self,
        now: Instant,
        start: impl FnOnce() -> Result<OcrWorker, String>,
    ) -> Result<&mut OcrWorker, String> {
        if let Some(failure) = &self.startup_failure {
            if now < failure.retry_after {
                return Err(failure.error.clone());
            }
        }
        if self.worker.is_none() {
            match start() {
                Ok(worker) => {
                    self.startup_failure = None;
                    self.worker = Some(worker);
                }
                Err(error) => {
                    self.record_startup_failure(now, &error);
                    return Err(error);
                }
            }
        }
        Ok(self.worker.as_mut().expect("OCR worker is initialized"))
    }
}

#[derive(Default)]
pub struct LocalOcr(Mutex<LocalOcrState>);

#[tauri::command]
pub async fn run_local_ocr_cluster(
    app: AppHandle,
    request: OcrRequest,
) -> Result<OcrResponse, String> {
    if request.cluster_id.is_empty() || request.cluster_id.len() > 256 {
        return Err("Invalid OCR cluster ID".to_owned());
    }
    if request.image_base64.is_empty() || request.image_base64.len() > MAX_IMAGE_BASE64 {
        return Err("Invalid OCR image size".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let service = app.state::<LocalOcr>();
        let mut state = service.0.lock().map_err(|err| err.to_string())?;
        let worker = state.worker_or_start(Instant::now(), || OcrWorker::start(&app))?;
        match worker.exchange(&request) {
            Ok(WorkerResponse::Transcription(result))
                if result.cluster_id == request.cluster_id =>
            {
                worker.has_responded = true;
                Ok(*result)
            }
            Ok(WorkerResponse::Error { error }) => {
                worker.has_responded = true;
                Err(error)
            }
            response => {
                let startup_failed = !worker.has_responded;
                let error = response
                    .err()
                    .unwrap_or_else(|| "Mismatched OCR response".to_owned());
                state.worker = None;
                if startup_failed {
                    state.record_startup_failure(Instant::now(), &error);
                }
                Err(error)
            }
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::fs;

    const PROTOCOL_SCHEMA_JSON: &str = include_str!("../../sidecar/protocol.schema.json");
    const PROTOCOL_FIXTURES_JSON: &str = include_str!("../../sidecar/protocol.fixtures.json");

    #[test]
    fn detects_windows_store_aliases_with_either_path_separator() {
        assert!(is_windows_store_python_alias(Path::new(
            r"C:\Users\User\AppData\Local\Microsoft\WindowsApps\python.exe"
        )));
        assert!(is_windows_store_python_alias(Path::new(
            r"C:/Users/User/AppData/Local/mIcRoSoFt\WiNdOwSaPpS/python3.exe"
        )));
        assert!(!is_windows_store_python_alias(Path::new(
            r"C:\Microsoft\WindowsAppsBackup\python.exe"
        )));
        assert!(!is_windows_store_python_alias(Path::new(
            r"C:\Programs\WindowsApps\python.exe"
        )));
    }

    #[test]
    fn resolves_python_skipping_store_aliases_and_empty_executables() {
        struct FixtureDirectory(PathBuf);

        impl Drop for FixtureDirectory {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        fn write_executable(path: &Path) {
            fs::write(path, b"python executable fixture").expect("write executable fixture");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))
                    .expect("mark fixture executable");
            }
        }

        let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&target).expect("create target directory");
        let directory = target.join(format!("ocr-python-resolution-{}", std::process::id()));
        fs::create_dir(&directory).expect("create Python resolution fixture directory");
        let fixture = FixtureDirectory(directory);
        let aliases = fixture.0.join("Microsoft").join("WindowsApps");
        let stubs = fixture.0.join("stubs");
        let install = fixture.0.join("python install");
        for dir in [&aliases, &stubs, &install] {
            fs::create_dir_all(dir).expect("create PATH entry");
        }

        let name = if cfg!(windows) {
            "python.exe"
        } else {
            "python3"
        };
        let alternate_name = if cfg!(windows) {
            "python3.exe"
        } else {
            "python3"
        };
        let alias = aliases.join(name);
        let stub = stubs.join(name);
        let executable = install.join(alternate_name);
        let override_path = fixture
            .0
            .join("custom-python")
            .with_extension(env::consts::EXE_EXTENSION);
        write_executable(&alias);
        fs::write(&stub, []).expect("write empty executable");
        write_executable(&executable);
        write_executable(&override_path);

        let invalid_path = env::join_paths([&aliases, &stubs]).expect("build invalid PATH");
        let search_path = env::join_paths([&aliases, &stubs, &install]).expect("build PATH");
        assert_eq!(
            resolve_python_executable(Some(&alias), Some(&invalid_path)),
            None
        );
        assert_eq!(
            resolve_python_executable(Some(&stub), Some(&invalid_path)),
            None
        );
        assert_eq!(
            resolve_python_executable(None, Some(&search_path)),
            Some(executable.clone())
        );
        assert_eq!(
            resolve_python_executable(Some(&alias), Some(&search_path)),
            Some(executable)
        );
        assert_eq!(
            resolve_python_executable(Some(&override_path), Some(&search_path)),
            Some(override_path)
        );
    }

    #[test]
    fn caches_startup_failure_until_retry_delay_elapses() {
        let mut state = LocalOcrState::default();
        let start = Instant::now();
        let unavailable = "Local OCR Python runtime is unavailable";
        let retry = start + STARTUP_RETRY_DELAY;
        let unexpected_probe = || panic!("cached startup failure should skip the probe");
        assert_eq!(
            state
                .worker_or_start(start, || Err(unavailable.to_owned()))
                .err()
                .as_deref(),
            Some(unavailable)
        );
        assert_eq!(
            state
                .worker_or_start(retry - Duration::from_millis(1), unexpected_probe)
                .err()
                .as_deref(),
            Some(unavailable)
        );
        assert_eq!(
            state
                .worker_or_start(retry, || Err("new startup failure".to_owned()))
                .err()
                .as_deref(),
            Some("new startup failure")
        );
        assert_eq!(
            state
                .worker_or_start(retry + Duration::from_secs(1), unexpected_probe)
                .err()
                .as_deref(),
            Some("new startup failure")
        );
    }

    #[test]
    fn round_trips_evaluation_fields_and_all_engines() {
        let request = OcrRequest {
            cluster_id: "formula-1".to_owned(),
            engine: OcrEngine::RapidLatexOcr,
            image_base64: "AA==".to_owned(),
            mode: Some(OcrMode::Formula),
            evaluate: Some(true),
        };
        let serialized_req = serde_json::to_value(&request).expect("serialize request");
        assert_eq!(serialized_req["engine"], "rapid-latex-ocr");
        assert_eq!(serialized_req["evaluate"], true);
        let decoded_req: OcrRequest =
            serde_json::from_value(serialized_req).expect("deserialize request");
        assert_eq!(decoded_req, request);

        let auto_req = OcrRequest {
            cluster_id: "auto-1".to_owned(),
            engine: OcrEngine::Auto,
            image_base64: "AA==".to_owned(),
            mode: Some(OcrMode::Auto),
            evaluate: Some(false),
        };
        let serialized_auto = serde_json::to_value(&auto_req).expect("serialize auto request");
        assert_eq!(serialized_auto["engine"], "auto");
        assert_eq!(serialized_auto["evaluate"], false);
        assert_eq!(
            serde_json::from_value::<OcrRequest>(serialized_auto).expect("deserialize auto"),
            auto_req
        );

        let response = OcrResponse {
            cluster_id: "formula-1".to_owned(),
            engine: Some(OcrEngine::RapidLatexOcr),
            text: "1+1=2".to_owned(),
            latex: Some("1+1=2".to_owned()),
            detail: None,
            evaluated: Some(MathEvalResult {
                exact: Some("2".to_owned()),
                numeric: Some("2".to_owned()),
                latex: Some("\\approx 2".to_owned()),
                approximate: Some(false),
                eval_status: Some("ok".to_owned()),
                eval_error: None,
            }),
            eval_status: Some("ok".to_owned()),
            eval_error: Some("none".to_owned()),
            available: Some(true),
        };
        let serialized_res = serde_json::to_value(&response).expect("serialize response");
        assert_eq!(serialized_res["evalStatus"], "ok");
        assert_eq!(serialized_res["evalError"], "none");
        assert_eq!(serialized_res["available"], true);
        assert_eq!(serialized_res["engine"], "rapid-latex-ocr");
        assert_eq!(serialized_res["evaluated"]["exact"], "2");
        assert_eq!(serialized_res["evaluated"]["evalStatus"], "ok");
        let decoded_res: OcrResponse =
            serde_json::from_value(serialized_res).expect("deserialize response");
        assert_eq!(decoded_res, response);
    }

    #[test]
    fn validates_against_shared_protocol_schema_and_fixtures() {
        let schema: Value =
            serde_json::from_str(PROTOCOL_SCHEMA_JSON).expect("parse protocol.schema.json");
        let fixtures: Value =
            serde_json::from_str(PROTOCOL_FIXTURES_JSON).expect("parse protocol.fixtures.json");

        let schema_engines = schema["$defs"]["OcrEngine"]["enum"]
            .as_array()
            .expect("OcrEngine enum array");
        for engine_val in schema_engines {
            let parsed: OcrEngine =
                serde_json::from_value(engine_val.clone()).expect("deserialize schema engine");
            assert_eq!(
                serde_json::to_value(&parsed).expect("reserialize engine"),
                *engine_val
            );
        }

        let schema_modes = schema["$defs"]["OcrMode"]["enum"]
            .as_array()
            .expect("OcrMode enum array");
        for mode_val in schema_modes {
            let parsed: OcrMode =
                serde_json::from_value(mode_val.clone()).expect("deserialize schema mode");
            assert_eq!(
                serde_json::to_value(&parsed).expect("reserialize mode"),
                *mode_val
            );
        }

        let request_props = schema["$defs"]["OcrRequest"]["properties"]
            .as_object()
            .expect("OcrRequest properties");
        for fixture in fixtures["requests"].as_array().expect("requests array") {
            let parsed: OcrRequest =
                serde_json::from_value(fixture.clone()).expect("parse request fixture");
            let reserialized = serde_json::to_value(&parsed).expect("reserialize request");
            for key in reserialized.as_object().expect("object").keys() {
                assert!(
                    request_props.contains_key(key),
                    "Unexpected OcrRequest field {key} not in schema"
                );
            }
            assert_eq!(reserialized, *fixture);
        }

        let response_props = schema["$defs"]["OcrResponse"]["properties"]
            .as_object()
            .expect("OcrResponse properties");
        for fixture in fixtures["responses"].as_array().expect("responses array") {
            let worker_reply: WorkerResponse =
                serde_json::from_value(fixture.clone()).expect("parse response fixture");
            let parsed = match worker_reply {
                WorkerResponse::Transcription(resp) => resp,
                WorkerResponse::Error { error } => {
                    panic!("expected transcription, got error: {error}")
                }
            };
            let reserialized = serde_json::to_value(&parsed).expect("reserialize response");
            for key in reserialized.as_object().expect("object").keys() {
                assert!(
                    response_props.contains_key(key),
                    "Unexpected OcrResponse field {key} not in schema"
                );
            }
            assert_eq!(
                reserialized["clusterId"], fixture["clusterId"],
                "clusterId preserved"
            );
            assert_eq!(reserialized["text"], fixture["text"], "text preserved");
            for key in ["engine", "latex", "detail", "available", "evalStatus", "evalError", "evaluated"] {
                if let Some(value) = fixture.get(key) {
                    assert_eq!(reserialized[key], *value, "{key} preserved");
                }
            }
            if let Some(status) = fixture.get("evalStatus") {
                assert_eq!(reserialized["evalStatus"], *status);
            }
            if let Some(evaluated) = fixture.get("evaluated") {
                assert_eq!(reserialized["evaluated"], *evaluated);
            }
            if let Some(available) = fixture.get("available") {
                assert_eq!(reserialized["available"], *available);
            }
        }
    }
}
