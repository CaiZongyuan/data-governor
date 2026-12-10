"""Win32 process-tree owner for trusted local execution on Windows x64."""

import ctypes as c
import msvcrt
import os
import subprocess
import time
from ctypes import wintypes as w


class BasicLimits(c.Structure):
    _fields_ = [("processTime", c.c_int64), ("jobTime", c.c_int64), ("flags", w.DWORD),
                ("minWorkingSet", c.c_size_t), ("maxWorkingSet", c.c_size_t),
                ("activeProcessLimit", w.DWORD), ("affinity", c.c_size_t),
                ("priority", w.DWORD), ("scheduling", w.DWORD)]


class ExtendedLimits(c.Structure):
    _fields_ = [("basic", BasicLimits), ("ioCounters", c.c_uint64 * 6),
                ("processMemory", c.c_size_t), ("jobMemory", c.c_size_t),
                ("peakProcessMemory", c.c_size_t), ("peakJobMemory", c.c_size_t)]


class Accounting(c.Structure):
    _fields_ = [("times", c.c_int64 * 4), ("pageFaults", w.DWORD), ("total", w.DWORD),
                ("active", w.DWORD), ("terminated", w.DWORD)]


class StartupInfo(c.Structure):
    _fields_ = [("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR),
                ("title", w.LPWSTR), ("geometry", w.DWORD * 7), ("flags", w.DWORD),
                ("showWindow", w.WORD), ("reservedBytes", w.WORD), ("reservedPtr", c.c_void_p),
                ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE)]


class StartupInfoEx(c.Structure):
    _fields_ = [("startup", StartupInfo), ("attributes", c.c_void_p)]


class ProcessInfo(c.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


kernel = c.WinDLL("kernel32", use_last_error=True)


def bind(name, result, *arguments):
    function = getattr(kernel, name)
    function.restype = result
    function.argtypes = arguments
    return function


create_job = bind("CreateJobObjectW", w.HANDLE, c.c_void_p, w.LPCWSTR)
set_job = bind("SetInformationJobObject", w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD)
query_job = bind("QueryInformationJobObject", w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p)
terminate_job = bind("TerminateJobObject", w.BOOL, w.HANDLE, w.UINT)
init_attributes = bind("InitializeProcThreadAttributeList", w.BOOL, c.c_void_p, w.DWORD, w.DWORD, c.POINTER(c.c_size_t))
update_attribute = bind("UpdateProcThreadAttribute", w.BOOL, c.c_void_p, w.DWORD, c.c_size_t, c.c_void_p,
                        c.c_size_t, c.c_void_p, c.c_void_p)
delete_attributes = bind("DeleteProcThreadAttributeList", None, c.c_void_p)
create_process = bind("CreateProcessW", w.BOOL, w.LPCWSTR, w.LPWSTR, c.c_void_p, c.c_void_p, w.BOOL, w.DWORD,
                      c.c_void_p, w.LPCWSTR, c.POINTER(StartupInfoEx), c.POINTER(ProcessInfo))
open_process = bind("OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
wait = bind("WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
get_exit_code = bind("GetExitCodeProcess", w.BOOL, w.HANDLE, c.POINTER(w.DWORD))
close_handle = bind("CloseHandle", w.BOOL, w.HANDLE)

JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000D
PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002
STARTF_USESTDHANDLES = 0x100
EXTENDED_STARTUPINFO_PRESENT = 0x80000
CREATE_UNICODE_ENVIRONMENT = 0x400
CREATE_NO_WINDOW = 0x08000000
SYNCHRONIZE = 0x100000
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258


def checked(value):
    if not value:
        raise c.WinError(c.get_last_error())
    return value


def signalled(handle, milliseconds=0):
    result = wait(handle, milliseconds)
    if result == WAIT_TIMEOUT:
        return False
    if result != WAIT_OBJECT_0:
        raise c.WinError(c.get_last_error())
    return True


class Job:
    def __enter__(self):
        self.handle = checked(create_job(None, None))
        self.process = None
        limits = ExtendedLimits()
        limits.basic.flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        try:
            checked(set_job(self.handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, c.byref(limits), c.sizeof(limits)))
        except OSError:
            close_handle(self.handle)
            raise
        return self

    def __exit__(self, *_):
        # The job handle is private. Closing it also covers unexpected supervisor exit.
        close_handle(self.handle)
        if self.process:
            close_handle(self.process.process)

    def launch(self, argv, cwd, env, stdin, stdout, stderr):
        size = c.c_size_t()
        init_attributes(None, 2, 0, c.byref(size))  # First call obtains the buffer size.
        attributes = c.create_string_buffer(size.value)
        checked(init_attributes(attributes, 2, 0, c.byref(size)))
        try:
            handles = (w.HANDLE * 3)(*(msvcrt.get_osfhandle(stream.fileno()) for stream in (stdin, stdout, stderr)))
            for handle in handles:
                os.set_handle_inheritable(handle, True)
            jobs = (w.HANDLE * 1)(self.handle)
            checked(update_attribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, c.sizeof(jobs), None, None))
            checked(update_attribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, c.sizeof(handles), None, None))
            startup = StartupInfoEx()
            startup.startup.cb = c.sizeof(startup)
            startup.startup.flags = STARTF_USESTDHANDLES
            startup.startup.stdin, startup.startup.stdout, startup.startup.stderr = handles
            startup.attributes = c.cast(attributes, c.c_void_p)
            command = c.create_unicode_buffer(subprocess.list2cmdline(argv))
            block = c.create_unicode_buffer("\0".join(f"{key}={env[key]}" for key in sorted(env, key=str.upper)) + "\0")
            flags = CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW
            process = ProcessInfo()
            checked(create_process(argv[0], command, None, None, True, flags, block, str(cwd),
                                   c.byref(startup), c.byref(process)))
            self.process = process
            close_handle(process.thread)
            return process.pid
        finally:
            delete_attributes(attributes)

    def active(self):
        accounting = Accounting()
        checked(query_job(self.handle, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, c.byref(accounting),
                          c.sizeof(accounting), None))
        return accounting.active

    def exit_code(self, milliseconds=0):
        code = w.DWORD()
        if not signalled(self.process.process, milliseconds):
            return None
        checked(get_exit_code(self.process.process, c.byref(code)))
        return code.value

    def stop(self):
        started = time.monotonic()
        checked(terminate_job(self.handle, 1))
        while self.active():
            if time.monotonic() - started > 5:
                raise TimeoutError("Windows job did not drain")
            time.sleep(0.01)
        return round((time.monotonic() - started) * 1000, 1)
