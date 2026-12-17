"""Apply a verified code-only Windows update once the workbench and backend exit."""
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import time
from zipfile import ZipFile

LAUNCHER = '字幕工作室.exe'
RESERVED = re.compile(r'(?i)(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)')
MAX_UNPACKED = 96 * 1024 * 1024
TOP_FILES = {LAUNCHER, 'portable.json', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'}
DOCS = {'docs/INSTALL.md', 'docs/RELEASE_NOTES.md'}
MANIFEST_FILES = {'更新说明.txt', '更新文件_SHA256.json'}
REQUIRED = {LAUNCHER, 'portable.json', 'package.json', 'desktop/package.json', 'app/__init__.py',
            'desktop/main.cjs', 'desktop/preload.cjs', 'workbench/dist/index.html'}


def app_file(name):
    path = PurePosixPath(name)
    if name != path.as_posix() or not all(re.fullmatch(r'[\w. -]+', part) and part not in ('.', '..')
                                         and not part.endswith(('.', ' ')) and not RESERVED.match(part)
                                         for part in path.parts):
        return False
    return (name in TOP_FILES or name in DOCS
            or name.startswith('app/') and path.suffix == '.py' and not path.name.startswith('.')
            or name.startswith('app/resources/') and path.suffix == '.md'
            or name.startswith('desktop/') and path.suffix in ('.cjs', '.json', '.ico', '.pem')
            or name.startswith('workbench/dist/') and path.suffix in ('.html', '.svg', '.js', '.css', '.png', '.woff2'))


def wait_for_exit(*pids):
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    for pid in pids:
        handle = kernel.OpenProcess(0x00100000, False, pid)
        if not handle:
            if ctypes.get_last_error() == 87:  # PID has already exited.
                continue
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if kernel.WaitForSingleObject(handle, 30000) != 0:
                raise TimeoutError('字幕工作室尚未完全退出，请关闭后重试。')
        finally:
            kernel.CloseHandle(handle)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def replace_file(source, target):
    for wait in (0.03, 0.07, 0.15, 0.3, None):
        try:
            os.replace(source, target)
            return
        except OSError as error:
            if wait is None or getattr(error, 'winerror', None) not in (5, 32):
                raise
            time.sleep(wait)


def stage(root, pending, current, target, digest):
    installed = read_json(root / 'portable.json')
    if installed.get('version') != current or installed.get('offline') is not True:
        raise ValueError('本机版本已变更，请重新检查更新。')
    archive = pending / 'update.zip'
    with archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('更新文件校验失败。')
    staged = pending / 'files'
    with ZipFile(archive) as bundle:
        entries = bundle.infolist()
        names = {entry.filename.casefold() for entry in entries}
        if len(names) != len(entries) or sum(entry.file_size for entry in entries) > MAX_UNPACKED:
            raise ValueError('更新包包含重复文件或超出大小限制。')
        files = set()
        for entry in entries:
            name = entry.filename
            if name in MANIFEST_FILES:
                continue
            if not app_file(name) or entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16):
                raise ValueError('更新包包含不支持的文件。')
            dest = staged / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(entry) as src, dest.open('xb') as output:
                shutil.copyfileobj(src, output)
            files.add(name)
    if not REQUIRED <= files or any(read_json(staged / name).get('version') != target
                                     for name in ('portable.json', 'package.json', 'desktop/package.json')):
        raise ValueError('更新包版本或必要文件不完整。')
    # Runtime capability flags describe the existing local installation.
    (staged / 'portable.json').write_text(json.dumps({**installed, 'version':target}, ensure_ascii=False), encoding='utf-8')
    return staged, sorted(files, key=lambda name: (name == 'portable.json', name))


def install(root, pending, current, target, digest, replace=replace_file):
    staged, files = stage(root, pending, current, target, digest)
    backup = pending / 'backup'
    applied = []
    try:
        for name in files:
            dest = root / name
            if dest.resolve() != dest.absolute() or not dest.resolve().is_relative_to(root):
                raise ValueError('应用目录包含重定向的更新路径。')
            dest.parent.mkdir(parents=True, exist_ok=True)
            original = backup / name
            exists = dest.exists()
            if exists:
                original.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(dest, original)
            replace(staged / name, dest)
            applied.append((dest, original if exists else None))
    except Exception:
        for dest, original in reversed(applied):
            if original:
                replace_file(original, dest)
            else:
                dest.unlink()
        raise


def main():
    import msvcrt

    root, pending = (Path(value).resolve() for value in sys.argv[1:3])
    current, target, digest, electron_pid, backend_pid = sys.argv[3:]
    result_path = pending.parent / 'last-result.json'
    try:
        with (root / '.runtime' / 'update.guard').open('a+b') as guard:
            guard.seek(0)
            msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1)
            wait_for_exit(int(electron_pid), int(backend_pid))
            install(root, pending, current, target, digest)
        result = {'ok':True,'version':target}
    except Exception as error:
        result = {'ok':False, 'message':'更新未完成。请关闭正在占用应用文件的程序后重试。' + str(error)}
    result_path.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
    subprocess.Popen([str(root / LAUNCHER)], cwd=root)
    if result['ok']:
        shutil.rmtree(pending, ignore_errors=True)


if __name__ == '__main__':
    main()

