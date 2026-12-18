# Settings, Themes & Updates

Click the gear icon in the top-right title bar to configure appearance themes, in-game keybinds, global hotkeys, local web control, online incremental updates, and diagnostic privacy options.

## Appearance & 8 Accent Palettes

![Appearance settings: languages, themes, and 8 built-in accent colors](../../images/settings-appearance-en.png)

- **Language**: Choose `System`, `简体中文`, `繁體中文`, `English`, `日本語`, `한국어`, or `Tiếng Việt`. Both Simplified Chinese and English cover the full desktop interface, system tray menu, Fishing Report, and all three planning workbenches (note that in-game OCR templates still target the Simplified Chinese game client). Vietnamese is community-maintained: it covers the core interface, tasks and options, and official handbook names, and falls back to English for anything not yet translated.
- **Theme**: Switch between `System`, `Light`, and `Dark` modes (also accessible via the sun/moon button in the top-right bar). Rarity tags, Fishing Report calendar heatmaps, workbench chips, and active button foregrounds automatically adapt contrast to the active theme.
- **Accent Color**: Pick from **8 built-in accent presets**:
  - `Quece Sky` (default)
  - `Petit Planet`
  - `Lemi Starlight`
  - `Blossom Rose`
  - `Mailbox Coral`
  - `Wisteria Violet`
  - `Starry Indigo`
  - `Berry Crimson`
- **Custom Accents & Background**: Define custom hex palettes under **Custom Accents**, or set a custom **Background Image** with adjustable **Background Opacity**.

## Keep on Top & Pinned Opacity

Click the pin button on the right side of the status bar to keep the whole MaaPetit window on top while you play, place crops or flowers, or check a guide and friendship levels without alt-tabbing. The popover exposes three options:

- **Always on top**: pins the main window above everything else. This works with **windowed** and **borderless fullscreen** game modes.
- **Click through while pinned** (on by default): while pinned the window ignores all mouse clicks, so they land on the game underneath — placing crops or flowers and tapping friendship prompts are never blocked. The toggle only applies while pinned and **is remembered** across restarts.
- **Opacity** (40%–100%): applies only while pinned. Enabling click-through automatically brings translucency along — **80%** if you never moved the slider, otherwise the value you last set.

To interact with the window itself while click-through is on, **hold `Alt`** to temporarily restore interaction (drag it, adjust opacity, unpin); click-through resumes as soon as you release the key.

> [!IMPORTANT]
> **The pin and opacity are never saved — only the click-through toggle is remembered.** Pin and translucency are transient display state: restarting the client always returns to an unpinned, fully opaque window, so you never come back to a pinned or half-transparent window you don't remember setting.
>
> **Exclusive fullscreen cannot be covered.** In that mode the game owns the display output directly and no regular topmost window can appear above it — a Windows limitation. Switch the game to **Windowed** or **Borderless Fullscreen** for the pinned window to float on top.
>
> While pinned, the client excludes its own window from screen capture and recording (`WDA_EXCLUDEFROMCAPTURE`) so it cannot pollute recognition frames when it overlaps the game; this is reverted when you unpin. As a result, screenshots or recordings of the MaaPetit window appear blank while pinned — that is expected.
>
> **Click-through and pinned opacity are Windows-only.** Other platforms offer just **Always on top**; those two options are not shown in the popover.

## Game Keybinds & Global Hotkeys

If you changed any default controls inside *Petit Planet*, keep them synced under **Settings -> Task Settings -> Game Keybinds & Dialogue Assist**:

| Option | Supported Values | Default |
| --- | --- | --- |
| **Auto-Dialogue Advance Key** (`GameKey_Skip`) | `F (Recommended)`, `Space`, `Left Mouse Button` | `F` |
| **Phone Key** (`GameKey_Phone`) | `ESC (Recommended)`, `TAB`, `P`, `F1` | `ESC` |
| **Map Key** (`GameKey_Map`) | `M`, `TAB`, `G` | `M` |
| **Backpack Key** (`GameKey_Backpack`) | `E (Recommended)`, `B`, `I`, `TAB` | `E` |
| **Interact Key** (`GameKey_Interact`) | `F`, `E` | `F` |

### Using hotkeys while playing

In the desktop client, turn on **Settings → Hotkeys → Global hotkeys**. This setting is off by default, so keyboard shortcuts normally work only when MaaPetit has focus. When enabled, keep MaaPetit running and use the shortcuts while the game has focus, on a second monitor, or with MaaPetit minimized to the tray.

| Default key | Action | When to use it |
| --- | --- | --- |
| `F9` | Toggle Resident Assist | Select at least one feature in Resident Assist first. Holding and releasing the key toggles it only once. |
| `F10` | Start the current task queue | Enable at least one runnable task first. |
| `F11` | Stop tasks | Use while a task is running. |

Click a key field and press a new key or combination such as `Ctrl+F10`. Use a different shortcut for each action and avoid `F5` and `F12`. On Windows, enabling global hotkeys also lets you assign the middle mouse button or either side button.

**If a key does not respond**, check **Settings → Hotkeys** for a conflict. Choose another combination, or close the app using that key (including other copies of MaaPetit in the tray) and turn global hotkeys off and back on. Other registered shortcuts keep working. If the system delivers the key to MaaPetit, you can still use the affected keyboard shortcut with the client in focus.

If the log shows that MaaPetit detected the start or stop hotkey, check the following entries for the game connection and task status. On Linux with Wayland, global shortcuts may be unreliable. Use the client buttons or tray menu instead.

## General & Local Web Server (`12701`)

- **Startup & Tray** (`Settings -> General`): Configure **Minimize to tray on close**, **Launch at startup**, **Auto-execute on startup** (with optional **Also auto-execute on manual launch**), **Show Option Preview**, **Confirm delete actions**, **Clear Log Panel on Launch**, **HDR Capture Compatibility (Windows)** (see [Connection, Display & HDR](connection.md)), and **Reset Window Layout**.
- **Single instance per folder**: For the same system account, only one MaaPetit instance runs for a given app data directory at a time (on Windows and Linux this defaults to the install folder, so separate install folders still run independently; on macOS installs share `~/Library/Application Support/MXU` per account). If you double-click the app or shortcut while the window is minimized to the tray, MaaPetit restores and focuses the existing window instead of starting a second process that would duplicate WebView2 processes and shared log files.
- **Release game window when idle** (`Settings -> General`, Windows only, on by default): While connected, MaaPetit keeps capturing the game window, which lowers the frame rate on screens that show the mouse cursor, such as the tool wheel or planet building. With this on, MaaPetit disconnects when tasks finish (the run log and task results are kept), reconnects when a task starts, and no longer connects at startup. Resident Assist is not affected. Turn it off to restore the previous behavior: connect at startup and stay connected.
- **Web Server** (`Settings -> Web Server`): MaaPetit embeds a local HTTP and WebSocket server that is **disabled by default**. Enable it manually in Settings when needed; once enabled, it listens on port **`12701`** by default (stepping up to `12702+` if `12701` is busy) and binds to `127.0.0.1`. Turning on **Allow LAN Access** binds `0.0.0.0` (restart required) so you can view live logs, inspect fishing statistics, and start or stop tasks from a phone or another browser on your local network.

  - Click **Pair new device** in **Settings → Web Server** to open the pairing dialog, where you can copy the one-time pairing code or `#pair=` pairing link to confirm directly in a browser (do not share the link). When LAN access is active on a selected LAN address, you can also expand an offline QR code inside the dialog and scan it with your phone camera or default browser to confirm pairing (do not screenshot or share the QR code; closing the dialog only clears it from screen). LAN access uses unencrypted HTTP. After upgrading, enable it again and confirm the warning.
  - On desktop, use the active port shown in **Current Access Address**. Server, port, and LAN access changes take effect after a restart. When several addresses are available, MaaPetit favors Ethernet and Wi-Fi. If your phone cannot connect, select the adapter on the same network as your phone. This choice affects **Copy**, **Open**, and the address used in the pairing dialog for QR codes and pairing links. The server keeps listening on the same interfaces.

| Wi-Fi recommended | Ethernet selected manually |
| --- | --- |
| ![Address list in light mode](../../images/web-server-light.png) | ![Selected Ethernet address in dark mode](../../images/web-server-dark.png) |

> [!CAUTION]
> Pair only devices you trust as local operators. They can view screenshots and logs, change settings and run tasks with the permissions of the MaaPetit process, including administrator privileges when elevated. Keep the pairing code and terminal output private. Do not expose the port to the public internet.

## Headless service

Run `./maapetitd.exe` on Windows or `./maapetitd.sh` on Linux from the full package in the game session. Keep the desktop session active. A fresh directory supports first-time setup in a browser. Only one host can own a data directory. Pair with the desktop server directly, or exit the desktop client before starting the daemon on that directory.

Open `http://127.0.0.1:12701/` and enter the single-use code printed in the terminal or generated in desktop Web Server settings. Terminal codes rotate on use or after ten minutes. Device grants in `config/web-devices.json` survive restarts. The browser cookie lasts one year and renews on use. Pair again after clearing cookies, changing hostnames or switching browsers. Unpairing immediately closes the connection and revokes access across restarts. Closing the browser leaves jobs running. Pair only trusted devices. They can control the game, revoke sessions, edit instances, reorder tasks, select controllers and resources, and configure schedules, startup targets and notifications. Proxy and credential replacements never reveal the previous secret. Theme, layout and active tab are client preferences.

Use `--port` to select an exact port, `--base-dir` to locate interface.json, `--data-dir` to isolate data and `--no-web` to run only the scheduler. Stop with Ctrl+C. Enable LAN access only on a trusted network. Confirm the warning in desktop settings and restart, or explicitly pass `--allow-lan` to the daemon. Both listen on all IPv4 interfaces. Open `http://<LAN-IP>:12701/` using the actual port. HTTP exposes pairing codes, long-lived credentials and screenshots to interception. Unpair any device whose credentials may have leaked. Avoid public networks and never forward this port to the internet.

Use a LAN IP or `.local` hostname and the listening port. The browser uses the page origin, and the host still checks the hostname, port and origin. Arbitrary proxy domains and different external ports are unsupported.

The scheduler records the first matching policy per instance and local minute before submission. It skips missed minutes and does not retry in the same minute after failure or restart. Automatic launch uses the saved startup instance and manual-launch preference. Unattended discovery supports one matching Win32 window or one Gamescope instance. The browser can select a registered pre-action or the project launcher. Register new programs, arguments and paths on the host. Complete Portal authorization in the game session. Check `debug/maapetitd.log` for errors. The log panel shows the latest 200 runs. Result delivery supports custom and legacy webhooks and QQ bots.

In General settings, back up and restore shared settings or transfer JSON between hosts. Transfers exclude executable registrations, credentials, notification channels, proxies and background files. Browser log downloads contain client-visible logs. Export the full diagnostic archive locally.

The browser can check official releases. Installation requires a matching Windows x64 portable package with a digest and both host executables in the project directory. Updates retain pairings when the host uses the same data directory.

| Pair with the host using a one-time code | Choose starter instances on first use |
| --- | --- |
| ![Pair with the host using a one-time code](../../images/web-pairing.png) | ![Choose starter instances on first use](../../images/web-setup.png) |

## Online Incremental Updates & Proxy

MaaPetit keeps automatic updates always enabled: new releases are checked and downloaded automatically, then installed and restarted once no task or resident assist is running. Open **Settings -> Update** and switch between the **Stable** and **Beta** channels to control update frequency and stability:

- **MirrorChyan CDN**: Enter an optional **MirrorChyan CDK** to download small incremental `.patch.zip` updates over MirrorChyan's accelerated CDN.
- **GitHub & Custom Mirrors**: Without a CDK, free updates automatically race built-in mirror routes against direct GitHub downloads and pick the fastest link. You can also list your own prefixes under **Custom GitHub Mirrors (Optional)** (and optionally enable **Skip speed test and use custom mirrors only**). Official SHA-256 hash verification applies to every download regardless of route.
- **Network Proxy**: Supports HTTP and SOCKS5 proxies (for example `http://127.0.0.1:7890`) for GitHub update checks when no MirrorChyan CDK is configured.
- **GitHub Token & Built-in Guide**: Unauthenticated requests to the GitHub API are rate-limited per egress IP (`60` per hour), so shared networks often hit "The GitHub route is rate-limited" while checking for updates. Enter a personal access token under **Settings -> Update -> GitHub Token (Optional)** to raise the limit to `5,000` per hour per account. If you are unsure how to create one, click **"How to get a token?"** next to the field to open the built-in guide, which walks through a fine-grained token (recommended) or a classic token in your interface language and links straight to the GitHub creation page with the name pre-filled.
  - The guide also warns that a classic token should have **no scopes selected**. Checking `repo` would grant read and write access to all your private repositories, while this client only reads public release metadata, so a token without scopes is sufficient.
  - The token is transmitted only once when you save it and is then held by your OS credential store. If you suspect a leak, deleting it in Settings is not enough — also revoke it on the GitHub token list page.

## Logs, Privacy & Optional Diagnostics

- **Report this failure**: Open a failure from task details or a log entry. The report marks the failure with `>>>` and includes messages from nested tasks in the same run. When available, the form fills in the failed node and stage (Action or Recognition) and the captured frame size at the start of the flow. The capture may be scaled. You can edit both fields. Text and image reports include up to 10 entries on each side. The ZIP includes up to 25 on each side in `logs.txt`, including ordinary progress messages. The report keeps existing messages from this tab and fills any remaining space before the failure with matching framework events. If the logs are unavailable or the task cannot be identified, the report keeps the original messages. Collection stops at other task events. If no matching start and failure can be verified, only the confirmed failure entry is kept when available. Links are cleared on restart.
- **Report a bug**: Open **Settings → Report a bug** to see failed or running tasks in the current tab, its 21 most recent errors or warnings, and available version and system information. **Refresh diagnostics** keeps your edits. Leaving the page clears the draft.
- **Export report ZIP**: The ZIP includes `report.txt`, selected logs and any screenshots you add. Screenshots are optional. Expand the log list to check any entries beyond the preview. On desktop, **Include full diagnostics** is off by default. Select it only when requested by a developer. It runs **Export Logs** locally and attaches the result as `diagnostics.zip`, which may include logs and selected settings from other tasks. It excludes screenshots. A successful export or disabling logs clears the selection. Disabling logs also removes them from the report and ZIP.
- **Add screenshots**: Select, drop or paste up to three PNG, JPEG or WebP images, each up to 10 MB and 32 megapixels. Images stay on your device and are resized to at most 1920 pixels on the longer side. The client hides the usual UID area at the bottom right. Open each thumbnail and drag to cover other private details, especially on cropped screenshots. You can undo manual marks or remove the image. Leaving the page clears all screenshots.
- **Export, Storage & Cache Cleanup** (`Settings -> Debug`): Click **Export Logs** to pack recent runtime logs and redacted diagnostics into a single `.zip` archive (capped at `24.5 MB`) without screenshots. Review the archive before sharing. To include images, add and redact them on the feedback page. MaaPetit enables 7-day log retention, per-directory storage caps, and automatic startup cleanup of rebuildable WebView cache and orphaned update packages by default; you can inspect per-directory disk usage, adjust retention days, or clear logs and local caches with one click.
- **Telemetry & Privacy Boundaries** (`Settings -> General -> Help Improve the Software`):
  - Telemetry is automatically blocked in debug and development builds, configures Sentry with `send_default_pii(false)` and an anonymous hashed machine ID, and summarizes free-text inputs (such as launcher paths or webhook URLs) strictly as `'filled'` or `'empty'`.
  - When **Error & Runtime Diagnostics** or **Coastal & Weather Visual Sampling** (capped at 5 coastal frames per device per day) uploads a diagnostic frame, MaaPetit masks the bottom-right in-game UID block black before encoding the JPEG.
  - All four switches (**Error & Runtime Diagnostics**, **Route & Coordinate Tuning**, **Coastal & Weather Visual Sampling**, and **Eureka Statistics**) can be toggled off independently at any time.
