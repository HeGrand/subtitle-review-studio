import math
import os
import random
import struct
import tempfile
import unittest
import wave
from pathlib import Path

from app.core import Project
from app.generation import add_video, install_cues
from app.onset import quiet_onsets


class QuietOnsetTests(unittest.TestCase):
    def audio(self, *, quiet_voice, transient=False):
        scratch = tempfile.TemporaryDirectory(dir=os.environ.get('REVIEW_TEST_ROOT'))
        self.addCleanup(scratch.cleanup)
        path = Path(scratch.name) / 'onset.wav'
        noise = random.Random(37)
        samples = bytearray()
        for i in range(16000 * 2):
            time = i / 16000
            signal = .02 * math.sin(2 * math.pi * 80 * time) + .006 * noise.uniform(-1, 1)
            if 1 <= time < 1.5:
                signal += .22 * math.sin(2 * math.pi * 790 * time)
            elif (quiet_voice and .81 <= time < 1) or (transient and .91 <= time < .926):
                signal += .028 * math.sin(2 * math.pi * 1500 * time)
            samples.extend(struct.pack('<h', round(signal * 32767)))
        with wave.open(str(path), 'wb') as audio:
            audio.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            audio.writeframes(samples)
        return path

    def test_finds_quiet_onset_then_adds_buffer(self):
        row = {'start_ms': 1000, 'end_ms': 1500}
        [(matched, start)] = list(quiet_onsets(self.audio(quiet_voice=True), [row]))
        self.assertIs(matched, row)
        self.assertLessEqual(abs(start - (810 - 70)), 10)

    def test_buffer_stops_at_previous_out_point(self):
        previous = {'start_ms': 520, 'end_ms': 875}
        row = {'start_ms': 1000, 'end_ms': 1500}
        self.assertEqual(list(quiet_onsets(self.audio(quiet_voice=True), [previous, row])), [(row, 875)])

    def test_background_and_isolated_transient_do_not_move_in_point(self):
        row = {'start_ms': 1000, 'end_ms': 1500}
        for transient in False, True:
            with self.subTest(transient=transient):
                self.assertEqual(list(quiet_onsets(self.audio(quiet_voice=False, transient=transient), [row])), [])

    def test_setting_only_applies_during_generation_and_can_be_disabled(self):
        audio = self.audio(quiet_voice=True)
        for name, settings, expected in [('default', {}, 740), ('disabled', {'quiet_onset': False}, 1000)]:
            with self.subTest(name=name):
                root = audio.parent / name
                root.mkdir()
                project = Project.create(root, name)
                project.data.update(mode='generation', review_scope='generated_subtitles')
                try:
                    add_video(project, 1, audio, 'en')
                    project.data.setdefault('generation', {})['settings'] = settings
                    rows = [dict(text='Hello.', start_ms=1000, end_ms=1500, deleted=False, reasons=[],
                                 generation_source={})]
                    install_cues(project, '01', {'duration': 2, 'segments': []}, prepared_rows=rows,
                                 local_alignment=True, onset_audio=audio)
                    self.assertAlmostEqual(project.data['cues'][0]['accepted']['start_ms'], expected, delta=10)
                finally:
                    project.close()
                reopened = Project.open(root)
                try:
                    self.assertAlmostEqual(reopened.data['cues'][0]['accepted']['start_ms'], expected, delta=10)
                finally:
                    reopened.close()
