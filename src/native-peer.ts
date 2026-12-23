type PeerMember = { body?: string; name?: string; from?: string };
type PeerOrigin = PeerMember & { kind?: string; members?: readonly PeerMember[] };

// The current SDK can deliver one message or a batch in a single user event.
// Read the original SDK fields; do not parse model-facing envelopes or synthesize messages.
export function nativePeerMembers(origin: PeerOrigin | undefined): readonly PeerMember[] {
  return origin?.members ?? (origin ? [origin] : []);
}
export function nativePeerBodies(origin: PeerOrigin | undefined): readonly (string | undefined)[] {
  return nativePeerMembers(origin).map(member => member.body);
}
