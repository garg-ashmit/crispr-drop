#!/usr/bin/env bash
# The server's processor (Ivy Bridge) has no AVX2. Runs our programs on an emulated one: code built for newer processors dies with "illegal instruction".
#   ivybridge.sh <app image> <pairdrop image>      needs a static qemu-x86_64 (package qemu-user-static, or qemu-user in newer systems) and gcc
set -euo pipefail
Q="$(command -v qemu-x86_64-static || command -v qemu-x86_64)"; T="$(mktemp -d)"
run() { local img=$1; shift; docker run --rm -i --network none --user 0 --tmpfs /tmp -v "$Q:/qemu:ro" --entrypoint /qemu "$img" -cpu IvyBridge,-x2apic,-tsc-deadline "$@"; }
# the control: this program needs AVX2 and must die, otherwise the whole test proves nothing
echo 'void _start(void){__asm__("vpmulld %ymm0,%ymm1,%ymm2\n mov $60,%eax\n xor %edi,%edi\n syscall");}' > "$T/a.c"; gcc -nostdlib -static -o "$T/a" "$T/a.c"
grep -q avx2 /proc/cpuinfo && "$T/a" >/dev/null
if "$Q" -cpu IvyBridge "$T/a" >/dev/null 2>&1; then echo "the emulator lets AVX2 through: this test proves nothing" >&2; exit 1; fi; echo "ok   control: a program with AVX2 dies here"
run "$1" /usr/local/bin/node -e "Promise.all(['app.js','events/consumer.js'].map((f)=>import('/app/dist/'+f))).then(()=>{const c=require('crypto');c.createHash('sha256').update('x').digest();c.generateKeyPairSync('ec',{namedCurve:'P-256'});console.log('ok   app: all code loads, hashes and keys work')},(e)=>{console.error(e);process.exit(1)})"
run "$2" /usr/local/bin/node -e "process.chdir('/app');import('/app/server/index.js').then(()=>setTimeout(()=>fetch('http://127.0.0.1:3000/config').then((r)=>{console.log('ok   pairdrop: starts and answers',r.status);process.exit(r.ok?0:1)},(e)=>{console.error(e);process.exit(1)}),2000))"
run "$(grep -oE 'docker.io/library/postgres:\S+' "$(dirname "$0")/../docker-compose.yml")" /usr/local/bin/postgres --version >/dev/null; echo "ok   postgres: starts"
