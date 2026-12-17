"""Build a code-only Windows update for an installed 1.x offline distribution."""
import argparse
import hashlib
import json
import re
import tempfile
import zipfile
from pathlib import Path

from release_files import release_version, stage_application, write_metadata


def supports_update(base, target):
    if not isinstance(base, str) or not re.fullmatch(r'\d+\.\d+\.\d+', base):
        return False
    installed = tuple(map(int, base.split('.')))
    release = tuple(map(int, target.split('.')))
    return (installed[0] == release[0] == 1 and installed <= release and
            (installed[:2] == release[:2] or (base == '1.1.1' and target == '1.2.0') or (installed[:2] == (1, 0) and release[:2] == (1, 1))))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--base', required=True, type=Path, help='portable.json from the supported full installation')
    args = parser.parse_args()
    output = args.output.resolve()
    metadata = json.loads(args.base.read_text(encoding='utf-8-sig'))
    version = release_version()
    base = metadata.get('version', '')
    if not metadata.get('offline') or not supports_update(base, version):
        parser.error('This installation needs a compatible full offline package before applying the update')
    output.parent.mkdir(parents=True, exist_ok=True)
    instructions = f'''字幕工作室 v{version} · 轻量更新

1. 请先保存并关闭字幕工作室。
2. 已安装 v{base} 完整离线包的用户，将本 ZIP 解压到含「字幕工作室.exe」的应用目录，允许覆盖同名文件。
3. 再次双击「字幕工作室.exe」，顶栏会显示 v{version}。

此包包含应用代码、React 前端、启动器与说明。继续复用安装目录下的 Python、模型和 CUDA 组件。
旧项目直接从原项目目录打开。由 0.3.x 升级时请安装完整离线包。
'''
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        root = Path(directory)
        stage_application(root)
        write_metadata(root, metadata)
        (root / '更新说明.txt').write_text(instructions, encoding='utf-8')
        manifest = []
        with zipfile.ZipFile(output, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for source in sorted(root.rglob('*')):
                if source.is_file():
                    member = source.relative_to(root).as_posix()
                    with source.open('rb') as stream:
                        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
                    manifest.append({'path': member, 'bytes': source.stat().st_size, 'sha256': digest})
                    archive.write(source, member)
            archive.writestr('更新文件_SHA256.json', json.dumps(manifest, ensure_ascii=False, indent=2))
    with output.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    output.with_suffix('.zip.sha256.txt').write_text(digest+'  '+output.name+'\n', encoding='utf-8')
    print(json.dumps({'zip': str(output), 'bytes': output.stat().st_size, 'sha256': digest}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
