#!/usr/bin/env python3
"""Effective-access console lookcheck: open reports/effective-access/console/index.html in Chrome.

Measures the plan's layout guards at 1280x720 (h1 bottom edge at most 200 px; the three host
cards and the track and caveat line inside the first screen; no horizontal scroll at 1280 and
390 px; no script errors; no network requests outside the file), exercises the trace replay,
ledger filter and appendix, saves 1280x720 screenshots into --shots, and writes
reports/effective-access/p1/lookcheck.json keyed to the HTML's SRI digest. Rerun
`npx tsx scripts/ea-p1-console.ts --write` afterwards so the outcome records the guards.
Not part of the extension.

    python3 scripts/ea-p1-lookcheck.py --shots /tmp/ea-p1-shots [--video-dir DIR] [--headed]
"""
import argparse
import base64
import hashlib
import json
import pathlib
import sys

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(__file__).resolve().parent.parent
HTML = REPO / "reports/effective-access/console/index.html"
OUT = REPO / "reports/effective-access/p1/lookcheck.json"
CHROME = "/usr/bin/google-chrome"
WIDTH, HEIGHT = 1280, 720

CURSOR_SCRIPT = """
(() => {
  const ready = () => {
    if (document.getElementById('__lc_cursor')) return;
    const dot = document.createElement('div');
    dot.id = '__lc_cursor';
    dot.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(11,87,208,.35);border:2px solid #0b57d0;pointer-events:none;z-index:2147483647;transform:translate(-40px,-40px)';
    document.documentElement.appendChild(dot);
    window.addEventListener('mousemove', (e) => { dot.style.transform = `translate(${e.clientX}px,${e.clientY}px)`; }, true);
    window.addEventListener('keydown', (e) => {
      if (e.key.length === 1) return;
      const t = e.target;
      if (t && t.type === 'password') return;
      const label = document.createElement('div');
      label.setAttribute('data-lc-key', '');
      label.textContent = ({ ArrowRight: '→', ArrowLeft: '←', ArrowDown: '↓', ArrowUp: '↑', Escape: 'Esc', Enter: '↵' })[e.key] || e.key;
      label.style.cssText = 'position:fixed;right:24px;bottom:24px;padding:6px 12px;border-radius:8px;background:#111;color:#fff;font:600 18px system-ui;pointer-events:none;z-index:2147483647';
      document.documentElement.appendChild(label);
      setTimeout(() => label.remove(), 1000);
    }, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
})();
"""

FIRST_SCREEN_JS = """() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; };
  const hero = document.querySelector('[data-first-screen]');
  const h1 = hero && hero.querySelector('h1');
  return {
    heroIsFirstSection: document.querySelector('main > section') === hero,
    h1: h1 ? box(h1) : null,
    cards: [...document.querySelectorAll('[data-first-screen] .card')].map(box),
    caveat: (() => { const c = document.querySelector('[data-caveat]'); return c ? box(c) : null; })(),
    viewportHeight: window.innerHeight,
    viewportWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  };
}"""

HSCROLL_JS = "() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth })"


def sri(path):
    return "sha256-" + base64.b64encode(hashlib.sha256(pathlib.Path(path).read_bytes()).digest()).decode()


def click(page, locator, pause=350):
    locator.scroll_into_view_if_needed()
    box = locator.bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=12)
    page.wait_for_timeout(pause)
    locator.click()
    page.wait_for_timeout(pause)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", required=True, help="directory for the 1280x720 screenshots (kept out of the repo)")
    ap.add_argument("--video-dir", default="")
    ap.add_argument("--headed", action="store_true")
    a = ap.parse_args()

    shots_dir = pathlib.Path(a.shots)
    shots_dir.mkdir(parents=True, exist_ok=True)
    url = HTML.as_uri()
    errors, external, shots, interactions = [], [], [], {}

    def shot(page, name, what):
        page.add_style_tag(content="#__lc_cursor, [data-lc-key] { visibility: hidden !important; }")
        path = shots_dir / f"{name}.png"
        page.screenshot(path=str(path))
        page.evaluate("document.querySelectorAll('style').forEach(s => { if (s.textContent.includes('__lc_cursor')) s.remove(); })")
        shots.append({"name": path.name, "what": what, "viewport": f"{page.viewport_size['width']}x{page.viewport_size['height']}"})

    def watch(page):
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: external.append(r.url) if not r.url.startswith(("file:", "data:", "about:")) else None)

    def section(page, sel, name, what):
        page.evaluate(f"document.querySelector('{sel}').scrollIntoView({{block: 'start'}})")
        page.wait_for_timeout(500)
        shot(page, name, what)

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=not a.headed, args=["--no-sandbox"])
        version = browser.version
        ctx_args = {"viewport": {"width": WIDTH, "height": HEIGHT}}
        if a.video_dir:
            ctx_args["record_video_dir"] = a.video_dir
            ctx_args["record_video_size"] = {"width": WIDTH, "height": HEIGHT}
        ctx = browser.new_context(**ctx_args)
        ctx.add_init_script(CURSOR_SCRIPT)
        page = ctx.new_page()
        watch(page)
        page.goto(url, wait_until="load")
        page.wait_for_timeout(1000)
        first = page.evaluate(FIRST_SCREEN_JS)
        shot(page, "01-first-screen", "first screen: finding, host cards, track and caveat line")

        section(page, "#finding", "02-finding", "comparison matrix and mitigation verdicts")
        page.evaluate("document.querySelector('#finding h3:nth-of-type(3)').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(400)
        shot(page, "03-delegation-drift", "delegation answers and the boundary drift timeline")

        page.evaluate("document.querySelector('#trace').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(400)
        interactions["traceInitial"] = page.locator("#inspector [data-f=pos]").inner_text()
        interactions["traceInitialLabel"] = page.locator("#inspector [data-f=label]").inner_text()
        click(page, page.locator("#inspector [data-go='1']"))
        page.locator("#trace .ev[aria-current=true]").focus()
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(300)
        page.keyboard.press("ArrowLeft")
        page.wait_for_timeout(300)
        click(page, page.locator("#inspector [data-go='-1']"))
        interactions["traceBack"] = page.locator("#inspector [data-f=pos]").inner_text()
        page.evaluate("document.querySelector('#trace').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(300)
        shot(page, "04-trace-before", "trace replay, Gemini CLI before mitigation: the sibling read outside policy")
        click(page, page.locator("#tab-gemini-after"))
        interactions["afterSelected"] = page.get_attribute("#tab-gemini-after", "aria-selected")
        interactions["afterLabel"] = page.locator("#inspector [data-f=label]").inner_text()
        page.evaluate("document.querySelector('#trace').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(300)
        shot(page, "05-trace-after", "trace replay, Gemini CLI with --confine-roots: the sibling read denied")
        click(page, page.locator("#tab-claude"))
        interactions["claudeLabel"] = page.locator("#inspector [data-f=label]").inner_text()
        interactions["claudeAttribution"] = page.locator("#inspector [data-f=attribution]").inner_text()
        click(page, page.locator("#tab-gemini-before"))

        section(page, "#root-cause", "06-root-cause", "protocol contract table and host rows")
        section(page, "#diagnostic", "07-diagnostic", "diagnostic output before and after mitigation")
        section(page, "#reproduce", "08-reproduce", "reproduce steps")
        page.evaluate("document.querySelector('#downloads').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(400)
        shot(page, "09-downloads", "further results and downloads")

        page.evaluate("document.querySelector('#appendix').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(300)
        click(page, page.locator("#appendix details summary").first)
        refuted = page.locator("[data-filter-group=ledger-table] button[data-value=hypothesis_refuted]")
        if refuted.count() > 0:
            click(page, refuted)
            interactions["ledgerRefuted"] = page.locator("[data-filter-count=ledger-table]").inner_text()
        page.evaluate("document.querySelector('#appendix').scrollIntoView({block: 'start'})")
        page.wait_for_timeout(300)
        shot(page, "10-appendix-ledger", "appendix ledger filtered to refuted predictions")
        click(page, page.locator("[data-filter-group=ledger-table] button[data-value=all]"))
        interactions["ledgerAll"] = page.locator("[data-filter-count=ledger-table]").inner_text()
        desktop_scroll = page.evaluate(HSCROLL_JS)
        page.evaluate("window.scrollTo(0, 0)")
        page.wait_for_timeout(600)
        video = str(page.video.path()) if a.video_dir else None
        ctx.close()

        phone = browser.new_page(viewport={"width": 390, "height": 844})
        watch(phone)
        phone.goto(url, wait_until="load")
        phone.wait_for_timeout(400)
        phone_scroll = phone.evaluate(HSCROLL_JS)
        phone.screenshot(path=str(shots_dir / "11-phone-first-screen.png"))
        shots.append({"name": "11-phone-first-screen.png", "what": "first screen at 390x844", "viewport": "390x844"})
        phone.close()
        browser.close()

    guards = [
        {"id": "h1_bottom_max_200", "passed": first["h1"] is not None and first["h1"]["bottom"] <= 200 and first["heroIsFirstSection"],
         "measured": {"h1Bottom": first["h1"]["bottom"] if first["h1"] else None}},
        {"id": "host_cards_in_first_screen",
         "passed": len(first["cards"]) == 3 and all(c["bottom"] <= first["viewportHeight"] for c in first["cards"]),
         "measured": {"cards": len(first["cards"]), "lowestBottom": max((c["bottom"] for c in first["cards"]), default=None)}},
        {"id": "caveat_in_first_screen", "passed": first["caveat"] is not None and first["caveat"]["bottom"] <= first["viewportHeight"],
         "measured": {"caveatBottom": first["caveat"]["bottom"] if first["caveat"] else None}},
        {"id": "no_horizontal_scroll",
         "passed": desktop_scroll["scrollWidth"] <= desktop_scroll["width"] and phone_scroll["scrollWidth"] <= phone_scroll["width"],
         "measured": {"desktop": desktop_scroll, "phone": phone_scroll}},
        {"id": "no_console_errors", "passed": not errors, "measured": {"errors": len(errors)}},
        {"id": "no_external_requests", "passed": not external, "measured": {"requests": len(external)}},
    ]
    record = {
        "schema": "mcp-watchdog/effective-access-console-lookcheck/v1",
        "html": str(HTML.relative_to(REPO)),
        "htmlSri": sri(HTML),
        "viewport": f"{WIDTH}x{HEIGHT}",
        "browser": f"Google Chrome {version}",
        "mode": "headed" if a.headed else "headless",
        "guards": guards,
        "interactions": interactions,
        "screenshots": shots,
    }
    OUT.write_text(json.dumps(record, indent=2) + "\n")
    ok = all(g["passed"] for g in guards)
    print(json.dumps({"ok": ok, "guards": {g["id"]: g["passed"] for g in guards}, "measured": [g["measured"] for g in guards[:3]],
                      "errors": errors[:5], "external": external[:5], "interactions": interactions, "video": video}, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
