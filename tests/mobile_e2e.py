#!/usr/bin/env python3
"""Mobile-viewport e2e checks for the DSD dashboard.

Runs against a live dsd binary (local or CI). Verifies, at phone/tablet
viewports:
  1. no horizontal page overflow on any route (doc scrollWidth <= viewport),
  2. the bundled "SF Mono" webfont actually loads (dashboard ships it),
  3. on touch viewports, text inputs compute to >= 16px (prevents iOS
     Safari focus auto-zoom, which made the page appear scaled/broken),
  4. the mobile sidebar opens from a tap and navigation works.
  5. the mobile bottom tab bar navigates (incl. "More" -> full drawer),
     the Docker Hub filters start collapsed behind their toggle, the
     Overview history tabs swap charts on phones, and pull-to-refresh
     (touch drag down at the top) reloads the page.

Env: DSD_BASE_URL (default http://127.0.0.1:18440),
     MOBILE_SHOT_DIR (default ./mobile-shots)
Exit code 0 = all checks passed.
"""
import json
import os
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

BASE = os.environ.get("DSD_BASE_URL", "http://127.0.0.1:18440")
SHOTS = os.environ.get("MOBILE_SHOT_DIR", "mobile-shots")
ROUTES = ["/", "/containers", "/appstore", "/updates", "/tailscale",
          "/infrastructure", "/terminal", "/alerts", "/users", "/settings"]

failures = []


def check(desc, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + desc + (f"  ({detail})" if detail else ""))
    if not ok:
        failures.append(desc)


def api_cookie():
    """Create the first-run admin via /api/auth/setup and return the session cookie."""
    body = json.dumps({"username": "admin", "password": "testpass123"}).encode()
    req = urllib.request.Request(BASE + "/api/auth/setup", data=body,
                                 headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            set_cookie = r.headers.get("Set-Cookie", "")
    except Exception:
        # setup already done: log in instead
        req = urllib.request.Request(BASE + "/api/auth/login", data=body,
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as r:
            set_cookie = r.headers.get("Set-Cookie", "")
    for part in set_cookie.split(";"):
        part = part.strip()
        if part.startswith("dsd_session="):
            return part.split("=", 1)[1]
    raise RuntimeError("no dsd_session cookie in response")


OVERFLOW_JS = """() => {
  const vw = window.innerWidth;
  const de = document.documentElement;
  const main = document.querySelector('main');
  return { vw, docSW: de.scrollWidth, bodySW: document.body.scrollWidth,
           hOverflow: de.scrollWidth > vw + 1 || document.body.scrollWidth > vw + 1,
           mainScrollH: main ? main.scrollHeight : null,
           mainClientH: main ? main.clientHeight : null };
}"""


def check_tailscale_visibility(pg, label):
    requests = []

    def status(route):
        requests.append(route.request.url)
        route.fulfill(json={"installed": False, "backend_state": "NotInstalled", "peers": []})

    pg.route("**/api/tailscale/status", status)
    pg.clock.install()
    pg.goto(BASE + "/settings")
    toggle = pg.get_by_role("switch", name="Show Tailscale")
    nav = pg.locator('aside a[href="/tailscale"]')
    check(f"{label} Tailscale visible by default", toggle.is_checked() and nav.count() == 1)
    toggle.click()
    check(f"{label} sidebar updates immediately", nav.count() == 0)
    pg.goto(BASE + "/", wait_until="networkidle")
    stats = pg.get_by_role("region", name="Quick stats")
    stats.wait_for()
    pg.clock.fast_forward(16000)
    check(f"{label} hidden after reload", pg.locator('a[href="/tailscale"]').count() == 0
          and stats.locator("a").count() == 3)
    check(f"{label} no hidden status requests", len(requests) == 1)

    pg.goto(BASE + "/tailscale", wait_until="networkidle")
    check(f"{label} direct access still loads status", len(requests) >= 2 and nav.count() == 0)
    pg.goto(BASE + "/settings")
    with pg.expect_request("**/api/tailscale/status"):
        toggle.click()
    pg.goto(BASE + "/")
    # The install banner is desktop-only (hidden on phones), so only
    # require it to be attached to the DOM, not visible.
    pg.get_by_text("Tailscale not installed", exact=True).wait_for(state="attached")
    check(f"{label} Tailscale restored", nav.count() == 1 and stats.get_by_text("Tailnet peers").is_visible())
    with pg.expect_request("**/api/tailscale/status"):
        pg.clock.fast_forward(16000)


def main():
    os.makedirs(SHOTS, exist_ok=True)
    cookie = {"name": "dsd_session", "value": api_cookie(), "domain": "127.0.0.1",
              "path": "/", "expires": time.time() + 86400, "sameSite": "Lax"}
    if "127.0.0.1" not in BASE:
        cookie["domain"] = BASE.split("//", 1)[1].split(":")[0].split("/")[0]

    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])
        viewports = [
            ("iphone390", dict(viewport={"width": 390, "height": 844}, is_mobile=True,
                               has_touch=True, device_scale_factor=2)),
            ("small360", dict(viewport={"width": 360, "height": 740}, is_mobile=True,
                              has_touch=True, device_scale_factor=2)),
            ("ipad820", dict(viewport={"width": 820, "height": 1180}, is_mobile=True,
                             has_touch=True, device_scale_factor=2)),
        ]
        for label, kw in viewports:
            ctx = browser.new_context(**kw)
            ctx.add_cookies([cookie])
            # auth_mode=always requires the per-tab unlock flag (see AuthContext)
            ctx.add_init_script("sessionStorage.setItem('dsd.unlocked','1')")
            pg = ctx.new_page()
            for route in ROUTES:
                pg.goto(BASE + route, wait_until="networkidle", timeout=30000)
                pg.wait_for_timeout(900)
                m = pg.evaluate(OVERFLOW_JS)
                name = "overview" if route == "/" else route.strip("/")
                pg.screenshot(path=os.path.join(SHOTS, f"{label}-{name}.png"))
                check(f"{label} {route} no horizontal overflow", not m["hOverflow"],
                      f"vw={m['vw']} docSW={m['docSW']} bodySW={m['bodySW']}")
                print(f"scrollH {label} {route}: main {m['mainScrollH']}/{m['mainClientH']}")
            if label == "iphone390":
                # sidebar tap-drive + navigation
                pg.goto(BASE + "/", wait_until="networkidle", timeout=30000)
                pg.wait_for_timeout(900)
                check("iphone390 top bar hidden", not pg.locator("header").is_visible())
                check("iphone390 Power not pinned on Monitor tab",
                      pg.get_by_role("button", name="Power options").count() == 0)
                pg.goto(BASE + "/settings", wait_until="networkidle", timeout=30000)
                pg.wait_for_timeout(600)
                admin_bar = pg.get_by_role("navigation", name="Primary — Admin")
                check("iphone390 Power in Admin bottom bar",
                      admin_bar.get_by_role("button", name="Power options").is_visible())
                admin_bar.get_by_role("button", name="Power options").tap()
                check("iphone390 Power opens power options dialog",
                      pg.get_by_role("dialog", name="Power").is_visible())
                pg.keyboard.press("Escape")
                pg.goto(BASE + "/", wait_until="networkidle", timeout=30000)
                pg.wait_for_timeout(600)
                pg.get_by_role("button", name="More navigation").tap()
                pg.wait_for_timeout(500)
                rect = pg.evaluate("(() => { const r = document.querySelector('aside').getBoundingClientRect(); return { right: r.right, vw: window.innerWidth }; })()")
                check("iphone390 sidebar opens on tap (from right)", abs(rect["right"] - rect["vw"]) <= 1, f"aside.right={rect['right']} vw={rect['vw']}")
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-sidebar-open.png"))
                pg.tap("text=Containers & Stacks")
                pg.wait_for_timeout(1200)
                check("iphone390 nav tap reaches /containers", pg.url.rstrip("/").endswith("/containers"), pg.url)

                # --- Bottom tab bar: primary destinations without the drawer
                bottom_nav = pg.get_by_role("navigation", name="Primary")
                check("iphone390 bottom tab bar visible", bottom_nav.is_visible())
                bottom_nav.get_by_role("link", name="Docker Hub").tap()
                pg.wait_for_timeout(1500)
                check("iphone390 bottom tab reaches /appstore", pg.url.rstrip("/").endswith("/appstore"), pg.url)
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-bottomnav-appstore.png"))

                # Docker Hub filters start collapsed on phones, toggle reveals them
                databases_chip = pg.get_by_role("button", name="Databases", exact=True)
                check("iphone390 Docker Hub categories collapsed by default", not databases_chip.is_visible())
                pg.get_by_role("button", name="Filters").tap()
                pg.wait_for_timeout(400)
                check("iphone390 Filters toggle reveals categories", databases_chip.is_visible())
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-appstore-filters-open.png"))

                # --- Overview: mobile chart tab swaps CPU chart for Network chart
                bottom_nav.get_by_role("link", name="Overview").tap()
                pg.wait_for_timeout(1500)
                cpu_heading = pg.get_by_role("heading", name="CPU & Memory")
                pg.get_by_role("tab", name="Network").tap()
                pg.wait_for_timeout(600)
                check("iphone390 history tab hides CPU chart on phone", not cpu_heading.is_visible())
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-overview-network-chart.png"))
                pg.get_by_role("tab", name="CPU & Memory").tap()
                pg.wait_for_timeout(400)

                # --- Pull-to-refresh: touch drag down while at the top reloads
                pg.evaluate("window.scrollTo(0, 0)")
                main_el = pg.locator("main")
                main_el.evaluate("el => { el.scrollTop = 0; }")
                pg.evaluate("window.__ptr_marker = 1")
                cdp = pg.context.new_cdp_session(pg)

                def touch(typ, x, y):
                    pts = [] if typ == "touchEnd" else [{"x": x, "y": y, "id": 1}]
                    cdp.send("Input.dispatchTouchEvent", {"type": typ, "touchPoints": pts})

                touch("touchStart", 195, 320)
                for dy in range(330, 441, 22):
                    touch("touchMove", 195, dy)
                    pg.wait_for_timeout(40)
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-pull-to-refresh.png"))
                touch("touchEnd", 195, 440)
                pg.wait_for_load_state("networkidle", timeout=30000)
                pg.wait_for_timeout(1200)
                marker = pg.evaluate("window.__ptr_marker")
                check("iphone390 pull-to-refresh reloads page", marker is None, f"marker={marker}")
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-after-pull-refresh.png"))

                # --- Bottom bar swipe: left drag slides to the next category,
                #     More stays pinned; banner is desktop-only on phones
                check("iphone390 Tailscale install banner hidden on phone",
                      not pg.get_by_text("Tailscale not installed", exact=True).is_visible())
                check("iphone390 bottom bar starts on Monitor",
                      pg.get_by_role("navigation", name="Primary — Monitor").is_visible())
                touch("touchStart", 300, 816)
                for x in (250, 200, 150, 100, 60):
                    touch("touchMove", x, 816)
                    pg.wait_for_timeout(40)
                touch("touchEnd", 60, 816)
                pg.wait_for_timeout(600)
                system_bar = pg.get_by_role("navigation", name="Primary — System")
                check("iphone390 swipe left slides bottom bar to System",
                      system_bar.get_by_role("link", name="Terminal").is_visible())
                check("iphone390 More stays pinned after swipe",
                      pg.get_by_role("button", name="More navigation").is_visible())
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-bottomnav-system.png"))
                system_bar.get_by_role("link", name="Alerts").tap()
                pg.wait_for_timeout(1200)
                check("iphone390 swiped bar item tap reaches /alerts", pg.url.rstrip("/").endswith("/alerts"), pg.url)
                pg.get_by_role("button", name="More navigation").tap()
                pg.wait_for_timeout(500)
                pg.tap("text=Overview")
                pg.wait_for_timeout(1200)

                # --- "More" tab opens the full drawer; every route stays reachable
                pg.get_by_role("button", name="More navigation").tap()
                pg.wait_for_timeout(500)
                rect = pg.evaluate("(() => { const r = document.querySelector('aside').getBoundingClientRect(); return { right: r.right, vw: window.innerWidth }; })()")
                check("iphone390 More opens full navigation drawer (from right)", abs(rect["right"] - rect["vw"]) <= 1, f"aside.right={rect['right']} vw={rect['vw']}")
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-more-drawer.png"))
                pg.tap("text=Terminal")
                pg.wait_for_timeout(1200)
                check("iphone390 drawer reaches /terminal", pg.url.rstrip("/").endswith("/terminal"), pg.url)

                # --- Bottom bar also lives on full-height pages (Terminal/Files)
                pg.wait_for_timeout(800)
                check("iphone390 bottom bar visible on /terminal",
                      pg.get_by_role("navigation", name="Primary — System").is_visible())
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-terminal-bottombar.png"))
                kb_box = pg.locator('[aria-label="Terminal virtual keys"]').bounding_box()
                check("iphone390 terminal virtual keys are a single row", kb_box is not None and kb_box["height"] <= 60, str(kb_box))
                pg.get_by_role("navigation", name="Primary — System").get_by_role("link", name="Files").tap()
                pg.wait_for_timeout(1500)
                check("iphone390 bottom bar Files tap reaches /files", pg.url.rstrip("/").endswith("/files"), pg.url)
                check("iphone390 bottom bar visible on /files",
                      pg.get_by_role("navigation", name="Primary — System").is_visible())
                pg.screenshot(path=os.path.join(SHOTS, "iphone390-files-bottombar.png"))

                # Long-press-and-drag multi-select on Files, then Cut -> Paste-visible
                rows = pg.locator("[data-file-path]")
                row_count = rows.count()
                check("iphone390 files list has rows to select", row_count >= 2, f"rows={row_count}")
                if row_count >= 2:
                    def center(box):
                        return (box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)

                    x0, y0 = center(rows.nth(0).bounding_box())
                    x_last, y_last = center(rows.nth(row_count - 1).bounding_box())
                    touch("touchStart", x0, y0)
                    pg.wait_for_timeout(700)  # long-press activates drag-select
                    touch("touchMove", x_last, y_last)
                    pg.wait_for_timeout(300)
                    pg.screenshot(path=os.path.join(SHOTS, "iphone390-files-touch-select.png"))
                    touch("touchEnd", x_last, y_last)
                    pg.wait_for_timeout(600)
                    check(f"iphone390 long-press drag selects {row_count} items",
                          pg.locator(f"text={row_count} selected").is_visible())
                    cut_btn = pg.get_by_role("button", name="Cut", exact=True)
                    check("iphone390 Cut action visible for selection", cut_btn.is_visible())
                    cut_btn.tap()
                    pg.wait_for_timeout(500)
                    check("iphone390 Paste appears after Cut",
                          pg.get_by_role("button", name="Paste").is_visible())
                    pg.screenshot(path=os.path.join(SHOTS, "iphone390-files-after-cut.png"))

                pg.get_by_role("button", name="More navigation").tap()
                pg.wait_for_timeout(500)
                pg.tap("text=Overview")
                pg.wait_for_timeout(1200)

                check_tailscale_visibility(pg, label)
            ctx.close()

        # touch input font-size (iOS zoom guard) — fresh context shows the login page
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        pg = ctx.new_page()
        pg.goto(BASE + "/", wait_until="networkidle", timeout=30000)
        pg.wait_for_timeout(900)
        fs = pg.evaluate("""() => {
          const el = document.querySelector('#login-password') || document.querySelector('input');
          return el ? parseFloat(getComputedStyle(el).fontSize) : null;
        }""")
        check("touch input font-size >= 16px (no iOS focus zoom)", fs is not None and fs >= 16, f"fontSize={fs}px")
        pg.screenshot(path=os.path.join(SHOTS, "mobile-login.png"))

        # bundled SF Mono actually loads in the dashboard
        loaded = pg.evaluate("""async () => {
          const faces = await document.fonts.load('500 13px "SF Mono"');
          return { n: faces.length, check: document.fonts.check('500 13px "SF Mono"') };
        }""")
        check('dashboard loads bundled "SF Mono"', loaded["n"] >= 1 and loaded["check"], str(loaded))
        ctx.close()

        # desktop overview shot (source material for the site's iPad image)
        ctx = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=2)
        ctx.add_cookies([cookie])
        ctx.add_init_script("sessionStorage.setItem('dsd.unlocked','1')")
        pg = ctx.new_page()
        pg.goto(BASE + "/", wait_until="networkidle", timeout=30000)
        pg.wait_for_timeout(2000)
        pg.screenshot(path=os.path.join(SHOTS, "desktop-overview.png"))
        check_tailscale_visibility(pg, "desktop")
        ctx.close()
        browser.close()

    print(f"\n{len(failures)} failure(s)" if failures else "\nALL MOBILE CHECKS PASSED")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
