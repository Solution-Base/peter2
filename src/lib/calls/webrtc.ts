/**
 * Browser side of a WhatsApp call: the microphone, one
 * RTCPeerConnection to Meta and the caller's audio.
 *
 * Meta's side is ICE-lite with public addresses, so no STUN or TURN
 * server is needed: our side is the controlling agent and Meta learns
 * our address from the connectivity checks. Meta also doesn't take
 * trickled candidates, so every SDP we hand over is sent only after
 * ICE gathering has finished.
 */

const GATHER_TIMEOUT_MS = 3_000;

export class MicrophoneError extends Error {
  constructor(readonly reason: 'denied' | 'unavailable') {
    super(
      reason === 'denied'
        ? 'Microphone access was denied'
        : 'No microphone is available'
    );
    this.name = 'MicrophoneError';
  }
}

export interface AudioSession {
  pc: RTCPeerConnection;
  setMuted(muted: boolean): void;
  close(): void;
}

async function openMicrophone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new MicrophoneError('unavailable');
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : '';
    throw new MicrophoneError(
      name === 'NotAllowedError' || name === 'SecurityError'
        ? 'denied'
        : 'unavailable'
    );
  }
}

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    // Host candidates arrive at once; waiting longer only delays the
    // call when a network interface never finishes.
    const timer = setTimeout(done, GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

async function openSession(): Promise<AudioSession> {
  const stream = await openMicrophone();
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);

  const audio = new Audio();
  audio.autoplay = true;
  pc.addEventListener('track', (event) => {
    audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
    void audio.play().catch(() => undefined);
  });

  return {
    pc,
    setMuted(muted) {
      for (const track of stream.getAudioTracks()) track.enabled = !muted;
    },
    close() {
      for (const track of stream.getTracks()) track.stop();
      audio.srcObject = null;
      pc.close();
    },
  };
}

/** Answers Meta's offer for an incoming call. Asks for the microphone first. */
export async function answerOffer(
  offerSdp: string
): Promise<{ session: AudioSession; sdp: string }> {
  const session = await openSession();
  try {
    await session.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    await session.pc.setLocalDescription(await session.pc.createAnswer());
    await waitForIceGathering(session.pc);
    const sdp = session.pc.localDescription?.sdp;
    if (!sdp) throw new Error('Could not prepare the call audio');
    return { session, sdp };
  } catch (error) {
    session.close();
    throw error;
  }
}

/** Resolves once audio can flow, or rejects if it can't within `timeoutMs`. */
export function waitForConnected(
  pc: RTCPeerConnection,
  timeoutMs: number
): Promise<void> {
  if (pc.connectionState === 'connected') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      pc.removeEventListener('connectionstatechange', check);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (pc.connectionState === 'connected') finish();
      else if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'closed'
      ) {
        finish(new Error('The call audio could not connect'));
      }
    };
    const timer = setTimeout(
      () => finish(new Error('The call audio could not connect')),
      timeoutMs
    );
    pc.addEventListener('connectionstatechange', check);
  });
}

/** Prepares our offer for calling a customer. Asks for the microphone first. */
export async function createOffer(): Promise<{
  session: AudioSession;
  sdp: string;
}> {
  const session = await openSession();
  try {
    await session.pc.setLocalDescription(
      await session.pc.createOffer({ offerToReceiveAudio: true })
    );
    await waitForIceGathering(session.pc);
    const sdp = session.pc.localDescription?.sdp;
    if (!sdp) throw new Error('Could not prepare the call audio');
    return { session, sdp };
  } catch (error) {
    session.close();
    throw error;
  }
}

/** Applies Meta's answer to the offer we sent when placing a call. */
export async function applyAnswer(
  session: AudioSession,
  answerSdp: string
): Promise<void> {
  if (session.pc.signalingState !== 'have-local-offer') return;
  await session.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
}
