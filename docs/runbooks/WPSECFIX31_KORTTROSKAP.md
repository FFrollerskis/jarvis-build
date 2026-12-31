# WP-SECFIX31: skrivebekreftelser utfører nøyaktig det kortet viste

## Hva som var galt

Teksten på bekreftelseskortet ble renset for visning (mønstre maskert, linjeskift og flere mellomrom slått sammen, klammer fjernet, lange nøkler kuttet), mens godkjenning utførte de lagrede parameterne uendret.
Eieren kunne derfor godkjenne noe annet enn det som sto på kortet.

## Hva som er bygget

Status `WIRED` (koden står i alle kortveier; ikke kjørt mot ekte leverandører eller på NAS, se «Ikke verifisert»).

Alle skrivekort bygges av `describeBoundCall` (chatten, rådets forslag, lagret sammendrag/dashbordet). Den gjengir nå verdiene ordrett:

| Kortet viser | Betyr |
| --- | --- |
| `⏎` `␍` `⇥` | linjeskift, vognretur, tabulator |
| `␣` | mellomrom som ellers ville blitt borte (flere på rad, først eller sist) |
| `⍽` | hardt mellomrom |
| `⟦U+XXXX⟧` | annet usynlig tegn, eller et av kortets egne tegn skrevet inn i en verdi |
| `"…"` | teksten ville ellers blitt lest som tall, `true`/`null`, liste eller objekt |
| `⟦SKJULT: N tegn, sendes uendret⟧` | en skjult del (hemmelighetsmønster eller hemmelighetsfelt), på plassen den står |
| `⟦OBS⟧ …` / `⟦Tegn⟧ …` | hvilke felt som har skjulte deler, og tegnforklaring |

Klammer, vinkler, bakfnutter og HTML-entiteter står som de er. Alt mellom `⟦` og `⟧` kommer fra kortet, aldri fra en verdi.

Ellers:

- Nøkler over 80 tegn vises med lengde og sha256. Masseinnhold vises som før med lengde, sha256 og de første 500 tegnene, nå gjengitt ordrett.
- Grensen er 8000 tegn i verdilinjene (hevet fra 4000, så tekster som fikk plass før ikke avslås fordi tegnene nå er synlige); merknadene nederst teller ikke.
- Et kort som ikke kan vise handlingen i sin helhet (`detail: null`) kan bare avvises: `POST /confirmations` svarer 409 `card_not_shown`, ingenting utføres, og dashbordet viser bare «Avvis».
  Chatten viser heller ingen «Godkjenn»-knapp, og begge forklarer 409 på vanlig norsk.
- Må noe skjules i et mottakerfelt, lages det ikke noe kort i det hele tatt (`recipient_hidden`, i chatten `CONFIRMATION_RECIPIENT_HIDDEN`; rådets forslag avslås): to ulike mottakere kunne ellers gitt samme kort.
- AI-rådets merknad i chatten viser kortet i et kodegjerde, så markdown i en verdi ikke tolkes. Lange linjer brytes.

Ingen nye flagg, ingen migrasjoner, ingen nye avhengigheter.

## Hva som skjules

Skannes: verdien som skrevet, med mellomrom slått sammen, uten innpakningstegnene (parenteser, hakeparenteser, vinkler, bakfnutter; klammer bare når de står inne i et tegnløp, aldri i JSON eller maler) og slik den tidligere rensingen leste den (tegnene byttet mot mellomrom).
Et markdown-lenkeskille (`](`) og en innpakning rett foran et URL-skjema blir mellomrom, så lenketeksten ikke limes inn i adressen. Nettadressereglene gjelder også teksten uten innpakningstegnene.
Lesningen gjentas til ingen finner noe mer (blir det ikke stabilt, skjules hele verdien).
En nøkkelblokk skjules også når slutten er delt av blanke eller innpakningstegn. Arbeidet vokser lineært med størrelsen.

Sikkerhetsnett: ville den tidligere rensingen (`sanitizeParameterValue`) fortsatt redigert noe i det som står igjen, skjules hele verdien.

- Mottaker- og målfelt (`email_address` og `domain` ved deling regnes som mottakere): e-postdomenet og verten i en nettadresse vises, med mindre domenet eller verten alene ligner en hemmelighet.
- En mottaker i et kjent id-format (telefon med `+` eller `00`, også `whatsapp:`/`tel:`/`sms:`, gruppe-id med minus, id på 17 til 20 sifre, WhatsApp-adresse, IBAN) skjules ikke bare fordi sifrene tilfeldigvis består kortnummerkontrollen.
- Verdier under tydelige hemmelighetsnøkler (`password`, `passord`, `secret`, `client_secret`, `api_key`, `access_token`, `refresh_token`, `token`, `authorization`, `private_key` og tilsvarende) skjules hele når de ligner ÉN nøkkel: ingen blanke (unntatt «Bearer …», «Basic …» og tilsvarende), ingen nettadresse eller e-post, høyst 2048 tegn. Tall skjules alltid.
  Alt annet under en slik nøkkel maskeres av skanneren som ellers. Mottaker-, delings-, mål- og beløpsfelt under en slik nøkkel arver ikke skjulingen (unntatt `value`). Tomme verdier og `true`/`false` vises.
- Oppslag (SECFIX29) sender ikke en verdi kortet ville skjult eller ikke kan vise.

## Valget for skjulte deler: merkes, avslås ikke

Kravet ga to veier: avslå handlingen, eller si uttrykkelig at den skjulte delen sendes uendret. Vi merker (D-41): eieren har lov til å sende en nøkkel eller en lenke med hemmelighet, og et avslag ville fjernet en handling som virker i dag.
Kortet sier hvor delen står, hvor lang den er og at den sendes uendret, og verten i en nettadresse står alltid.

## Hva eieren merker

- Kort med linjeskift, tabulator eller flere mellomrom har nå synlige tegn og en tegnforklaring.
- Noen verdier står i anførselstegn der de før sto uten.
- En verdi under en `password`-lignende nøkkel som ligner en nøkkel er skjult (merket med lengde) der den før sto i klartekst. Et passord med mellomrom leses som vanlig tekst og vises.
- En mottaker der noe ville vært skjult gir intet kort. Kjente unntak som også avslås: et tall på 13 til 16 sifre uten `+` som består kortnummerkontrollen, og et brukernavn som er et hemmelighetsord (for eksempel `@auth:…`).
- En tekst over 8000 tegn avslås (ingen kuttet visning). Unntak: filinnhold og regnearkverdier (Drive, Dropbox, Sheets) i en ren tur vises da som lengde, sha256 og de første 500 tegnene og kan godkjennes (se «Ellers»).

## Ikke verifisert / kjente begrensninger

- Ikke kjørt mot ekte leverandører, i nettleser med øyne på, eller på NAS. Flatene er testet med ekte side-skript i Node, ikke i en nettleser.
- Visuell rekkefølge for tekst som leses fra høyre mot venstre (for eksempel arabisk eller hebraisk) er ikke verifisert i nettleser.
- Et målfelt med en hemmelighet i adressen viser bare skjema og vert: to adresser på samme vert kan gi like kort.
- Ventende kort opprettet før utrulling har gammel tekst til de utløper (høyst 30 minutter).
- Listesvaret fra `/confirmations` har fortsatt feltene `recipient`/`target`/`amount` i sammendraget uten merking; ingen flate viser dem (`DEFERRED`).
- Maskeringen er mønsterbasert (utenfor hemmelighetsnøklene): en verdi uten kjent mønster vises. En nettadresse delt av linjeskift eller tabulator leses ikke som én adresse (som før).
- Skjulingen under hemmelighetsnøkler er en heuristikk: i enkelte nøstede eller sammensatte verdier kan mer enn nødvendig bli skjult (alltid merket med lengden). Finjustering er `DEFERRED` til en senere kortpakke.
- Feilmeldingen ved avslått mottaker forklarer ikke alle tilfeller, for eksempel et nummer uten landkode (`DEFERRED`).

## Forholdet til WP-SECFIX1

For skrivekort erstatter dette SECFIX1s rensede visning (`REDACTED` for adresser med hemmelighet, fjerning av klammer, `[OBS …]`-merknader). URL-reglene (hva som skjules) er uendret; nå merkes det skjulte med lengde.

## Tilbakerulling

`git revert` av pakkens commits. Ingen skjema- eller dataendringer.
