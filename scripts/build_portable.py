"""Build an isolated Windows x64 offline distribution; never copy user runtime state."""
import argparse,shutil,subprocess,sys
from pathlib import Path
from release_files import IGNORE, stage_application, write_metadata

APP=Path(__file__).resolve().parents[1]
def write(path,text):
    path.parent.mkdir(parents=True,exist_ok=True);path.write_text(text,encoding='utf-8')
def fetch(url,path):
    if not path.exists():
        print('下载 '+url,flush=True)
        temp=path.with_suffix(path.suffix+'.part')
        subprocess.run(['curl.exe','--fail','--silent','--show-error','--location','--retry','2','--connect-timeout','15','--max-time','900','--continue-at','-','--output',str(temp),url],check=True)
        temp.replace(path)
def main():
    parser=argparse.ArgumentParser();parser.add_argument('--output',required=True);parser.add_argument('--model');parser.add_argument('--vc-redist')
    parser.add_argument('--runtime-source', type=Path, help='Reuse only runtime components and licenses from a verified portable directory')
    parser.add_argument('--whisperx-checkpoint', help='Include the tested local WhisperX stack and this English model')
    parser.add_argument('--whisperx-cuda-deps', type=Path, help='Optional CUDA torch and torchaudio for this Python version')
    args=parser.parse_args()
    if not args.runtime_source and (not args.model or not args.vc_redist):
        parser.error('--model and --vc-redist are required when assembling a new runtime')
    if args.whisperx_cuda_deps and (not (args.whisperx_checkpoint or args.runtime_source) or not
            all((args.whisperx_cuda_deps / name).is_file() for name in ('torch/lib/torch_cuda.dll', 'torchaudio/__init__.py'))):
        parser.error('--whisperx-cuda-deps needs the English checkpoint and a CUDA torch/torchaudio installation')
    out=Path(args.output).resolve();out.mkdir(parents=True,exist_ok=True)
    root=out/'字幕工作室_Windows便携版';root.mkdir(exist_ok=False)
    runtime=root/'.runtime';runtime.mkdir()
    version=stage_application(root)
    if args.runtime_source:
        source=args.runtime_source.resolve()
        for name in ('python','deps','desktop','models','gpu','whisperx'):
            component=source/'.runtime'/name
            if component.is_dir():
                shutil.copytree(component,runtime/name,ignore=IGNORE)
        if not (runtime/'desktop').exists() and source == APP:
            shutil.copytree(APP/'node_modules/electron/dist',runtime/'desktop',ignore=IGNORE)
        shutil.copytree(source/'第三方组件说明',root/'第三方组件说明',ignore=IGNORE)
    else:
        build_runtime(out, root, args)
    if args.whisperx_cuda_deps:
        shutil.copytree(args.whisperx_cuda_deps, runtime/'whisperx/cuda-deps', dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns('__pycache__','*.pyc','*.pdb','*.lib','bin','Scripts','include','direct_url.json'))
    for name in ('desktop/electron.exe','python/python.exe','models/faster-whisper-large-v3-turbo/model.bin'):
        if not (runtime/name).is_file():
            raise ValueError('Missing required offline runtime file: '+name)
    python_tag=next((path.stem.removeprefix('python') for path in (runtime/'python').glob('python*._pth')), '')
    python_version='.'.join((python_tag[:1],python_tag[1:])) if python_tag else ''
    write_metadata(root, {'name':'字幕工作室','platform':'Windows x64','python':python_version,'offline':True,
                          'acceleration':'auto-benchmark','model':'faster-whisper-large-v3-turbo',
                          'whisperx':(runtime/'whisperx/checkpoints').is_dir(),
                          'whisperx_cuda':(runtime/'whisperx/cuda-deps/torch/lib/torch_cuda.dll').is_file()})
    write(root/'先读我.txt',f'字幕工作室 v{version} · Windows x64\n\n'
          '完整解压到可写目录后，双击「字幕工作室.exe」。请将项目放在应用目录之外。\n'
          '完整离线包已包含本地识别组件。首次识别会检查可用设备，有兼容 NVIDIA 显卡和驱动时可用 GPU。\n'
          '在「生成」导入视频和文稿，完成匹配后进入「听改」，在「审片」连续通看，最后从「导出」写出 SRT。已有 0.3.x 和 1.0.0 项目可直接打开。\n'
          '需要外部 AI 时可在设置中添加服务，或复制剧本与提示词。\n'
          '详细安装和轻量更新方法见 docs/INSTALL.md。\n')
    print('构建完成 '+str(root),flush=True)


def build_runtime(out, root, args):
    runtime=root/'.runtime'
    cache=out/'构建下载';cache.mkdir(exist_ok=True)
    py=runtime/'python';py.mkdir()
    # Relocate the verified local CPython runtime and matching binary wheels.
    # Explicit _pth isolation prevents registry/site-package/host-Python dependencies.
    base=Path(sys.base_prefix);version=f'{sys.version_info.major}{sys.version_info.minor}'
    for name in ('python.exe','pythonw.exe','python3.dll',f'python{version}.dll','LICENSE.txt'):
        shutil.copy2(base/name,py/name)
    shutil.copytree(base/'Lib',py/'Lib',ignore=shutil.ignore_patterns('site-packages','test','tests','idlelib','tkinter','ensurepip','__pycache__','*.pyc'))
    shutil.copytree(base/'DLLs',py/'DLLs',ignore=shutil.ignore_patterns('_test*','_ctypes_test*','_tkinter*','tcl*','tk*','*.pdb','*.lib'))
    write(py/f'python{version}._pth','Lib\nDLLs\n.\n..\\..\n..\\deps\n')
    shutil.copytree(APP/'.runtime/deps',runtime/'deps',ignore=shutil.ignore_patterns('__pycache__','*.pyc','bin','Scripts','*.lib','*.pdb'))
    if (APP/'.runtime/gpu').exists():
        shutil.copytree(APP/'.runtime/gpu',runtime/'gpu',ignore=shutil.ignore_patterns('__pycache__','*.pyc','*.lib','*.pdb','include'))
    desktop=APP/'node_modules/electron/dist'
    if (desktop/'electron.exe').exists():shutil.copytree(desktop,runtime/'desktop')
    # Application-local redistributable DLLs: no system installation or administrator rights.
    vc=Path(args.vc_redist)
    for folder in vc.iterdir():
        if folder.is_dir() and folder.name.lower().endswith(('.crt','.openmp')):
            for dll in folder.glob('*.dll'):shutil.copy2(dll,py/dll.name)
    if not (py/'msvcp140.dll').exists():raise ValueError('No x64 Visual C++ CRT redistributables found')
    model=runtime/'models/faster-whisper-large-v3-turbo';model.mkdir(parents=True)
    for name in ('config.json','model.bin','preprocessor_config.json','tokenizer.json','vocabulary.json'):
        shutil.copyfile(Path(args.model)/name,model/name)  # Dereference local cache links.
    for name in ('LICENSE','THIRD_PARTY_NOTICES.md'):
        if (APP/name).exists():shutil.copy2(APP/name,root/name)
    notices=root/'第三方组件说明';notices.mkdir()
    for name,url in [('Whisper模型_MIT许可证.txt','https://raw.githubusercontent.com/openai/whisper/main/LICENSE'),('模型来源说明.md','https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo/raw/main/README.md')]:
        fetch(url,cache/name);shutil.copy2(cache/name,notices/name)
    if args.whisperx_checkpoint:
        from package_whisperx_runtime import stage_whisperx
        license_file = cache/'wav2vec2-MIT.txt'
        fetch('https://raw.githubusercontent.com/pytorch/fairseq/ce6c9eeae163ac04b79539c78e74f292f29eaa18/LICENSE', license_file)
        stage_whisperx(root, args.whisperx_checkpoint, license_file)
    write(notices/'组件说明.txt','CPython运行时由本机已验证安装独立复制，使用_pth隔离，不读取系统Python或用户site-packages；许可证见.runtime/python/LICENSE.txt。\n各Python组件的许可证随.runtime/deps中的dist-info保留。\nFFmpeg许可证和来源说明随imageio_ffmpeg组件保留。\nMicrosoft Visual C++运行库使用Visual Studio Redist/MSVC/x64的应用本地可再发行DLL，不包含开发工具。\n模型：mobiuslabsgmbh/faster-whisper-large-v3-turbo，保留来源及Whisper MIT许可。\n')
if __name__=='__main__':main()
