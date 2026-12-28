-- WP-SECFIX33: CRM-kjernen slettes når minneområdet eller tenanten slettes. 019 ga jarvis_app kun SELECT, INSERT og UPDATE på de fire tabellene under (leads, muligheter, lead-vurderinger, åpne sløyfer m.fl. har
-- DELETE fra før), så slettingen ville stoppet med «permission denied». Ingen andre rettigheter endres, og radene slettes kun av sletteplanen (modules/erasure/src/plan.ts).
GRANT DELETE ON business_companies, business_contacts, business_activities, business_followups TO jarvis_app;
