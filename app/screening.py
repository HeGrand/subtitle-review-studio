"""Private viewing history. Never part of project.json, revision or exports."""
from pathlib import Path
import math

from .core import APP_ROOT, UserError, atomic_json, digest, read_json


def _file(project):
    key = digest([project.data['project_id'], str(project.root.resolve()).casefold()])
    return APP_ROOT / '.runtime' / 'screening' / (key + '.json')


def _read(project):
    try:
        data = read_json(_file(project))
        if isinstance(data, dict) and isinstance(data.get('positions'), dict):
            return data
    except (OSError, ValueError):
        pass
    return {'positions': {}}


def _identity(item):
    path = Path(item.get('media') or item.get('audio') or '')
    if not path.is_file():
        return ''
    stat = path.stat()
    return digest([str(path), item.get('media_fingerprint'), stat.st_mtime_ns, stat.st_size,
                   item.get('audio'), item.get('duration_ms')])


def resume(project, episode, prefer_last=False):
    history = _read(project)
    episodes = project.data['episodes']
    last = history.get('last')
    if prefer_last and isinstance(last,str) and last in episodes:
        episode = last
    item = episodes.get(episode, {})
    saved = history['positions'].get(episode)
    try:
        identity = _identity(item)
    except OSError:
        identity = ''
    position = saved.get('ms') if identity and isinstance(saved, dict) and saved.get('media') == identity else 0
    if type(position) is not int or not 0 <= position < (item.get('duration_ms') or 86400000):
        position = 0
    return dict(episode=episode, ms=position, media=identity)


def frame_rate(item):
    fps = None
    if Path(item.get('media') or '').suffix.lower() in {'.mp4','.webm','.mov','.avi','.mkv'}:
        try:
            import av
            with Path(item['media']).open('rb') as stream, av.open(stream, options={'protocol_whitelist':'file,pipe'}) as container:
                rate = float(container.streams.video[0].average_rate or 0)
                if math.isfinite(rate) and 1 <= rate <= 240:
                    fps = rate
        except (ImportError, OSError, ValueError, IndexError, RuntimeError, ZeroDivisionError):
            pass
    return fps


def remember(project, episode, media, ms):
    item = project.data['episodes'].get(episode)
    if not item or type(ms) is not int or ms < 0 or not media or media != _identity(item):
        raise UserError('素材已变化，本次审片位置未记录。')
    history = _read(project)
    history['positions'][episode] = {'media':media, 'ms':ms}
    history['last'] = episode
    path = _file(project)
    path.parent.mkdir(exist_ok=True,parents=True)
    atomic_json(path,history)
    return {'ok':True}
