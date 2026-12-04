"""Finalize a clean portable folder and write its redistribution ZIP and hashes."""
import argparse,hashlib,importlib.metadata,json,zipfile
from pathlib import Path

def sha(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(8*1024*1024),b''):h.update(chunk)
    return h.hexdigest()

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--root',required=True);parser.add_argument('--zip',required=True)
    args=parser.parse_args();root=Path(args.root).resolve();archive=Path(args.zip).resolve()
    assert json.loads((root/'portable.json').read_text(encoding='utf-8'))['offline']
    assert not archive.is_relative_to(root),'ZIP must be outside the portable folder'
    files=sorted(p for p in root.rglob('*') if p.is_file() and p.suffix != '.whl'
                 and p.name not in ('direct_url.json','文件清单_SHA256.json'))
    forbidden={'project.json','recent.json','server.json','acceleration.json','ai-config.json','.subtitle-review.lock','.env'}
    assert not (root/'web').exists() and not (root/'prototype').exists(),'Legacy and demo frontends must stay out of the release'
    assert not [str(p) for p in root.rglob('*') if p.name in forbidden or p.is_symlink()
                or getattr(p, 'is_junction', lambda: False)()
                or 'desktop-user-data' in p.parts or '__pycache__' in p.parts or p.suffix in ('.pyc','.tmp')], (
        'Portable folder contains runtime state, cached bytecode, or links')
    versions={d.metadata['Name']:d.version for d in importlib.metadata.distributions(path=[str(root/'.runtime/deps')])}
    (root/'第三方组件版本.json').write_text(json.dumps(versions,ensure_ascii=False,indent=2),encoding='utf-8')
    (root/'requirements.lock.txt').write_text('\n'.join(f'{k}=={v}' for k,v in sorted(versions.items()))+'\n',encoding='utf-8')
    files.extend(root/name for name in ('第三方组件版本.json','requirements.lock.txt') if root/name not in files)
    manifest=[{'path':p.relative_to(root).as_posix(),'bytes':p.stat().st_size,'sha256':sha(p)} for p in files]
    (root/'文件清单_SHA256.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8')
    print('打包文件 '+str(len(manifest)+1),flush=True)
    with zipfile.ZipFile(archive,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=1,allowZip64=True) as z:
        for p in [*files,root/'文件清单_SHA256.json']:
            z.write(p,root.name+'/'+p.relative_to(root).as_posix())
    checksum=sha(archive)
    archive.with_suffix('.zip.sha256.txt').write_text(checksum+'  '+archive.name+'\n',encoding='utf-8')
    print(json.dumps({'zip':str(archive),'bytes':archive.stat().st_size,'sha256':checksum},ensure_ascii=False),flush=True)
if __name__=='__main__':main()
