"""Restartable generation queue sharing the existing worker and pause controls."""
import copy
import sys
import time
import wave

from .core import UserError, atomic_json, discard_temp, now, read_json, replace_file, same_file
from .generation import archive_episode_version, build_cues, install_cues, matching_lines, remove_episode_version
from .processing import run_media, waveform


def detect_speech_regions(audio):
    from .onset import speech_regions
    try:
        return speech_regions(audio)
    except Exception:
        return None


def retry_windows(rows, duration_ms):
    windows = []
    for i, row in enumerate(rows):
        previous_end = rows[i - 1]['end_ms'] if i else 0
        next_start = rows[i + 1]['start_ms'] if i + 1 < len(rows) else duration_ms
        start, end = row['start_ms'], row['end_ms']
        source = row['generation_source'] or {}
        short_fragment = (end - start < 700 and 0 <= next_start - end <= 120
                          and any('未能确定对应剧本' in reason for reason in row['reasons']))
        if source.get('script_status') != 'context_candidate' and not short_fragment:
            continue
        lo, hi = max(previous_end, start - 450), min(next_start, end + 200)
        if hi - lo >= 300:
            windows.append({'index': i, 'start_ms': lo, 'end_ms': hi})
    return windows


def discard_staged(paths):
    for path in paths:
        discard_temp(path)


def publish_generation(processor, project, key, audio, transcript, transcript_path, rows, regions, finish,
                       *, rematch=False, original_job=None, write_transcript=False, **options):
    def check_running():
        if processor.stop.is_set():
            raise InterruptedError('已暂停')
    with processor.mutex:
        check_running()
        if rematch and not rows:
            raise UserError('重新匹配未生成可用字幕。')
        before = copy.deepcopy(project.data)
        staged = []
        archive = None
        try:
            episode = project.data['episodes'][key]
            if rematch:
                old_jobs = {ep: job for ep, job in before['jobs'].items() if ep != key}
                if original_job is not None:
                    old_jobs[key] = original_job
                generation_id, archive = archive_episode_version(project, key, snapshot={**before, 'jobs': old_jobs})
                staged.extend([project.root / archive, project.root / 'originals' / f'{key}-{generation_id}.srt'])
                remove_episode_version(project.data, key)
                episode['generation_id'] = generation_id
                if write_transcript:
                    transcript_path = transcript_path.with_name(f'transcript-{generation_id}.json')
                    staged.append(transcript_path)
            if write_transcript:
                atomic_json(transcript_path, transcript)
            episode['transcript'] = str(transcript_path.relative_to(project.root))
            if audio.is_relative_to(project.root):
                episode['audio'] = str(audio.relative_to(project.root))
            return install_cues(project, key, transcript, regions or (), prepared_rows=rows, onset_audio=audio,
                                archive=archive, finish=finish, before_replace=check_running, **options)
        except Exception:
            project.data = before
            discard_staged(staged)
            raise


def run_whisperx(processor, project, key, audio, evidence, lines, settings, model_path, download_model,
                 *, rematch=False, original_job=None, began=None, duration=None, session=None):
    from .whisperx_match import CUDA_DEPS, model_loading_message

    execute = session.execute if session else processor.execute_child
    backend_start = time.monotonic()
    began = backend_start if began is None else began
    backend = processor.automatic_backend(project, key, model_path, download_model, audio)
    backend_seconds = round(time.monotonic() - backend_start, 2)
    plan = project.root / 'cache/tmp' / (key + '-whisperx-plan.json')
    result = project.root / 'cache/tmp' / (key + '-whisperx-result.json')
    status = result.with_name(key + '-whisperx-status.json')
    recognition = result.with_name(key + '-whisperx-recognition.json')
    status.unlink(missing_ok=True)
    recognition.unlink(missing_ok=True)
    transcript_path = evidence / 'transcript-whisperx.json'
    atomic_json(plan, {'lines': lines, 'settings': settings})
    try:
        # The optional system-Python stack has its own dependencies.
        command = [sys.executable, '-E', '-X', 'utf8', '-m', 'app.whisperx_match', '--audio', str(audio), '--model', model_path,
                   '--download-model', download_model, '--cache', str(project.root / 'cache/models'),
                   '--plan', str(plan), '--output', str(result), '--status', str(status), '--device', backend['device']]
        use_gpu_alignment = backend['device'] == 'cuda' and (CUDA_DEPS / 'torch/lib/torch_cuda.dll').is_file()
        gpu_command = command + ['--cuda-alignment', '--recognition-output', str(recognition)]
        processor.update(project, key, status='running', progress=20, device=backend['device'],
                         message='准备本集音频与识别设备' if session else model_loading_message(backend['device']))
        recognition_start = time.monotonic()
        alignment_fallback = False
        needs_recognition = True
        if use_gpu_alignment:
            try:
                execute(gpu_command, project, key, status_path=status)
                needs_recognition = False
            except UserError:
                alignment_fallback = True
                status.unlink(missing_ok=True)
                if recognition.is_file():
                    processor.update(project, key, progress=69, message='GPU 对齐未完成，复用识别结果在 CPU 上对齐')
                    execute(command + ['--recognition-input', str(recognition)], project, key, status_path=status)
                    needs_recognition = False
                else:
                    processor.update(project, key, progress=20, message='CUDA 对齐环境未能启动，改用 CPU 对齐')
        try:
            if needs_recognition:
                execute(command, project, key, status_path=status)
        except UserError as exc:
            from .acceleration import record_fallback
            if backend['device'] != 'cuda' or not any(x in str(exc).lower() for x in ('cuda', 'cublas', 'cudnn', 'out of memory')):
                raise
            record_fallback(backend, exc)
            command[-1] = 'cpu'
            status.unlink(missing_ok=True)
            processor.update(project, key, device='cpu', message='已切换到 CPU。' + model_loading_message('cpu'))
            execute(command, project, key, status_path=status)
        data = read_json(result)
        whisperx_seconds = round(time.monotonic() - recognition_start, 2)
        processor.update(project, key, progress=94, message='检测字幕起音与连续人声短空档')
        regions = detect_speech_regions(audio)
        alignment_device = data['transcript']['execution']['alignment_device']
        def finish(result):
            return dict(status='done', progress=100, seconds=round(time.monotonic() - began, 2),
                        audio_seconds=round(data['transcript']['duration'] if duration is None else duration, 3),
                        backend_seconds=backend_seconds, whisperx_seconds=whisperx_seconds,
                        message=f"WhisperX 已生成 {result['count']} 条，{result['unmatched_count']} 段待试听"
                        + (' · GPU 对齐' if alignment_device == 'cuda' else ' · CPU 对齐')
                        + ('（GPU 回退）' if alignment_fallback else '')
                        + ('' if regions is not None else ' · 短空档未检测'))
        installed = publish_generation(processor, project, key, audio, data['transcript'], transcript_path, data['rows'],
                                       regions, finish, rematch=rematch, original_job=original_job, write_transcript=True,
                                       unmatched=data['unmatched'], unmatched_script=data['issues'], local_alignment=True)
        return dict(installed, gap_detection_complete=regions is not None, backend_seconds=backend_seconds,
                    whisperx_seconds=whisperx_seconds, alignment_device=alignment_device, alignment_fallback=alignment_fallback)
    finally:
        discard_staged((plan, result, status, recognition))


def run_generation(processor, project, episodes, model_path, download_model, *, rematch=False):
    from .whisperx_session import Session
    session = Session(processor) if len(episodes) > 1 else None
    try:
        _generate(processor, project, episodes, model_path, download_model, rematch, session)
    finally:
        if session:
            session.close()


def _generate(processor, project, episodes, model_path, download_model, rematch, session):
    for key in episodes:
        if processor.stop.is_set():
            break
        began = time.monotonic()
        ep = project.data['episodes'][key]
        original_job = copy.deepcopy(project.data['jobs'].get(key)) if rematch else None
        try:
            processor.update(project, key, status='running', progress=0, error=None,
                             message='提取音轨，准备生成字幕', started_at=now())
            evidence = project.root / 'evidence' / key
            evidence.mkdir(parents=True, exist_ok=True)
            if not same_file(ep['media'], ep['media_fingerprint']):
                raise UserError('视频指纹已变化，请新建项目处理新版本。')
            audio = evidence / 'audio.wav'
            if not audio.exists():
                temp = project.root / 'cache/tmp' / (key + '.wav')
                run_media(['-y', '-i', ep['media'], '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', temp], processor.stop)
                replace_file(temp, audio)
            with wave.open(str(audio)) as handle:
                duration = handle.getnframes() / handle.getframerate()
            if not rematch:
                with processor.mutex:
                    ep.update(audio=str(audio.relative_to(project.root)), duration_ms=round(duration * 1000))
                    project.save()
            wavefile = project.root / 'cache/waveforms' / (key + '.json')
            if not wavefile.exists():
                waveform(audio, wavefile)
            generation = project.data.get('generation', {})
            lines = matching_lines([line for line in generation.get('lines', [])
                                    if line['episode'] == key and line['language'] == ep['generation_language']])
            enhanced = ep['generation_language'] == 'en' and bool(lines)
            if enhanced:
                from .whisperx_match import available
                if available(model_path):
                    run_whisperx(processor, project, key, audio, evidence, lines, generation.get('settings', {}),
                                 model_path, download_model, rematch=rematch, original_job=original_job,
                                 began=began, duration=duration, session=session)
                    continue
            if session:
                session.close()
            transcript_path = evidence / 'transcript.json'
            if not transcript_path.exists():
                backend = processor.automatic_backend(project, key, model_path, download_model, audio)
                from .whisperx_match import model_loading_message
                processor.update(project, key, device=backend['device'], status='running',
                                 message=model_loading_message(backend['device']))
                command = [sys.executable, '-m', 'app.worker', '--audio', str(audio), '--output', str(transcript_path),
                           '--model', model_path, '--download-model', download_model, '--cache', str(project.root / 'cache/models'),
                           '--language', ep['generation_language'], '--device', backend['device']]
                try:
                    processor.execute_child(command, project, key, status_path=evidence / 'worker-status.json')
                except UserError as exc:
                    if backend['device'] != 'cuda':
                        raise
                    from .acceleration import record_fallback
                    record_fallback(backend, exc)
                    command[-1] = 'cpu'
                    processor.update(project, key, device='cpu', message='GPU未完成，使用CPU继续已保存分段')
                    processor.execute_child(command, project, key, status_path=evidence / 'worker-status.json')
            if processor.stop.is_set():
                raise InterruptedError('已暂停，识别分段保留')
            transcript = read_json(transcript_path)
            unmatched = []
            rows = build_cues(transcript, lines, ep['generation_language'],
                              {**generation.get('settings', {}), 'script_only': True}, unmatched)
            windows = retry_windows(rows, round(duration * 1000))
            retry_failed = False
            if windows:
                processor.update(project, key, progress=88, message='本地二次识别疑点片段')
                plan = evidence / 'retry-windows.json'
                output = evidence / 'retry-result.json'
                atomic_json(plan, windows)
                device = transcript.get('execution', {}).get('device', 'cpu')
                command = [sys.executable, '-m', 'app.worker', '--audio', str(audio), '--output', str(output),
                           '--model', model_path, '--download-model', download_model, '--cache', str(project.root / 'cache/models'),
                           '--language', ep['generation_language'], '--device', device, '--review-windows', str(plan)]
                try:
                    processor.execute_child(command, project, key, timeout=180)
                    for index, result in read_json(output).items():
                        rows[int(index)]['local_retry'] = result
                except (UserError, OSError, ValueError):
                    retry_failed = True
            processor.update(project, key, progress=92, message='匹配剧本、断句并校准入点')
            regions = detect_speech_regions(audio)
            def finish(result):
                return dict(status='done', progress=100, seconds=round(time.monotonic() - began, 2),
                            audio_seconds=round(duration, 3),
                            message=f"已生成 {result['count']} 条，{result['flagged']} 条建议优先听改"
                            + (' · WhisperX 环境不可用，使用原匹配' if enhanced else '')
                            + (' · 人声检测未完成，请试听入点' if regions is None else '')
                            + (' · 二次识别未完成，请听改' if retry_failed else ''))
            publish_generation(processor, project, key, audio, transcript, transcript_path, rows, regions, finish,
                               rematch=rematch, original_job=original_job, unmatched=unmatched)
        except InterruptedError as exc:
            processor.update(project, key, status='paused',
                             message=str(exc) + ('，原字幕已完整保留。' if rematch else ''), report_only_on_io_error=True)
            break
        except Exception as exc:
            from .job_errors import explain_error
            error = explain_error(exc)
            if rematch:
                error['action'] = '原字幕已完整保留。' + error['action']
            processor.update(project, key, status='failed', message=error['title'], error=error, report_only_on_io_error=True)
        finally:
            processor.child = None
