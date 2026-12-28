"""Render and check public showcase at real project-site paths."""
import argparse
import functools
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument("--site", type=Path, required=True)
parser.add_argument("--shots", type=Path, required=True)
args = parser.parse_args()
args.shots.mkdir(parents=True, exist_ok=True)
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(args.site))
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{server.server_port}/"
routes = ["", "get-started/", "investigations/catalog-integrity/",
          "investigations/effective-access/", "fleet-doctor/", "docs/"]
with sync_playwright() as p:
    for browser_name in ("chromium", "firefox"):
        browser = getattr(p, browser_name).launch()
        for width, height in [(1440, 900), (1280, 720), (390, 844), (320, 720)]:
            page = browser.new_page(viewport={"width": width, "height": height},
                                    reduced_motion="reduce")
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            for route in routes:
                response = page.goto(base + route)
                assert response.status == 200, route
                assert page.locator("h1").count() == 1, route
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), (browser_name, width, route)
                if not route:
                    assert page.get_by_text("Open VSX downloads", exact=True).is_visible()
                    assert page.locator(".download strong").bounding_box()["y"] < height + 160
                assert not errors, errors
                page.screenshot(path=str(args.shots / f"{browser_name}-{width}-{route.replace('/', '-').strip('-') or 'home'}.png"), full_page=True)
            page.goto(base + "#trace")
            page.wait_for_url("**/investigations/effective-access/report.html#trace")
            assert page.locator(".guide-list[hidden]").count() > 0
            assert page.locator(".guide-list[hidden]").evaluate_all(
                "(els) => els.every(el => getComputedStyle(el).display === 'none')")
            page.goto(base + "#run-C1-release-proceeds-3")
            page.wait_for_url("**/report.html#run-C1-release-proceeds-3")
            assert page.locator("#run-C1-release-proceeds-3").count() == 1
            page.close()
        browser.close()
server.shutdown()
print("Public site browser and legacy replay checks passed.")
