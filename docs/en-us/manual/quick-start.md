# Quick Start & Install

Follow these steps to extract the portable package, verify display and permission settings, and run your first task on Windows.

## System Requirements

| Requirement | Details |
| --- | --- |
| **Operating System** | Windows 10 or Windows 11 (64-bit / x64) |
| **System Runtime** | Latest [Microsoft Visual C++ Redistributable (x64, v14)](https://aka.ms/vc14/vc_redist.x64.exe). MaaPetit detects missing or outdated runtimes on launch and offers a one-click official installer prompt |
| **Game Client** | *Petit Planet* PC client. Both `星布谷地` (CN) and `Petit Planet` (global) window titles are detected automatically, though built-in OCR and UI templates currently target the **Simplified Chinese** in-game text |
| **Display & HDR** | **16:9 Windowed** (default; `1920x1080` or `1280x720` recommended), **16:10 Fullscreen** (such as `2560x1600`), or **21:9 Ultrawide** (such as `3440x1440` or `2560x1080`). Windows HDR displays are supported out of the box via built-in WGC FP16 tone mapping. Turn off third-party GPU filters (NVIDIA Game Filter, ReShade) and screen overlays |
| **Permissions** | If *Petit Planet* runs as Administrator, start `MaaPetit.exe` as Administrator so Windows allows simulated mouse and keyboard input |

## Download & Extraction

1. Open [GitHub Releases](https://github.com/architect9331/MaaPetit/releases) (or [MirrorChyan](https://mirrorchyan.com/zh/projects?rid=MaaPetit&source=maapetit_readme) if you use a MirrorChyan CDK) and download the **Windows x64 full package**: `MaaPetit-v*-win-x86_64.zip`.
2. Extract the entire archive into a dedicated folder with normal user write permissions, such as `D:\Apps\MaaPetit\`.

> [!WARNING]
> Do **not** download `*-from-v*.patch.zip` for a fresh installation. `.patch.zip` archives contain only changed files for the built-in updater and lack the native framework and bundled Python runtime. Also avoid running `MaaPetit.exe` directly inside a zip previewer, from a bare drive root (`C:\` or `D:\`), or under `C:\Program Files\`.

## First-Launch Checklist

1. Launch `MaaPetit.exe`. If Windows prompts that the Visual C++ runtime is missing or outdated, finish the guided installation and restart if asked.
2. Read the **Free & Open-Source Statement** and usage notice on the first-run wizard, then click through to open the main window.
3. To switch the client interface to English, open **Settings** (top-right gear icon) -> **Appearance** -> **Language** -> **English**.
4. Open **Settings -> Task Settings -> Runtime Behavior** and verify **Game Display Profile** matches your game (`16:9 Windowed (default)`, `16:10 Fullscreen`, or `21:9 Ultrawide`). The option is also detected and synced when you connect the game window and at each automated flow start.
5. If you changed any in-game shortcuts, sync them under **Settings -> Task Settings -> Game Keybinds & Dialogue Assist** (`Phone Key`, `Map Key`, `Backpack Key`, `Interact Key`, and `Auto-Dialogue Advance Key`).
6. Enter an interactive screen inside *Petit Planet* (not minimized to the taskbar), pick a preset tab such as **Daily Claims**, check the tasks you want, and click **Start Tasks** (or press `F10`).

![First-run notice dialog](../../images/first-run-notice-en.png)

> [!NOTE]
> MaaPetit is an unofficial open-source project unaffiliated with the game developer. It operates strictly via window screenshots and simulated keyboard/mouse input without modifying game files or reading/writing process memory. Third-party automation may still conflict with game terms of service; please evaluate the risk before use.
