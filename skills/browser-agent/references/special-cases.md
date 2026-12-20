# Special cases

## Login walls, CAPTCHA and verification

Call `request_human_login` early and once when a page blocks you with a login wall, QR
scan, 2FA/OAuth consent, CAPTCHA, slider/拼图 or an access-restricted page.

- If the page shows an in-page login overlay with one obvious close control, you may try
  dismissing it once. If it will not close, or it is a forced login / CAPTCHA / QR / slider,
  call `request_human_login` immediately.
- Do not call `browser_goto` repeatedly on the same URL to retry a wall you cannot pass.
- If the call returns `resumed`, run `browser_snapshot` again for fresh `ref`s and continue
  in the same session. If it returns `suspended_for_later`, finish the report with what you
  have and state what is missing.

## Local / LAN addresses

If the objective points at a local or LAN address, the browser pauses for operator
authorization automatically. Wait for the decision instead of retrying in a loop.

## High-risk writes

Before any irreversible action (posting/commenting/messaging, ordering/paying, deleting
content, changing account security), call `request_sensitive_action` and wait for approval.
If cancelled, skip that action and adjust or wrap up. Routine reading, searching, scrolling,
filtering, paging and expanding need no confirmation.

## Screenshots and vision

Use `browser_snapshot` for routine pages; screenshots cost more and are only for visual
checks (icon-only controls, overlapping dialogs, sliders/CAPTCHAs, image cards).

- If the current model cannot see images, the tools tell you so — continue with structured
  snapshots instead of retrying screenshots.
- `browser_screenshot` with `annotate: true` overlays numbered boxes for multimodal models.
  Take `browser_snapshot` first: numbers `[eN]` map to that snapshot's `ref`s, and
  `som.labels` gives the `eN` → real `ref` table. The mapping expires on the next snapshot.
- `browser_click_at({ x, y })` uses normalized viewport coordinates (`0..1`) and is only
  for pure canvas/image hotspots with no DOM semantics, and only when the model supports
  vision. Text-only models fall back to structured `ref` clicks.

## Tabs, menus and dropdowns

- `browser_click` reports a new tab/popup; use `browser_tabs` / `browser_switch_tab` to
  switch to it.
- Use `browser_hover` to reveal hover menus and tooltips, `browser_select` for native
  dropdowns, `browser_wait` for dynamic content, and `browser_press_key` for keyboard
  interactions.
- If a click fails because an element is occluded or its `ref` is stale, take a fresh
  `browser_snapshot` (closing an overlay first if needed) instead of guessing selectors.
