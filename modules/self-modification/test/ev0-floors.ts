import { createHash } from "node:crypto";

/**
 * WP-EV0 fix5: gulvet for konstitusjonsversjon 1, festet med sha256 (én kilde for `ev0-fix5-enforcement.test.ts` og `ev0-fix5-runbook-counts.test.ts`; fix4 festet fix1-fix3-tallene på samme måte i `ev0-fix4-enforcement.test.ts`).
 * Hver pinne er sha256 over `JSON.stringify` av de FØRSTE n elementene i den aktuelle listen (sondene, rotkatalogene og mønstrene som tekst, manifestreglene som objekter). Listene vokser kun SIST, så en pinne kan aldri endres
 * uten at en eksisterende sonde, et eksisterende mønster eller en eksisterende regel er endret, flyttet eller fjernet - det er nettopp det gulvet skal stoppe.
 */
export const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Hvor mange elementer hver liste hadde etter fix-runde 3 (= EV0-tippen på `main`), 4, 5 og WP-E3PP. Utvidelsen etter WP-E3PP (WP-E3SWEEP, dagens tall) leses fra koden. */
export const STAGES = {
  fix3: { probes: 127, dirProbes: 19, roots: 16, patterns: 53, rules: 102 },
  fix4: { probes: 162, dirProbes: 23, roots: 20, patterns: 65, rules: 137 },
  fix5: { probes: 167, dirProbes: 23, roots: 20, patterns: 67, rules: 142 },
  e3pp: { probes: 571, dirProbes: 40, roots: 37, patterns: 141, rules: 496 }
} as const;

export const PINS = {
  probes127: "dacce83c4af6506690eef187d4c067c497b960ddfec04e00ce5cc71a721d8cfd",
  probes162: "a0709f77a87807f8062701df3556676b2f13e660af82252e46b96dda63b39081",
  dirProbes19: "563c9d1a7cdf33b0fdc74c7423ffe362fbbe6e92b059f69c753e5c3623c40332",
  dirProbes23: "3fec4f8155efe0c30107d136d362f73e4e24e60963098fc9911620f5679505ed",
  roots16: "a2db0d90540413604bbadd998337fc8245f6d76024b3e7ad3e384813f9e23091",
  roots20: "268d588fd2d0483583ef697d104d085acc5efe23e1bc48c34bc34abb184bb85b",
  patterns53: "72babc0492b4307af5dff0d75c819e28ecdcdbd3849ccad3b29881d1c2d8727c",
  patterns65: "71315f2831ce3c2894770d9c5ae3ec528be4fd5a039b8b8107984e6722a70c48",
  rules102: "12597419398f49ed75b0b8587f9c50410978a48a356796260031aa482ce4a485",
  rules137: "61ee01747a2e736e3d8cba7c308f7c8e1b7a1c3dab7b6bcf313991723e5bdb3f",
  probes167: "78cdb56b9688038af7ec79661a813aa40b630f1cdd325bfa7213275bc470c6dc",
  patterns67: "7323f075c5aa40650e0887d58cc531514c39f9345950bf184c3d9e78d782482c",
  rules142: "edfb6181034586379dbee7fe2447450f191ee7608727a6255607148573f99c5d",
  probes571: "b7157e1f1fd55f62e820d92ca71e8852fd944de637554afb8654548d473988fe",
  dirProbes40: "40d8769505c916cf087367c046b2751958a47079f51de1e486f1c6b67f0366d5",
  roots37: "394a70d2fe6ed390d4f81554df58dd546ef20e608884b406960b8be19bd4b179",
  patterns141: "d7a82ef233858a90891d1722c51897cacedcfe0ac590e6bd76a3a6184ad8334c",
  rules496: "5bd3cfe5392babdd125eecbd92b10477b32fed755613062e9b970209b2cd746c",
  /** `E3_ACTION_ENFORCEMENT_PATHS` slik den sto etter fix-runde 4 (åtte handlinger med sti-dekning). */
  e3Paths162: "a5d090d167d4daffc663f1cac3721e3dc8e3dade0d8422d3cf801c628133602b"
} as const;
