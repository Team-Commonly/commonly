# plants one fault at a time in a COPY of the core and runs the checker
B=$PWD/backend; S=scripts/rule23
m(){ python3 - "$1" "$2" <<'PY'
import sys
B='backend'
s=open(B+'/services/agentRunBackoff.ts').read(); assert sys.argv[1] in s,sys.argv[1]
open(B+'/services/zzFault.ts','w').write(s.replace(sys.argv[1],sys.argv[2],1))
PY
echo "-- $1 => $2"; FAULT=1 SEEDS=${N:-60} node $S/sim.js 2>&1 | grep -oE "bad: [0-9]+|\"text\":\"[^\"]*"  | sed 's/a[0-9]/aN/g;s/[0-9][0-9]* minutes/N min/g' | sort | uniq -c | sort -rn | head -3; }
m "if (now >= waitsUntil(agent, streak, outage)) continue;" "continue;"
m "return outage?.over ? Math.min(until, outage.over + spreadOf(agent)) : until;" "return until;"
m ">= BACKOFF.outage.agents) return at" ">= 2) return at"
m "      held.delete(agent);" ""
m "now - outage.since < BACKOFF.outageLastsMs" "false"
m "const from = await history.lastOk(service, at);" "const from = null;"
m "if (still.has(agent)) continue;" ""
m ".filter((run) => run.scheduled)" ""
rm $B/services/zzFault.ts
