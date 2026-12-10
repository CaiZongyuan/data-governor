import csv
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

SECRET = b"proof-secret-token"


def wait_for_descendant(stage):
    program = Path(__file__).resolve()
    subprocess.Popen([sys.executable, "-I", "-B", str(program), str(stage), "child"])
    time.sleep(90)


def main():
    stage = Path(sys.argv[1])
    mode = sys.argv[2]
    if mode == "child":
        subprocess.Popen([sys.executable, "-I", "-B", str(Path(__file__).resolve()), str(stage), "grandchild"])
        (stage / "child.pid").write_text(str(os.getpid()), encoding="ascii")
        time.sleep(90)
        return
    if mode == "grandchild":
        (stage / "grandchild.pid").write_text(str(os.getpid()), encoding="ascii")
        time.sleep(90)
        return

    request = json.loads((stage / "request.json").read_bytes())
    source = stage / request["input"]["path"]
    target = stage / request["output"]
    if mode == "hold":
        target.write_bytes(b"partial candidate")
        (stage / "workflow.pid").write_text(str(os.getpid()), encoding="ascii")
        print("partial candidate created", flush=True)
        wait_for_descendant(stage)
        return
    if mode == "fail":
        target.write_bytes(b"partial candidate")
        sys.stderr.buffer.write(SECRET + b"\n")
        raise RuntimeError("fixture failure after partial write")
    if mode == "crash":
        target.write_bytes(b"partial candidate")
        print("fixture exited abruptly after partial write", flush=True)
        os._exit(29)

    # At least one token straddles the retained byte limit of each stream.
    for stream in (sys.stdout.buffer, sys.stderr.buffer):
        stream.write(SECRET + b"\n" + b"x" * (508 - len(SECRET) - 1))
        stream.write(SECRET[:4])
        stream.flush()
        stream.write(SECRET[4:] + b"x" * (256 * 1024))
        stream.flush()

    try:
        with source.open("ab"):
            raise AssertionError("fixture input was writable")
    except PermissionError:
        pass
    with source.open(newline="", encoding="ascii") as stream:
        totals = {}
        for row in csv.DictReader(stream):
            totals[row["team"]] = totals.get(row["team"], 0) + int(row["amount"])
    with target.open("w", newline="", encoding="ascii") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(("team", "total"))
        writer.writerows(sorted(totals.items()))
    if mode == "large":
        target.write_bytes(b"x" * 65537)
    content = target.read_bytes()
    (target.parent / "manifest.json").write_text(json.dumps({
        "path": "../request.json" if mode == "invalid" else request["output"],
        "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest(), "rows": len(totals),
    }), encoding="utf-8")


if __name__ == "__main__":
    main()
