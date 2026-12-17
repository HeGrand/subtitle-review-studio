from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime, timezone, timedelta
from pathlib import Path
from . import __version__

APP_ROOT = Path(__file__).resolve().parents[1]
SCHEMA = 1
MEDIA_EXT = {'.mp4', '.mkv', '.mov', '.avi', '.webm', '.wav', '.mp3', '.m4a', '.flac', '.aac'}
MARKERS = re.compile(r'【(?:人工审核|人工复核)[^】]*】|\[(?:REVIEW|ISSUE)[^\]]*\]', re.I)
FILE_WRITE_LOCK = threading.RLock()
FILE_RETRY_DELAYS = (.03, .06, .09, .12, .16, .20, .25, .30)


class UserError(Exception):
    pass


def now():
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec='milliseconds')


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def file_access_busy(error):
    code = getattr(error, 'winerror', None)
    return code in (5, 32) or (code is None and isinstance(error, PermissionError) and os.name == 'nt')


def retry_file_access(operation):
    for delay in FILE_RETRY_DELAYS:
        try:
            return operation()
        except OSError as error:
            if not file_access_busy(error):
                raise
            time.sleep(delay)
    return operation()


def discard_temp(path):
    try:
        retry_file_access(lambda: path.unlink(missing_ok=True))
    except OSError:
        pass


def replace_file(temp, path, *, before_replace=None):
    def replace():
        if before_replace:
            before_replace()
        os.replace(temp, path)
    with FILE_WRITE_LOCK:
        try:
            retry_file_access(replace)
        except BaseException:
            discard_temp(temp)
            raise


def atomic_write(path, write, *, before_replace=None):
    path = Path(path)
    with FILE_WRITE_LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
        try:
            retry_file_access(lambda: write(temp))
        except BaseException:
            discard_temp(temp)
            raise
        replace_file(temp, path, before_replace=before_replace)


def atomic_json(path, data, *, before_replace=None):
    def write(temp):
        with temp.open('w', encoding='utf-8', newline='\n') as f:
            json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
    atomic_write(path, write, before_replace=before_replace)


def digest(data):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def fingerprint(path, full=False):
    p = Path(path)
    st = p.stat()
    h = hashlib.sha256()
    with p.open('rb') as f:
        if full or st.st_size < 4 * 1024 * 1024:
            while b := f.read(1024 * 1024):
                h.update(b)
            mode = 'sha256'
        else:
            # Large media: size + three sampled regions, explicitly labelled as sampled.
            for offset in (0, st.st_size // 2, max(0, st.st_size - 1024 * 1024)):
                f.seek(offset)
                h.update(f.read(1024 * 1024))
            mode = 'sampled-sha256'
    return {'size': st.st_size, 'hash': h.hexdigest(), 'mode': mode}


def same_file(path, fp):
    return fingerprint(path, fp['mode'] == 'sha256') == fp


def inside(path, root):
    return Path(path).resolve().is_relative_to(Path(root).resolve())


def external_directory(path):
    p = Path(path).expanduser().resolve()
    if inside(p, APP_ROOT):
        raise UserError('项目和导出必须保存在程序目录以外，请另选文件夹。')
    if not p.is_dir():
        raise UserError('文件夹不存在。')
    return p


def stamp(ms):
    ms = round(ms)
    return f'{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}'


def parse_time(value):
    m = re.fullmatch(r'(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})', value.strip())
    if not m or int(m[2]) > 59 or int(m[3]) > 59:
        raise UserError(f'非法时间码：{value}')
    h, mi, s, ms = map(int, m.groups())
    return ((h * 60 + mi) * 60 + s) * 1000 + ms


def parse_srt(path):
    try:
        raw = Path(path).read_text(encoding='utf-8-sig').replace('\r\n', '\n').replace('\r', '\n')
    except UnicodeError:
        raise UserError('字幕须为 UTF-8 编码，请转换后导入。')
    if not raw.strip():
        raise UserError('字幕文件为空。')
    rows, warnings = [], []
    seen = set()
    for i, block in enumerate(re.split(r'\n\s*\n', raw.strip()), 1):
        lines = block.splitlines()
        if len(lines) < 3 or not lines[0].strip().isdigit() or ' --> ' not in lines[1]:
            raise UserError(f'第 {i} 个字幕块无法解析，请先修复格式。')
        number = int(lines[0].strip())
        start, end = lines[1].split(' --> ', 1)
        start, end = parse_time(start), parse_time(end)
        if number in seen:
            warnings.append(f'重复序号 {number}；使用独立稳定ID，不以序号定位修改。')
        seen.add(number)
        if number != i:
            warnings.append(f'第{i}块原序号为{number}，导出时重新编号。')
        text = '\n'.join(lines[2:]).strip()
        if MARKERS.search(text):
            raise UserError(f'第{number}条含旧审核标记，请选择干净SRT基线。')
        rows.append({'source_number': number, 'text': text, 'start_ms': start, 'end_ms': end, 'deleted': False})
    return rows, warnings


def normalize_episode(value):
    match = re.fullmatch(r'(\d{1,6})([A-Za-z]?)', str(value).strip())
    if not match or int(match[1]) < 1:
        return None
    return f'{int(match[1]):02}{match[2].upper()}'


def episode_order(value):
    match = re.fullmatch(r'(\d+)([A-Za-z]?)', value)
    return (int(match[1]), match[2].upper()) if match else (float('inf'), value)


def episode_key(name):
    stem = Path(name).stem
    stem = re.sub(r'(\d[a-z]?)[ ._-]*v\d+(?![a-z0-9])', r'\1', stem, flags=re.I)
    stem = re.sub(r'(?<![a-z0-9])v\d+(?![a-z0-9])', '', stem, flags=re.I)
    m = re.search(r'(?:episode|ep|第)\s*(\d+(?:[a-z](?![a-z0-9]))?)', stem, re.I)
    if not m:
        numbers = re.findall(r'\d+(?:[A-Za-z](?![A-Za-z0-9]))?', stem)
        if len(numbers) != 1:
            return None
        return normalize_episode(numbers[0])
    return normalize_episode(m[1])


def scan_pairs(media_dir='', srt_dir=''):
    groups, unassigned = {}, []
    for folder, kind in ((media_dir, 'media'), (srt_dir, 'srt')):
        if not folder:
            continue
        root = Path(folder)
        if not root.is_dir():
            raise UserError(f'素材文件夹不可访问：{folder}')
        for p in sorted(root.rglob('*')):
            if not p.is_file() or (p.suffix.lower() not in MEDIA_EXT if kind == 'media' else p.suffix.lower() != '.srt'):
                continue
            key = episode_key(p.name)
            if not key:
                unassigned.append({'path': str(p), 'kind': kind, 'reason': '集数不明确，请逐集指定'})
                continue
            g = groups.setdefault(key, {'episode': key, 'media': [], 'srt': [], 'warnings': []})
            g[kind].append(str(p))
            if not p.stat().st_size:
                g['warnings'].append('空文件：' + p.name)
    for g in groups.values():
        for kind, label in [('media', '音视频'), ('srt', '字幕')]:
            if len(g[kind]) != 1:
                g['warnings'].append(('缺少' if not g[kind] else '多个版本，请手动选择') + label)
    return {'pairs': sorted(groups.values(), key=lambda x: episode_order(x['episode'])), 'unassigned': unassigned}


def short_gap(end, next_start):
    return 0 < next_start - end <= 250


def validate_row(row, duration=None, *, allow_blank=False):
    errors = []
    if type(row.get('deleted')) is not bool:
        return ['删除标记必须为布尔值']
    if row.get('deleted'):
        return errors
    text = row.get('text')
    if not isinstance(text, str) or (not allow_blank and not text.strip()) or re.search(r'\n\s*\n', text):
        errors.append('空字幕或字幕内含空白分段')
    if isinstance(text, str) and (MARKERS.search(text) or '人工审核' in text or '人工复核' in text):
        errors.append('字幕正文不能含审核标记')
    for k in ('start_ms', 'end_ms'):
        if type(row.get(k)) not in (int, float) or not math.isfinite(row[k]) or row[k] != round(row[k]):
            errors.append('时间必须为整数毫秒')
            return errors
    if row['start_ms'] < 0 or row['end_ms'] <= row['start_ms']:
        errors.append('时间边界非法')
    if duration and row['end_ms'] > duration + 20:
        errors.append('超出片长')
    return errors


def accepted(cue):
    return cue['accepted']


def proposed(cue):
    return cue.get('draft') or cue['accepted']


class Project:
    def __init__(self, root, data, lock):
        self.root, self.data, self.lock = Path(root), data, lock

    @classmethod
    def acquire(cls, root):
        # OS byte lock survives stale files and is released by Windows after a crash.
        p = Path(root) / '.subtitle-review.lock'
        f = p.open('a+b')
        if p.stat().st_size == 0:
            f.write(b'0')
            f.flush()
        f.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (OSError, BlockingIOError):
            f.close()
            raise UserError('项目已被另一个程序打开，请先在原窗口保存并关闭。')
        return f

    @classmethod
    def create(cls, folder, name):
        root = external_directory(folder)
        if any(root.iterdir()):
            raise UserError('为保护已有文件，请选择空文件夹作为新项目目录。')
        lock = cls.acquire(root)
        p = cls(root, {'schema': SCHEMA, 'project_id': uuid.uuid4().hex, 'name': name.strip() or root.name,
                       'version': 1, 'revision': 0, 'created_at': now(), 'saved_at': now(),
                       'episodes': {}, 'cues': [], 'references': [], 'history': [], 'imports': [],
                       'opinion_conflicts': [], 'issues': [], 'jobs': {}, 'ai_rounds': [], 'exports': [],
                       'legacy': None, 'finished': False}, lock)
        for d in ('originals', 'evidence', 'cache/tmp', 'cache/waveforms', 'cache/models', 'history'):
            (root / d).mkdir(parents=True, exist_ok=True)
        p.save()
        return p

    @classmethod
    def open(cls, folder):
        root = external_directory(folder)
        if not (root / 'project.json').is_file():
            raise UserError('所选文件夹没有 project.json 项目文件。')
        lock = cls.acquire(root)
        try:
            data = read_json(root / 'project.json')
            if data.get('schema') != SCHEMA:
                raise UserError('项目格式版本不受支持，请保留原件并使用对应版本程序。')
            p = cls(root, data, lock)
            from .review import migrate, restore_post_approval_evidence
            if data.get('review_migration_version') != 1:
                (root / 'history').mkdir(exist_ok=True)
                backup_path = root / 'history' / 'before-review-classification-v2.json'
                if not backup_path.exists():
                    shutil.copy2(root / 'project.json',backup_path)
            migrate(data)
            restore_post_approval_evidence(data)
            for job in data['jobs'].values():
                if job.get('status') in ('running', 'preparing'):
                    job.update(status='paused', message='上次程序中断，点击继续可复用已完成分段。')
            p.save()
            return p
        except Exception:
            lock.close()
            raise

    def close(self):
        self.save()
        self.lock.close()

    def save(self, *, before_replace=None):
        with FILE_WRITE_LOCK:
            self.data['saved_at'] = now()
            self.data['app_version'] = __version__
            dest = self.root / 'project.json'
            if dest.exists():
                atomic_write(self.root / 'history' / 'previous.json', lambda temp: shutil.copy2(dest, temp))
            atomic_json(dest, self.data, before_replace=before_replace)

    def commit(self, label, before=None, extra=None, *, preserve_redo=False, before_replace=None):
        self.data['revision'] += 1
        self.data['finished'] = False
        if not preserve_redo:
            self.data.pop('redo_stack', None)
        self.data['history'].append({'id': uuid.uuid4().hex, 'at': now(), 'label': label,
                                     'before': before or [], 'extra': extra or {}, 'undone': False})
        if before_replace:
            self.save(before_replace=before_replace)
        else:
            self.save()

    def by_id(self):
        return {c['id']: c for c in self.data['cues']}

    def source_fingerprint(self):
        return digest({k: {'srt': v.get('srt_fingerprint'), 'media': v.get('media_fingerprint')}
                       for k, v in self.data['episodes'].items()})

    def snapshot(self):
        d = copy.deepcopy({k: v for k, v in self.data.items() if k not in ('history', 'ai_rounds', 'redo_stack')})
        d['can_undo'] = self.undo_entry() is not None
        d['can_redo'] = bool(self.data.get('redo_stack'))
        d['ai_rounds'] = copy.deepcopy([{k: v for k, v in r.items() if k != 'index'} for r in self.data['ai_rounds']])
        d['root'] = str(self.root)
        from .job_errors import explain_error
        for job in d['jobs'].values():
            if job.get('status') == 'failed' and not job.get('error'):
                job['error'] = explain_error(job.get('message', '未知错误'))
        d['fingerprint'] = self.source_fingerprint()
        d['history_count'] = len(self.data['history'])
        if d.get('mode') == 'generation':
            d['versioned_episodes'] = sorted({h['extra']['episode'] for h in self.data['history']
                if h.get('extra', {}).get('episode') and h['extra'].get('archive')})
        for c in d['cues']:
            c['current'] = proposed(c)
        from .review import category, LABELS, human_reasons, issue_pending, issue_in_scope, task_in_scope, valid_local_alignment, review_notes
        from .terminology import context
        review_data,terms = context(self)
        from .script_context import annotate_entries, tokens
        source_entries = annotate_entries(self.root, d['references'], d['episodes'], [
            {'stable_id': c['id'], 'episode': c['episode'], 'original': c['accepted']['text'],
             'raw_original': c['original'], 'generation_source': c.get('generation_source'), 'script_locator': c.get('script_locator'),
             'start_ms': c['accepted']['start_ms'], 'end_ms': c['accepted']['end_ms'], 'deleted': c['accepted']['deleted']}
            for c in d['cues']], d.get('generation', {}).get('lines', []) if d.get('mode') == 'generation' else None)
        source_by_id = {e['stable_id']: e for e in source_entries}
        d['term_groups']=terms['groups']
        d['review_scope']=self.data.get('review_scope','existing_subtitles')
        for task in d.get('review_tasks',[]):task['in_scope']=task_in_scope(self.data,task)
        counts = {k: 0 for k in LABELS}
        for c in d['cues']:
            source = source_by_id[c['id']]
            c['script_context'] = {k: source[k] for k in ('script_status', 'script_text', 'script_excerpt', 'script_source', 'asr_text')}
            if coverage := c.get('script_coverage'):
                c['script_context'].update(script_status='partial', script_coverage=coverage, script_text=coverage['text'])
            if prefix := review_data['_deleted_prefixes'].get(c['id']):
                c['script_context'].update(script_status='context_candidate', script_excerpt=prefix['text'])
                c['deleted_prefix'] = prefix
            if d.get('mode') == 'generation' and source['script_status'] == 'matched':
                asr = [word for word, _, _ in tokens(source['asr_text'])]
                if asr and asr == [word for word, _, _ in tokens(source['script_excerpt'])]:
                    outdated = '实说内容未能确定对应剧本：保留识别文字，请听改'
                    if 'generated_reasons' in c:
                        c['generated_reasons'] = [reason for reason in c['generated_reasons'] if reason != outdated]
                    else:
                        c['note'] = '；'.join(note for note in c.get('note', '').split('；') if note != outdated)
            c['category'] = category(c, review_data)
            c['category_label'] = LABELS[c['category']]
            if c['category'] == 'text_clear' and valid_local_alignment(c):
                c['category_label'] = '本地文稿对齐通过'
            c['human_reasons']=human_reasons(c,review_data)
            c['human_note'] = review_notes(c)[0]
            counts[c['category']] += 1
        runs = d.get('api_review_runs', {})
        if runs:
            eligible = {c['id'] for c in d['cues'] if c['status'] != 'approved' and not c.get('draft')
                        and not c['accepted']['deleted']}
            for run in runs.values():
                if 'unreviewed_ids' in run:
                    run['unreviewed'] = sum(cid in eligible for cid in run['unreviewed_ids'])
        d['review_counts'] = counts
        from .generation import duplicate_unmatched_ids
        duplicates = duplicate_unmatched_ids(self.data, d['episodes']) if d.get('mode') == 'generation' else set()
        with_subtitle = {c.get('added_for_issue') for c in d['cues'] if not proposed(c)['deleted']} | duplicates
        for issue in d['issues']:
            issue['in_scope'] = issue_in_scope(self.data, issue)
            issue['pending_standalone'] = (issue['id'] not in with_subtitle and not issue.get('cue_id')
                                           and issue['in_scope'] and issue_pending(issue))
        counts['standalone_candidates'] = len({i.get('triage',{}).get('group_id') or i['id'] for i in self.data['issues']
                                               if i['id'] not in with_subtitle and not i.get('cue_id')
                                               and issue_in_scope(self.data,i) and issue_pending(i)})
        counts['outside_scope'] = sum(not i.get('cue_id') for i in self.data['issues'])
        counts['extra_tasks'] = sum(not t.get('resolved') and task_in_scope(self.data,t) for t in self.data.get('review_tasks', []))
        d['delivery_checks'] = self.export_checks(delivery=True, review_data=review_data, duplicates=duplicates,
                                                  categories={c['id']: c['category'] for c in d['cues']})
        from .quality import annotate
        annotate(d)
        return d

    def review_patch(self, episodes):
        """Return episode slices when no cross-episode review dependency exists."""
        d = self.data
        if (not episodes or not episodes <= d['episodes'].keys() or d.get('review_tasks') or d.get('opinion_conflicts')
                or d.get('api_review_runs') or any(c.get('opinions') for c in d['cues'])):
            return None
        if any(i.get('episode') not in d['episodes'] for i in d['issues']):
            return None
        scoped = copy.copy(self)
        scoped.data = {**d, 'episodes': {ep: d['episodes'][ep] for ep in episodes},
                       'cues': [c for c in d['cues'] if c['episode'] in episodes],
                       'issues': [i for i in d['issues'] if i['episode'] in episodes],
                       'generation': {**d.get('generation', {}), 'lines': [
                           line for line in d.get('generation', {}).get('lines', []) if line['episode'] in episodes]},
                       'history': [], 'ai_rounds': []}
        view = scoped.snapshot()
        return {**{k: view[k] for k in ('cues', 'issues', 'delivery_checks', 'quality', 'revision', 'saved_at', 'can_redo')},
                'episodes': sorted(episodes), 'can_undo': self.undo_entry() is not None}

    def import_pairs(self, pairs):
        results = []
        for pair in pairs:
            key = str(pair['episode'])
            normalized = normalize_episode(key)
            if not normalized:
                results.append({'episode': key, 'error': '集数须为正整数，可加一个英文字母，如 38A'})
                continue
            key = normalized
            if key in self.data['episodes']:
                results.append({'episode': key, 'error': '此集已存在；请用重新定位或建立新项目处理改版'})
                continue
            try:
                srt = Path(pair['srt'])
                rows, warnings = parse_srt(srt)
                media = Path(pair['media']) if pair.get('media') else None
                if media and (not media.is_file() or media.stat().st_size == 0):
                    raise UserError('音视频不存在或为空')
                fp = fingerprint(srt, True)
                mfp = fingerprint(media) if media else None
                target = self.root / 'originals' / f'{key}.srt'
                shutil.copy2(srt, target)
                ep = {'episode': key, 'source_srt': str(srt.resolve()), 'original_srt': str(target.relative_to(self.root)),
                      'media': str(media.resolve()) if media else '', 'srt_fingerprint': fp, 'media_fingerprint': mfp,
                      'video_version': pair.get('video_version', media.name if media else '未关联'), 'duration_ms': None,
                      'warnings': warnings, 'local_status': '未处理', 'audio': None, 'transcript': None}
                self.data['episodes'][key] = ep
                for index, row in enumerate(rows):
                    cid = uuid.uuid5(uuid.UUID(self.data['project_id']), f'{key}/{fp["hash"]}/{index}').hex
                    self.data['cues'].append({'id': cid, 'episode': key, 'source_number': row['source_number'],
                                              'original': copy.deepcopy(row), 'accepted': copy.deepcopy(row),
                                              'draft': None, 'status': 'pending', 'note': '', 'opinions': [], 'confirmed_at': None})
                results.append({'episode': key, 'count': len(rows), 'warnings': warnings})
            except (OSError, UserError, ValueError) as exc:
                results.append({'episode': key, 'error': str(exc)})
        if any('count' in x for x in results):
            self.data['version'] += 1
            self.commit('导入字幕与素材配对', extra={'results': results})
        return results

    def manage_episode(self, episode, action, reason=''):
        """Reversible exclusion affects this project only; never unlink source files."""
        archived = self.data.setdefault('excluded_episodes', {})
        if action == 'restore':
            if episode not in archived or episode in self.data['episodes']:
                raise UserError('此集无法恢复，可能已重新导入同集素材。')
            record = archived.pop(episode)
            self.data['episodes'][episode] = record['episode']
            if record['job'] is not None:
                self.data['jobs'][episode] = record['job']
            for name, rows in record['rows'].items():
                self.data.setdefault(name, []).extend(rows)
            self.data['version'] += 1
        else:
            if episode not in self.data['episodes']:
                raise UserError('此集不在当前项目。')
            if action not in ('skip', 'exclude') or not reason.strip():
                raise UserError('请选择处理方式并填写原因。')
            if action == 'skip':
                job = self.data['jobs'].setdefault(episode, {})
                if job.get('status') not in ('failed', 'paused'):
                    raise UserError('只有失败或暂停的初查可以跳过。')
                job.update(status='skipped', skip_reason=reason.strip(), message='已跳过初查；保留字幕，缺失证据如实交给AI')
                self.data['episodes'][episode]['local_status'] = '用户跳过本地初查，未视为初查成功：' + reason.strip()
            else:
                record = {'episode': self.data['episodes'].pop(episode), 'job': self.data['jobs'].pop(episode, None),
                          'rows': {}, 'reason': reason.strip(), 'at': now()}
                for name in ('cues', 'issues', 'review_tasks', 'opinion_conflicts', 'review_limits'):
                    rows = self.data.get(name, [])
                    def belongs(row):
                        return str(row.get('episode', row.get('opinion', {}).get('episode', ''))) == episode
                    record['rows'][name] = [row for row in rows if belongs(row)]
                    self.data[name] = [row for row in rows if not belongs(row)]
                archived[episode] = record
                self.data['version'] += 1
        self.commit({'skip': '跳过本集初查', 'exclude': '从本轮移出集数', 'restore': '恢复移出集数'}[action],
                    extra={'episode': episode, 'reason': reason})
        return {'episode': episode, 'action': action}

    def relink(self, episode, path, kind='media'):
        ep = self.data['episodes'][episode]
        p = Path(path)
        expected = ep.get('media_fingerprint' if kind == 'media' else 'srt_fingerprint')
        if expected and not same_file(p, expected):
            raise UserError('文件指纹不同，属于素材改版。请新建独立项目版本；现有审核结果未改动。')
        if kind == 'media':
            ep['media'] = str(p.resolve())
            ep['media_fingerprint'] = expected or fingerprint(p)
        else:
            ep['source_srt'] = str(p.resolve())
        self.commit('重新定位素材', extra={'episode': episode, 'kind': kind})

    def add_reference(self, path, kind, *, validate=None, commit=True):
        if kind not in ('script', 'names', 'terms'):
            raise UserError('未知资料类别')
        p = Path(path)
        if p.suffix.lower() not in ('.txt', '.md', '.pdf', '.docx'):
            raise UserError('资料支持 DOCX、UTF-8 TXT、Markdown、可提取文字的PDF。')
        if p.suffix.lower() == '.docx':
            import zipfile
            from xml.etree import ElementTree as ET
            ns = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
            try:
                with zipfile.ZipFile(p) as archive:
                    document = ET.fromstring(archive.read('word/document.xml'))
                    paragraphs = []
                    for paragraph in document.iter(ns + 'p'):
                        parts = []
                        for node in paragraph.iter():
                            if node.tag == ns + 't':
                                parts.append(node.text or '')
                            elif node.tag == ns + 'tab':
                                parts.append('\t')
                            elif node.tag in (ns + 'br', ns + 'cr'):
                                parts.append('\n')
                        paragraphs.append(''.join(parts))
                    text = '\n'.join(paragraphs)
            except (OSError, zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
                raise UserError('DOCX无法读取，请检查是否损坏、加密，或另存为标准DOCX。') from exc
            if not text.strip():
                raise UserError('DOCX没有可提取正文，可能只有扫描图片，请提供可编辑文字。')
            warning = '已读取正文和表格文字；图片中的文字不作OCR，批注和修订删除文字不作为剧本正文。'
        elif p.suffix.lower() == '.pdf':
            try:
                from pypdf import PdfReader
            except ImportError:
                raise UserError('PDF读取组件尚未准备，请双击“准备环境.cmd”。')
            reader = PdfReader(str(p))
            pages = [(page.extract_text() or '') for page in reader.pages]
            if not ''.join(pages).strip():
                raise UserError('该PDF没有可读取文字，可能为扫描件，请提供文字版。')
            text = '\n\n'.join(f'--- 第{i + 1}页 ---\n{v}' for i, v in enumerate(pages))
            warning = f'共{len(pages)}页；{sum(not x.strip() for x in pages)}页未提取到文字，请核对。'
        else:
            text = p.read_text(encoding='utf-8-sig')
            warning = ''
        if not text.strip():
            raise UserError('资料为空。')
        rid = uuid.uuid4().hex
        dest = self.root / 'originals' / 'references' / (rid + p.suffix.lower())
        extracted = dest.with_suffix('.extracted.txt')
        relative = extracted.relative_to(self.root)
        validated = validate(text, relative.as_posix()) if validate else None
        try:
            dest.parent.mkdir(exist_ok=True)
            shutil.copy2(p, dest)
            extracted.write_text(text, encoding='utf-8')
            reference = {'id': rid, 'kind': kind, 'name': p.name, 'file': str(dest.relative_to(self.root)),
                         'text_file': str(relative), 'fingerprint': fingerprint(dest, True), 'warning': warning}
        except Exception:
            discard_temp(dest)
            discard_temp(extracted)
            raise
        self.data['references'].append(reference)
        if commit:
            self.commit('添加审查资料')
            return
        return reference, validated

    def edit(self, ids, action, values=None):
        values = values or {}
        tasks_before = copy.deepcopy(self.data.get('review_tasks', []))
        index = self.by_id()
        if not ids or any(cid not in index for cid in ids):
            raise UserError('没有有效选择，或条目ID不存在。')
        screening = action == 'screening-editor'
        if screening:
            if len(ids) != 1:
                raise UserError('请先选择一条字幕。')
            if any(not isinstance(values.get(key), str) for key in ('text', 'start_input', 'end_input')):
                raise UserError('请填写有效的字幕文字和时间码。')
            from .review import category
            from .terminology import context
            cue = index[ids[0]]
            row = copy.deepcopy(proposed(cue))
            try:
                row.update(text=str(values['text']), start_ms=parse_time(values['start_input']),
                           end_ms=parse_time(values['end_input']))
            except UserError:
                action = 'editor'
            else:
                eligible = not row['deleted'] and category(cue, context(self)[0]) in (
                    'approved', 'text_clear', 'ai_corrected')
                collision = any(other['episode'] == cue['episode'] and other is not cue and
                                any(not r['deleted'] and row['start_ms'] < r['end_ms'] and r['start_ms'] < row['end_ms']
                                    for r in (accepted(other), proposed(other))) for other in self.data['cues'])
                action = 'approve' if eligible and not collision and not validate_row(
                    row, self.data['episodes'][cue['episode']]['duration_ms']) else 'editor'
        before, updated = [], []
        issues_before = None
        shifted = []
        for cid in dict.fromkeys(ids):
            cue = copy.deepcopy(index[cid])
            row = copy.deepcopy(proposed(cue))
            if action == 'draft':
                row.update({k: values[k] for k in ('text', 'start_ms', 'end_ms', 'deleted') if k in values})
                cue.update(draft=row, status='pending')
                cue.pop('draft_time_error', None)
                cue.pop('draft_time_inputs', None)
            elif action == 'editor':
                from .review import review_notes
                row['text'] = str(values.get('text', row['text']))
                note, generated = review_notes(cue)
                cue['note'] = str(values.get('note', note))
                cue['generated_reasons'] = generated
                raw = {'start': str(values['start_input']), 'end': str(values['end_input'])}
                try:
                    row['start_ms'], row['end_ms'] = parse_time(raw['start']), parse_time(raw['end'])
                    cue.pop('draft_time_error', None)
                    cue.pop('draft_time_inputs', None)
                except UserError as exc:
                    cue['draft_time_error'] = str(exc)
                    cue['draft_time_inputs'] = raw
                if row != cue['accepted'] or cue.get('draft_time_error'):
                    cue.update(draft=row, status='pending')
                elif cue.get('draft'):
                    cue['draft'] = None
            elif action == 'apply-timing-suggestion':
                field = values.get('field')
                original, target = values.get('from'), values.get('to')
                if (len(ids) != 1 or field not in ('start_ms', 'end_ms')
                        or type(original) is not int or type(target) is not int):
                    raise UserError('时间建议无效。')
                suggestion = next((item for item in reversed(cue.get('time_adjustments', []))
                                   if item.get('field') == field and item.get('from') == original
                                   and item.get('to') == target and item.get('applied') is False), None)
                if not suggestion or row[field] != original or row['deleted'] or cue.get('draft_time_error'):
                    raise UserError('当前时间已变化，请核对后再应用建议。')
                row[field] = target
                duration = self.data['episodes'][cue['episode']]['duration_ms']
                if (not 0 <= row['start_ms'] < row['end_ms'] or (duration and row['end_ms'] > duration + 20)):
                    raise UserError('建议时间超出有效范围，请手动核对。')
                suggestion['applied'] = True
                cue.update(draft=row, status='pending')
            elif action == 'approve':
                if screening or values.get('editor') is True:
                    if len(ids) != 1:
                        raise UserError('请先选择一条字幕。')
                    from .review import review_notes
                    note, generated = review_notes(cue)
                    cue.update(note=str(values.get('note', note)), generated_reasons=generated)
                    cue.pop('draft_time_error', None)
                    row.update(text=str(values['text']), start_ms=parse_time(values['start_input']),
                               end_ms=parse_time(values['end_input']))
                if cue.get('draft_time_error'):
                    raise UserError('草稿时间尚未修复：' + cue['draft_time_error'])
                if 'onset_target' in values:
                    target = values['onset_target']
                    suggestion = next((item for item in reversed(cue.get('time_adjustments', []))
                                       if item.get('field') == 'start_ms' and item.get('applied') is False
                                       and item.get('from') == row['start_ms'] and item.get('to') == target), None)
                    if len(ids) != 1 or type(target) is not int or not suggestion or not row['start_ms'] < target < row['end_ms']:
                        raise UserError('入点建议已变化，请重新试听。')
                    row['start_ms'] = target
                    suggestion['applied'] = True
                errs = validate_row(row, self.data['episodes'][cue['episode']]['duration_ms'])
                if errs:
                    raise UserError('；'.join(errs))
                if ' '.join(row['text'].split()) != ' '.join(cue['accepted']['text'].split()):
                    cue.pop('script_coverage', None)
                cue.update(accepted=row, draft=None, status='approved', confirmed_at=now())
                cue.pop('manual_hold',None)
                cue.pop('draft_time_inputs', None)
            elif action == 'pending':
                cue['status'] = 'pending'
                cue['manual_hold'] = True
            elif action == 'delete':
                # Explicit human deletion is an accepted operation; drafts remain separate until this action.
                deleted = copy.deepcopy(cue['accepted'])
                deleted['deleted'] = True
                cue.update(accepted=deleted, draft=None, status='approved', confirmed_at=now())
                cue.pop('manual_hold',None)
                cue.pop('draft_time_error', None)
                cue.pop('draft_time_inputs', None)
            elif action == 'restore':
                cue.update(draft=copy.deepcopy(cue['original']), status='pending')
                cue.pop('draft_time_error', None)
                cue.pop('draft_time_inputs', None)
            elif action == 'note':
                cue['note'] = str(values.get('note', ''))
            else:
                raise UserError('不支持的操作')
            before.append(copy.deepcopy(index[cid]))
            updated.append(cue)
        if action == 'approve':
            from .review import overlap_ids
            replacement = {cue['id']: cue for cue in updated}
            approved_ids = set(replacement)
            for episode in {cue['episode'] for cue in updated if not screening}:
                ordered = sorted((cue for cue in self.data['cues'] if cue['episode'] == episode
                                  and not accepted(replacement.get(cue['id'], cue))['deleted']),
                                 key=lambda cue: (accepted(cue)['start_ms'], cue['id']))
                for original, following in zip(ordered, ordered[1:]):
                    if original['id'] not in approved_ids:
                        continue
                    end = accepted(replacement[original['id']])['end_ms']
                    next_id = following['id']
                    neighbor = replacement.get(next_id, following)
                    base, draft = accepted(neighbor), neighbor.get('draft')
                    if end <= base['start_ms'] and (not draft or draft['deleted'] or end <= draft['start_ms']):
                        continue
                    if neighbor.get('draft_time_error'):
                        raise UserError('下一条的时间草稿无效，请先修正它的入点或出点。')
                    new_start = end
                    if draft and not draft['deleted'] and end > base['start_ms']:
                        new_start = max(end, draft['start_ms'])
                    if (end > base['start_ms'] and new_start >= base['end_ms']
                            or draft and not draft['deleted'] and end >= draft['end_ms']):
                        raise UserError('本条出点会覆盖下一条的整段时间，请缩短本条或调整下一条。')
                    if next_id not in replacement:
                        neighbor = copy.deepcopy(neighbor)
                        before.append(copy.deepcopy(following))
                        updated.append(neighbor)
                        replacement[next_id] = neighbor
                    if end > base['start_ms']:
                        neighbor['accepted']['start_ms'] = new_start
                    if draft and not draft['deleted'] and end > draft['start_ms']:
                        neighbor['draft']['start_ms'] = end
                    if next_id not in approved_ids:
                        neighbor.update(status='pending', manual_hold=True, confirmed_at=None)
                    shifted.append({'episode': episode, 'number': neighbor.get('source_number'),
                                    'start_ms': proposed(neighbor)['start_ms']})
            overlaps = overlap_ids((replacement.get(cue['id'], cue) for cue in self.data['cues']), accepted)
            if overlaps & approved_ids:
                raise UserError('本条与前一条重叠，请调整本条入点或前一条出点。')
        for cue in updated:
            index[cue['id']].clear()
            index[cue['id']].update(cue)
        if action in ('approve', 'delete'):
            linked = {cue.get('added_for_issue') for cue in updated
                      if cue['id'] in ids and cue.get('added_for_issue')}
            issues = [issue for issue in self.data['issues'] if issue['id'] in linked]
            if issues:
                issues_before = copy.deepcopy(self.data['issues'])
                for issue in issues:
                    issue.update(resolved=action == 'approve', resolution='已补字幕并确认' if action == 'approve' else '')
        if action == 'approve' and self.data.get('mode') == 'generation':
            from .script_context import deleted_prefixes
            prefixes = deleted_prefixes(self)
            for cue in updated:
                if cue['id'] in ids and cue['id'] in prefixes:
                    index[cue['id']]['prefix_reviewed'] = prefixes[cue['id']]['fingerprint']
        from .review import reconcile_human_tasks
        reconcile_human_tasks(self.data)
        extra = {'review_tasks_before': tasks_before} if tasks_before != self.data.get('review_tasks', []) else {}
        if issues_before is not None:
            extra['issues_before'] = issues_before
        label = '应用字幕时间建议' if action == 'apply-timing-suggestion' else action
        if screening:
            label = '审片修订' if action == 'approve' else '保存审片草稿'
        self.commit(label, before, extra)
        if action == 'approve':
            return {'shifted': shifted}

    def save_issue_candidate(self, issue_id, values):
        issue = next((item for item in self.data['issues'] if item['id'] == issue_id and not item.get('cue_id')
                      and not item.get('resolved')), None)
        if not issue:
            raise UserError('此片段已处理或已移除，请重新选择。')
        candidate = {key: str(values[key]) for key in ('text', 'start', 'end')}
        if issue.get('candidate') == candidate:
            return
        issue['candidate'] = candidate
        self.commit('保存候选台词')

    def ignore_unmatched(self, ids):
        from .review import issue_pending, issue_in_scope
        if not isinstance(ids, list) or not ids or any(not isinstance(key, str) for key in ids):
            raise UserError('请先勾选要忽略的未匹配片段。')
        selected = set(ids)
        linked = {cue.get('added_for_issue') for cue in self.data['cues'] if not proposed(cue)['deleted']}
        issues = [issue for issue in self.data['issues'] if issue['id'] in selected and not issue.get('cue_id')
                  and issue['id'] not in linked and issue_pending(issue) and issue_in_scope(self.data, issue)]
        if len(issues) != len(selected):
            raise UserError('所选片段已变化，请重新勾选。')
        before = copy.deepcopy(self.data['issues'])
        for issue in issues:
            issue.update(resolved=True, resolution='人工确认不出字幕', resolved_at=time.time())
        self.commit('确认未匹配片段不出字幕', extra={'issues_before': before})
        return len(issues)

    def adopt_unmatched(self, ids):
        from .review import issue_pending, issue_in_scope
        if not isinstance(ids, list) or not ids or any(not isinstance(key, str) for key in ids):
            raise UserError('请先勾选要采纳的未匹配片段。')
        selected = set(ids)
        issues = [issue for issue in self.data['issues'] if issue['id'] in selected and not issue.get('cue_id')
                  and issue_pending(issue) and issue_in_scope(self.data, issue)]
        if len(issues) != len(selected):
            raise UserError('所选片段已变化，请重新勾选。')
        before = copy.deepcopy(self.data)
        added = []
        try:
            for issue in issues:
                if issue.get('timing_estimated') or '此范围由相邻字幕定位' in issue.get('message', ''):
                    raise UserError('选中项包含未定位片段，请逐条核对时间后采纳。')
                candidate = issue.get('candidate')
                row = (dict(text=candidate['text'], start_ms=parse_time(candidate['start']), end_ms=parse_time(candidate['end']))
                       if candidate else dict(text=issue.get('script_text') or issue.get('evidence_text') or issue.get('text') or
                                              issue.get('recognized') or '', start_ms=issue['start_ms'], end_ms=issue['end_ms']))
                added.append(self.add_cue(issue['episode'], row, issue['id'], True, commit=False))
            self.commit('批量采纳未匹配片段', extra={'added': added, 'issues_before': before['issues']})
        except Exception:
            self.data = before
            raise
        return len(added)

    def review_timing_item(self, cue_id, issue_id):
        if bool(cue_id) == bool(issue_id):
            raise UserError('请选择一个要调整时间的条目。')
        cue = self.by_id().get(cue_id) if cue_id else None
        issue = next((item for item in self.data['issues'] if item['id'] == issue_id and not item.get('cue_id')
                      and not item.get('resolved')), None) if issue_id else None
        if cue and not proposed(cue)['deleted'] and not cue.get('draft_time_error'):
            row = proposed(cue)
            old_start, old_end = row['start_ms'], row['end_ms']
        elif issue:
            candidate = issue.get('candidate')
            old_start = parse_time(candidate['start']) if candidate else issue['start_ms']
            old_end = parse_time(candidate['end']) if candidate else issue['end_ms']
        else:
            raise UserError('当前条目已变化，请重新选择。')
        return cue, issue, old_start, old_end

    def save_review_boundaries(self, cue, issue, start_ms, end_ms, label):
        if cue:
            before = [copy.deepcopy(cue)]
            cue.update(draft={**proposed(cue), 'start_ms': start_ms, 'end_ms': end_ms}, status='pending')
            self.commit(label, before)
        else:
            before = copy.deepcopy(self.data['issues'])
            candidate = issue.get('candidate')
            text = candidate['text'] if candidate else next((issue[key] for key in
                    ('script_text', 'evidence_text', 'text', 'recognized') if issue.get(key)), '')
            issue['candidate'] = {'text': text, 'start': stamp(start_ms), 'end': stamp(end_ms)}
            self.commit(label, extra={'issues_before': before})

    def avoid_review_overlap(self, *, cue_id=None, issue_id=None, start_ms, end_ms):
        if type(start_ms) is not int or type(end_ms) is not int:
            raise UserError('避让时间无效。')
        cue, issue, old_start, old_end = self.review_timing_item(cue_id, issue_id)
        if (not 0 <= old_start <= start_ms < end_ms <= old_end or end_ms - start_ms < 300
                or (start_ms, end_ms) == (old_start, old_end)):
            raise UserError('自动避让须保留至少 0.3 秒，请查看冲突字幕后手动调整。')
        episode = (cue or issue)['episode']
        duration = self.data['episodes'][episode]['duration_ms']
        if duration and end_ms > duration + 20:
            raise UserError('避让结果超出片长，请手动调整。')
        for other in self.data['cues']:
            if other['episode'] != episode or other['id'] == cue_id:
                continue
            if any(not row['deleted'] and start_ms < row['end_ms'] and end_ms > row['start_ms']
                   for row in (accepted(other), proposed(other))):
                raise UserError('仍与已有字幕重叠，请查看相邻字幕后调整。')
        self.save_review_boundaries(cue, issue, start_ms, end_ms,
                                    '自动避让字幕重叠' if cue else '自动避让未匹配片段重叠')

    def join_review_boundary(self, *, cue_id=None, issue_id=None, neighbor_id, which, target):
        if which not in ('start', 'end') or type(target) is not int or neighbor_id == cue_id:
            raise UserError('衔接时间无效。')
        cue, issue, old_start, old_end = self.review_timing_item(cue_id, issue_id)
        episode = (cue or issue)['episode']
        neighbor = self.by_id().get(neighbor_id)
        if not neighbor or neighbor['episode'] != episode or proposed(neighbor)['deleted'] or neighbor.get('draft_time_error'):
            raise UserError('相邻字幕已变化，请重新选择。')
        neighbor_rows = [row for row in (accepted(neighbor), proposed(neighbor)) if not row['deleted']]
        if which == 'start':
            boundary = max(row['end_ms'] for row in neighbor_rows)
            start, end = target, old_end
            extra_start, extra_end = target, old_start
            current = old_start
        else:
            boundary = min(row['start_ms'] for row in neighbor_rows)
            start, end = old_start, target
            extra_start, extra_end = old_end, target
            current = old_end
        duration = self.data['episodes'][episode]['duration_ms']
        if target != boundary or target == current or start < 0 or end - start < 300 or (duration and end > duration + 20):
            raise UserError('当前边界已变化、已贴齐，或无法保留至少 0.3 秒。')
        if extra_end > extra_start:
            for other in self.data['cues']:
                if other['episode'] != episode or other['id'] == cue_id:
                    continue
                if any(not row['deleted'] and row['start_ms'] < extra_end and row['end_ms'] > extra_start
                       for row in (accepted(other), proposed(other))):
                    raise UserError('接上后会和其他字幕重叠，请先检查相邻时间。')
        self.save_review_boundaries(cue, issue, start, end, '接上条出点' if which == 'start' else '接下条入点')

    def trim_review_neighbor(self, *, neighbor_id, cue_id=None, issue_id=None):
        if bool(cue_id) == bool(issue_id) or cue_id == neighbor_id:
            raise UserError('请选择两个不同的条目。')
        index = self.by_id()
        cue = index.get(cue_id)
        issue = next((item for item in self.data['issues'] if item['id'] == issue_id and not item.get('cue_id')
                      and not item.get('resolved')), None) if issue_id else None
        neighbor = index.get(neighbor_id)
        current = cue or issue
        if not current or not neighbor or neighbor['episode'] != current['episode'] or neighbor.get('draft_time_error'):
            raise UserError('相邻字幕或当前条目已变化，请重新核对。')
        if cue:
            row = proposed(cue)
            if cue.get('draft_time_error') or row['deleted']:
                raise UserError('请先修复当前字幕的时间。')
            start, end = row['start_ms'], row['end_ms']
        else:
            candidate = issue.get('candidate')
            start = parse_time(candidate['start']) if candidate else issue['start_ms']
            end = parse_time(candidate['end']) if candidate else issue['end_ms']
        if start < 0 or end <= start:
            raise UserError('当前条目的时间无效。')
        changes = {}
        field = None
        for key in ('accepted', 'draft'):
            row = neighbor.get(key)
            if not row or row['deleted'] or row['start_ms'] >= end or row['end_ms'] <= start:
                continue
            next_field = 'end_ms' if row['start_ms'] < start else 'start_ms'
            updated = {**row, next_field: start if next_field == 'end_ms' else end}
            if updated['end_ms'] - updated['start_ms'] < 300 or (field and field != next_field):
                raise UserError('无法从同一侧裁切并保留至少 0.3 秒，请查看相邻字幕后手动调整。')
            field = next_field
            changes[key] = updated
        if not changes:
            raise UserError('相邻字幕已经没有重叠。')
        before = [copy.deepcopy(neighbor)]
        neighbor.update(changes, status='pending', manual_hold=True, confirmed_at=None)
        self.commit('裁切相邻字幕边界（待听改）', before)

    def join_short_gaps(self, episode):
        if episode not in self.data['episodes']:
            raise UserError('请选择要处理的集数。')
        cues = [cue for cue in self.data['cues'] if cue['episode'] == episode]
        rows = sorted(((cue, proposed(cue)) for cue in cues if not proposed(cue)['deleted']),
                      key=lambda item: (item[1]['start_ms'], item[0]['id']))
        before = []
        for (cue, left), (neighbor, right) in zip(rows, rows[1:]):
            edge, target = left['end_ms'], right['start_ms']
            if not short_gap(edge, target) or cue.get('draft_time_error') or neighbor.get('draft_time_error'):
                continue
            if any(not row['deleted'] and row['start_ms'] < target and row['end_ms'] > edge
                   for other in cues if other is not cue
                   for row in (accepted(other), proposed(other))):
                continue
            before.append(copy.deepcopy(cue))
            cue['draft' if cue.get('draft') else 'accepted'] = dict(left, end_ms=target)
        if before:
            self.commit('贴合本集短空隙', before)
        return len(before)

    def add_gap_draft(self, episode, start, end):
        if episode not in self.data['episodes']:
            raise UserError('请选择要补字幕的集数。')
        if type(start) is not int or type(end) is not int or start < 0 or end - start < 300:
            raise UserError('新增字幕需要至少 0.3 秒的空白。')
        from .review import issue_in_scope, issue_pending
        cues = [cue for cue in self.data['cues'] if cue['episode'] == episode]
        ranges = [(row['start_ms'], row['end_ms']) for cue in cues
                  for row in (accepted(cue), proposed(cue)) if not row['deleted']]
        if not any(b <= start for _, b in ranges) or not any(a >= end for a, _ in ranges):
            raise UserError('请在两条已有字幕之间补写。')
        covered = {cue.get('added_for_issue') for cue in cues if not proposed(cue)['deleted']}
        for issue in self.data['issues']:
            if (issue['episode'] == episode and not issue.get('cue_id') and issue['id'] not in covered
                    and issue_in_scope(self.data, issue) and issue_pending(issue)):
                left, right = issue.get('start_ms', 0), issue.get('end_ms', 0)
                candidate = issue.get('candidate')
                if candidate:
                    try:
                        edited_left, edited_right = parse_time(candidate['start']), parse_time(candidate['end'])
                    except UserError:
                        pass
                    else:
                        if edited_left < edited_right:
                            left, right = edited_left, edited_right
                ranges.append((left, right))
        if any(a < end and b > start and b > a for a, b in ranges):
            raise UserError('这段空白已有字幕或待试听片段，请重新选择。')
        return self.add_cue(episode, {'text': '', 'start_ms': start, 'end_ms': end}, empty_gap=True)

    def add_cue(self, episode, row, issue_id=None, approve=False, *, empty_gap=False, commit=True):
        if episode not in self.data['episodes']:
            raise UserError('请先选择已导入的集数。')
        row = {k: row[k] for k in ('text', 'start_ms', 'end_ms')}
        row['deleted'] = False
        errs = validate_row(row, self.data['episodes'][episode]['duration_ms'], allow_blank=empty_gap)
        if errs:
            raise UserError('；'.join(errs))
        if type(approve) is not bool or (approve and not issue_id):
            raise UserError('请选择要采纳的未匹配片段。')
        cid = uuid.uuid4().hex
        base = dict(row, deleted=True)
        cue = {'id': cid, 'episode': episode, 'source_number': None, 'original': copy.deepcopy(base),
               'accepted': base, 'draft': row, 'status': 'pending', 'note': '', 'opinions': [], 'confirmed_at': None}
        issue = None
        if issue_id:
            issue = next((i for i in self.data['issues'] if i['id'] == issue_id and i['episode'] == episode
                          and not i.get('cue_id') and not i.get('resolved')), None)
            if not issue:
                raise UserError('找不到对应的未匹配片段。')
            if any(c.get('added_for_issue') == issue_id and not proposed(c)['deleted'] for c in self.data['cues']):
                raise UserError('这个片段已有补写字幕，请在听改中确认它。')
            cue['added_for_issue'] = issue_id
        extra = {'added': [cid]}
        if approve:
            for existing in self.data['cues']:
                if existing['episode'] != episode:
                    continue
                if any(not other['deleted'] and row['start_ms'] < other['end_ms'] and other['start_ms'] < row['end_ms']
                       for other in (accepted(existing), proposed(existing))):
                    raise UserError('候选时间与本集已有字幕重叠，请调整边界后再采纳。')
            if commit:
                extra['issues_before'] = copy.deepcopy(self.data['issues'])
            issue.update(resolved=True, resolution='已采纳为字幕')
            cue.update(accepted=row, draft=None, status='approved', confirmed_at=now())
        self.data['cues'].append(cue)
        if commit:
            self.commit('采纳未匹配片段为字幕' if approve else '补字幕（待确认）', extra=extra)
        return cid

    def undo_entry(self, explain=False):
        for h in reversed(self.data['history']):
            if h['label'] in ('清空本集字幕并保留旧版本', '恢复本集字幕版本'):
                if explain:
                    raise UserError('不能跨越整集重跑撤销，旧版本已保存在项目的 history 文件夹。')
                return None
            if h['label'] in ('从本轮移出集数', '恢复移出集数'):
                if explain:
                    raise UserError('集数范围已调整；请使用素材页的恢复入口。此前人工记录仍保留，不能跨越范围调整撤销。')
                return None
            if not h['undone'] and (h['before'] or h.get('extra', {}).get('added')
                                    or any(key in h.get('extra', {}) for key in
                                           ('issues_before', 'review_tasks_before', 'api_review_run_before'))):
                return h
        return None

    def undo(self):
        entry = self.undo_entry(explain=True)
        if entry is None:
            raise UserError('没有可撤销的人工操作。')
        extra = entry.get('extra', {})
        added = set(extra.get('added', []))
        edited = {cue['id'] for cue in entry['before']}
        frame = {'id': entry['id'], 'cues': [[i, copy.deepcopy(cue)] for i, cue in enumerate(self.data['cues'])
                                            if cue['id'] in edited | added]}
        for key in ('issues', 'review_tasks'):
            if key + '_before' in extra:
                frame[key] = copy.deepcopy(self.data.get(key, []))
                self.data[key] = copy.deepcopy(extra[key + '_before'])
        if run := extra.get('api_review_run_before'):
            runs = self.data.setdefault('api_review_runs', {})
            episode = run['episode']
            frame['api_review_run'] = {'episode': episode, 'value': copy.deepcopy(runs.get(episode))}
            if run['value']:
                runs[episode] = copy.deepcopy(run['value'])
            else:
                runs.pop(episode, None)
        index = self.by_id()
        for old in entry['before']:
            index[old['id']].clear()
            index[old['id']].update(copy.deepcopy(old))
        self.data['cues'] = [cue for cue in self.data['cues'] if cue['id'] not in added]
        entry['undone'] = True
        self.data.setdefault('redo_stack', []).append(frame)
        self.commit('撤销：' + entry['label'], preserve_redo=True)

    def redo(self):
        stack = self.data.get('redo_stack', [])
        if not stack:
            raise UserError('没有可重做的人工操作。')
        frame = stack.pop()
        entry = next(h for h in reversed(self.data['history']) if h['id'] == frame['id'])
        index = self.by_id()
        for position, cue in frame['cues']:
            if cue['id'] in index:
                index[cue['id']].clear()
                index[cue['id']].update(cue)
            else:
                self.data['cues'].insert(position, cue)
        for key in ('issues', 'review_tasks'):
            if key in frame:
                self.data[key] = frame[key]
        if run := frame.get('api_review_run'):
            runs = self.data.setdefault('api_review_runs', {})
            if run['value'] is None:
                runs.pop(run['episode'], None)
            else:
                runs[run['episode']] = run['value']
        entry['undone'] = False
        self.commit('重做：' + entry['label'], preserve_redo=True)

    def apply_certain_opinions(self, ids):
        from .review import safe_correction
        index, chosen, skipped = self.by_id(), [], []
        for cid in dict.fromkeys(ids):
            c = index.get(cid)
            opinion = c['opinions'][-1] if c and c['opinions'] else None
            r = opinion.get('suggestion') if opinion else None
            reason = ''
            if not c or not opinion or not r:
                reason = '没有文字建议'
            elif c['status'] == 'approved' or c.get('draft'):
                reason = '已有人工确认或草稿，不覆盖'
            else:
                reason = safe_correction(c, opinion)
            if reason:
                skipped.append({'id': cid, 'reason': reason})
            else:
                chosen.append((c, copy.deepcopy(r)))
        before = [copy.deepcopy(c) for c, r in chosen]
        for c, r in chosen:
            if c.get('text_review', {}).get('result') == 'correction':
                c.update(accepted=r, draft=None)
                c['text_review'].update(result='correction_applied', snapshot_hash=digest(r), applied_at=now())
            else:
                c.update(draft=r, status='pending')
        if chosen:
            self.commit('批量采用确定文字建议（保留AI修正与人工确认区别）', before)
        return {'applied': len(chosen), 'skipped': skipped}

    def import_legacy(self, folder, progress_path):
        """Read-only adapter for the existing reviewer, using its exact baseline fingerprint."""
        old = Path(folder)
        revision = read_json(old / 'srt_revision.json')
        progress = read_json(progress_path)
        if progress.get('project') != 'dragon-prince-subtitle-review' or progress.get('version') != 1 or progress.get('fingerprint') != revision.get('reviewer_fingerprint'):
            raise UserError('旧进度的项目、版本或指纹与旧基线不匹配。')
        if self.data['episodes']:
            raise UserError('旧项目导入仅可在空项目执行，避免与已有字幕混合。')
        baseline = old / 'source_srt'
        expected = revision['corrected_hashes']
        for p in baseline.glob('*.srt'):
            wanted = expected.get(p.name, expected.get(p.stem))
            if isinstance(wanted, dict):
                wanted = wanted.get('sha256', wanted.get('hash'))
            actual = hashlib.sha256(p.read_bytes()).hexdigest()
            if not wanted or actual != wanted:
                raise UserError('旧字幕基线指纹不同：' + p.name)
        results = self.import_pairs([{'episode': p.stem, 'srt': str(p),
                                     'media': str(old / 'audio' / (p.stem + '.wav')) if (old / 'audio' / (p.stem + '.wav')).exists() else ''}
                                    for p in sorted(baseline.glob('*.srt'))])
        if any('error' in x for x in results):
            raise UserError('旧字幕未完整导入，请查看项目配对结果。')
        codes = {}
        for task in revision.get('manual', []):
            hits = task.get('occurrences') if task['episode'] == '全剧' else [{'episode': task['episode'], 'id': i} for i in task['ids']]
            for hit in hits:
                codes.setdefault((hit['episode'], hit['id']), []).append(task['code'])
        mapping = {}
        for c in self.data['cues']:
            key = c['episode'] + ':' + str(c['source_number'])
            mapping[key] = c
        state = progress['state']
        if set(state.get('edits', {})) - set(mapping):
            raise UserError('旧进度含无法定位的条目，未套用。')
        before = copy.deepcopy(self.data['cues'])
        for key, c in mapping.items():
            edit = state.get('edits', {}).get(key)
            pending = list(codes.get((c['episode'], c['source_number']), []))
            if edit:
                row = {'text': edit['text'], 'start_ms': round(edit['start'] * 1000),
                       'end_ms': round(edit['end'] * 1000), 'deleted': edit['deleted']}
                if validate_row(row):
                    raise UserError('旧进度条目非法：' + key)
                pending = [x for x in pending if x not in edit.get('confirmed', [])]
                if edit.get('hold'):
                    c['draft'] = row
                    pending.append('EDIT')
                else:
                    if ' '.join(row['text'].split()) != ' '.join(c['accepted']['text'].split()):
                        c.pop('script_coverage', None)
                    c['accepted'] = row
            c['status'] = 'pending' if pending and not c['accepted']['deleted'] else 'approved'
            c['legacy_key'] = key
            c['note'] = '\n'.join(f'{code}: {state.get("notes", {}).get(code, "")}' for code in codes.get((c['episode'], c['source_number']), []) if state.get('notes', {}).get(code))
        self.data['legacy'] = {'project': progress['project'], 'fingerprint': progress['fingerprint'], 'saved_at': progress.get('savedAt'),
                               'mapping': {key: c['id'] for key, c in mapping.items()}}
        dest = self.root / 'originals' / 'legacy-progress.json'
        shutil.copy2(progress_path, dest)
        # Old transcripts are explicitly labelled imported evidence, never new AI review.
        for ep, e in self.data['episodes'].items():
            t = old / 'transcripts' / (ep + '.json')
            if t.exists():
                dest = self.root / 'evidence' / ep / 'transcript.json'
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(t, dest)
                e['transcript'] = str(dest.relative_to(self.root))
                e['duration_ms'] = round(read_json(t)['duration'] * 1000)
                e['local_status'] = '已导入旧识别证据，尚未运行本版初查'
        self.commit('导入旧项目已确认进度', before)
        return {'episodes': len(results), 'cues': len(mapping), 'pending': sum(c['status'] == 'pending' for c in mapping.values())}

    def update_legacy_progress(self, progress):
        meta = self.data.get('legacy')
        if not meta or progress.get('project') != meta['project'] or progress.get('fingerprint') != meta['fingerprint'] or progress.get('version') != 1:
            raise UserError('旧进度与本项目已建立的映射不匹配。请在空项目使用“导入旧审核项目”。')
        # Replaying arbitrary old progress over newer work is unsafe; retain evidence and require explicit per-cue review.
        raise UserError('该项目已导入旧进度。为保护新修订，请在新的空项目中导入另一份旧进度后核对。')

    def validate_export(self, episodes=None, delivery=False):
        return [item['message'] for item in self.export_checks(episodes, delivery)]

    def export_checks(self, episodes=None, delivery=False, *, review_data=None, categories=None, duplicates=None):
        from .review import category, issue_pending, issue_in_scope, task_in_scope
        from .terminology import context
        from .generation import SUBTITLE_PUNCTUATION, duplicate_unmatched_ids
        import unicodedata
        if delivery and review_data is None:
            review_data, _ = context(self)
        wanted = set(episodes or self.data['episodes'])
        errors = []
        def add(code, message, episode=None, cue=None, issue=None, **details):
            row = {'code': code, 'message': message, **details}
            if episode:
                row['episode'] = episode
            if cue:
                row['cue_id'] = cue['id']
            if issue:
                row['issue_id'] = issue['id']
            errors.append(row)

        if not wanted or not wanted <= set(self.data['episodes']):
            add('scope', '请选择有效集数')
            return errors
        for ep in sorted(wanted, key=episode_order):
            if self.data.get('mode') == 'generation' and not self.data['episodes'][ep].get('original_srt'):
                add('generation', f'第{ep}集尚未生成字幕', ep)
            previous = None
            for c in sorted((c for c in self.data['cues'] if c['episode'] == ep), key=lambda c: (accepted(c)['start_ms'], c['id'])):
                row = accepted(c)
                if delivery:
                    name = f'{ep} / {c["source_number"] or c["id"][:8]}'
                    if c.get('draft'):
                        reason = '有未确认的新增字幕或恢复草稿' if row['deleted'] else '有未确认草稿'
                        add('draft', f'{name} {reason}', ep, c)
                    elif not row['deleted']:
                        status = categories[c['id']] if categories is not None else category(c, review_data)
                        reason = {
                            'incomplete': '尚未完成文字审查',
                            'human': '尚未完成人工审查',
                            'correction': '有未确认的 AI 修正',
                            'term': '有待确认的术语',
                            'candidate': '有待试听的机器初查疑点',
                            'merged': '合并字幕仍需人工确认',
                        }.get(status)
                        if reason:
                            add('review', f'{name} {reason}', ep, c)
                if row['deleted']:
                    continue
                for message in validate_row(row, self.data['episodes'][ep]['duration_ms']):
                    add('format', f'{ep} / {c["source_number"] or c["id"][:8]}：{message}', ep, c)
                if delivery:
                    label = f'{ep} / {c["source_number"] or c["id"][:8]} · {stamp(row["start_ms"])}'
                    lines = row['text'].splitlines()
                    if len(lines) > 2 or len(''.join(lines)) > 44:
                        add('format', f'{label}：字幕须在两行以内，且不超过 44 字符', ep, c)
                    if any(unicodedata.category(ch).startswith('P') and
                           (ord(ch) in SUBTITLE_PUNCTUATION or unicodedata.east_asian_width(ch) in ('F', 'W'))
                           for ch in row['text']):
                        add('format', f'{label}：请将标点改为英文半角', ep, c)
                if previous and row['start_ms'] < previous:
                    add('overlap', f'{ep} / {c["source_number"] or c["id"][:8]} · {stamp(row["start_ms"])}：与上一条重叠', ep, c)
                previous = max(previous or 0, row['end_ms'])
        if delivery:
            index = self.by_id()
            if duplicates is None:
                duplicates = duplicate_unmatched_ids(self.data, wanted) if self.data.get('mode') == 'generation' else set()
            added_for_issue = {c['added_for_issue']: c for c in self.data['cues']
                               if c.get('added_for_issue') and not proposed(c)['deleted']}
            for issue in self.data['issues']:
                if issue['id'] in duplicates:
                    continue
                linked_cue = index.get(issue.get('cue_id'))
                scope = linked_cue['episode'] if linked_cue else str(issue.get('episode') or '')
                retained = issue.get('triage', {}).get('result') == 'retained'
                if ((scope in wanted or scope not in self.data['episodes'])
                        and (not issue.get('cue_id') or retained)
                        and issue_in_scope(self.data, issue) and issue_pending(issue)):
                    excerpt = issue.get('script_text') or issue.get('evidence_text') or issue.get('message') or issue['id']
                    add('issue', f'{scope or "集数未定位"} · {stamp(issue.get("start_ms", 0))}：{issue.get("kind", "独立疑点")}待处理，{excerpt[:100]}',
                        scope, linked_cue or added_for_issue.get(issue['id']), issue)
            if any(not x.get('resolved') for x in self.data['opinion_conflicts']):
                add('conflict', '有待处理的意见导入冲突')
            for task in self.data.get('review_tasks', []):
                if task.get('resolved') or not task_in_scope(self.data, task):
                    continue
                scope = {str(task.get('episode') or '')}
                scope.update(str(ep) for ep in task.get('related_episodes', []))
                scope.update(index[cid]['episode'] for cid in task.get('related_stable_ids', []) if cid in index)
                scope.intersection_update(self.data['episodes'])
                if not scope or scope & wanted:
                    add('task', task.get('reason') or task.get('message') or '有尚未处理的审查任务',
                        task_id=task['id'], related_episodes=sorted(scope, key=episode_order))
        return errors

    @staticmethod
    def export_body(cue, text, layout):
        text = text.strip()
        if layout == 'keep' or '\n' not in text:
            return text
        source = cue.get('layout_source')
        if (source and cue.get('original', {}).get('text') == text and
                ''.join(source.split()) == ''.join(text.split())):
            return source.strip()
        if layout != 'all':
            return text
        # Explicit opt-in for legacy/manual text of unknown origin.
        lines = text.splitlines()
        out = lines[0].strip()
        for line in lines[1:]:
            line = line.strip()
            if not line:
                continue
            if out and out[-1] not in "([{-/‘“" and line[0] not in ".,!?;:)]}，。？！；：、’”'" and not re.search(
                    r'[\u3400-\u9fff，。！？、；：」』「『（）]', out[-1]+line[0]):
                out += ' '
            out += line
        return out

    def srt_text(self, episode, *, join_short_gaps=False, layout='keep'):
        blocks, mapping = [], []
        rows = sorted((c for c in self.data['cues'] if c['episode'] == episode), key=lambda c: (accepted(c)['start_ms'], c['id']))
        active = [c for c in rows if not accepted(c)['deleted']]
        joined = {}
        if join_short_gaps:
            for left, right in zip(active, active[1:]):
                end, target = accepted(left)['end_ms'], accepted(right)['start_ms']
                if short_gap(end, target) and not any(
                        accepted(item)['start_ms'] < target and accepted(item)['end_ms'] > end
                        for item in active if item is not left):
                    joined[left['id']] = target
        n = 0
        for c in rows:
            row = accepted(c)
            if not row['deleted']:
                n += 1
                end = joined.get(c['id'], row['end_ms'])
                blocks.append(f'{n}\n{stamp(row["start_ms"])} --> {stamp(end)}\n{self.export_body(c,row["text"],layout)}\n')
            mapping.append({'stable_id': c['id'], 'original_number': c['source_number'], 'exported_number': None if row['deleted'] else n,
                            'merged_ids': c.get('merged_ids'), 'merged_into': c.get('merged_into')})
        return '\n'.join(blocks), mapping

    def cleanup_plan(self):
        # Audio/transcripts/chunks are evidence, including evidence shared with external AI.
        # Only these two allowlisted regenerable locations can ever be removed.
        files = []
        for category, relative in [('临时处理文件', 'cache/tmp'), ('波形（可重新生成）', 'cache/waveforms')]:
            root = self.root / relative
            if not root.exists() or root.is_symlink() or getattr(root, 'is_junction', lambda: False)():
                continue
            for p in root.rglob('*'):
                if p.is_file() and not p.is_symlink() and inside(p, root):
                    files.append({'path': str(p.relative_to(self.root)), 'bytes': p.stat().st_size, 'category': category})
        return {'project': self.data['name'], 'root': str(self.root), 'files': files, 'bytes': sum(p['bytes'] for p in files),
                'warning': '波形下次播放时重新生成；完整音频、识别分段、交接证据、模型、原素材及全部审核记录保留。',
                'token': digest(files)}

    def cleanup(self, token):
        plan = self.cleanup_plan()
        if token != plan['token']:
            raise UserError('缓存范围已变化，请重新预览后确认。')
        results = []
        for item in plan['files']:
            p = self.root / item['path']
            if not inside(p, self.root / 'cache') or p.is_symlink():
                results.append({'path': item['path'], 'error': '路径安全检查未通过'})
                continue
            try:
                p.unlink()
                results.append({'path': item['path'], 'deleted': True})
            except OSError as exc:
                results.append({'path': item['path'], 'error': str(exc)})
        self.commit('清理可再生成缓存', extra={'results': results})
        return results
