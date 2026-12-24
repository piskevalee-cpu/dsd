# Mobile web release checklist — DSD dashboard

Audience: mobile QA / frontend engineering. Automated companion: [`tests/mobile_ergonomics.py`](mobile_ergonomics.py); CI smoke gate: [`tests/mobile_e2e.py`](mobile_e2e.py).

## Device / engine matrix

| Profile | Viewport | DPR | Engine | Notes |
| --- | --- | --- | --- | --- |
| iPhone 14 (Safari) | 390×844 | 3 | WebKit | Dynamic Island + home indicator, iOS focus auto-zoom, bfcache |
| Small Android (Pixel 7) | 412×915 | 2.625 | Blink | 48dp guidelines, Android back gesture, soft keyboard resize |
| Narrow phone | 360×740 | 3 | Blink | Worst-case horizontal overflow / toolbar wrap |
| iPad mini | 820×1180 | 2 | WebKit | Tablet split-view / doubled safe-area |

Run every profile with `hasTouch: true`, `isMobile: true` and a mobile UA. Desktop/mouse rules must stay unchanged (`@media (pointer: coarse)` gating).

### WebKit (iOS Safari) vs Blink (Android Chrome) differences to test explicitly

| Area | WebKit / iOS Safari | Blink / Android Chrome |
| --- | --- | --- |
| Zoom guard | `font-size >= 16px` on every input/select/textarea or focus zooms the viewport; never `user-scalable=no` | Same font-size rule less strict, still enforce 16px |
| Dynamic toolbar | `100vh` clips bottom content; use `dvh`, bottom bar uses `env(safe-area-inset-bottom)`; desktop-only header uses `env(safe-area-inset-top)` | Address bar resizes visual viewport; `visualViewport` resize event fires on keyboard open |
| Pull-to-refresh | Native PTR on document; containers need `overscroll-behavior-y: contain` | Same; also Android overscroll glow |
| Edge gestures | Left/right edge swipe triggers Back/Forward; horizontal scrollers must not start at screen edge or use `touch-action: pan-y` | System back gesture from edges; same caution |
| Scroll momentum | `-webkit-overflow-scrolling: touch` + `overscroll-behavior: contain` | Native momentum; scroll chaining blocked by `overscroll-behavior` |
| Touch feedback | No `:hover`; rely on `:active` within 100ms, `-webkit-tap-highlight-color` removed deliberately | Same; `touch-action: manipulation` removes 300ms delay |
| Checkbox rendering | `appearance: none` + `::before` needed for 44px hit box; verify checked checkmark renders | Same; verify `::after` hit overlay on `role="switch"` |
| bfcache | Back/forward restores scroll + form state; test `pageshow` persisted | Same; verify after modal/route transitions |
| Fonts | `font-display: swap`; WOFF2 preferred with OTF fallback | Same |

## 1. Touch targets & thumb ergonomics

- **44×44px minimum** on all visible buttons, links, tabs, switches, selects, inputs and checkbox/radio controls on coarse pointers; ≥8px spacing between adjacent controls.
- Checkboxes and switches keep their compact *visual* size while exposing a 44px+ hit area (`appearance: none` + `::before` square; `::after` inset overlay on `role="switch"`).
- **Thumb-zone**: primary CTA and navigation reachable one-handed; destructive actions separated from primary action rows and tinted.
- **Tap feedback** <100ms via `:active` opacity/transform; no reliance on `:hover` for any control (row actions are `opacity-100` below `lg`).
- **No double-tap zoom**: `touch-action: manipulation` on interactive controls; pinch-to-zoom remains enabled globally.
- Automated checks: `test_touch_targets_min_44`, `test_tap_feedback_and_no_hover_traps`.

## 2. Mobile gestures & scroll mechanics

- **Browser gesture conflicts**: horizontal tab strips, breadcrumbs and file toolbars use `overflow-x-auto` inside padded containers, not full-bleed edge-to-edge swipe surfaces; verify casual vertical drags do not activate horizontal controls or back navigation.
- **Pull-to-refresh safety**: `html { overscroll-behavior-y: contain }`, `.scroll-pane { overscroll-behavior: contain }`, modal/drawer root + backdrop `overscroll-contain`.
- **Scroll locking**: opening Modal or Drawer sets `body` and `main` to `overflow: hidden`; closing restores previous values. Verify no background scroll via touch drag while open.
- **Momentum / chaining**: inner panes scroll independently without chaining to the page; `overscroll-behavior: contain` on every scrollable pane.
- **Accidental gesture prevention**: file long-press dwell requires a deliberate hold; no swipe-to-delete on touch.
- Automated checks: `test_gesture_safety`, `test_modal_scroll_lock`.

## 3. Virtual keyboards & form usability

- **iOS auto-zoom guard**: inputs/selects/textareas compute to ≥16px on coarse pointers (`.input` + global 16px rule).
- **No immediate keyboard pop on load**: login password field is focused only on `(pointer: fine)`; on touch the user taps deliberately so the CTA is not hidden.
- **Contextual keyboards**: `type=password` + `autocomplete=current-password` on login; `inputMode=numeric|decimal` on numeric/CPU/memory fields; `autocomplete=off` on non-personal admin fields.
- **Keyboard obstruction**: verify the focused input and submit button remain within `visualViewport` height when the soft keyboard opens.
- Automated checks: `test_forms_and_keyboard`.

## 4. Viewport, orientation & browser chrome

- **Dynamic viewport units**: app shell `h-dvh`, Login `min-h-dvh`, Modal `max-h-[92dvh]`, sticky panels `calc(100dvh - …)` — zero `100vh` occurrences in built CSS.
- **Safe-area insets**: desktop header `[padding-top:env(safe-area-inset-top)]` (hidden on mobile), bottom tab bar `[padding-bottom:env(safe-area-inset-bottom)]`, modal bottom `[padding-bottom:env(safe-area-inset-bottom)]`, terminal bottom key bar `calc(0.375rem + env(safe-area-inset-bottom))`, upload tray respects bottom inset.
- **Mobile chrome**: no top bar below `lg` on any route; the bottom bar pins the sidebar toggle (`More navigation`) and `Power options` (hold-to-confirm Power off / Reboot / Restart dsd modal); the notification bell moved into the right-side drawer header.
- **Zero horizontal overflow** at 320/360/390/412/820px on all 10 routes and in drawers/modals (`documentElement.scrollWidth <= innerWidth + 1`).
- **Orientation & bfcache**: portrait → landscape → portrait mid-flow keeps zero overflow; `page.go_back()` restores URL and scroll position.
- Automated checks: `test_viewport_no_overflow`, `test_orientation_and_bfcache`.

## 5. Performance & network resilience (mobile throttled baseline)

- Baseline: **4× CPU slowdown, Fast 3G (1.6 Mbps / 150ms RTT)**. Targets: LCP < 2.5s, INP < 200ms, CLS < 0.1.
- Fonts: SF Mono served as WOFF2 (53KB vs 92KB OTF, −43%) with OTF fallback; OTF files stay byte-identical to `site/fonts` for CI; no preload that competes with the critical JS download.
- JS: `OverviewPage` and `LoginPage` eager; heavyweight routes lazy; `.card` `contain: layout style`, `.cv-auto`/`.cv-row` `content-visibility: auto`, `.scroll-pane` `overscroll-behavior: contain`.
- **Slow / flaky networks**: loading `Skeleton`/`Spinner`, `EmptyState` on empty API, no uncaught console/page errors when an API request fails or is aborted; offline retry restores data.
- Automated checks: `test_throttled_core_web_vitals`, `test_flaky_network_recovery`.

## Sign-off command

```sh
# Live dsd binary on :18440 (see .github/workflows/ci.yml)
DSD_BASE_URL=http://127.0.0.1:18440 python3 tests/mobile_ergonomics.py
python3 tests/mobile_e2e.py
```
