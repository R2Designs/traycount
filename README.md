# TrayCount — camera checkout (trial)

Run:  `python3 server.py`, then open http://localhost:8000 in Chrome on the MacBook.
Phone: open the "Phone display" URL it prints (same Wi-Fi). It only shows the bill, no camera needed.

| File | What it does |
|---|---|
| index.html / app.js / vision.js / style.css | Two screens: **Checkout** (`#checkout`: tray → bill. Once the tray is still for ~2 s, the looks vote and the total locks as **✓ Final total** until the tray is touched) and **Add stock** (`#add`: tap **Add a product**, show the front: the app takes 2–3 small photos by itself and says when it's done; then the same for the back; then type name & MRP → save. Photos can also be uploaded) |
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

Phones and tablets: product photos are learned at 2 sizes instead of 3 (420 and 588 px), because the 820-px size needs more memory than Safari on a phone allows.
