# TrayCount — camera checkout (trial)

Run:  `python3 server.py`, then open http://localhost:8000 in Chrome on the MacBook.
Phone: open the "Phone display" URL it prints (same Wi-Fi). It only shows the bill, no camera needed.

| File | What it does |
|---|---|
| index.html / app.js / style.css | Two screens: **Checkout** (`#checkout`: tray → bill) and **Add stock** (`#add`: hold the product up to the MacBook camera → take (or upload) a front photo and a back photo → type name & MRP → save) |
| display.html | Bill screen for the phone |
| server.py | Serves the files and passes the current bill to the phone (stdlib only) |

How it works: empty-tray photo → spots what changed → crops each item → MobileNet v2 (≈2 MB, in-browser)
fingerprint → nearest match to the photos you saved → MRP.
Indexing and checkout both run on the MacBook, so they share the inventory saved in the browser (localStorage). Use Back up / Import to keep a copy.

## Online version (GitHub Pages)

https://r2designs.github.io/traycount/ runs the same app with no install (HTTPS, so the camera works).
The live bill screen on a second phone (display.html) needs `python3 server.py` on the Mac, so it doesn't work there.
