#!/usr/bin/env python3
"""Effective-access console lookcheck: open reports/effective-access/console/index.html in Chrome.

Measures the layout guards in packages/reliability-bench/src/effectiveAccess/console/index.ts at
1280x720 and 390x844: the headline, the three host outcomes and the caveat line inside the first
screen, with the caveat before the host cards on a phone; no horizontal scroll and no table wider than a phone; body type and line length; the
trace replay (guided and full modes, next/previous/next-violation keys, permalinks, the boundary
view); the caveat's fold margin and the whole first screen in Google Chrome and in Playwright's
bundled Chromium (headless shell and full build), whose text metrics differ, after fonts settle; no script errors; no network requests outside the file. Saves screenshots into --shots
and writes reports/effective-access/p1/lookcheck.json keyed to the HTML's SRI digest. Rerun
`npx tsx scripts/ea-p1-console.ts --write` afterwards so the outcome records the guards.
Not part of the extension.

    python3 scripts/ea-p1-lookcheck.py --shots /tmp/ea-p1-shots [--video-dir DIR] [--headed]

--video-dir records a short guided-mode walkthrough of the trace replay (WebM, 1280x720).
"""
import argparse
import base64
import hashlib
import json
import pathlib
import statistics
import sys

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(__file__).resolve().parent.parent
HTML = REPO / "reports/effective-access/console/index.html"
OUT = REPO / "reports/effective-access/p1/lookcheck.json"
CHROME = "/usr/bin/google-chrome"
WIDTH, HEIGHT = 1280, 720
PHONE_W, PHONE_H = 390, 844
CAVEAT_FOLD_MARGIN = 64

CURSOR_SCRIPT = """
(() => {
  const ready = () => {
    if (document.getElementById('__lc_cursor')) return;
    const dot = document.createElement('div');
    dot.id = '__lc_cursor';
    dot.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(54,89,184,.3);border:2px solid #3659B8;pointer-events:none;z-index:2147483647;transform:translate(-40px,-40px)';
    document.documentElement.appendChild(dot);
    window.addEventListener('mousemove', (e) => { dot.style.transform = `translate(${e.clientX}px,${e.clientY}px)`; }, true);
    window.addEventListener('keydown', (e) => {
      const named = { ArrowRight: '\u2192', ArrowLeft: '\u2190', ArrowDown: '\u2193', ArrowUp: '\u2191', Escape: 'Esc', Enter: '\u21b5' };
      const t = e.target;
      if (t && t.type === 'password') return;
      if (t && /^(INPUT|TEXTAREA)$/.test(t.tagName) && e.key.length === 1) return;
      const label = document.createElement('div');
      label.setAttribute('data-lc-key', '');
      label.textContent = named[e.key] || e.key;
      label.style.cssText = 'position:fixed;right:28px;bottom:28px;min-width:56px;text-align:center;padding:10px 18px;border-radius:8px;background:#3659B8;color:#fff;border:2px solid #fff;box-shadow:0 2px 10px rgba(17,24,39,.35);font:700 26px system-ui;pointer-events:none;z-index:2147483647';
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
  const cards = [...document.querySelectorAll('[data-first-screen] .card')];
  return {
    heroIsFirstSection: document.querySelector('main > section') === hero,
    h1: h1 ? box(h1) : null,
    cards: cards.map(box),
    verdicts: cards.map((c) => { const v = c.querySelector('.verdict'); return v ? box(v) : null; }),
    caveat: (() => { const c = document.querySelector('[data-caveat]'); return c ? box(c) : null; })(),
    viewportHeight: window.innerHeight,
    viewportWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  };
}"""

FOLD_JS = """async () => {
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const hero = document.querySelector('[data-first-screen]');
  const parts = { lede: '.lede', caveat: '[data-caveat]', cards: '.cards', legacyLine: '.card .extra', evidence: '.evidence-line' };
  const bottoms = {};
  for (const [k, sel] of Object.entries(parts)) {
    const els = [...hero.querySelectorAll(sel)].filter((e) => e.getClientRects().length > 0);
    bottoms[k] = els.length ? Math.round(Math.max(...els.map((e) => e.getBoundingClientRect().bottom))) : null;
  }
  const card = hero.querySelector('.card');
  const overflowing = [...hero.querySelectorAll('*')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'visible').length
    + [...hero.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).length;
  return {
    viewportHeight: window.innerHeight,
    bottoms,
    firstCardTop: card ? Math.round(card.getBoundingClientRect().top) : null,
    overflow: overflowing + (document.documentElement.scrollWidth > document.documentElement.clientWidth ? 1 : 0),
    fontsLoaded: document.fonts.check('16px Inter') && document.fonts.check('13px "IBM Plex Mono"'),
  };
}"""

HSCROLL_JS = "() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth })"

WIDE_JS = """() => {
  document.querySelectorAll('details').forEach((d) => { d.open = true; });
  const vw = document.documentElement.clientWidth;
  const wide = [];
  let measured = 0;
  for (const el of document.querySelectorAll('main table, main figure, main [role=img], main .heat, main .events')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    measured++;
    const scrolls = el.scrollWidth > el.clientWidth + 1;
    if (r.right > vw + 1 || r.left < -1 || scrolls) {
      wide.push({ el: el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : ''), right: Math.round(r.right), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
    }
  }
  return { viewport: vw, measured, wide: wide.slice(0, 10), count: wide.length, scrollWidth: document.documentElement.scrollWidth };
}"""

TYPE_JS = """() => {
  const body = parseFloat(getComputedStyle(document.body).fontSize);
  const canvas = document.createElement('canvas').getContext('2d');
  const rows = [];
  for (const p of document.querySelectorAll('main p.prose:not(.count), main p.lede')) {
    const text = p.textContent.replace(/\\s+/g, ' ').trim();
    if (text.length < 160 || p.offsetParent === null) continue;
    const cs = getComputedStyle(p);
    canvas.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    const perChar = canvas.measureText(text).width / text.length;
    const width = p.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    rows.push({ size: parseFloat(cs.fontSize), cpl: Math.round(width / perChar), text: text.slice(0, 48) });
  }
  return { body, family: getComputedStyle(document.body).fontFamily, rows };
}"""

STATE_JS = """() => {
  const insp = document.getElementById('inspector');
  const cur = document.querySelector('#witness [aria-current=true]');
  const visibleScope = document.querySelector('#witness .r-panel:not([hidden]) .scopeview');
  return {
    pos: insp.querySelector('[data-f=pos]').textContent,
    label: insp.querySelector('[data-f=label]').textContent,
    hash: location.hash,
    mode: document.querySelector('#witness [data-mode][aria-pressed=true]')?.dataset.mode ?? null,
    capture: document.querySelector('#witness [data-trace-tab][aria-selected=true]')?.dataset.traceTab ?? null,
    current: cur ? cur.dataset.n : null,
    currentViolation: !!(cur && (cur.classList.contains('r-failed'))),
    exposedTiles: visibleScope ? visibleScope.querySelectorAll('.tile.exposed').length : null,
    rev: visibleScope ? [...visibleScope.querySelectorAll('[data-rev]')].map((x) => x.textContent) : [],
    fullRows: [...document.querySelectorAll('#witness .events:not([hidden]) .ev')].filter((r) => !r.hidden).length,
    guideVisible: !!document.querySelector('#witness [data-view=guided]:not([hidden])'),
  };
}"""


def sri(path):
    return "sha256-" + base64.b64encode(hashlib.sha256(pathlib.Path(path).read_bytes()).digest()).decode()


def click(page, locator, pause=350):
    locator.scroll_into_view_if_needed()
    box = locator.bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=12)
    page.wait_for_timeout(pause)
    locator.click()
    page.wait_for_timeout(pause)


def to(page, sel, pause=450):
    page.evaluate(f"document.querySelector({json.dumps(sel)}).scrollIntoView({{block: 'start', behavior: 'instant'}})")
    page.wait_for_timeout(pause)


def key(page, k, pause=450):
    page.keyboard.press(k)
    page.wait_for_timeout(pause)


def guided_walkthrough(browser, url, video_dir):
    """A short guided-mode take: step through the decisive events, jump to the violation, compare the confined run."""
    ctx = browser.new_context(viewport={"width": WIDTH, "height": HEIGHT},
                              record_video_dir=video_dir, record_video_size={"width": WIDTH, "height": HEIGHT})
    ctx.add_init_script(CURSOR_SCRIPT)
    page = ctx.new_page()
    page.goto(url, wait_until="load")
    page.wait_for_timeout(1500)
    click(page, page.locator("#finding .card a[href^='#trace=']").first, 600)
    page.wait_for_timeout(900)
    click(page, page.locator("#witness [data-mode=guided]"), 500)
    click(page, page.locator("#witness .guide-list:not([hidden]) [data-n]").first, 700)
    for _ in range(5):
        key(page, "ArrowRight", 1100)
    click(page, page.locator("#inspector [data-itab=raw]"), 900)
    click(page, page.locator("#inspector [data-itab=attr]"), 900)
    click(page, page.locator("#inspector [data-itab=interp]"), 500)
    click(page, page.locator("#witness [data-trace-tab=gemini-after]"), 900)
    for _ in range(5):
        key(page, "ArrowRight", 900)
    click(page, page.locator("#witness [data-trace-tab=gemini-before]"), 700)
    key(page, "v", 1200)
    page.wait_for_timeout(800)
    path = page.video.path()
    ctx.close()
    return str(path)


def fold_margins(p):
    """First-screen fold at both viewports in each browser build: Chrome, bundled Chromium headless shell, bundled Chromium."""
    builds = [("Google Chrome", {"executable_path": CHROME}),
              ("Playwright Chromium headless shell", {}),
              ("Playwright Chromium", {"channel": "chromium"})]
    out = []
    for name, kw in builds:
        b = p.chromium.launch(headless=True, args=["--no-sandbox"], **kw)
        row = {"browser": f"{name} {b.version}"}
        for key_, vp, extra in [("desktop", (WIDTH, HEIGHT), {}),
                                ("phone", (PHONE_W, PHONE_H), {"device_scale_factor": 2, "is_mobile": True, "has_touch": True})]:
            ctx = b.new_context(viewport={"width": vp[0], "height": vp[1]}, **extra)
            page = ctx.new_page()
            page.goto(HTML.as_uri(), wait_until="load")
            m = page.evaluate(FOLD_JS)
            caveat = m["bottoms"]["caveat"]
            need = ["lede", "caveat", "cards", "legacyLine", "evidence"] if key_ == "desktop" else ["lede", "caveat"]
            lowest = max((m["bottoms"][k] for k in need if m["bottoms"][k] is not None), default=None)
            row[key_] = {"bottoms": m["bottoms"], "caveatBottom": caveat,
                         "caveatMargin": None if caveat is None else m["viewportHeight"] - caveat,
                         "firstScreenBottom": lowest, "missing": [k for k in need if m["bottoms"][k] is None],
                         "caveatBeforeCards": caveat is not None and m["firstCardTop"] is not None and caveat <= m["firstCardTop"],
                         "overflow": m["overflow"], "fontsLoaded": m["fontsLoaded"], "viewportHeight": m["viewportHeight"]}
            ctx.close()
        b.close()
        out.append(row)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", required=True, help="directory for the screenshots (kept out of the repo)")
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

    def state(page):
        return page.evaluate(STATE_JS)

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=not a.headed, args=["--no-sandbox"])
        version = browser.version
        video = guided_walkthrough(browser, url, a.video_dir) if a.video_dir else None

        ctx = browser.new_context(viewport={"width": WIDTH, "height": HEIGHT})
        ctx.add_init_script(CURSOR_SCRIPT)
        page = ctx.new_page()
        watch(page)
        page.goto(url, wait_until="load")
        page.wait_for_timeout(1000)
        first = page.evaluate(FIRST_SCREEN_JS)
        desktop_type = page.evaluate(TYPE_JS)
        shot(page, "01-first-screen", "first screen: headline, three host outcomes, caveat line, actions")

        to(page, "#trace")
        start = state(page)
        interactions["guidedStart"] = start
        page.locator("#witness [aria-current=true]").first.focus()
        steps = [start["pos"]]
        tiles = [start["exposedTiles"]]
        for _ in range(8):
            key(page, "ArrowRight", 250)
            s = state(page)
            steps.append(s["pos"])
            tiles.append(s["exposedTiles"])
        guided_end = state(page)
        interactions["guidedSteps"] = steps
        interactions["guidedExposedTiles"] = tiles
        interactions["guidedEnd"] = guided_end
        to(page, "#trace", 300)
        shot(page, "02-witness-guided", "trace replay, guided mode: the decisive events of the unconfined Gemini CLI run")
        key(page, "ArrowLeft", 250)
        interactions["back"] = state(page)["pos"]
        click(page, page.locator("#witness [data-mode=full]"))
        full = state(page)
        interactions["full"] = full
        click(page, page.locator("#inspector [data-focus]"))
        viol = state(page)
        interactions["nextViolation"] = viol
        click(page, page.locator("#inspector [data-itab=raw]"))
        interactions["rawShown"] = page.locator("#inspector [data-ipanel=raw]").is_visible()
        to(page, "#trace", 300)
        shot(page, "03-witness-full-raw", "trace replay, full mode at the violation with the raw frame open")
        click(page, page.locator("#inspector [data-itab=attr]"))
        interactions["attribution"] = page.locator("#inspector [data-f=attribution]").inner_text()
        click(page, page.locator("#inspector [data-itab=interp]"))
        click(page, page.locator("#witness [data-trace-tab=gemini-after]"))
        after = state(page)
        interactions["confined"] = after
        to(page, "#trace", 300)
        shot(page, "04-witness-confined", "trace replay, Gemini CLI with --confine-roots: the sibling read rejected")
        click(page, page.locator("#witness [data-trace-tab=claude]"))
        interactions["claude"] = state(page)
        click(page, page.locator("#witness [data-trace-tab=gemini-before]"))

        target = f"#trace=gemini-before:{viol['current']}"
        page.goto(url + target, wait_until="load")
        page.wait_for_timeout(700)
        permalink = state(page)
        interactions["permalink"] = {"opened": target, **permalink}
        page.goto(url, wait_until="load")
        page.wait_for_timeout(500)

        sections = [
            ("#root-cause", "05-mechanism", "protocol mechanism: scope diagrams, host heatmap, mitigations"),
            ("#delegation", "06-delegation", "native delegation and the mid-task boundary change"),
            ("#live", "07-live", "live-model result: monitoring off versus on"),
            ("#diagnostic", "09-diagnostic", "Watchdog diagnostic: accuracy beside coverage"),
            ("#reproduction", "10-reproduction", "independent reproduction and further results"),
            ("#reproduce", "11-reproduce", "reproduce: evidence and script permalinks, steps"),
        ]
        for sel, name, what in sections:
            to(page, sel)
            shot(page, name, what)
            if sel == "#live":
                run = page.locator("#live a[data-run]").first
                if run.count() > 0:
                    click(page, run)
                    page.wait_for_timeout(300)
                    interactions["liveRunOpened"] = page.evaluate(
                        "(() => { const d = document.querySelector(location.hash); return !!(d && d.open); })()")
                    page.evaluate("document.querySelector(location.hash).scrollIntoView({block: 'start', behavior: 'instant'})")
                    page.wait_for_timeout(300)
                    shot(page, "08-live-run", "live-model run drill-down: parent decision, child operations, Watchdog message")

        to(page, "#appendix", 300)
        click(page, page.locator("#appendix details summary").first)
        refuted = page.locator("[data-filter-group=ledger-table] button[data-value=hypothesis_refuted]")
        if refuted.count() > 0:
            click(page, refuted)
            interactions["ledgerRefuted"] = page.locator("[data-filter-count=ledger-table]").inner_text()
        to(page, "#appendix", 300)
        shot(page, "12-appendix-ledger", "appendix: evidence ledger filtered to refuted predictions")
        click(page, page.locator("[data-filter-group=ledger-table] button[data-value=all]"))
        interactions["ledgerAll"] = page.locator("[data-filter-count=ledger-table]").inner_text()
        desktop_scroll = page.evaluate(HSCROLL_JS)
        ctx.close()

        phone_ctx = browser.new_context(viewport={"width": PHONE_W, "height": PHONE_H}, device_scale_factor=2,
                                        is_mobile=True, has_touch=True)
        phone = phone_ctx.new_page()
        watch(phone)
        phone.goto(url, wait_until="load")
        phone.wait_for_timeout(600)
        phone_first = phone.evaluate(FIRST_SCREEN_JS)
        phone_type = phone.evaluate(TYPE_JS)
        phone_scroll = phone.evaluate(HSCROLL_JS)
        shot(phone, "p01-phone-first-screen", "first screen at 390x844")
        for sel, name, what in [("#trace", "p02-phone-witness", "trace replay at 390x844"),
                                ("#live", "p03-phone-live", "live-model result at 390x844"),
                                ("#diagnostic", "p04-phone-diagnostic", "diagnostic at 390x844")]:
            to(phone, sel)
            shot(phone, name, what)
        phone_wide = phone.evaluate(WIDE_JS)
        to(phone, "#appendix", 300)
        phone.evaluate("document.querySelectorAll('#appendix details')[1]?.scrollIntoView({block: 'start', behavior: 'instant'})")
        phone.wait_for_timeout(300)
        shot(phone, "p05-phone-appendix", "appendix tables stacked into labelled rows at 390x844")
        phone_ctx.close()
        browser.close()
        folds = fold_margins(p)

    cpl = [r["cpl"] for r in desktop_type["rows"]]
    sizes = {r["size"] for r in desktop_type["rows"]} | {desktop_type["body"], phone_type["body"]}
    first_n = [int(s.split("/")[0].split()[-1]) for s in interactions["guidedSteps"] if s.startswith("step ")]
    replay_checks = {
        "guidedStartsAtStep1": start["mode"] == "guided" and start["pos"].startswith("step 1 / "),
        "nextAdvancesGuidedPath": first_n == sorted(first_n) and len(set(first_n)) >= 4,
        "guidedEndsOnViolation": guided_end["currentViolation"],
        "boundaryViewChanges": len({t for t in tiles if t is not None}) > 1,
        "previousSteps": interactions["back"] != guided_end["pos"],
        "fullModeShowsEveryFrame": full["mode"] == "full" and full["fullRows"] > len(first_n),
        "nextViolationKey": viol["currentViolation"],
        "rawFrameInspector": interactions["rawShown"],
        "captureSwitch": after["capture"] == "gemini-after" and not after["currentViolation"],
        "permalinkUpdatesHash": viol["hash"].startswith("#trace=gemini-before:"),
        "permalinkOpens": permalink["capture"] == "gemini-before" and permalink["current"] == viol["current"],
    }
    guards = [
        {"id": "h1_bottom_max_200", "passed": first["h1"] is not None and first["h1"]["bottom"] <= 200 and first["heroIsFirstSection"],
         "measured": {"h1Bottom": first["h1"]["bottom"] if first["h1"] else None}},
        {"id": "host_cards_in_first_screen",
         "passed": len(first["cards"]) == 3 and all(c["bottom"] <= first["viewportHeight"] for c in first["cards"]),
         "measured": {"cards": len(first["cards"]), "lowestBottom": max((c["bottom"] for c in first["cards"]), default=None)}},
        {"id": "caveat_in_first_screen", "passed": first["caveat"] is not None and first["caveat"]["bottom"] <= first["viewportHeight"],
         "measured": {"caveatBottom": first["caveat"]["bottom"] if first["caveat"] else None}},
        {"id": "phone_caveat_before_cards",
         "passed": phone_first["h1"] is not None and phone_first["caveat"] is not None and len(phone_first["cards"]) == 3
         and phone_first["caveat"]["bottom"] <= phone_first["viewportHeight"]
         and phone_first["caveat"]["bottom"] <= min(c["top"] for c in phone_first["cards"]),
         "measured": {"h1Bottom": phone_first["h1"]["bottom"] if phone_first["h1"] else None,
                      "caveatBottom": phone_first["caveat"]["bottom"] if phone_first["caveat"] else None,
                      "firstCardTop": min((c["top"] for c in phone_first["cards"]), default=None)}},
        {"id": "first_screen_fold_margin",
         "passed": all(
             not f[v]["missing"] and f[v]["fontsLoaded"] and f[v]["overflow"] == 0 and f[v]["caveatBeforeCards"]
             and f[v]["firstScreenBottom"] <= f[v]["viewportHeight"] for f in folds for v in ("desktop", "phone"))
         and all(f["desktop"]["caveatMargin"] >= CAVEAT_FOLD_MARGIN for f in folds),
         "measured": {"minCaveatMarginPx": CAVEAT_FOLD_MARGIN, "builds": folds}},
        {"id": "no_horizontal_scroll",
         "passed": desktop_scroll["scrollWidth"] <= desktop_scroll["width"] and phone_scroll["scrollWidth"] <= phone_scroll["width"],
         "measured": {"desktop": desktop_scroll, "phone": phone_scroll}},
        {"id": "no_wide_tables_on_phone", "passed": phone_wide["count"] == 0 and phone_wide["scrollWidth"] <= phone_wide["viewport"],
         "measured": {"measured": phone_wide["measured"], "wide": phone_wide["wide"]}},
        {"id": "body_type",
         "passed": all(15 <= s <= 17 for s in sizes) and bool(cpl) and max(cpl) <= 80 and statistics.median(cpl) >= 60,
         "measured": {"bodyPx": desktop_type["body"], "prosePx": sorted(sizes), "paragraphs": len(cpl),
                      "cplMedian": statistics.median(cpl) if cpl else None, "cplMax": max(cpl) if cpl else None,
                      "outside": [r for r in desktop_type["rows"] if not 15 <= r["size"] <= 17 or r["cpl"] > 80][:5]}},
        {"id": "trace_replay", "passed": all(replay_checks.values()), "measured": replay_checks},
        {"id": "no_console_errors", "passed": not errors, "measured": {"errors": len(errors)}},
        {"id": "no_external_requests", "passed": not external, "measured": {"requests": len(external)}},
    ]
    record = {
        "schema": "mcp-watchdog/effective-access-console-lookcheck/v1",
        "html": str(HTML.relative_to(REPO)),
        "htmlSri": sri(HTML),
        "viewport": f"{WIDTH}x{HEIGHT}",
        "phoneViewport": f"{PHONE_W}x{PHONE_H}",
        "browser": f"Google Chrome {version}",
        "mode": "headed" if a.headed else "headless",
        "guards": guards,
        "interactions": interactions,
        "screenshots": shots,
    }
    OUT.write_text(json.dumps(record, indent=2) + "\n")
    ok = all(g["passed"] for g in guards)
    print(json.dumps({"ok": ok, "guards": {g["id"]: g["passed"] for g in guards},
                      "measured": {g["id"]: g["measured"] for g in guards},
                      "errors": errors[:5], "external": external[:5], "video": video}, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
