# Object Reconstruction Engine — Error/Bug Report

**Audit date:** 2026-12-07  
**Audit type:** Read-only source/configuration audit  
**Tests/builds:** Not rerun in this audit, as requested by the project workflow.

## Executive summary

Two integration defects are confirmed from the current source:

1. The root project checker starts the Rust service on port `8791`, while the normal service default, Angular proxy, frontend status message, and most smoke scripts use `8789`.
2. The frontend sends a request to `/api/lab/generate-image`, but the current Rust router exposes only `/api/health` and `/api/objects/reconstruct`.

The Lab geometry preview also has a validation gap: it can display mesh positions and normals, but it does not validate or display the final UV/material/GLB/camera pipeline.

These can make the automated check fail or make the Lab image-generation action return HTTP 404, even when the main reconstruction API is healthy.

## Findings

### BUG-001 — Validation service port disagrees with normal application port

**Severity:** High — validation/integration blocker  
**Confidence:** Confirmed by source inspection

**Evidence:**

- `scripts/check-project.mjs:9-10` hard-codes `http://127.0.0.1:8791` and starts Cargo with `OBJECT_ENGINE_BIND=127.0.0.1:8791`.
- `service/src/main.rs:701` defaults the service to `127.0.0.1:8789`.
- `web/proxy.conf.json:3` proxies `/api` to `http://127.0.0.1:8789`.
- `start.sh:42` and `start-core-mind.ps1:20,38,47` also treat `8789` as the engine port.
- `scripts/smoke.mjs:50` defaults to `http://127.0.0.1:8789`.

**Impact:** Running the root checker creates an isolated service on `8791`, but the browser/proxy and default smoke flow continue targeting `8789`. This can produce connection failures or test the wrong/stale process. The checker also refuses an existing process on `8791`, which is a separate port from the app's documented engine port.

**Reproduction path:**

1. Run the root check command configured by `package.json` (`npm test`).
2. Observe the checker launching Cargo on `8791`.
3. Open the Angular app through the configured proxy or use a default smoke script; those target `8789`.

**Recommended fix:** Select one canonical engine port and consume it from one environment/config value in `check-project.mjs`, `proxy.conf.json`, startup scripts, and smoke scripts. If `8791` is intentionally isolated, the checker must pass the same URL to every dependent browser/API check and clearly distinguish it from the normal app port.

### BUG-002 — Frontend Lab image-generation endpoint is not registered by Rust service

**Severity:** High — user-facing feature failure  
**Confidence:** Confirmed by source inspection

**Evidence:**

- `web/src/app/app.ts:333` calls `fetch('/api/lab/generate-image', ...)`.
- `service/src/main.rs:691-697` registers `/api/health` and `/api/objects/reconstruct`; no `/api/lab/generate-image` route is present in the current router.

**Impact:** The Lab image-generation action will receive a router-level `404 Not Found` from the Rust service unless another untracked/proxy service supplies this route. The frontend therefore exposes an action whose backend contract is absent from the current service.

**Reproduction path:**

1. Start the Angular frontend with the configured proxy.
2. Trigger the Lab image-generation action.
3. The request is forwarded to the Rust service at `/api/lab/generate-image`.
4. The current Rust router has no matching route, so the request fails with 404.

**Recommended fix:** Either implement and register the route in `service/src/main.rs` with an explicit request/response contract, or remove/disable the frontend action until its backend is available. Add a focused API test that asserts the endpoint's status and response schema.

### BUG-003 — Geometry Lab preview does not check UVs or textured material output

**Severity:** Medium — acceptance/quality gap  
**Confidence:** Confirmed by source inspection

**Evidence:**

- `web/src/app/object-geometry-workbench.ts:12-13` describes Step 07 as a geometry preview and says material/texture come later.
- `web/src/app/object-geometry-viewer.ts:12-13,36-40` declares and uploads only position and normal buffers; there is no UV buffer or texture coordinate attribute.
- `web/src/app/object-geometry-viewer.ts:22-26` uses a constant `uColor` and procedural light value; there is no texture sampler or GLB material evaluation.
- The workbench exports binary PLY at `web/src/app/object-geometry-workbench.ts:101-110`, which does not carry the final GLB UV/material contract.

**Impact:** A mesh can appear visually acceptable in the Lab while its final GLB UVs are missing, flipped, overlapping, out of range, or incorrectly connected to the texture atlas. This preview cannot be used as UV acceptance evidence.

**Recommended fix:** Add a separate GLB/UV inspection stage that checks `TEXCOORD_0`, UV range/tiling, triangle-to-atlas mapping, texture orientation, and material references. Keep the Step 07 mesh preview clearly labeled as geometry-only.

### BUG-004 — Geometry Lab lighting and camera are preview transforms, not physical camera/light validation

**Severity:** Medium — visual acceptance limitation  
**Confidence:** Confirmed by source inspection

**Evidence:**

- `web/src/app/object-geometry-viewer.ts:15-21` applies yaw/pitch rotation and a fixed orthographic-like clip-space mapping; it does not use a projection matrix, focal length, calibrated camera, or camera intrinsics.
- `web/src/app/object-geometry-viewer.ts:20,25` calculates light from one hard-coded direction `vec3(0.35,0.6,1.0)` with a fixed ambient-style base value; no scene light objects or configurable light parameters are present.
- `web/src/app/object-geometry-workbench.ts:64,99-100` provides six axis presets and manual rotation, but those are view presets, not source-camera reprojection checks.

**Impact:** The preview can confirm basic orientation, normals, and topology visibility, but it cannot prove that reconstructed geometry matches the supplied camera silhouettes or that lighting/material response is correct in the final GLB.

**Recommended fix:** Add a dedicated acceptance view that renders the final GLB with its actual UV/materials, selectable calibrated camera presets, and a controlled light rig. Compare rendered silhouettes against the source masks/images and report the result separately from the geometry-only preview.

### BUG-005 — `object-smoke.glb` is exported as non-indexed triangle data

**Severity:** Medium — geometry-topology/optimization limitation  
**Confidence:** Confirmed by static GLB and source audit

**Checked artifact:** `outputs/object-smoke.glb`

**Observed metrics:**

- Vertices: `27,600` exported POSITION entries
- Faces: `9,200`
- Bounds: `[-0.625, -0.7083333, -0.5416666]` to `[0.6999997, 0.7083334, 0.5416667]`
- Duplicate faces: `0`
- Degenerate faces: `0`
- Unreferenced vertices: `0`
- Winding consistency: `true`
- Watertight: `false`
- Closed volume: `false`
- Euler number reported by a generic mesh loader: `9,200`

**Interpretation:** All three GLB primitives have `indices: null`; each has `POSITION`, `NORMAL`, and `TEXCOORD_0` counts equal to three times its triangle count. This confirms that the legacy exporter writes non-indexed triangle corners. The generic loader therefore cannot infer shared topology from the exported GLB. This is not proof that the pre-export `ObjectMesh` extraction lost its shared vertices.

**Impact:** The GLB is larger and downstream tools cannot directly use indexed adjacency for smoothing, decimation, collision, or watertightness checks. A visually rendered surface may still appear correct, but exported topology acceptance is unavailable.

**Recommended fix:** Keep the original extraction topology as the geometry acceptance source, and add a seam-aware indexed exporter. Vertices may be split only when their UV/material/skin attributes differ; shared positions with equivalent attributes should reuse indices. Validate both pre-export mesh topology and post-export seam-aware topology.

### BUG-006 — Legacy GLB exporter discards index reuse across triangle corners

**Severity:** Medium — confirmed exporter design issue  
**Confidence:** Confirmed by source and artifact inspection

**Evidence:**

- `engine/src/mesh.rs:120-150` already uses a shared edge cache while extracting the source `ObjectMesh`.
- `engine/src/glb.rs:221-265` appends each face corner's position, normal, and UV to flat arrays.
- `engine/src/glb.rs:266-298` writes those arrays as vertex attributes without an index accessor.
- The checked `outputs/object-smoke.glb` has `indices: null` for all three primitives and exactly three attribute entries per triangle.

**Impact:** Adjacent triangles lose reusable exported indices even when the source mesh shares them. UV/material seams may require some splits, but splitting every corner prevents downstream adjacency and topology tools from recognizing the surface.

**Recommended fix:** Add seam-aware export deduplication keyed by source vertex plus the complete exported attribute tuple (UV, normal policy, material/primitive partition, and skin data where applicable). Add a regression fixture proving that indexed output preserves UV seams while reusing compatible corners.

### BUG-007 — Textured render shows likely atlas-edge fringe

**Severity:** Medium — visible texture quality defect  
**Confidence:** Confirmed by footprint-aware atlas sampling and visual inspection

**Checked artifacts:** `outputs/core-mind-release-check/base-color.png` and `outputs/core-mind-release-check/render.png`

**Observed:** The rendered model has thin dark/blue fringes along some lower/right edges and narrow orange/black lines around the upper cube. In the regenerated `outputs/step-13/uv-padding-check.glb`, the UV audit found `6,287 / 64,576` projected triangle-center samples below alpha `128`. The center sample is barycentric `[1/3, 1/3, 1/3]` and lies inside each triangle, so this is not explained only by corner samples outside the triangle.

**Likely cause:** Bilinear sampling near a chart boundary is mixing a rendered triangle's texels with transparent or unrelated neighboring atlas texels. The GLB sampler already uses clamp-to-edge, which does not prevent bleeding between adjacent charts inside the atlas.

**Recommended next check:** Classify each low-alpha interior sample by its source chart and projected/unobserved provenance. Then fill only confirmed missing chart coverage using chart-aware padding/dilation, preserving intentionally unobserved transparent atlas regions.

## Scope and limitations

- This report is based on current checked-in source/configuration only.
- No code was modified other than this report file.
- No build, test, service start, browser click-through, or live HTTP request was performed in this audit.
- Historical reports may contain additional runtime findings; they should be rechecked against the current checkout before being treated as current defects.

## Priority order

1. Resolve the port contract (`BUG-001`) so validation and frontend checks target the same service.
2. Resolve or remove the missing Lab endpoint (`BUG-002`).
3. Add final-GLB UV/material acceptance checks (`BUG-003`).
4. Add calibrated camera and controlled-light visual checks (`BUG-004`).
5. Repair or explicitly reject the non-watertight smoke mesh (`BUG-005`).
6. Repair the repeated-intersection vertex creation path (`BUG-006`).
7. After those fixes, run the bounded API and browser checks and record actual status codes separately from source-level findings.
