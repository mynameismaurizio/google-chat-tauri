#!/bin/sh
# Debian post-removal script.
#
# Only acts on `purge`, never plain `remove`: removing a package should not
# throw away the user's session and settings, but purging is an explicit request
# to leave nothing behind.
#
# The files live in the *user's* home, not root's, so resolve the person who
# invoked the removal rather than trusting $HOME.
set -e

case "$1" in
  purge) ;;
  *) exit 0 ;;
esac

APP_ID="io.github.mynameismaurizio.swag-gchat-client"

CURRENT_USER=$(id -un)
TARGET_USER=${SUDO_USER:-$CURRENT_USER}
USER_HOME=$(getent -- passwd "$TARGET_USER" | cut -d: -f6)
case "$USER_HOME" in
  /) exit 0 ;;
  /*) [ -d "$USER_HOME" ] || exit 0 ;;
  *) exit 0 ;;
esac

# A user's config or data directories can contain symlinks. Use that user's
# privileges for cleanup even when dpkg invoked this script as root.
remove() {
    if [ "$TARGET_USER" = "$CURRENT_USER" ]; then
        /bin/rm "$@"
    else
        /usr/sbin/runuser -u "$TARGET_USER" -- /bin/rm "$@"
    fi
}

# Session (cookies, local storage) and the logs
remove -rf -- "$USER_HOME/.local/share/$APP_ID"
# Preferences and window geometry
remove -rf -- "$USER_HOME/.config/$APP_ID"
# The webview's cache. Kept in step with `data_dirs` in features/reset.rs,
# which wipes these same three -- a purge that left one behind would be a
# weaker reset than the in-app one.
remove -rf -- "$USER_HOME/.cache/$APP_ID"
# Launch-at-login entry, if the user enabled it
remove -f -- "$USER_HOME/.config/autostart/Swag GChat Client.desktop"
remove -f -- "$USER_HOME/.config/autostart/google-chat-tauri.desktop"

exit 0
