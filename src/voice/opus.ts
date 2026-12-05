export const OPUS_VOICE_PARAMS = { useinbandfec: 1, maxaveragebitrate: 64_000 };

/**
 * Asks, in a received session description, for Opus with forward error correction and a bitrate
 * good for voice: these parameters tell the encoder on this side how to send. A description without
 * Opus comes back unchanged.
 */
export function preferOpusVoice(sdp: string): string {
  const payload = /^a=rtpmap:(\d+) opus\/48000/im.exec(sdp)?.[1];
  if (payload === undefined) return sdp;
  const fmtp = new RegExp(`^a=fmtp:${payload} ([^\\r\\n]*)`, 'm');
  const current = fmtp.exec(sdp)?.[1];
  const params = new Map(
    (current ?? '')
      .split(';')
      .filter((entry) => entry.trim())
      .map((entry) => {
        const [key, ...value] = entry.trim().split('=');
        return [key!, value.join('=')];
      }),
  );
  for (const [key, value] of Object.entries(OPUS_VOICE_PARAMS)) params.set(key, String(value));
  const line = `a=fmtp:${payload} ${[...params].map(([key, value]) => (value ? `${key}=${value}` : key)).join(';')}`;
  if (current !== undefined) return sdp.replace(fmtp, () => line);
  const rtpmap = new RegExp(`^(a=rtpmap:${payload} [^\\r\\n]*)(\\r?\\n|$)`, 'm');
  return sdp.replace(rtpmap, (_match, head: string, ending: string) => {
    const nl = ending || (sdp.includes('\r\n') ? '\r\n' : '\n');
    return `${head}${nl}${line}${ending}`;
  });
}
