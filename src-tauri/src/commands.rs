//! Every command reachable from the embedded Google Chat page.
//!
//! This is attack surface: the page is remote and we do not control it. Keep
//! the list small, validate inputs here, and never expose anything that
//! navigates, quits, reads files or touches preferences. Menu-driven actions
//! stay entirely in Rust.
//!
//! Each command must also be listed in `permissions/chat-ipc.toml`, or the ACL
//! rejects it when it arrives from a remote origin.

use tauri::{AppHandle, Manager};

use crate::features::window::MAIN;
use crate::state::AppState;

/// The custom-protocol IPC supplies only the caller's origin to the ACL.
/// Check the visible page here before dispatching any app command, since
/// Gmail and Chat-in-Gmail share an origin.
pub fn handle(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let webview = invoke.message.webview();
    if !is_chat_caller(webview.label(), webview.url().ok().as_ref()) {
        invoke
            .resolver
            .reject("App commands are only available on Google Chat");
        return true;
    }

    let dispatch: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        page_log,
        set_unread_count,
        set_first_name,
        open_external_url,
        show_notification,
        menu_action,
        daily_cat_photo,
    ];
    dispatch(invoke)
}

/// Supplies only the fixed public photos used by the Home slideshow.
#[tauri::command]
pub async fn daily_cat_photo(index: usize) -> Result<tauri::ipc::Response, &'static str> {
    let bytes =
        tauri::async_runtime::spawn_blocking(move || crate::features::daily_cat::load(index))
            .await
            .map_err(|_| "Photo unavailable")??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn is_chat_caller(label: &str, page: Option<&url::Url>) -> bool {
    label == MAIN && page.is_some_and(crate::urls::is_chat_page)
}

#[tauri::command]
pub fn page_log(event: String) -> Result<(), &'static str> {
    match event.as_str() {
        "chat-ready" => log::info!("page: Chat ready"),
        "unread-counter-unavailable" => log::warn!("page: unread counter unavailable"),
        "clipboard-image-replayed" => log::debug!("page: clipboard image replayed"),
        "clipboard-read-failed" => log::warn!("page: clipboard read failed"),
        "offline-page-shown" => log::warn!("page: offline page shown"),
        _ => return Err("unknown page event"),
    }
    Ok(())
}

fn accepted_first_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(char::is_alphabetic)
        && name.chars().count() <= 32
        && chars.all(|c| {
            matches!(c, '\'' | '’' | '-')
                || (unicode_ident::is_xid_continue(c) && !c.is_numeric() && c != '_')
        })
}

#[tauri::command]
pub fn set_first_name(app: AppHandle, name: Option<String>) {
    let name = name.filter(|name| accepted_first_name(name));
    if app.state::<AppState>().set_first_name(name)
        && let Some(window) = app.get_webview_window(MAIN)
    {
        crate::features::window::refresh_title(&window);
    }
}

#[tauri::command]
pub fn set_unread_count(app: AppHandle, count: i64, has_unread: bool) {
    let count = count.clamp(0, 9999);
    if app.state::<AppState>().set_unread(count, has_unread) {
        crate::features::badge::apply(&app);
    }
}

#[tauri::command]
pub fn open_external_url(
    app: AppHandle,
    url: String,
    prefer_meet_app: Option<bool>,
) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("refusing non-http(s) link".into());
    }

    if crate::features::external_links::is_google_meet(&parsed) {
        crate::features::external_links::open_meet(app, parsed, prefer_meet_app.unwrap_or(false));
        return Ok(());
    }

    let Some(window) = app.get_webview_window(MAIN) else {
        return Err("main window is gone".into());
    };

    // Preferences > Open Every Link in This Window suspends the allow-list for
    // five minutes, so an external identity provider can finish a sign-in here
    // rather than in the system browser.
    let in_window = app.state::<AppState>().links_open_in_app();

    if crate::urls::should_open_externally(&parsed) && !in_window {
        crate::features::external_links::open_in_browser(&app, parsed.as_str());
    } else {
        // Electron's `action: 'allow'` spawned a popup window. A second window
        // is not useful for Chat, so navigate the main webview instead.
        log::debug!(
            "navigating main window{}",
            if in_window { " (grant in force)" } else { "" }
        );
        let _ = window.navigate(parsed);
    }

    Ok(())
}

/// Backs the `window.Notification` shim in `chat.js`; see `features::notifications`.
#[tauri::command]
pub fn show_notification(app: AppHandle, id: u32, title: String, body: Option<String>) {
    // Remote-controlled text: clamp it before handing it to the OS.
    let title: String = title.chars().take(200).collect();
    let body = body.map(|b| b.chars().take(500).collect::<String>());

    log::info!("message notification received");
    crate::features::notifications::show(&app, id, &title, body.as_deref());
}

/// Keyboard shortcuts, forwarded from `chat.js`.
///
/// Not needed on Linux, where GTK delivers the menu accelerator itself and
/// consumes the key before the page sees it -- the earlier claim to the
/// contrary came from measuring a shortcut that was never registered, see the
/// note in `chat.js`. It is what makes the shortcuts work on Windows, where
/// WebView2 holds the key and the menu's accelerator never fires.
///
/// The allow-list matters: this command is callable by a page we do not
/// control. The line it draws is that nothing here is destructive and nothing
/// here takes more than one click to undo -- *not* that the page could do it
/// anyway, which is true of only part of the list. `back`, `forward` and `home`
/// the page can already do to itself. `zoom-*` persists through `config.json`
/// and `close-to-tray` hides the native window; a page can reach neither on its
/// own, and they are here because they are shortcuts the menu fails to deliver
/// -- zoom on Windows, Ctrl+W as cover on macOS. Both are plain to see when
/// they happen and undone from the View menu or the tray.
///
/// `quit`, `sign-out` and `reset-app` stay menu-click-only.
#[tauri::command]
pub fn menu_action(app: AppHandle, action: String) -> Result<(), String> {
    const ALLOWED: [&str; 7] = [
        "zoom-in",
        "zoom-out",
        "zoom-reset",
        "back",
        "forward",
        "home",
        "close-to-tray",
    ];

    if !ALLOWED.contains(&action.as_str()) {
        return Err("action not allowed from the page".into());
    }

    crate::features::app_menu::handle(&app, &action);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_main_chat_page_can_call_native_commands() {
        for (page, allowed) in [
            ("https://chat.google.com/u/0/app/home", true),
            ("https://mail.google.com/chat/u/0/", true),
            ("https://mail.google.com/mail/u/0/", false),
            ("https://mail.google.com/chatty", false),
            ("https://accounts.google.com/", false),
            ("https://chat.google.com.example.org/", false),
            ("http://chat.google.com/", false),
            ("https://chat.google.com:444/", false),
            ("https://user:pass@chat.google.com/", false),
        ] {
            let url = url::Url::parse(page).unwrap();
            assert_eq!(is_chat_caller(MAIN, Some(&url)), allowed);
            assert!(!is_chat_caller("sign-in", Some(&url)));
        }
        assert!(!is_chat_caller(MAIN, None));
    }

    #[test]
    fn first_names_cannot_include_emails_controls_or_arbitrary_titles() {
        for name in ["Alex", "Élodie", "Jose\u{0301}", "O’Neil", "निधि", "小明"] {
            assert!(accepted_first_name(name));
        }
        for name in [
            "",
            "Alex Smith",
            "alex@example.test",
            "Alex2",
            "Alex\n",
            "Alex\u{202e}",
        ] {
            assert!(!accepted_first_name(name));
        }
        assert!(!accepted_first_name(&"a".repeat(33)));
    }

    #[test]
    fn page_diagnostics_accept_event_names_only() {
        assert!(page_log("chat-ready".into()).is_ok());
        assert!(page_log("chat-ready: private.example".into()).is_err());
    }
}
