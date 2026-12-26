#!/usr/bin/env python3
"""M019 lookcheck: open reports/swarm-study/investigation.html in Chrome and record what it shows.

Runs headed on the VM display, exercises every interactive control, takes the screenshots
the M019 gate names, runs the Design Factory gates on an adapter build, and writes
reports/swarm-study/factory/m019-lookcheck/lookcheck.json. Not part of the extension.

    DISPLAY=:1 python3 scripts/swarm-m019-lookcheck.py --design-factory /tmp/df [--video-dir DIR]
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(__file__).resolve().parent.parent
HTML = REPO / "reports/swarm-study/investigation.html"
OUT_REL = "reports/swarm-study/factory/m019-lookcheck"
OUT = REPO / OUT_REL
CHROME = "/usr/bin/google-chrome"
VIEWPORTS = {"desktop": (1440, 900), "tablet": (768, 1024), "phone": (390, 844)}

CURSOR_SCRIPT = """
(() => {
  const ready = () => {
    if (document.getElementById('__lc_cursor')) return;
    const dot = document.createElement('div');
    dot.id = '__lc_cursor';
    dot.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(176,0,32,.45);border:2px solid #b00020;pointer-events:none;z-index:2147483647;transform:translate(-40px,-40px)';
    document.documentElement.appendChild(dot);
    window.addEventListener('mousemove', (e) => { dot.style.transform = `translate(${e.clientX}px,${e.clientY}px)`; }, true);
    window.addEventListener('keydown', (e) => {
      if (e.key.length === 1) return;
      const t = e.target;
      if (t && t.type === 'password') return;
      const label = document.createElement('div');
      label.setAttribute('data-lc-key', '');
      label.textContent = ({ ArrowRight: '→', ArrowLeft: '←', Escape: 'Esc', Enter: '↵', End: 'End', Home: 'Home' })[e.key] || e.key;
      label.style.cssText = 'position:fixed;right:24px;bottom:24px;padding:6px 12px;border-radius:8px;background:#111;color:#fff;font:600 18px system-ui;pointer-events:none;z-index:2147483647';
      document.documentElement.appendChild(label);
      setTimeout(() => label.remove(), 1000);
    }, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
})();
"""

FIRST_SCREEN_JS = """() => {
  const hero = document.querySelector('[data-first-screen]');
  const h1 = hero && hero.querySelector('h1');
  const first = document.querySelector('main > section');
  const r = h1 ? h1.getBoundingClientRect() : null;
  return {
    kind: hero ? hero.getAttribute('data-first-screen') : null,
    heroIsFirstSection: first === hero,
    h1: h1 ? h1.textContent.trim() : null,
    h1Top: r ? Math.round(r.top) : null,
    h1Bottom: r ? Math.round(r.bottom) : null,
    viewportHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  };
}"""

RULES_JS = """() => {
  const small = [...document.querySelectorAll('a, button, summary, input')].filter((e) => {
    const r = e.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    return r.height < 44 || r.width < 44;
  }).map((e) => (e.textContent || e.getAttribute('aria-label') || e.tagName).trim().slice(0, 40));
  const groups = [...document.querySelectorAll('[role="group"], [role="tablist"], nav')].map((g) =>
    g.querySelectorAll('button, a').length);
  const text = document.body.innerText;
  return {
    targetsUnder44: small,
    largestChoiceGroup: Math.max(...groups),
    breaks: document.querySelectorAll('.break').length,
    instructional: (text.match(/\\b(click|tap|hover to|scroll to see)\\b/gi) || []),
    placeholders: (text.match(/\\b(undefined|NaN|TODO|TBD)\\b|\\[object Object\\]/g) || []),
    externalRequests: [...document.querySelectorAll('[src], [href]')].map((e) => e.getAttribute('src') || e.getAttribute('href'))
      .filter((v) => /^(https?:)?\\/\\//.test(v)),
  };
}"""


def sha256(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def rel(path):
    return str(pathlib.Path(path).relative_to(REPO))


def click(page, locator, pause=350):
    locator.scroll_into_view_if_needed()
    box = locator.bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=12)
    page.wait_for_timeout(pause)
    locator.click()
    page.wait_for_timeout(pause)


def design_factory(df_root):
    """Run the Design Factory gates on an adapter build: the page with its inline style split out."""
    df = pathlib.Path(df_root)
    build = df / "build/m019"
    if build.exists():
        shutil.rmtree(build)
    build.mkdir(parents=True)
    html = HTML.read_text()
    style = re.search(r"<style>\n([\s\S]*?)\n</style>", html)
    (build / "style.css").write_text(style.group(1))
    (build / "index.html").write_text(html.replace(style.group(0), '<link rel="stylesheet" href="style.css">'))
    sections = re.findall(r'data-section="([a-z-]+)"', html) + ["footer"]
    (build / "build.json").write_text(json.dumps({"variant": "m019-investigation", "sections": sections}, indent=2) + "\n")
    out = {"root": str(df), "build": "build/m019", "sections": sections}
    for name, cmd in (
        ("gateMjs", ["node", "pipeline/gate.mjs", "--build", "build/m019"]),
        ("gatePy", ["python3", "design-system/gate.py", "--build", "build/m019", "--no-shots"]),
    ):
        run = subprocess.run(cmd, cwd=df, capture_output=True, text=True)
        lines = [l.strip() for l in run.stdout.splitlines() if l.strip().startswith(("PASS", "FAIL"))]
        out[name] = {
            "command": " ".join(cmd),
            "exitCode": run.returncode,
            "passed": sum(1 for l in lines if l.startswith("PASS")),
            "failed": [l for l in lines if l.startswith("FAIL")],
            "checks": lines,
        }
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--design-factory", required=True)
    ap.add_argument("--design-factory-commit", default="")
    ap.add_argument("--video-dir", default="")
    ap.add_argument("--headless", action="store_true")
    a = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.png"):
        old.unlink()
    url = HTML.as_uri()
    shots = []
    viewports = {}
    interactions = {}
    console_errors = []

    def shot(page, name, what, full=False):
        path = OUT / f"{name}.png"
        page.add_style_tag(content="#__lc_cursor, [data-lc-key] { visibility: hidden !important; }")
        page.screenshot(path=str(path), full_page=full)
        page.evaluate("document.querySelectorAll('style').forEach(s => { if (s.textContent.includes('__lc_cursor')) s.remove(); })")
        shots.append({"path": rel(path), "what": what, "viewport": page.viewport_size})

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=a.headless, args=["--no-sandbox"])
        version = browser.version
        w, h = VIEWPORTS["desktop"]
        ctx_args = {"viewport": {"width": w, "height": h}}
        if a.video_dir:
            ctx_args["record_video_dir"] = a.video_dir
            ctx_args["record_video_size"] = {"width": w, "height": h}
        ctx = browser.new_context(**ctx_args)
        ctx.add_init_script(CURSOR_SCRIPT)
        page = ctx.new_page()
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: console_errors.append(str(e)))
        page.goto(url, wait_until="load")
        page.wait_for_timeout(1200)
        viewports["desktop"] = page.evaluate(FIRST_SCREEN_JS)
        rules = page.evaluate(RULES_JS)
        shot(page, "desktop-first-screen", "first screen at 1440x900, headed Chrome on the VM display")
        if not a.headless:
            display = OUT / "display-first-screen.png"
            page.add_style_tag(content="#__lc_cursor { visibility: hidden !important; }")
            page.wait_for_timeout(200)
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "x11grab", "-i",
                 os.environ.get("DISPLAY", ":1"), "-frames:v", "1", "-vf", "scale=960:-2", str(display)],
                check=True,
            )
            page.evaluate("document.querySelectorAll('style').forEach(s => { if (s.textContent.includes('__lc_cursor')) s.remove(); })")
            shots.append({"path": rel(display), "what": "the whole VM display with the headed Chrome window", "viewport": None})

        click(page, page.locator("#replay button[data-go=next]"))
        for _ in range(4):
            click(page, page.locator("#replay button[data-go=next]"), 200)
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(500)
        interactions["replayFinal"] = page.locator("#replay .pos").inner_text()
        interactions["replayReached"] = page.evaluate("document.querySelector('#replay .stage').dataset.reached")
        shot(page, "replay-verdict", "execution replay stepped to the verdict")

        click(page, page.locator("#tab-flag"))
        interactions["flagTabSelected"] = page.get_attribute("#tab-flag", "aria-selected")
        interactions["hostsPanelHidden"] = page.evaluate("document.getElementById('panel-hosts').hidden")
        shot(page, "compare-flag", "paired comparison, one host and one flag")
        click(page, page.locator("#tab-hosts"))
        shot(page, "compare-hosts", "paired comparison, three hosts and one probe")

        page.locator("#reproduced").scroll_into_view_if_needed()
        page.wait_for_timeout(500)
        shot(page, "reproduced", "the saturated reproduction field")

        video = page.locator("#recording video")
        video.scroll_into_view_if_needed()
        page.wait_for_timeout(300)
        page.evaluate("(() => { const v = document.querySelector('#recording video'); v.muted = true; v.currentTime = 24; return v.play(); })()")
        page.wait_for_timeout(1500)
        interactions["video"] = page.evaluate("""(() => { const v = document.querySelector('#recording video');
          return { duration: Math.round(v.duration), width: v.videoWidth, height: v.videoHeight, readyState: v.readyState, playing: !v.paused }; })()""")
        page.evaluate("document.querySelector('#recording video').pause()")
        shot(page, "recording", "the generated evidence replay playing inside the page")

        page.locator("#figures").scroll_into_view_if_needed()
        page.wait_for_timeout(400)
        shot(page, "figures", "the M018 figures embedded")

        page.locator("#traces").scroll_into_view_if_needed()
        page.wait_for_timeout(400)
        click(page, page.locator("#traces details summary").first)
        interactions["traceDownload"] = page.evaluate(
            "[...document.querySelectorAll('#traces a[download]')].map(a => a.getAttribute('download'))")
        shot(page, "traces", "Perfetto traces as track views with their events")

        click(page, page.locator('#ledger button[data-filter-value="supported"]'))
        interactions["ledgerSupported"] = page.locator("#ledger [data-filter-count]").inner_text()
        shot(page, "ledger-supported", "claim ledger filtered to supported")
        click(page, page.locator('#ledger button[data-filter-value="all"]'))

        click(page, page.locator('#runs button[data-filter-value="proven"]'))
        interactions["runsProven"] = page.locator("#runs [data-filter-count]").inner_text()
        interactions["provenRun"] = page.evaluate(
            "[...document.querySelectorAll('#runs li:not([hidden]) [data-run]')].map(e => e.dataset.run)")
        shot(page, "runs-proven", "runs filtered to proven machine identity")
        click(page, page.locator('#runs button[data-filter-key="identity"][data-filter-value="all"]'))
        page.locator("#runs input.search").click()
        page.keyboard.type("acyclic", delay=60)
        page.wait_for_timeout(400)
        interactions["runsSearchAcyclic"] = page.locator("#runs [data-filter-count]").inner_text()
        page.locator("#runs input.search").fill("")

        page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)")
        page.wait_for_timeout(900)
        shot(page, "footer", "footer moment with the sign-off")
        page.evaluate("window.scrollTo(0, 0)")
        page.wait_for_timeout(600)
        video_path = str(page.video.path()) if a.video_dir else None
        ctx.close()

        for name in ("tablet", "phone"):
            vw, vh = VIEWPORTS[name]
            small = browser.new_page(viewport={"width": vw, "height": vh})
            small.on("pageerror", lambda e: console_errors.append(str(e)))
            small.goto(url, wait_until="load")
            small.wait_for_timeout(400)
            viewports[name] = small.evaluate(FIRST_SCREEN_JS)
            shot(small, f"{name}-first-screen", f"first screen at {vw}x{vh}")
            small.close()
        browser.close()

    first_ok = all(
        v["kind"] in ("verified-finding", "awaiting-measurement")
        and v["heroIsFirstSection"]
        and v["h1Top"] is not None
        and v["h1Top"] >= 0
        and v["h1Bottom"] <= v["viewportHeight"]
        and v["scrollWidth"] <= v["viewportWidth"]
        for v in viewports.values()
    )
    for row in shots:
        row["sha256"] = sha256(REPO / row["path"])
    record = {
        "generator": "swarm-m019-lookcheck",
        "html": rel(HTML),
        "htmlSha256": sha256(HTML),
        "browser": f"Google Chrome {version}",
        "mode": "headless" if a.headless else "headed on the VM display",
        "firstScreenVisible": first_ok,
        "viewports": viewports,
        "rules": rules,
        "interactions": interactions,
        "consoleErrors": console_errors,
        "screenshots": shots,
        "designFactory": {"commit": a.design_factory_commit, **design_factory(a.design_factory)},
    }
    (OUT / "lookcheck.json").write_text(json.dumps(record, indent=2) + "\n")
    print(json.dumps({"ok": first_ok and not console_errors, "video": video_path, "screenshots": [s["path"] for s in shots],
                      "designFactory": {k: {"exitCode": v["exitCode"], "failed": v["failed"]} for k, v in record["designFactory"].items() if isinstance(v, dict) and "exitCode" in v}}, indent=2))
    return 0 if first_ok and not console_errors else 1


if __name__ == "__main__":
    sys.exit(main())
