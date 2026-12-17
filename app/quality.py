"""Non-destructive QC annotations. Delivery checks always win."""
import re
import unicodedata
from collections import Counter


def normalized(text):
    return re.sub(r'[\W_]+', '', unicodedata.normalize('NFKC', text).casefold())


def annotate(view):
    checks = view['delivery_checks']
    blocked = {p.get('cue_id') or p.get('issue_id') for p in checks}
    linked = {i['cue_id'] for i in view['issues'] if i.get('cue_id') and not i.get('resolved') and i.get('in_scope',True)}
    totals = {ep:Counter() for ep in view['episodes']}
    for cue in view['cues']:
        row = cue['accepted']
        text = row['text'].strip()
        heard = ((cue.get('script_context') or {}).get('asr_text') or '').strip()
        if cue['id'] in blocked:
            level, reason = 'block', '交付检查未通过'
        elif row['deleted'] or cue['status'] == 'approved':
            continue
        elif cue['id'] in linked or cue.get('human_reasons'):
            level, reason = 'review', '有待核对的识别或时间建议'
        elif heard and normalized(heard) != normalized(text):
            level, reason = 'review', '识别文字与台词不同，请试听核对'
        elif len(re.sub(r'\s','',text)) > 24 * (row['end_ms']-row['start_ms']) / 1000:
            level, reason = 'review', '阅读速度超过每秒 24 字符'
        elif heard and heard != text and ''.join(heard.casefold().split()) == ''.join(text.casefold().split()):
            level, reason = 'low', '仅大小写或空白不同'
        elif heard and heard != text:
            level, reason = 'review', '标点或分词不同，请核对语义'
        else:
            continue
        cue.update(quality_level=level,quality_reason=reason)
        if level != 'block':
            totals[cue['episode']][level] += 1
    for ep, counts in totals.items():
        relevant = [p for p in checks if p.get('episode') == ep or (not p.get('episode') and
                    (not p.get('related_episodes') or ep in p['related_episodes']))]
        counts['block'] = len({p.get('cue_id') or p.get('issue_id') or p.get('task_id') or p['message']
                               for p in relevant})
        counts['manual_review'] = counts['block'] + counts['review']
    view['quality'] = totals
