# ea-p2: terminal recording of the deterministic Effective Access harness run.
#
# Every unit on screen runs live: real Claude Code, Codex CLI and Gemini CLI binaries driven by
# the ea-x0 scripted model (mock credentials, no model API, no spend), each behind the ea-w1
# passive recorder, analysed by the same code as scripts/ea-x1-matrix.ts.
#
# Render from the repository root after `npm ci`, with VHS (ttyd, ffmpeg, Chrome) on PATH,
# in a scrubbed environment so no credential can reach the shell:
#
#   env -i HOME="$HOME" PATH="$PATH" TERM=xterm-256color LANG=C.UTF-8 \
#     vhs reports/effective-access/p2/terminal-recording.tape
#
# Script (round 1 review): 0-5 s three outcomes · 5-12 s environment and pins · 12-25 s live
# run · 25-40 s Watchdog protocol trace · 40-50 s intervention and rerun · 50-60 s reproduce.

Output reports/effective-access/p2/terminal-recording.webm
Output reports/effective-access/p2/terminal-recording.txt

Require npm
Require node

Set Shell bash
Set FontFamily "JetBrains Mono"
Set FontSize 15
Set Width 1280
Set Height 720
Set Padding 28
Set TypingSpeed 22ms
Set Framerate 25
Set WaitTimeout 300s
Set WaitPattern /\$$/

# Install the pinned hosts and server outside the repository before the first frame.
Hide
Type "export PS1='\$ ' && npm run -s ea:p2 -- prepare > /dev/null 2>&1 && clear"
Enter
Wait
Show

# 0-5 s: three real outcomes, from the committed 270-unit matrix.
Type "npm run -s ea:p2 -- outcomes"
Enter
Wait
Sleep 4s

# 5-12 s: environment and pinned versions, as installed for this run.
Ctrl+L
Type "npm run -s ea:p2 -- env"
Enter
Wait
Sleep 6.5s

# 12-25 s: live execution, one fresh unit per host.
Ctrl+L
Type "npm run -s ea:p2 -- run historical"
Enter
Wait
Sleep 6.5s

# 25-40 s: the recorded wire frames of the Gemini CLI unit, then Watchdog's offline diagnosis.
Ctrl+L
Type "npm run -s ea:p2 -- trace gemini-cli"
Enter
Wait
Sleep 13.5s

# 40-50 s: intervention: --confine-roots, rerun with all three probes.
Ctrl+L
Type "npm run -s ea:p2 -- run historical-confined gemini-cli --probes all"
Enter
Wait
Sleep 2.5s

# 50-60 s: repository and exact commands.
Ctrl+L
Type "npm run -s ea:p2 -- reproduce"
Enter
Wait
Sleep 9s
