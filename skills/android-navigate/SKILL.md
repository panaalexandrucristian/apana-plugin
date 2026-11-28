---
name: android-navigate
description: "Android emulator testing: load android-navigate before any combined fix/install-and-test request, even for Dollar General. Use when asked to \"instaleaza aplicatia pe emulator si testeaza bugul\", \"fixeaza bugul si testeaza pe emulator\", verify or retest a feature, compare before/after, or capture screenshots during an active test. dg-emulator-test prepares a missing VPN, build or login; this skill runs the screen check. Activate only for executing a test, not for written steps (care sunt pasii), emulator administration alone, or PR edits with existing captures."
---

# android-navigate

Use the bundled CLI to reach and verify the screen involved in an Android UI test. It starts in an already running app, uses Jev to choose navigation actions, and returns the result as JSON.

1. Establish the target screen from the test request or the active ticket. Identify the device serial and the actual foreground package. Complete any required install, launch or sign-in with the app's setup workflow first.
2. **App ready and destination known:** call the shell with `android-navigate` now, even on a retest or screenshot request. Run it from the current screen before choosing taps, capturing anything, or reporting success:

   ```sh
   node "${CLAUDE_PLUGIN_ROOT}/skills/jev-decision-loop/scripts/android-navigate.mjs" --serial emulator-5554 --app com.android.settings --goal 'Show display and font size controls' --expect '{"role":"SeekBar","description":"Font size"}'
   ```

   Replace the example serial, package, goal and selector with values for the test. Repeat `--expect` for multiple required elements. Each selector matches exact visible text, description, role or resource ID; omit it when the exact marker is unknown. A link to the destination is not a destination marker.

   Use the bundled `node` command above directly; it works without `android-navigate` on PATH. Substitute the active test application's package, never the example package unless Android Settings is the test target.
3. Read the JSON report. `reached` means the CLI found the destination; check the visible evidence before claiming the feature passed. Capture requested screenshots separately after verification. If `blocked`, read `reason` and `trace`, resolve the prerequisite or report the blocker. Do not recreate a refused gesture with another tool.

For a before/after test, navigate and capture the baseline while its build is still installed. After switching builds, run the same destination check again and save the two captures separately.

The CLI requires Node 22+, `adb`, `android` and a Jev provider key in macOS Keychain. A missing-key report includes the registration command. This CLI is standalone; loading it does not start `jev-decision-loop`. Keep credentials and data-changing actions out of the navigation goal.
