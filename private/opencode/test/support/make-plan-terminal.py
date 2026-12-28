"""Run an Apana command through the real OpenCode terminal against the private runtime test server.

By default it runs Make plan from the palette. A slash command in the request position is typed directly.
Extra arguments: the palette title, the toast that follows the last dialog, then the dialog titles."""
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "skills" / "install-opencode-auto" / "scripts"))
from live_check import Terminal, until  # noqa: E402


MAKE_PLAN = (
    "Make plan", "Planning", "Plan writer model", "Plan writer effort", "Plan reviewer model", "Plan reviewer effort",
    "Plan helpers model", "Plan helpers effort", "Review rounds",
)


def main():
    binary, url, directory, session, title, request, *custom = sys.argv[1:]
    command, started, *dialogs = custom or MAKE_PLAN
    terminal = Terminal([binary, "--server", url, "--session", session, directory], os.environ, directory)
    offset = 0

    def expect(text):
        screen = until(lambda: terminal.text()[offset:], lambda value: text in value, 20, step=0.1)
        assert text in screen, f"Missing {text!r}: {' '.join(screen[-1400:].split())}"
        return screen

    def send(key):
        nonlocal offset
        offset = len(terminal.text())
        os.write(terminal.fd, key)

    try:
        expect(title)
        expect("ctrl+p")
        if request.startswith("/"):
            send(request.encode())
            time.sleep(0.5)
        else:
            send(b"\x10")
            time.sleep(0.5)
            send(command.encode())
            palette = expect("Apana")
            if command == "Make plan":
                palette = palette.replace("Make plan 2", "")
            assert palette.count(command) == 2, f"Expected one query and one {command} command in the filtered palette"
        send(b"\r")
        for dialog in dialogs:
            expect(dialog)
            if dialog.endswith("model"):
                expect("stub/m")
                send(b"stub/m")
                time.sleep(0.25)
            if dialog == "Review rounds":
                expect("Recommended")
            time.sleep(0.25)
            send(b"\r")
        expect(started)
    finally:
        terminal.kill()
        os.close(terminal.fd)


if __name__ == "__main__":
    main()
