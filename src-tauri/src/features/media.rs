//! The camera and mic.
//!
//! Each webview asks the host before a page gets a camera or mic, and each
//! falls back to something different when the host has no answer: WebKitGTK
//! refuses, WKWebView grants every page, WebView2 shows a prompt of its own.
//! Measured on Mint 22.3 / WebKitGTK 2.52.6 in the signed-in app, before any
//! handler existed: `enumerateDevices` listed `audioinput,videoinput`, and
//! `getUserMedia({audio, video})` came back `NotAllowedError` at once, with no
//! prompt. With the request allowed, both tracks open.
//!
//! Refuse camera and mic requests while the window is outside Chat. On
//! macOS and Windows, Chat gets the web engine's own permission prompt.
//! On Linux the web engine denies by default, so Chat still needs an
//! explicit grant. The permission callback does not include the requesting
//! frame's origin, so the app also checks the visible page.
//!
//! A call needs WebRTC as well, and on Linux that is out of reach:
//! `RTCPeerConnection` is undefined in the app, and stays undefined with
//! WebKit's `enable-webrtc` setting switched on -- measured in the app and in a
//! bare WebKitGTK view. Ubuntu's 2.52.6 build (Mint uses it too) carries no
//! GStreamer WebRTC at all, so there is nothing for the setting to enable.

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Runtime, Webview};

/// Restrict camera and mic requests to Chat. Other permissions keep their
/// webview defaults.
///
/// Screen capture comes as its own kind and is left alone. Tauri on Linux
/// sends a combined camera-and-mic request here twice, once for each.
pub fn answer<R: Runtime>(webview: Webview<R>, kind: PermissionKind) -> PermissionResponse {
    if !matches!(kind, PermissionKind::Camera | PermissionKind::Microphone) {
        return PermissionResponse::Default;
    }

    let page = webview.url().ok();
    let allow = should_allow(page.as_ref());
    let on = page
        .as_ref()
        .map(crate::redact::foreign_url)
        .unwrap_or_else(|| "<no url>".into());
    if !allow {
        log::info!("media: refused {kind:?} on {on}");
        return PermissionResponse::Deny;
    }

    if cfg!(target_os = "linux") {
        log::info!("media: allowed {kind:?} on {on}");
        PermissionResponse::Allow
    } else {
        log::info!("media: deferring {kind:?} on {on} to the webview");
        PermissionResponse::Default
    }
}

fn should_allow(page: Option<&url::Url>) -> bool {
    page.is_some_and(crate::urls::is_chat_page)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(u: &str) -> Option<url::Url> {
        Some(url::Url::parse(u).unwrap())
    }

    #[test]
    fn chat_gets_the_camera_and_mic() {
        assert!(should_allow(
            page("https://mail.google.com/chat/u/0/#chat/home").as_ref()
        ));
        assert!(should_allow(page("https://chat.google.com/").as_ref()));
    }

    #[test]
    fn nothing_else_does() {
        for u in [
            "https://accounts.google.com/ServiceLogin",
            "https://mail.google.com/mail/u/0/",
        ] {
            assert!(!should_allow(page(u).as_ref()), "{u}");
        }
        assert!(!should_allow(None));
    }
}
