"""Optional local English script alignment using the tested WhisperX backend."""
import argparse
import importlib.metadata
import math
import os
import re
import statistics
import sys
import wave
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

from .core import APP_ROOT, UserError, atomic_json, read_json
from .generation import cue_layout, strip_opening_ellipsis

WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
CHECKPOINT = 'wav2vec2_fairseq_base_ls960_asr_ls960.pth'
PORTABLE = APP_ROOT / '.runtime' / 'whisperx'
CUDA_DEPS = PORTABLE / 'cuda-deps'


def checkpoint_dir():
    if (PORTABLE / 'checkpoints' / CHECKPOINT).is_file():
        return PORTABLE / 'checkpoints'
    torch_home = Path(os.environ.get('TORCH_HOME') or Path.home() / '.cache' / 'torch')
    return torch_home / 'hub' / 'checkpoints'


def available(model_path):
    if model_path and not (Path(model_path) / 'model.bin').is_file():
        return False
    try:
        if (PORTABLE / 'deps').is_dir():
            version = next((d.version for d in importlib.metadata.distributions(name='whisperx', path=[str(PORTABLE / 'deps')])), '')
        else:
            version = importlib.metadata.version('whisperx')
        return version == '3.2.0' and (checkpoint_dir() / CHECKPOINT).is_file()
    except importlib.metadata.PackageNotFoundError:
        return False


def lexical(text):
    return tuple(WORD.findall(text.casefold().replace('’', "'")))


def keys(text):
    return ''.join(c for c in text.casefold() if c.isalnum())


def linked_words(lines, words):
    script = [(i, c) for i, text in enumerate(lines) for c in keys(text)]
    heard = [(i, c) for i, word in enumerate(words) for c in keys(word['word'])]
    hits = defaultdict(list)
    matcher = SequenceMatcher(None, [c for _, c in heard], [c for _, c in script], autojunk=False)
    for a, b, size in matcher.get_matching_blocks():
        for offset in range(size):
            hits[script[b + offset][0]].append(heard[a + offset][0])
    return hits


def speech_chunks(regions, chunk_size, **_):
    chunks = []
    for region in regions:
        start, end = region['start'] / 16000, region['end'] / 16000
        if chunks and end - chunks[-1]['start'] <= chunk_size:
            chunks[-1]['end'] = end
        else:
            chunks.append(dict(start=start, end=end))
    return chunks


def timed_words(words):
    return [w for w in words if keys(w['word']) and 'start' in w and 'end' in w
            and math.isfinite(w['start']) and math.isfinite(w['end']) and w['end'] > w['start']]


def select_alignment(text, rough, align, duration, previous_start, primary):
    if not rough or any(w['end'] - w['start'] > 1.2 for w in rough):
        return []
    start, end = rough[0]['start'], rough[-1]['end']
    candidates = []
    for pad in (.32, .16):
        lo, hi = max(0, start - pad), min(duration, end + .42)
        if hi <= lo:
            continue
        candidate = timed_words(align(text, lo, hi))
        if not candidate or lexical(' '.join(w['word'] for w in candidate)) != lexical(text):
            continue
        if any('score' not in w or w['end'] - w['start'] > 1.2 for w in candidate):
            continue
        first, last = candidate[0], candidate[-1]
        if (first['start'] < max(lo + .025, start - .30) or round(first['start'] * 1000) <= previous_start
                or min(first['score'], last['score']) < .25 or statistics.median(w['score'] for w in candidate) < .4):
            continue
        candidates.append(candidate)
    if candidates and (len(candidates) == 1 or abs(candidates[0][0]['start'] - candidates[1][0]['start']) <= .09):
        return candidates[0]
    if (primary and lexical(' '.join(w['word'] for w in rough)) == lexical(text)
            and round(start * 1000) > previous_start
            and all(w['end'] - w['start'] >= .04 and w.get('score', 0) >= .35 for w in rough)):
        return rough
    return []


def make_rows(text, aligned, line, evidence, width, max_seconds, duration_ms):
    # Slice the original spelling and punctuation at acoustically aligned word boundaries.
    matches = list(WORD.finditer(text))
    starts = [0]
    token = 0
    for word in aligned[:-1]:
        token += len(lexical(word['word']))
        starts.append(matches[token].start())
    starts.append(len(text))
    spans = []
    first = 0
    quote_open = False
    for i, word in enumerate(aligned):
        proposed = text[starts[first]:starts[i + 1]]
        full, wrapped, _ = cue_layout(proposed, quote_open, width, 'en')
        if i > first and (round(word['start'] * 1000) - round(aligned[i - 1]['end'] * 1000) >= 500
                          or len(full) > 44 or len(wrapped) > 2
                          or word['end'] - aligned[first]['start'] > max_seconds):
            spans.append((first, i))
            _, _, quote_open = cue_layout(text[starts[first]:starts[i]], quote_open, width, 'en')
            first = i
    spans.append((first, len(aligned)))
    result = []
    quote_open = False
    source = line.get('source') or {}
    for first, stop in spans:
        excerpt, wrapped, quote_open = cue_layout(text[starts[first]:starts[stop]], quote_open, width, 'en')
        start = round(aligned[first]['start'] * 1000)
        end = min(duration_ms, round(aligned[stop - 1]['end'] * 1000) + 120)
        if end <= start or len(excerpt) > 44 or len(wrapped) > 2 or start < 0:
            return []
        provenance = {'script_status': 'matched', 'script_text': source.get('text', line['text']),
                      'script_excerpt': excerpt, 'asr_text': evidence}
        if source.get('path'):
            provenance['script_source'] = {'path': source['path'], 'line': source['line'],
                                           'end_line': source.get('end_line', source['line']),
                                           'reference_name': Path(source['path']).name, 'episode': line['episode']}
        result.append(dict(text='\n'.join(wrapped), layout_source=excerpt, start_ms=start, end_ms=end, deleted=False,
                           reasons=[], generation_source=provenance))
    return result


def match_lines(lines, primary, alternate, align, duration, settings):
    from .generation import matching_lines
    lines = matching_lines(lines)
    texts = [strip_opening_ellipsis(line['text']) for line in lines]
    width = int(settings.get('max_line_chars_en', 42))
    max_seconds = float(settings.get('max_cue_seconds', 6))
    if not 8 <= width <= 80 or not 1 <= max_seconds <= 12:
        raise UserError('字幕长度或时长设置超出范围。')
    def source(words, is_primary):
        first_words = defaultdict(list)
        for index, word in enumerate(words):
            first_words[keys(word['word'])].append(index)
        return words, linked_words(texts, words), is_primary, first_words

    sources = [source(primary, True), source(alternate, False)]
    rows, missing = [], []
    duration_ms = round(duration * 1000)
    for i, (text, line) in enumerate(zip(texts, lines)):
        best_evidence = (0, [])
        for words, links, is_primary, first_words in sources:
            ids = links[i]
            rough = words[ids[0]:ids[-1] + 1] if ids else []
            target = keys(text)
            floor = round(rows[-1]['end_ms'] - 120) if rows else 0
            if len(ids) > best_evidence[0] and rough and round(rough[0]['start'] * 1000) >= floor:
                best_evidence = (len(ids), rough)
            if len(ids) < .8 * max(1, len(target)) or (rough and round(rough[0]['start'] * 1000) < floor):
                # A skipped or reordered line may still have an exact, forward ASR window.
                # Do not jump past the next well-supported line to a later repetition.
                ceiling = duration
                for j in range(i + 1, len(texts)):
                    future = links[j]
                    if future and len(future) >= .8 * max(1, len(keys(texts[j]))) and words[future[0]]['start'] * 1000 >= floor:
                        ceiling = words[future[0]]['start']
                        break
                words_in_line = lexical(text)
                rough = []
                for start in first_words.get(keys(words_in_line[0]), ()) if words_in_line else ():
                    candidate = words[start:start + len(words_in_line)]
                    if (candidate[0]['start'] * 1000 >= floor and candidate[-1]['end'] <= ceiling
                            and lexical(' '.join(w['word'] for w in candidate)) == words_in_line):
                        rough = candidate
                        break
            if not rough:
                continue
            aligned = select_alignment(text, rough, align, duration, rows[-1]['end_ms'] - 121 if rows else -1, is_primary)
            if not aligned:
                continue
            formatted = make_rows(text, aligned, line, ' '.join(w['word'].strip() for w in rough),
                                  width, max_seconds, duration_ms)
            if formatted:
                rows.extend(formatted)
                break
        else:
            count, rough = best_evidence
            if count < .8 * max(1, len(keys(text))):
                rough = []
            missing.append((text, rough, len(rows)))

    for a, b in zip(rows, rows[1:]):
        a['end_ms'] = min(a['end_ms'], b['start_ms'])
    issues = []
    for text, rough, index in missing:
        left = rows[index - 1]['end_ms'] if index else 0
        right = rows[index]['start_ms'] if index < len(rows) else duration_ms
        if rough and round(rough[0]['start'] * 1000) >= left - 120 and round(rough[-1]['end'] * 1000) <= right:
            start = max(0, round(rough[0]['start'] * 1000))
            end = min(duration_ms, round(rough[-1]['end'] * 1000))
            estimated = False
        else:
            start, end = min(left, right), max(left, right)
            estimated = True
            rough = []
        if end <= start:
            start, end = max(0, start - 500), min(duration_ms, start + 500)
        if end > start:
            issues.append(dict(start_ms=start, end_ms=end, script_text=text,
                               evidence_text=' '.join(w['word'].strip() for w in rough), estimated=estimated))
    return rows, issues


def model_loading_message(device):
    stage = '正在初始化显卡环境并加载识别模型' if device == 'cuda' else '正在加载 CPU 识别模型'
    return stage + '。首次可能需要 1–2 分钟，后续集数通常会更快。'


def run(args, cache=None):
    if cache is None:
        cache = {}
    cold = not cache
    def progress(percent, message):
        if args.status:
            atomic_json(Path(args.status), {'progress': percent, 'message': message})

    os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
    if cold and (PORTABLE / 'deps').is_dir():
        sys.path.insert(0, str(PORTABLE / 'deps'))
    align_device = 'cuda' if args.cuda_alignment else 'cpu'
    if cold and align_device == 'cuda' and CUDA_DEPS.is_dir():
        sys.path.insert(0, str(CUDA_DEPS))
    from .acceleration import prepare_gpu_libraries
    import numpy as np
    import torch
    if cold and not args.recognition_input and args.device == 'cuda':
        prepare_gpu_libraries()
    import whisperx

    torch.set_num_threads(4)
    with wave.open(args.audio, 'rb') as stream:
        if (stream.getframerate(), stream.getnchannels(), stream.getsampwidth()) != (16000, 1, 2):
            raise UserError('WhisperX 需要应用提取的 16 kHz 单声道音频。')
        audio = np.frombuffer(stream.readframes(stream.getnframes()), dtype='<i2').astype(np.float32) / 32768
    duration = len(audio) / 16000
    if args.recognition_input:
        recognition = read_json(args.recognition_input)
    else:
        recognition = recognize(args, audio, whisperx, progress, cache)
        if args.recognition_output:
            atomic_json(Path(args.recognition_output), recognition)

    if align_device == 'cuda':
        if not torch.cuda.is_available():
            raise UserError('CUDA 对齐设备不可用。')
        torch.backends.cuda.matmul.allow_tf32 = False
        torch.backends.cudnn.allow_tf32 = False
    device_label = 'GPU' if align_device == 'cuda' else 'CPU'
    progress(74, f'WhisperX 使用 {device_label} 校准识别词的时间')
    if 'align' not in cache:
        cache['align'] = whisperx.load_align_model('en', align_device, model_dir=str(checkpoint_dir()))
    model, metadata = cache['align']
    primary = timed_words(whisperx.align(recognition['segments'], model, metadata, audio, align_device)['word_segments'])

    def align(text, start, end):
        return whisperx.align([dict(text=text, start=start, end=end)], model, metadata, audio, align_device)['word_segments']

    progress(82, f'WhisperX 使用 {device_label} 匹配文稿并校准字幕边界')
    plan = read_json(args.plan)
    rows, issues = match_lines(plan['lines'], primary, timed_words(recognition['alternate']), align, duration, plan['settings'])
    if not rows:
        raise UserError('WhisperX 没有可靠对齐本集文稿，请检查集数、语言或素材。')
    # Retain the independent recognition for review. Raise unclaimed, confident
    # phrases outside the aligned and pending spans as separate listening items.
    transcript = {'duration': duration, 'execution': {'device': recognition['device'], 'alignment_device': align_device, 'pid': os.getpid(),
                    'asr_loaded': cold and not args.recognition_input, 'align_loaded': cold}, 'segments': [
        {'words': [dict(word=w['word'], start=w['start'], end=w['end'], probability=w.get('score', 0))
                   for w in primary]}]}
    spans = [(r['start_ms'] - 150, r['end_ms'] + 150) for r in rows + issues]
    extras, fragment = [], []
    for word in primary:
        center = (word['start'] + word['end']) * 500
        claimed = any(start <= center <= end for start, end in spans)
        if claimed or (fragment and word['start'] - fragment[-1]['end'] >= .5):
            if len(fragment) >= 2 or any(w.get('score', 0) >= .85 for w in fragment):
                extras.append(fragment)
            fragment = []
        if not claimed and word.get('score', 0) >= .65:
            fragment.append(dict(text=word['word'].strip(), start=word['start'], end=word['end'], score=word['score']))
    if len(fragment) >= 2 or any(w['score'] >= .85 for w in fragment):
        extras.append(fragment)
    atomic_json(Path(args.output), dict(rows=rows, issues=issues, transcript=transcript, unmatched=extras))


def recognize(args, audio, whisperx, progress, cache):
    from faster_whisper.utils import download_model
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    from whisperx import asr as whisperx_asr

    def vad(item):
        options = VadOptions(threshold=.25, min_speech_duration_ms=80, min_silence_duration_ms=150,
                             speech_pad_ms=180, max_speech_duration_s=28)
        return get_speech_timestamps(item['waveform'].squeeze(0).numpy(), options)

    if 'asr' not in cache:
        progress(20, model_loading_message(args.device))
        path = args.model or download_model(args.download_model, cache_dir=args.cache)
        whisperx_asr.merge_chunks = speech_chunks
        cache['asr'] = whisperx.load_model(path, args.device, compute_type='float16' if args.device == 'cuda' else 'int8',
                              language='en', vad_model=vad, asr_options={'multilingual': False, 'hotwords': None})
    asr = cache['asr']
    progress(32, 'WhisperX 首轮语音识别')
    heard = asr.transcribe(audio, batch_size=4, language='en')
    # A second decode without VAD preserves cues that the batched pass skipped.
    progress(58, 'WhisperX 第二轮识别，补查漏听片段')
    segments, _ = asr.model.transcribe(args.audio, language='en', beam_size=5, word_timestamps=True,
                                      condition_on_previous_text=False, vad_filter=False)
    alternate = [dict(word=w.word, start=w.start, end=w.end, score=w.probability)
                 for segment in segments for w in segment.words or ()]
    return {'device': args.device, 'segments': heard['segments'], 'alternate': alternate}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for name in ('audio', 'model', 'download-model', 'cache', 'device', 'plan', 'output'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--status')
    parser.add_argument('--cuda-alignment', action='store_true')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--recognition-input')
    mode.add_argument('--recognition-output')
    if sys.argv[1:] == ['--worker']:
        import gc
        import json
        cache = {}
        for request in sys.stdin.buffer:
            args = parser.parse_args(json.loads(request))
            run(args, cache)
            gc.collect()
            atomic_json(Path(args.status), {'complete': True})
    else:
        run(parser.parse_args())
