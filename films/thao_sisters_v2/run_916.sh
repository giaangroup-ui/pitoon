#!/bin/bash
# 9:16 rebuild + QC (never touches the 16:9 master)
cd /workspace/pitoon/films/thao_sisters_v2
exec 9>/tmp/build916.lock; flock 9
echo "build start $(date +%T)"
python3 build_9x16.py --reuse-track 2>&1 | grep -v "INFO\|W0000\|WARN\|Broken pipe\|Last message\|muxing\|Error writing\|Error closing" 
(cd /workspace/ref/pitoon_free && md5sum -c /workspace/pitoon/films/thao_sisters_v2/export/16x9.md5)
echo "qc start $(date +%T)"
./qc_916.sh
grep "KẾT QUẢ\|❌" export/qc916/qc_full.md | cut -c1-400
grep "KẾT QUẢ\|❌" export/qc916/qc_916.md | cut -c1-400
echo "ALLDONE $(date +%T)"
