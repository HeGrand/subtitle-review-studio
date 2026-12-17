"""One isolated, killable model worker for one generation queue."""
import json
import subprocess
import sys
import tempfile

from .core import APP_ROOT, UserError, read_json


class Session:
    def __init__(self, processor):
        self.processor = processor
        self.child = self.key = self.log = None

    def close(self):
        if self.child:
            child = self.child
            self.child = None
            try:
                child.stdin.close()
            except OSError:
                pass
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if self.log:
            self.log.close()
            self.log = None
        self.key = None

    def execute(self, command, project, episode, status_path):
        p = self.processor
        args = command[command.index('app.whisperx_match')+1:]
        key = tuple(args[args.index(flag)+1] for flag in ('--model','--download-model','--device','--cache')) + (
            '--cuda-alignment' in args, '--recognition-input' in args)
        if p.stop.is_set():
            raise InterruptedError('已暂停')
        if self.key != key or self.child.poll() is not None:
            self.close()
            from .whisperx_match import model_loading_message
            if '--recognition-input' not in args:
                p.update(project,episode,progress=20,message=model_loading_message(key[2]))
            self.log = tempfile.TemporaryFile()
            self.child = subprocess.Popen([sys.executable,'-E','-X','utf8','-m','app.whisperx_match','--worker'],
                cwd=APP_ROOT, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=self.log,
                creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
            self.key = key
        else:
            p.update(project,episode,progress=20,message='复用本批识别和对齐模型，正在读取本集音频')
        p.child = self.child
        try:
            status_path.unlink(missing_ok=True)
            self.child.stdin.write((json.dumps(args)+'\n').encode('ascii'))
            self.child.stdin.flush()
            while not p.stop.wait(.15):
                if self.child.poll() is not None:
                    self.log.seek(max(0,self.log.tell()-1800))
                    raise UserError('识别进程未完成：'+self.log.read().decode('utf8','replace'))
                if status_path.exists():
                    state = read_json(status_path)
                    if state.get('complete'):
                        return
                    p.update(project,episode,**state)
            raise InterruptedError('已暂停')
        except Exception as exc:
            self.close()
            if p.stop.is_set():
                raise InterruptedError('已暂停') from exc
            raise
        finally:
            p.child = None

