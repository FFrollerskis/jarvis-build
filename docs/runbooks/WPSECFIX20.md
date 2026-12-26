# WP-SECFIX20: strengere godkjenning, innrulling og taleøkt

Status: **BYGGET OG KOBLET (`WIRED`)**, ikke verifisert på NAS/host (`NOT VERIFIED`). Ingen nye flagg: alle tre innstramminger gjelder fra utrulling. Én migrasjon (316, kun additiv), ingen nye avhengigheter.

## 1. Hva er strammet inn

### Godkjenning av ventende handlinger (`POST /confirmations`)

- Å **godkjenne** (`action: decide`, `decision: approve`) krever step-up (enhetssignert økt fra web, desktop, api eller mobil) for **alle** verktøy, før bekreftelsen forbrukes. Ellers `403 step_up_required`.
- Å **avslå** og å **liste** er uendret og lov fra alle kanaler (avslag reduserer risiko).
- Kanalbindingsflagget (`JARVIS_STEPUP_CHANNEL_BINDING`) virker her som ellers: i `observe` (standard) bygger step-up på kanalen økten er utstedt for; kun `enforce` binder kanalen til enhetens type (runbook WP-S1).
- Web-flatene viser avslaget med forklaring. Godkjenn fra web, desktop eller mobil.

### Innrulling av en ny enhet med bevis fra en eksisterende (`enrollment.kind = "device_proof"`)

- En slik innrulling kan bare opprette en **ny** enhet når godkjenneren har en type med step-up-kanal og typen er verifisert (eierbillett eller betrodd provisjonering). Gjelder alle moduser. Enheter med uverifisert type må rulles inn på nytt med en eierbillett før de kan godkjenne nye enheter; en Watch kan ikke godkjenne noen.
- Telefon til klokke virker som før så lenge telefonen er innrullet med verifisert type.
- Den nye raden registrerer godkjenneren (`devices.approved_by_device_id`).
- **Tilbakekall** av en enhet (alle veier: eierens tilbakekall, «logg ut alle enheter», avslutning av familiemedlemskap) tilbakekaller også, transitivt og i samme transaksjon, enhetene den har godkjent og deres grants. Hver får revisjonsraden `device.revoked_via_approver`, og svaret lister dem i `also_revoked_device_ids`.
- Eieren ser dette **før** handlingen (bekreftelsesvinduet i dashbordet, verktøytekstene og kontrollsenterets beskrivelse) og listen **etterpå** i dashbordet. **`DEFERRED`:** vinduet lister ikke de konkrete enhetene på forhånd (dashbordet har ingen lesevei for godkjenner-lenkene), og kontrollsenteret og eierflaten viser ikke listen etterpå.
- **Ved mistanke om at en enhet eller nøkkelen er kompromittert: tilbakekall enheten.** Et nøkkelbytte med ny eierbillett er ikke nok: enhetene den har godkjent beholdes og forblir aktive. Tilbakekalling tar dem med.
- En **ny eierbillett** (eller betrodd provisjonering) på en slik enhet nullstiller lenken: eieren har godkjent den på nytt, og den følger ikke lenger den gamle godkjenneren. Alle tilbakekalte enheter må rulles inn med **ny nøkkel** og billett.
- Eldre rader (før migrasjon 316) har ingen lenke og påvirkes ikke av kaskaden. Godkjenneren står i `device.enrolled`-revisjonen (`authorizing_device_id`) hvis noe skal ryddes for hånd.

### Taleøkten

- Voice Gateway revaliderer talegrantet mot Core (`POST /voice/session/validate`) mens lyd flyter (bekreftelsen er aldri eldre enn 7 sekunder, målt med monoton klokke), **alltid før lyd sendes til STT** og før «test stemmen» sender tekst til TTS.
- VAD-en måler talepauser på når lydrammene **kom**, så en treg revalidering verken kutter eller limer sammen ytringer.
- Tilbakekalt eller utløpt grant eller enhet, fjernet medlemskap og låst sesjon gir `voice_authority_revoked`. Får gatewayen ikke et klart svar fra Core, gir det `voice_authority_unavailable`. Begge river sesjonen (fail closed), på samme måte som ved utløp.
- Ruten er en ren lesing (ingen ny sesjon, intet grant, ingen «sist brukt»-oppdatering: en stille, åpen mikrofon utsetter ikke bedriftslåsens inaktivitetsgrense) og har en egen rategrense (1200 per minutt per klient-IP, `voiceValidatePerIpPerMinute`), så den verken spiser av eller sultes av gatewayens øvrige kall.
- Kostnad: ett kall per omtrent 7 sekunder per aktiv forbindelse, pluss to per ytring. «Test stemmen» gir ett kall per opplesning: pr. forbindelse høyst én om gangen og minst 1 s mellom (ellers `voice_busy`, uten kall).
- **API og Voice Gateway rulles ut sammen.** En ny gateway mot en eldre Core får 404 og river sesjonen (`voice_authority_unavailable`).

## 2. Rollback

- Godkjenning og taleøkt: tilbakefør koden (API og Voice Gateway sammen). Ingen data å rydde.
- Innrulling: tilbakefør koden. Migrasjon 316 er additiv og eldre kode ignorerer kolonnen (den tilbakekaller da bare den navngitte enheten). Enheter som allerede er tilbakekalt forblir tilbakekalt (tilbakekall er endelig).

## 3. Trinn på NAS-en (`NOT VERIFIED`)

1. Rull ut API og Voice Gateway fra samme versjon (migrasjon 316 kjøres av migrator-tjenesten).
2. Start en taleøkt i nettleseren og snakk. Tilbakekall enheten i eierflaten fra en annen enhet: samtalen skal stoppe innen cirka 10 sekunder.
3. Godkjenn en ventende handling fra web, og prøv å godkjenne en annen fra en kanal uten step-up: den skal avvises med forklaring.
4. Finn enheter som ikke lenger kan godkjenne nye (kun lesing):
   `SELECT device_id, device_kind, device_kind_source FROM devices WHERE revoked_at IS NULL AND device_kind_source NOT IN ('enrollment_ticket', 'trusted_provisioning');`
   Rull dem eventuelt inn på nytt med en eierbillett før de brukes til å legge til enheter.
