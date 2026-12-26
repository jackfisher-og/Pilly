#!/usr/bin/env python3
"""Developer helper for testing and managing the Pilly GNOME Shell extension.

Run `./dev.py` (or `python3 dev.py nested`) to launch a nested GNOME Shell window
so you can test changes without reloading or logging out of your main session.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_DIR = Path(__file__).resolve().parent
METADATA_PATH = REPO_DIR / "metadata.json"
EXTENSIONS_DIR = Path.home() / ".local" / "share" / "gnome-shell" / "extensions"

NESTED_RUNNER_SH = r"""
set -eu
UUID="$1"
AUTO_ENABLE="$2"
shift 2

"$@" &
SHELL_PID=$!
WATCHER_PID=""

cleanup() {
    if [ -n "$WATCHER_PID" ]; then
        kill "$WATCHER_PID" 2>/dev/null || true
    fi
    kill "$SHELL_PID" 2>/dev/null || true
}
trap cleanup INT TERM

if [ "$AUTO_ENABLE" = "1" ] && command -v gnome-extensions >/dev/null 2>&1; then
    (
        for _ in $(seq 1 40); do
            if ! kill -0 "$SHELL_PID" 2>/dev/null; then
                exit 0
            fi
            if gnome-extensions info "$UUID" >/dev/null 2>&1; then
                gnome-extensions enable "$UUID" || true
                exit 0
            fi
            sleep 0.25
        done
    ) &
    WATCHER_PID=$!
fi

STATUS=0
wait "$SHELL_PID" || STATUS=$?
if [ -n "$WATCHER_PID" ]; then
    kill "$WATCHER_PID" 2>/dev/null || true
fi
exit "$STATUS"
"""


def load_uuid() -> str:
    data = json.loads(METADATA_PATH.read_text(encoding="utf-8"))
    return data["uuid"]


def compile_schemas() -> None:
    schemas_dir = REPO_DIR / "schemas"
    if not schemas_dir.is_dir():
        return
    compiler = shutil.which("glib-compile-schemas")
    if compiler:
        subprocess.run([compiler, str(schemas_dir)], check=True)


def install_link(uuid: str) -> Path:
    compile_schemas()
    EXTENSIONS_DIR.mkdir(parents=True, exist_ok=True)
    target = EXTENSIONS_DIR / uuid

    if target.is_symlink():
        if target.resolve() == REPO_DIR:
            print(f"Already linked: {target} -> {REPO_DIR}")
            return target
        target.unlink()
    elif target.exists():
        sys.exit(
            f"Error: {target} already exists and is not a symlink.\n"
            f"Remove or move it manually before installing the dev symlink."
        )

    target.symlink_to(REPO_DIR)
    print(f"Linked: {target} -> {REPO_DIR}")
    return target


def uninstall_link(uuid: str, force: bool = False) -> None:
    target = EXTENSIONS_DIR / uuid

    if shutil.which("gnome-extensions"):
        subprocess.run(
            ["gnome-extensions", "disable", uuid],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    if target.is_symlink():
        if target.resolve() != REPO_DIR and not force:
            sys.exit(
                f"Error: {target} points to {target.resolve()}, not {REPO_DIR}.\n"
                f"Re-run with --force to remove it anyway."
            )
        target.unlink()
        print(f"Removed symlink: {target}")
    elif target.exists():
        sys.exit(
            f"Error: {target} is not a symlink. Remove it manually if intended."
        )
    else:
        print(f"Nothing to remove: {target} does not exist.")


def require_host_tool(name: str) -> str:
    path = shutil.which(name)
    if path:
        return path

    in_flatpak = Path("/.flatpak-info").exists()
    hint = (
        "\nIt looks like you're inside a Flatpak sandbox (e.g. VS Code Flatpak). "
        "Run this script from your host terminal instead."
        if in_flatpak
        else ""
    )
    sys.exit(f"Error: required command '{name}' not found in PATH.{hint}")


def detect_nested_mode(gnome_shell_bin: str, requested: str) -> str:
    if requested in ("nested", "devkit"):
        return requested

    res = subprocess.run(
        [gnome_shell_bin, "--help"],
        capture_output=True,
        text=True,
        check=False,
    )
    help_text = (res.stdout or "") + (res.stderr or "")

    has_devkit = "--devkit" in help_text
    has_nested = "--nested" in help_text

    if has_devkit and not has_nested:
        return "devkit"
    if has_nested:
        return "nested"
    if has_devkit:
        return "devkit"

    sys.exit(
        "Error: could not detect --nested or --devkit support in `gnome-shell --help`."
    )


def warn_if_user_extensions_disabled() -> None:
    if not shutil.which("gsettings"):
        return
    res = subprocess.run(
        ["gsettings", "get", "org.gnome.shell", "disable-user-extensions"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode == 0 and res.stdout.strip() == "true":
        print(
            "Warning: org.gnome.shell disable-user-extensions is true.\n"
            "Enable user extensions with:\n"
            "  gsettings set org.gnome.shell disable-user-extensions false\n",
            file=sys.stderr,
        )


def cmd_nested(args: argparse.Namespace) -> int:
    uuid = load_uuid()
    install_link(uuid)

    gnome_shell = require_host_tool("gnome-shell")
    dbus_run_session = require_host_tool("dbus-run-session")
    mode = detect_nested_mode(gnome_shell, args.mode)

    if not args.no_enable:
        warn_if_user_extensions_disabled()

    env = os.environ.copy()
    if mode == "devkit":
        shell_cmd = [gnome_shell, "--devkit"]
    else:
        env["MUTTER_DEBUG_DUMMY_MODE_SPECS"] = args.size
        shell_cmd = [gnome_shell, "--nested", "--wayland"]

    cmd = [
        dbus_run_session,
        "--",
        "sh",
        "-c",
        NESTED_RUNNER_SH,
        "pilly-nested",
        uuid,
        "0" if args.no_enable else "1",
        *shell_cmd,
    ]

    print(f"Starting nested GNOME Shell ({mode}) for {uuid}...")
    print("Close the nested window or press Ctrl+C to stop.")
    try:
        return subprocess.run(cmd, env=env, check=False).returncode
    except KeyboardInterrupt:
        return 0


def cmd_install(_args: argparse.Namespace) -> int:
    install_link(load_uuid())
    return 0


def cmd_uninstall(args: argparse.Namespace) -> int:
    uninstall_link(load_uuid(), force=args.force)
    return 0


def cmd_toggle(enable: bool) -> int:
    uuid = load_uuid()
    gnome_extensions = require_host_tool("gnome-extensions")
    if enable:
        install_link(uuid)
    action = "enable" if enable else "disable"
    return subprocess.run([gnome_extensions, action, uuid], check=False).returncode


def cmd_logs(_args: argparse.Namespace) -> int:
    journalctl = require_host_tool("journalctl")
    try:
        return subprocess.run(
            [journalctl, "-f", "-o", "cat", "/usr/bin/gnome-shell"],
            check=False,
        ).returncode
    except KeyboardInterrupt:
        return 0


def cmd_pack(_args: argparse.Namespace) -> int:
    compile_schemas()
    gnome_extensions = require_host_tool("gnome-extensions")
    return subprocess.run(
        [
            gnome_extensions,
            "pack",
            "--force",
            "--extra-source=monitors.js",
            "--extra-source=media.js",
            "--extra-source=waveform.js",
            "--extra-source=hub.js",
            "--extra-source=icons",
            str(REPO_DIR),
        ],
        check=False,
    ).returncode


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Develop and test the Pilly GNOME Shell extension without reloading your session."
    )
    sub = parser.add_subparsers(dest="command")

    p_nested = sub.add_parser(
        "nested",
        help="Launch a nested GNOME Shell window with Pilly linked (default command).",
    )
    p_nested.add_argument(
        "--mode",
        choices=("auto", "nested", "devkit"),
        default="auto",
        help="Nested shell mode: auto-detect (default), --nested --wayland (GNOME 45-48), or --devkit (GNOME 49+).",
    )
    p_nested.add_argument(
        "--size",
        default="1280x800",
        help="Window resolution for --nested mode (default: 1280x800).",
    )
    p_nested.add_argument(
        "--no-enable",
        action="store_true",
        help="Do not automatically enable the extension inside the nested session.",
    )
    p_nested.set_defaults(func=cmd_nested)

    p_install = sub.add_parser(
        "install",
        help="Symlink this repo into ~/.local/share/gnome-shell/extensions/.",
    )
    p_install.set_defaults(func=cmd_install)

    p_uninstall = sub.add_parser(
        "uninstall",
        help="Disable and remove the dev symlink from ~/.local/share/gnome-shell/extensions/.",
    )
    p_uninstall.add_argument(
        "--force",
        action="store_true",
        help="Remove symlink even if it points elsewhere.",
    )
    p_uninstall.set_defaults(func=cmd_uninstall)

    p_enable = sub.add_parser("enable", help="Enable Pilly in the current GNOME session.")
    p_enable.set_defaults(func=lambda _a: cmd_toggle(True))

    p_disable = sub.add_parser("disable", help="Disable Pilly in the current GNOME session.")
    p_disable.set_defaults(func=lambda _a: cmd_toggle(False))

    p_logs = sub.add_parser("logs", help="Follow GNOME Shell logs via journalctl.")
    p_logs.set_defaults(func=cmd_logs)

    p_pack = sub.add_parser("pack", help="Bundle the extension zip via gnome-extensions pack.")
    p_pack.set_defaults(func=cmd_pack)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command is None:
        args = parser.parse_args(["nested"])
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
