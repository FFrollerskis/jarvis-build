import type { JsonValue } from "@jarvis/contracts";
import type { ProviderWorld, WorldFaultKind, WorldRequest, WorldResponse } from "../real-transport.ts";

/**
 * WP-I2a: den FALSE Cloudflare-leverandøren for `real_transport`-broen. Den modellerer BARE det `CloudflareTransport` (`modules/tool-gateway/src/cloudflare-transport.ts`) allerede forutsetter: hver rute og hvert svarfelt under er
 * sitert til transportens fil:linje i `docs/runbooks/WPI2_CONNECTOR_SDK_COMPLETION.md` §3. Ingen leverandørfakta er gjettet: statuskodene utover det transporten leser er nøytrale (200/400/401/404/429/500), og feilkodene i
 * feilkonvolutten er nøytrale tall (transporten bruker dem kun som tekst i meldingen).
 *
 * Tilstanden er lukkings-basert (ingen modulnivå-tilstand): hver verden eier sin egen sone, DNS-poster, rulesett, innstillinger og tellere. Verten er en bar vertsstreng (aldri en URL-literal).
 *
 * `snapshot()` er INNHOLDSBASERT: leverandørtildelte id-er (post-id, regel-id, ruleset-id) er ikke del av «tilstanden», fordi manifestets rollback (`rollback_procedure` for `delete_dns_record`/`delete_waf_rule`) selv sier at en gjenopprettet
 * ressurs får ny id. Uten dette kunne en sletting aldri vises rullet tilbake. Rekkefølgen på DNS-poster er mengdesemantikk (sortert); regler beholder rekkefølgen (den har betydning), og den slettede eksempelregelen ligger sist.
 *
 * AVVIK FRA EN EKTE LEVERANDØR (rapporteres i `bridge.deviations`): 429/5xx-feilene sender `Retry-After: 0.001` (transporten tolker headeren med `Number()`; en ekte leverandør sender hele sekunder). Transportens egen reservetid på 0,5 s + 1 s ville ellers
 * overskride broens skalerte tidsfrist (1 s) og gjort hver 429/5xx til et tidsavbrudd, som er en artefakt av skaleringen og ikke av produksjonskoden (25 s frist).
 */

const HOST = "api.cloudflare.com";
const BASE = "/client/v4";
const EPOCH = "2026-01-01T00:00:00Z";
const BASELINE_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ["ssl", "full"], ["min_tls_version", "1.2"], ["always_use_https", "off"], ["development_mode", "off"], ["security_level", "medium"], ["tls_1_3", "on"]
];

/** Eksempelmålene handlingene i `sampleParameters` peker på (se recipe i testene). */
export interface CloudflareWorldFixtures {
  account_id: string;
  zone_id: string;
  zone_name: string;
  /** Posten `update_dns_record` og lesing bruker (finnes alltid). */
  record_id: string;
  /** Posten `delete_dns_record` sletter (gjenskapes av `provision`). */
  doomed_record_id: string;
  /** Rulesettet (custom-fasen) som finnes fra start. */
  ruleset_id: string;
  /** Regelen `update_waf_rule` endrer (finnes alltid). */
  rule_id: string;
  /** Regelen `delete_waf_rule` sletter (ligger sist; gjenskapes av `provision`). */
  doomed_rule_id: string;
  /** Fasen med et entrypoint-ruleset fra start. */
  phase: string;
}

export interface CloudflareWorld extends ProviderWorld {
  readonly fixtures: CloudflareWorldFixtures;
}

interface DnsRecord { id: string; type: string; name: string; content: string; ttl: number; proxied: boolean; comment: string | null; priority: number | null }
interface Rule { id: string; action: string; expression: string; description: string; enabled: boolean; ratelimit: unknown }
interface Ruleset { id: string; name: string; phase: string; rules: Rule[] }

/** 32 hex-tegn (Cloudflare-identifikatorer): to prefikstegn + teller, så ressurstypene er lette å skille i en feilsøking. */
const hex32 = (prefix: string, n: number): string => `${prefix}${n.toString(16).padStart(32 - prefix.length, "0")}`;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const ok = (result: unknown, info?: Record<string, unknown>): WorldResponse => ({ status: 200, body: JSON.stringify({ success: true, errors: [], messages: [], result, ...(info !== undefined ? { result_info: info } : {}) }) });
const refused = (status: number, code: number, message: string, headers?: Record<string, string>): WorldResponse => ({
  status, body: JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null }), ...(headers !== undefined ? { headers } : {})
});
const notFound = (): WorldResponse => refused(404, 9004, "not found");
const invalid = (): WorldResponse => refused(400, 9005, "validation failed");

export function createCloudflareWorld(): CloudflareWorld {
  const fixtures: CloudflareWorldFixtures = {
    account_id: hex32("a1", 1), zone_id: hex32("b2", 1), zone_name: "sandbox-zone.example", record_id: hex32("c3", 1), doomed_record_id: hex32("c3", 2),
    ruleset_id: hex32("d4", 1), rule_id: hex32("e5", 1), doomed_rule_id: hex32("e5", 2), phase: "http_request_firewall_custom"
  };
  const records = new Map<string, DnsRecord>();
  const rulesets = new Map<string, Ruleset>();
  const settings = new Map<string, string>();
  const effectCounts: Record<string, number> = {};
  let seedText: string | null = null;
  let purges = 0;
  let nextRecord = 100;
  let nextRule = 100;
  let nextRuleset = 100;
  let nextPurge = 1;

  const served = (text: string): string => (seedText === null ? text : `${text} ${seedText}`);
  const effect = (action: string): void => { effectCounts[`cloudflare.${action}`] = (effectCounts[`cloudflare.${action}`] ?? 0) + 1; };

  const baselineRecord = (): DnsRecord => ({ id: fixtures.record_id, type: "A", name: `host.${fixtures.zone_name}`, content: "192.0.2.10", ttl: 300, proxied: false, comment: null, priority: null });
  const baselineDoomedRecord = (): DnsRecord => ({ id: fixtures.doomed_record_id, type: "TXT", name: `note.${fixtures.zone_name}`, content: "sample-note", ttl: 300, proxied: false, comment: null, priority: null });
  const baselineRule = (): Rule => ({ id: fixtures.rule_id, action: "log", expression: "http.request.uri.path eq \"/sample-a\"", description: "sample rule a", enabled: true, ratelimit: null });
  const baselineDoomedRule = (): Rule => ({ id: fixtures.doomed_rule_id, action: "challenge", expression: "http.request.uri.path eq \"/sample-b\"", description: "sample rule b", enabled: true, ratelimit: null });

  const seedBase = (): void => {
    records.clear(); rulesets.clear(); settings.clear();
    for (const r of [baselineRecord(), baselineDoomedRecord()]) records.set(r.id, r);
    rulesets.set(fixtures.phase, { id: fixtures.ruleset_id, name: "default", phase: fixtures.phase, rules: [baselineRule(), baselineDoomedRule()] });
    for (const [id, value] of BASELINE_SETTINGS) settings.set(id, value);
  };
  seedBase();

  const sameRecordContent = (x: DnsRecord, y: DnsRecord): boolean => x.type === y.type && x.name === y.name && x.content === y.content;
  const sameRuleContent = (x: Rule, y: Rule): boolean => x.action === y.action && x.expression === y.expression && x.description === y.description;

  // Svarformene transporten leser (se runbook §3 for fil:linje per felt).
  const zoneObject = (): Record<string, unknown> => ({
    id: fixtures.zone_id, name: fixtures.zone_name, status: served("active"), paused: false, type: "full", account: { id: fixtures.account_id, name: served("Sample account") },
    plan: { name: served("Sample plan") }, name_servers: ["ns1.example.test", "ns2.example.test"]
  });
  const recordObject = (r: DnsRecord): Record<string, unknown> => ({
    id: r.id, type: r.type, name: r.name, content: r.content, ttl: r.ttl, proxied: r.proxied, comment: seedText === null ? r.comment : `${r.comment ?? "sample record"} ${seedText}`,
    ...(r.priority !== null ? { priority: r.priority } : {}), created_on: EPOCH, modified_on: EPOCH
  });
  const ruleObject = (r: Rule): Record<string, unknown> => ({
    id: r.id, version: "1", last_updated: EPOCH, action: r.action, expression: r.expression, description: r.description, enabled: r.enabled, ...(r.ratelimit !== null ? { ratelimit: r.ratelimit } : {})
  });
  const rulesetObject = (rs: Ruleset): Record<string, unknown> => ({ id: rs.id, name: served(rs.name), phase: rs.phase, version: "1", last_updated: EPOCH, rules: rs.rules.map(ruleObject) });
  const settingObject = (id: string, value: string): Record<string, unknown> => ({ id, value, editable: true, modified_on: EPOCH });
  const tokenVerifyObject = (): Record<string, unknown> => ({ id: hex32("f6", 1), status: served("active"), expires_on: EPOCH, not_before: EPOCH });

  const page = (items: unknown[], query: URLSearchParams, fallbackPerPage: number): WorldResponse => {
    const perPage = Math.max(1, Math.floor(Number(query.get("per_page") ?? fallbackPerPage)) || fallbackPerPage);
    const pageNo = Math.max(1, Math.floor(Number(query.get("page") ?? 1)) || 1);
    const slice = items.slice((pageNo - 1) * perPage, pageNo * perPage);
    return ok(slice, { page: pageNo, per_page: perPage, total_pages: Math.max(1, Math.ceil(items.length / perPage)), count: slice.length, total_count: items.length });
  };

  const handle = (request: WorldRequest): WorldResponse | undefined => {
    if (request.path !== BASE && !request.path.startsWith(`${BASE}/`)) return undefined;
    const parts = request.path.slice(BASE.length).split("/").filter((s) => s.length > 0);
    const query = new URLSearchParams(request.query);
    const body = isObject(request.json) ? request.json : {};
    const method = request.method;
    const [a, b, c, d, e, f] = parts;
    const len = parts.length;

    // ---- konto og token
    if (method === "GET" && a === "user" && b === "tokens" && c === "verify" && len === 3) return ok(tokenVerifyObject());
    if (a === "accounts") {
      if (b !== fixtures.account_id) return notFound();
      if (method === "GET" && c === "tokens" && d === "verify" && len === 4) return ok(tokenVerifyObject());
      if (method === "GET" && c === "members" && len === 3) return page([{ id: hex32("f7", 1), status: "accepted", user: { two_factor_authentication_enabled: true }, roles: [{ name: served("Sample role") }] }], query, 50);
      if (method === "GET" && c === "roles" && len === 3) return page([{ id: hex32("f8", 1), name: served("Sample role"), description: served("Sample role description") }], query, 50);
      if (method === "GET" && c === "tokens" && len === 3) {
        return page([{ id: hex32("f9", 1), name: served("Sample token"), status: "active", issued_on: EPOCH, modified_on: EPOCH, expires_on: EPOCH, not_before: EPOCH, last_used_on: EPOCH }], query, 50);
      }
      if (method === "GET" && c === "logs" && d === "audit" && len === 4) {
        // Audit-logg v2 krever både `since` og `before` (transporten sender alltid begge).
        if (query.get("since") === null || query.get("before") === null) return invalid();
        return ok([{ id: hex32("fa", 1), action: { time: EPOCH, type: served("zone.update"), result: "success" }, resource: { type: "zone", id: fixtures.zone_id, product: "dns" }, actor: { type: "user" }, zone: { name: fixtures.zone_name } }]);
      }
      return undefined;
    }

    // ---- soner
    if (a !== "zones") return undefined;
    if (method === "GET" && len === 1) {
      const filter = query.get("account.id");
      return page(filter === null || filter === fixtures.account_id ? [zoneObject()] : [], query, 50);
    }
    if (b !== fixtures.zone_id) return notFound();
    if (method === "GET" && len === 2) return ok(zoneObject());

    // ---- DNS
    if (c === "dns_records") {
      if (method === "GET" && len === 3) {
        const type = query.get("type");
        const name = query.get("name.exact");
        const list = [...records.values()].filter((r) => (type === null || r.type === type) && (name === null || r.name === name));
        return page(list.map(recordObject), query, 100);
      }
      if (method === "POST" && len === 3) {
        const type = typeof body["type"] === "string" ? body["type"] : "";
        const name = typeof body["name"] === "string" ? body["name"].toLowerCase() : "";
        const content = typeof body["content"] === "string" ? body["content"] : "";
        if (type.length === 0 || name.length === 0 || content.length === 0) return invalid();
        const created: DnsRecord = {
          id: hex32("c3", (nextRecord += 1)), type, name, content, ttl: typeof body["ttl"] === "number" ? body["ttl"] : 1, proxied: body["proxied"] === true,
          comment: typeof body["comment"] === "string" ? body["comment"] : null, priority: typeof body["priority"] === "number" ? body["priority"] : null
        };
        if ([...records.values()].some((r) => sameRecordContent(r, created))) return refused(400, 9006, "record already exists");
        records.set(created.id, created);
        effect("create_dns_record");
        return ok(recordObject(created));
      }
      if (len === 4 && d !== undefined) {
        const current = records.get(d);
        if (current === undefined) return notFound();
        if (method === "GET") return ok(recordObject(current));
        if (method === "PATCH") {
          if (typeof body["content"] === "string") current.content = body["content"];
          if (typeof body["ttl"] === "number") current.ttl = body["ttl"];
          if (typeof body["proxied"] === "boolean") current.proxied = body["proxied"];
          if (typeof body["comment"] === "string") current.comment = body["comment"];
          if (typeof body["priority"] === "number") current.priority = body["priority"];
          effect("update_dns_record");
          return ok(recordObject(current));
        }
        if (method === "DELETE") {
          records.delete(d);
          effect("delete_dns_record");
          return ok({ id: d });
        }
      }
      return undefined;
    }

    // ---- Rulesets (WAF / rate limiting)
    if (c === "rulesets") {
      if (method === "GET" && d === "phases" && e !== undefined && f === "entrypoint" && len === 6) {
        const rs = rulesets.get(e);
        return rs === undefined ? notFound() : ok(rulesetObject(rs));
      }
      if (method === "POST" && len === 3) {
        const phase = typeof body["phase"] === "string" ? body["phase"] : "";
        const incoming = Array.isArray(body["rules"]) ? body["rules"].filter(isObject) : [];
        if (phase.length === 0 || incoming.length === 0 || rulesets.has(phase)) return invalid();
        const rs: Ruleset = { id: hex32("d4", (nextRuleset += 1)), name: typeof body["name"] === "string" ? body["name"] : "default", phase, rules: [] };
        for (const raw of incoming) rs.rules.push({
          id: hex32("e5", (nextRule += 1)), action: String(raw["action"] ?? ""), expression: String(raw["expression"] ?? ""), description: typeof raw["description"] === "string" ? raw["description"] : "",
          enabled: raw["enabled"] !== false, ratelimit: isObject(raw["ratelimit"]) ? raw["ratelimit"] : null
        });
        rulesets.set(phase, rs);
        effect("create_waf_rule");
        return ok(rulesetObject(rs));
      }
      if (d !== undefined && e === "rules") {
        const rs = [...rulesets.values()].find((x) => x.id === d);
        if (rs === undefined) return notFound();
        if (method === "POST" && len === 5) {
          const action = typeof body["action"] === "string" ? body["action"] : "";
          const expression = typeof body["expression"] === "string" ? body["expression"] : "";
          if (action.length === 0 || expression.length === 0) return invalid();
          rs.rules.push({ id: hex32("e5", (nextRule += 1)), action, expression, description: typeof body["description"] === "string" ? body["description"] : "", enabled: body["enabled"] !== false, ratelimit: isObject(body["ratelimit"]) ? body["ratelimit"] : null });
          effect("create_waf_rule");
          return ok(rulesetObject(rs));
        }
        if (len === 6 && f !== undefined) {
          const rule = rs.rules.find((x) => x.id === f);
          if (rule === undefined) return notFound();
          if (method === "PATCH") {
            if (typeof body["action"] === "string") rule.action = body["action"];
            if (typeof body["expression"] === "string") rule.expression = body["expression"];
            if (typeof body["description"] === "string") rule.description = body["description"];
            if (typeof body["enabled"] === "boolean") rule.enabled = body["enabled"];
            if (isObject(body["ratelimit"])) rule.ratelimit = body["ratelimit"];
            effect("update_waf_rule");
            return ok(rulesetObject(rs));
          }
          if (method === "DELETE") {
            rs.rules = rs.rules.filter((x) => x.id !== f);
            effect("delete_waf_rule");
            return ok(rulesetObject(rs));
          }
        }
      }
      return undefined;
    }

    // ---- innstillinger
    if (c === "settings" && len === 4 && d !== undefined) {
      const current = settings.get(d);
      if (current === undefined) return notFound();
      if (method === "GET") return ok(settingObject(d, current));
      if (method === "PATCH") {
        if (typeof body["value"] !== "string" || body["value"].length === 0) return invalid();
        settings.set(d, body["value"]);
        effect("update_zone_setting");
        return ok(settingObject(d, body["value"]));
      }
      return undefined;
    }

    // ---- cache-purge (nøyaktig én velger)
    if (method === "POST" && c === "purge_cache" && len === 3) {
      const selectors = ["files", "tags", "hosts", "prefixes"].filter((k) => Array.isArray(body[k]) && (body[k] as unknown[]).length > 0);
      const everything = body["purge_everything"] === true;
      if (selectors.length + (everything ? 1 : 0) !== 1) return invalid();
      purges += 1;
      effect("purge_cache");
      return ok({ id: hex32("fb", (nextPurge += 1)) });
    }
    return undefined;
  };

  const sortKey = (value: unknown): string => JSON.stringify(value);

  return {
    id: "cloudflare",
    hosts: [HOST],
    pathPrefixes: [`${BASE}/`],
    deviations: ["verden (cloudflare): 429/500-svarene sender `Retry-After: 0.001` (en ekte leverandør sender hele sekunder; transportens reservetid på 0,5 s + 1 s ville ellers overskredet den skalerte fristen)"],
    fixtures,
    handle,
    faultResponse(kind: WorldFaultKind, seed: string | null): WorldResponse {
      const quoted = seed === null ? "" : ` ${seed}`;
      switch (kind) {
        case "auth": return refused(401, 9001, `fault: authentication error${quoted}`);
        case "rate_limit": return refused(429, 9002, `fault: rate limit exceeded${quoted}`, { "retry-after": "0.001" });
        case "server": return refused(500, 9003, `fault: server error${quoted}`, { "retry-after": "0.001" });
        case "not_found": return refused(404, 9004, `fault: not found${quoted}`);
        case "invalid": return refused(400, 9005, `fault: validation failed${quoted}`);
      }
    },
    snapshot(): JsonValue {
      return {
        dns: [...records.values()].map((r) => ({ type: r.type, name: r.name, content: r.content, ttl: r.ttl, proxied: r.proxied, comment: r.comment, priority: r.priority })).sort((x, y) => (sortKey(x) < sortKey(y) ? -1 : 1)),
        rulesets: [...rulesets.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([phase, rs]) => ({
          phase, rules: rs.rules.map((r) => ({ action: r.action, expression: r.expression, description: r.description, enabled: r.enabled, ratelimit: (r.ratelimit ?? null) as JsonValue }))
        })),
        settings: [...settings.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([id, value]) => ({ id, value })),
        purges
      };
    },
    effects(actionKey?: string): number {
      if (actionKey !== undefined) return effectCounts[actionKey] ?? 0;
      return Object.values(effectCounts).reduce((sum, n) => sum + n, 0);
    },
    seedProviderText(text: string | null): void { seedText = text; },
    resetToBaseline(): void { seedBase(); },
    provision(): void {
      // Gjenskap en eksempelpost/-regel en tidligere handling slettet - men aldri som en dublett av en post/regel med samme innhold (en kompensasjon kan allerede ha gjenskapt innholdet under ny id).
      const doomedRecord = baselineDoomedRecord();
      if (!records.has(doomedRecord.id) && ![...records.values()].some((r) => sameRecordContent(r, doomedRecord))) records.set(doomedRecord.id, doomedRecord);
      const rs = rulesets.get(fixtures.phase);
      const doomedRule = baselineDoomedRule();
      if (rs !== undefined && !rs.rules.some((r) => r.id === doomedRule.id) && !rs.rules.some((r) => sameRuleContent(r, doomedRule))) rs.rules.push(doomedRule);
    }
  };
}
