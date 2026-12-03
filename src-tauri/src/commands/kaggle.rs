use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use log::{info, warn, error};
use tauri::{AppHandle, Manager};

// ---------------------------------------------------------------------------
// Data models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleAccount {
    pub id: String,
    pub label: String,
    pub username: String,
    pub auth_method: String, // "legacy_key" | "api_token" | "oauth"
    pub source: String,      // "managed" (app store) | "global" (~/.kaggle)
    pub key_hint: String,    // e.g. "••••abcd" — never the full secret
    pub is_active_global: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleActiveGlobal {
    pub username: String,
    pub source: String, // "env_token" | "access_token" | "legacy_key" | "oauth" | "cli_env" | "none"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleQuota {
    pub resource: String, // "GPU" | "TPU"
    pub used_hours: f64,
    pub remaining_hours: f64,
    pub total_hours: f64,
    pub refresh_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountRunningInfo {
    pub account_id: String,
    pub running_count: usize,
    pub queued_count: usize,
    pub kernels: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct AccountMeta {
    id: String,
    label: String,
    username: String,
    auth_method: String,
    created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct ActivePointer {
    id: String,
    username: String,
    set_at: String,
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/// Root directory for accounts managed by this app:
/// <app_data_dir>/kaggle/accounts/<id>/
fn accounts_root(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    Ok(data_dir.join("kaggle").join("accounts"))
}

fn account_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(format!("Invalid account id: {}", id));
    }
    Ok(accounts_root(app)?.join(id))
}

fn id_from_label(label: &str) -> String {
    let mut slug = String::new();
    for c in label.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    while slug.starts_with('-') {
        slug.remove(0);
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        slug = "account".to_string();
    }
    slug
}

/// Generate an unused id: "<slug>", "<slug>-2", "<slug>-3", ...
fn unique_id(app: &AppHandle, label: &str) -> Result<String, String> {
    let slug = id_from_label(label);
    let root = accounts_root(app)?;
    let mut id = slug.clone();
    let mut n = 2;
    while root.join(&id).exists() {
        id = format!("{}-{}", slug, n);
        n += 1;
    }
    Ok(id)
}

fn now_unix() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

fn read_account_meta(dir: &Path) -> Result<AccountMeta, String> {
    let path = dir.join("account.json");
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse account.json: {}", e))
}

fn write_account_meta(dir: &Path, meta: &AccountMeta) -> Result<(), String> {
    let path = dir.join("account.json");
    let raw = serde_json::to_string_pretty(meta)
        .map_err(|e| format!("Failed to serialize account.json: {}", e))?;
    fs::write(&path, raw)
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

fn secure_write(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
    }
    fs::write(path, content)
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    // Restrictive permissions on unix (best-effort, ignored on Windows)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Read {"username": "...", "key": "..."} from a kaggle.json file
fn read_kaggle_json(path: &Path) -> Option<(String, String)> {
    let raw = fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let username = v.get("username")?.as_str()?.to_string();
    let key = v.get("key")?.as_str()?.to_string();
    if username.is_empty() || key.is_empty() {
        return None;
    }
    Some((username, key))
}

/// Read a top-level string field from a JSON file
fn read_json_string_field(path: &Path, field: &str) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let s = v.get(field)?.as_str()?.to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn secret_hint(secret: &str) -> String {
    let n = secret.chars().count();
    if n <= 4 {
        "••••".to_string()
    } else {
        let tail: String = secret.chars().skip(n - 4).collect();
        format!("••••{}", tail)
    }
}

/// Home kaggle dir (~/.kaggle on all platforms)
fn kaggle_home() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|h| h.join(".kaggle"))
        .ok_or_else(|| "Failed to resolve home directory".to_string())
}

// ---------------------------------------------------------------------------
// Command construction
// ---------------------------------------------------------------------------

/// Build a Command that runs `kaggle` against the account's credentials by
/// injecting environment variables (never mutating ~/.kaggle for data calls).
fn kaggle_command_for_account(app: &AppHandle, account_id: &str) -> Result<Command, String> {
    if let Some(meta) = try_read_account_meta_for(app, account_id) {
        let dir = account_dir(app, account_id)?;
        let mut cmd = crate::utils::create_command("kaggle");
        cmd.env("PYTHONIOENCODING", "utf-8");
        match meta.auth_method.as_str() {
            "legacy_key" => {
                // The CLI reads <KAGGLE_CONFIG_DIR>/kaggle.json.
                // KAGGLE_API_TOKEN has HIGHER priority than the legacy key,
                // so it must be removed to avoid overriding this account.
                cmd.env("KAGGLE_CONFIG_DIR", &dir);
                cmd.env_remove("KAGGLE_API_TOKEN");
            }
            "api_token" => {
                let token_path = dir.join("token");
                let token = fs::read_to_string(&token_path)
                    .map_err(|e| format!("Failed to read token file: {}", e))?
                    .trim()
                    .to_string();
                cmd.env("KAGGLE_API_TOKEN", token);
                cmd.env_remove("KAGGLE_USERNAME");
                cmd.env_remove("KAGGLE_KEY");
            }
            _ => {
                // "global" accounts: run with default env (auth resolves
                // from ~/.kaggle itself thanks to the CLI's built-in OAuth
                // credentials flow).
            }
        }
        Ok(cmd)
    } else {
        Err(format!("Account not found: {}", account_id))
    }
}

fn python_command_for_account(app: &AppHandle, account_id: &str) -> Result<Command, String> {
    if let Some(meta) = try_read_account_meta_for(app, account_id) {
        let dir = account_dir(app, account_id)?;
        let mut cmd = crate::utils::create_command("python");
        cmd.env("PYTHONIOENCODING", "utf-8");
        match meta.auth_method.as_str() {
            "legacy_key" => {
                cmd.env("KAGGLE_CONFIG_DIR", &dir);
                cmd.env_remove("KAGGLE_API_TOKEN");
            }
            "api_token" => {
                let token_path = dir.join("token");
                let token = fs::read_to_string(&token_path)
                    .map_err(|e| format!("Failed to read token file: {}", e))?
                    .trim()
                    .to_string();
                cmd.env("KAGGLE_API_TOKEN", token);
                cmd.env_remove("KAGGLE_USERNAME");
                cmd.env_remove("KAGGLE_KEY");
            }
            _ => {}
        }
        Ok(cmd)
    } else {
        Err(format!("Account not found: {}", account_id))
    }
}

fn try_read_account_meta_for(app: &AppHandle, id: &str) -> Option<AccountMeta> {
    let dir = account_dir(app, id).ok()?;
    read_account_meta(&dir).ok()
}

fn run_command(mut cmd: Command, args: &[&str]) -> Result<Output, String> {
    cmd.args(args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.output()
        .map_err(|e| format!("Failed to execute kaggle CLI: {}", e))
}

// ---------------------------------------------------------------------------
// Verification (used by add-account)
// ---------------------------------------------------------------------------

/// Verify credentials by making a real authenticated call.
/// First tries `kaggle quota -v` (2.x). If the CLI is an old 1.x that has no
/// "quota" command, falls back to `kaggle competitions list -q -v`.
fn verify_credentials<F: Fn() -> Command>(make_cmd: F) -> Result<(), String> {
    let out = run_command(make_cmd(), &["quota", "-v"])?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let unknown_quota = stderr.contains("invalid choice") || stderr.contains("unrecognized");
    if !unknown_quota {
        return Err(format!("Verification failed: {}", stderr.trim()));
    }
    let out2 = run_command(make_cmd(), &["competitions", "list", "-q", "-v"])?;
    if out2.status.success() {
        return Ok(());
    }
    let stderr2 = String::from_utf8_lossy(&out2.stderr).to_string();
    Err(format!("Verification failed: {}", stderr2.trim()))
}

/// Extract username from `kaggle config view` output (line "- username: <value>")
fn parse_config_username(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let line = line.trim();
        if line.starts_with("- username") {
            let rest = line.strip_prefix("- username").unwrap_or("");
            let val = rest.trim_start_matches(':').trim();
            if !val.is_empty() && val != "None" {
                return Some(val.to_string());
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Global (~/.kaggle) detection
// ---------------------------------------------------------------------------

fn detect_active_global() -> KaggleActiveGlobal {
    let home = match kaggle_home() {
        Ok(p) => p,
        Err(_) => {
            return KaggleActiveGlobal {
                username: String::new(),
                source: "none".to_string(),
            }
        }
    };

    // 1. KAGGLE_API_TOKEN env var set at app launch has the highest priority.
    if let Ok(tok) = std::env::var("KAGGLE_API_TOKEN") {
        if !tok.trim().is_empty() {
            return KaggleActiveGlobal {
                username: String::new(),
                source: "env_token".to_string(),
            };
        }
    }

    // 2. ~/.kaggle/access_token (or access_token.txt)
    if home.join("access_token").exists() || home.join("access_token.txt").exists() {
        return KaggleActiveGlobal {
            username: String::new(),
            source: "access_token".to_string(),
        };
    }

    // 3. ~/.kaggle/kaggle.json (legacy API key)
    if let Some((username, _key)) = read_kaggle_json(&home.join("kaggle.json")) {
        return KaggleActiveGlobal {
            username,
            source: "legacy_key".to_string(),
        };
    }

    // 4. ~/.kaggle/credentials.json (OAuth refresh token from `kaggle auth login`)
    if home.join("credentials.json").exists() {
        let username = read_json_string_field(&home.join("credentials.json"), "username")
            .unwrap_or_default();
        return KaggleActiveGlobal {
            username,
            source: "oauth".to_string(),
        };
    }

    KaggleActiveGlobal {
        username: String::new(),
        source: "cli_env".to_string(),
    }
}

/// Backup an existing file next to itself, then replace it with `content`.
fn backup_and_write(path: &Path, content: &str) -> Result<(), String> {
    if path.exists() {
        let ts = now_unix();
        let backup = path.with_file_name(format!(
            "{}.bak-{}",
            path.file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_else(|| "file".to_string()),
            ts
        ));
        fs::copy(path, &backup)
            .map_err(|e| format!("Failed to backup {}: {}", path.display(), e))?;
        info!("Backed up {} -> {}", path.display(), backup.display());
    }
    secure_write(path, content)
}

fn read_active_pointer(app: &AppHandle) -> Option<ActivePointer> {
    let root = accounts_root(app).ok()?.parent()?.to_path_buf().join("active.json");
    let raw = fs::read_to_string(root).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_active_pointer(app: &AppHandle, pointer: &ActivePointer) -> Result<(), String> {
    let root = accounts_root(app)?;
    let path = root
        .parent()
        .ok_or("Invalid accounts root")?
        .join("active.json");
    let raw = serde_json::to_string_pretty(pointer)
        .map_err(|e| format!("Failed to serialize active.json: {}", e))?;
    fs::write(&path, raw).map_err(|e| format!("Failed to write active.json: {}", e))
}

// ---------------------------------------------------------------------------
// Commands: CLI availability
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn kaggle_cli_available() -> Result<bool, String> {
    info!("Checking kaggle CLI availability");
    let mut cmd = crate::utils::create_command("kaggle");
    cmd.env("PYTHONIOENCODING", "utf-8");
    match cmd.args(["--version"]).output() {
        Ok(out) => Ok(out.status.success()),
        Err(_) => Ok(false),
    }
}

// ---------------------------------------------------------------------------
// Commands: list accounts
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn kaggle_list_accounts(app: AppHandle) -> Result<Vec<KaggleAccount>, String> {
    info!("Listing Kaggle accounts");
    let active = detect_active_global();
    let pointer = read_active_pointer(&app).map(|p| p.id).unwrap_or_default();

    let mut accounts: Vec<KaggleAccount> = Vec::new();

    // 1. Managed accounts (<app_data>/kaggle/accounts/*)
    let root = accounts_root(&app)?;
    if root.is_dir() {
        let mut entries: Vec<PathBuf> = fs::read_dir(&root)
            .map_err(|e| format!("Failed to read accounts dir: {}", e))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.is_dir())
            .collect();
        entries.sort_by_key(|p| p.file_name().map(|f| f.to_string_lossy().to_string()));

        for dir in entries {
            let meta = match read_account_meta(&dir) {
                Ok(m) => m,
                Err(_) => continue, // skip invalid dirs silently
            };
            let key_hint = match meta.auth_method.as_str() {
                "legacy_key" => read_kaggle_json(&dir.join("kaggle.json"))
                    .map(|(_, k)| secret_hint(&k))
                    .unwrap_or_default(),
                "api_token" => fs::read_to_string(dir.join("token"))
                    .map(|t| secret_hint(t.trim()))
                    .unwrap_or_default(),
                _ => String::new(),
            };
            let username_matches = !meta.username.is_empty()
                && meta.username == active.username
                && !active.username.is_empty();
            let is_active_global = username_matches || pointer == meta.id;
            accounts.push(KaggleAccount {
                id: meta.id,
                label: meta.label,
                username: meta.username,
                auth_method: meta.auth_method,
                source: "managed".to_string(),
                key_hint,
                is_active_global,
                created_at: meta.created_at,
            });
        }
    }

    // 2. Virtual "global" entries — what the plain CLI currently sees in ~/.kaggle.
    //    These are read-only views (imported/managed externally by the user).
    let managed_usernames: Vec<String> = accounts.iter().map(|a| a.username.clone()).collect();

    if let Ok(home) = kaggle_home() {
        // Legacy kaggle.json in ~/.kaggle
        if let Some((username, key)) = read_kaggle_json(&home.join("kaggle.json")) {
            if !managed_usernames.contains(&username) {
                accounts.push(KaggleAccount {
                    id: "global-legacy".to_string(),
                    label: "(~/.kaggle legacy key)".to_string(),
                    username,
                    auth_method: "legacy_key".to_string(),
                    source: "global".to_string(),
                    key_hint: secret_hint(&key),
                    is_active_global: active.source == "legacy_key",
                    created_at: String::new(),
                });
            }
        }
        // OAuth credentials.json in ~/.kaggle
        if home.join("credentials.json").exists() {
            let username = read_json_string_field(&home.join("credentials.json"), "username")
                .unwrap_or_default();
            if !managed_usernames.contains(&username) {
                accounts.push(KaggleAccount {
                    id: "global-oauth".to_string(),
                    label: "(~/.kaggle OAuth)".to_string(),
                    username,
                    auth_method: "oauth".to_string(),
                    source: "global".to_string(),
                    key_hint: String::new(),
                    is_active_global: active.source == "oauth",
                    created_at: String::new(),
                });
            }
        }
        // A dangling access_token without matching account above
        if active.source == "access_token"
            && !accounts.iter().any(|a| a.auth_method == "api_token")
        {
            accounts.push(KaggleAccount {
                id: "global-token".to_string(),
                label: "(~/.kaggle access token)".to_string(),
                username: String::new(),
                auth_method: "api_token".to_string(),
                source: "global".to_string(),
                key_hint: String::new(),
                is_active_global: true,
                created_at: String::new(),
            });
        }
    }

    Ok(accounts)
}

// ---------------------------------------------------------------------------
// Commands: get active global
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn kaggle_get_active_global() -> Result<KaggleActiveGlobal, String> {
    Ok(detect_active_global())
}

// ---------------------------------------------------------------------------
// Commands: add accounts
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn kaggle_add_account(
    app: AppHandle,
    label: String,
    username: String,
    key: String,
) -> Result<KaggleAccount, String> {
    info!("Adding Kaggle account (legacy key): {}", label);
    let label = label.trim().to_string();
    let username = username.trim().to_string();
    let key = key.trim().to_string();
    if label.is_empty() || username.is_empty() || key.is_empty() {
        return Err("Label, username and key are all required.".to_string());
    }

    let id = unique_id(&app, &label)?;
    let dir = account_dir(&app, &id)?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create account dir: {}", e))?;

    // Write the real kaggle.json (the format the CLI reads)
    let kaggle_json = serde_json::json!({ "username": username, "key": key });
    let kaggle_json_raw = serde_json::to_string_pretty(&kaggle_json)
        .map_err(|e| format!("Failed to serialize kaggle.json: {}", e))?;
    secure_write(&dir.join("kaggle.json"), &kaggle_json_raw)?;

    // Verify with a real authenticated CLI call
    let verify_err = verify_credentials(|| {
        let mut cmd = crate::utils::create_command("kaggle");
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.env("KAGGLE_CONFIG_DIR", &dir);
        cmd.env_remove("KAGGLE_API_TOKEN");
        cmd
    });
    if let Err(verify_err) = verify_err {
        // Rollback: remove the half-created account dir
        let _ = fs::remove_dir_all(&dir);
        return Err(verify_err);
    }

    // Capture the actual credentials state via config view (extra sanity log)
    let mut view_cmd = crate::utils::create_command("kaggle");
    view_cmd.env("PYTHONIOENCODING", "utf-8");
    view_cmd.env("KAGGLE_CONFIG_DIR", &dir);
    view_cmd.env_remove("KAGGLE_API_TOKEN");
    if let Ok(out) = run_command(view_cmd, &["config", "view"]) {
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            error!("kaggle config view stderr: {}", stderr);
        }
    }

    let meta = AccountMeta {
        id: id.clone(),
        label: label.clone(),
        username: username.clone(),
        auth_method: "legacy_key".to_string(),
        created_at: now_unix(),
    };
    write_account_meta(&dir, &meta)?;

    Ok(KaggleAccount {
        id,
        label: meta.label,
        username: meta.username,
        auth_method: meta.auth_method,
        source: "managed".to_string(),
        key_hint: secret_hint(&key),
        is_active_global: false,
        created_at: meta.created_at,
    })
}

#[tauri::command]
pub async fn kaggle_add_token_account(
    app: AppHandle,
    label: String,
    token: String,
) -> Result<KaggleAccount, String> {
    info!("Adding Kaggle account (API token): {}", label);
    let label = label.trim().to_string();
    let token = token.trim().to_string();
    if label.is_empty() || token.is_empty() {
        return Err("Label and token are both required.".to_string());
    }

    let id = unique_id(&app, &label)?;
    let dir = account_dir(&app, &id)?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create account dir: {}", e))?;

    secure_write(&dir.join("token"), &token)?;

    // Verify with a real authenticated CLI call
    let verify_err = verify_credentials(|| {
        let mut cmd = crate::utils::create_command("kaggle");
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.env("KAGGLE_API_TOKEN", &token);
        cmd.env_remove("KAGGLE_USERNAME");
        cmd.env_remove("KAGGLE_KEY");
        cmd
    });
    if let Err(verify_err) = verify_err {
        let _ = fs::remove_dir_all(&dir);
        return Err(verify_err);
    }

    // Token mode: username is resolved server-side by token introspection,
    // so pull it out of `kaggle config view`.
    let mut view_cmd = crate::utils::create_command("kaggle");
    view_cmd.env("PYTHONIOENCODING", "utf-8");
    view_cmd.env("KAGGLE_API_TOKEN", &token);
    view_cmd.env_remove("KAGGLE_USERNAME");
    view_cmd.env_remove("KAGGLE_KEY");
    let username = match run_command(view_cmd, &["config", "view"]) {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            parse_config_username(&stdout).unwrap_or_default()
        }
        _ => String::new(),
    };

    let meta = AccountMeta {
        id: id.clone(),
        label: label.clone(),
        username: username.clone(),
        auth_method: "api_token".to_string(),
        created_at: now_unix(),
    };
    write_account_meta(&dir, &meta)?;

    Ok(KaggleAccount {
        id,
        label: meta.label,
        username: meta.username,
        auth_method: meta.auth_method,
        source: "managed".to_string(),
        key_hint: secret_hint(&token),
        is_active_global: false,
        created_at: meta.created_at,
    })
}

// ---------------------------------------------------------------------------
// Commands: update / remove account
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn kaggle_update_account(
    app: AppHandle,
    account_id: String,
    label: String,
) -> Result<(), String> {
    info!("Updating Kaggle account label: {} -> {}", account_id, label);
    let dir = account_dir(&app, &account_id)?;
    let mut meta = read_account_meta(&dir)?;
    meta.label = label.trim().to_string();
    if meta.label.is_empty() {
        return Err("Label cannot be empty.".to_string());
    }
    write_account_meta(&dir, &meta)
}

#[tauri::command]
pub async fn kaggle_remove_account(app: AppHandle, account_id: String) -> Result<(), String> {
    info!("Removing Kaggle account: {}", account_id);
    if account_id.starts_with("global") {
        return Err(
            "This is a global (~/.kaggle) account — not managed by the app. \
             Remove it yourself via `kaggle auth revoke` or delete ~/.kaggle/kaggle.json."
                .to_string(),
        );
    }
    let dir = account_dir(&app, &account_id)?;
    fs::remove_dir_all(&dir)
        .map_err(|e| format!("Failed to remove account dir: {}", e))?;

    // Clear the active pointer if it pointed at this account
    if let Some(p) = read_active_pointer(&app) {
        if p.id == account_id {
            let _ = fs::remove_file(
                accounts_root(&app)?
                    .parent()
                    .unwrap()
                    .join("active.json"),
            );
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Commands: set active account (global ~/.kaggle switch)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn kaggle_set_active_account(app: AppHandle, account_id: String) -> Result<String, String> {
    info!("Setting active global Kaggle account: {}", account_id);
    let dir = account_dir(&app, &account_id)?;
    let meta = read_account_meta(&dir)?;
    let home = kaggle_home()?;
    fs::create_dir_all(&home)
        .map_err(|e| format!("Failed to create ~/.kaggle: {}", e))?;

    match meta.auth_method.as_str() {
        "legacy_key" => {
            let json = dir.join("kaggle.json");
            let content = fs::read_to_string(&json)
                .map_err(|e| format!("Failed to read account kaggle.json: {}", e))?;
            backup_and_write(&home.join("kaggle.json"), &content)?;
            // access_token outranks the legacy key, so park it aside
            for name in ["access_token", "access_token.txt"] {
                let p = home.join(name);
                if p.exists() {
                    let ts = now_unix();
                    let backup = home.join(format!("{}.bak-{}", name, ts));
                    let _ = fs::rename(&p, &backup);
                    info!("Parked aside {} -> {}", p.display(), backup.display());
                }
            }
        }
        "api_token" => {
            let token_path = dir.join("token");
            let token = fs::read_to_string(&token_path)
                .map_err(|e| format!("Failed to read account token: {}", e))?;
            backup_and_write(&home.join("access_token"), token.trim())?;
        }
        other => return Err(format!("Account type '{}' cannot be set active.", other)),
    }

    write_active_pointer(
        &app,
        &ActivePointer {
            id: meta.id.clone(),
            username: meta.username.clone(),
            set_at: now_unix(),
        },
    )?;

    Ok(meta.username)
}

// ---------------------------------------------------------------------------
// Commands: quota
// ---------------------------------------------------------------------------

fn parse_hours(value: &serde_json::Value) -> Option<f64> {
    match value {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => {
            let t = s.trim().trim_end_matches('h').trim();
            t.parse::<f64>().ok()
        }
        _ => None,
    }
}

fn parse_quota_json(stdout: &str) -> Result<Option<Vec<KaggleQuota>>, ()> {
    // Some CLI versions may print warnings before the JSON array — locate the first '['
    let start = match stdout.find('[') {
        Some(i) => i,
        None => return Err(()),
    };
    let end = match stdout.rfind(']') {
        Some(i) => i,
        None => return Err(()),
    };
    let slice = &stdout[start..=end];
    let parsed: serde_json::Value = match serde_json::from_str(slice) {
        Ok(v) => v,
        Err(_) => return Err(()),
    };
    let arr = match parsed.as_array() {
        Some(a) => a,
        None => return Err(()),
    };

    let mut quotas = Vec::new();
    for item in arr {
        let resource = item
            .get("resource")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if resource.is_empty() {
            continue;
        }
        let used = item.get("used").and_then(parse_hours).unwrap_or(0.0);
        let remaining = item.get("remaining").and_then(parse_hours).unwrap_or(0.0);
        let total = item.get("total").and_then(parse_hours).unwrap_or(0.0);
        let refresh_at = item
            .get("refreshAt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        quotas.push(KaggleQuota {
            resource,
            used_hours: used,
            remaining_hours: remaining,
            total_hours: total,
            refresh_at,
        });
    }
    Ok(Some(quotas))
}

fn parse_quota_csv(stdout: &str) -> Vec<KaggleQuota> {
    let mut quotas = Vec::new();
    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("resource") {
            continue; // header or blank
        }
        let cols: Vec<&str> = line.split(',').collect();
        if cols.len() < 5 {
            continue;
        }
        let clean = |v: &str| v.trim().trim_matches('"').to_string();
        let resource = clean(cols[0]);
        if resource.is_empty() {
            continue;
        }
        let parse_h = |v: &str| v.trim().trim_matches('"').trim_end_matches('h').trim().parse::<f64>().unwrap_or(0.0);
        quotas.push(KaggleQuota {
            resource,
            used_hours: parse_h(cols[1]),
            remaining_hours: parse_h(cols[2]),
            total_hours: parse_h(cols[3]),
            refresh_at: clean(cols[4]),
        });
    }
    quotas
}

#[tauri::command]
pub async fn kaggle_quota(app: AppHandle, account_id: String) -> Result<Vec<KaggleQuota>, String> {
    info!("Fetching Kaggle quota for account: {}", account_id);

    let out = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["quota", "--format", "json"],
    )?;
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        if stdout.contains("No quota information available") {
            return Ok(Vec::new());
        }
        if let Ok(Some(quotas)) = parse_quota_json(&stdout) {
            return Ok(quotas);
        }
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        let unknown_format = stderr.contains("unrecognized") || stderr.contains("invalid choice");
        if !unknown_format && !stderr.contains("User cancelled") {
            return Err(format!("kaggle quota failed: {}", stderr.trim()));
        }
        // else: fall through to the -v fallback below
    }

    // Fallback: CSV output (`-v` is kept in CLI 2.x AND supported by legacy 1.x)
    let out2 = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["quota", "-v"],
    )?;
    if !out2.status.success() {
        let stderr = String::from_utf8_lossy(&out2.stderr).to_string();
        return Err(format!("kaggle quota failed: {}", stderr.trim()));
    }
    let stdout2 = String::from_utf8_lossy(&out2.stdout).to_string();
    if stdout2.contains("No quota information available") {
        return Ok(Vec::new());
    }
    Ok(parse_quota_csv(&stdout2))
}

// ---------------------------------------------------------------------------
// Part 2 — Kernels (run models on Kaggle GPU)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleKernel {
    #[serde(rename = "ref")]
    pub ref_: String, // "owner/slug"
    pub title: String,
    pub author: String,
    pub last_run_time: String,
    pub total_votes: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleKernelStatus {
    pub kernel: String,
    pub status: String,
    pub failure_message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleKernelOutputFile {
    pub name: String,
    pub size: String,
    pub creation_date: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleKernelVersion {
    pub version_number: u32,
    pub title: String,
    pub status: String,
    pub created_at: String,
    pub is_current: bool,
}

/// What the app writes into `kernel-metadata.json` before `kernels push`.
/// Keys follow the kaggle CLI 2.x metadata format (snake_case).
#[derive(Debug, Clone, Deserialize)]
pub struct KaggleKernelPushConfig {
    pub title: String,
    pub slug: String,
    pub language: String,   // "python" | "r"
    pub kernel_type: String, // "notebook" | "script"
    #[serde(default)]
    pub accelerator: String, // machine_shape, e.g. "NvidiaTeslaT4" (empty = default)
    #[serde(default = "der_true")]
    pub is_private: bool,
    #[serde(default = "der_true")]
    pub enable_internet: bool,
    pub code_file: String, // relative path inside the folder
    #[serde(default)]
    pub dataset_sources: Vec<String>,
    #[serde(default)]
    pub kernel_sources: Vec<String>,
}

fn der_true() -> bool {
    true
}

/// Quote-aware CSV line splitter (titles may contain commas).
fn split_csv_line(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    cur.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                cur.push(c);
            }
        } else {
            match c {
                '"' => in_quotes = true,
                ',' => {
                    out.push(cur.clone());
                    cur.clear();
                }
                _ => cur.push(c),
            }
        }
    }
    out.push(cur);
    out
}

/// Get a string field trying several key spellings (camelCase / snake_case).
fn json_str(v: &serde_json::Value, keys: &[&str]) -> String {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()) {
            return s.to_string();
        }
        if let Some(n) = v.get(*k).and_then(|x| x.as_f64()) {
            return format!("{}", n);
        }
    }
    String::new()
}

fn json_f64(v: &serde_json::Value, keys: &[&str]) -> f64 {
    for k in keys {
        if let Some(n) = v.get(*k).and_then(|x| x.as_f64()) {
            return n;
        }
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()) {
            if let Ok(n) = s.trim().parse::<f64>() {
                return n;
            }
        }
    }
    0.0
}

/// Parse a `kernels list` row (JSON object or CSV columns).
fn kernel_from_input(obj_or_cols: &serde_json::Value) -> Option<KaggleKernel> {
    if obj_or_cols.is_object() {
        return Some(KaggleKernel {
            ref_: json_str(obj_or_cols, &["ref"]),
            title: json_str(obj_or_cols, &["title"]),
            author: json_str(obj_or_cols, &["author"]),
            last_run_time: json_str(obj_or_cols, &["lastRunTime", "last_run_time"]),
            total_votes: json_f64(obj_or_cols, &["totalVotes", "total_votes"]),
        });
    }
    // CSV fallback: array of plain strings (built by the caller)
    if let Some(cols) = obj_or_cols.as_array() {
        if cols.len() >= 5 {
            return Some(KaggleKernel {
                ref_: cols[0].as_str().unwrap_or("").to_string(),
                title: cols[1].as_str().unwrap_or("").to_string(),
                author: cols[2].as_str().unwrap_or("").to_string(),
                last_run_time: cols[3].as_str().unwrap_or("").to_string(),
                total_votes: cols[4]
                    .as_str()
                    .unwrap_or("0")
                    .trim()
                    .parse()
                    .unwrap_or(0.0),
            });
        }
    }
    None
}

/// Resolve the account username needed to form "<username>/<slug>" kernel ids.
fn resolve_username_for(app: &AppHandle, account_id: &str) -> Result<String, String> {
    let dir = account_dir(app, account_id)?;
    let meta = read_account_meta(&dir)?;
    if !meta.username.is_empty() {
        return Ok(meta.username);
    }
    if meta.auth_method == "api_token" {
        // Token accounts may lack a stored username — try config view.
        let token = fs::read_to_string(dir.join("token"))
            .map_err(|e| format!("Failed to read token file: {}", e))?
            .trim()
            .to_string();
        let mut view_cmd = crate::utils::create_command("kaggle");
        view_cmd.env("PYTHONIOENCODING", "utf-8");
        view_cmd.env("KAGGLE_API_TOKEN", &token);
        view_cmd.env_remove("KAGGLE_USERNAME");
        view_cmd.env_remove("KAGGLE_KEY");
        if let Ok(out) = run_command(view_cmd, &["config", "view"]) {
            if out.status.success() {
                if let Some(u) = parse_config_username(&String::from_utf8_lossy(&out.stdout)) {
                    return Ok(u);
                }
            }
        }
    }
    Err("Cannot determine the account username (needed for kernel id)".to_string())
}

#[tauri::command]
pub async fn kaggle_kernels(app: AppHandle, account_id: String) -> Result<Vec<KaggleKernel>, String> {
    info!("Listing Kaggle kernels for account: {}", account_id);

    // Primary: JSON (kaggle >= 2.x) - sorted by dateRun so running/recent kernels are always first
    let out = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &[
            "kernels",
            "list",
            "-m",
            "--sort-by",
            "dateRun",
            "--page-size",
            "100",
            "--format",
            "json",
        ],
    )?;
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        if stdout.contains("Not found") {
            return Ok(Vec::new());
        }
        let start = stdout.find('[');
        let end = stdout.rfind(']');
        if let (Some(s), Some(e)) = (start, end) {
            if e > s {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&stdout[s..=e]) {
                    if let Some(arr) = parsed.as_array() {
                        return Ok(arr
                            .iter()
                            .filter_map(kernel_from_input)
                            .filter(|k| !k.ref_.is_empty())
                            .collect());
                    }
                }
            }
        }
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let unknown_format = stderr.contains("unrecognized") || stderr.contains("invalid choice");
    if !unknown_format && !stderr.trim().is_empty() {
        return Err(format!("kaggle kernels list failed: {}", stderr.trim()));
    }

    // Fallback: CSV (quote-aware)
    let out2 = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &[
            "kernels",
            "list",
            "-m",
            "--sort-by",
            "dateRun",
            "--page-size",
            "100",
            "-v",
        ],
    )?;
    if !out2.status.success() {
        let stderr2 = String::from_utf8_lossy(&out2.stderr).to_string();
        return Err(format!("kaggle kernels list failed: {}", stderr2.trim()));
    }
    let stdout2 = String::from_utf8_lossy(&out2.stdout).to_string();
    if stdout2.contains("Not found") {
        return Ok(Vec::new());
    }
    let mut kernels = Vec::new();
    for line in stdout2.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("ref,") {
            continue;
        }
        let cols: Vec<String> = split_csv_line(line);
        let value = serde_json::Value::Array(
            cols.into_iter().map(serde_json::Value::String).collect(),
        );
        if let Some(k) = kernel_from_input(&value) {
            kernels.push(k);
        }
    }
    Ok(kernels)
}

/// Parse `"<kernel> has status "<status>"` + optional Failure message line.
fn parse_kernel_status(kernel: &str, stdout: &str) -> KaggleKernelStatus {
    let marker = " has status \"";
    let mut status = String::new();
    if let Some(start) = stdout.find(marker) {
        let rest = &stdout[start + marker.len()..];
        if let Some(end) = rest.find('"') {
            status = rest[..end].to_string();
        }
    }
    let mut failure_message = String::new();
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Failure message: \"") {
            failure_message = rest
                .trim_end()
                .trim_end_matches('"')
                .to_string();
        }
    }
    KaggleKernelStatus {
        kernel: kernel.to_string(),
        status: if status.is_empty() {
            "unknown".to_string()
        } else {
            status
        },
        failure_message,
    }
}

fn kaggle_kernel_status_impl(
    app: &AppHandle,
    account_id: &str,
    kernel: &str,
) -> Result<KaggleKernelStatus, String> {
    // 1. Try python SDK first
    if let Ok(mut cmd) = python_command_for_account(app, account_id) {
        let py_script = r#"
import sys, datetime, socket, time
socket.setdefaulttimeout(20.0)
try:
    from kagglesdk.kaggle_client import KaggleClient
    from kagglesdk.kernels.types.kernels_api_service import (
        ApiGetKernelSessionStatusRequest, ApiListKernelSessionOutputRequest
    )
    ref = sys.argv[1]
    if '/' in ref:
        u, s = ref.split('/', 1)
        client = KaggleClient()
        st = ''
        fm = ''
        for attempt in range(3):
            try:
                req = ApiGetKernelSessionStatusRequest()
                req.user_name = u
                req.kernel_slug = s
                res = client.kernels.kernels_api_client.get_kernel_session_status(req)
                raw_st = str(res.status).replace('KernelWorkerStatus.', '').lower()
                if raw_st and raw_st not in ('none', 'unknown'):
                    st = raw_st
                    fm = getattr(res, 'failure_message', '') or ''
                    break
            except Exception as e:
                err_s = str(e)
                if '429' in err_s and attempt < 2:
                    time.sleep(1.2 * (attempt + 1))
                    continue
                fm = err_s
                break

        if not st or st == 'unknown':
            try:
                oreq = ApiListKernelSessionOutputRequest()
                oreq.user_name = u
                oreq.kernel_slug = s
                ores = client.kernels.kernels_api_client.list_kernel_session_output(oreq)
                files = ores.files or []
                log_str = (ores.log or '').lower()
                if files or 'writing' in log_str or 'successfully' in log_str or '[nbconvertapp]' in log_str:
                    if ('traceback (most recent call last)' in log_str[-5000:] or 'traceback' in log_str[-2500:]) and 'success' not in log_str[-500:]:
                        st = 'error'
                        fm = 'Error detected in output log'
                    else:
                        st = 'complete'
                        fm = ''
            except Exception:
                pass

        if st:
            print(f'STATUS:{st}|FM:{fm}')
            sys.exit(0)
except Exception:
    pass
sys.exit(1)
"#;
        cmd.args(["-c", py_script, kernel]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if let Some(pos) = stdout.find("STATUS:") {
                    let rest = &stdout[pos + 7..];
                    let (st, fm) = if let Some(sep) = rest.find("|FM:") {
                        (&rest[..sep], rest[sep + 4..].trim())
                    } else {
                        (rest.trim(), "")
                    };
                    return Ok(KaggleKernelStatus {
                        kernel: kernel.to_string(),
                        status: st.trim().to_string(),
                        failure_message: fm.to_string(),
                    });
                }
            }
        }
    }

    // 2. Fallback to CLI
    let out = run_command(
        kaggle_command_for_account(app, account_id)?,
        &["kernels", "status", kernel],
    )?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if out.status.success() {
        Ok(parse_kernel_status(kernel, &stdout))
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        // CLI also prints the informative part to stderr — surface it
        Err(format!("kaggle kernels status failed: {}", stderr.trim()))
    }
}

#[tauri::command]
pub async fn kaggle_kernel_status(
    app: AppHandle,
    account_id: String,
    kernel: String,
) -> Result<KaggleKernelStatus, String> {
    info!("Kaggle kernel status: {} ({})", kernel, account_id);
    kaggle_kernel_status_impl(&app, &account_id, &kernel)
}

/// Batch status for the kernels table: queries all kernel statuses in a single
/// fast Python SDK process with connection pooling and ThreadPoolExecutor.
#[tauri::command]
pub async fn kaggle_kernels_statuses(
    app: AppHandle,
    account_id: String,
    kernels: Vec<String>,
) -> Result<Vec<KaggleKernelStatus>, String> {
    info!(
        "Kaggle kernel statuses batch: {} kernels ({})",
        kernels.len(),
        account_id
    );

    let valid_kernels: Vec<String> = kernels
        .into_iter()
        .filter(|k| !k.trim().is_empty() && k.contains('/'))
        .collect();

    if valid_kernels.is_empty() {
        return Ok(Vec::new());
    }

    // 1. Try fast Python SDK batch
    let python_results: Option<Vec<KaggleKernelStatus>> = (|| -> Option<Vec<KaggleKernelStatus>> {
        let mut cmd = python_command_for_account(&app, &account_id).ok()?;
        let py_script = r#"
import sys, json, time, socket
socket.setdefaulttimeout(20.0)
from concurrent.futures import ThreadPoolExecutor
import datetime

try:
    from kagglesdk.kaggle_client import KaggleClient
    from kagglesdk.kernels.types.kernels_api_service import (
        ApiGetKernelSessionStatusRequest, ApiListKernelSessionOutputRequest
    )

    client = KaggleClient()
    raw = sys.stdin.read()
    refs = json.loads(raw) if raw.strip() else []

    def check_one(ref):
        if not ref or '/' not in ref:
            return {'kernel': ref, 'status': 'unknown', 'failure_message': ''}
        u, s = ref.split('/', 1)
        st = ''
        fm = ''
        for attempt in range(3):
            try:
                req = ApiGetKernelSessionStatusRequest()
                req.user_name = u
                req.kernel_slug = s
                res = client.kernels.kernels_api_client.get_kernel_session_status(req)
                raw_st = str(res.status).replace('KernelWorkerStatus.', '').lower()
                if raw_st and raw_st not in ('none', 'unknown'):
                    st = raw_st
                    fm = getattr(res, 'failure_message', '') or ''
                    break
            except Exception as e:
                err_s = str(e)
                if '429' in err_s and attempt < 2:
                    time.sleep(1.2 * (attempt + 1))
                    continue
                fm = err_s
                break

        # Fallback to list_kernel_session_output if 429 or status unknown
        if not st or st == 'unknown':
            try:
                oreq = ApiListKernelSessionOutputRequest()
                oreq.user_name = u
                oreq.kernel_slug = s
                ores = client.kernels.kernels_api_client.list_kernel_session_output(oreq)
                files = ores.files or []
                log_str = (ores.log or '').lower()
                if files or 'writing' in log_str or 'successfully' in log_str or '[nbconvertapp]' in log_str:
                    if ('traceback (most recent call last)' in log_str[-5000:] or 'traceback' in log_str[-2500:]) and 'success' not in log_str[-500:]:
                        st = 'error'
                        fm = 'Error detected in output log'
                    else:
                        st = 'complete'
                        fm = ''
            except Exception:
                pass

        return {'kernel': ref, 'status': st or 'unknown', 'failure_message': fm}

    workers = min(4, max(len(refs), 1))
    with ThreadPoolExecutor(max_workers=workers) as ex:
        results = list(ex.map(check_one, refs))

    print('JSON_START' + json.dumps(results) + 'JSON_END')
except Exception as e:
    print('ERROR:', e, file=sys.stderr)
"#;
        cmd.args(["-c", py_script]);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().ok()?;
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            let input_json = serde_json::to_string(&valid_kernels).ok()?;
            let _ = stdin.write_all(input_json.as_bytes());
        }
        let out = child.wait_with_output().ok()?;
        if !out.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let s = stdout.find("JSON_START")?;
        let e = stdout.rfind("JSON_END")?;
        if e <= s + 10 {
            return None;
        }
        let json_str = &stdout[s + 10..e];
        serde_json::from_str::<Vec<KaggleKernelStatus>>(json_str).ok()
    })();

    if let Some(mut list) = python_results {
        list.sort_by(|a, b| a.kernel.cmp(&b.kernel));
        return Ok(list);
    }

    // 2. Fallback to CLI with rate pacing
    warn!("Python SDK batch status failed, falling back to paced CLI");
    let mut entries = Vec::new();
    for kernel in valid_kernels {
        let entry = match kaggle_kernel_status_impl(&app, &account_id, &kernel) {
            Ok(s) => s,
            Err(_) => KaggleKernelStatus {
                kernel: kernel.clone(),
                status: "unknown".to_string(),
                failure_message: String::new(),
            },
        };
        entries.push(entry);
        std::thread::sleep(std::time::Duration::from_millis(120));
    }
    entries.sort_by(|a, b| a.kernel.cmp(&b.kernel));
    Ok(entries)
}

#[tauri::command]
pub async fn kaggle_kernel_versions(
    app: AppHandle,
    account_id: String,
    kernel: String,
) -> Result<Vec<KaggleKernelVersion>, String> {
    info!("Kaggle kernel versions: {} ({})", kernel, account_id);

    let versions = (|| -> Option<Vec<KaggleKernelVersion>> {
        let mut cmd = python_command_for_account(&app, &account_id).ok()?;
        let py_script = r#"
import sys, json, time
try:
    from kaggle.api.kaggle_api_extended import KaggleApi
    from kagglesdk.kernels.types.kernels_api_service import ApiGetKernelRequest, ApiGetKernelSessionStatusRequest
    api = KaggleApi()
    api.authenticate()
    u, k, _ = api.parse_kernel_string(sys.argv[1])
    with api.build_kaggle_client() as client:
        # 1. Fetch kernel metadata with 429 retry
        kres = None
        for attempt in range(3):
            try:
                kreq = ApiGetKernelRequest()
                kreq.user_name = u
                kreq.kernel_slug = k
                kres = client.kernels.kernels_api_client.get_kernel(kreq)
                break
            except Exception as e:
                if '429' in str(e) and attempt < 2:
                    time.sleep(1.2)
                    continue
                if attempt == 2:
                    raise

        if not kres or not kres.metadata:
            sys.exit(1)

        current_ver = kres.metadata.current_version_number or 1
        last_run_time = str(kres.metadata.last_run_time or '')

        # 2. Fetch session status in isolated try/catch so 429 never crashes version retrieval
        latest_status = 'complete'
        for attempt in range(2):
            try:
                sreq = ApiGetKernelSessionStatusRequest()
                sreq.user_name = u
                sreq.kernel_slug = k
                sres = client.kernels.kernels_api_client.get_kernel_session_status(sreq)
                raw_st = str(sres.status).replace('KernelWorkerStatus.', '').lower()
                if raw_st and raw_st != 'none':
                    latest_status = raw_st
                break
            except Exception as e:
                if '429' in str(e) and attempt == 0:
                    time.sleep(1.2)
                    continue
                break

        versions = []
        for v in range(current_ver, 0, -1):
            is_current = (v == current_ver)
            st = latest_status if is_current else 'complete'
            versions.append({
                'version_number': v,
                'title': f'Version {v}' + (' (Latest)' if is_current else ''),
                'status': st,
                'created_at': last_run_time if is_current else '',
                'is_current': is_current
            })
        if versions:
            print('JSON_START' + json.dumps(versions) + 'JSON_END')
except Exception as e:
    print('ERROR:', e, file=sys.stderr)
"#;
        cmd.args(["-c", py_script, &kernel]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = cmd.output().ok()?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let s = stdout.find("JSON_START")?;
        let e = stdout.rfind("JSON_END")?;
        if e <= s + 10 {
            return None;
        }
        let json_str = &stdout[s + 10..e];
        serde_json::from_str::<Vec<KaggleKernelVersion>>(json_str).ok()
    })();

    if let Some(list) = versions {
        return Ok(list);
    }

    // Fallback: return Version 1 only if Python command failed entirely
    Ok(vec![KaggleKernelVersion {
        version_number: 1,
        title: "Version 1 (Latest)".to_string(),
        status: "complete".to_string(),
        created_at: String::new(),
        is_current: true,
    }])
}

#[tauri::command]
pub async fn kaggle_accounts_running_info(
    app: AppHandle,
    account_ids: Vec<String>,
) -> Result<Vec<AccountRunningInfo>, String> {
    info!(
        "Checking running kernels info for {} accounts",
        account_ids.len()
    );

    let target_ids: Vec<String> = if account_ids.is_empty() {
        let root = accounts_root(&app)?;
        if root.is_dir() {
            let mut ids = Vec::new();
            if let Ok(entries) = fs::read_dir(&root) {
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        if let Some(name) = entry.file_name().to_str() {
                            ids.push(name.to_string());
                        }
                    }
                }
            }
            ids.sort();
            ids
        } else {
            Vec::new()
        }
    } else {
        account_ids
    };

    if target_ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut payload: Vec<serde_json::Value> = Vec::new();
    for id in &target_ids {
        if let Some(meta) = try_read_account_meta_for(&app, id) {
            let dir = match account_dir(&app, id) {
                Ok(d) => d,
                Err(_) => continue,
            };
            let secret = match meta.auth_method.as_str() {
                "legacy_key" => {
                    read_kaggle_json(&dir.join("kaggle.json"))
                        .map(|(_, k)| k)
                        .unwrap_or_default()
                }
                "api_token" => {
                    fs::read_to_string(dir.join("token"))
                        .map(|t| t.trim().to_string())
                        .unwrap_or_default()
                }
                _ => String::new(),
            };
            if !meta.username.is_empty() && !secret.is_empty() {
                payload.push(serde_json::json!({
                    "id": id,
                    "username": meta.username,
                    "auth_method": meta.auth_method,
                    "secret": secret,
                }));
            }
        }
    }

    if payload.is_empty() {
        return Ok(target_ids
            .into_iter()
            .map(|id| AccountRunningInfo {
                account_id: id,
                running_count: 0,
                queued_count: 0,
                kernels: Vec::new(),
            })
            .collect());
    }

    let input_json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;

    let py_script = r#"
import sys, json, datetime, time
from concurrent.futures import ThreadPoolExecutor

try:
    sys.stdout.reconfigure(encoding='utf-8')
    from kagglesdk.kaggle_client import KaggleClient, KaggleEnv
    from kagglesdk.kernels.types.kernels_api_service import (
        ApiListKernelsRequest,
        KernelsListSortType,
        ApiGetKernelSessionStatusRequest,
        KernelsListViewType,
    )

    raw = sys.stdin.read()
    if not raw.strip():
        print('JSON_START[]JSON_END')
        sys.exit(0)
    input_data = json.loads(raw)

    def check_account(acc):
        acc_id = acc.get('id', '')
        username = acc.get('username', '')
        auth_method = acc.get('auth_method', 'api_token')
        secret = acc.get('secret', '')

        if not username or not secret:
            return {'account_id': acc_id, 'running_count': 0, 'queued_count': 0, 'kernels': []}

        try:
            if auth_method == 'legacy_key':
                client = KaggleClient(env=KaggleEnv.PROD, username=username, password=secret)
            else:
                client = KaggleClient(env=KaggleEnv.PROD, username=username, api_token=secret)

            req = ApiListKernelsRequest()
            req.page_size = 6
            req.sort_by = KernelsListSortType.DATE_RUN
            req.group = KernelsListViewType.PROFILE
            res = client.kernels.kernels_api_client.list_kernels(req)

            running = []
            queued = []
            now = datetime.datetime.now(datetime.timezone.utc)
            for k in (res.kernels or []):
                if k.last_run_time:
                    lr = k.last_run_time
                    if lr.tzinfo is None:
                        lr = lr.replace(tzinfo=datetime.timezone.utc)
                    if (now - lr).total_seconds() > 14 * 3600:
                        continue
                ref = getattr(k, 'ref', '')
                if '/' not in ref:
                    continue
                u, s = ref.split('/', 1)
                st = ''
                for attempt in range(3):
                    try:
                        sreq = ApiGetKernelSessionStatusRequest()
                        sreq.user_name = u
                        sreq.kernel_slug = s
                        sres = client.kernels.kernels_api_client.get_kernel_session_status(sreq)
                        st = str(sres.status).replace('KernelWorkerStatus.', '').lower()
                        break
                    except Exception as e:
                        if '429' in str(e) and attempt < 2:
                            time.sleep(1.2 * (attempt + 1))
                            continue
                        break

                if st in ('running', 'starting', 'preparing'):
                    running.append(ref)
                elif st == 'queued':
                    queued.append(ref)
            return {'account_id': acc_id, 'running_count': len(running), 'queued_count': len(queued), 'kernels': running + queued}
        except Exception:
            return {'account_id': acc_id, 'running_count': 0, 'queued_count': 0, 'kernels': []}

    workers = min(12, max(len(input_data), 1))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        results = list(executor.map(check_account, input_data))

    print('JSON_START' + json.dumps(results) + 'JSON_END')
except Exception as e:
    print('ERROR:', e, file=sys.stderr)
"#;

    let mut cmd = crate::utils::create_command("python");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.args(["-c", py_script]);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());

    if let Ok(mut child) = cmd.spawn() {
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            let _ = stdin.write_all(input_json.as_bytes());
        }

        if let Ok(out) = child.wait_with_output() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some(s) = stdout.find("JSON_START") {
                if let Some(e) = stdout.rfind("JSON_END") {
                    if e > s + 10 {
                        let json_str = &stdout[s + 10..e];
                        if let Ok(mut list) = serde_json::from_str::<Vec<AccountRunningInfo>>(json_str) {
                            for id in &target_ids {
                                if !list.iter().any(|item| &item.account_id == id) {
                                    list.push(AccountRunningInfo {
                                        account_id: id.clone(),
                                        running_count: 0,
                                        queued_count: 0,
                                        kernels: Vec::new(),
                                    });
                                }
                            }
                            return Ok(list);
                        }
                    }
                }
            }
        }
    }

    Ok(target_ids
        .into_iter()
        .map(|id| AccountRunningInfo {
            account_id: id,
            running_count: 0,
            queued_count: 0,
            kernels: Vec::new(),
        })
        .collect())
}

#[tauri::command]
pub async fn kaggle_kernel_logs(
    app: AppHandle,
    account_id: String,
    kernel: String,
) -> Result<String, String> {
    info!("Kaggle kernel logs: {} ({})", kernel, account_id);

    // 1. Try Python SDK: Full persisted log first (handles versions + latest), then SSE live stream if running
    let py_logs = (|| -> Option<String> {
        let mut cmd = python_command_for_account(&app, &account_id).ok()?;
        let py_script = r#"
import sys, json, os, socket, time
socket.setdefaulttimeout(30.0)
try:
    kernel_ref = sys.argv[1]
    from kaggle.api.kaggle_api_extended import KaggleApi
    from kagglesdk.kernels.types.kernels_api_service import ApiListKernelSessionOutputRequest
    api = KaggleApi()
    api.authenticate()
    owner, slug, ver = api.parse_kernel_string(kernel_ref)

    # 1. Full persisted session log (handles specific version like 'v3' or latest)
    raw_log = ""
    with api.build_kaggle_client() as client:
        req = ApiListKernelSessionOutputRequest()
        req.user_name = owner
        req.kernel_slug = slug
        if ver is not None:
            v_clean = str(ver).lstrip('v')
            req.version_label = 'v' + v_clean
        for attempt in range(3):
            try:
                res = client.kernels.kernels_api_client.list_kernel_session_output(req)
                if res.log and res.log.strip() and res.log.strip() != '[]':
                    raw_log = res.log
                    print('FULL_START' + raw_log + 'FULL_END')
                    sys.exit(0)
                break
            except Exception as e:
                if '429' in str(e) and attempt < 2:
                    time.sleep(1.2)
                    continue
                break

    # If this is a specific past version and its log was empty or '[]', exit with empty JSON array
    if ver is not None:
        print('JSON_START[]JSON_END')
        sys.exit(0)

    # 2. If no version specified (latest run) and log is empty (actively RUNNING), stream live events via SSE
    with api.build_kaggle_client() as client:
        http = client._http_client
        http._init_session()
        base = http._endpoint
        url = f'{base}/v1/kernels/logs/stream/{owner}/{slug}'
        headers = dict(http._session.headers)
        headers['Accept'] = 'text/event-stream, */*'
        headers.pop('Content-Type', None)

        resp = None
        for attempt in range(2):
            try:
                resp = http._session.get(url, stream=True, headers=headers, auth=http._session.auth, timeout=(5, 4))
                if resp.status_code == 429:
                    time.sleep(1.5)
                    continue
                break
            except Exception:
                time.sleep(1.0)

        if not resp or resp.status_code != 200:
            sys.exit(1)

        lines = []
        try:
            raw_sock = resp.raw._fp.fp.raw._sock
            raw_sock.settimeout(2.5)
            for line in resp.iter_lines(decode_unicode=True):
                if not line:
                    continue
                if line.startswith('data:'):
                    payload = line[5:].strip()
                    if payload == '[END_OF_LOG]':
                        break
                    try:
                        ev = json.loads(payload)
                        lines.append(ev)
                    except:
                        lines.append({'stream_name': 'stdout', 'time': 0, 'data': payload})
                else:
                    try:
                        parsed = json.loads(line)
                        if isinstance(parsed, list):
                            lines.extend(parsed)
                        elif isinstance(parsed, dict):
                            if parsed.get('code') == 429:
                                continue
                            lines.append(parsed)
                        else:
                            lines.append({'stream_name': 'stdout', 'time': 0, 'data': line})
                    except:
                        lines.append({'stream_name': 'stdout', 'time': 0, 'data': line})
        except Exception:
            pass
        if lines:
            print('JSON_START' + json.dumps(lines) + 'JSON_END')
except Exception:
    pass
"#;
        cmd.args(["-c", py_script, &kernel]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = cmd.output().ok()?;
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let (Some(s), Some(e)) = (stdout.find("FULL_START"), stdout.rfind("FULL_END")) {
                if e > s + 10 {
                    return Some(stdout[s + 10..e].to_string());
                }
            }
            if let (Some(s), Some(e)) = (stdout.find("RAW_START"), stdout.rfind("RAW_END")) {
                if e > s + 9 {
                    return Some(stdout[s + 9..e].to_string());
                }
            }
            if let (Some(s), Some(e)) = (stdout.find("JSON_START"), stdout.rfind("JSON_END")) {
                if e > s + 10 {
                    return Some(stdout[s + 10..e].to_string());
                }
            }
        }
        None
    })();

    if let Some(logs) = py_logs {
        if !logs.trim().is_empty() {
            return Ok(logs);
        }
    }

    // 2. Fallback to CLI `kaggle kernels logs <kernel>`
    let out = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["kernels", "logs", &kernel],
    )?;
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        if stdout.contains("429") && stdout.contains("Too many requests") {
            std::thread::sleep(std::time::Duration::from_millis(2000));
            if let Ok(retry_out) = run_command(
                kaggle_command_for_account(&app, &account_id)?,
                &["kernels", "logs", &kernel],
            ) {
                if retry_out.status.success() {
                    let retry_stdout = String::from_utf8_lossy(&retry_out.stdout).to_string();
                    if !retry_stdout.contains("429") {
                        return Ok(retry_stdout);
                    }
                }
            }
            return Err("Kaggle API tạm thời đạt giới hạn yêu cầu (429 Too many requests). Vui lòng đợi vài giây rồi thử lại.".to_string());
        }
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        Err(format!("kaggle kernels logs failed: {}", stderr.trim()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadLogResult {
    pub path: String,
    pub lines: usize,
    pub bytes: usize,
}

#[tauri::command]
pub async fn kaggle_download_full_log(
    app: AppHandle,
    account_id: String,
    kernel: String,
    destination_path: String,
) -> Result<DownloadLogResult, String> {
    info!(
        "Downloading full Kaggle log: {} ({}) -> {}",
        kernel, account_id, destination_path
    );
    let mut cmd = python_command_for_account(&app, &account_id)?;
    let py_script = r#"
import sys, json, os, socket, time
socket.setdefaulttimeout(30.0)

try:
    kernel_ref = sys.argv[1]
    dest_path = sys.argv[2]

    from kaggle.api.kaggle_api_extended import KaggleApi
    from kagglesdk.kernels.types.kernels_api_service import ApiListKernelSessionOutputRequest
    api = KaggleApi()
    api.authenticate()
    owner, slug, ver = api.parse_kernel_string(kernel_ref)

    # 1. Fetch full persisted log first (handles versions + latest)
    raw_log = ""
    with api.build_kaggle_client() as client:
        req = ApiListKernelSessionOutputRequest()
        req.user_name = owner
        req.kernel_slug = slug
        if ver is not None:
            v_clean = str(ver).lstrip('v')
            req.version_label = 'v' + v_clean
        for attempt in range(3):
            try:
                res = client.kernels.kernels_api_client.list_kernel_session_output(req)
                if res.log and res.log.strip() and res.log.strip() != '[]':
                    raw_log = res.log
                    break
            except Exception as e:
                if '429' in str(e) and attempt < 2:
                    import time
                    time.sleep(1.2)
                    continue
                break

    # 2. If empty (still running), try stream lines only when ver is None
    if not raw_log and ver is None:
        try:
            lines = []
            for ev in api.kernels_logs_stream(kernel_ref):
                d = ev.get('data')
                if d:
                    lines.append(d)
            if lines:
                raw_log = "".join(lines)
        except Exception:
            pass

    if not raw_log or raw_log.strip() == "[]":
        print("ERROR: Không có dữ liệu log cho phiên bản này trên Kaggle", file=sys.stderr)
        sys.exit(1)

    # 3. Format as clean text if it is JSON events
    clean_text = raw_log
    try:
        events = json.loads(raw_log)
        if isinstance(events, list):
            clean_lines = []
            for ev in events:
                if isinstance(ev, dict):
                    clean_lines.append(str(ev.get('data') or ''))
                elif isinstance(ev, str):
                    clean_lines.append(ev)
            clean_text = "".join(clean_lines)
    except Exception:
        pass

    parent = os.path.dirname(dest_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    with open(dest_path, "w", encoding="utf-8") as f:
        f.write(clean_text)

    line_count = clean_text.count("\n")
    byte_count = len(clean_text.encode("utf-8"))
    out_obj = {
        "path": dest_path,
        "lines": line_count,
        "bytes": byte_count
    }
    print("JSON_START" + json.dumps(out_obj) + "JSON_END")
except Exception as e:
    print(f"ERROR: {e}", file=sys.stderr)
    sys.exit(1)
"#;
    cmd.args(["-c", py_script, &kernel, &destination_path]);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let out = cmd
        .output()
        .map_err(|e| format!("Failed to run Python script: {}", e))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Download full log failed: {}", stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let s = stdout
        .find("JSON_START")
        .ok_or_else(|| "No JSON output found".to_string())?;
    let e = stdout
        .rfind("JSON_END")
        .ok_or_else(|| "No JSON end found".to_string())?;
    if e <= s + 10 {
        return Err("Invalid JSON output".to_string());
    }
    let json_str = &stdout[s + 10..e];
    serde_json::from_str::<DownloadLogResult>(json_str)
        .map_err(|e| format!("Failed to parse download result: {}", e))
}

#[tauri::command]
pub async fn kaggle_kernel_output_files(
    app: AppHandle,
    account_id: String,
    kernel: String,
) -> Result<Vec<KaggleKernelOutputFile>, String> {
    info!("Kaggle kernel output files: {} ({})", kernel, account_id);

    // 1. Try to fetch session output files with full relative directory structure via Kaggle SDK in Python
    let session_files = (|| -> Option<Vec<KaggleKernelOutputFile>> {
        let mut cmd = python_command_for_account(&app, &account_id).ok()?;
        let py_script = r#"
import sys, json
try:
    from kaggle.api.kaggle_api_extended import KaggleApi
    from kagglesdk.kernels.types.kernels_api_service import ApiListKernelSessionOutputRequest
    api = KaggleApi()
    api.authenticate()
    u, k, ver = api.parse_kernel_string(sys.argv[1])
    with api.build_kaggle_client() as client:
        req = ApiListKernelSessionOutputRequest()
        req.user_name = u
        req.kernel_slug = k
        if ver is not None:
            v_clean = str(ver).lstrip('v')
            req.version_label = 'v' + v_clean
        api._set_paging(req, 500, None)
        for attempt in range(3):
            try:
                res = client.kernels.kernels_api_client.list_kernel_session_output(req)
                items = [{'name': f.file_name, 'size': '', 'creation_date': ''} for f in (res.files or []) if f.file_name]
                if items:
                    print('JSON_START' + json.dumps(items) + 'JSON_END')
                else:
                    print('JSON_START[]JSON_END')
                sys.exit(0)
            except Exception as e:
                if '429' in str(e) and attempt < 2:
                    import time
                    time.sleep(1.2)
                    continue
                break
except Exception:
    pass
"#;
        cmd.args(["-c", py_script, &kernel]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = cmd.output().ok()?;
        if !out.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let s = stdout.find("JSON_START")?;
        let e = stdout.rfind("JSON_END")?;
        if e <= s + 10 {
            return None;
        }
        let json_str = &stdout[s + 10..e];
        let items: Vec<KaggleKernelOutputFile> = serde_json::from_str(json_str).ok()?;
        if items.is_empty() {
            None
        } else {
            Some(items)
        }
    })();

    // 2. Fetch CLI `kernels files` output to obtain file sizes/dates (or as fallback if session output is empty)
    let cli_files = (|| -> Option<Vec<KaggleKernelOutputFile>> {
        let out = run_command(
            kaggle_command_for_account(&app, &account_id).ok()?,
            &["kernels", "files", &kernel, "--format", "json"],
        ).ok()?;
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            if stdout.contains("No files found") {
                return Some(Vec::new());
            }
            if let (Some(s), Some(e)) = (stdout.find('['), stdout.rfind(']')) {
                if e > s {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&stdout[s..=e]) {
                        if let Some(arr) = parsed.as_array() {
                            return Some(arr
                                .iter()
                                .map(|item| KaggleKernelOutputFile {
                                    name: json_str(item, &["name"]),
                                    size: json_str(item, &["size"]),
                                    creation_date: json_str(item, &["creationDate", "creation_date"]),
                                })
                                .filter(|f| !f.name.is_empty())
                                .collect());
                        }
                    }
                }
            }
        }
        None
    })();

    // If session files exist with full directory hierarchy, merge size/dates from cli_files by matching basename:
    if let Some(mut sfiles) = session_files {
        if let Some(cfiles) = cli_files {
            use std::collections::HashMap;
            let mut size_map: HashMap<String, (String, String)> = HashMap::new();
            for cf in cfiles {
                let base = Path::new(&cf.name).file_name().and_then(|f| f.to_str()).unwrap_or(&cf.name).to_string();
                size_map.insert(base, (cf.size, cf.creation_date));
            }
            for sf in &mut sfiles {
                let base = Path::new(&sf.name).file_name().and_then(|f| f.to_str()).unwrap_or(&sf.name).to_string();
                if let Some((sz, cd)) = size_map.get(&base) {
                    if sf.size.is_empty() {
                        sf.size = sz.clone();
                    }
                    if sf.creation_date.is_empty() {
                        sf.creation_date = cd.clone();
                    }
                }
            }
        }
        return Ok(sfiles);
    }

    // Fallback: If session files were not available, return cli_files
    if let Some(cfiles) = cli_files {
        return Ok(cfiles);
    }

    // Final fallback: CSV (name,size,creationDate)
    let out2 = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["kernels", "files", &kernel, "-v"],
    )?;
    if !out2.status.success() {
        let stderr2 = String::from_utf8_lossy(&out2.stderr).to_string();
        return Err(format!("kaggle kernels files failed: {}", stderr2.trim()));
    }
    let stdout2 = String::from_utf8_lossy(&out2.stdout).to_string();
    if stdout2.contains("No files found") {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for line in stdout2.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("name,") {
            continue;
        }
        if line.starts_with("Next Page Token") {
            continue;
        }
        let cols: Vec<String> = split_csv_line(line);
        if cols.len() >= 2 {
            files.push(KaggleKernelOutputFile {
                name: cols[0].clone(),
                size: cols[1].clone(),
                creation_date: cols.get(2).cloned().unwrap_or_default(),
            });
        }
    }
    Ok(files)
}

#[tauri::command]
pub async fn kaggle_kernel_push(
    app: AppHandle,
    account_id: String,
    folder: String,
    config: KaggleKernelPushConfig,
    no_run: bool,
) -> Result<String, String> {
    info!(
        "Kaggle kernel push: account={}, folder={}, no_run={}",
        account_id, folder, no_run
    );
    if folder.trim().is_empty() {
        return Err("Folder is required".to_string());
    }
    if config.title.trim().chars().count() < 5 {
        return Err("Title must be at least 5 characters".to_string());
    }
    if config.code_file.trim().is_empty() {
        return Err("A source code file must be selected".to_string());
    }
    let username = resolve_username_for(&app, &account_id)?;

    // Generate kernel-metadata.json (backup previous if present)
    let mut metadata = serde_json::json!({
        "id": format!("{}/{}", username, config.slug.trim()),
        "title": config.title.trim(),
        "code_file": config.code_file.trim(),
        "language": config.language,
        "kernel_type": config.kernel_type,
        "is_private": config.is_private,
        "enable_internet": config.enable_internet,
        "dataset_sources": config.dataset_sources,
        "kernel_sources": config.kernel_sources,
    });
    if !config.accelerator.is_empty() {
        metadata["machine_shape"] = serde_json::Value::String(config.accelerator.clone());
    }
    let metadata_raw = serde_json::to_string_pretty(&metadata)
        .map_err(|e| format!("Failed to serialize kernel-metadata.json: {}", e))?;
    let meta_path = Path::new(&folder).join("kernel-metadata.json");
    backup_and_write(&meta_path, &metadata_raw)?;
    info!(
        "Wrote kernel-metadata.json: id={}/{}, machine_shape={}",
        username,
        config.slug.trim(),
        config.accelerator
    );

    let mut args: Vec<&str> = vec!["kernels", "push", "-p", folder.as_str()];
    if no_run {
        args.push("--no-run");
    }
    let out = run_command(kaggle_command_for_account(&app, &account_id)?, &args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if out.status.success() && !stdout.contains("Kernel push error") {
        Ok(stdout.trim().to_string())
    } else {
        let combined = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("{}{}", stdout.trim(), stderr.trim())
        };
        Err(combined)
    }
}

#[tauri::command]
pub async fn kaggle_kernel_output_download(
    app: AppHandle,
    account_id: String,
    kernel: String,
    file: Option<String>,
    path: String,
) -> Result<String, String> {
    info!(
        "Kaggle kernel output download: {} ({}), file={:?}, path={}",
        kernel, account_id, file, path
    );
    if path.trim().is_empty() {
        return Err("Destination path is required".to_string());
    }
    fs::create_dir_all(&path).map_err(|e| format!("Failed to create target dir: {}", e))?;

    // Try Python SDK download first (handles past versions seamlessly via direct URLs)
    let py_download = (|| -> Option<String> {
        let mut cmd = python_command_for_account(&app, &account_id).ok()?;
        let py_script = r#"
import sys, os, requests, re, json
from kaggle.api.kaggle_api_extended import KaggleApi
from kagglesdk.kernels.types.kernels_api_service import ApiListKernelSessionOutputRequest
from concurrent.futures import ThreadPoolExecutor

try:
    kernel_ref = sys.argv[1]
    target_dir = sys.argv[2]
    file_pattern = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3].strip() else None

    api = KaggleApi()
    api.authenticate()
    u, k, ver = api.parse_kernel_string(kernel_ref)

    with api.build_kaggle_client() as client:
        req = ApiListKernelSessionOutputRequest()
        req.user_name = u
        req.kernel_slug = k
        if ver is not None:
            v_clean = str(ver).lstrip('v')
            req.version_label = 'v' + v_clean
        api._set_paging(req, 500, None)
        res = client.kernels.kernels_api_client.list_kernel_session_output(req)

    pattern = re.compile(file_pattern) if file_pattern else None

    downloaded = []
    def download_file(item):
        if not item.file_name or not item.url:
            return
        if pattern and not pattern.search(item.file_name):
            return
        dest = os.path.join(target_dir, item.file_name)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        r = requests.get(item.url, stream=True, timeout=(10, 60))
        if r.status_code == 200:
            with open(dest, 'wb') as f:
                for chunk in r.iter_content(chunk_size=65536):
                    f.write(chunk)
            downloaded.append(dest)

    files = res.files or []
    if files:
        with ThreadPoolExecutor(max_workers=6) as ex:
            list(ex.map(download_file, files))

    if not file_pattern and res.log and res.log.strip() and res.log.strip() != '[]':
        log_name = f"{k}_v{ver}.log" if ver else f"{k}.log"
        dest_log = os.path.join(target_dir, log_name)
        try:
            events = json.loads(res.log)
            if isinstance(events, list):
                clean_text = "".join(ev.get("data", "") for ev in events if isinstance(ev, dict))
            else:
                clean_text = res.log
        except Exception:
            clean_text = res.log
        with open(dest_log, 'w', encoding='utf-8') as f:
            f.write(clean_text)
        downloaded.append(dest_log)

    print(f"Downloaded {len(downloaded)} files to {target_dir}")
except Exception as e:
    print(f"ERROR: {e}", file=sys.stderr)
    sys.exit(1)
"#;
        let mut py_args = vec!["-c", py_script, &kernel, &path];
        let file_arg = file.as_deref().unwrap_or("");
        if !file_arg.is_empty() {
            py_args.push(file_arg);
        }
        cmd.args(py_args);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = cmd.output().ok()?;
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !stdout.is_empty() {
                return Some(stdout);
            }
        }
        None
    })();

    if let Some(msg) = py_download {
        return Ok(msg);
    }

    // Fallback: CLI
    let mut args: Vec<&str> = vec!["kernels", "output", &kernel, "-p", path.as_str(), "-o"];
    let file_pattern;
    if let Some(f) = &file {
        if !f.trim().is_empty() {
            file_pattern = regex_escape(&f.trim());
            args.push("--file-pattern");
            args.push(&file_pattern);
        }
    }
    let out = run_command(kaggle_command_for_account(&app, &account_id)?, &args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if out.status.success() {
        Ok(stdout.trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        Err(format!("kaggle kernels output failed: {}", stderr.trim()))
    }
}

/// Minimal regex escaping so file names can be used as `--file-pattern`.
fn regex_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for c in input.chars() {
        if !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '/' && c != '.' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// List top-level files of a local folder (used to pick the code file for push).
#[tauri::command]
pub async fn kaggle_list_folder_files(path: String) -> Result<Vec<String>, String> {
    info!("Listing local folder files: {}", path);
    if path.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    let entries = fs::read_dir(&path).map_err(|e| format!("Failed to read folder: {}", e))?;
    for e in entries.filter_map(|e| e.ok()) {
        if e.path().is_file() {
            if let Some(name) = e.file_name().to_str() {
                names.push(name.to_string());
            }
        }
    }
    names.sort();
    Ok(names)
}

// ---------------------------------------------------------------------------
// Part 3 — Datasets (feed data to kernels)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleDataset {
    #[serde(rename = "ref")]
    pub ref_: String, // "owner/slug"
    pub title: String,
    pub last_updated: String,
    pub total_bytes: f64,
    pub download_count: f64,
    pub vote_count: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleDatasetFile {
    pub name: String,
    pub size: String, // bytes as string when CLI gives "123", human "1.2GB" otherwise
    pub creation_date: String,
}

/// Parse a `datasets list` item (JSON object or CSV column array).
fn dataset_from_input(v: &serde_json::Value) -> Option<KaggleDataset> {
    if v.is_object() {
        return Some(KaggleDataset {
            ref_: json_str(v, &["ref"]),
            title: json_str(v, &["title"]),
            last_updated: json_str(v, &["lastUpdated", "last_updated"]),
            total_bytes: json_f64(v, &["totalBytes", "total_bytes"]),
            download_count: json_f64(v, &["downloadCount", "download_count"]),
            vote_count: json_f64(v, &["voteCount", "vote_count"]),
        });
    }
    if let Some(cols) = v.as_array() {
        if cols.len() >= 4 {
            return Some(KaggleDataset {
                ref_: cols[0].as_str().unwrap_or("").to_string(),
                title: cols[1].as_str().unwrap_or("").to_string(),
                last_updated: cols[3].as_str().unwrap_or("").to_string(),
                total_bytes: cols[2]
                    .as_str()
                    .unwrap_or("0")
                    .trim()
                    .trim_end_matches('B')
                    .trim()
                    .parse()
                    .unwrap_or(0.0),
                download_count: 0.0,
                vote_count: 0.0,
            });
        }
    }
    None
}

#[tauri::command]
pub async fn kaggle_datasets(
    app: AppHandle,
    account_id: String,
) -> Result<Vec<KaggleDataset>, String> {
    info!("Listing Kaggle datasets for account: {}", account_id);

    let out = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["datasets", "list", "-m", "--format", "json"],
    )?;
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        if stdout.contains("Not found") {
            return Ok(Vec::new());
        }
        if let (Some(s), Some(e)) = (stdout.find('['), stdout.rfind(']')) {
            if e > s {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&stdout[s..=e]) {
                    if let Some(arr) = parsed.as_array() {
                        return Ok(arr
                            .iter()
                            .filter_map(dataset_from_input)
                            .filter(|d| !d.ref_.is_empty())
                            .collect());
                    }
                }
            }
        }
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let unknown_format = stderr.contains("unrecognized") || stderr.contains("invalid choice");
    if !unknown_format && !stderr.trim().is_empty() {
        return Err(format!("kaggle datasets list failed: {}", stderr.trim()));
    }

    // Fallback: CSV — header "ref,title,size,lastUpdated,..." (size in bytes)
    let out2 = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["datasets", "list", "-m", "-v"],
    )?;
    if !out2.status.success() {
        let stderr2 = String::from_utf8_lossy(&out2.stderr).to_string();
        return Err(format!("kaggle datasets list failed: {}", stderr2.trim()));
    }
    let stdout2 = String::from_utf8_lossy(&out2.stdout).to_string();
    if stdout2.contains("Not found") {
        return Ok(Vec::new());
    }
    let mut datasets = Vec::new();
    for line in stdout2.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("ref,") {
            continue;
        }
        if line.starts_with("Next Page Token") {
            continue;
        }
        let cols: Vec<String> = split_csv_line(line);
        let value = serde_json::Value::Array(
            cols.into_iter().map(serde_json::Value::String).collect(),
        );
        if let Some(d) = dataset_from_input(&value) {
            datasets.push(d);
        }
    }
    Ok(datasets)
}

#[tauri::command]
pub async fn kaggle_dataset_files(
    app: AppHandle,
    account_id: String,
    dataset: String,
) -> Result<Vec<KaggleDatasetFile>, String> {
    info!("Kaggle dataset files: {} ({})", dataset, account_id);

    let out = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["datasets", "files", &dataset, "--format", "json"],
    )?;
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        if stdout.contains("No files found") {
            return Ok(Vec::new());
        }
        if let (Some(s), Some(e)) = (stdout.find('['), stdout.rfind(']')) {
            if e > s {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&stdout[s..=e]) {
                    if let Some(arr) = parsed.as_array() {
                        return Ok(arr
                            .iter()
                            .map(|item| KaggleDatasetFile {
                                name: json_str(item, &["name"]),
                                size: json_str(item, &["size", "totalBytes", "total_bytes"]),
                                creation_date: json_str(item, &["creationDate", "creation_date"]),
                            })
                            .filter(|f| !f.name.is_empty())
                            .collect());
                    }
                }
            }
        }
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let unknown_format = stderr.contains("unrecognized") || stderr.contains("invalid choice");
    if !unknown_format && !stderr.trim().is_empty() {
        return Err(format!("kaggle datasets files failed: {}", stderr.trim()));
    }

    // Fallback: CSV — header "name,total_bytes,creationDate" (may be "name,size,...")
    let out2 = run_command(
        kaggle_command_for_account(&app, &account_id)?,
        &["datasets", "files", &dataset, "-v"],
    )?;
    if !out2.status.success() {
        let stderr2 = String::from_utf8_lossy(&out2.stderr).to_string();
        return Err(format!("kaggle datasets files failed: {}", stderr2.trim()));
    }
    let stdout2 = String::from_utf8_lossy(&out2.stdout).to_string();
    if stdout2.contains("No files found") {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for line in stdout2.lines() {
        let line = line.trim();
        if line.is_empty()
            || line.starts_with("name,")
            || line.starts_with("Next Page Token")
        {
            continue;
        }
        let cols: Vec<String> = split_csv_line(line);
        if cols.len() >= 2 {
            files.push(KaggleDatasetFile {
                name: cols[0].clone(),
                size: cols[1].clone(),
                creation_date: cols.get(2).cloned().unwrap_or_default(),
            });
        }
    }
    Ok(files)
}

#[tauri::command]
pub async fn kaggle_dataset_download(
    app: AppHandle,
    account_id: String,
    dataset: String,
    file: Option<String>,
    path: String,
    unzip: bool,
) -> Result<String, String> {
    info!(
        "Kaggle dataset download: {} ({}), file={:?}, path={}, unzip={}",
        dataset, account_id, file, path, unzip
    );
    if path.trim().is_empty() {
        return Err("Destination path is required".to_string());
    }
    fs::create_dir_all(&path).map_err(|e| format!("Failed to create target dir: {}", e))?;

    let mut args: Vec<&str> = vec!["datasets", "download", &dataset, "-p", path.as_str(), "-o"];
    if unzip {
        args.push("--unzip");
    }
    let file_name_owned;
    if let Some(f) = &file {
        if !f.trim().is_empty() {
            file_name_owned = f.trim().to_string();
            args.push("-f");
            args.push(&file_name_owned);
        }
    }
    let out = run_command(kaggle_command_for_account(&app, &account_id)?, &args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if out.status.success() {
        Ok(stdout.trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        Err(format!("kaggle datasets download failed: {}", stderr.trim()))
    }
}

/// Generate `dataset-metadata.json` (id/title/licenses) then run `datasets create`.
#[tauri::command]
pub async fn kaggle_dataset_create(
    app: AppHandle,
    account_id: String,
    folder: String,
    title: String,
    slug: String,
    license: String,
    is_public: bool,
) -> Result<String, String> {
    info!(
        "Kaggle dataset create: account={}, title={}, slug={}",
        account_id, title, slug
    );
    if folder.trim().is_empty() {
        return Err("Folder is required".to_string());
    }
    if title.trim().chars().count() < 6 || title.trim().chars().count() > 50 {
        return Err("Dataset title must be 6-50 characters".to_string());
    }
    if slug.trim().chars().count() < 6 || slug.trim().chars().count() > 50 {
        return Err("Dataset slug must be 6-50 characters".to_string());
    }
    if license.trim().is_empty() {
        return Err("License is required".to_string());
    }
    let username = resolve_username_for(&app, &account_id)?;

    let metadata = serde_json::json!({
        "id": format!("{}/{}", username, slug.trim()),
        "title": title.trim(),
        "licenses": [{ "name": license.trim() }],
    });
    let metadata_raw = serde_json::to_string_pretty(&metadata)
        .map_err(|e| format!("Failed to serialize dataset-metadata.json: {}", e))?;
    let meta_path = Path::new(&folder).join("dataset-metadata.json");
    backup_and_write(&meta_path, &metadata_raw)?;
    info!("Wrote dataset-metadata.json (id={}/{})", username, slug.trim());

    let mut args: Vec<&str> = vec!["datasets", "create", "-p", folder.as_str()];
    if is_public {
        args.push("-u");
    }
    let out = run_command(kaggle_command_for_account(&app, &account_id)?, &args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if out.status.success() && !stdout.contains("Dataset creation error") && !stdout.contains("error") {
        Ok(stdout.trim().to_string())
    } else {
        let combined = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("{}\n{}", stdout.trim(), stderr.trim())
        };
        Err(combined)
    }
}

/// Run `datasets version` on an existing dataset id, (re)writing metadata {id} first.
#[tauri::command]
pub async fn kaggle_dataset_version(
    app: AppHandle,
    account_id: String,
    folder: String,
    dataset: String,
    notes: String,
) -> Result<String, String> {
    info!(
        "Kaggle dataset version: {} ({}), folder={}, notes={}",
        dataset, account_id, folder, notes
    );
    if folder.trim().is_empty() {
        return Err("Folder is required".to_string());
    }
    if dataset.trim().is_empty() || !dataset.contains('/') {
        return Err("Select an existing dataset (owner/slug)".to_string());
    }
    if notes.trim().is_empty() {
        return Err("Version notes are required".to_string());
    }

    // Ensure the folder points at the right dataset
    let metadata = serde_json::json!({ "id": dataset.trim() });
    let metadata_raw = serde_json::to_string_pretty(&metadata)
        .map_err(|e| format!("Failed to serialize dataset-metadata.json: {}", e))?;
    let meta_path = Path::new(&folder).join("dataset-metadata.json");
    backup_and_write(&meta_path, &metadata_raw)?;

    let args = ["datasets", "version", "-p", folder.as_str(), "-m", notes.as_str()];
    let out = run_command(kaggle_command_for_account(&app, &account_id)?, &args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if out.status.success() && !stdout.contains("error") {
        Ok(stdout.trim().to_string())
    } else {
        let combined = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("{}\n{}", stdout.trim(), stderr.trim())
        };
        Err(combined)
    }
}

// ---------------------------------------------------------------------------
// Part 4 — AloRun (modal-run style: package a local Python project & run it)
//
// Inspired by KRun (nhminh107/KRun-PyProjectOnKaggle, MIT). The project tree is
// archived (tar.gz), embedded into a generated Python runner (or, when the
// runner exceeds Kaggle's ~1MB source limit, uploaded as a private per-job
// dataset the kernel attaches) and pushed with `kernels push`.
// ---------------------------------------------------------------------------

const MAX_PACKAGE_BYTES: u64 = 20 * 1024 * 1024; // 20 MB, same ceiling as KRun
const MAX_RUNNER_BYTES: usize = 900_000; // headroom below Kaggle's ~1 MB source limit
const HARD_RUNNER_BYTES: usize = 1_000_000;

const DEFAULT_IGNORES: &[&str] = &[
    ".git",
    ".krun",
    ".aloignore",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".ipynb_checkpoints",
    ".kaggle",
    ".idea",
    ".vscode",
    "credentials.json",
    "access_token",
    "kaggle.json",
    ".DS_Store",
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa",
    "id_ed25519",
    "*.pyc",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KaggleProjectScan {
    pub root: String,
    pub file_count: u64,
    pub total_bytes: u64,
    pub entrypoints: Vec<String>,
    pub requirements: String, // relative posix path or empty
    pub pyproject: String,    // relative posix path or empty
    pub over_limit: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct KaggleRunProjectConfig {
    pub title: String,
    pub slug: String,
    #[serde(default)]
    pub entrypoint: String, // relative posix path; required in script mode
    #[serde(default)]
    pub module: String, // "-m" mode: package/module name (overrides entrypoint)
    #[serde(default)]
    pub requirements: String, // relative path to requirements.txt / pyproject.toml; empty = none
    #[serde(default)]
    pub extra_packages: Vec<String>,
    #[serde(default)]
    pub dataset_sources: Vec<String>,
    #[serde(default)]
    pub secrets: Vec<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub output_paths: Vec<String>,
    #[serde(default)]
    pub accelerator: String, // machine_shape, e.g. "NvidiaTeslaT4"
    #[serde(default = "der_true")]
    pub enable_internet: bool,
    #[serde(default)]
    pub no_run: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct KaggleRunProjectResult {
    pub kernel: String, // owner/slug
    pub title: String,
    pub transport: String, // "embedded" | "private_dataset:<owner/slug>"
    pub file_count: u64,
    pub source_bytes: u64,
    pub runner_bytes: usize,
    pub message: String,
}

/// Minimal glob matcher for ignore rules: supports `*` (any, without `/`),
/// `**` (any, crossing `/`) and `?` (single, without `/`).
fn glob_match_impl(pat: &[u8], val: &[u8]) -> bool {
    if pat.is_empty() {
        return val.is_empty();
    }
    match pat[0] {
        b'*' => {
            if pat.len() > 1 && pat[1] == b'*' {
                let rest = &pat[2..];
                for i in 0..=val.len() {
                    if glob_match_impl(rest, &val[i..]) {
                        return true;
                    }
                }
                false
            } else {
                let rest = &pat[1..];
                for i in 0..=val.len() {
                    if i > 0 && val[i - 1] == b'/' {
                        break;
                    }
                    if glob_match_impl(rest, &val[i..]) {
                        return true;
                    }
                }
                false
            }
        }
        b'?' => !val.is_empty() && val[0] != b'/' && glob_match_impl(&pat[1..], &val[1..]),
        c => !val.is_empty() && val[0] == c && glob_match_impl(&pat[1..], &val[1..]),
    }
}

fn glob_match(pattern: &str, value: &str) -> bool {
    glob_match_impl(pattern.as_bytes(), value.as_bytes())
}

/// Apply one raw ignore rule to a project-relative posix path
/// (loosely mirrors the .gitignore subset KRun documents).
fn rule_matches(raw: &str, rel_posix: &str) -> bool {
    let anchored = raw.starts_with('/');
    let pat = raw.trim_start_matches('/').trim_end_matches('/');
    if pat.is_empty() {
        return false;
    }
    if anchored {
        if glob_match(pat, rel_posix) {
            return true;
        }
        // anchored directory: also match everything beneath it
        return !(pat.contains('*') || pat.contains('?'))
            && rel_posix.starts_with(&format!("{}/", pat));
    }
    if !pat.contains('/') {
        // unanchored, single segment: matches any path component
        return rel_posix.split('/').any(|part| glob_match(pat, part));
    }
    // mid-path prefix: match the path itself or anything beneath the dir
    if glob_match(pat, rel_posix) {
        return true;
    }
    !(pat.contains('*') || pat.contains('?')) && rel_posix.starts_with(&format!("{}/", pat))
}

/// Mandatory excludes first (never overridable), then user rules
/// from the root `.gitignore` / `.aloignore` with last-match-wins negation.
fn path_ignored(rel_posix: &str, user_rules: &[String]) -> bool {
    for d in DEFAULT_IGNORES {
        if rule_matches(d, rel_posix) {
            return true;
        }
    }
    let mut ignored = false;
    for raw in user_rules {
        let (negate, pat) = match raw.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, raw.as_str()),
        };
        if rule_matches(pat, rel_posix) {
            ignored = !negate;
        }
    }
    ignored
}

fn read_ignore_rules(root: &Path) -> Vec<String> {
    let mut rules = Vec::new();
    for name in [".gitignore", ".aloignore"] {
        if let Ok(content) = fs::read_to_string(root.join(name)) {
            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                rules.push(line.to_string());
            }
        }
    }
    rules
}

/// Walk the project root, pruning ignored/symlinked dirs. Returns
/// (sorted relative posix files, file_count, total_bytes, user_rules).
fn collect_project_files(
    root: &Path,
) -> Result<(Vec<(String, PathBuf)>, u64, u64, Vec<String>), String> {
    let rules = read_ignore_rules(root);
    let mut files: Vec<(String, PathBuf)> = Vec::new();

    fn walk(
        rel_prefix: &str,
        dir: &Path,
        rules: &[String],
        files: &mut Vec<(String, PathBuf)>,
    ) -> Result<(), String> {
        let entries = fs::read_dir(dir)
            .map_err(|e| format!("Failed to read {}: {}", dir.display(), e))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("Bad entry in {}: {}", dir.display(), e))?;
            let path = entry.path();
            if path.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", rel_prefix, name)
            };
            if path.is_dir() {
                if !path_ignored(&rel, rules) {
                    walk(&rel, &path, rules, files)?;
                }
            } else if path.is_file() && !path_ignored(&rel, rules) {
                files.push((rel, path));
            }
        }
        Ok(())
    }

    walk("", root, &rules, &mut files)?;
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let file_count = files.len() as u64;
    let total_bytes: u64 = files
        .iter()
        .map(|(_, abs)| fs::metadata(abs).map(|m| m.len()).unwrap_or(0))
        .sum();
    Ok((files, file_count, total_bytes, rules))
}

fn top_largest(files: &[(String, PathBuf)], n: usize) -> String {
    let mut sized: Vec<(u64, &str)> = files
        .iter()
        .map(|(rel, abs)| (fs::metadata(abs).map(|m| m.len()).unwrap_or(0), rel.as_str()))
        .collect();
    sized.sort_by(|a, b| b.0.cmp(&a.0));
    sized
        .into_iter()
        .take(n)
        .map(|(size, rel)| format!("{} ({} bytes)", rel, size))
        .collect::<Vec<_>>()
        .join(", ")
}

#[tauri::command]
pub async fn kaggle_scan_project(project_root: String) -> Result<KaggleProjectScan, String> {
    info!("Scanning local project for alo-run: {}", project_root);
    let root = PathBuf::from(project_root.trim());
    if project_root.trim().is_empty() || !root.is_dir() {
        return Err(format!("Not a folder: {}", project_root.trim()));
    }
    let (files, file_count, total_bytes, _) = collect_project_files(&root)?;
    let rels: Vec<String> = files.iter().map(|(rel, _)| rel.clone()).collect();

    let mut warnings = Vec::new();
    if total_bytes > MAX_PACKAGE_BYTES {
        warnings.push(format!(
            "Project is over the 20 MB limit — trim large files or attach data via datasets. Largest: {}",
            top_largest(&files, 3)
        ));
    }
    if file_count == 0 {
        warnings.push(
            "No files left after ignore rules — check .gitignore/.aloignore in the project".to_string(),
        );
    }

    Ok(KaggleProjectScan {
        root: root.display().to_string(),
        file_count,
        total_bytes,
        entrypoints: rels
            .iter()
            .filter(|r| r.to_ascii_lowercase().ends_with(".py"))
            .take(300)
            .cloned()
            .collect(),
        requirements: rels
            .iter()
            .find(|r| r.eq_ignore_ascii_case("requirements.txt"))
            .cloned()
            .unwrap_or_default(),
        pyproject: rels
            .iter()
            .find(|r| r.eq_ignore_ascii_case("pyproject.toml"))
            .cloned()
            .unwrap_or_default(),
        over_limit: total_bytes > MAX_PACKAGE_BYTES,
        warnings,
    })
}

fn valid_module_name(m: &str) -> bool {
    !m.is_empty()
        && m.split('.')
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

/// Sanitize + validate the run config (paths normalized to posix separators).
fn normalize_run_config(config: KaggleRunProjectConfig) -> Result<KaggleRunProjectConfig, String> {
    let mut c = config;
    c.title = c.title.trim().to_string();
    c.slug = c.slug.trim().to_lowercase().replace('_', "-");
    c.entrypoint = c.entrypoint.trim().replace('\\', "/");
    c.requirements = c.requirements.trim().replace('\\', "/");

    if c.title.chars().count() < 5 {
        return Err("Title must be at least 5 characters".to_string());
    }
    if !c.slug.is_empty()
        && !c
            .slug
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
    {
        return Err("Slug may only contain lowercase letters, numbers and dashes".to_string());
    }
    if c.slug.starts_with('-') || c.slug.ends_with('-') {
        return Err("Slug may not start or end with a dash".to_string());
    }

    let script_mode = !c.entrypoint.is_empty();
    let module_mode = !c.module.trim().is_empty();
    if script_mode == module_mode {
        return Err("Provide either an entrypoint file (script) or a module name (-m)".to_string());
    }
    if script_mode && !c.entrypoint.ends_with(".py") {
        return Err("Entrypoint must be a .py file".to_string());
    }
    if module_mode {
        let m = c.module.trim().to_string();
        if !valid_module_name(&m) {
            return Err("Module name must look like 'my_pkg' or 'my_pkg.main'".to_string());
        }
        c.module = m;
    }

    // datasets: each must be owner/slug
    for ds in &c.dataset_sources {
        let parts: Vec<&str> = ds.split('/').collect();
        if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
            return Err(format!("Dataset source must be owner/slug, got '{}'", ds));
        }
    }
    // packages: none may look like a pip option
    for pkg in &c.extra_packages {
        if pkg.trim().is_empty() {
            return Err("Extra packages contain an empty item".to_string());
        }
        if pkg.starts_with('-') {
            return Err(format!("Extra package '{}' looks like a pip option", pkg));
        }
    }
    // secrets: identifiers only
    for s in &c.secrets {
        if !s.is_empty()
            && (s.starts_with(|c: char| c.is_ascii_digit())
                || !s
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_'))
        {
            return Err(format!("Secret name '{}' is not a valid identifier", s));
        }
    }
    // outputs: project-relative, not root
    let mut outputs = Vec::new();
    for raw in &c.output_paths {
        let o = raw.trim().trim_matches('/').to_string();
        if o.is_empty() || o == "." {
            return Err(format!(
                "Output path '{}' must name a folder inside the project",
                raw
            ));
        }
        if Path::new(&o).is_absolute() || o.split('/').any(|p| p == "..") {
            return Err(format!("Output path must stay inside the project: {}", o));
        }
        if !outputs.contains(&o) {
            outputs.push(o);
        }
    }
    if outputs.is_empty() {
        outputs.push("outputs".to_string()); // KRun-style default collection folder
    }
    c.output_paths = outputs;
    Ok(c)
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

struct RunnerDeps {
    entrypoint: String,
    module: String,
    module_path: String,
    args: Vec<String>,
    requirements: Option<String>,
    dep_project: Option<String>,
    extra_packages: Vec<String>,
    secrets: Vec<String>,
    outputs: Vec<String>,
}

fn json_or_null(v: Option<&str>) -> String {
    match v {
        Some(s) => serde_json::to_string(s).unwrap_or_else(|_| "null".to_string()),
        None => "null".to_string(),
    }
}

fn render_run_runner(payload: &str, archive: Option<(&str, &str)>, deps: &RunnerDeps) -> String {
    let template = include_str!("kaggle_runner_template.py");
    let json_str = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string());
    let json_arr = |v: &[String]| serde_json::to_string(v).unwrap_or_else(|_| "[]".to_string());

    let entrypoint_json = json_str(&deps.entrypoint);
    let module_json = if deps.module.is_empty() {
        "null".to_string()
    } else {
        json_str(&deps.module)
    };
    let module_path_json = json_str(&deps.module_path);
    let args_json = json_arr(&deps.args);
    let requirements_json = json_or_null(deps.requirements.as_deref());
    let dep_project_json = json_or_null(deps.dep_project.as_deref());
    let extras_json = json_arr(&deps.extra_packages);
    let secrets_json = json_arr(&deps.secrets);
    let outputs_json = json_arr(&deps.outputs);

    let base = template
        .replace("@@PAYLOAD@@", payload)
        .replace("@@ENTRYPOINT@@", &entrypoint_json)
        .replace("@@MODULE@@", &module_json)
        .replace("@@MODULE_PATH@@", &module_path_json)
        .replace("@@ARGS@@", &args_json)
        .replace("@@REQUIREMENTS@@", &requirements_json)
        .replace("@@DEP_PROJECT@@", &dep_project_json)
        .replace("@@EXTRA_PACKAGES@@", &extras_json)
        .replace("@@SECRET_NAMES@@", &secrets_json)
        .replace("@@OUTPUTS@@", &outputs_json);

    match archive {
        Some((name, digest)) => {
            let name_json = json_str(name);
            let digest_json = json_str(digest);
            base.replace("@@ARCHIVE_NAME@@", &name_json)
                .replace("@@ARCHIVE_DIGEST@@", &digest_json)
        }
        None => base
            .replace("@@ARCHIVE_NAME@@", "null")
            .replace("@@ARCHIVE_DIGEST@@", "null"),
    }
}

fn build_archive(_root: &Path, files: &[(String, PathBuf)]) -> Result<Vec<u8>, String> {
    use flate2::write::GzEncoder;
    let gz = GzEncoder::new(Vec::new(), flate2::Compression::default());
    let mut builder = tar::Builder::new(gz);
    for (rel, abs) in files {
        let mut file = fs::File::open(abs)
            .map_err(|e| format!("Failed to open {}: {}", rel, e))?;
        builder
            .append_file(Path::new(rel), &mut file)
            .map_err(|e| format!("Failed to archive {}: {}", rel, e))?;
    }
    builder
        .into_inner()
        .map_err(|e| format!("Failed to finalize archive: {}", e))?
        .finish()
        .map_err(|e| format!("Failed to compress archive: {}", e))
}

fn prepare_runs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    let runs_root = base.join("kaggle").join("runs");
    fs::create_dir_all(&runs_root)
        .map_err(|e| format!("Failed to create {}: {}", runs_root.display(), e))?;

    // Opportunistic cleanup: drop run dirs older than 24h
    if let Ok(entries) = fs::read_dir(&runs_root) {
        if let Some(cutoff) = SystemTime::now().checked_sub(std::time::Duration::from_secs(86_400))
        {
            for e in entries.filter_map(|e| e.ok()) {
                let p = e.path();
                if p.is_dir() {
                    if let Ok(md) = e.metadata() {
                        if let Ok(modified) = md.modified() {
                            if modified < cutoff {
                                let _ = fs::remove_dir_all(&p);
                            }
                        }
                    }
                }
            }
        }
    }

    let dir = runs_root.join(format!("{}-{}", now_unix(), uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create run dir: {}", e))?;
    Ok(dir)
}

/// `kaggle datasets status <id>` until "ready" (CLI >= 2.2, same contract as KRun).
fn wait_package_dataset(
    app: &AppHandle,
    account_id: &str,
    dataset_id: &str,
) -> Result<(), String> {
    let deadline_and_attempt = 120usize; // 120 * 5s = 10 min
    for attempt in 0..deadline_and_attempt {
        let out = run_command(
            kaggle_command_for_account(app, account_id)?,
            &["datasets", "status", dataset_id],
        )?;
        let raw = String::from_utf8_lossy(&out.stdout)
            .trim()
            .to_lowercase()
            .to_string();
        if raw == "ready" {
            return Ok(());
        }
        let in_progress = ["queued", "processing", "not_yet_persisted", "blobs_received",
            "blobs_decompressed", "blobs_copied_to_sds", "individual_blobs_compressed",
            "reprocessing"];
        if !out.status.success() || !in_progress.iter().any(|w| raw.contains(w)) {
            if attempt + 1 < 3 && (raw.contains("timeout") || raw.contains("connection")) {
                std::thread::sleep(std::time::Duration::from_secs(3));
                continue;
            }
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(format!(
                "Package dataset {} is not ready (status: {})",
                dataset_id,
                if stderr.is_empty() { raw } else { stderr }
            ));
        }
        std::thread::sleep(std::time::Duration::from_secs(5));
    }
    Err(format!(
        "Timed out waiting for package dataset {}. Check it on Kaggle before retrying.",
        dataset_id
    ))
}

/// Upload the archive as a private per-job dataset (only for large projects).
fn upload_package_dataset(
    app: &AppHandle,
    account_id: &str,
    username: &str,
    dataset_dir: &Path,
) -> Result<String, String> {
    let dataset_slug = format!("alogpu-run-{}", now_unix());
    let dataset_id = format!("{}/{}", username, dataset_slug);
    let metadata = serde_json::json!({
        "id": dataset_id,
        "title": dataset_slug.replace('-', " "),
        "licenses": [{ "name": "other" }],
        "description": "Private AloGPU run package. Do not edit or delete while the run exists.",
    });
    let raw = serde_json::to_string_pretty(&metadata)
        .map_err(|e| format!("Failed to serialize dataset-metadata.json: {}", e))?;
    secure_write(&dataset_dir.join("dataset-metadata.json"), &raw)?;

    let out = run_command(
        kaggle_command_for_account(app, account_id)?,
        &["datasets", "create", "-p", dataset_dir.display().to_string().as_str()],
    )?;
    if !out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "AloGPU package dataset upload failed: {}{}",
            stdout.trim(),
            stderr.trim()
        ));
    }
    wait_package_dataset(app, account_id, &dataset_id)?;
    Ok(dataset_id)
}

fn run_project_blocking(
    app: AppHandle,
    account_id: String,
    project_root: String,
    config: KaggleRunProjectConfig,
) -> Result<KaggleRunProjectResult, String> {
    let started = std::time::Instant::now();
    info!(
        "AloRun: account={}, root={}, title={}",
        account_id, project_root, config.title
    );

    let config = normalize_run_config(config)?;
    let root = PathBuf::from(project_root.trim());
    if project_root.trim().is_empty() || !root.is_dir() {
        return Err(format!("Project root folder not found: {}", root.display()));
    }

    let (files, file_count, total_bytes, _) = collect_project_files(&root)?;
    if files.is_empty() {
        return Err(
            "No files were collected from the project — check ignore rules".to_string(),
        );
    }
    if total_bytes > MAX_PACKAGE_BYTES {
        return Err(format!(
            "Project exceeds the 20 MB package limit. Largest files: {}. \
             Trim large inputs or attach them via Kaggle datasets instead.",
            top_largest(&files, 5)
        ));
    }

    // Validate entrypoint/module against the collected file list
    let rels: std::collections::HashSet<String> =
        files.iter().map(|(r, _)| r.clone()).collect();
    let mut module_path = ".".to_string();
    let (run_entrypoint, run_module) = if !config.entrypoint.is_empty() {
        if !rels.contains(&config.entrypoint) {
            return Err(format!(
                "Entrypoint '{}' was excluded by ignore rules or does not exist",
                config.entrypoint
            ));
        }
        (config.entrypoint.clone(), String::new())
    } else {
        let m = config.module.trim();
        let mod_dir = m.replace('.', "/");
        let candidates: [(&str, String); 4] = [
            ("", format!("{}/__main__.py", mod_dir)),
            ("", format!("{}.py", mod_dir)),
            ("src", format!("{}/__main__.py", mod_dir)),
            ("src", format!("{}.py", mod_dir)),
        ];
        let mut found = None;
        for (base, rel) in candidates.iter() {
            let base = if base.is_empty() {
                String::new()
            } else {
                format!("{}/", base)
            };
            let full = format!("{}{}", base, rel);
            if rels.contains(&full) {
                found = Some((base, full));
                break;
            }
        }
        match found {
            Some((base, _full)) => {
                module_path = if base.is_empty() { "." } else { "src" }.to_string();
                (m.to_string(), m.to_string())
            }
            None => {
                return Err(format!(
                    "Module '{}' not found: expected {}.py/{}__main__.py in project root or src/",
                    m, mod_dir, mod_dir
                ));
            }
        }
    };
    // (run_entrypoint doubles as argv[0]; run_module is empty in script mode)

    // Validate dependency file
    let mut requirements: Option<String> = None;
    let mut dep_project: Option<String> = None;
    if !config.requirements.is_empty() && !rels.contains(&config.requirements) {
        return Err(format!(
            "Dependency file '{}' was excluded by ignore rules or does not exist",
            config.requirements
        ));
    }
    if config.requirements.ends_with(".toml") {
        dep_project = if config.requirements.contains('/') {
            Some(
                Path::new(&config.requirements)
                    .parent()
                    .map(|p| p.display().to_string().replace('\\', "/"))
                    .unwrap_or_else(|| ".".to_string()),
            )
        } else {
            Some(".".to_string())
        };
    } else if !config.requirements.is_empty() {
        requirements = Some(config.requirements.clone());
    }

    let deps_needing_net = requirements.is_some()
        || dep_project.is_some()
        || !config.extra_packages.is_empty();
    if deps_needing_net && !config.enable_internet {
        return Err(
            "Internet is OFF but dependencies were declared — pip cannot install them \
             without internet. Enable internet or drop the dependency config."
                .to_string(),
        );
    }

    let deps = RunnerDeps {
        entrypoint: run_entrypoint,
        module: run_module,
        module_path,
        args: config.args.iter().map(|a| a.trim().to_string()).filter(|a| !a.is_empty()).collect(),
        requirements,
        dep_project,
        extra_packages: config
            .extra_packages
            .iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect(),
        secrets: config.secrets.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        outputs: config.output_paths.clone(),
    };

    let username = resolve_username_for(&app, &account_id)?;
    let runs_dir = prepare_runs_dir(&app)?;
    let workspace = runs_dir.join("workspace");
    let result: Result<KaggleRunProjectResult, String> = (|| {
        let archive = build_archive(&root, &files)?;
        use base64::Engine as _;
        let payload_initial = base64::engine::general_purpose::STANDARD.encode(&archive);

        let mut runner = render_run_runner(&payload_initial, None, &deps);
        let mut transport = "embedded".to_string();
        let mut attached: Vec<String> = config.dataset_sources.clone();

        if runner.len() >= MAX_RUNNER_BYTES {
            // Large project: ship the archive as a private per-job dataset.
            let digest = sha256_hex(&archive);
            let dataset_dir = runs_dir.join("dataset");
            fs::create_dir_all(&dataset_dir)
                .map_err(|e| format!("Failed to create dataset dir: {}", e))?;
            let archive_name = format!("alogpu-{}.bin", &digest[..16]);
            fs::write(dataset_dir.join(&archive_name), &archive)
                .map_err(|e| format!("Failed to write package archive: {}", e))?;
            let dataset_id = upload_package_dataset(&app, &account_id, &username, &dataset_dir)?;
            attached.insert(0, dataset_id.clone());
            transport = format!("private_dataset:{}", dataset_id);
            runner = render_run_runner("", Some((archive_name.as_str(), digest.as_str())), &deps);
            if runner.len() >= HARD_RUNNER_BYTES {
                return Err(
                    "Runner exceeds Kaggle's ~1 MB source limit — reduce arguments/configuration"
                        .to_string(),
                );
            }
        }

        fs::create_dir_all(&workspace)
            .map_err(|e| format!("Failed to create workspace dir: {}", e))?;
        fs::write(workspace.join("runner.py"), &runner)
            .map_err(|e| format!("Failed to write runner.py: {}", e))?;

        // kernel-metadata.json — mirrors kaggle_kernel_push (machine_shape)
        let mut metadata = serde_json::json!({
            "id": format!("{}/{}", username, config.slug),
            "title": config.title,
            "code_file": "runner.py",
            "language": "python",
            "kernel_type": "script",
            "is_private": true,
            "enable_internet": config.enable_internet,
            "dataset_sources": attached,
            "kernel_sources": [],
        });
        if !config.accelerator.is_empty() {
            metadata["machine_shape"] = serde_json::Value::String(config.accelerator.clone());
        }
        let metadata_raw = serde_json::to_string_pretty(&metadata)
            .map_err(|e| format!("Failed to serialize kernel-metadata.json: {}", e))?;
        secure_write(&workspace.join("kernel-metadata.json"), &metadata_raw)?;

        let mut args: Vec<String> = vec![
            "kernels".to_string(),
            "push".to_string(),
            "-p".to_string(),
            workspace.display().to_string(),
        ];
        if config.no_run {
            args.push("--no-run".to_string());
        }
        let args_ref: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let out = run_command(kaggle_command_for_account(&app, &account_id)?, &args_ref)?;
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        let success = out.status.success() && !stdout.contains("Kernel push error");
        if !success {
            let combined = if stderr.trim().is_empty() {
                stdout.trim().to_string()
            } else {
                format!("{}{}", stdout.trim(), stderr.trim())
            };
            return Err(format!("kernels push failed: {}", combined));
        }

        info!(
            "AloRun submitted {} in {}s ({} files, {} bytes, {})",
            format!("{}/{}", username, config.slug),
            started.elapsed().as_secs(),
            file_count,
            total_bytes,
            transport
        );
        Ok(KaggleRunProjectResult {
            kernel: format!("{}/{}", username, config.slug),
            title: config.title.clone(),
            transport,
            file_count,
            source_bytes: total_bytes,
            runner_bytes: runner.len(),
            message: stdout.trim().to_string(),
        })
    })();

    match result {
        Ok(res) => {
            // Cleanup temp artifacts on success
            let _ = fs::remove_dir_all(&runs_dir);
            Ok(res)
        }
        Err(e) => {
            error!("AloRun failed, keeping {} for inspection: {}", runs_dir.display(), e);
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn kaggle_run_project(
    app: AppHandle,
    account_id: String,
    project_root: String,
    config: KaggleRunProjectConfig,
) -> Result<KaggleRunProjectResult, String> {
    info!("kaggle_run_project: account={}, root={}", account_id, project_root);
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        run_project_blocking(handle, account_id, project_root, config)
    })
    .await
    .map_err(|e| format!("AloRun task failed: {}", e))?
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountCommandResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub success: bool,
    pub kernel_ref: Option<String>,
}

fn parse_kernel_ref_from_output(
    stdout: &str,
    stderr: &str,
    expected_username: Option<&str>,
) -> Option<String> {
    // 1. Collect all kaggle.com/code/<user>/<slug> URLs; prefer one matching expected_username,
    // otherwise fall back to the first match (usually Kaggle CLI's real push URL before script banners).
    let mut url_matches: Vec<String> = Vec::new();
    for text in [stdout, stderr] {
        let mut search_from = 0usize;
        while let Some(rel_pos) = text[search_from..].find("kaggle.com/code/") {
            let pos = search_from + rel_pos;
            let after = &text[pos + 16..];
            let end = after
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ')' || c == '>')
                .unwrap_or(after.len());
            let candidate = after[..end].trim_matches('/');
            if candidate.contains('/') {
                url_matches.push(candidate.to_string());
            }
            search_from = pos + 16;
        }
    }
    if !url_matches.is_empty() {
        if let Some(expected) = expected_username.filter(|u| !u.is_empty()) {
            let prefix = format!("{}/", expected.to_lowercase());
            if let Some(exact) = url_matches
                .iter()
                .rev()
                .find(|c| c.to_lowercase().starts_with(&prefix))
            {
                return Some(exact.clone());
            }
        }
        return url_matches.first().cloned();
    }
    // 2. Last line starting with "Kernel ID:" (e.g. from kaggle_push.py, including 409 retry updates)
    let mut kernel_id_match: Option<String> = None;
    for line in stdout.lines().chain(stderr.lines()) {
        let t = line.trim();
        if t.to_lowercase().starts_with("kernel id:") {
            let part = t[10..].trim();
            if let Some(first_word) = part.split_whitespace().next() {
                if first_word.contains('/') {
                    kernel_id_match = Some(first_word.to_string());
                }
            }
        }
    }
    if kernel_id_match.is_some() {
        return kernel_id_match;
    }
    // 3. Search for "id": "<user>/<slug>" (e.g. metadata dumps)
    for line in stdout.lines().chain(stderr.lines()) {
        if line.contains("\"id\":") {
            let parts: Vec<&str> = line.split('"').collect();
            if parts.len() >= 4 && parts[3].contains('/') {
                return Some(parts[3].to_string());
            }
        }
    }
    None
}

#[tauri::command]
pub async fn kaggle_run_account_command(
    app: AppHandle,
    account_id: String,
    working_dir: String,
    command: String,
) -> Result<AccountCommandResult, String> {
    info!(
        "kaggle_run_account_command: account={}, dir={}, cmd={}",
        account_id, working_dir, command
    );

    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let work_path = PathBuf::from(working_dir.trim());
        if !work_path.is_dir() {
            return Err(format!("Working directory does not exist: {}", working_dir));
        }

        #[cfg(target_os = "windows")]
        let mut cmd = crate::utils::create_command("cmd.exe");
        #[cfg(target_os = "windows")]
        cmd.args(["/C", &command]);

        #[cfg(not(target_os = "windows"))]
        let mut cmd = crate::utils::create_command("sh");
        #[cfg(not(target_os = "windows"))]
        cmd.args(["-c", &command]);

        cmd.current_dir(&work_path);
        cmd.env("PYTHONIOENCODING", "utf-8");

        if let Some(meta) = try_read_account_meta_for(&handle, &account_id) {
            let dir = account_dir(&handle, &account_id)?;
            if !meta.username.is_empty() {
                cmd.env("KAGGLE_USERNAME", &meta.username);
            }
            match meta.auth_method.as_str() {
                "legacy_key" => {
                    cmd.env("KAGGLE_CONFIG_DIR", &dir);
                    cmd.env_remove("KAGGLE_API_TOKEN");
                }
                "api_token" => {
                    let token_path = dir.join("token");
                    if let Ok(token) = fs::read_to_string(&token_path) {
                        cmd.env("KAGGLE_API_TOKEN", token.trim());
                    }
                    cmd.env_remove("KAGGLE_KEY");
                }
                _ => {}
            }
        }

        let out = cmd
            .output()
            .map_err(|e| format!("Failed to execute command: {}", e))?;

        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        let exit_code = out.status.code().unwrap_or(-1);
        let mut success = out.status.success();

        let out_lower = stdout.to_lowercase();
        let err_lower = stderr.to_lowercase();
        let has_error = out_lower.contains("[error]")
            || out_lower.contains("thất bại")
            || out_lower.contains("maximum batch gpu session count")
            || out_lower.contains("kernel push error")
            || out_lower.contains("push failed")
            || out_lower.contains("kaggle rejected")
            || out_lower.contains("client error:")
            || out_lower.contains("server error:")
            || err_lower.contains("kernel push error")
            || err_lower.contains("push failed")
            || err_lower.contains("client error:")
            || err_lower.contains("server error:")
            || err_lower.contains("error:")
            || exit_code != 0;

        if has_error {
            success = false;
        }

        let expected_username = try_read_account_meta_for(&handle, &account_id)
            .map(|m| m.username)
            .filter(|u| !u.is_empty());

        let mut kernel_ref =
            parse_kernel_ref_from_output(&stdout, &stderr, expected_username.as_deref());

        // Fallback: check build_kaggle_kernel/kernel-metadata.json or kernel-metadata.json
        if kernel_ref.is_none() {
            let candidate_metas = [
                work_path.join("build_kaggle_kernel").join("kernel-metadata.json"),
                work_path.join("kernel-metadata.json"),
            ];
            for meta_path in candidate_metas {
                if meta_path.is_file() {
                    if let Ok(raw) = fs::read_to_string(&meta_path) {
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                            if let Some(id_str) = val.get("id").and_then(|v| v.as_str()) {
                                if id_str.contains('/') {
                                    kernel_ref = Some(id_str.to_string());
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Ensure kernel_ref owner matches the assigned account's Kaggle username
        // (some launcher scripts print active.json's username even when pushing with KAGGLE_API_TOKEN)
        if let (Some(expected), Some(kref)) = (expected_username.as_deref(), kernel_ref.as_ref()) {
            if let Some((_, slug)) = kref.split_once('/') {
                if !slug.is_empty() {
                    kernel_ref = Some(format!("{}/{}", expected, slug));
                }
            }
        }

        Ok(AccountCommandResult {
            stdout,
            stderr,
            exit_code,
            success,
            kernel_ref,
        })
    })
    .await
    .map_err(|e| format!("Task execution failed: {}", e))?
}

#[tauri::command]
pub async fn kaggle_stop_kernel(
    app: AppHandle,
    account_id: String,
    kernel: String,
) -> Result<bool, String> {
    info!(
        "Stopping/deleting kernel to release GPU: {} for account: {}",
        kernel, account_id
    );

    let known_username = try_read_account_meta_for(&app, &account_id)
        .map(|m| m.username)
        .unwrap_or_default();

    tokio::task::spawn_blocking(move || {
        let mut cmd = python_command_for_account(&app, &account_id)?;
        let py_script = r#"
import sys

try:
    kernel_input = sys.argv[1].strip()
    known_uname = sys.argv[2].strip() if len(sys.argv) > 2 else ''
    from kaggle.api.kaggle_api_extended import KaggleApi
    from kagglesdk.kernels.types.kernels_api_service import (
        ApiDeleteKernelRequest,
        ApiGetKernelSessionStatusRequest,
    )

    api = KaggleApi()
    api.authenticate()

    cfg = getattr(api, 'config_values', {}) or {}
    actual_username = known_uname or cfg.get('username', '')

    owner = actual_username
    slug = kernel_input
    if '/' in kernel_input:
        parts = kernel_input.split('/')
        owner = parts[0]
        slug = parts[1]
        if actual_username:
            owner = actual_username

    target_slug = slug

    # Look up actual user kernels to resolve human titles or slight slug differences
    try:
        user_kernels = api.kernels_list(mine=True, sort_by='dateRun', page_size=100)
        for k in (user_kernels or []):
            k_ref = getattr(k, 'ref', '') or ''
            k_title = getattr(k, 'title', '') or ''
            k_slug = k_ref.split('/')[1] if '/' in k_ref else ''

            if (k_ref.lower() == kernel_input.lower() or
                (k_slug and k_slug.lower() == slug.lower()) or
                (k_slug and k_slug.lower() == kernel_input.lower()) or
                (k_title and k_title.lower() == kernel_input.lower()) or
                (k_title and k_title.lower() == slug.lower())):
                target_slug = k_slug
                if '/' in k_ref:
                    owner = k_ref.split('/')[0]
                break
    except Exception:
        pass

    target_owner = owner or actual_username

    with api.build_kaggle_client() as kaggle:
        # 1. Check current session status first: if already finished/stopped, GPU is already free
        try:
            sreq = ApiGetKernelSessionStatusRequest()
            sreq.user_name = target_owner
            sreq.kernel_slug = target_slug
            sres = kaggle.kernels.kernels_api_client.get_kernel_session_status(sreq)
            st = str(sres.status).replace('KernelWorkerStatus.', '').lower()
            if st and st not in ('running', 'queued', 'starting', 'preparing', 'none', 'unknown'):
                print("ALREADY_STOPPED:" + st)
                sys.exit(0)
        except Exception:
            pass

        req = ApiDeleteKernelRequest()
        req.user_name = target_owner
        req.kernel_slug = target_slug
        try:
            kaggle.kernels.kernels_api_client.delete_kernel(req)
        except Exception as del_err:
            err_str = str(del_err)
            # If already deleted or not found, it is already stopped
            if '404' in err_str or 'not found' in err_str.lower():
                print("DELETED_SUCCESS")
                sys.exit(0)
            if '403' in err_str or 'forbidden' in err_str.lower():
                print(
                    f"ERROR:Kaggle từ chối quyền dừng/xóa kernel (403 Forbidden) với API Token (KGAT_). "
                    f"Vui lòng vào trực tiếp https://www.kaggle.com/code/{target_owner}/{target_slug} để bấm Cancel Run (hoặc dùng Legacy API Key).",
                    file=sys.stderr,
                )
                sys.exit(1)
            raise del_err
        print("DELETED_SUCCESS")
        sys.exit(0)
except Exception as e:
    print("ERROR:" + str(e), file=sys.stderr)
    sys.exit(1)
"#;
        cmd.args(["-c", py_script, &kernel, &known_username]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

        let out = cmd
            .output()
            .map_err(|e| format!("Failed to execute stop kernel command: {}", e))?;

        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);

        if stdout.contains("DELETED_SUCCESS") || out.status.success() {
            Ok(true)
        } else {
            Err(format!("Lỗi khi dừng kernel: {}", stderr.trim()))
        }
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}
