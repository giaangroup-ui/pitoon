#!/bin/bash
set -e
cd /workspace/pitoon/films/thao_sisters_v2
python3 assemble_v2.py 2>&1 | grep -v "^A[0-9]" | tail -5
cd export && python3 /workspace/pitoon/tools/studio/qc.py qc_scene.json /workspace/ref/pitoon_free/thao_sisters_v2_16x9.mp4 --report /workspace/ref/pitoon_free/thao_sisters_v2_qc.md --json qc.json --grid-dir qc 2>&1 | grep -v Warn | grep "❌\|KẾT QUẢ" | cut -c1-300 || true
python3 -c "
import json;q=json.load(open('qc.json'));print(q['measured']['motion_film'])
for it in q['items']:
  if 'Whisper' in it['name']: print([x for x in it['detail'].split(' | ') if ' 100% ' not in x])"
