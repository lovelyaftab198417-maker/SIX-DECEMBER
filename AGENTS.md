# Object Reconstruction Engine — Agent Notes

## Architecture

- `engine/` — Rust core (`object-engine-core`): mask, segmentation, boundary, depth, volume, geometry, UV, GLB. WASM + native.
- `*-wasm/` — thin cdylib crates per stage, raw `extern "C"` ABI (no wasm-bindgen).
- `service/` — Rust HTTP service (`object-engine-service.exe`), port **8789**, endpoint `POST /api/objects/reconstruct` (multipart, used by `scripts/generate_six_view_quality.py`).
- `web/` — Angular 22 app, `npm start` → **localhost:4200** (proxy to lab services). Per-step workbenches in `web/src/app/object-*-workbench.ts` + `*.worker.ts`.
- `lab/` — FastAPI `ai_service.py` (port 8790, OpenAI image gen + planning), `go-control` (port 8792, orchestrates `/api/lab/reconstruct` + `/api/lab/generate-image`).
- `scripts/start-all.ps1` / `start-all.bat` — starts all services.

## Build / verify

- WASM rebuild: `cargo build --release --target wasm32-unknown-unknown -p <crate>` then copy `target/wasm32-unknown-unknown/release/<name>.wasm` → `web/public/object-<stage>-wasm/`. **Rebuild whenever `engine/src/*.rs` is newer than the .wasm.**
- Web: `cd web && npm run build` or `npm start` (watch mode).
- Typecheck: `cd web && npx tsc -p tsconfig.app.json --noEmit`.
- Python refs: `.venv-unified/Scripts/python.exe` has Pillow/numpy/cv2.

## Pipeline modes (Step 06 volume)

- `single` — one mask + Step-05 depth F32; symmetric thickness guess (side profile NOT measured).
- `hull` — ≥2 calibrated view masks; preset cameras in `object-volume-workbench.ts`, cameraJson optional override. Requires real aligned views for correct shape.
- `tsdf`/`ai` — stubs, not implemented.
- Missing views: derive synthetic top/bottom masks by projecting a 4-view hull (`scripts/render_six_ortho_views.py` renders GLB views via Blender 5.2 for testing).

## RAM profiles (`web/src/app/ram-profile.ts`)

5 tiers: 2/4/8/16/32 GB. Volume grids all 2:3:1 ratio. UI table auto-generated in app.html. `auto` resolves via `navigator.deviceMemory`.

## Known pitfalls

- Git repo owned by another user → use `git config --global --add safe.directory 'C:/Users/aftab/OneDrive/Desktop/object-reconstruction-engine)'` (already done).
- `front_adjust`/`back_adjust` only affect single-view mode, ignored in hull.
- Visual hull cannot recover regions invisible in ALL views — `unknown_voxels` in metadata reports this honestly.
- Left/right camera naming: engine `right` camera sits at +X = person's left side (see `scripts/prepare_green_suit_four_views.py` swap).
- `core-mind/` is a records ledger, NOT a model — unrelated to reconstruction quality.
