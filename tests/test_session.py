from unittest import TestCase, mock
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from app import screening, selfcheck
from app.core import Project
from app.generation import cue_layout

class SessionTest(TestCase):
    def test_generated_break(self):
        raw, lines, _ = cue_layout('You are in no position to comment on my wife.', False, 42, 'en')
        self.assertEqual(lines[-1], 'wife.')
        original = '\n'.join(lines)
        cue = dict(layout_source=raw, original=dict(text=original))
        self.assertEqual(Project.export_body(cue,original,'auto'),raw)
        self.assertEqual(Project.export_body(cue,original,'keep'),original)
        self.assertEqual(Project.export_body({},original,'auto'),original)
        self.assertEqual(Project.export_body({},original,'all'),raw)
        manual = 'You are in no position\nto comment on my wife.'
        self.assertEqual(Project.export_body(cue,manual,'auto'),manual)
        self.assertEqual(Project.export_body({},'明天，\n再见。','all'),'明天，再见。')
        self.assertEqual(Project.export_body({},'Here we\ngo\n!','all'),'Here we go!')
    def test_diagnostic(self):
        with TemporaryDirectory() as d, mock.patch.object(selfcheck.acceleration,'hardware',return_value={'gpus':[{'driver':'sk-private'}]}), mock.patch.object(selfcheck.acceleration,'public_status',return_value={}),mock.patch.object(selfcheck,'ffmpeg_exe',side_effect=OSError('sk-private')):
            result=selfcheck.inspect(d,Path(d))
            self.assertNotIn('sk-private',str(result))
            self.assertNotIn(d,str(result))
            self.assertEqual(sum(c['state']=='异常' for c in result),4)
    def test_history(self):
        with TemporaryDirectory() as d, mock.patch.object(screening,'APP_ROOT',Path(d)):
            media=Path(d)/'x.wav'
            media.write_bytes(b'ab')
            p=SimpleNamespace(data={'project_id':'a','episodes':{'01':dict(audio=str(media),duration_ms=1000)}},root=Path(d))
            info=screening.resume(p,'01')
            self.assertEqual(info['ms'],0)
            screening.remember(p,'01',info['media'],510)
            self.assertEqual(screening.resume(p,'01')['ms'],510)
            p.root=Path(d)/'copy'
            self.assertEqual(screening.resume(p,'01')['ms'],0)
            p.root=Path(d)
            media.write_bytes(b'changed')
            self.assertEqual(screening.resume(p,'01')['ms'],0)
            with self.assertRaises(screening.UserError):
                screening.remember(p,'01',info['media'],20)
