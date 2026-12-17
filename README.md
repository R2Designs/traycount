# TrayCount — camera checkout (trial)

Run:  `python3 server.py`, then open http://localhost:8000 in Chrome on the MacBook.
Phone: open the "Phone display" URL it prints (same Wi-Fi). It only shows the bill, no camera needed.

| File | What it does |
|---|---|
| index.html / app.js / style.css | Two screens: **Checkout** (`#checkout`: tray → bill) and **Add stock** (`#add`: scan MRP → name & price → teach look → save) |
| mrp.js | Pulls MRP / name / net qty out of OCR text from Indian labels |
| display.html | Bill screen for the phone |
| server.py | Serves the files and passes the current bill to the phone (stdlib only) |

How it works: empty-tray photo → spots what changed → crops each item → MobileNet v2 (≈2 MB, in-browser)
fingerprint → nearest match to the photos you taught → price. MRP scan uses Tesseract.js (in-browser OCR).
Inventory is saved in the browser (localStorage). Use Export/Import to back it up or move it.

## Online version (GitHub Pages)

https://r2designs.github.io/traycount/ runs the same app with no install, on a laptop or a phone (HTTPS, so the camera works).
The live bill screen on a second phone (display.html) needs `python3 server.py` on the Mac, so it doesn't work there.
Each device keeps its own inventory in its browser, so use Export/Import to copy it between them.
