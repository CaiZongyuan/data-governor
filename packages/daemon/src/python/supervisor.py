"""Own the Windows job and the handoff between trusted Python and the Daemon."""

import hashlib
import json
import os
import re
import stat
import sys
import threading
import time
from contextlib import ExitStack, contextmanager
from io import BytesIO
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from windows_job import Job, SYNCHRONIZE, checked, close_handle, open_process, signalled

MAX_DATA = 1024 ** 3
MAX_MANIFEST = 4096
REPARSE_POINT = stat.FILE_ATTRIBUTE_REPARSE_POINT
BOOTSTRAP = """
import runpy, sys
script, packages = sys.argv[1:3]
if packages:
    sys.path.append(packages)
sys.argv[:] = [script, 'request.json']
runpy.run_path(script, run_name='__main__')
"""


class Invalid(Exception):
    pass


def inspect(path, kind):
    info = path.lstat()
    if info.st_file_attributes & REPARSE_POINT or not kind(info.st_mode):
        raise Invalid('PYTHON_INVALID_PATH')
    return info


def transfer(path, target, limit, expected=None):
    info = inspect(path, stat.S_ISREG)
    if info.st_size > limit:
        raise Invalid('PYTHON_FILE_LIMIT')
    digest = hashlib.sha256()
    size = 0
    with path.open('rb') as source:
        before = os.fstat(source.fileno())
        if (before.st_dev, before.st_ino) != (info.st_dev, info.st_ino):
            raise Invalid('PYTHON_INVALID_PATH')
        while chunk := source.read(1024 ** 2):
            size += len(chunk)
            if size > limit:
                raise Invalid('PYTHON_FILE_LIMIT')
            digest.update(chunk)
            if target is not None:
                target.write(chunk)
        after = os.fstat(source.fileno())
        if size != before.st_size or before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns:
            raise Invalid('PYTHON_FILE_CHANGED')
    result = {'bytes': size, 'sha256': digest.hexdigest()}
    if expected is not None and result != expected:
        raise Invalid('PYTHON_FILE_CHANGED')
    return result


def drain(pipe, capture, result, index):
    count = 0
    data = bytearray()
    with pipe:
        while chunk := pipe.read(65536):
            count += len(chunk)
            if capture:
                data.extend(chunk[:max(0, 512 - len(data))])
    result[index] = (count, bytes(data))


def supervise(argv, cwd, env, parent, cancelled, deadline, capture=False):
    if cancelled.is_set() or signalled(parent):
        raise Invalid('PYTHON_CANCELLED')
    if time.monotonic() >= deadline:
        raise Invalid('PYTHON_TIMEOUT')
    result = [None, None]
    with Job() as job, open(os.devnull, 'rb') as null:
        with pipes() as (stdout, stderr):
            job.launch(argv, cwd, env, null, stdout[1], stderr[1])
            stdout[1].close()
            stderr[1].close()
            readers = [threading.Thread(target=drain, args=(stream[0], capture, result, index), daemon=True)
                       for index, stream in enumerate((stdout, stderr))]
            for reader in readers:
                reader.start()
            outcome = 'exit'
            exit_code = None
            while exit_code is None:
                if cancelled.is_set() or signalled(parent):
                    outcome = 'cancelled'
                    break
                if time.monotonic() >= deadline:
                    outcome = 'timeout'
                    break
                exit_code = job.exit_code(20)
            if job.active():
                job.stop()
            if exit_code is None:
                exit_code = job.exit_code(5000)
            if exit_code is None:
                raise Invalid('PYTHON_SUPERVISOR_FAILED')
            for reader in readers:
                reader.join(timeout=5)
                if reader.is_alive():
                    raise Invalid('PYTHON_SUPERVISOR_FAILED')
    return dict(exitCode=exit_code, stdoutBytes=result[0][0], stderrBytes=result[1][0], outcome=outcome), result[0][1]


@contextmanager
def pipes():
    with ExitStack() as stack:
        pairs = []
        for _ in range(2):
            read_fd, write_fd = os.pipe()
            pairs.append((stack.enter_context(os.fdopen(read_fd, 'rb')), stack.enter_context(os.fdopen(write_fd, 'wb'))))
        yield pairs


def environment(stage):
    system_root = os.environ['SystemRoot']
    temp = stage / 'temp'
    temp.mkdir()
    return {
        'SystemRoot': system_root, 'WINDIR': system_root, 'TEMP': str(temp), 'TMP': str(temp),
        'PATH': str(Path(system_root) / 'System32'), 'UV_NO_PROGRESS': '1',
    }


def prepare(settings, stage, env, launch):
    root = Path(sys.executable).parent
    if sys.implementation.name != 'cpython' or Path(sys.base_prefix) != root or any(
            not Path(entry).is_absolute() or not Path(entry).resolve().is_relative_to(root) for entry in sys.path[1:]):
        raise Invalid('PYTHON_INTERPRETER_LAYOUT')
    result = {'pythonVersion': sys.version}
    if settings.get('uv'):
        script = stage / 'bundle' / 'script.py'
        requirements = stage / 'requirements.txt'
        command = [settings['uv'], '--no-config', '--cache-dir', str(stage / 'cache'), '--no-python-downloads']

        def uv(args, capture=False):
            diagnostics, stdout = launch(command + args, capture)
            if diagnostics['outcome'] != 'exit':
                raise Invalid('PYTHON_TIMEOUT' if diagnostics['outcome'] == 'timeout' else 'PYTHON_CANCELLED')
            if diagnostics['exitCode']:
                raise Invalid('PYTHON_DEPENDENCY_PREPARATION_FAILED')
            return stdout

        version = uv(['--version'], True).decode('ascii').strip()
        if not re.fullmatch(r'uv [0-9][ -~]{1,250}', version):
            raise Invalid('PYTHON_UV_VERSION')
        uv(['--offline', 'lock', '--check', '--script', str(script), '--python', sys.executable])
        uv(['--offline', 'export', '--locked', '--script', str(script), '--output-file', str(requirements)])
        uv(['pip', 'sync', '--require-hashes', '--no-build', '--link-mode', 'copy', '--python', sys.executable,
            '--target', str(stage / 'bundle' / 'packages'), str(requirements)])
        result['uvVersion'] = version
    return result


def run(settings, stage, launch, report):
    if settings['input']['bytes'] > MAX_DATA:
        raise Invalid('PYTHON_FILE_LIMIT')
    input_path = stage / 'input.parquet'
    with input_path.open('xb') as staged:
        source = Path(settings['source'])
        inspect(source.parent, stat.S_ISDIR)
        transfer(source, staged, MAX_DATA, settings['input'])
    input_path.chmod(stat.S_IREAD)
    output_dir = stage / 'output'
    output_dir.mkdir()
    request = {'input': {'file': 'input.parquet', **settings['input']}, 'output': {
        'file': 'output/candidate.parquet', 'manifest': 'output/manifest.json'}}
    if 'seed' in settings:
        request['seed'] = settings['seed']
    (stage / 'request.json').write_text(json.dumps(request), encoding='utf-8')
    diagnostics, _ = launch([sys.executable, '-I', '-S', '-B', '-u', '-X', 'utf8', '-c', BOOTSTRAP,
                             settings['script'], settings['packages']])
    report['diagnostics'] = diagnostics
    if diagnostics['outcome'] != 'exit':
        raise Invalid('PYTHON_TIMEOUT' if diagnostics['outcome'] == 'timeout' else 'PYTHON_CANCELLED')
    if diagnostics['exitCode']:
        raise Invalid('PYTHON_SCRIPT_FAILED')
    inspect(stage.parent, stat.S_ISDIR)
    inspect(stage, stat.S_ISDIR)
    transfer(input_path, None, MAX_DATA, settings['input'])
    inspect(output_dir, stat.S_ISDIR)
    if {entry.name for entry in output_dir.iterdir()} != {'candidate.parquet', 'manifest.json'}:
        raise Invalid('PYTHON_INVALID_MANIFEST')
    manifest_bytes = BytesIO()
    transfer(output_dir / 'manifest.json', manifest_bytes, MAX_MANIFEST)
    try:
        manifest = json.loads(manifest_bytes.getvalue())
    except (UnicodeError, ValueError):
        raise Invalid('PYTHON_INVALID_MANIFEST') from None
    if (not isinstance(manifest, dict) or set(manifest) != {'file', 'sha256', 'bytes', 'rowCount'} or
            manifest['file'] != 'candidate.parquet' or not isinstance(manifest['sha256'], str) or
            not re.fullmatch(r'[a-f0-9]{64}', manifest['sha256']) or
            type(manifest['bytes']) is not int or not 0 < manifest['bytes'] <= MAX_DATA or
            type(manifest['rowCount']) is not int or not 0 <= manifest['rowCount'] <= 2 ** 53 - 1):
        raise Invalid('PYTHON_INVALID_MANIFEST')
    candidate = output_dir / 'candidate.parquet'
    if inspect(candidate, stat.S_ISREG).st_nlink != 1:
        raise Invalid('PYTHON_INVALID_PATH')
    target_path = Path(settings['target'])
    inspect(target_path.parent, stat.S_ISDIR)
    with target_path.open('xb') as target:
        fingerprint = transfer(candidate, target, MAX_DATA, {'bytes': manifest['bytes'], 'sha256': manifest['sha256']})
    report['candidate'] = {**fingerprint, 'rowCount': manifest['rowCount']}


def main():
    settings = json.loads(sys.argv[1])
    stage = Path.cwd()
    cancelled = threading.Event()

    def watch():
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            cancelled.set()

    report = {}
    parent = None
    try:
        parent = checked(open_process(SYNCHRONIZE, False, settings['parentPid']))
        with (stage / '.supervisor').open('xb'):
            threading.Thread(target=watch, daemon=True).start()
            env = environment(stage)
            deadline = time.monotonic() + settings['timeoutMs'] / 1000

            def launch(argv, capture=False):
                return supervise(argv, stage, env, parent, cancelled, deadline, capture)

            if settings['mode'] == 'prepare':
                report.update(prepare(settings, stage, env, launch))
            else:
                run(settings, stage, launch, report)
    except Invalid as error:
        report['error'] = str(error)
    except (FileNotFoundError, NotADirectoryError):
        report['error'] = 'PYTHON_INVALID_PATH'
    except Exception:
        report['error'] = 'PYTHON_SUPERVISOR_FAILED'
    finally:
        if parent:
            close_handle(parent)
    print(json.dumps(report))


if __name__ == '__main__':
    main()
