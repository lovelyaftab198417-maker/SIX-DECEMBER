# Universal 3D Engine Bridge (U3EB)

U3EB is the project-local toolchain bridge for the Universal Object Engine.
It checks Python, Go, Rust/Cargo, the Windows linker tools used by Cargo, and
optional Ubuntu/WSL availability without changing the system PATH or installing
anything automatically.

## Run

From the repository root in PowerShell:

```powershell
.\u3eb\doctor.ps1
```

After reviewing the report, verify the project-local preferred tools:

```powershell
.\u3eb\doctor.ps1 -Resolve -RamProfile 8 -Json
```

Run a build/test through the resolved child environment without changing the
parent shell:

```powershell
.\u3eb\run.ps1 cargo test --manifest-path engine/Cargo.toml --offline
```

The doctor returns a non-zero exit code when a required tool is missing or an
overlap is detected. It prints the selected executable, version, source path,
and the recommended repair. RAM profiles are kept explicit: 2GB, 4GB, 8GB,
16GB, and 32GB.

U3EB is a diagnostic and routing layer. It does not silently modify PATH,
install packages, or claim that a toolchain error is fixed without evidence.
