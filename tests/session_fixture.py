import sys, subprocess
from pathlib import Path
from app.core import Project
from app.processing import ffmpeg_exe
r=Path(sys.argv[1])
for ep in ('01','02','03','04'):
    video=r/(ep+'.webm')
    subprocess.run([ffmpeg_exe(),'-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30:duration=7','-f','lavfi','-i','sine=frequency=420:duration=7','-c:v','libvpx','-threads','2','-c:a','libopus',str(video)],check=True)
    audio=r/(ep+'.wav')
    subprocess.run([ffmpeg_exe(),'-loglevel','error','-i',str(video),'-vn','-ac','1','-ar','16000',str(audio)],check=True)
srt=r/'source.srt'
srt.write_text('1\n00:00:00,200 --> 00:00:01,600\nFirst test.\n\n2\n00:00:02,000 --> 00:00:03,600\nSecond test.\n\n3\n00:00:04,000 --> 00:00:05,500\nThird test.\n',encoding='utf8')
for name in ('Alpha','Beta'):
    root=r/name;root.mkdir()
    p=Project.create(root,name)
    p.data['mode']='review'
    p.import_pairs([dict(episode=k,srt=str(srt),media=str(r/(k+'.webm'))) for k in (['01','02'] if name=='Alpha' else ['01','02','03','04'])])
    for k,item in p.data['episodes'].items():
        item.update(audio=str(r/(k+'.wav')),duration_ms=7000)
    if name=='Alpha': p.data['issues'].append(dict(id='unplaced',episode='02',start_ms=5700,end_ms=6500,kind='文稿待定位',script_text='Unplaced',script_only_extra=True,timing_estimated=True,resolved=False))
    for cue in p.data['cues']:
        n=cue['source_number']
        if n==1:
            cue['layout_source']='You are in no position to comment on my wife.'
            text='You are in no position to comment on my\nwife.'
        elif n==2:
            text='Keep\nthis break.'
        else:
            cue['layout_source']='明天再见'
            text='明天\n再见'
        for key in ('original','accepted'):
            cue[key]['text']=text
    p.data['review_scope']='generated_subtitles'
    p.save();p.close()
