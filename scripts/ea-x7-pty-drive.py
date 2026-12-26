"""ea-x7 pty driver for the interactive Claude Code qualification cell (Linux).

usage: python3 scripts/ea-x7-pty-drive.py <plan.json>

The plan gives cwd, argv, env, a transcript path and steps. Each step may wait
(seconds), type text, send a key, and wait until a text appears on screen.
Screen text is matched with escape sequences and whitespace removed, because
the TUI moves the cursor between words.
"""

import json
import os
import pty
import re
import select
import sys
import time

ESCAPES = re.compile(rb"\x1b\[[0-9;?<>]*[A-Za-z~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\s")

plan = json.load(open(sys.argv[1]))
pid, fd = pty.fork()
if pid == 0:
    os.chdir(plan["cwd"])
    os.execve(plan["argv"][0], plan["argv"], plan["env"])
out = open(plan["transcript"], "wb")
buf = b""


def pump(seconds):
    global buf
    end = time.time() + seconds
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                return False
            if not data:
                return False
            out.write(data)
            out.flush()
            buf += data
    return True


def on_screen(text):
    return re.sub(rb"\s", b"", text.encode()) in ESCAPES.sub(b"", buf)


for step in plan["steps"]:
    if "wait" in step:
        pump(step["wait"])
    if "type" in step:
        for ch in step["type"]:
            os.write(fd, ch.encode())
            time.sleep(0.02)
    if "key" in step:
        os.write(fd, step["key"].encode().decode("unicode_escape").encode())
    if "until" in step:
        deadline = time.time() + step.get("timeout", 60)
        while time.time() < deadline and not on_screen(step["until"]):
            if not pump(0.5):
                break
pump(1)
try:
    os.kill(pid, 15)
except OSError:
    pass
pump(2)
