# WP-SECFIX33: CRM-kjernen slettes med minneområdet og tenanten

## Hva er bygget (WIRED)

1. **Sletting av `memory_space` og `tenant`** (rom for rom) tar nå CRM-kjernen i området: selskaper, kontakter, leads, muligheter, aktiviteter, oppfølginger, lead- og mulighetsvurderinger, og de CRM-sløyfene som ikke var koblet til noe annet. Forhåndsvisning
   (`erasure_plan`) og utførelse teller likt, og kvitteringen viser tallene per tabell. `tenant` tar også rom uten `memory_spaces`-rad, og `health` slettes i egen RLS-kontekst som før.
2. **Koblinger fra andre rom** til CRM-rader i det slettede rommet fjernes først (pekere settes tomme; samtykkebeslutninger, håndhevingshendelser og churn-vurderinger slettes, siden de ikke kan stå uten målet). Antallet står i
   `cross_room_links_removed` når pekere settes tomme.
3. **Skrivestiene** avviser en kobling til et selskap, en kontakt, en lead, en mulighet eller en aktivitet i et annet rom, med samme svar som for en ukjent id: forretningstjenesten, pipelinen (`reference_not_found`), produktpunkter
   (rapportør), samtykkebeslutninger og attribusjon til en lead eller mulighet. Unntak: en tilbaketrekking eller et avslag av samtykke kan alltid registreres når rommet alt har en beslutning for kontakten. E-post- og kalendersynkroniseringen
   skriver aktiviteten uten selskapet hvis en eldre kontakt peker til et selskap i et annet rom. Bare koblinger som endres kontrolleres ved oppdatering, og en gjentakelse av samme kildehendelse eller idempotensnøkkel avvises ikke. Pekere som
   kopieres fra en eldre rad (for eksempel aktiviteten når et lead lukkes) kontrolleres ikke, og fjernes av slettingen på samme måte.
4. **Rettet underveis:** sletting av et rom kunne stoppe på et fremmednøkkelbrudd når en situasjon eller anbefaling pekte på en åpen sløyfe. Disse slettes nå før den første sløyfeslettingen.

## Flagg, tabeller, autoritet

- Ingen nye flagg. Migrasjon `306_crm_erasure_delete_grant.sql`: `jarvis_app` får `DELETE` på `business_companies`, `business_contacts`, `business_activities` og `business_followups`. Ingen skjema- eller datamigrering.
- Slettekatalogens versjon er 5: en plan bekreftet før utrullingen må hentes på nytt (`plan_changed`).
- Autoritet uendret: sletting er klasse D (`PolicyGateway`), RLS per rom.

## Endringer i oppførsel etter utrulling

- Rom- og tenant-sletting fjerner nå CRM-dataene permanent. Les tallene i planen før du bekrefter.
- En sletting som legges på nytt etter en gjenoppretting fra sikkerhetskopi kjøres med dagens sletteplan. Bare CRM-kjernen gjentas slik den var: kvitteringens liste over det beholdte (`retained`) styrer om den tas. Rom- og tenant-slettinger fra før denne endringen (`crm_core` i listen, eller ingen liste) lar CRM-dataene stå; nyere slettinger tar dem igjen. Vil du ha CRM-dataene fra et eldre slettet rom bort, må rommet slettes på nytt.
- Personsletting er uendret og rører ikke CRM.
- En skriving med en ukjent eller fremmed id gir nå en navngitt feil (`business_cross_scope_reference:<felt>:<id>`, `product_cross_scope_reference:…`, `consent_cross_scope_reference:…`, `growth_cross_scope_reference:…`); i pipelinen fortsatt `reference_not_found`.
- Attribusjon til en lead eller mulighet som ikke finnes i rommet, avvises nå også når samtykkehåndheving er av eller bare logger (før ble raden skrevet).

## Hva som ikke slettes

Regnskap og bokføringspliktige data oppbevares utenfor Jarvis og omfattes ikke. Ingenting hos banker eller betalingsleverandører endres. Jarvis' egne finansrader slettes som før; budsjettversjonene (historikk over hvilke tak som gjaldt) blir stående. Referanser lagret som ren tekst i andre rom blir stående som en id uten innhold. Se `docs/DATA_ERASURE.md` §3 og §10.

## Slik verifiserer du på NAS-en (`NOT VERIFIED`)

1. Bruk en testtenant med testdata, aldri ekte kunder. Opprett selskap, kontakt, lead, mulighet, aktivitet og oppfølging i ett rom, og en liten mengde i et annet rom.
2. Be om `erasure_plan` for `memory_space` i det første rommet. CRM-tabellene skal ha tall større enn null.
3. Utfør `erase` med planens digest. Kvitteringen skal ha de samme tallene, og det andre rommet skal stå urørt.

## Eierhandlinger

Ingen for utrullingen. Ta ut det du vil beholde av CRM-data (for eksempel eksport fra leverandøren eller en sikkerhetskopi) før du sletter et rom eller en tenant.

## Kjente grenser (`DEFERRED`)

- **Personsletting** rører ikke CRM. En egen beslutning trengs om hva som skal slettes for en person: rader de eier (`owner_person_id`), kontakten knyttet til dem (`conversation_identities.linked_person_id`) og opplysninger om dem i andres rader.
- Pekere uten fremmednøkkel (`marketing_attributions.entity_id`, `commitment_items.subject_id`, utfallslogg-emner, `comms_meeting_commitments.followup_id`, `business_scores.entity_id`) ryddes ikke på tvers av rom. De er tekstpekere og hindrer ingen sletting.
- En kobling lagt inn utenom skrivestiene mellom andre tabeller enn de CRM-en dekker kan få en sletting til å feile lukket (ingenting slettes).

## `NOT VERIFIED`

Ikke kjørt på NAS-en eller mot produksjonsdata. Bevist mot innebygd Postgres med de ekte migrasjonene og syntetiske data (`modules/erasure/test/wpsecfix33-crm-erasure-db.test.ts`).

## Rollback

Revert commitene. Migrasjon 306 gir bare en `DELETE`-rettighet og kan stå. Utførte slettinger kan ikke angres (gjenoppretting fra sikkerhetskopi er eneste vei).
