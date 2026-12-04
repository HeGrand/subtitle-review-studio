import copy
import tempfile
import threading
import unittest
from pathlib import Path

from app.core import Project, UserError, digest
from app.processing import Processor


class ReviewTimelineTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.project = Project.create(Path(self.folder.name), 'Timeline')
        self.addCleanup(self.project.close)
        self.project.data['episodes']['01'] = {'duration_ms': 12000}
        for number, (start, end) in enumerate([(1000, 2000), (2250, 3100), (3351, 5000), (6000, 7000)], 1):
            row = {'start_ms': start, 'end_ms': end, 'text': f'Subtitle {number}', 'deleted': False}
            self.project.data['cues'].append({
                'id': str(number), 'episode': '01', 'source_number': number,
                'original': copy.deepcopy(row), 'accepted': row, 'draft': None,
                'status': 'approved', 'note': '', 'opinions': [], 'confirmed_at': None,
            })
        self.project.save()

    def test_export_snap_uses_exact_threshold_without_writing_project(self):
        original = self.project.srt_text('01')[0]
        snapped = self.project.srt_text('01', join_short_gaps=True)[0]
        self.assertEqual(snapped, original.replace('00:00:02,000', '00:00:02,250'))
        self.assertEqual(self.project.srt_text('01')[0], original)

    def test_one_click_joins_and_undoes_only_eligible_gaps(self):
        self.assertEqual(self.project.join_short_gaps('01'), 1)
        self.assertEqual(self.project.by_id()['1']['accepted']['end_ms'], 2250)
        self.assertEqual(self.project.by_id()['2']['accepted']['end_ms'], 3100)
        self.assertEqual(self.project.join_short_gaps('01'), 0)
        self.project.undo()
        self.assertEqual(self.project.by_id()['1']['accepted']['end_ms'], 2000)

    def test_delivery_snapshot_matches_export_and_explains_the_actual_reason(self):
        cue = self.project.by_id()['1']
        cue['status'] = 'pending'
        for reason, review in [
            ('尚未完成文字审查', None),
            ('有未确认的 AI 修正', {'snapshot_hash': digest(cue['accepted']), 'result': 'correction'}),
        ]:
            if review:
                cue['text_review'] = review
            expected = [{'code': 'review', 'message': '01 / 1 ' + reason, 'episode': '01', 'cue_id': '1'}]
            self.assertEqual(self.project.snapshot()['delivery_checks'], expected)
            self.assertEqual(self.project.export_checks(['01'], delivery=True), expected)
            self.assertFalse(self.project.export_checks(['01'], delivery=False))
        self.project.edit(['1'], 'approve')
        self.assertFalse(self.project.snapshot()['delivery_checks'])

    def test_blank_gap_draft_is_not_exported_and_is_undoable(self):
        with self.assertRaises(UserError):
            self.project.add_gap_draft('01', 4999, 6000)
        cue_id = self.project.add_gap_draft('01', 5000, 6000)
        cue = self.project.by_id()[cue_id]
        self.assertEqual(cue['draft']['text'], '')
        self.assertTrue(cue['accepted']['deleted'])
        with self.assertRaises(UserError):
            self.project.edit([cue_id], 'approve')
        self.project.undo()
        self.assertNotIn(cue_id, self.project.by_id())

    def test_batch_filters_missing_paths_before_start_and_pauses(self):
        from unittest.mock import patch
        from app.generation import add_video

        self.project.data['mode'] = 'generation'
        for episode in ('02', '03'):
            path = Path(self.folder.name) / f'{episode}.mp4'
            path.write_bytes(b'test fixture')
            add_video(self.project, episode, path, 'en')
        Path(self.project.data['episodes']['03']['media']).unlink()
        processor = Processor(threading.RLock())
        worker_started = threading.Event()
        visited = []

        def worker(active, project, episodes, model_path, download_model):
            visited.extend(episodes)
            worker_started.set()
            active.stop.wait(3)

        with patch('app.generation_jobs.run_generation', worker):
            result = processor.start(self.project, ['02', '03'], 'fixture-model', skip_missing=True)
            try:
                self.assertTrue(worker_started.wait(3))
                self.assertEqual(result, {'episodes': ['02'], 'missing': ['03']})
                self.assertEqual(visited, ['02'])
                self.assertEqual(self.project.data['jobs']['02']['status'], 'queued')
            finally:
                processor.pause()
        self.assertFalse(processor.active())
