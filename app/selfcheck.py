"""Opt-in local checks, reporting only allowlisted descriptions, never exceptions or paths."""
import re
import subprocess
import tempfile
from pathlib import Path

from . import acceleration
from .core import UserError
from .processing import ffmpeg_exe
from .whisperx_match import available


def inspect(model, root):
    checks = []

    def add(name, state, message):
        checks.append(dict(name=name, state=state, message=message))

    cards = acceleration.hardware().get('gpus', [])
    drivers = sorted({str(card.get('driver','')) for card in cards
                      if re.fullmatch(r'[0-9]{1,4}(?:\.[0-9]{1,4}){1,3}',str(card.get('driver','')))})
    if not cards:
        add('显卡与驱动','提示','未读到 NVIDIA 设备，可用 CPU。若有独显，请检查设备管理器和驱动。')
    elif not drivers:
        add('显卡与驱动','异常','已发现 NVIDIA 设备，未读到驱动版本。请检查驱动安装后重试。')
    else:
        add('显卡与驱动','正常','已检测到 NVIDIA 设备，驱动版本 '+ '、'.join(drivers))
    try:
        status = acceleration.public_status()
        gpu = status.get('measurements', {}).get('cuda', {})
        if gpu.get('error') or status.get('device') == 'cpu' and gpu and 'seconds' not in gpu:
            add('加速记录','异常','上次显卡测试失败。可先用 CPU，请核对驱动和 GPU 组件。')
        elif status.get('device') in ('cuda','cpu'):
            add('加速记录','提示','上次选择 '+('GPU' if status['device']=='cuda' else 'CPU')+'。本次不启动推理或测速。')
        else:
            add('加速记录','提示','暂无测速记录，首次生成时自动检测。')
    except (OSError,ValueError,AttributeError,TypeError):
        add('加速记录','提示','未能读取历史测速，请在空闲时重新测速。')

    try:
        if not model:
            raise FileNotFoundError()
        for name in ('model.bin','config.json','tokenizer.json'):
            with (Path(model)/name).open('rb') as stream:
                if not stream.read(1):
                    raise ValueError()
        add('识别模型','正常','模型、配置与分词文件可读。未校验完整权重。')
        if available(model):
            add('WhisperX','正常','本地对齐组件版本和英文模型文件已找到。')
        else:
            add('WhisperX','提示','未找到完整英文对齐组件，请核对完整离线包。')
    except (ValueError, OSError):
        add('识别模型','异常','关键文件不可读，请检查识别资源目录或重新解压完整包。')
    try:
        run = subprocess.run([ffmpeg_exe(), '-version'], capture_output=True, timeout=5,
                             creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        if run.returncode or b'ffmpeg version' not in run.stdout.lower():
            raise ValueError()
        add('FFmpeg','正常','本地音视频处理程序可以启动。')
    except (OSError,ValueError,subprocess.SubprocessError,RuntimeError,UserError):
        add('FFmpeg','异常','音视频处理程序无法启动，请核对完整包及安全软件隔离记录。')
    if root is None:
        add('项目读写','提示','打开项目后可检查项目目录。')
    else:
        try:
            with (root/'project.json').open('rb') as stream:
                if not stream.read(1):
                    raise OSError()
            with tempfile.NamedTemporaryFile(dir=root,prefix='.studio-check-') as probe:
                probe.write(b'ok')
                probe.seek(0)
                if probe.read()!=b'ok':
                    raise OSError()
            add('项目读写','正常','项目文件可读，目录临时读写通过。不替换项目文件。')
        except OSError:
            add('项目读写','异常','请检查磁盘空间、目录权限、共享盘连接或同步占用。')
    return checks
