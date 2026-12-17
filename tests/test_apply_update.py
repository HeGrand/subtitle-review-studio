import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

from app.apply_update import REQUIRED, install
from test_core import ROOT as TEST_ROOT


class UpdateInstallTests(unittest.TestCase):
    def setUp(self):
        TEST_ROOT.mkdir(parents=True, exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=TEST_ROOT)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve() / 'app'
        self.pending = self.root / '.runtime/desktop-user-data/updates/pending-test'
        self.pending.mkdir(parents=True)
        self.local_metadata = {'version': '1.1.1', 'offline': True, 'whisperx_cuda': True}
        self.old_files = {name: 'old code' for name in REQUIRED}
        self.old_files['portable.json'] = json.dumps(self.local_metadata)
        self.old_files['.runtime/models/model.bin'] = 'model'
        self.old_files['project.json'] = 'project'
        for name, contents in self.old_files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents, encoding='utf-8')

    def package(self, extra=None):
        files = {name: 'new code' for name in REQUIRED}
        for name in ('portable.json', 'package.json', 'desktop/package.json'):
            files[name] = json.dumps({'offline': True, 'version': '1.1.2'})
        path = self.pending / 'update.zip'
        with ZipFile(path, 'w') as archive:
            for name, text in {**files, **(extra or {})}.items():
                archive.writestr(name, text)
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def assert_original(self):
        for name, contents in self.old_files.items():
            self.assertEqual((self.root / name).read_text(encoding='utf-8'), contents)

    def test_updates_code_and_preserves_project_and_existing_runtime_flags(self):
        resource = 'app/resources/ai_return_contract.md'
        install(self.root, self.pending, '1.1.1', '1.1.2', self.package({resource:'new resource'}))
        actual = json.loads((self.root / 'portable.json').read_text(encoding='utf-8'))
        self.assertEqual(actual, {**self.local_metadata, 'version': '1.1.2'})
        self.assertEqual((self.root / 'desktop/main.cjs').read_text(encoding='utf-8'), 'new code')
        self.assertEqual((self.root / resource).read_text(encoding='utf-8'), 'new resource')
        for name in ('project.json', '.runtime/models/model.bin'):
            self.assertEqual((self.root / name).read_text(encoding='utf-8'), self.old_files[name])

    def test_invalid_path_or_hash_never_touches_installation(self):
        digest = self.package({'../project.json': 'invalid'})
        for wrong in ('0' * 64, digest):
            with self.assertRaises(ValueError):
                install(self.root, self.pending, '1.1.1', '1.1.2', wrong)
            self.assert_original()

    def test_failed_replacement_rolls_back_replaced_files(self):
        def replace(source, dest):
            if dest.name == 'main.cjs':
                raise PermissionError('busy')
            source.replace(dest)

        with self.assertRaises(PermissionError):
            install(self.root, self.pending, '1.1.1', '1.1.2', self.package(), replace)
        self.assert_original()

