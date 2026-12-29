/**
 * What may pass between a browser and PairDrop. PairDrop trusts its clients (it has no accounts), so the gate checks every message:
 *  - only the message types below; file data never goes through the server (the WebSocket fallback stays off, whatever the client says);
 *  - ids must look like ids: PairDrop uses them as keys of plain objects and keeps all kinds of rooms in ONE table, so a "public room" with the name
 *    of an address room or "__proto__" would otherwise be accepted.
 */
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SECRET = /^[A-Za-z0-9/@-]{64,256}$/; // what PairDrop generates (helper.js getRandomString)
const ROOM = /^[a-z]{5}$/;
const MAX_SECRETS = 100;

type Msg = Record<string, unknown>;
export type Checked = { ok: true; msg: Msg; join?: { kind: 'pair' | 'room'; id: string } } | { ok: false };
const no: Checked = { ok: false };
const secrets = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && SECRET.test(s)).slice(0, MAX_SECRETS) : []);

export function fromBrowser(raw: string): Checked {
  let m: Msg;
  try { m = JSON.parse(raw) as Msg; } catch { return no; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return no;
  switch (m.type) {
    case 'disconnect': case 'pong': case 'join-ip-room': case 'pair-device-initiate': case 'pair-device-cancel': case 'create-public-room': case 'leave-public-room':
      return { ok: true, msg: { type: m.type } };
    case 'room-secrets': case 'room-secrets-deleted':
      return { ok: true, msg: { type: m.type, roomSecrets: secrets(m.roomSecrets) } };
    case 'regenerate-room-secret':
      return typeof m.roomSecret === 'string' && SECRET.test(m.roomSecret) ? { ok: true, msg: { type: m.type, roomSecret: m.roomSecret } } : no;
    case 'pair-device-join':
      return typeof m.pairKey === 'string' && /^[0-9]{6}$/.test(m.pairKey) ? { ok: true, msg: { type: m.type, pairKey: m.pairKey }, join: { kind: 'pair', id: m.pairKey } } : no;
    case 'join-public-room':
      return typeof m.publicRoomId === 'string' && ROOM.test(m.publicRoomId)
        ? { ok: true, msg: { type: m.type, publicRoomId: m.publicRoomId, createIfInvalid: m.createIfInvalid === true }, join: { kind: 'room', id: m.publicRoomId } } : no;
    case 'signal': {
      // The connection details two browsers exchange (SDP and ICE).
      if (typeof m.to !== 'string' || !UUID.test(m.to)) return no;
      const out: Msg = { type: 'signal', to: m.to, roomType: m.roomType };
      if (m.roomType === 'secret' && typeof m.roomId === 'string' && SECRET.test(m.roomId)) out.roomId = m.roomId;
      else if (m.roomType === 'public-id' && typeof m.roomId === 'string' && ROOM.test(m.roomId)) out.roomId = m.roomId;
      else if (m.roomType !== 'ip') return no;
      const sdp = m.sdp as Msg | undefined, ice = m.ice as Msg | undefined;
      if (sdp && typeof sdp === 'object' && (sdp.type === 'offer' || sdp.type === 'answer') && typeof sdp.sdp === 'string') out.sdp = { type: sdp.type, sdp: sdp.sdp };
      else if (ice && typeof ice === 'object' && typeof ice.candidate === 'string') {
        out.ice = { candidate: ice.candidate, sdpMid: ice.sdpMid ?? null, sdpMLineIndex: ice.sdpMLineIndex ?? null, usernameFragment: ice.usernameFragment ?? null };
      } else return no;
      return { ok: true, msg: out };
    }
    default: return no;
  }
}
