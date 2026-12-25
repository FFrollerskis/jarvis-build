# Minimal `age`-image for verter uten age (NAS). Bygges lokalt av ops/backup/age-docker.sh.
# WP-OPS2b (B5): baseimagen er pinnet på indeks-digesten til alpine:3.20 (multi-arch), slått opp 2026-12-17 mot det offisielle Docker-registeret. Pinnen
# er IKKE en verifisering av innholdet; den gjør at en senere bygging ikke stille får et annet basebilde. `apk add age` henter fortsatt pakkeversjonen
# fra Alpine 3.20-depotet (signert indeks, ikke versjonspinnet): DEFERRED/PARTIAL, se docs/runbooks/WPOPS2B_CI_GATES.md. Containeren kjøres alltid med
# --network none --cap-drop ALL --read-only (age-docker.sh); den har bevisst ingen USER (engangs-kryptering uten volum), og er derfor kun med i pin-regelen.
FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
RUN apk add --no-cache age
ENTRYPOINT ["age"]
