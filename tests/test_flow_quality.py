import unittest
from pathlib import Path

from app.core import parse_srt
from app.quality_eval import compare
from app.quality import annotate


class QualityTests(unittest.TestCase):
    def test_split_missing_extra(self):
        root = Path(__file__).parent/'quality_sample'
        a, b = [parse_srt(root/name)[0] for name in ('generated.srt','reference.srt')]
        r = compare(a,b)
        self.assertEqual(r['missing_reference_numbers'],[3])
        self.assertEqual(r['extra_generated_numbers'],[4])
        self.assertEqual(r['overlapping_rows'],1)
        self.assertEqual(r['onset_samples'],2)
        self.assertEqual(r['median_abs_ms'],175)
        self.assertIsNone(r['manual_review'])
        self.assertIsNone(compare([],b)['median_abs_ms'])
        self.assertEqual(compare(b,a)['onset_samples'],2)

    def test_grades(self):
        def cue(id,heard):
            return dict(id=id,episode='03',status='pending',script_context={'asr_text':heard},
                        accepted=dict(text='No time.',start_ms=0,end_ms=2000,deleted=False))
        checks=[dict(cue_id='a',episode='03',message='漏词'),dict(issue_id='b',episode='03',message='未定位'),
                dict(message='冲突')]
        data=dict(episodes={'03':{}},delivery_checks=checks,issues=[],cues=[
            cue('a','no time.'),cue('c','notime.'),cue('d','Time.')])
        annotate(data)
        self.assertEqual(data['quality']['03'],dict(block=3,review=1,low=1,manual_review=4))
        self.assertEqual([x['quality_level'] for x in data['cues']],['block','low','review'])
        self.assertEqual(len(checks),3)


class WorkerLifecycleTests(unittest.TestCase):
    def test_session_reuses_only_compatible_jobs(self):
        from unittest.mock import MagicMock,patch
        from app.whisperx_session import Session
        from tempfile import TemporaryDirectory
        processor = MagicMock()
        processor.stop.is_set.return_value = False
        processor.stop.wait.return_value = False
        def spawn(*args,**kwargs):
            child = MagicMock()
            child.poll.return_value = None
            return child
        with TemporaryDirectory() as folder, patch('app.whisperx_session.subprocess.Popen',side_effect=spawn) as factory, patch('app.whisperx_session.read_json',return_value={'complete':True}):
            worker = Session(processor)
            status = Path(folder)/'status.json'
            cmd = ['app.whisperx_match','--model','tiny','--download-model','small','--cache',folder,'--device','cpu']
            with patch.object(Path,'exists',return_value=True):
                worker.execute(cmd,None,'03',status)
                first = worker.child
                worker.execute(cmd,None,'04',status)
                self.assertIs(first,worker.child)
                worker.execute(cmd[:-1]+['cuda'],None,'05',status)
                first.wait.assert_called_once()
                self.assertEqual(factory.call_count,2)
                processor.stop.wait.return_value=True
                with self.assertRaises(InterruptedError):
                    worker.execute(cmd[:-1]+['cuda'],None,'06',status)
                self.assertIsNone(worker.child)
                self.assertIsNone(processor.child)
            worker.close()
