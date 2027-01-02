#!/usr/bin/env python3
"""Tests for uninstall.py, which also runs by itself at the first terminal start after the plugin update (private/opencode-auto/legacy.mjs).
Every run uses a throw-away HOME holding what the former installer left there.

    python3 -W ignore test_uninstall.py
"""
import os, shutil, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
UNINSTALL = os.path.join(HERE, "uninstall.py")
START, END = "# >>> opencode-auto >>>", "# <<< opencode-auto <<<"
BLOCK = START + '\nexport PATH="$HOME/.config/opencode/opencode-auto:$PATH"\n' + END + "\n"


def tree(root):
    """Every file, link and folder under root, with a link's target: what a run left behind."""
    found = []
    for directory, names, files in os.walk(root):
        for name in names + files:
            path = os.path.join(directory, name)
            found.append((os.path.relpath(path, root), os.readlink(path) if os.path.islink(path) else None))
    return sorted(found)


def files_only(root):
    return [entry for entry in tree(root) if not os.path.isdir(os.path.join(root, entry[0])) or os.path.islink(os.path.join(root, entry[0]))]


class Setup(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "home")
        self.rc = os.path.join(self.home, ".zshrc")
        self.config = os.path.join(self.home, ".config", "opencode")
        self.link = os.path.join(self.config, "plugins", "apana-auto")
        self.launcher_dir = os.path.join(self.config, "opencode-auto")
        self.state = os.path.join(self.home, ".local", "state", "opencode", "apana", "auto")
        self.enabled = os.path.join(self.state, "enabled")
        self.notes = os.path.join(self.home, ".local", "share", "opencode", "apana", "handoffs", "auto")
        self.checkout = os.path.join(self.tmp, "checkout")
        os.makedirs(self.home)
        os.makedirs(self.checkout)
        with open(os.path.join(self.checkout, "server.js"), "w") as f:
            f.write("x")
        self.env = dict(os.environ, HOME=self.home)
        for name in ("ZDOTDIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"):
            self.env.pop(name, None)

    def install(self, config=None, state=None):
        """What the former installer left: the link, the launcher, the enabled file and the PATH block with the rc's backup."""
        config, state = config or self.config, state or self.state
        os.makedirs(os.path.join(config, "plugins"), exist_ok=True)
        os.makedirs(os.path.join(config, "opencode-auto"), exist_ok=True)
        os.makedirs(state, exist_ok=True)
        link = os.path.join(config, "plugins", "apana-auto")
        if not os.path.lexists(link):
            os.symlink(self.checkout, link)
        for path in (os.path.join(config, "opencode-auto", "opencode-auto"), os.path.join(state, "enabled")):
            open(path, "w").close()
        old = self.read_rc() if os.path.exists(self.rc) else b""
        if START.encode() not in old:
            if os.path.exists(self.rc):
                with open(self.rc + ".opencode-auto.bak", "wb") as f:
                    f.write(old)
            gap = b"" if not old else (b"\n" if old.endswith(b"\n") else b"\n\n")
            self.write_rc(old + gap + BLOCK.encode())

    def run_script(self, script, *args, env=None, home=True):
        return subprocess.run([sys.executable, "-I", script] + (["--home", self.home] if home else []) + list(args),
                              env=env or self.env, capture_output=True, text=True, timeout=120)

    def uninstall(self, *args, **kw):
        return self.run_script(UNINSTALL, *args, **kw)

    def write_rc(self, data):
        with open(self.rc, "wb") as f:
            f.write(data)

    def read_rc(self):
        with open(self.rc, "rb") as f:
            return f.read()

    def ok(self, r, code=0):
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return r.stdout


class RoundTrip(Setup):
    def test_the_rc_comes_back(self):
        for original in [b"", b"a\n", b"a", b"a\n\n", b"a\nb\n", b"a\r\nb\r\n", b"\xff\xfe=\n", b"export X=1\n\n\n"]:
            with self.subTest(original=original):
                shutil.rmtree(self.home)
                os.makedirs(self.home)
                self.write_rc(original)
                self.install()
                self.ok(self.uninstall())
                # An rc that did not end in a newline got one with the block, and the uninstall cannot tell it from the user's own.
                expected = original if original == b"" or original.endswith(b"\n") else original + b"\n"
                self.assertEqual(self.read_rc(), expected)
                self.assertEqual(os.path.exists(self.rc + ".opencode-auto.bak"), expected != original)

    def test_nothing_but_the_rc_is_left_behind(self):
        self.install()
        self.ok(self.uninstall())
        self.assertEqual([entry for entry in files_only(self.home) if entry[0] != ".zshrc"], [])

    def test_the_backup_stays_when_the_rc_changed_after_the_install(self):
        self.write_rc(b"a\n")
        self.install()
        self.write_rc(self.read_rc() + b"export LATER=1\n")
        out = self.ok(self.uninstall())
        self.assertIn("kept", out)
        self.assertTrue(os.path.exists(self.rc + ".opencode-auto.bak"))
        self.assertEqual(self.read_rc(), b"a\nexport LATER=1\n")


class Uninstall(Setup):
    def test_second_uninstall_is_a_no_op(self):
        self.install()
        self.ok(self.uninstall())
        out = self.ok(self.uninstall())
        self.assertIn("nothing to remove", out)

    def test_uninstall_with_nothing_installed(self):
        out = self.ok(self.uninstall())
        self.assertIn("nothing to remove", out)
        self.assertEqual(tree(self.home), [])

    def test_the_enabled_file_goes(self):
        self.install()
        self.ok(self.uninstall())
        self.assertFalse(os.path.exists(self.enabled))
        self.assertFalse(os.path.exists(self.state))

    def test_the_link_goes_but_not_the_checkout_behind_it(self):
        self.install()
        self.ok(self.uninstall())
        self.assertFalse(os.path.lexists(self.link))
        self.assertTrue(os.path.isfile(os.path.join(self.checkout, "server.js")))

    def test_another_plugin_keeps_the_plugins_folder_alive(self):
        self.install()
        other = os.path.join(self.config, "plugins", "other")
        os.makedirs(other)
        self.ok(self.uninstall())
        self.assertTrue(os.path.isdir(other))

    def test_a_folder_where_the_link_was_is_not_ours_and_is_left_alone(self):
        os.makedirs(os.path.join(self.link, "mine"))
        out = self.ok(self.uninstall(), 1)
        self.assertIn("is not a link, so it is not ours", out)
        self.assertTrue(os.path.isdir(os.path.join(self.link, "mine")))

    def test_foreign_files_keep_the_launcher_folder_alive(self):
        self.install()
        with open(os.path.join(self.launcher_dir, "mine.sh"), "w") as f:
            f.write("x")
        out = self.ok(self.uninstall(), 1)
        self.assertIn("mine.sh", out)
        self.assertFalse(os.path.exists(os.path.join(self.launcher_dir, "opencode-auto")))
        self.assertTrue(os.path.exists(os.path.join(self.launcher_dir, "mine.sh")))

    def test_a_launcher_folder_that_is_a_link_is_left_alone(self):
        os.makedirs(os.path.join(self.tmp, "real"))
        os.makedirs(self.config)
        os.symlink(os.path.join(self.tmp, "real"), self.launcher_dir)
        out = self.ok(self.uninstall(), 1)
        self.assertIn("is not a plain folder", out)
        self.assertTrue(os.path.islink(self.launcher_dir))

    def test_notes_and_the_log_are_kept_unless_purged(self):
        self.install()
        os.makedirs(os.path.join(self.notes, "abc-1"))
        with open(os.path.join(self.notes, "abc-1", "HANDOFF.md"), "w") as f:
            f.write("note")
        with open(os.path.join(self.state, "auto.log"), "w") as f:
            f.write("log")
        out = self.ok(self.uninstall())
        self.assertIn("--purge-notes", out)
        self.assertIn("auto.log kept", out)
        self.assertTrue(os.path.exists(os.path.join(self.notes, "abc-1", "HANDOFF.md")))
        self.assertTrue(os.path.exists(os.path.join(self.state, "auto.log")))
        self.assertFalse(os.path.exists(self.enabled))

    def test_purge_deletes_the_notes_and_the_log_and_the_folders_they_leave_empty(self):
        self.install()
        os.makedirs(os.path.join(self.notes, "abc-1"))
        with open(os.path.join(self.notes, "abc-1", "HANDOFF.md"), "w") as f:
            f.write("note")
        with open(os.path.join(self.state, "auto.log"), "w") as f:
            f.write("log")
        self.ok(self.uninstall("--purge-notes"))
        self.assertFalse(os.path.exists(self.notes))
        self.assertFalse(os.path.exists(self.state))

    def test_purge_does_not_follow_a_symlink(self):
        self.install()
        target = os.path.join(self.tmp, "precious")
        os.makedirs(target)
        with open(os.path.join(target, "keep"), "w") as f:
            f.write("x")
        os.makedirs(os.path.dirname(self.notes))
        os.symlink(target, self.notes)
        self.ok(self.uninstall("--purge-notes"))
        self.assertFalse(os.path.lexists(self.notes))
        self.assertTrue(os.path.exists(os.path.join(target, "keep")))

    def test_dry_run_removes_nothing(self):
        self.write_rc(b"a\n")
        self.install()
        before, rc = tree(self.home), self.read_rc()
        out = self.ok(self.uninstall("--dry-run", "--purge-notes"))
        self.assertEqual(tree(self.home), before)
        self.assertEqual(self.read_rc(), rc)
        self.assertIn("would", out)

    def test_broken_markers_leave_the_rc_untouched(self):
        self.write_rc((START + "\nhalf\n").encode())
        out = self.ok(self.uninstall(), 1)
        self.assertEqual(self.read_rc(), (START + "\nhalf\n").encode())
        self.assertIn("markers", out)

    def test_a_hand_made_line_is_reported_and_kept(self):
        self.write_rc(b"alias opencode-auto='x'\n")
        out = self.ok(self.uninstall(), 1)
        self.assertIn("still mentions opencode-auto", out)
        self.assertEqual(self.read_rc(), b"alias opencode-auto='x'\n")

    def xdg_env(self):
        return dict(self.env, XDG_CONFIG_HOME=os.path.join(self.tmp, "xc"), XDG_STATE_HOME=os.path.join(self.tmp, "xs"), XDG_DATA_HOME=os.path.join(self.tmp, "xd"))

    def test_without_home_the_xdg_folders_decide(self):
        env = self.xdg_env()
        self.install(config=os.path.join(self.tmp, "xc", "opencode"), state=os.path.join(self.tmp, "xs", "opencode", "apana", "auto"))
        link = os.path.join(self.tmp, "xc", "opencode", "plugins", "apana-auto")
        enabled = os.path.join(self.tmp, "xs", "opencode", "apana", "auto", "enabled")
        self.assertTrue(os.path.islink(link) and os.path.isfile(enabled))
        self.ok(self.run_script(UNINSTALL, "--rc", self.rc, env=env, home=False))
        self.assertFalse(os.path.lexists(link) or os.path.exists(enabled))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "xc", "opencode", "opencode-auto")))

    def test_with_home_the_xdg_folders_are_left_alone(self):
        env = self.xdg_env()
        self.install(config=os.path.join(self.tmp, "xc", "opencode"), state=os.path.join(self.tmp, "xs", "opencode", "apana", "auto"))
        before = tree(self.tmp)
        self.ok(self.uninstall(env=env))
        self.assertEqual([e for e in tree(self.tmp) if e[0].startswith(("xc", "xs"))], [e for e in before if e[0].startswith(("xc", "xs"))])

    def test_no_rc_flag_leaves_the_rc_alone(self):
        self.write_rc(b"a\n")
        self.install()
        before = self.read_rc()
        self.ok(self.uninstall("--no-rc"))
        self.assertEqual(self.read_rc(), before)
        self.assertFalse(os.path.lexists(self.link))


if __name__ == "__main__":
    unittest.main()
