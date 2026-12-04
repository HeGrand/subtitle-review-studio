"""Compile the Windows GUI launcher with the system .NET Framework compiler."""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

APP = Path(__file__).resolve().parents[1]


def build_launcher(target):
    target = Path(target)
    compiler = Path(os.environ['SystemRoot']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    icon = APP / 'desktop/studio.ico'
    version = json.loads((APP / 'desktop/package.json').read_text(encoding='utf-8'))['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('The launcher needs a three-part release version')
    with tempfile.TemporaryDirectory(dir=target.parent) as directory:
        assembly = Path(directory) / 'AssemblyInfo.cs'
        assembly.write_text(
            'using System.Reflection;\n[assembly: AssemblyProduct("字幕工作室")]\n'
            f'[assembly: AssemblyVersion("{version}.0")]\n[assembly: AssemblyFileVersion("{version}.0")]\n'
            f'[assembly: AssemblyInformationalVersion("{version}")]\n', encoding='utf-8')
        subprocess.run([str(compiler), '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
                        '/codepage:65001', '/reference:System.Windows.Forms.dll', f'/out:{target}', f'/win32icon:{icon}',
                        str(APP / 'scripts/StudioLauncher.cs'), str(assembly)], check=True)


if __name__ == '__main__':
    build_launcher(APP / '字幕工作室.exe')
