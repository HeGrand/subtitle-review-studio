"""Build an offline-capable, hash-pinned web installer from a clean portable draft."""
import hashlib, os, subprocess, sys, zipfile
from pathlib import Path
from package_portable import sha

def build(root, out):
    out.mkdir(exist_ok=False)
    parts=out/'components'
    parts.mkdir()
    groups={}
    for p in sorted(root.rglob('*')):
        if not p.is_file(): continue
        name=p.relative_to(root).as_posix()
        if p.is_symlink() or p.name in {'server.json','recent.json','project.json','ai-config.json','acceleration.json','.env'}:
            raise ValueError('Unexpected runtime state')
        if name=='文件清单_SHA256.json': continue
        group='app'
        if name.startswith('.runtime/'):
            folder=name.split('/')[1]
            if folder not in ('desktop','python','models','gpu','deps','whisperx'):
                raise ValueError('Non-component folder')
            group='gpu' if name.startswith('.runtime/whisperx/cuda-deps/') else folder
        groups.setdefault(group,[]).append((p,name))
    manifest=[]
    for kind,items in groups.items():
        chunks=[[]]
        size=0
        for p,name in items:
            n=p.stat().st_size
            if n>1800*1024**2: raise ValueError('A component exceeds limit')
            if size+n>1800*1024**2:
                chunks.append([]);size=0
            chunks[-1].append((p,name))
            size+=n
        for i,chunk in enumerate(chunks):
            z=(out if kind=='app' else parts)/(kind+str(i)+'.zip')
            rows=[]
            with zipfile.ZipFile(z,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=1) as archive:
                for p,name in chunk:
                    archive.write(p,name)
                    rows.append(sha(p)+'|'+name)
            print(z.name,z.stat().st_size,flush=True)
            manifest.append('@'+z.name+'|'+sha(z)+'|'+str(z.stat().st_size))
            manifest.extend(rows)
    (out/'pins.txt').write_text('\n'.join(manifest),encoding='utf8')
    compile_setup(out)

def compile_setup(out):
    from release_files import release_version
    version=release_version()
    info=out/'SetupVersion.cs'
    info.write_text('using System.Reflection;\n[assembly: AssemblyVersion("'+version+'.0")]\n[assembly: AssemblyFileVersion("'+version+'.0")]\n[assembly: AssemblyInformationalVersion("'+version+'")]\n',encoding='utf8')
    compiler=Path(os.environ['SystemRoot'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    subprocess.run([str(compiler),'/nologo','/optimize+','/target:winexe','/platform:x64','/codepage:65001',
                    '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.IO.Compression.dll',
                    '/r:System.IO.Compression.FileSystem.dll','/win32icon:'+str(Path('desktop/studio.ico').resolve()),
                    '/resource:'+str(out/'app0.zip')+',app','/resource:'+str(out/'pins.txt')+',pins',
                    '/out:'+str(out/'Setup.exe'),str(info.resolve()),str(Path('scripts/StudioSetup.cs').resolve())],check=True)
    print('Setup.exe', (out/'Setup.exe').stat().st_size,sha(out/'Setup.exe'))

if __name__=='__main__':
    build(Path(sys.argv[1]),Path(sys.argv[2]))
