# Pixel diagnostics in app_debug

Open the workspace **Preview → Pixel diagnostics** panel. Reports contain actual sampled image colors, never inferred CSS values:

- Four corners: `(0,0)`, `(width-1,0)`, `(0,height-1)`, `(width-1,height-1)`.
- Center: `(floor((width-1)/2), floor((height-1)/2))`.
- Four edge midpoints and four quarter points (rounded against width/height minus one).
- Up to 32 custom zero-based `x,y` pairs separated by semicolons, e.g. `10,20; 100,100`.

Every point has its name, coordinates, RGBA bytes and derived `#rrggbb`. Dimensions, page, workspace signature, sampling time, image source and provenance travel with the samples. Alpha remains separate from RGB. Coordinates describe the sampled image, not necessarily CSS/device pixels one-to-one.

## Capture sources

**Capture preview pixels** requests screen-sharing permission directly from a user click. It accepts only a browser-tab capture whose Capture Handle matches this application tab and origin. It then crops the visible iframe content rectangle from a decoded video frame. Preview transforms and capture scaling are accounted for. Clipping and visible overlays are part of that rendered image. Sharing tracks stop immediately after sampling, including on failure. No screenshot/video bytes are uploaded or retained in persistent storage.

Capture Handle/getDisplayMedia are not universal, and embedded dashboard previews may disallow them or report the parent tab instead. Permission denial, unsupported APIs, a different selected screen/tab, or an invisible preview produce **unavailable**, not guessed colors. Open the dashboard directly in a compatible browser or use upload. Native permission/capture is not exercised by the headless test suite.

**Upload preview screenshot** accepts PNG/JPEG/WebP up to 8 MiB and 16 megapixels, with dimensions at most 8,192. Real image pixels are decoded and sampled locally. Uploads are always labeled **reported-image**: capture time and whether the image actually corresponds to the current app cannot be verified. Only colors/coordinates/metadata go to `app_report`; image bytes remain in memory until replaced/cleared or page reload.

**Resample image** applies custom coordinates to the retained image without refreshing its original timestamp. **Clear** removes retained image/sample state. Out-of-bounds or malformed custom coordinates fail explicitly.

## Tool behavior

`app_report.pixels` stores the bounded image report with the runtime report. Server parsing validates dimensions, count (1–45), coordinates and four integer RGBA channels (0–255), and derives hex itself. `app_debug.pixels` returns the report and provenance; Runtime debug also displays it as inert text.

Status is **unavailable** without a successful capture, **stale** if the workspace signature/page no longer matches or the sample is over 30 seconds old (or future-dated), **reported-image** for an otherwise matching uploaded image, or **current** for a matching recent same-tab display capture. Browser reports are diagnostic evidence, not independent server-attested screenshots. Rebuilding/probing does not refresh old sample times. A report from another session/router is not reused.

Verification: `deno test --unstable-kv -A tests/boost_workspace_test.ts` checks server bounds/provenance and tool transport. With the app running: `CHROMIUM_PATH=/path/to/chromium node tests/pixel_browser.mjs` checks real PNG colors at corners/center, custom sampling, unchanged resample time and app_report transport. No live screen-share permission or cross-browser color calibration is claimed.
