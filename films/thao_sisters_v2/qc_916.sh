#!/bin/bash
cd /workspace/pitoon/films/thao_sisters_v2/export
R=/workspace/ref/pitoon_free
python3 - <<'P'
import json;q=json.load(open('qc_scene.json'));q['out']='/workspace/ref/pitoon_free/thao_sisters_v2_9x16.mp4';json.dump(q,open('qc_scene_916.json','w'),ensure_ascii=False,indent=1)
P
mkdir -p qc916
python3 /workspace/pitoon/tools/studio/qc.py qc_scene_916.json $R/thao_sisters_v2_9x16.mp4 --report qc916/qc_full.md --json qc916/qc_full.json --grid-dir qc916 > qc916/qc_full.log 2>&1
python3 /workspace/pitoon/tools/studio/qc_916.py $R/thao_sisters_v2_9x16.mp4 --master $R/thao_sisters_v2_16x9.mp4 --source body_v.mp4 --source-offset 3.6 --intro 3.6 --outro 4.0 \
  --lines lines_pkg.json --ass body_subs_9x16_full.ass --plan reframe_plan.json --report qc916/qc_916.md --json qc916/qc_916.json --sheet $R/thao_sisters_v2_9x16_sheet.png > qc916/qc_916.log 2>&1
echo QCDONE
