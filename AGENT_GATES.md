# Agent Safety Gates

These gates apply to the object reconstruction and Core Mind workflow.

1. Do not advance to the next reconstruction step without explicit user confirmation.
2. Do not start a build, service, model generation, browser flow, or heavy validation without explicit user confirmation for that action.
3. Treat prompt-generated views as `synthetic_reference`; they may guide education-focused reconstruction but are not real-camera or medical measurement evidence.
4. Preserve the original human/animal identity and visible boundary. Do not invent a face replacement or silently alter identity.
5. For medical or anatomical use, report limitations clearly. Do not claim diagnosis, clinical measurement, or physical accuracy without calibrated/measured evidence.
6. Apply the selected RAM/pixel/quality profile before processing. If the requested profile exceeds available memory, stop and ask for confirmation or a lower profile.
7. Keep source presence, synthetic/generated evidence, tests, mocked checks, and live behavior clearly separated in reports.
