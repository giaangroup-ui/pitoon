#!/bin/bash
cd /workspace/pitoon/films/thao_sisters_v2/export
exec 9>/tmp/build916.lock; flock 9
R=/workspace/ref/pitoon_free
python3 /workspace/pitoon/tools/studio/qc_916.py $R/thao_sisters_v2_9x16.mp4 --master $R/thao_sisters_v2_16x9.mp4 --source body_v.mp4 --source-offset 3.6 --intro 3.6 --outro 4.0 \
  --lines lines_pkg.json --ass body_subs_9x16_full.ass --plan reframe_plan.json --report qc916/qc_916.md --json qc916/qc_916.json --sheet $R/thao_sisters_v2_9x16_sheet.png > qc916/qc_916.log 2>&1
echo QC916DONE
