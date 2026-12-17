import sys,time
from pathlib import Path
from app import acceleration as a
from app.core import Project,atomic_json
from app.generation import add_video,confirm_lines,import_script
assert Path.cwd().name == 'studio-flow-dev'
root=Path(sys.argv[1]);root.mkdir()
p=Project.create(root,root.name);p.data['mode']='generation'
script=root.parent/'sample.txt'
script.write_text('EPISODE 3\n\nANNA\nThe station lights went out again.\n\nBEN\nDid anyone check the service door?\n\nEPISODE 4\n\nBEN\nWe are waiting for the morning train.\n\nANNA\nPlease open the door.\n\nEPISODE 7\n\nANNA\nThis sample should fail.\n\nEPISODE 8\n\nBEN\nHello there.\n',encoding='utf8')
import_script(p,script)
for ep in ('03','04','07','08'):
    add_video(p,ep,Path(ep+'.wav') if ep in ('03','04') else Path('04.wav'),'en')
confirm_lines(p,'04','en',['We are waiting for the morning train.','Please open the door.'])
p.data['episodes']['08']['original_srt']='originals/08.srt'
p.save();p.close()
model=next(Path('.runtime/models').glob('*/model.bin')).parent.resolve()
key=a.fingerprint(str(model),'small',a.hardware())
atomic_json(a.profile_path(),dict(profiles={key:dict(key=key,device='cuda',compute_type='float16',message='synthetic CUDA test',expires=time.time()+3600)},last_key=key))

