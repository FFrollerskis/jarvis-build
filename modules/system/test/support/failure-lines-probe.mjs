// Selvkontrollens prosess: skriver feil- og infolinjer på stdout og stderr slik produksjonskoden gjør (JSON-linjer, feil på stderr), og blir stående
// til harnessen stopper den. Brukes for å vise at sluttkontrollen (`startupFailures`) finner feil i en EKTE prosesslogg, uansett kanal og navn.
console.log(JSON.stringify({ msg: "zz_probe_failed", error: "synthetic" }));
console.log(JSON.stringify({ msg: "zz_info_line", detail: "ikke en feil" }));
console.error(JSON.stringify({ msg: "drain_error", error: "synthetic" }));
console.error(JSON.stringify({ msg: "zz_unlisted_message", note: "ingen feilsuffiks i navnet" }));
console.error(JSON.stringify({ msg: "ev0_constitution_boot", status: "not_verified", code: "constitution_unsigned" }));
console.error("    at fakeFrame (/synthetic/stack.ts:1:1)");
console.log("FAILURE_PROBE_READY");
setInterval(() => undefined, 1000);
