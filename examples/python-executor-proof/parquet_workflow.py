# /// script
# requires-python = "==3.13.14"
# dependencies = ["pyarrow==22.0.0"]
# ///

import hashlib
import json
import os
import platform
import subprocess
import sys
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq


def main():
    if sys.argv[1] == "probe":
        pq.write_table(pa.table({"team": ["b", "a", "a"], "amount": [3, 4, 6]}), sys.argv[2], compression="NONE")
        print(json.dumps({"python": platform.python_version(), "pyarrow": pa.__version__}))
        return

    stage = Path(sys.argv[1])
    if sys.argv[2] == "hold":
        (stage / "parquet.pid").write_text(str(os.getpid()), encoding="ascii")
        stdlib_fixture = Path(__file__).with_name("stdlib_workflow.py")
        subprocess.run([sys.executable, "-I", "-B", "-u", str(stdlib_fixture), str(stage), "hold"], check=True)
        return

    request = json.loads((stage / "request.json").read_bytes())
    source = stage / request["input"]["path"]
    target = stage / request["output"]
    table = pq.read_table(source)
    sums = table.group_by("team", use_threads=False).aggregate([("amount", "sum")])
    sums = sums.rename_columns(["team", "total"]).sort_by("team")
    pq.write_table(sums, target, compression="NONE")
    content = target.read_bytes()
    (target.parent / "manifest.json").write_text(json.dumps({
        "path": request["output"], "bytes": len(content),
        "sha256": hashlib.sha256(content).hexdigest(), "rows": sums.num_rows,
    }), encoding="utf-8")

    # Independently expect these sums, including during the same-environment repeat.
    assert pq.read_table(target).to_pylist() == [{"team": "a", "total": 10}, {"team": "b", "total": 3}]
    print(json.dumps({"python": platform.python_version(), "pyarrow": pa.__version__, "exe": sys.executable}))


if __name__ == "__main__":
    main()
