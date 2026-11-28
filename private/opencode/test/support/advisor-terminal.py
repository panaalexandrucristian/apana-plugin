"""Exercise Advisor through the real OpenCode palette against the private runtime test server."""
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "skills" / "install-opencode-auto" / "scripts"))
from live_check import Terminal, until  # noqa: E402


def main():
    binary, url, directory, session, title, action, pending = sys.argv[1:]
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
        send(b"\x10")
        time.sleep(0.5)
        send(b"Consult Advisor")
        palette = expect("Apana")
        assert palette.count("Consult Advisor") == 2, "Expected one query and one Advisor command in the filtered palette"
        if action == "palette":
            return
        send(b"\r")
        expect("Advisor model")
        expect("stub/m")
        if action == "move":
            Path(pending).touch()
            expect("The session moved.")
            return
        send(b"stub/m")
        time.sleep(0.25)
        send(b"\r")
        expect("Advisor effort")
        expect("Default")
        send(b"\r")
        expect("Consulting")
        if action == "cancel":
            assert until(Path(pending).is_file, bool, 20, step=0.1), "Advisor did not reach the provider"
            send(b"\x10")
            time.sleep(0.5)
            send(b"Cancel Advisor")
            expect("Apana")
            send(b"\r")
            expect("Advisor cancelled")
        else:
            assert until(Path(pending).is_file, bool, 45, step=0.1), (
                f"Advisor did not deliver: {' '.join(terminal.text()[offset:][-2000:].split())}"
            )
    finally:
        terminal.kill()
        os.close(terminal.fd)


if __name__ == "__main__":
    main()
