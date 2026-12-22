# Elsyia Hands — powered by Freefall

This directory vendors the Python brain of **Freefall**
(https://github.com/walidboulanouar/freefall, version 0.3.0), the
open-source alternative to OpenAI Skydive: a voice-and-screen agent
that watches the screen and clicks/types on the user's behalf.

Freefall is **MIT licensed** — see `LICENSE` in this directory. The
copyright and licence notices are kept intact, as the licence
requires. Elsyia surfaces this engine to the user as **Elsyia Hands**;
the underlying engine code and its attribution remain Freefall's.

Vendored on 2026-12-22 at Aarya Patel's direction. Only the Python
package (`src/freefall`) is vendored here. The Rust desktop clients
(Windows/macOS/Linux background-mode clients) are not vendored yet;
on Windows the Python CLI (`freefall run`) is the executor, driven by
`backend/app/services/hands.py` through the `/api/v1/hands` endpoints.
Dry-run is the default everywhere; live input injection requires an
explicit opt-in per task.

To update: replace `freefall/` with the newer upstream `src/freefall`,
keep `LICENSE` and this notice, and re-run the hands tests.
