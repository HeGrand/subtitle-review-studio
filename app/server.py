import argparse
import copy
import errno
import json
import mimetypes
import os
import re
import secrets
import socket
import sys
import threading
import time
import traceback
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .core import APP_ROOT, Project, UserError, atomic_json, episode_order, normalize_episode, read_json, scan_pairs, inside
from .processing import Processor, waveform
from .exchange import export_srt, export_ai, import_opinions, backup
from .acceleration import public_status
from . import __version__
from .file_access import browse,make_directory,import_document



class State:
    def __init__(self):
        self.mutex = threading.RLock()
        self.processor = Processor(self.mutex)
        self.project = None
        self.token = secrets.token_urlsafe(32)
        self.client = None
        self.last_seen = 0
        self.port = 0
        self.recent_path = APP_ROOT / '.runtime' / 'recent.json'

    def recent(self):
        try:
            return read_json(self.recent_path)
        except (OSError, ValueError):
            return []

    def remember(self):
        p = self.project
        items = [{'name': p.data['name'], 'path': str(p.root)}, *[x for x in self.recent() if x['path'] != str(p.root)]]
        atomic_json(self.recent_path, items[:15])

    def client_check(self, client):
        if not client:
            raise UserError('页面会话无效，请刷新。')
        if self.client and client != self.client and time.monotonic() - self.last_seen < 35:
            raise UserError('另一个页面正在使用本程序。请先关闭原页面，35秒后再刷新；不会覆盖原页面进度。')
        self.client, self.last_seen = client, time.monotonic()

    def switch(self, folder, name=None):
        self.processor.pause()
        if self.project and self.project.root == Path(folder).resolve():
            return
        new = Project.open(folder) if name is None else Project.create(folder, name)
        try:
            if self.project:
                self.project.close()
        except Exception:
            new.lock.close()
            raise
        self.project = new
        self.remember()


STATE = State()


def models_available():
    root = Path.home() / '.cache/huggingface/hub'
    bundled = [str(p.parent) for p in (APP_ROOT / '.runtime/models').glob('*/model.bin')]
    return bundled + [str(p.parent) for p in root.glob('models--*/snapshots/*/model.bin')]


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        # Avoid writing material paths, tokens or source text to the app directory.
        pass

    def send(self, code, body, content_type='application/json; charset=utf-8'):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def authorize(self, api=True):
        if self.headers.get('Host') not in (f'127.0.0.1:{STATE.port}', f'localhost:{STATE.port}'):
            raise UserError('只接受本机地址。')
        origin = self.headers.get('Origin')
        if origin and origin not in (f'http://127.0.0.1:{STATE.port}', f'http://localhost:{STATE.port}'):
            raise UserError('禁止其他网页操作本地项目。')
        if api:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            token = self.headers.get('X-App-Token') or query.get('token', [''])[0]
            if not secrets.compare_digest(token, STATE.token):
                raise UserError('请求凭据无效，请从启动入口重新打开。')

    def do_GET(self):
        try:
            self.authorize(False)
            parsed = urllib.parse.urlsplit(self.path)
            path, q = parsed.path, urllib.parse.parse_qs(parsed.query)
            portable = (APP_ROOT / 'portable.json').is_file()
            if path in ('/', '/index.html'):
                if portable or not (APP_ROOT / 'web/index.html').is_file():
                    self.send_response(302)
                    self.send_header('Location', '/workbench/')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                page = (APP_ROOT / 'web/index.html').read_text(encoding='utf-8')
                return self.send(200, page.replace('__APP_TOKEN__', STATE.token).replace('__APP_VERSION__', __version__).encode(),
                                 'text/html; charset=utf-8')
            if path == '/studio.svg':
                logo = APP_ROOT / 'workbench/dist/studio.svg'
                if not logo.is_file() and not portable:
                    logo = APP_ROOT / 'web/studio.svg'
                return self.send(200, logo.read_bytes(), 'image/svg+xml')
            if path == '/workbench/':
                entry = APP_ROOT / 'workbench/dist/index.html'
                if not entry.is_file():
                    return self.send(404, b'Run npm run build:workbench first.', 'text/plain; charset=utf-8')
                page = entry.read_text(encoding='utf-8').replace('__APP_TOKEN__', STATE.token)
                return self.send(200, page.encode('utf-8'), 'text/html; charset=utf-8')
            if re.fullmatch(r'/workbench/assets/[A-Za-z0-9_.-]+\.(?:js|css)', path):
                asset = APP_ROOT / 'workbench/dist/assets' / path.rsplit('/', 1)[1]
                if asset.is_file():
                    return self.send(200, asset.read_bytes(), 'text/css; charset=utf-8' if path.endswith('.css') else 'text/javascript; charset=utf-8')
            if not portable and path in ('/style.css', '/review.css', '/app.js', '/review-helpers.js', '/file-access.js', '/file-access.css', '/generation.js', '/generation.css', '/split-wave.js'):
                return self.send(200, (APP_ROOT / 'web' / path[1:]).read_bytes(), 'text/css' if path.endswith('.css') else 'text/javascript; charset=utf-8')
            self.authorize()
            if path == '/api/capabilities':
                return self.send(200,{'version':__version__,'file_browser':True,'generation':True,'app_root':str(APP_ROOT)})
            if path == '/api/ai-config':
                from .ai_config import public_config
                return self.send(200, public_config())
            if path == '/api/state':
                with STATE.mutex:
                    STATE.client_check(self.headers.get('X-Client'))
                    return self.send(200, {'project': STATE.project.snapshot() if STATE.project else None, 'recent': STATE.recent(),
                                           'models': models_available(), 'processing': STATE.processor.active(),'acceleration':public_status(),'file_access':True})
            if path == '/api/export-check':
                with STATE.mutex:
                    STATE.client_check(self.headers.get('X-Client'))
                    p = STATE.project
                    if not p or q.get('project') != [p.data['project_id']]:
                        raise UserError('项目已切换，请重新检查导出。')
                    episodes = q.get('episode') or sorted(p.data['episodes'], key=episode_order)
                    missing_media = []
                    for ep in episodes:
                        media = p.data['episodes'].get(ep, {}).get('media')
                        if media:
                            try:
                                exists = Path(media).is_file()
                            except OSError:
                                exists = False
                            if not exists:
                                missing_media.append({'episode': ep, 'path': media})
                    return self.send(200, {'current': p.export_checks(episodes), 'delivery': p.export_checks(episodes, True),
                                           'missing_media': missing_media, 'revision': p.data['revision']})
            if path == '/api/waveform':
                with STATE.mutex:
                    p = STATE.project
                    ep = q.get('episode', [''])[0]
                    if not p or ep not in p.data['episodes'] or ('project' in q and q['project'] != [p.data['project_id']]):
                        raise UserError('集数不存在')
                    e = p.data['episodes'][ep]
                    if not e.get('audio'):
                        return self.send(200, {'peaks': []})
                    output = p.root / 'cache/waveforms' / (ep + '.json')
                    if not output.exists() or read_json(output).get('version') != 2:
                        waveform(p.root / e['audio'], output)
                    result = read_json(output)
                    if q.get('include_words') == ['1']:
                        from .processing import aligned_words
                        start, end = int(q['start_ms'][0]), int(q['end_ms'][0])
                        if not 0 <= start < end <= e['duration_ms']:
                            raise UserError('波形字幕范围无效')
                        result['words'] = aligned_words(read_json(p.root / e['transcript']), start, end) if e.get('transcript') else []
                    return self.send(200, result)
            if path == '/api/media':
                with STATE.mutex:
                    p = STATE.project
                    if not p:
                        raise UserError('没有打开项目')
                    if q.get('project', [''])[0] != p.data['project_id']:
                        raise UserError('播放器属于已关闭的项目')
                    clip_id = q.get('issue', [''])[0]
                    if clip_id:
                        issue = next((x for x in p.data['issues'] if x['id'] == clip_id), None)
                        if not issue or not issue.get('clip'):
                            raise UserError('疑点音频尚未生成')
                        media = p.root / issue['clip']
                    else:
                        ep = p.data['episodes'].get(q.get('episode', [''])[0])
                        if not ep:
                            raise UserError('集数不存在')
                        is_video = q.get('video') == ['1']
                        media = Path(ep['media']) if is_video or not ep.get('audio') else Path(ep['audio'])
                        if not str(media) or str(media) == '.':
                            raise UserError('没有关联媒体')
                        if not media.is_absolute():
                            media = p.root / media
                    if not media.is_file():
                        raise UserError('素材不可访问；可切换缓存音频或重新定位')
                    # Open while holding project lock; stream releases it, so project switching cannot redirect the file.
                    file = media.open('rb')
                with file:
                    size = os.fstat(file.fileno()).st_size
                    start, end = 0, size - 1
                    range_header = self.headers.get('Range')
                    if range_header:
                        match = re.fullmatch(r'bytes=(\d+)-(\d*)', range_header)
                        if not match:
                            return self.send(416, {'error': '不支持此Range'})
                        start = int(match[1])
                        end = min(size - 1, int(match[2]) if match[2] else size - 1)
                        if start > end:
                            return self.send(416, {'error': 'Range超出文件'})
                    self.send_response(206 if range_header else 200)
                    self.send_header('Content-Type', mimetypes.guess_type(str(media))[0] or 'application/octet-stream')
                    self.send_header('Content-Length', str(end - start + 1))
                    self.send_header('Accept-Ranges', 'bytes')
                    self.send_header('Cache-Control', 'no-store')
                    if range_header:
                        self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                    self.end_headers()
                    file.seek(start)
                    left = end - start + 1
                    while left:
                        b = file.read(min(left, 128 * 1024))
                        if not b:
                            break
                        self.wfile.write(b)
                        left -= len(b)
                return
            self.send(404, {'error': '不存在的地址'})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (OSError, UserError, ValueError, KeyError) as exc:
            self.send(400, {'error': str(exc)})

    def do_POST(self):
        try:
            self.authorize()
            size = int(self.headers.get('Content-Length', 0))
            if size > 20 * 1024 * 1024:
                raise UserError('请求过大；意见请用文件导入。')
            body = json.loads(self.rfile.read(size) or b'{}')
            route = urllib.parse.urlsplit(self.path).path.removeprefix('/api/')
            with STATE.mutex:
                STATE.client_check(self.headers.get('X-Client'))
            if route == 'environment-check':
                from .selfcheck import inspect
                with STATE.mutex:
                    root = STATE.project.root if STATE.project else None
                model = body.get('model') or next(iter(models_available()), '')
                return self.send(200, {'checks': inspect(model,root)})
            if route in ('screening-info','screening-position','screening-rate'):
                from .screening import remember, resume, frame_rate
                with STATE.mutex:
                    p = STATE.project
                    if not p or p.data['project_id'] != body.get('project_id'):
                        raise UserError('审片项目已切换。')
                    if route == 'screening-position':
                        return self.send(200,remember(p,body['episode'],body['media'],body['ms']))
                    if route == 'screening-info':
                        return self.send(200,resume(p,body['episode'],body.get('last') is True))
                    item = dict(p.data['episodes'].get(body['episode'], {}))
                # Never hold the project mutex over decoder import or media probing.
                return self.send(200,{'fps': frame_rate(item)})
            if route == 'ai-config-save':
                from .ai_config import save_config
                with STATE.mutex:
                    return self.send(200, {'ok': True, 'result': save_config(body)})
            if route == 'export-folder':
                from .ai_config import save_export_folder
                with STATE.mutex:
                    return self.send(200, {'ok': True, 'result': save_export_folder(body['folder'])})
            if route == 'ai-config-test':
                from .ai_config import test_connection
                return self.send(200, {'ok': True, 'result': test_connection()})
            if route == 'generation-ai-extract':
                return self.send(200, {'ok': True, 'result': self.ai_extract(body)})
            if route == 'generation-ai-wrap':
                return self.send(200, {'ok': True, 'result': self.ai_wrap(body)})
            if route == 'ai-review-episode':
                return self.send(200, {'ok': True, 'result': self.ai_review_episode(body)})
            if route == 'browse':
                return self.send(200,browse(body.get('path',''),body.get('kind','folder'),body.get('query','')))
            if route == 'mkdir':
                return self.send(200,{'path':make_directory(body.get('parent',''),body.get('name',''))})
            if route == 'pick':
                raise UserError('旧版系统选择窗口已停用，请刷新页面后使用统一文件浏览器')
            if route == 'pause':
                STATE.processor.pause()
                return self.send(200, {'ok': True})
            if route in ('open', 'create', 'close'):
                # Never wait for a worker while holding its save mutex.
                STATE.processor.pause()
            with STATE.mutex:
                if route == 'scan':
                    return self.send(200, scan_pairs(body.get('media_dir'), body.get('srt_dir')))
                if route in ('create', 'open'):
                    mode = body.get('mode', 'review')
                    if route == 'create' and mode not in ('review', 'generation'):
                        raise UserError('未知项目模式')
                    STATE.switch(body['folder'], body.get('name', '') if route == 'create' else None)
                    if route == 'create':
                        STATE.project.data['mode'] = mode
                        if mode == 'generation':
                            STATE.project.data['review_scope'] = 'generated_subtitles'
                        STATE.project.save()
                    return self.send(200, {'ok': True})
                if route == 'close':
                    if STATE.project:
                        if body.get('finished'):
                            errors = STATE.project.validate_export(delivery=True)
                            if errors:
                                raise UserError('仍有待审或格式问题，不能标记完成：\n' + '\n'.join(errors[:15]))
                            data = STATE.project.data
                            delivered = {episode for export in data['exports']
                                         if export['type'] == 'delivery' and export.get('revision') == data['revision']
                                         for episode in export.get('episodes', [])}
                            missing = sorted(data['episodes'].keys() - delivered)
                            if missing:
                                raise UserError('本次修订还有集数未导出交付版：' + '、'.join(missing))
                            STATE.project.data['finished'] = True
                        STATE.project.close()
                        STATE.project = None
                    return self.send(200, {'ok': True})
                p = STATE.project
                if not p:
                    raise UserError('请先新建或打开项目。')
                if body.get('project_id',p.data['project_id'])!=p.data['project_id']:
                    raise UserError('项目已切换，请在目标项目重新操作')
                readonly = route in ('cleanup-plan', 'save')
                if not readonly and body.get('revision') != p.data['revision']:
                    raise UserError('页面版本已变化，请刷新后重试；修改未套用。')
                if STATE.processor.active() and route not in ('edit', 'add-cue', 'save'):
                    raise UserError('请先暂停本地任务，再执行此操作。')
                old = copy.deepcopy(p.data)
                try:
                    result = self.project_action(route, body, p)
                except Exception:
                    p.data = old
                    # Some multi-step adapters have already saved a valid intermediate state.
                    # Restore the last complete pre-operation state before reporting failure.
                    if route == 'legacy':
                        p.save()
                    raise
                response = {'ok': True, 'result': result}
                if route == 'review-decision' and body.get('return_project'):
                    patch = p.review_patch(set(result['episodes']))
                    if patch is None:
                        response['project'] = p.snapshot()
                    else:
                        response['patch'] = patch
                if body.get('return_project') and route in ('edit', 'undo', 'redo', 'add-cue', 'resolve', 'issue-candidate', 'ignore-unmatched',
                                                            'review-avoid-overlap', 'review-trim-neighbor', 'review-join-boundary',
                                                            'subtitle-layout', 'review-short-gaps', 'review-add-gap', 'apply-certain'):
                    response['project'] = p.snapshot()
                self.send(200, response)
        except (OSError, ValueError, KeyError, TypeError, UserError) as exc:
            if locals().get('route') in ('export', 'export-folder') and isinstance(exc, OSError):
                if getattr(exc, 'winerror', None) in (32, 33) or exc.errno == errno.EBUSY:
                    code, message = 'file_busy', '输出文件或文件夹正被其他程序占用。'
                elif exc.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
                    code, message = 'directory_access', '无法写入所选目录。'
                elif exc.errno in (errno.ENOENT, errno.ENOTDIR):
                    code, message = 'directory_missing', '保存目录已移动或磁盘未连接。'
                elif exc.errno == errno.ENOSPC:
                    code, message = 'disk_full', '保存目录所在的磁盘空间不足。'
                else:
                    code, message = 'export_io', '写入字幕时发生文件错误。'
                return self.send(400, {'error': message, 'code': code, 'detail': traceback.format_exc()})
            self.send(400, {'error': str(exc)})
        except Exception as exc:
            traceback.print_exc()
            if locals().get('route') in ('export', 'export-folder'):
                return self.send(500, {'error': '导出操作未能完成。', 'code': 'unexpected', 'detail': traceback.format_exc()})
            self.send(500, {'error': '操作失败，进度未切换：' + str(exc)})

    def project_action(self, route, b, p):
        if route.startswith('generation-'):
            from . import generation
            generation.require_generation(p)
            if route == 'generation-script':
                return generation.import_script(p, b['path'])
            if route == 'generation-confirm-batch':
                return generation.confirm_batch(p, b['items'])
            if route == 'generation-confirm':
                return generation.confirm_lines(p, b['episode'], b['language'], b['lines'])
            if route == 'generation-mark-lines':
                return generation.mark_lines(p, b['episode'], b['language'], b['confirmed'])
            if route == 'generation-video':
                return generation.add_video(p, b['episode'], b['media'], b['language'])
            if route == 'generation-episode-versions':
                return generation.episode_versions(p, b['episode'])
            if route == 'generation-restore-version':
                return generation.restore_episode_version(p, b['episode'], b['version_id'])
            if route == 'generation-reset-episode':
                return generation.reset_episode(p, b['episode'])
            if route == 'generation-onset-preview':
                from .onset import preview
                return preview(p, b['episode'])
            if route == 'generation-gap-preview':
                from .onset import gap_preview
                return gap_preview(p, b['episode'])
            if route == 'generation-gap-apply':
                from .onset import apply_gaps
                if b.get('preview_revision') != p.data['revision']:
                    raise UserError('字幕已变化，请重新预览短空档。')
                return apply_gaps(p, b['episode'], b['ids'])
            if route == 'generation-onset-apply':
                from .onset import apply
                if b.get('preview_revision') != p.data['revision']:
                    raise UserError('字幕已变化，请重新预览入点建议。')
                return apply(p, b['episode'], b['changes'])
            if route == 'generation-settings':
                values = b['settings']
                limits = {'max_line_chars_en': (8, 80), 'max_line_chars_zh': (8, 40), 'max_cue_seconds': (1, 12)}
                for key, bounds in limits.items():
                    value = float(values[key])
                    if not bounds[0] <= value <= bounds[1]:
                        raise UserError('断句设置超出允许范围')
                settings = {k: float(values[k]) if k == 'max_cue_seconds' else int(values[k]) for k in limits}
                quiet_onset = values.get('quiet_onset', p.data.get('generation', {}).get('settings', {}).get('quiet_onset', True))
                if type(quiet_onset) is not bool:
                    raise UserError('轻声起音设置应为开启或关闭。')
                settings['quiet_onset'] = quiet_onset
                p.data.setdefault('generation', {})['settings'] = settings
                p.commit('修改生成断句设置')
                return
        if route == 'pairs':
            if p.data.get('mode') == 'generation':
                raise UserError('生成项目请添加视频，无需导入已有 SRT。')
            return p.import_pairs(b['pairs'])
        if route == 'edit':
            return p.edit(b['ids'], b['action'], b.get('values'))
        if route == 'subtitle-layout':
            from .subtitle_layout import layout
            return layout(p, b['id'], b['action'], b['values'])
        if route == 'add-cue':
            return p.add_cue(b['episode'], b['row'], b.get('issue_id'), b.get('approve', False))
        if route == 'review-add-gap':
            return p.add_gap_draft(b['episode'], b['start_ms'], b['end_ms'])
        if route == 'review-short-gaps':
            return p.join_short_gaps(b['episode'])
        if route == 'issue-candidate':
            return p.save_issue_candidate(b['id'], b['values'])
        if route == 'review-avoid-overlap':
            return p.avoid_review_overlap(cue_id=b.get('cue_id'), issue_id=b.get('issue_id'),
                                          start_ms=b['start_ms'], end_ms=b['end_ms'])
        if route == 'review-trim-neighbor':
            return p.trim_review_neighbor(neighbor_id=b['neighbor_id'], cue_id=b.get('cue_id'), issue_id=b.get('issue_id'))
        if route == 'review-join-boundary':
            return p.join_review_boundary(cue_id=b.get('cue_id'), issue_id=b.get('issue_id'),
                                          neighbor_id=b['neighbor_id'], which=b['which'], target=b['target'])
        if route == 'undo':
            return p.undo()
        if route == 'redo':
            return p.redo()
        if route == 'apply-certain':
            return p.apply_certain_opinions(b['ids'])
        if route == 'merge-preview':
            from .review import merge_plan
            return merge_plan(p)
        if route == 'merge-apply':
            from .review import merge_apply
            return merge_apply(p,b['ids'],b['token'])
        if route == 'term-preview':
            from .terminology import plan
            return plan(p)
        if route == 'term-apply':
            from .terminology import apply
            return apply(p,b['group_id'],b['choice'],b.get('text',''),b['token'])
        if route == 'scope-ignore':
            from .review import issue_in_scope
            ids=set(b['ids']);matches=[i for i in p.data['issues'] if i['id'] in ids]
            if len(matches)!=len(ids) or any(issue_in_scope(p.data,i) for i in matches):
                raise UserError('批量收起仅适用于没有对应字幕的范围外记录。')
            before=copy.deepcopy(p.data['issues'])
            for item in matches:item.update(excluded_by_user=True,scope_decision='用户仅审查已有字幕，不标记为人工通过')
            p.commit('批量收起范围外识别记录',extra={'issues_before':before})
            return {'excluded':len(matches)}
        if route == 'reclassify':
            from .review import migrate
            changed=migrate(p.data)
            if changed:p.save()
            return {'changed':changed}
        if route == 'save':
            return p.save()
        if route == 'reference':
            return p.add_reference(b['path'], b['kind'])
        if route == 'reference-upload':
            return import_document(p,b['name'],b['content'],b['kind'])
        if route == 'relink':
            return p.relink(b['episode'], b['path'], b.get('kind', 'media'))
        if route == 'episode-manage':
            return p.manage_episode(b['episode'], b['action'], b.get('reason', ''))
        if route == 'quality-eval':
            from .quality_eval import compare
            from .core import parse_srt, accepted
            ep = b['episode']
            if not ep or ep not in p.data['episodes']:
                raise UserError('请先选择要评测的集数')
            rows = sorted((accepted(c) for c in p.data['cues'] if c['episode']==ep and not accepted(c)['deleted']),
                          key=lambda row:row['start_ms'])
            reference, warnings = parse_srt(b['reference'])
            report = compare([dict(row, source_number=i) for i,row in enumerate(rows,1)], reference,
                             p.snapshot()['quality'][ep]['manual_review'])
            return dict(report, warnings=warnings)
        if route == 'process':
            if b.get('require_lines'):
                available = {(x['episode'], x['language']) for x in p.data.get('generation', {}).get('lines', []) if x['text'].strip()}
                if any((ep, p.data['episodes'][ep]['generation_language']) not in available for ep in b['episodes']):
                    raise UserError('所选文稿已变化，请检查后重试。')
            return STATE.processor.start(p, b['episodes'], b.get('model', ''), b.get('download_model', 'small'),
                                         skip_missing=b.get('skip_missing') is True, rematch=b.get('rematch') is True)
        if route == 'acceleration-reset':
            if STATE.processor.active():raise UserError('请先暂停初查，再重新测速。')
            from .acceleration import profile_path
            atomic_json(profile_path(),{'profiles':{}})
            return {'reset':True}
        if route == 'cleanup-plan':
            return p.cleanup_plan()
        if route == 'cleanup':
            return p.cleanup(b['token'])
        if route == 'export':
            folder = b['folder']
            if inside(folder, p.root):
                raise UserError('请将导出保存到当前项目以外的输出文件夹，避免转交包递归包含自身。')
            if b['kind'] == 'ai':
                return export_ai(p, folder, b.get('full', False))
            if b['kind'] == 'backup':
                return backup(p, folder, b.get('include_video', False))
            return export_srt(p, folder, b.get('episodes'), b['kind'] == 'delivery',
                              join_short_gaps=b.get('join_short_gaps') is True, layout=b.get('layout'))
        if route == 'import':
            try:data=b['data'] if 'data' in b else read_json(b['path'])
            except ValueError as error:raise UserError('AI意见JSON无法解析，请检查文件是否完整且为UTF-8格式') from error
            if not isinstance(data,dict):raise UserError('AI意见JSON必须是一个完整对象')
            return import_opinions(p,data)
        if route == 'legacy':
            return p.import_legacy(b['folder'], b['progress'])
        if route == 'ignore-unmatched':
            return p.ignore_unmatched(b['ids'])
        if route == 'review-decision':
            action, ids = b['action'], b['ids']
            if not isinstance(ids, list) or not ids or any(not isinstance(key, str) for key in ids):
                raise UserError('请选择要处理的条目。')
            selected = set(ids)
            items = p.data['cues'] if action == 'approve' else p.data['issues']
            episodes = {item['episode'] for item in items if item['id'] in selected}
            if action == 'approve' and len(ids) == 1:
                p.edit(ids, 'approve', b.get('values'))
            elif action == 'ignore':
                p.ignore_unmatched(ids)
            elif action == 'adopt' and len(ids) == 1 and len(episodes) == 1:
                p.add_cue(next(iter(episodes)), b['row'], ids[0], True)
            elif action == 'adopt-many':
                p.adopt_unmatched(ids)
            else:
                raise UserError('未找到可执行的听改操作。')
            return {'episodes': sorted(episodes)}
        if route == 'resolve':
            items = p.data['opinion_conflicts'] if b['kind'] == 'conflict' else p.data.get('review_tasks', []) if b['kind'] == 'task' else p.data['issues']
            item = next((x for x in items if x['id'] == b['id']), None)
            if not item:
                raise UserError('事项不存在')
            snapshot_key = {'issue': 'issues_before', 'task': 'review_tasks_before'}.get(b['kind'])
            extra = {snapshot_key: copy.deepcopy(items)} if snapshot_key else None
            item.update(resolved=bool(b['resolved']), resolution=str(b.get('note', '人工已查看并决定')), resolved_at=time.time())
            p.commit('人工处理独立疑点/意见冲突', extra=extra)
            return
        raise UserError('未知操作')

    def ai_review_episode(self, body):
        from .api_review import boundary_plan, opinion, review_rows
        from .core import digest
        ep = body['episode']
        with STATE.mutex:
            p = STATE.project
            if (not p or body.get('project_id') != p.data['project_id']
                    or body.get('revision') != p.data['revision'] or STATE.processor.active()):
                raise UserError('项目已变化或正在处理，请稍后重试。')
            revision = p.data['revision']
            ordered = sorted((c for c in p.snapshot()['cues'] if c['episode'] == ep and not c['accepted']['deleted']),
                             key=lambda c: (c['accepted']['start_ms'], c['id']))
            cues = [c for c in ordered if c['status'] != 'approved' and not c.get('draft')]
            previous_run = p.data.get('api_review_runs', {}).get(ep, {})
            if body.get('resume'):
                cues = [c for c in cues if c.get('api_review', {}).get('snapshot_hash') != digest(c['accepted'])]
            if not cues:
                if body.get('resume'):
                    return {'reviewed': 0, 'findings': 0, 'skipped': 0, 'unreviewed': 0, 'ignored': 0, 'failures': []}
                raise UserError('本集没有可复查的待审字幕。')
            eligible = {c['id'] for c in cues}
            following = {a['id']: b for a, b in zip(ordered, ordered[1:]) if b['id'] in eligible
                         and p.data.get('mode') == 'generation'
                         and 0 <= b['accepted']['start_ms'] - a['accepted']['end_ms'] < 500}
            rows = [{'id': c['id'], 'subtitle': c['accepted']['text'],
                     'asr': c['script_context']['asr_text'],
                     'script': c['script_context']['script_excerpt'] if c['script_context']['script_status'] == 'matched' else '',
                     'context_candidate': c['script_context']['script_excerpt'] if c['script_context']['script_status'] == 'context_candidate' else ''}
                    for c in cues]
            for row, cue in zip(rows, cues):
                coverage = cue['script_context'].get('script_coverage')
                if coverage:
                    row['script'] = coverage['text']
                    row['script_coverage'] = {key: coverage[key] for key in ('from', 'to', 'total', 'missing')}
                if row['id'] in following:
                    row['next'] = following[row['id']]['accepted']['text']
        failures = []
        findings, reviewed, ignored = review_rows(rows, failures)
        saved, skipped = 0, 0
        with STATE.mutex:
            if STATE.project is not p or p.data['revision'] != revision or STATE.processor.active():
                raise UserError('复查期间项目发生变化，建议未保存，请重试。')
            index, before = p.by_id(), []
            for item in cues:
                if item['id'] not in reviewed:
                    continue
                c = index[item['id']]
                result = findings.get(c['id'])
                has_asr = bool(item['script_context']['asr_text'].strip())
                if not result and not has_asr:
                    skipped += 1
                if not result and not has_asr and not c.get('api_review'):
                    continue
                before.append(copy.deepcopy(c))
                c['opinions'] = [o for o in c['opinions'] if o.get('origin') != 'api_review']
                c.pop('api_review', None)
                if result:
                    layout = boundary_plan(p, c, following.get(c['id']), result[2])
                    c['opinions'].append(opinion(c, item['script_context'], result, layout))
                    c['api_review'] = {'snapshot_hash': digest(c['accepted']), 'reason': result[0]}
                    saved += 1
                elif has_asr:
                    c['api_review'] = {'snapshot_hash': digest(c['accepted']), 'result': 'clear'}
                    saved += 1
            summary = {'reviewed': saved, 'findings': len(findings), 'skipped': skipped,
                       'unreviewed': len(cues) - len(reviewed),
                       'unreviewed_ids': [c['id'] for c in cues if c['id'] not in reviewed],
                       'ignored': ignored, 'failures': list(dict.fromkeys(failures))}
            runs = p.data.setdefault('api_review_runs', {})
            runs[ep] = summary
            p.commit('AI 复查本集字幕', before, {'api_review_run_before': {'episode': ep, 'value': previous_run}})
        return summary

    def ai_wrap(self, body):
        from .generation import ai_wrap_lines, has_generated, require_generation
        ep, lang = body['episode'], body['language']
        if lang not in ('en', 'zh'):
            raise UserError('请选择中文或英文')
        with STATE.mutex:
            p = STATE.project
            if not p or body.get('project_id') != p.data['project_id'] or body.get('revision') != p.data['revision']:
                raise UserError('项目已变化，请刷新后重试')
            require_generation(p)
            if STATE.processor.active() or has_generated(p, ep):
                raise UserError('只可对尚未生成的本集文稿进行 AI 断句')
            g = p.data.get('generation', {})
            if ep not in p.data['episodes'] and ep not in g.get('episode_source', {}):
                raise UserError('未找到本集')
            width = int(g.get('settings', {}).get('max_line_chars_' + lang, 18 if lang == 'zh' else 42))
            revision = p.data['revision']
        lines = ai_wrap_lines(body['text'], lang, width)
        with STATE.mutex:
            if STATE.project is not p or p.data['revision'] != revision or STATE.processor.active():
                raise UserError('断句期间项目发生变化，请重试')
        return {'lines': lines}

    def ai_extract(self, body):
        from .generation import ai_wrap_groups, has_generated, join_extracted_dialogue, require_generation
        from .ai_config import extract_lines
        ep, lang = normalize_episode(body['episode']), body['language']
        if not ep:
            raise UserError('请填写有效集数，如 38 或 38A。')
        if lang not in ('en', 'zh'):
            raise UserError('请选择中文或英文')
        with STATE.mutex:
            p = STATE.project
            if not p or body.get('project_id') != p.data['project_id'] or body.get('revision') != p.data['revision']:
                raise UserError('项目已变化，请刷新后重试')
            require_generation(p)
            if STATE.processor.active() or has_generated(p, ep):
                raise UserError('生成中或已进入听改的集数不能重新提取')
            source = copy.deepcopy(p.data.get('generation', {}).get('episode_source', {}).get(ep, []))
            if not source:
                raise UserError('未找到本集剧本')
            revision = p.data['revision']
            width = int(p.data['generation'].get('settings', {}).get('max_line_chars_' + lang, 18 if lang == 'zh' else 42))
            reference = next(r for r in p.data['references'] if r['id'] == p.data['generation']['reference_id'])
        result = join_extracted_dialogue(extract_lines(source, lang), lang)
        groups, fallback = ai_wrap_groups([line['text'] for line in result], lang, width, fallback=True)
        with STATE.mutex:
            if STATE.project is not p or p.data['revision'] != revision or STATE.processor.active():
                raise UserError('提取期间项目发生变化，结果未写入，请重试')
            by_line = {x['line']: x['text'] for x in source}
            lines = [{'episode': ep, 'language': lang, 'speaker': x['speaker'], 'text': text,
                      'source': {'path': str(reference['text_file']).replace('\\', '/'), 'line': x['line'], 'end_line': x['end_line'],
                                 'text': '\\n'.join(by_line[n] for n in range(x['line'], x['end_line'] + 1))}}
                     for x, group in zip(result, groups) for text in group]
            if not lines or not all(line['text'].strip() for line in lines):
                raise UserError('AI 未返回有效台词，原文稿已保留。')
            previous = copy.deepcopy(p.data)
            try:
                g = p.data['generation']
                g['lines'] = [x for x in g['lines'] if not (x['episode'] == ep and x['language'] == lang)] + lines
                g['edited_lines'] = [key for key in g.get('edited_lines', []) if key != ep + ':' + lang]
                g.get('line_confirmations', {}).pop(ep + ':' + lang, None)
                p.commit('AI 提取并断句，等待确认台词')
            except Exception:
                p.data = previous
                raise
            return {'lines': len(lines), 'fallback': fallback}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=0)
    parser.add_argument('--no-browser', action='store_true')
    args = parser.parse_args()
    # One app instance per installation, plus independent project OS locks.
    runtime = APP_ROOT / '.runtime'
    runtime.mkdir(exist_ok=True)
    app_lock = Project.acquire(runtime)
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    server.daemon_threads = True
    STATE.port = server.server_address[1]
    url = f'http://127.0.0.1:{STATE.port}/'
    atomic_json(runtime / 'server.json', {'url': url, 'pid': os.getpid(),'app_root':str(APP_ROOT),'version':__version__})
    print('字幕审查已启动：' + url, flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever(poll_interval=.3)
    except KeyboardInterrupt:
        pass
    finally:
        STATE.processor.pause()
        if STATE.project:
            STATE.project.close()
        server.server_close()
        app_lock.close()


if __name__ == '__main__':
    main()
