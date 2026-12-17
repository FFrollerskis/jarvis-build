import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX4 (fiksrunde 2, F4): registeroppslaget bruker samme normaliserte sti som rutingen. En risikoreduserende (`stop`) rute utestenges ikke av ikke-kanoniske stiformer, og en `effect`-rute slipper ikke gjennom dem.
 * Formene som testes er de som faktisk når håndtereren når bremsen er AV (som den er, punktsegment, dobbel skråstrek med vert, absolutt form, spørrestreng, oppadgående segment): med bremsen PÅ eller ULESBAR skal en stopp-rute gi
 * SAMME svar som med bremsen AV og utføre handlingen (og aldri lese bremsen), mens effekt-ruten alltid nektes med 503 uten bivirkning. Ingen database og ingen leverandørkall: en ekte `createApiServer` med en fiktiv bryterleser og
 * tellende familietjeneste; syntetiske verdier.
 */
type Mode = "on" | "off" | "throws";
const state: { mode: Mode; reads: number } = { mode: "off", reads: 0 };
const c = { leave: 0, removeMember: 0, revokeShare: 0, invite: 0 };
const reset = (): void => {
  for (const k of Object.keys(c) as Array<keyof typeof c>) c[k] = 0;
  state.reads = 0;
};
const OWNER = { person_id: "p-owner", tenant_id: "t-1" };
const GRANTS: Record<string, Record<string, string>> = {
  owner: { ...OWNER, channel: "web", auth_strength: "signed", session_id: "s-1", memory_space: "home", device_id: "web-owner" }
};
function deps(): ApiDeps {
  const reader = {
    isActiveDurable: async (): Promise<boolean> => {
      state.reads += 1;
      if (state.mode === "throws") throw new Error("durable_store_down");
      return state.mode === "on";
    }
  };
  return {
    grants: { verify: async (token: string) => (GRANTS[token] !== undefined ? { ok: true, grant: GRANTS[token] } : { ok: false, reason: "grant_invalid" }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: OWNER.tenant_id, person_id: OWNER.person_id },
    ownerGate: (identity: { person_id: string; tenant_id: string; delegation_id?: string }) => identity.person_id === OWNER.person_id && identity.tenant_id === OWNER.tenant_id && identity.delegation_id === undefined,
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 },
    enableDevRoutes: true,
    worker: { drain: async () => 0 },
    personal: {
      family: {
        ownerPersonId: "p-owner",
        service: {
          invite: async () => { c.invite += 1; return { invitation_id: "inv-fixed", invitee_person_id: "p-guest", role: "adult", state: "pending" }; },
          leave: async () => { c.leave += 1; },
          removeMember: async () => { c.removeMember += 1; },
          revokeShare: async () => { c.revokeShare += 1; return { share_id: "sh-1", state: "revoked" }; }
        }
      }
    },
    emergencyBrake: { killSwitch: reader }
  } as unknown as ApiDeps;
}

const closers: Array<() => Promise<void>> = [];
let port = 0;
beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const server = createApiServer(deps());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  for (const close of closers) await close();
  vi.restoreAllMocks();
});
beforeEach(() => {
  reset();
  state.mode = "off";
});

/** Sender en rå HTTP-forespørsel (slik at stien kan være en ikke-kanonisk form som en klient ikke ville normalisert) og samler svaret. */
function raw(payload: string, wait = 1500): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(payload));
    let buf = "";
    const finish = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(buf);
    };
    const timer = setTimeout(finish, wait);
    socket.on("data", (chunk) => { buf += chunk.toString("utf8"); });
    socket.on("end", finish);
    socket.on("error", finish);
  });
}
const statuses = (text: string): number[] => [...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1]));
const post = (target: string, body: string): string => `POST ${target} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;

/** Former som når håndtereren med bremsen AV: som den er, punktsegment, dobbel skråstrek med vert, absolutt form, spørrestreng og oppadgående segment. */
const REACHING: Array<[string, (p: string) => string]> = [
  ["som den er", (p) => p],
  ["punktsegment", (p) => p.replace(/\/([^/]+)$/, "/./$1")],
  ["dobbel skråstrek med vert", (p) => `//h${p}`],
  ["absolutt form", (p) => `http://h.invalid${p}`],
  ["spørrestreng", (p) => `${p}?x=1`],
  ["oppadgående segment", (p) => `/x/..${p}`]
];
const STOPS: Array<{ path: string; body: Record<string, unknown>; effect: () => number }> = [
  { path: "/personal/family/leave", body: { grant_token: "owner" }, effect: () => c.leave },
  { path: "/personal/family/member/remove", body: { grant_token: "owner", member_person_id: "p-guest" }, effect: () => c.removeMember },
  { path: "/personal/family/share/revoke", body: { grant_token: "owner", share_id: "sh-1" }, effect: () => c.revokeShare }
];

describe("stopp-ruter virker med bremsen PÅ og ULESBAR for alle stiformer som når håndtereren (ingen utestenging)", () => {
  for (const base of STOPS) {
    for (const [name, make] of REACHING) {
      it(`${base.path} (${name})`, async () => {
        const body = JSON.stringify(base.body);
        state.mode = "off";
        reset();
        const off = statuses(await raw(post(make(base.path), body)));
        const offEffect = base.effect();
        expect(offEffect, "kontroll: formen når håndtereren med bremsen AV").toBeGreaterThan(0);
        for (const mode of ["on", "throws"] as const) {
          state.mode = mode;
          reset();
          const underBrake = statuses(await raw(post(make(base.path), body)));
          expect(underBrake, `${mode}: samme status som AV (${off.join(",")})`).toEqual(off);
          expect(base.effect(), `${mode}: stopp-handlingen ble utført`).toBe(offEffect);
          expect(state.reads, `${mode}: en stopp-rute leser ikke bremsen`).toBe(0);
        }
      });
    }
  }
});

describe("kontroll: samme stiformer mot effekt-ruten nektes med bremsen PÅ og ULESBAR", () => {
  for (const [name, make] of REACHING) {
    it(`/personal/family/invite (${name})`, async () => {
      const body = JSON.stringify({ grant_token: "owner", invitee_person_id: "p-guest", role: "adult" });
      state.mode = "off";
      reset();
      await raw(post(make("/personal/family/invite"), body));
      expect(c.invite, "kontroll: formen når håndtereren med bremsen AV").toBeGreaterThan(0);
      for (const mode of ["on", "throws"] as const) {
        state.mode = mode;
        reset();
        const underBrake = statuses(await raw(post(make("/personal/family/invite"), body)));
        expect(underBrake, `${mode}: nektet`).toEqual([503]);
        expect(c.invite, `${mode}: ingen invitasjon ble opprettet`).toBe(0);
      }
    });
  }
});
