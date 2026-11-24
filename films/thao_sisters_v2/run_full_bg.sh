#!/bin/bash
cd /workspace/pitoon/films/thao_sisters_v2
exec 9>/tmp/pitoon_v2_assembly.lock; flock 9
{ date; ./run_all.sh; cd export && python3 -c "
import json;q=json.load(open('qc.json'))
for it in q['items']: print('OK ' if it['ok'] else 'FAIL', it['name'], '|', it['detail'][:160] if 'Whisper' not in it['name'] and 'Cảnh nào' not in it['name'] else '')
print(q['measured'])"; ffmpeg -i /workspace/ref/pitoon_free/thao_sisters_v2_9x16.mp4 -af ebur128=peak=true -f null - 2>&1 | grep -E "I:|Peak:" | tail -2; date; echo FULLDONE; } > export/run.log 2>&1
