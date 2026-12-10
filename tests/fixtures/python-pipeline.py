import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

request = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
seed = request.get('seed', 0)
source = Path(request['input']['file'])
candidate = Path(request['output']['file'])
manifest = Path(request['output']['manifest'])

if seed == 1:
    child = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c',
                              'import time; time.sleep(120)'])
    candidate.write_bytes(b'partial')
    Path('ready.json').write_text(json.dumps([os.getpid(), child.pid]), encoding='utf-8')
    time.sleep(120)
elif seed == 3:
    print('unretained fixture secret ' * 20_000)
    print('unretained fixture secret ' * 20_000, file=sys.stderr)
    raise RuntimeError('unretained exception')
elif seed == 6:
    manifest.write_bytes(b' ' * 4097)
elif seed == 7:
    import pyarrow.parquet as pq
    table = pq.read_table(source)
    pq.write_table(table, candidate, compression='NONE')

if seed != 7:
    shutil.copyfile(source, candidate)
if seed != 6:
    output = candidate.read_bytes()
    manifest.write_text(json.dumps({
        'file': '../request.json' if seed == 2 else candidate.name,
        'sha256': hashlib.sha256(output).hexdigest(), 'bytes': len(output),
        'rowCount': 3 if seed == 4 else 2,
    }), encoding='utf-8')
