"""Exercise the P5-05 fixtures with local CPython, uv and Windows Job Objects."""

import argparse
import hashlib
import json
import os
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from stdlib_workflow import SECRET

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'packages/daemon/src/python'))
from windows_job import Job, SYNCHRONIZE, checked, close_handle, open_process, signalled

SOURCE = Path(__file__).resolve().parent
MAX_FILE = 64 * 1024
MAX_MANIFEST = 1024
MAX_LOG = 512
PYTHON_VERSION = "3.13.14"


def json_write(path, value):
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(value), encoding="utf-8")
    pending.replace(path)


def json_read(path):
    return json.loads(path.read_bytes())


def limited_read(path, limit):
    info = path.lstat()
    if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT or not stat.S_ISREG(info.st_mode):
        raise ValueError(f"Expected a regular file at {path.name}")
    if info.st_size > limit:
        raise ValueError(f"{path.name} exceeds {limit} bytes")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"{path.name} exceeds {limit} bytes")
    return data


def digest(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def validate_output(stage, request):
    out = stage / "output"
    if out.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError("Output directory is a reparse point")
    candidate = stage / request["output"]
    if set(out.iterdir()) != {candidate, out / "manifest.json"}:
        raise ValueError("Unexpected output entries")
    manifest = json.loads(limited_read(out / "manifest.json", MAX_MANIFEST))
    actual = digest(limited_read(candidate, MAX_FILE))
    if manifest != {"path": request["output"], "rows": 2, **actual}:
        raise ValueError("Output manifest mismatch")
    source = stage / request["input"]["path"]
    if {"path": request["input"]["path"], **digest(limited_read(source, MAX_FILE))} != request["input"]:
        raise ValueError("Input changed")
    return {"input": request["input"], "output": manifest}


def drain(stream, path, result):
    """Drain the entire stream, retaining a redacted prefix plus token lookahead."""
    total = 0
    prefix = bytearray()
    capture = MAX_LOG + len(SECRET) - 1
    with stream, path.open("wb", buffering=0) as log:
        while chunk := stream.read(8192):
            total += len(chunk)
            if len(prefix) < capture:
                prefix.extend(chunk[:capture - len(prefix)])
                # A potential trailing fragment is withheld until the next read or EOF.
                count = max(len(prefix) - len(SECRET) + 1, 0)
                log.seek(0)
                log.write(prefix.replace(SECRET, b"*" * len(SECRET))[:count])
        log.seek(0)
        log.write(prefix.replace(SECRET, b"*" * len(SECRET))[:MAX_LOG])
    result.update({"bytes": total, "kept": min(total, MAX_LOG), "truncated": total > MAX_LOG})


def minimal_env(root):
    temp = root / "temp"
    temp.mkdir(exist_ok=True)
    return {"SystemRoot": os.environ["SystemRoot"], "TMP": str(temp), "TEMP": str(temp)}


def uv_base(uv, cache):
    return [uv, "--no-config", "--cache-dir", str(cache), "--no-python-downloads"]


def uv_run(uv, cache, script, *, offline):
    options = ["--offline"] if offline else ["--index-url", "https://pypi.org/simple"]
    return uv_base(uv, cache) + ["run", "--no-project", "--no-env-file", "--locked", "--no-build",
                                "--python", sys.executable, *options, "--script", str(script)]


def cleanup(run, status):
    # Callers supply only a driver-created Run directory inside the temporary workspace.
    stage = run / "stage"
    if stage.resolve(strict=True) != run.resolve(strict=True) / "stage":
        raise ValueError("Stage does not resolve inside this Run directory")
    shutil.rmtree(stage, onexc=reset_readonly)
    return {"status": status}


def reset_readonly(function, path, error):
    if not isinstance(error, PermissionError):
        raise error
    os.chmod(path, stat.S_IWRITE)
    function(path)


def pipe():
    read, write = os.pipe()
    return os.fdopen(read, "rb", buffering=0), os.fdopen(write, "wb", buffering=0)


def supervise(run):
    config = json_read(run / "launch-config.json")
    stage = run / "stage"
    request = json_read(stage / "request.json")
    stdout, stdout_write = pipe()
    stderr, stderr_write = pipe()
    report = {"logs": {"stdout": {}, "stderr": {}}, "environment": config["environment"]}
    status = "exited"
    with Job() as job:
        deadline = time.monotonic() + config["timeout_seconds"]
        with stdout_write, stderr_write, open(os.devnull, "rb") as stdin:
            pid = job.launch(config["argv"], stage, minimal_env(run), stdin, stdout_write, stderr_write)
        readers = [threading.Thread(target=drain, args=(stream, run / f"{name}.log", report["logs"][name]), daemon=True)
                   for name, stream in (("stdout", stdout), ("stderr", stderr))]
        for reader in readers:
            reader.start()
        json_write(run / "launch.json", {"pid": pid})
        while True:
            if (run / "cancel").exists():
                status = "cancelled"
            elif time.monotonic() >= deadline:
                status = "timed_out"
            elif job.active() == 0:
                break
            elif job.exit_code() is not None:
                status = "descendants_after_exit"
            if status != "exited":
                report["job_stop_ms"] = job.stop()
                break
            time.sleep(0.01)
        report["exit_code"] = job.exit_code(milliseconds=5000)
        report["job_active"] = job.active()
        assert report["exit_code"] is not None and report["job_active"] == 0
    for reader in readers:
        reader.join(timeout=5)
        if reader.is_alive():
            raise RuntimeError("Stream did not reach EOF after process tree exited")
    if not all(report["logs"].values()):
        raise RuntimeError("Log capture did not finish")
    if status == "exited":
        status = "failed"
        if report["exit_code"] == 0:
            try:
                report.update(validate_output(stage, request))
                status = "candidate"
            except (OSError, ValueError) as error:
                status = "invalid_output"
                report["error"] = str(error)
    report["status"] = status
    if status != "candidate":
        cleanup(run, status)
    json_write(run / "report.json", report)


def uv_checks(uv, root, project):
    script = project / "parquet_workflow.py"
    lock = script.with_suffix(".py.lock")
    original_lock = lock.read_bytes()
    cache = root / "uv-cache"
    env = minimal_env(root)

    def execute(argv, expected=None):
        result = subprocess.run(argv, cwd=project, env=env, capture_output=True, encoding="utf-8",
                                timeout=180, creationflags=subprocess.CREATE_NO_WINDOW)
        if expected is None:
            result.check_returncode()
        elif result.returncode == 0 or expected not in result.stderr.lower():
            raise AssertionError(f"Expected refusal containing {expected!r}, got {result}")
        if result.returncode:
            print(result.stderr.strip())
        return result.stdout

    probe = ["probe", str(project / "source.parquet")]
    offline = uv_run(uv, cache, script, offline=True)
    execute(offline + probe, expected="cache")
    print(execute(uv_run(uv, cache, script, offline=False) + probe).strip())
    archive = project / "withheld.lock"
    lock.rename(archive)
    try:
        execute(offline + probe, expected="lock")
    finally:
        archive.rename(lock)
    original_script = script.read_bytes()
    script.write_bytes(original_script.replace(b'["pyarrow==22.0.0"]', b'[]'))
    try:
        execute(offline + probe, expected="lock")
    finally:
        script.write_bytes(original_script)
    execute(uv_base(uv, cache) + ["--offline", "lock", "--check", "--script", str(script), "--python", sys.executable])
    assert lock.read_bytes() == original_lock
    return offline, {"script": digest(original_script), "lock": digest(original_lock)}


def wait_for_tree(run, supervisor):
    stage = run / "stage"
    markers = [stage / f"{name}.pid" for name in ("parquet", "workflow", "child", "grandchild")]
    deadline = time.monotonic() + 10
    while not all(marker.exists() and marker.stat().st_size for marker in markers):
        if supervisor.poll() is not None or time.monotonic() >= deadline:
            raise AssertionError("Fixture did not start its full descendant tree")
        time.sleep(0.02)
    pids = [json_read(run / "launch.json")["pid"], *(int(marker.read_bytes()) for marker in markers)]
    assert len(set(pids)) == 5
    return pids


def run_case(workspace, name, argv, mode, payload, suffix, environment):
    assert len(payload) <= MAX_FILE
    run = workspace / name
    stage = run / "stage"
    (stage / "output").mkdir(parents=True)
    source = stage / f"input.{suffix}"
    source.write_bytes(payload)
    source.chmod(stat.S_IREAD)
    json_write(stage / "request.json", {"input": {"path": source.name, **digest(payload)},
                                      "output": f"output/candidate.{suffix}"})
    tree_case = name in {"timeout", "cancel", "supervisor-crash"}
    json_write(run / "launch-config.json", {"argv": [*argv, str(stage), mode], "environment": environment,
                                            "timeout_seconds": 5 if name == "timeout" else 20})
    handles = []
    with subprocess.Popen([sys.executable, "-B", __file__, "--supervise", str(run)],
                          stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW) as supervisor:
        try:
            if tree_case:
                for pid in wait_for_tree(run, supervisor):
                    handles.append(checked(open_process(SYNCHRONIZE, False, pid)))
                assert all(not signalled(handle) for handle in handles)
                assert not (stage / "output" / "manifest.json").exists()
                assert any((stage / "output").iterdir())
            if name == "cancel":
                (run / "cancel").touch()
            if name == "supervisor-crash":
                supervisor.kill()
            assert supervisor.wait(timeout=25) == (1 if name == "supervisor-crash" else 0)
            assert all(signalled(handle, 5000) for handle in handles)
        finally:
            if supervisor.poll() is None:
                supervisor.kill()
            for handle in handles:
                close_handle(handle)
    if name == "supervisor-crash":
        assert stage.exists() and not (run / "report.json").exists()
        report = cleanup(run, "interrupted")  # Simulate recovery after restarting the owner.
        json_write(run / "report.json", report)
    report = json_read(run / "report.json")
    expected = {"timeout": "timed_out", "cancel": "cancelled", "supervisor-crash": "interrupted",
                "workflow-crash": "failed", "exception": "failed", "oversize": "invalid_output",
                "invalid": "invalid_output"}.get(name, "candidate")
    assert report["status"] == expected, report
    assert stage.exists() == (expected == "candidate")
    if name != "supervisor-crash":
        assert report["job_active"] == 0
        for stream in ("stdout", "stderr"):
            log = (run / f"{stream}.log").read_bytes()
            assert len(log) == report["logs"][stream]["kept"] <= MAX_LOG and SECRET not in log
    if name.startswith("stdlib"):
        assert (stage / "output" / "candidate.csv").read_bytes() == b"team,total\na,10\nb,3\n"
        for stream in ("stdout", "stderr"):
            assert report["logs"][stream]["truncated"]
            log = (run / f"{stream}.log").read_bytes()
            assert log.startswith(b"*" * len(SECRET)) and log.endswith(b"****")
    if name == "exception":
        assert report["exit_code"] == 1 and b"fixture failure" in (run / "stderr.log").read_bytes()
    if name == "workflow-crash":
        assert report["exit_code"] == 29 and b"exited abruptly" in (run / "stdout.log").read_bytes()
    print(json.dumps({"case": name, "process_handles_signalled": len(handles), **report}))
    return report


def proof(uv):
    assert platform.python_version() == PYTHON_VERSION and platform.machine() == "AMD64"
    uv_version = subprocess.check_output([uv, "--version"], encoding="utf-8").strip()
    print(platform.platform(), platform.python_version(), uv_version)
    with tempfile.TemporaryDirectory(prefix="p5 python proof ") as temporary:
        root = Path(temporary).resolve()
        project = root / "project"
        workspace = root / "workspace"
        project.mkdir()
        workspace.mkdir()
        for name in ("parquet_workflow.py", "parquet_workflow.py.lock", "stdlib_workflow.py"):
            shutil.copyfile(SOURCE / name, project / name)
        offline, pins = uv_checks(uv, root, project)
        stdlib_script = project / "stdlib_workflow.py"
        stdlib = [sys.executable, "-I", "-B", "-u", str(stdlib_script)]
        csv_data = b"team,amount\nb,3\na,4\na,6\n"
        parquet = limited_read(project / "source.parquet", MAX_FILE)
        direct_env = {"python": PYTHON_VERSION, "script": digest(stdlib_script.read_bytes())}
        locked_env = {"python": PYTHON_VERSION, "uv": uv_version, **pins}
        for executable, payload, name, environment in ((stdlib, csv_data, "stdlib", direct_env),
                                                        (offline, parquet, "parquet", locked_env)):
            suffix = "csv" if name == "stdlib" else "parquet"
            for repeat in ("first", "repeat"):
                result = run_case(workspace, f"{name}-{repeat}", executable, "success", payload, suffix, environment)
                if repeat == "first":
                    original = result
                else:
                    assert result == original
            if name == "parquet":
                logs = [json_read(workspace / f"parquet-{repeat}" / "stdout.log") for repeat in ("first", "repeat")]
                assert logs[0] == logs[1] and logs[0]["pyarrow"] == "22.0.0" and logs[0]["python"] == PYTHON_VERSION
                assert (root / "uv-cache").resolve() in Path(logs[0]["exe"]).resolve().parents
        for name, mode in (("exception", "fail"), ("workflow-crash", "crash"), ("invalid", "invalid"),
                           ("oversize", "large")):
            run_case(workspace, name, stdlib, mode, csv_data, "csv", direct_env)
        for name in ("timeout", "cancel", "supervisor-crash"):
            run_case(workspace, name, offline, "hold", parquet, "parquet", locked_env)
        assert (workspace / "parquet-first" / "stage" / "output" / "candidate.parquet").is_file()
        assert digest((project / "parquet_workflow.py.lock").read_bytes()) == pins["lock"]
    assert not root.exists()
    print("Temporary project, cache and workspace removed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    command = parser.add_mutually_exclusive_group(required=True)
    command.add_argument("--uv", type=Path, help="uv executable for the complete proof including one PyPI preparation")
    command.add_argument("--supervise", type=Path, help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.supervise:
        supervise(options.supervise)
    else:
        proof(str(options.uv.resolve(strict=True)))
