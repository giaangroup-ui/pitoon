#!/bin/bash
# usage: quick_batch.sh 'ovr1' 'ovr2' ... ; appends to assembly/quick.log
cd /workspace/pitoon/films/thao_sisters_v2
exec 9>/tmp/pitoon_v2_assembly.lock; flock 9
for ov in "$@"; do OVR="$ov" QUICK=1 python3 assemble_v2.py >/dev/null 2>&1; python3 assembly/quickqc.py "$ov" 2>&1 | grep -v Warn >> assembly/quick.log; done
echo DONE >> assembly/quick.log
