# TrayCount — camera checkout (trial)

Run:  `python3 server.py`, then open http://localhost:8000 in Chrome on the MacBook.
Phone: open the "Phone display" URL it prints (same Wi-Fi). It only shows the bill, no camera needed.

| File | What it does |
|---|---|
| index.html / app.js / vision.js / style.css | Two screens: **Checkout** (`#checkout`: tray → bill) and **Add stock** (`#add`: hold the product up to the MacBook camera → take (or upload) a front photo and a back photo → type name & MRP → save) |
| defaults.json | Built-in products (names, MRPs, photos; same format as Back up). Added by themselves the first time the app opens on a device. To change them: Back up in the app, replace this file, and bump `DEFAULTS_VERSION` in app.js |
| display.html | Bill screen for the phone |
| server.py | Serves the files and passes the current bill to the phone (stdlib only) |

How it works: DINOv2 (a free vision model, ≈24–44 MB, downloaded once and run in the browser, on the GPU when
there is one) describes every 14×14-pixel square of the picture. Each square of the tray picture is matched with
the squares of your product photos and of the empty tray. Touching squares with the same product form one item,
so products may touch. A weak match shows as "not recognised" instead of a guessed price. See `vision.js`.

Products, with their photos, are saved in the browser (IndexedDB). Because the photos are kept, a future model
can re-learn them by itself. Use Back up / Import to keep a copy or to move products to another browser (Safari).
iPhone camera on a Mac: use Safari (Chrome on Mac doesn't list Continuity Camera).

## Online version (GitHub Pages)

https://r2designs.github.io/traycount/ runs the same app with no install (HTTPS, so the camera works).
The live bill screen on a second phone (display.html) needs `python3 server.py` on the Mac, so it doesn't work there.
