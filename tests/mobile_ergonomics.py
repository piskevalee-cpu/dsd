#!/usr/bin/env python3
"""Cross-browser mobile quality & touch-ergonomics suite for DSD.

Covers the release checklist in tests/mobile_release_checklist.md across
Blink (Chromium / Android Chrome UA) and WebKit (iOS Safari UA) with explicit
mobile device profiles, touch-only actions and web-first assertions.

Env:
  DSD_BASE_URL     default http://127.0.0.1:18440
  MOBILE_BROWSERS  comma-separated subset of chromium,webkit (default both)
  MOBILE_SHOT_DIR  default ./mobile-ergonomics-shots
Exit code 0 = all checks passed (missing browser engine is reported as skipped).
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.request
from dataclasses import dataclass

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

BASE = os.environ.get("DSD_BASE_URL", "http://127.0.0.1:18440")
SHOTS = os.environ.get("MOBILE_SHOT_DIR", "mobile-ergonomics-shots")
ENGINES = [e.strip() for e in os.environ.get("MOBILE_BROWSERS", "chromium,webkit").split(",") if e.strip()]
ROUTES = ["/", "/containers", "/appstore", "/updates", "/tailscale",
          "/infrastructure", "/terminal", "/alerts", "/users", "/settings"]

IPHONE_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
             "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1")
PIXEL_UA = ("Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
IPAD_UA = ("Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
           "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1")


@dataclass(frozen=True)
class Profile:
    name: str
    width: int
    height: int
    dpr: float
    ua: str
    engine: str  # "chromium" (Blink) or "webkit" (WebKit)


PROFILES = [
    Profile("iphone390-safari", 390, 844, 2, IPHONE_UA, "webkit"),
    Profile("iphone390-blink", 390, 844, 2, IPHONE_UA, "chromium"),
    Profile("pixel412-chrome", 412, 915, 2.625, PIXEL_UA, "chromium"),
    Profile("small360-chrome", 360, 740, 3, PIXEL_UA, "chromium"),
    Profile("ipad820-safari", 820, 1180, 2, IPAD_UA, "webkit"),
]

failures: list[str] = []


def check(desc: str, ok: bool, detail: str = "") -> None:
    print(("ok   " if ok else "FAIL ") + desc + (f"  ({detail})" if detail else ""))
    if not ok:
        failures.append(desc)


def api_cookie() -> str:
    """Authenticate once (first-run setup or login) and return the session token."""
    body = json.dumps({"username": "admin", "password": "testpass123"}).encode()
    for endpoint in ("/api/auth/setup", "/api/auth/login"):
        req = urllib.request.Request(BASE + endpoint, data=body,
                                     headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                set_cookie = r.headers.get("Set-Cookie", "")
        except Exception:
            continue
        for part in set_cookie.split(";"):
            part = part.strip()
            if part.startswith("dsd_session="):
                return part.split("=", 1)[1]
    raise RuntimeError("could not obtain dsd_session cookie")


# ---------------------------------------------------------------------------
# Resilience-friendly DOM audits (no brittle class/XPath selectors)
# ---------------------------------------------------------------------------

TARGET_AUDIT_JS = """() => {
  const vw = window.innerWidth;
  const de = document.documentElement;
  const overflow = de.scrollWidth > vw + 1 || document.body.scrollWidth > vw + 1;
  const sel = 'button, a[href], [role="button"], [role="tab"], [role="switch"], input:not([type="hidden"]), select, textarea';
  const small = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none') continue;
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > vw) continue;
    // Switches and custom checkboxes expose an expanded hit area via ::after / 44px box
    const after = getComputedStyle(el, '::after');
    const extra = after.content !== 'none' && after.position === 'absolute' && after.insetBlockStart?.startsWith('-')
      ? Math.abs(parseFloat(after.insetBlockStart)) * 2 : 0;
    const w = r.width + extra, h = r.height + extra;
    if (w < 44 || h < 44) {
      small.push((el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.tagName)
        .trim().replace(/\\s+/g, ' ').slice(0, 40) + ` ${Math.round(w)}x${Math.round(h)}`);
    }
  }
  const inputs = [...document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea')];
  const smallFontInputs = inputs.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
    .map((el) => el.getAttribute('aria-label') || el.id || el.type);
  return { vw, docSW: de.scrollWidth, overflow, small: small.slice(0, 10), smallFontInputs };
}"""

SCROLL_SAFETY_JS = """() => {
  const htmlOverscroll = getComputedStyle(document.documentElement).overscrollBehaviorY;
  const panes = [...document.querySelectorAll('main, aside nav, [role="dialog"]')];
  const badPanes = panes.filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) &&
    getComputedStyle(el).overscrollBehaviorY !== 'contain').length;
  const vp = document.querySelector('meta[name="viewport"]')?.content || '';
  return { htmlOverscroll, badPanes, zoomAllowed: !/user-scalable\\s*=\\s*no|maximum-scale\\s*=\\s*1/.test(vp),
           safeAreaTop: getComputedStyle(document.querySelector('header') || document.body).paddingTop };
}"""


def swipe(page: Page, x1: float, y1: float, x2: float, y2: float, steps: int = 8) -> None:
    """Deliberate touchscreen swipe (deliberately exceeds casual-scroll threshold)."""
    cdp = getattr(page.context, "new_cdp_session", None)
    if cdp:
        client = cdp(page)
        client.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x1, "y": y1}]})
        for i in range(1, steps + 1):
            t = i / steps
            client.send("Input.dispatchTouchEvent", {"type": "touchMove",
                                                     "touchPoints": [{"x": x1 + (x2 - x1) * t, "y": y1 + (y2 - y1) * t}]})
        client.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        client.detach()
        return
    # WebKit: synthesize TouchEvent (Playwright WebKit has no touchscreen swipe API)
    page.evaluate("""([x1, y1, x2, y2, steps]) => {
      const target = document.elementFromPoint(x1, y1) || document.body;
      const touch = (x, y) => new Touch({ identifier: 1, target, clientX: x, clientY: y });
      target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [touch(x1, y1)], targetTouches: [touch(x1, y1)] }));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t;
        target.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [touch(x, y)], targetTouches: [touch(x, y)] }));
      }
      target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [] }));
    }""", [x1, y1, x2, y2, steps])


def open_nav(page: Page) -> None:
    page.get_by_role("button", name="More navigation").tap()
    expect(page.get_by_role("button", name="Close navigation")).to_be_visible()


def new_context(browser: Browser, profile: Profile, cookie: dict) -> BrowserContext:
    ctx = browser.new_context(
        viewport={"width": profile.width, "height": profile.height},
        device_scale_factor=profile.dpr,
        is_mobile=True,
        has_touch=True,
        user_agent=profile.ua,
        locale="en-US",
    )
    ctx.add_cookies([cookie])
    ctx.add_init_script("sessionStorage.setItem('dsd.unlocked','1')")
    return ctx


# ---------------------------------------------------------------------------
# 1. Touch targets & gestures
# ---------------------------------------------------------------------------

def test_touch_targets_and_tap_feedback(page: Page, p: Profile) -> None:
    tag = f"{p.name}"
    for route in ROUTES:
        page.goto(BASE + route, wait_until="domcontentloaded")
        expect(page.locator("main")).to_be_visible()
        expect(page.locator("header")).to_be_hidden()
        expect(page.get_by_role("button", name="Power options")).to_be_visible()
        expect(page.locator('[aria-label="More navigation"]')).to_be_visible()
        a = page.evaluate(TARGET_AUDIT_JS)
        check(f"{tag} {route} no horizontal overflow", not a["overflow"], f"docSW={a['docSW']} vw={a['vw']}")
        check(f"{tag} {route} all targets >=44px", len(a["small"]) == 0, ", ".join(a["small"]))
        check(f"{tag} {route} inputs >=16px", len(a["smallFontInputs"]) == 0, ", ".join(a["smallFontInputs"]))

    # Tap-driven navigation (no mouse click), web-first assertions
    page.goto(BASE + "/", wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Overview")).to_be_visible()
    page.get_by_role("button", name="Power options").tap()
    expect(page.get_by_role("dialog", name="Power")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.get_by_role("dialog", name="Power")).to_have_count(0)
    open_nav(page)
    expect(page.locator("aside")).to_be_visible()
    bell = page.locator("aside").get_by_role("button", name=re.compile("notifications"))
    if bell.count():
        expect(bell.first).to_be_visible()
    page.screenshot(path=os.path.join(SHOTS, f"{p.name}-sidebar.png"))
    page.get_by_role("link", name="Containers & Stacks").tap()
    expect(page).to_have_url(re.compile(r"/containers/?$"))
    expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible()

    # Row actions must be visible without hover on coarse pointers
    first_action = page.locator("main button[aria-label]").first
    expect(first_action).to_be_visible()
    opacity = page.evaluate("(el) => parseFloat(getComputedStyle(el).opacity)", first_action.element_handle())
    check(f"{tag} row actions not hover-gated", opacity >= 0.9, f"opacity={opacity}")
    touch_action = page.evaluate("(el) => getComputedStyle(el).touchAction", first_action.element_handle())
    check(f"{tag} touch-action manipulation on controls", touch_action == "manipulation", touch_action)

    # Deliberate horizontal swipe on the tab strip must not cause page overflow
    tabs = page.get_by_role("tablist").first
    box = tabs.bounding_box()
    if box:
        swipe(page, box["x"] + box["width"] - 24, box["y"] + box["height"] / 2,
              box["x"] + 24, box["y"] + box["height"] / 2)
        expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible()
        a = page.evaluate(TARGET_AUDIT_JS)
        check(f"{tag} horizontal swipe keeps page stable", not a["overflow"])


def test_gesture_safety_and_scroll_lock(page: Page, p: Profile) -> None:
    tag = f"{p.name}"
    page.goto(BASE + "/", wait_until="domcontentloaded")
    s = page.evaluate(SCROLL_SAFETY_JS)
    check(f"{tag} pinch-to-zoom allowed", s["zoomAllowed"])
    check(f"{tag} root overscroll contained", s["htmlOverscroll"] in ("contain", "none"), s["htmlOverscroll"])
    check(f"{tag} scroll panes contained", s["badPanes"] == 0, f"bad={s['badPanes']}")

    # Open Power modal via tap; background main must be scroll-locked
    open_nav(page)
    page.locator("aside").get_by_role("button", name="Power").tap()
    dlg = page.get_by_role("dialog")
    expect(dlg).to_be_visible()
    locked = page.evaluate("() => ({ body: getComputedStyle(document.body).overflow, main: getComputedStyle(document.querySelector('main')).overflowY })")
    check(f"{tag} modal locks background scroll", locked["body"] == "hidden" and locked["main"] == "hidden", str(locked))
    page.screenshot(path=os.path.join(SHOTS, f"{p.name}-modal.png"))
    page.keyboard.press("Escape")
    expect(dlg).to_have_count(0)
    restored = page.evaluate("() => getComputedStyle(document.querySelector('main')).overflowY")
    check(f"{tag} closing modal restores scroll", restored != "hidden", restored)


# ---------------------------------------------------------------------------
# 2. Forms & keyboards
# ---------------------------------------------------------------------------

def test_forms_and_keyboard(page: Page, p: Profile) -> None:
    tag = f"{p.name}"
    ctx = page.context
    anon = ctx.new_page()
    anon.goto(BASE + "/", wait_until="domcontentloaded")
    pwd = anon.get_by_label("Password")
    expect(pwd).to_be_visible()
    font = anon.evaluate("(el) => parseFloat(getComputedStyle(el).fontSize)", pwd.element_handle())
    check(f"{tag} password input >=16px (no iOS auto-zoom)", font >= 16, f"{font}px")
    check(f"{tag} password autocomplete", pwd.get_attribute("autocomplete") == "current-password")
    focused = anon.evaluate("() => document.activeElement?.id || ''")
    check(f"{tag} no keyboard pop on touch load", focused != "login-password", focused)
    # Show/hide password toggle must be tappable (>=44px)
    toggle = anon.get_by_role("button", name="Show password")
    expect(toggle).to_be_visible()
    tb = toggle.bounding_box()
    check(f"{tag} password visibility toggle >=44px", bool(tb and tb["width"] >= 44 and tb["height"] >= 44), str(tb))
    anon.screenshot(path=os.path.join(SHOTS, f"{p.name}-login.png"))
    anon.close()

    # Contextual keyboard attributes on numeric inputs (e.g. alerts thresholds)
    page.goto(BASE + "/settings", wait_until="domcontentloaded")
    a = page.evaluate(TARGET_AUDIT_JS)
    check(f"{tag} settings inputs >=16px", len(a["smallFontInputs"]) == 0, ", ".join(a["smallFontInputs"]))


# ---------------------------------------------------------------------------
# 3. Viewport, orientation & bfcache
# ---------------------------------------------------------------------------

def test_orientation_and_bfcache(page: Page, p: Profile) -> None:
    tag = f"{p.name}"
    page.goto(BASE + "/containers", wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible()
    page.set_viewport_size({"width": p.height, "height": p.width})
    a = page.evaluate(TARGET_AUDIT_JS)
    check(f"{tag} landscape no horizontal overflow", not a["overflow"], f"docSW={a['docSW']} vw={a['vw']}")
    page.set_viewport_size({"width": p.width, "height": p.height})
    page.evaluate("() => document.querySelector('main').scrollTop = 240")
    page.goto(BASE + "/", wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Overview")).to_be_visible()
    page.go_back(wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible()
    page.wait_for_function("() => document.querySelector('main')?.scrollTop > 0", timeout=5000)
    check(f"{tag} back restores scroll position", page.evaluate("() => document.querySelector('main').scrollTop > 0"))


# ---------------------------------------------------------------------------
# 4. Performance & network resilience (Chromium CDP)
# ---------------------------------------------------------------------------

VITALS_INIT = """() => {
  window.__vitals = { lcp: 0, cls: 0, fcp: 0 };
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__vitals.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__vitals.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__vitals.fcp = e.startTime; }).observe({ type: 'paint', buffered: true });
  } catch {}
}"""


def test_throttled_vitals(browser: Browser, cookie: dict) -> None:
    ctx = new_context(browser, PROFILES[1], cookie)  # 390x844 Blink
    ctx.add_init_script(VITALS_INIT)
    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
    cdp.send("Network.enable")
    cdp.send("Network.emulateNetworkConditions", {
        "offline": False, "latency": 150,
        "downloadThroughput": 1.6 * 1024 * 1024 / 8, "uploadThroughput": 750 * 1024 / 8,
    })
    page.goto(BASE + "/containers", wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible(timeout=15000)
    page.wait_for_function("() => window.__vitals.lcp > 0", timeout=10000)
    v = page.evaluate("() => window.__vitals")
    check("4x CPU + Fast 3G LCP < 2500ms", v["lcp"] < 2500, f"{round(v['lcp'])}ms")
    check("4x CPU + Fast 3G CLS < 0.1", v["cls"] < 0.1, f"{v['cls']:.4f}")
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 1})
    cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 0,
                                                  "downloadThroughput": -1, "uploadThroughput": -1})
    ctx.close()


def test_flaky_network_recovery(page: Page, p: Profile) -> None:
    tag = f"{p.name}"
    errors: list[str] = []
    on_pageerror = lambda err: errors.append(str(err))
    page.on("pageerror", on_pageerror)
    page.route("**/api/containers", lambda route: route.abort())
    page.goto(BASE + "/containers", wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible()
    check(f"{tag} shell survives failed API", len(errors) == 0, "; ".join(errors[:3]))
    page.unroute("**/api/containers")
    page.reload(wait_until="domcontentloaded")
    expect(page.get_by_role("heading", name="Containers & Stacks")).to_be_visible()
    check(f"{tag} retry after network recovery", len(errors) == 0, "; ".join(errors[:3]))
    page.remove_listener("pageerror", on_pageerror)


def main() -> int:
    os.makedirs(SHOTS, exist_ok=True)
    cookie_val = api_cookie()
    host = BASE.split("//", 1)[1].split(":")[0].split("/")[0]

    with sync_playwright() as p:
        available = {}
        for engine in ENGINES:
            try:
                browser = getattr(p, engine).launch(args=["--no-sandbox", "--disable-dev-shm-usage"] if engine == "chromium" else [])
                available[engine] = browser
            except Exception as exc:
                print(f"SKIP {engine}: browser unavailable ({str(exc).splitlines()[0]})")

        for profile in PROFILES:
            browser = available.get(profile.engine)
            if browser is None or profile.engine not in ENGINES:
                continue
            cookie = {"name": "dsd_session", "value": cookie_val, "domain": host,
                      "path": "/", "expires": time.time() + 86400, "sameSite": "Lax"}
            ctx = new_context(browser, profile, cookie)
            page = ctx.new_page()
            test_touch_targets_and_tap_feedback(page, profile)
            test_gesture_safety_and_scroll_lock(page, profile)
            test_forms_and_keyboard(page, profile)
            test_orientation_and_bfcache(page, profile)
            test_flaky_network_recovery(page, profile)
            ctx.close()
            print(f"-- {profile.name} done --")

        if "chromium" in available:
            cookie = {"name": "dsd_session", "value": cookie_val, "domain": host,
                      "path": "/", "expires": time.time() + 86400, "sameSite": "Lax"}
            test_throttled_vitals(available["chromium"], cookie)
        for browser in available.values():
            browser.close()

    print(f"\n{len(failures)} failure(s)" if failures else "\nALL MOBILE ERGONOMICS CHECKS PASSED")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
