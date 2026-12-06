# Run Core Mind on the engine PC

1. Extract the ZIP into a new folder on your Windows PC. Open PowerShell in the folder containing `Cargo.toml` and activate your existing project Python environment if needed. The launcher uses Rust and Cargo, Python with Pillow, and Blender 4.x or later. Set `BLENDER_EXE` to the installed executable if Blender is in a custom folder.
2. Run `.\start-core-mind.ps1`. The launcher reuses a healthy Rust service on port 8789 or builds and starts it. Keep PowerShell open while jobs run.
3. Open [the local console](http://127.0.0.1:8792/) or use the private Sites console on the same PC. Allow local device access if the browser asks. The local console also works when the browser blocks Sites from reaching the loopback bridge.
4. Upload one front-facing PNG, JPEG or WebP. Use a clean transparent cutout or an image with a plain background. For prompt mode, install the dependencies in `lab/requirements.txt` and configure the existing image provider. The bundled launcher can start the lab image service when `OPENAI_API_KEY` is available in the local environment. Set `LAB_IMAGE_MODEL` to a model enabled for your provider account if needed. Keep keys in the local environment.
5. Generate the model and download `model.glb`, `mesh.obj` and `render.png`. Save results before closing the launcher. The bridge stores the last four jobs in temporary local storage.

The image path submits a single cutout to the native quality pipeline. Geometry on unseen sides is inferred from that single input. OBJ contains mesh geometry and UVs. GLB retains the model materials and textures. The PNG is a Blender render of the exported GLB. Prompt mode may use provider credits when you submit a prompt.

On a machine with the Rust engine already listening on port 8789, start just the bridge with `python scripts/core_mind_bridge.py`.
