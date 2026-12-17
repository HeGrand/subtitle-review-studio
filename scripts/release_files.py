"""Shared application allowlist for the full Windows build and code-only updates."""
import ast
import json
import shutil
from pathlib import Path

from build_launcher import build_launcher

ROOT = Path(__file__).resolve().parents[1]
IGNORE = shutil.ignore_patterns('bench_baseline.py','bench_jobs.py','__pycache__', '*.pyc', '*.map', '*.log', '*.tmp', '*.whl', 'direct_url.json')


def release_version():
    paths = ('package.json', 'desktop/package.json', 'workbench/package.json')
    versions = {json.loads((ROOT / name).read_text(encoding='utf-8'))['version'] for name in paths}
    module = ast.parse((ROOT / 'app/__init__.py').read_text(encoding='utf-8'))
    versions.add(next(ast.literal_eval(node.value) for node in module.body if isinstance(node, ast.Assign)
                      and any(isinstance(target, ast.Name) and target.id == '__version__' for target in node.targets)))
    if len(versions) != 1:
        raise ValueError('Application, desktop, frontend and Python package versions differ')
    return versions.pop()


def stage_application(target):
    version = release_version()
    dist = ROOT / 'workbench/dist'
    if (not (dist / 'studio.svg').is_file() or not (dist / 'index.html').is_file()
            or f'字幕工作室 {version}</title>' not in (dist / 'index.html').read_text(encoding='utf-8')):
        raise ValueError('Build this release with npm run build:workbench first')
    for folder in ('app', 'desktop', 'workbench/dist'):
        shutil.copytree(ROOT / folder, target / folder, ignore=IGNORE)
    for name in ('package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'):
        shutil.copy2(ROOT / name, target / name)
    for name in ('INSTALL.md', 'RELEASE_NOTES.md'):
        path = target / 'docs' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / 'docs' / name, path)
    build_launcher(target / '字幕工作室.exe')
    return version


def write_metadata(target, metadata):
    data = {**metadata, 'version': release_version()}
    (target / 'portable.json').write_text(json.dumps(data, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
