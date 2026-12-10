# P5-05 Python executor on Windows

P5-06 can use a supervised process tree for approved local Python scripts. The scratch proof starts from `8f3fdf7`. It ran both a dependency-free CPython script and a locked PEP 723 script. Windows terminated the full observed `uv` and Python process tree on timeout, explicit cancellation, and supervisor death. Both workflows produced byte-identical candidates when repeated with the same input and environment. [Design §8.3–8.4](../data-governor.md) · [Scratch proof](../../examples/python-executor-proof/proof.py)

## Reproduce

Run from the repository root in PowerShell. The proof uses a locally installed interpreter by absolute path. The example path is for Astral's managed CPython. Set `$p5Python` to the actual executable if the install location differs. If 3.13.14 is missing, `uv python install 3.13.14` is a separate preparation step.

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$p5Uv = (Get-Command uv -CommandType Application).Source
$p5Python = Join-Path $env:APPDATA 'uv/python/cpython-3.13.14-windows-x86_64-none/python.exe'
& $p5Uv --version
& $p5Python -VV
& $p5Python -X utf8 -u -B examples/python-executor-proof/proof.py --uv $p5Uv
```

Measured on Windows 11 Home China x64 build `10.0.26300`, with `uv 0.11.28 (ebf0f43d7 2026-07-07 x86_64-pc-windows-msvc)`, CPython `3.13.14` (`Jun 23 2026, 15:19:27`, `MSC v.1944`, AMD64), and `pyarrow==22.0.0`. The scratch driver creates a randomized temporary project, private uv cache and synthetic workspace, runs 11 asserted cases, prints JSON reports, and removes the enclosing temporary directory. The fixture data consists of three generated rows. The online preparation fetches the locked PyArrow wheel from PyPI. A cold download exceeded an initial 60-second preparation limit on this host, so the proof allows 180 seconds for preparation. The execution deadlines below apply separately. [Pinned script](../../examples/python-executor-proof/parquet_workflow.py) · [Script lock](../../examples/python-executor-proof/parquet_workflow.py.lock)

The following are the commands that the driver exercises. `$p5Cache`, `$p5Script`, `$p5Source`, `$p5Stdlib`, and `$p5Stage` represent paths generated inside the temporary root. The driver also removes the lock and then changes the script's dependency list in separate negative probes. The final command generated the committed script lock in a temporary directory.

```powershell
# Cold-cache failure, then explicit online preparation and local fixture generation.
& $p5Uv --no-config --cache-dir $p5Cache --no-python-downloads run --no-project --no-env-file --locked --no-build --python $p5Python --offline --script $p5Script probe $p5Source
& $p5Uv --no-config --cache-dir $p5Cache --no-python-downloads run --no-project --no-env-file --locked --no-build --python $p5Python --index-url https://pypi.org/simple --script $p5Script probe $p5Source
& $p5Uv --no-config --cache-dir $p5Cache --no-python-downloads --offline lock --check --script $p5Script --python $p5Python

# Run under the Windows supervisor with the staging directory as CWD.
& $p5Uv --no-config --cache-dir $p5Cache --no-python-downloads run --no-project --no-env-file --locked --no-build --python $p5Python --offline --script $p5Script $p5Stage success
& $p5Python -I -B -u $p5Stdlib $p5Stage success

# Regenerate the lock only when changing the approved dependency set.
& $p5Uv --no-config --cache-dir $p5Cache lock --script $p5Script --python $p5Python --no-python-downloads --index-url https://pypi.org/simple
```

## Observations

- **Dependency pinning.** `uv run --locked --offline` refused to download a wheel in an empty cache, refused a missing `.py.lock`, and refused changed metadata when the script's dependency list was emptied. The stale-lock diagnostic said `uv.lock` even in script mode. `uv lock --check --offline --script` passed after restoring the original bytes. The online preparation installed the locked `cp313-cp313-win_amd64` wheel. Both offline Parquet runs reported the same `sys.executable` inside the isolated cache and the same Python and PyArrow versions. Both kept the same lock and script digests. `--offline` permits cache-backed environment materialization, so pre-provisioning and launching a prepared interpreter is the proposed boundary for requiring explicit approval before any install. [Astral script guide](https://docs.astral.sh/uv/guides/scripts/) · [uv CLI reference](https://docs.astral.sh/uv/reference/cli/)
- **Workspace handoff.** Each Run received a copy of the bounded immutable fixture, a Windows read-only attribute, a `request.json` with the input digest and fixed relative names, and a private `output` directory. The stdlib fixture observed `PermissionError` when opening the input for append. After process-tree exit, the supervisor required exactly the fixed candidate and its manifest, rejected reparse points at the checked entries, and independently checked the input and candidate size and SHA-256. The test rejected a manifest naming `../request.json` and a 65,537-byte output. The acceptance limits were 64 KiB for one input and one output and 1 KiB for the manifest. The proof does not impose a disk quota while the child runs. [Driver](../../examples/python-executor-proof/proof.py)
- **Repeatability.** The stdlib workflow used `csv` with a fixed sort and produced the same 20-byte CSV from the same 24-byte input. Its SHA-256 was `21b3ac0b93fbc8f9453f6cfec63107acb16e7caa0b55a3a8cf2cf041b64be9f2`. The uv workflow used a single-threaded grouping step, explicit sort and uncompressed Parquet. It produced the same 725-byte candidate from the same 736-byte input with SHA-256 `f190b33bf6f495655b0c3d9643c46141fb81464f494ebdcf4acee98b5c4f0b61`. Both results contained `a=10` and `b=3`. These results cover the same-host fixture and pinned environment. [CSV fixture](../../examples/python-executor-proof/stdlib_workflow.py) · [Parquet fixture](../../examples/python-executor-proof/parquet_workflow.py)
- **Timeout and cancel.** The supervisor used `CreateProcessW` with `PROC_THREAD_ATTRIBUTE_JOB_LIST` so the new process belonged to the Job Object before user code could spawn. It owned an unnamed, non-inherited job handle with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and inherited only the intended stdio handles. When the five-second deadline expired or the driver wrote an explicit cancellation marker after readiness, the supervisor called `TerminateJobObject`, checked zero active job members, waited for the root process handle to signal, and drained both pipes. The driver independently held synchronization handles for `uv`, the PyArrow Python process, and three Python descendants. All five were live before the stop and all five signalled before case completion. The last run measured 0.2 ms for each termination call through the zero-active check. That measures one already-running tree on this host and excludes deadline polling, process-handle waits, log draining and staging removal. The termination exit code was `1` in both cases. [Win32 launcher](../../examples/python-executor-proof/windows_job.py) · [Job Object membership](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) · [Process attributes](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute) · [TerminateJobObject](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-terminatejobobject)
- **Logs and cleanup.** The supervisor drained stdout and stderr concurrently. In each successful stdlib run it drained 262,670 bytes per stream, retained 512 bytes per stream, and redacted a known synthetic token including an occurrence crossing the retention boundary. The fixture exception (exit 1) and abrupt `os._exit(29)` preserved bounded diagnostics and deleted staging, as did timeout, cancellation and invalid output. In the supervisor-crash case the driver force-killed the handle owner while a partial candidate existed. All five process handles signalled via kill-on-close. Staging remained and a simulated restart removed it and wrote `interrupted`. This tests process death and orphan staging cleanup. Actual Daemon restart, SQLite recovery for Python, and power-loss durability remain for integration. [Driver](../../examples/python-executor-proof/proof.py) · [Kill-on-close semantics](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

## Production seam for P5-06

Keep the public Run operations and add an internal Python adapter alongside `CatalogCompute.transformDataset`. The current persisted Pipeline schema requires SQL. A Python revision should bind a registered script digest and runtime specification while the decoder continues to accept existing SQL revisions. Select the executor from the authorized Pipeline snapshot. Daemon resolves the pinned input version and prepares a Run-owned workspace. Keep paths, executable choice, dependency preparation and log placement within Daemon control. [Protocol definitions](../../packages/protocol/src/index.ts) · [Current compute contract](../../packages/core/src/compute.ts) · [Studio Run routes](../../packages/daemon/src/http.ts)

```ts
interface PythonExecutor {
  execute(input: {
    runId: string;
    preparedEnvironmentId: string;
    scriptSha256: string;
    stageDir: string;
    limits: { timeoutMs: number; inputBytes: number; outputBytes: number; logBytesPerStream: number };
    signal: AbortSignal;
  }): Promise<{
    candidate: { bytes: number; sha256: string };
    provenance: { pythonVersion: string; uvVersion?: string; lockSha256?: string; seed?: number };
    logs: { stdoutTruncated: boolean; stderrTruncated: boolean };
  }>;
}
```

- **Prepare once with explicit approval.** Treat the prepared environment ID as a Daemon-owned reference binding the script and lock digests to exact interpreter and uv versions, platform and architecture. Materialize approved wheel artifacts separately and launch the prepared Python executable directly at Run time. Supply only needed environment values. Use an entire Job Object for execution and fail closed when job assignment fails. The proof exercised only this Windows x64 build and did not test other outer-job policies or measure live disk, CPU or memory limits. If the job handle is held by an out-of-process broker, the broker must observe Daemon exit and close the handle or be tied to Daemon lifetime. [uv CLI reference](https://docs.astral.sh/uv/reference/cli/) · [Job Object nesting and limits](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
- **Settle cancellation before releasing ownership.** `RunStore` combines per-Run cancellation and catalog shutdown through `AbortSignal.any`. DuckDB interrupts its scoped connection and closes it before resolving. The Python adapter should resolve or reject only after its job drains, logs reach EOF and its staging is settled or recoverable. Return a distinct timeout error such as `PYTHON_TIMEOUT` so `RunStore` can record `failed`. Preserve explicit `cancelled` and map shutdown or recovery to `interrupted`. Today `cancelRun` records `cancelled` and returns before active execution cleanup. Treat that response as acknowledgment and keep tracking the task until it settles. Use durable Run ownership to identify orphan directories on reopen, and preserve staging for live or approval-pending runs. [Run ownership and recovery](../../packages/core/src/runs.ts) · [Catalog shutdown](../../packages/core/src/index.ts) · [DuckDB interruption](../../packages/compute/src/runtime.ts)
- **Keep publication behind approval.** The Python script receives only fixed staged filenames and a small request manifest. On successful exit, validate the output manifest against the expected filename and recomputed digest and enforce byte bounds with inspected file handles. Copy the validated Parquet to `LocalStorage` staging under the Daemon's candidate ID, then reuse the independent quality checks. The manifest's row count is advisory and should be checked by the verifier. Persist provenance, bounded redacted diagnostics and fingerprints with the Run. On a passing quality report, transition to `awaiting_approval`. The current approval flow re-fingerprints the candidate and transactionally checks the target version before publishing a visible Dataset Version. A changed target returns `409`; cancellation during approval is refused. [Run validation and publication](../../packages/core/src/runs.ts) · [Local staging and fingerprints](../../packages/storage/src/index.ts) · [Approval ADR](../adr/0004-separate-run-execution-and-version-approval.md) · [Version conflict ADR](../adr/0005-check-target-dataset-version-on-commit.md)

### OS isolation boundary

uv isolates dependencies and the Job Object manages the lifetime of its members. The process still runs with the caller's Windows identity, filesystem access and network permissions. Its current directory, filtered environment, fixed filenames, read-only file attribute and post-exit checks are conventions for approved code. That identity can change file attributes and access other paths. `uv --offline` controls uv's network behavior. The fixture redactor recognizes a known byte sequence and cannot protect arbitrary secrets or dataset values printed by a script. Keep the first release local and restricted to explicitly approved scripts and dependencies. Remote or untrusted execution requires a separately verified OS or container boundary enforcing filesystem, credential, networking and resource policy. [Design §8.4](../data-governor.md) · [Windows AppContainer isolation](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation)
