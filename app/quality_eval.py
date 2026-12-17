"""Offline reference evaluation. No media/network access or project writes."""
import argparse
import hashlib
import json
import re
import statistics
import unicodedata
from collections import Counter
from pathlib import Path

from .core import parse_srt, UserError


def tokens(rows):
    result = []
    for i, row in enumerate(rows):
        text = unicodedata.normalize('NFKC', row['text']).casefold().replace('’', "'")
        words = re.findall(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]+(?:'[^\W_\u3400-\u9fff]+)*", text)
        result.extend((word, i, n) for n, word in enumerate(words))
    return result


def align(a, b, generated, reference):
    # Longest common subsequence, then minimum aggregate onset distance for repeated words.
    if len(a)*len(b) > 25_000_000:
        raise UserError('样本过长，请按集评测。')
    stride = (min(len(a), len(b))+1)*10001
    path = [bytearray(len(b)+1)]
    prev = [0]*(len(b)+1)
    for word, i, _ in a:
        curr = [0]
        directions = bytearray(len(b)+1)
        for j, (other, k, _) in enumerate(b, 1):
            best = prev[j]
            if curr[-1] > best:
                best = curr[-1]
                directions[j] = 1
            if word == other:
                score = prev[j-1]+stride-min(10000, abs(generated[i]['start_ms']-reference[k]['start_ms']))
                if score > best:
                    best = score
                    directions[j] = 2
            curr.append(best)
        path.append(directions)
        prev = curr
    i, j = len(a), len(b)
    while i and j:
        step = path[i][j]
        if step == 2:
            yield a[i-1], b[j-1]
        i -= step != 1
        j -= step != 0


def compare(generated, reference, review=None):
    a, b = tokens(generated), tokens(reference)
    pairs = list(align(a, b, generated, reference))
    def coverage(rows, stream, side):
        sizes = Counter(t[1] for t in stream)
        hits = Counter(pair[side][1] for pair in pairs)
        return {i for i in range(len(rows)) if hits[i] and hits[i]*2 >= sizes[i]}
    ga, rb = coverage(generated, a, 0), coverage(reference, b, 1)
    errors = [generated[i]['start_ms']-reference[j]['start_ms']
              for (_, i, x), (_, j, y) in pairs if not x and not y and i in ga and j in rb]
    end = overlaps = 0
    for row in sorted(generated, key=lambda r:r['start_ms']):
        overlaps += row['start_ms'] < end
        end = max(end, row['end_ms'])
    def ratio(n, d):
        return round(n/d, 5) if d else None
    return dict(generated=len(generated), reference=len(reference),
                missing_reference_numbers=[r['source_number'] for i,r in enumerate(reference) if i not in rb],
                extra_generated_numbers=[r['source_number'] for i,r in enumerate(generated) if i not in ga],
                reference_coverage=ratio(len(rb),len(reference)), generated_coverage=ratio(len(ga),len(generated)),
                token_f1=ratio(2*len(pairs),len(a)+len(b)), onset_samples=len(errors),
                onset_coverage=ratio(len(errors),len(reference)),
                median_abs_ms=statistics.median(map(abs,errors)) if errors else None,
                mean_signed_ms=round(statistics.mean(errors),2) if errors else None,
                over_200ms=ratio(sum(abs(e)>200 for e in errors),len(errors)),
                overlapping_rows=overlaps, manual_review=review)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('generated',type=Path)
    parser.add_argument('reference',type=Path)
    parser.add_argument('--snapshot',type=Path,help='生成时导出的质量检查 JSON')
    args = parser.parse_args()
    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()
    snapshot = json.loads(args.snapshot.read_text(encoding='utf-8-sig')) if args.snapshot else {}
    if args.snapshot and snapshot.get('sha256') != digest(args.generated):
        parser.error('质量快照与生成版 SRT 校验值不符')
    a, aw = parse_srt(args.generated)
    b, bw = parse_srt(args.reference)
    result = compare(a,b,snapshot.get('manual_review'))
    result.update(generated_sha256=digest(args.generated),reference_sha256=digest(args.reference),
                  warnings=aw+bw, sample=snapshot.get('sample','来源未核验'))
    print(json.dumps(result,ensure_ascii=False,indent=2))


if __name__ == '__main__':
    main()
