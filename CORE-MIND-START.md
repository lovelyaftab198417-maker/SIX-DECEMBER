# Run Core Mind on the engine PC

1. Extract the ZIP into a new folder on your Windows PC. Open PowerShell in the folder containing `Cargo.toml` and activate your existing project Python environment if needed. The launcher uses Rust and Cargo, Python with Pillow, and Blender 4.x or later. Set `BLENDER_EXE` to the installed executable if Blender is in a custom folder.
2. Run `.\start-core-mind.ps1`. The launcher reuses a healthy Rust service on port 8789 or builds and starts it. Keep PowerShell open while jobs run.
3. Open [the local console](http://127.0.0.1:8792/) on the engine PC. The homepage shows a single model turntable. Scroll to **Create a model** to start a job.
4. For aligned multi-view reconstruction, upload front and back PNG, JPEG or WebP images. Side, top and bottom views are optional. Each image can be up to 4 MiB. Use straight-on views that share a center and scale. Frame extents include image margins. **Use a single reference** accepts a front view up to 16 MiB and estimates depth. **Start from a text prompt** asks the configured AI image provider for one front reference and passes it through the same local reconstruction. Use transparent cutouts or a plain background for image uploads.
5. Choose the render size and generate. Inspect the prepared front reference and the Blender render together, then download `model.glb`, `mesh.obj` or `render.png`. **Add root rig** also exports a skinned `rigged.glb` with one control that moves the entire object. **Matte finish** reduces reflections and raises the default roughness. Save results before closing the launcher. The bridge keeps the last four jobs in temporary storage.

Use **Require all six views** to verify input completeness. Review camera assignment before generating. If the side files are reversed, **Swap left and right camera assignments** changes their slots for both geometry and texture. **Align opposite silhouettes** applies small, bounded translations when the same-scale masks agree better. `alignment.json` reports which references moved and their pair overlap. Inspect oblique views too. Silhouette overlap measures the outline, while face and interior depth fidelity require independent evidence.

For live prompts, install `lab/requirements.txt` in the Python environment used by the launcher and configure `OPENAI_API_KEY` there. The launcher starts the lab worker when the key is present. The button becomes available once the worker reports that its image provider is configured. Provider requests may use credits. Image upload, local mesh reconstruction, rigging and rendering work without a provider.

The local console also downloads `base-color.png`, `normal.png` and `roughness.png`. Until supplied maps are available, Normal is a neutral 1×1 texture with strength zero and Roughness is the existing constant material value. These defaults add no measured surface detail. The GLB records this distinction in `material.extras.pbrMapEvidence`.

To use your own maps, expand **Normal and Roughness maps** after generation. Supply an OpenGL (+Y) tangent-space Normal PNG and/or an 8-bit grayscale Roughness PNG, at most 8 MiB each. They must use exactly the downloaded Base Color atlas UV layout and dimensions, or be uniform 1×1 textures. Matching image dimensions alone does not establish matching UV layout. A front-view normal diagnostic render cannot be used as a UV atlas. The material step creates a new job, preserves the original mesh buffers and renders the updated GLB in Blender. Only textured surfaces receive these maps; unobserved fallback materials remain separate.

For an existing reconstruction GLB, the same material stage is available locally:

```powershell
.\.venv\Scripts\python.exe scripts/core_mind_materials.py input.glb output-pbr.glb --normal normal-atlas.png --roughness roughness-atlas.png
```

The output embeds Normal as linear data and packs Roughness into the green channel of glTF's metallic-roughness texture. Its blue channel preserves the existing metallic factor. It does not alter the mesh positions, UVs, mesh normals, rig or scale metadata. OBJ remains a geometry/UV export; use GLB for the complete PBR material.

The multi-view path submits calibrated silhouettes and colors to the native quality pipeline. Geometry and unseen surfaces remain inferred from silhouettes. Frame extents use model units and do not prove physical scale. OBJ contains mesh geometry, normals and UVs; GLB retains materials and textures. The PNG is a Blender render of the exported GLB. Prompt mode may use provider credits when submitted through a client.

The Angular GLB inspector offers texture with lighting, texture only, solid surface with lighting and normals. Use these views to distinguish texture alignment from surface facets. They preserve the loaded geometry and original materials.

Run `npm test` for Rust, Angular, bridge contracts, record validation and local reconstruction API checks. To verify local rendering, the root rig and the provider request path, set `CORE_MIND_INTEGRATION=1` and `BLENDER_EXE`, then run `.\.venv\Scripts\python.exe scripts/test_core_mind_bridge.py`. The integration uses two synthetic shapes and a local mock image provider. Generated files and verification details are in `outputs/core-mind-release-check`.

For a capture with known framing, `scripts/audit_calibrated_reconstruction.py` reports per-camera silhouette agreement, mesh connectivity, duplicate faces and atlas chart overlaps. `scripts/blender_audit_surface_overlap.py` gives an additional triangle overlap check in Blender. Medical measurement work requires a calibrated capture or measured depth, a known scale, and accuracy validation against a measured reference before clinical use.

On a machine with the Rust engine already listening on port 8789, start just the bridge with `python scripts/core_mind_bridge.py`.
